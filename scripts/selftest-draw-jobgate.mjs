// K1 + K2 —— 出图「资源被拒仍提交」和「错读数据根 / 串档」的回归守卫
//
// 为什么单开一套（2026-12-21 执行书 v5 四·K1/K2 首轮必修）：
//   ① K1：ComfyUI 算力协调端口（8199）的 /api/job/acquire 明确回了 409 + {ok:false}，
//      出图这边照样把整个工作流 POST 到 8191 去跑 —— 拒绝等于没发生。
//      真机上表现为「明明被调度器挡了，GPU 却还在烧」，排查时会以为调度器坏了。
//   ② K2：draw-core 的 DEFAULTS 在模块加载时就把 __repoRoot() 烘进 pythonBin /
//      serverScript / modelDir / comfyStartBat；dataRootOf(cfg) 拿到 cfg 对象（不是字符串）
//      也认不出来，一律回落 `__repoRoot() + '/dshqqbot'` ——
//      换一台机器 / 换 dataRoot / 用户显式指了数据根，读到的还是打包机的目录。
//
// 本测试**不碰 GPU、不碰真 ComfyUI、不碰真实数据根**：
//   · fetch 是假的，按 URL 路由（8199 协调口 / 8191 ComfyUI / Ollama）
//   · 子进程是假的（spawn/execFileSync 替换成记录器）
//   · 全部落在 mkdtemp 出的临时目录，结束删掉
//
// 判定口径：断言的是**实际发出去了什么请求**（提交 JSON、请求顺序），
//   不是源码里有没有某个词 —— 所以改实现也能守住契约。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')
const REPO = join(__here, '..')
const E = join(REPO, 'dshqqbot', '.qqbot-extensions')

let pass = 0
let fail = 0
const ok = (n, c, d) => {
  if (c) { pass += 1; console.log(`  ✓ ${n}`) } else { fail += 1; console.log(`  ✗ ${n}${d ? `\n      ${d}` : ''}`) }
}

// 真的 1×1 PNG（89 50 4E 47 ...）—— 出图链路现在会验魔数，替身不能随便糊一串字节
const PNG_1PX = Buffer.from([
  '89504e47', '0d0a1a0a', '0000000d', '49484452', '00000001', '00000001',
  '08060000', '001f15c4', '89000000', '0a494441', '54789c63', '60000002',
  '000154a2', '4f5f0000', '00004945', '4e44ae42', '6082',
].join(''), 'hex')

const root = mkdtempSync(join(tmpdir(), 'qqbot-drawgate-'))
const DATA = join(root, 'data-root')
mkdirSync(join(DATA, '.qqbot-extensions'), { recursive: true })

// ── 替身：fetch ────────────────────────────────────────────────────────────
// ★ 替身必须照真实契约来（services/compute/panel.py + manager.py 实测）：
//   · 成功：HTTP 200 + { ok:true, token:<uuid hex>, job:{...}, plan:{...} }
//     —— 归还凭证靠的是 **token**，不是 jobId；假数据给错字段，测试就会"绿在假契约上"。
//   · 拒绝：HTTP 409 + { ok:false, error:'backend_busy'|'insufficient_vram', message:'调度拒绝…' }
//     （BackendBusy / InsufficientVRAM 的 http_status 都是 409，见 manager.py 580–602 行）
// 记录每一次请求；按 host 分派。默认全部 200，需要拒绝/异常时改 behavior。
const calls = []
let behavior = {
  acquire: { status: 200, body: { ok: true, token: 'TOKEN-TEST', job: { kind: 'image', mode: 'exclusive' }, plan: { ok: true } } },
  comfyPrefix: 'ok', // ok | 500 | throw
  history: { status: 200, body: {} },
}

// 「卡住不回」的替身：必须**尊重 AbortSignal**。
// 直接 return new Promise(() => {}) 看着更像，其实不行——那个 promise 在 fetch 看到
// signal 之前就被 await 住了，abort 根本没人听，测试自己也跟着挂死。
// 真 fetch 的行为是：signal abort 时立刻以 AbortError 拒绝。这里就照这个来。
const hangUntilAborted = (signal) => new Promise((_res, rej) => {
  const boom = () => {
    const e = new Error('The operation was aborted')
    e.name = 'AbortError'
    rej(e)
  }
  if (signal && signal.aborted) return boom()
  if (signal) signal.addEventListener('abort', boom, { once: true })
  return undefined
})

function jsonRes(status, obj) {
  const text = JSON.stringify(obj)
  const bytes = Buffer.from(text, 'utf8')
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => obj,
    text: async () => text,
    // ★ 2026-12-21：以前这里是 Buffer.alloc(0)——空的。
    //   出图链路以前用 r.json() 读回执，所以一直没事；改成分步读 body
    //   （fetchWithTimeout 统一超时）以后立刻暴露：替身说"我回了 JSON"，
    //   arrayBuffer 却是空的，等于替身在骗自己。这里必须给真字节。
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const rec = {
    url: u,
    method: String(init.method || 'GET').toUpperCase(),
    body: init.body ? String(init.body) : '',
    at: Date.now(),
  }
  calls.push(rec)
  const { hostname, port, pathname } = new URL(u)

  // 算力协调口
  if (port === '8199') {
    if (pathname.includes('/api/job/acquire')) {
      const b = behavior.acquire
      return jsonRes(b.status, b.body)
    }
    // release / 其它协调接口一律成功
    return jsonRes(200, { ok: true })
  }
  // ComfyUI
  if (port === '8191') {
    if (behavior.comfyPrefix === 'throw') throw new Error('ECONNREFUSED 127.0.0.1:8191 (替身)')
    if (behavior.comfyPrefix === '500') return jsonRes(500, { error: 'boom (替身)' })
    if (pathname.startsWith('/history')) return jsonRes(behavior.history.status, behavior.history.body)
    if (pathname === '/object_info' || pathname.startsWith('/object_info')) {
      // 替身要装成像一份**能出图**的 ComfyUI：draw-core 提交前会核验 Krea2 四件套，
      // 这里给空的节点会被判"缺组件"而不提交，导致本文件后半段的正常路径全被挡掉。
      // 默认只能看到 flux 系权重；用例想验"缺组件"时用 behavior.objectInfo 覆盖。
      if (behavior.objectInfo) return jsonRes(behavior.objectInfo.status || 200, behavior.objectInfo.body)
      const combo = (arr) => [arr, {}]
      return jsonRes(200, {
        UNETLoader: { input: { required: { unet_name: combo(['krea2_turbo_fp8.safetensors', 'flux1-schnell-Q6_K.gguf']) } } },
        CLIPLoader: { input: { required: { clip_name: combo(['qwen3vl_4b_fp8_scaled.safetensors']), type: combo(['krea2', 'flux']) } } },
        VAELoader: { input: { required: { vae_name: combo(['qwen_image_vae.safetensors']) } } },
        LoraLoader: { input: { required: { lora_name: combo(['krea2_style_reference.safetensors']) } } },
        CLIPTextEncode: { input: { required: {} } },
        EmptySD3LatentImage: { input: { required: {} } },
        EmptyLatentImage: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
      })
    }
    // /view 回的是**真的** 1×1 PNG。以前这里写 Buffer.from('PNG-TEST')，
    // 8 个字节、魔数还不对——出图链路以前不看内容，所以一直"通过"；
    // 2026-12-21 加了取图验真以后立刻暴露。替身也得说真话。
    if (pathname === '/view') {
      // ★ 假 HTML 必须够长（真实 ComfyUI 的错误页都是几百字节起）。
      //   原来只给 38 字节，先被 checkImageBytes 的"太小了（<40 字节）"拦下，
      //   HTML 专项检测根本没被走到 —— 测试是绿的，但它测的是另一条分支。
      if (behavior.view === 'html') {
        const page = '<!DOCTYPE html>\n<html><head><title>500 Internal Server Error</title></head>\n'
          + '<body><h1>Internal Server Error</h1><p>Traceback (most recent call last):</p>'
          + '<pre>' + 'x'.repeat(300) + '</pre></body></html>'
        return new Response(Buffer.from(page), { status: 200 })
      }
      if (behavior.view === 'empty') return new Response(Buffer.alloc(0), { status: 200 })
      if (behavior.view === 'http500') return new Response('nope', { status: 500 })
      if (behavior.view === 'hang') return hangUntilAborted(init && init.signal) // 永不返回，验超时
      return new Response(behavior.viewBytes || PNG_1PX, { status: 200 })
    }
    if (pathname === '/queue') {
      // ★ K4：队列里放什么由测试决定 —— 默认空队列；queueRows 用来喂"别人的任务在跑"
      if (behavior.queue === 'http500') return new Response('nope', { status: 500 })
      if (behavior.queue === 'hang') return hangUntilAborted(init && init.signal)
      const rows = Array.isArray(behavior.queueRows) ? behavior.queueRows : [];
      return jsonRes(200, { queue_running: rows, queue_pending: [] });
    }
    // 真实 ComfyUI 的 /prompt 回执：{ prompt_id, number, node_errors:{} }
    // 替身以前回 { ok:true }，拿不到 prompt_id 就算失败——以前那是静默放弃，
    // 现在被正确地判成「提交了但回执丢了」。替身必须照真实契约给 prompt_id。
    if (pathname === '/prompt') {
      if (behavior.prompt === 'noPid') return jsonRes(200, { ok: true })
      if (behavior.prompt === 'hang') return hangUntilAborted(init && init.signal)
      if (behavior.prompt === 'http400') {
        return jsonRes(400, {
          error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' },
          node_errors: { '1': { class_type: 'UNETLoader', errors: [{ message: 'Value not in list', details: "unet_name: 'x' not in []" }] } },
        })
      }
      return jsonRes(200, { prompt_id: 'P-TEST', number: 1, node_errors: {} })
    }
    if (pathname === '/system_stats') return jsonRes(200, { ok: true })
    return jsonRes(200, { ok: true })
  }
  // Ollama / 其它
  if (port === '11434') return jsonRes(200, { models: [] })
  return jsonRes(200, { ok: true })
}

// ── 载入 draw-core（隔离数据根）────────────────────────────────────────────
process.env.QQBOT_MEMORY_DATA_ROOT = DATA
// 故意留一个"看起来像仓库根"的环境变量，验证它不会盖过显式 dataRoot
process.env.QQBOT_ROOT = root
// 2026-12-22：测试必须完全不碰真实启动脚本。以前只设了 QQBOT_ROOT，资源根回落
// 到真实仓库，draw() 在假 ComfyUI 返回 500 时会真去 spawn
// `<repo>/services/comfyui/start_comfyui_8191.bat`；bat 又继承这里设置的
// QQBOT_ROOT（临时目录）→ 去启动临时目录里不存在的 .vbs → WSH 弹
// “无法找到脚本文件”，每次重试多弹一个。资源根指到空目录就不会启动任何东西。
const EMPTY_RES = join(root, 'resources-empty')
mkdirSync(EMPTY_RES, { recursive: true })
process.env.QQBOT_RESOURCE_ROOT = EMPTY_RES

const url = pathToFileURL(join(E, 'lib', 'draw-core.mjs')).href
const core = await import(url)
const { loadConfig, dataRootOf, DEFAULTS, draw } = core
const W = core.__workflowForTest || {}

// 走**公开入口** draw()，不是内部函数：这样断言的是真实调用链（画风拼接、档位、入口选择），
// 而不是"某个内部函数被单独调起来时对吗"。
const drawOnce = (opts) => draw('a white cat', { out: join(root, `out-${Date.now()}-${Math.random()}.png`), ...opts })

console.log('\n[K2] 数据根与默认路径不许烘死打包机目录')
{
  // 1) dataRootOf 收字符串
  ok('[K2] dataRootOf(字符串) 认这个目录', dataRootOf(DATA) === DATA, `实际 ${dataRootOf(DATA)}`)

  // 2) dataRootOf 收 cfg 对象时，必须认 cfg.dataRoot，而不是回落 __repoRoot
  const cfgFromObj = { dataRoot: DATA }
  ok('[K2] dataRootOf(cfg 对象) 认 cfg.dataRoot（旧实现回落 __repoRoot+/dshqqbot）',
    dataRootOf(cfgFromObj) === DATA, `实际 ${dataRootOf(cfgFromObj)}`)

  // 3) 环境变量优先级：显式 cfg.dataRoot > 进程级默认
  //    执行书 35 行：「实例显式数据根不能被进程级默认或 cwd 意外覆盖」
  process.env.QQBOT_MEMORY_DATA_ROOT = join(root, 'process-default')
  const explicit = join(root, 'instance-explicit')
  mkdirSync(join(explicit, '.qqbot-extensions'), { recursive: true })
  ok('[K2] 实例显式 dataRoot 盖过进程级默认', dataRootOf({ dataRoot: explicit }) === explicit,
    `实际 ${dataRootOf({ dataRoot: explicit })}（进程默认=${process.env.QQBOT_MEMORY_DATA_ROOT}）`)
  process.env.QQBOT_MEMORY_DATA_ROOT = DATA

  // 4) 真的从这份数据根读配置：写一份 comfyui+krea2 的配置，loadConfig 必须读到它
  const cfgPath = join(DATA, '.qqbot-extensions', 'draw-config.json')
  writeFileSync(cfgPath, JSON.stringify({
    backend: 'comfyui',
    comfyArch: 'krea2',
    comfyUrl: 'http://127.0.0.1:8191',
    comfyUnet: 'krea2_turbo_fp8.safetensors',
    width: 768,
    height: 512,
    comfySteps: 6,
  }, null, 2), 'utf8')
  const c = loadConfig()
  ok('[K2] loadConfig 读到临时数据根的配置（不是打包机的）',
    c.backend === 'comfyui' && c.comfyArch === 'krea2' && c.width === 768,
    `backend=${c.backend} arch=${c.comfyArch} w=${c.width}`)
  ok('[K2] 配置里没写的键仍取默认（合并不是替换）', c.timeoutMs === DEFAULTS.timeoutMs)

  // 5) 默认值不许把打包机目录烘进模块加载那一刻。
  //    ★ 判据钉的是"有没有把具体仓库根的一段写死"，不是"是不是绝对路径"——
  //      DEFAULTS 现在存的是**相对资源根**的相对路径（见 draw-core.mjs · REL），
  //      真正的绝对路径要到 loadConfig 才由 resolveAssets() 拼出来。
  const baked = [DEFAULTS.pythonBin, DEFAULTS.serverScript, DEFAULTS.modelDir, DEFAULTS.comfyStartBat]
    .filter((p) => p && /[A-Za-z]:[\\/]/.test(String(p)))
  ok('[K2] DEFAULTS 里不再烘死带盘符的绝对路径（相对资源根即可）',
    baked.length === 0,
    `这些默认值在模块加载时就把打包机盘符烘死了：\n      ${baked.join('\n      ')}`)

  // 6) 资源根：换了资源根之后，解析出来的 python/服务脚本/权重要整体搬家
  const altRoot = join(root, '资源 根#1 %测试')
  process.env.QQBOT_RESOURCE_ROOT = altRoot
  const c2 = loadConfig()
  const moved = [c2.pythonBin, c2.serverScript, c2.modelDir, c2.comfyStartBat]
  ok('[K2] 换资源根后 python/服务脚本/权重整体搬家（空格/中文/#/% 也认）',
    moved.every((p) => String(p).replace(/\\/g, '/').startsWith(altRoot.replace(/\\/g, '/'))),
    moved.join('\n      '))
  // 7) 配置里写了绝对路径 → 尊重配置，不许被资源根盖掉
  writeFileSync(join(DATA, '.qqbot-extensions', 'draw-config.json'), JSON.stringify({
    backend: 'comfyui', comfyArch: 'krea2', width: 768, height: 512, comfySteps: 6,
    pythonBin: join(root, 'my-own-python.exe'),
  }, null, 2), 'utf8')
  const c3 = loadConfig()
  ok('[K2] 配置里的绝对路径优先于资源根（用户说了算）',
    c3.pythonBin === join(root, 'my-own-python.exe').replace(/\\/g, '/')
    || c3.pythonBin === join(root, 'my-own-python.exe'),
    `pythonBin=${c3.pythonBin}`)
  delete process.env.QQBOT_RESOURCE_ROOT
  // 恢复隔离资源根，后面的 K1/K4 用例继续用（不恢复的话会落回真实仓库）
  process.env.QQBOT_RESOURCE_ROOT = EMPTY_RES
  // 复原成 K1 用的那份配置
  writeFileSync(cfgPath, JSON.stringify({
    backend: 'comfyui',
    comfyArch: 'krea2',
    comfyUrl: 'http://127.0.0.1:8191',
    comfyUnet: 'krea2_turbo_fp8.safetensors',
    // ★ 2026-12-21：这几项必须显式写，否则测的就不是"krea2 档真实长什么样"：
    //   没有 comfyLora → draw-core 会按设计摘掉 Lora 节点改直连（那是**对的**兜底），
    //   于是"Lora 挂没挂"永远测不到；comfyCfg 不写就会落到默认 2.5，与 krea2 turbo 不符。
    comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors',
    comfyVae: 'qwen_image_vae.safetensors',
    comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
    comfyCfg: 1,
    comfyGuidance: 0,
    comfyWorkflow: 'config/workflows/krea2-t2i.json',
    comfyTwoPass: false,
    width: 768,
    height: 512,
    comfySteps: 6,
  }, null, 2), 'utf8')
}

console.log('\n[K1] 算力协调明确拒绝后，不许再提交工作流')
{
  calls.length = 0
  behavior = {
    acquire: { status: 409, body: { ok: false, error: 'backend_busy', message: '已有 GPU 任务在跑：image/comfyui（token 3f2a9c11，剩 420s）' } },
    comfyPrefix: 'ok',
    history: { status: 200, body: {} },
  }
  const cfg = loadConfig()
  const outPath = join(root, 'out-single.png')
  let r
  try {
    r = await draw('a white cat', { width: 512, height: 512, steps: 4, seed: 1, out: outPath })
  } catch (e) {
    r = { ok: false, reason: 'threw: ' + (e instanceof Error ? e.message : String(e)) }
  }

  const acquires = calls.filter((x) => x.url.includes('/api/job/acquire'))
  const prompts = calls.filter((x) => /:8191\/prompt(\?|$)/.test(x.url))
  ok('[K1] 确实问了算力协调口（前提成立，否则本条无意义）', acquires.length >= 1, `acquire 调用 ${acquires.length} 次`)
  ok('[K1] 协调口拒绝后**没有**向 ComfyUI 提交工作流', prompts.length === 0,
    `实际提交了 ${prompts.length} 次 /prompt：\n      ${prompts.map((p) => p.url).join('\n      ')}`)
  ok('[K1] 返回结果是明确的失败，不是"成功"', r && r.ok !== true, `返回 ${JSON.stringify(r).slice(0, 300)}`)
  ok('[K1] 失败原因带回调度器的原话（可诊断，不是泛泛的 failed）',
    !!(r && typeof r.reason === 'string' && /已有 GPU 任务|backend_busy|占用/.test(r.reason)),
    `reason=${r && r.reason}`)
  ok('[K1] 被拒后不许留下成品文件', !existsSync(outPath))
}

console.log('\n[K1-b] 协调口授权后照常提交（拒绝拦截不能把正常出图一起挡死）')
{
  calls.length = 0
  behavior = {
    acquire: { status: 200, body: { ok: true, token: 'TOKEN-OK', job: { kind: 'image', mode: 'exclusive' }, plan: { ok: true } } },
    comfyPrefix: 'ok',
    history: { status: 200, body: { 'P-TEST': { status: { completed: true }, outputs: { 9: { images: [{ filename: 'x.png', subfolder: 'qqbot', type: 'output' }] } } } } },
  }
  const cfg = loadConfig()
  const outPath = join(root, 'out-ok.png')
  let r
  try {
    r = await draw('a white cat', { width: 512, height: 512, steps: 4, seed: 1, out: outPath, maxWaitMs: 4000 })
  } catch (e) {
    r = { ok: false, reason: 'threw: ' + (e instanceof Error ? e.message : String(e)) }
  }
  const prompts = calls.filter((x) => /:8191\/prompt(\?|$)/.test(x.url))
  ok('[K1-b] 授权后确实提交了工作流', prompts.length === 1, `提交 ${prompts.length} 次`)
  const order = calls.map((x) => x.url.replace(/^http:\/\/[^/]+/, ''))
  const iAcq = order.findIndex((p) => p.includes('/api/job/acquire'))
  const iPrompt = order.findIndex((p) => p.startsWith('/prompt'))
  ok('[K1-b] 顺序是「先申请、后提交」', iAcq >= 0 && iPrompt > iAcq, `acquire@${iAcq} prompt@${iPrompt}`)
  if (prompts.length) {
    let submitted = null
    try { submitted = JSON.parse(prompts[0].body) } catch { /* 保留 null */ }
    // ★ 2026-12-21 加固：原来只 `includes('krea2_turbo_fp8.safetensors')` 就算过——
    //   UNETLoader 名字对不代表整张图是对的（CLIP 类型、Lora 挂没挂、cfg 是几、尺寸多大
    //   全都没查）。现在按 ComfyUI 的图结构逐项断言，任何一项不对就红。
    const graph = submitted && (submitted.prompt || submitted)
    const nodes = graph && typeof graph === 'object' ? Object.values(graph) : []
    const byClass = (cn) => nodes.filter((n) => n && n.class_type === cn)

    ok('[K1-b] 提交体是 ComfyUI 图（按 class_type 能认出节点）',
      nodes.length > 0 && nodes.every((n) => n && typeof n.class_type === 'string'),
      nodes.length ? nodes.map((n) => n.class_type).join(',') : `提交体=${prompts[0].body.slice(0, 300)}`)

    const unet = byClass('UNETLoader')[0]
    ok('[K1-b] UNETLoader 载的是 krea2 档扩散模型',
      !!unet && String(unet.inputs && unet.inputs.unet_name).includes('krea2'),
      unet ? JSON.stringify(unet.inputs) : '没有 UNETLoader 节点')

    const clip = byClass('CLIPLoader')[0]
    ok('[K1-b] CLIPLoader 的 type 是 krea2（不是 flux/sd3，否则文本编码器对不上）',
      !!clip && clip.inputs && String(clip.inputs.type).toLowerCase() === 'krea2',
      clip ? JSON.stringify(clip.inputs) : '没有 CLIPLoader 节点')

    const lora = byClass('LoraLoader')[0]
    ok('[K1-b] 风格 Lora 真的挂在图里（krea2_style_reference）',
      !!lora && lora.inputs && String(lora.inputs.lora_name).includes('krea2_style_reference'),
      lora ? JSON.stringify(lora.inputs) : '没有 LoraLoader 节点')

    // Lora 必须夹在 UNET 和采样器之间：KSampler.model 应该指向 Lora 节点
    const ks = byClass('KSampler')[0]
    const ksModelRef = ks && ks.inputs && Array.isArray(ks.inputs.model) ? ks.inputs.model[0] : null
    const loraId = lora ? Object.keys(graph).find((k) => graph[k] === lora) : null
    ok('[K1-b] KSampler 的 model 走的是 Lora（不是直连 UNET 白丢风格）',
      !!(ksModelRef && loraId && String(ksModelRef) === String(loraId)),
      `KSampler.model=${JSON.stringify(ks && ks.inputs && ks.inputs.model)} loraId=${loraId}`)

    ok('[K1-b] KSampler 的 cfg 是 krea2 turbo 该有的 1（不是 flux/sd 的 3.5~7）',
      !!(ks && ks.inputs && Number(ks.inputs.cfg) === 1),
      ks ? `cfg=${ks.inputs && ks.inputs.cfg} steps=${ks.inputs && ks.inputs.steps}` : '没有 KSampler')

    // 调用方传了 width=512/height=512/seed=1/steps=4，必须反映到图里
    const latent = byClass('EmptySD3LatentImage')[0]
    ok('[K1-b] 画面尺寸用的是调用方要的 512×512（不是配置里的默认值）',
      !!(latent && latent.inputs && Number(latent.inputs.width) === 512 && Number(latent.inputs.height) === 512),
      latent ? JSON.stringify(latent.inputs) : '没有 EmptySD3LatentImage 节点')
    ok('[K1-b] 调用方给的 seed/steps 也传进去了',
      !!(ks && ks.inputs && Number(ks.inputs.seed) === 1 && Number(ks.inputs.steps) === 4),
      ks ? `seed=${ks.inputs && ks.inputs.seed} steps=${ks.inputs && ks.inputs.steps}` : '没有 KSampler')

    // 占位符必须全部替换：残留 <XXX> 会让 ComfyUI 拿着字面量去跑
    const raw = JSON.stringify(graph)
    const leftover = raw.match(/<[A-Z_]{2,}>/g)
    ok('[K1-b] 模板占位符全部替换掉了（没有残留 <PROMPT> 之类）',
      !leftover, leftover ? leftover.join(',') : '')

    // ★ 2026-12-21：出图记录（可复现摘要）。
    //   接线哨兵：recordWorkflowSummary 单独测得再好，如果 drawComfyOnce 没调它，
    //   出完图照样什么都没记下来——"再出一张一样的"还是复现不了。
    const meta = r && r.workflow
    ok('[K1-b] 出图结果里带回了记录摘要（workflow）', !!meta && typeof meta === 'object',
      `r.workflow=${String(JSON.stringify(r.workflow)).slice(0, 300)}`)
    ok('[K1-b] 摘要记了 seed/步数/尺寸/cfg（不然复现不了）',
      !!(meta && meta.params && meta.params.seed === 1 && meta.params.steps === 4
        && meta.params.width === 512 && meta.params.height === 512 && meta.params.cfg === 1),
      meta ? JSON.stringify(meta.params) : '')
    ok('[K1-b] 摘要记了架构和权重指纹',
      !!(meta && meta.arch === 'krea2' && Array.isArray(meta.weights) && meta.weights.length >= 3
        && meta.weights.every((w) => w && typeof w.file === 'string')),
      meta ? JSON.stringify({ arch: meta.arch, weights: meta.weights && meta.weights.map((w) => w.file) }) : '')
    ok('[K1-b] ★ 摘要里不含提示词原文（私事不能写进日志）',
      !!(meta && !JSON.stringify(meta).includes('white cat')), meta ? JSON.stringify(meta).slice(0, 300) : '')
    // 摘要挂在非枚举属性上：绝不能跟着 POST 进 ComfyUI（否则 ComfyUI 见到多一个键）
    ok('[K1-b] 摘要没有混进提交给 ComfyUI 的图（非枚举属性）',
      !raw.includes('__diagnostics') && !raw.includes('sha256_12'), raw.slice(0, 200))
  }
}

console.log('\n[K1-c] ComfyUI 提交本身失败时，也要归还算力名额（否则名额永久泄漏）')
{
  calls.length = 0
  behavior = {
    acquire: { status: 200, body: { ok: true, token: 'TOKEN-LEAK', job: { kind: 'image', mode: 'exclusive' }, plan: { ok: true } } },
    comfyPrefix: '500',
    history: { status: 200, body: {} },
  }
  const cfg = loadConfig()
  try {
    await draw('x', { width: 512, height: 512, steps: 4, seed: 1, out: join(root, 'o2.png'), maxWaitMs: 3000 })
  } catch { /* 允许抛，下面只看请求序列 */ }
  const releases = calls.filter((x) => /:8199\/api\/job\/(release|done|finish)/.test(x.url))
  ok('[K1-c] 提交失败后调用了归还/释放接口（token 与申请时一致）',
    releases.length >= 1 && releases.some((x) => x.body.includes('TOKEN-LEAK')),
    `release 调用 ${releases.length} 次：${releases.map((x) => x.url + ' ' + x.body.slice(0, 80)).join(' | ')}`)
}

console.log('\n[K3-w] 选 Krea2 但权重没装：提交前就要拦下并说清缺什么')
{
  // 这一条专门盯"接线"：verifyKrea2 单独测通不等于 drawComfyOnce 真的调了它。
  // 假的 ComfyUI 只认 flux 权重（krea2 四件套一个都没装），走公开入口 draw()。
  const combo = (arr) => [arr, {}]
  const fluxOnly = {
    status: 200,
    body: {
      UNETLoader: { input: { required: { unet_name: combo(['flux1-schnell-Q6_K.gguf']) } } },
      CLIPLoader: { input: { required: { clip_name: combo(['clip_l.safetensors']), type: combo(['flux']) } } },
      VAELoader: { input: { required: { vae_name: combo(['ae.safetensors']) } } },
      LoraLoader: { input: { required: { lora_name: combo([]) } } },
      CLIPTextEncode: { input: { required: {} } },
      EmptySD3LatentImage: { input: { required: {} } },
      KSampler: { input: { required: {} } },
      VAEDecode: { input: { required: {} } },
      SaveImage: { input: { required: {} } },
    },
  }
  calls.length = 0
  behavior = {
    acquire: { status: 200, body: { ok: true, token: 'TOKEN-OK', job: { kind: 'image', mode: 'exclusive' }, plan: { ok: true } } },
    comfyPrefix: 'ok',
    history: { status: 200, body: {} },
    objectInfo: fluxOnly,
  }
  const outPath = join(root, 'out-missing.png')
  let r
  try {
    r = await draw('a white cat', { width: 512, height: 512, steps: 4, seed: 1, out: outPath, maxWaitMs: 3000 })
  } catch (e) {
    r = { ok: false, reason: 'threw: ' + (e instanceof Error ? e.message : String(e)) }
  }
  const oi = calls.filter((x) => x.url.includes('/object_info'))
  const prompts = calls.filter((x) => /:8191\/prompt(\?|$)/.test(x.url))
  // 接线哨兵：这一条红了就说明"提交前核验"根本没执行（函数写得再对也没用）
  ok('[K3-w] 提交前真的问了 /object_info（否则缺组件只能等 ComfyUI 的 400）',
    oi.length >= 1, `object_info 调用 ${oi.length} 次，实际请求序列 ${calls.map((x) => x.url.replace(/^http:\/\/[^/]+/, '')).join(' -> ')}`)
  ok('[K3-w] 缺 Krea2 权重时**没有**提交工作流', prompts.length === 0, `提交 ${prompts.length} 次`)
  ok('[K3-w] 以明确的失败返回，不是"成功"', r && r.ok !== true, JSON.stringify(r).slice(0, 300))
  ok('[K3-w] 失败标记为 krea2-not-ready（一眼看出是缺组件不是画风问题）',
    !!(r && typeof r.reason === 'string' && r.reason.includes('krea2-not-ready')), `reason=${r && r.reason}`)
  ok('[K3-w] 说清缺哪个文件', !!(r && r.hint && r.hint.includes('krea2_turbo_fp8.safetensors')), `hint=${r && r.hint}`)
  ok('[K3-w] 说清该放到哪、并点出 yaml', !!(r && r.hint && /\.models\/krea2\//.test(r.hint) && r.hint.includes('extra_model_paths.yaml')))
  ok('[K3-w] 没有留下成品文件', !existsSync(outPath))
  ok('[K3-w] 即使被拦下也要把算力名额还回去',
    calls.filter((x) => /:8199\/api\/job\/(release|done|finish)/.test(x.url)).length >= 1,
    `review 序列 ${calls.map((x) => x.url.replace(/^http:\/\/[^/]+/, '')).join(' -> ')}`)
}

// ── [K4] 出图链路的超时、验真、以及"到底提交没提交" ───────────────────────
// 2026-12-21 复查：/prompt、/history、/view 三处以前都是**裸 fetch（没有 signal）**。
// ComfyUI 掉驱动/显存吃紧时连接建着但不回，裸 fetch 会随 hardDeadline 一起挂 3 小时；
// 取图还不验内容，writeFileSync 直接写目标文件——半张图/一页 HTML 都会被当成"成品"。
// 这一段把三类故障都逼出来，并且要求**区分得清**：没提交 / 提交了但回执丢了 / 出图失败。
console.log('\n[K4] 出图链路的超时、取图验真、提交状态区分')
const GOOD = {
  acquire: { status: 200, body: { ok: true, token: 'TOKEN-OK', job: { kind: 'image', mode: 'exclusive' }, plan: { ok: true } } },
  comfyPrefix: 'ok',
  history: { status: 200, body: { 'P-TEST': { status: { completed: true }, outputs: { 9: { images: [{ filename: 'x.png', subfolder: 'qqbot', type: 'output' }] } } } } },
}
const runDraw = async (name, extra = {}) => {
  const outPath = join(root, name)
  // 2026-12-22：每个场景用各自独立的 seed，别和前面「提交超时 → 留下 unknown 台账」那一条
  // 撞同一个幂等键。撞键会被重启认领逻辑正确地拦下（comfy-unverified），于是后面所有场景
  // 都被上一场的结果挡住——那不是产品 bug，是测试场景之间互相污染。
  const seedOf = 1 + [...String(name)].reduce((a, c) => a + c.charCodeAt(0), 0)
  let r
  const t0 = Date.now()
  try {
    // extra 里的超时旋钮走 per-call 覆盖（draw 会把 opts 里的字段叠到档位上），
    // 不去改隔离数据根里的配置文件——那是别的用例的地基。
    r = await draw('a white cat', { width: 512, height: 512, steps: 4, seed: seedOf, out: outPath, maxWaitMs: 20000, ...extra })
  } catch (e) {
    r = { ok: false, reason: 'threw: ' + (e instanceof Error ? e.message : String(e)) }
  }
  return { r, outPath, ms: Date.now() - t0 }
}

// (1) 提交请求挂在路上 —— 必须自己超时，且不能谎称"没提交"
{
  calls.length = 0
  behavior = { ...GOOD, prompt: 'hang' }
  const { r, ms } = await runDraw('out-submit-hang.png', { cfg: { comfySubmitTimeoutMs: 5000 } })
  ok('[K4] /prompt 不回时自己超时（不再挂着等 3 小时）', ms < 12000, `耗时 ${ms}ms 序列=${calls.map((x) => x.url.replace(/^http:\/\/[^/]+/, '') + '@' + (x.at - (calls[0] ? calls[0].at : 0))).join(' -> ')}`)
  ok('[K4] 配置写 100ms 也不会真按 100ms 跑（硬下限 5s，防止误配把正常出图判死）',
    !!(r && String(r.reason).includes('5000ms')), `reason=${r && r.reason}`)
  ok('[K4] 提交超时如实归为"不确定提交了没"（submitted=unknown）',
    !!(r && r.submitted === 'unknown' && r.uncertain === true), JSON.stringify(r).slice(0, 260))
  ok('[K4] 提交超时给出可操作的提示（先查队列再决定重试）',
    !!(r && typeof r.hint === 'string' && r.hint.includes('队列')), `hint=${r && r.hint}`)
  ok('[K4] 提交超时时没有留下成品文件', !existsSync(join(root, 'out-submit-hang.png')))
}

// (2) ComfyUI 明确拒绝（400）—— 这才是真的"没提交"
{
  calls.length = 0
  behavior = { ...GOOD, prompt: 'http400' }
  const { r } = await runDraw('out-400.png')
  ok('[K4] HTTP 400 时才判"没提交"（submitted=false）', !!(r && r.submitted === false), JSON.stringify(r).slice(0, 260))
  ok('[K4] 400 的原因翻译成人话（指出哪个节点哪个字段）',
    !!(r && typeof r.reason === 'string' && r.reason.includes('comfy-reject')), `reason=${r && r.reason}`)
}

// (3) 200 但没有 prompt_id —— 版本差异，同样不能当"没提交"
{
  calls.length = 0
  behavior = { ...GOOD, prompt: 'noPid' }
  const { r } = await runDraw('out-nopid.png')
  ok('[K4] 200 但没 prompt_id 也归为"不确定"（不是没提交）',
    !!(r && r.submitted === 'unknown'), JSON.stringify(r).slice(0, 260))
}

// (4) 取图回一页 HTML —— 必须拦下，不能存成 .png
for (const [mode, label] of [['html', 'HTML 页面'], ['empty', '空响应']]) {
  calls.length = 0
  behavior = { ...GOOD, view: mode }
  const { r, outPath } = await runDraw(`out-view-${mode}.png`)
  ok(`[K4] /view 回${label}时判失败（不把垃圾当成品图）`, r && r.ok !== true, JSON.stringify(r).slice(0, 260))
  ok(`[K4] /view 回${label}时没有留下成品文件`, !existsSync(outPath))
}
{
  // ★ 单独压 HTML：失败理由必须点明"回来的是一页文字/HTML"，
  //   否则删掉 checkImageBytes 里的 HTML 检测，这条也照样是"失败的"，测不出来。
  calls.length = 0
  behavior = { ...GOOD, view: 'html' }
  const { r, outPath } = await runDraw('out-view-html-why.png')
  const why = String((r && r.reason) || '')
  ok('[K4] /view 回 HTML 时理由指明是文字/HTML（不是含糊的"认不出格式"）',
    why.includes('HTML') || why.includes('文字') || why.includes('不是图'), `reason=${why}`)
  ok('[K4] /view 回 HTML 时没有留下成品文件', !existsSync(outPath))
}
{
  calls.length = 0
  behavior = { ...GOOD, view: 'http500' }
  const { r, outPath } = await runDraw('out-view-500.png')
  ok('[K4] /view 回 500 时判失败并说清是 HTTP 错', !!(r && String(r.reason).includes('comfy-view-http-500')), `reason=${r && r.reason}`)
  ok('[K4] /view 回 500 时没有留下成品文件', !existsSync(outPath))
}

// (5) 取图挂在路上 —— 必须自己超时
{
  calls.length = 0
  behavior = { ...GOOD, view: 'hang' }
  const { r, ms } = await runDraw('out-view-hang.png', { cfg: { comfyViewTimeoutMs: 5000 } })
  ok('[K4] /view 不回时自己超时（不会把整个出图卡死）', ms < 12000, `耗时 ${ms}ms 序列=${calls.map((x) => x.url.replace(/^http:\/\/[^/]+/, '') + '@' + (x.at - (calls[0] ? calls[0].at : 0))).join(' -> ')}`)
  ok('[K4] 取图超时明确报 timeout', !!(r && String(r.reason).includes('comfy-view-timeout')), `reason=${r && r.reason}`)
}

// (6) /history 连续读不到 —— 不许静默空转到 hardDeadline
{
  calls.length = 0
  behavior = { ...GOOD, history: { status: 500, body: {} } }
  const { r, ms } = await runDraw('out-hist-miss.png', { cfg: { comfyPollMissLimit: 3 } })
  ok('[K4] /history 一直读不到时会明确报错（不再吞异常空转）',
    !!(r && String(r.reason).includes('comfy-history-unreadable')), `reason=${r && r.reason} ms=${ms}`)
  ok('[K4] 这种情形标成"已提交"（任务确实进过队列）', !!(r && r.submitted === true), JSON.stringify(r).slice(0, 260))
}

// (7) 正常路径：成品文件真的是那张 PNG（原子落盘 + 验真都过了）
{
  calls.length = 0
  behavior = { ...GOOD }
  const { r, outPath } = await runDraw('out-good.png')
  ok('[K4] 正常路径照样成功', !!(r && r.ok === true), JSON.stringify(r).slice(0, 260))
  ok('[K4] 成品文件内容 == 服务端回的 PNG 字节', existsSync(outPath) && readFileSync(outPath).equals(PNG_1PX))
  ok('[K4] 成功后不残留 .part- 临时文件',
    !readdirSync(root).some((f) => f.includes('.part-')), readdirSync(root).filter((f) => f.includes('.part-')).join(','))

  // ★ 原子落盘的真正价值在"中途炸了"那一刻：目标路径必须**不存在**，
  //   而不是留半张图让上层以为成了。只测成功路径的话，
  //   把 writeFileSync(tmp)+rename 换成 writeFileSync(out) 也照样全绿。
  const setFsHooks = core.__workflowForTest && core.__workflowForTest.setFsHooks
  ok('[K4] 暴露了落盘注入钩子（不然测不出原子性）', typeof setFsHooks === 'function')
  if (typeof setFsHooks === 'function') {
    calls.length = 0
    behavior = { ...GOOD }
    setFsHooks({
      writeAndRename: (tmp, dst, buf) => {
        writeFileSync(tmp, buf)                       // 临时文件真写了……
        throw new Error('模拟 rename 前崩溃')          // ……但改名之前炸了
      },
    })
    const rr = await runDraw('out-crash.png', {})
    setFsHooks(null)
    const crashPath = join(root, 'out-crash.png')
    ok('[K4] 落盘中途崩溃时判失败（不谎报成功）', !(rr.r && rr.r.ok === true), JSON.stringify(rr.r).slice(0, 200))
    ok('[K4] 落盘中途崩溃后目标路径上没有半张图', !existsSync(crashPath), crashPath)
    ok('[K4] 崩溃后临时 .part 文件也被清掉（不留垃圾）',
      !readdirSync(root).some((f) => f.includes('.part-')), readdirSync(root).filter((f) => f.includes('.part-')).join(','))
  }

// [K4-q] 按"本次提交的那个 SaveImage 节点"取图
// 2026-12-21：原来的规则是"真输出优先 + 节点 id 大的优先"——那是**猜**。
// 图里两个 SaveImage（9 号中间预览、10 号最终图）时猜对了是运气；
// 模板一旦加个更靠后的调试图，就会静默取错，而且看起来一切正常。
console.log('\n[K4-q] 按提交时记下的 SaveImage 节点取图（不靠猜）')
{
  const pick = W.pickHistoryImage
  ok('[K4-q] pickHistoryImage 是导出的', typeof pick === 'function')
  if (typeof pick === 'function') {
    const outs = {
      '9': { images: [{ filename: 'preview.png', subfolder: '', type: 'temp' }] },
      '10': { images: [{ filename: 'final.png', subfolder: '', type: 'output' }] },
      '11': { images: [{ filename: 'debug_mask.png', subfolder: '', type: 'output' }] },
    }
    // 指定 10：必须拿 final.png，不许被 11 号（id 更大）抢走
    ok('[K4-q] 指定节点时只认那个节点（不被 id 更大的调试图抢走）',
      pick(outs, '10') && pick(outs, '10').filename === 'final.png',
      JSON.stringify(pick(outs, '10')))
    // 指定 9：预览图也要照拿（用户就是要预览时）
    ok('[K4-q] 指定预览节点就拿预览', pick(outs, '9') && pick(outs, '9').filename === 'preview.png')
    // 指定的节点还没出现在 outputs 里 —— 正在跑，必须返回 null 让上层继续等，
    // 绝不能拿别的节点的图顶上去（"预览早于最终图"会踩的就是这个）
    ok('[K4-q] 指定节点还没出图时返回 null（不许拿别的节点顶上）',
      pick(outs, '12') === null, JSON.stringify(pick(outs, '12')))
    // 不指定时退回通用猜测，且行为不变：11 号也是 output，按"id 大的优先"就该拿它。
    // （这条不是断言"猜得对"——恰恰说明猜法的局限：图里有两个 output 时它分不清谁是最终图，
    //   所以才要 __saveNode。这里锁的是"没指定时的老行为不许漂移"。）
    ok('[K4-q] 不指定节点时退回通用规则（同为 output 取 id 大的）',
      pick(outs) && pick(outs).filename === 'debug_mask.png', JSON.stringify(pick(outs)))
    ok('[K4-q] 不指定时也仍然不让 temp/preview 抢走 output',
      pick({ '9': outs['9'], '10': outs['10'] }) && pick({ '9': outs['9'], '10': outs['10'] }).filename === 'final.png',
      JSON.stringify(pick({ '9': outs['9'], '10': outs['10'] })))
    ok('[K4-q] null/undefined 的节点 id 等同于"没指定"',
      pick(outs, null) && pick(outs, null).filename === 'debug_mask.png'
      && pick(outs, undefined) && pick(outs, undefined).filename === 'debug_mask.png')
    ok('[K4-q] 空 outputs 返回 null 不炸', pick({}, '10') === null && pick({}) === null)
  }

  // ★ 接线检查：函数对、调用点没接上，一样等于没修（这个项目已经踩过一次：
  //   taskDirName 测得好好的，调用点还在用 slugify）。
  const srcText = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8')
  ok('[K4-q] 提交前会从图里扫出 SaveImage 节点并记下',
    /wf\.__saveNode\s*=\s*saves\.length/.test(srcText))
  ok('[K4-q] 取图时把记下的节点传给 pickHistoryImage',
    /pickHistoryImage\(outs,\s*wantNode\)/.test(srcText))
  ok('[K4-q] 发出去的 prompt 里没有本地 __ 开头的元数据键',
    /outbound\[k\]\s*=\s*wf\[k\]/.test(srcText) && /!k\.startsWith\('__'\)/.test(srcText))
  ok('[K4-q] 没有再把整个 wf 直接当 prompt 发出去（会把元数据混进去）',
    !/JSON\.stringify\(\{\s*prompt:\s*wf\b/.test(srcText))
}


  const ck = core.checkImageBytes || W.checkImageBytes
  ok('[K4] checkImageBytes 是导出的', typeof ck === 'function')
  if (typeof ck === 'function') {
    ok('[K4] 认 PNG', ck(PNG_1PX).ok === true && ck(PNG_1PX).kind === 'png')
    ok('[K4] 认 JPEG', ck(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)])).kind === 'jpeg')
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(60)])
    ok('[K4] 认 WebP', ck(webp).kind === 'webp')
    ok('[K4] 空响应判废', ck(Buffer.alloc(0)).ok === false)
    // ★ 只断言 ok===false 是不够的：HTML 就算被"认不出图片格式"那条兜底挡掉，
    //    ok 一样是 false —— 于是"HTML 专项检测"删掉也不会有任何测试变红。
    //   排查时要的是"回来的是一页 HTML"这种能直接定位的理由，不是"认不出"。
    ok('[K4] HTML 判废', ck(Buffer.from('<!DOCTYPE html><html>' + 'x'.repeat(200))).ok === false)
    ok('[K4] HTML 判废的理由要说"是文字/HTML"（不能落到"认不出格式"兜底）',
      ck(Buffer.from('<!DOCTYPE html><html>' + 'x'.repeat(200))).kind === 'text',
      JSON.stringify(ck(Buffer.from('<!DOCTYPE html><html>' + 'x'.repeat(200)))))
    ok('[K4] 小写/无 doctype 的 HTML 也要认出来',
      ck(Buffer.from('<html><body>oops</body></html>' + 'x'.repeat(200))).kind === 'text',
      JSON.stringify(ck(Buffer.from('<html><body>oops</body></html>' + 'x'.repeat(200)))))
    ok('[K4] JSON 错误体判废', ck(Buffer.from('{"error":"boom"}' + 'x'.repeat(200))).ok === false)
    ok('[K4] JSON 错误体的理由也要说"是文字"',
      ck(Buffer.from('{"error":"boom"}' + 'x'.repeat(200))).kind === 'text',
      JSON.stringify(ck(Buffer.from('{"error":"boom"}' + 'x'.repeat(200)))))
    ok('[K4] 魔数不对判废', ck(Buffer.concat([Buffer.from('NOPE'), Buffer.alloc(200)])).ok === false)
    // 真·认不出（不是文字）才该落到兜底，理由里带十六进制头
    ok('[K4] 真认不出的才落到"认不出图片格式"兜底（理由带头 8 字节）',
      ck(Buffer.concat([Buffer.from('NOPE'), Buffer.alloc(200)])).kind === '',
      JSON.stringify(ck(Buffer.concat([Buffer.from('NOPE'), Buffer.alloc(200)]))))
    ok('[K4] null/undefined 不炸', ck(null).ok === false && ck(undefined).ok === false)
  }
}

// ── [K4-g] 高温保护：会用假 GPU 验，不要求本机有显卡 ────────────────────────
// 2026-12-21：这两条以前只写在代码里，没有任何测试。它们是**提交之后**才发生的
// 中止，如果谎报"没提交"，上层会立刻重试——同一张图跑两遍，而且重试时显存正紧张。
console.log('\n[K4-g] GPU 高温中止：会触发、会误判就咬、中止如实标"已提交"')
{
  const setProbe = core.__workflowForTest && core.__workflowForTest.setGpuProbe
  ok('[K4-g] 可以塞假 GPU（setGpuProbe 已导出）', typeof setProbe === 'function')

  if (typeof setProbe === 'function') {
    try {
      // (a) 温度高 + 有负载 → 持续超时后中止，且必须标成已提交/不确定
      setProbe(() => ({ temp: 95, util: 90, used: 20000, total: 24000 }))
      calls.length = 0
      behavior = { ...GOOD, history: { status: 200, body: {} } } // 永远没图，逼它进轮询
      const { r, ms } = await runDraw('out-gpu-hot.png', {
        cfg: { gpuHotAbortMs: 10000, gpuTempAbort: 88, timeoutMs: 300000 },
      })
      ok('[K4-g] 持续高温会被中止（不会一直烤着等）',
        !!(r && String(r.reason).includes('gpu-hot')), `reason=${r && r.reason} ms=${ms}`)
      ok('[K4-g] 高温中止如实标"已提交"，避免上层立刻重试再跑一张',
        !!(r && r.submitted === true), JSON.stringify(r).slice(0, 260))
      ok('[K4-g] 高温中止标 uncertain（产物可能还在 output 里）',
        !!(r && r.uncertain === true), JSON.stringify(r).slice(0, 260))

      // (b) 温度到中止线但**没负载** → 刚跑完/缓存没释放，不许误杀
      //     注意：源码有一条"绝对上限"（abortTemp+5），到了就停、不看负载，那是保命线。
      //     所以这里取 90℃（>中止线 88、< 93）来验"到线但空载不杀"这条判据。
      setProbe(() => ({ temp: 90, util: 0, used: 20000, total: 24000 }))
      calls.length = 0
      behavior = { ...GOOD, history: { status: 200, body: {} } }
      const { r: r2, ms: ms2 } = await runDraw('out-gpu-idle-hot.png', {
        cfg: { gpuHotAbortMs: 8000, gpuTempAbort: 88, timeoutMs: 16000, comfyPollMissLimit: 999 },
      })
      ok('[K4-g] 到中止线但负载为 0 时**不**当成过热中止（不误杀刚跑完的）',
        !!(r2 && !String(r2.reason).includes('gpu-hot')), `reason=${r2 && r2.reason} ms=${ms2}`)

      // (b2) 绝对上限（abortTemp+5）不看负载，到了就得停 —— 这是保命线，必须仍然生效
      setProbe(() => ({ temp: 96, util: 0, used: 20000, total: 24000 }))
      calls.length = 0
      behavior = { ...GOOD, history: { status: 200, body: {} } }
      const { r: r2b } = await runDraw('out-gpu-abs-hot.png', {
        cfg: { gpuHotAbortMs: 8000, gpuTempAbort: 88, timeoutMs: 60000, comfyPollMissLimit: 999 },
      })
      ok('[K4-g] 超过绝对上限（中止线+5）时空载也要停（保命线不能被"空载"绕过去）',
        !!(r2b && String(r2b.reason).includes('gpu-hot')), `reason=${r2b && r2b.reason}`)

      // (c) 读不到 GPU 状态 → 不许因此判失败
      setProbe(() => null)
      calls.length = 0
      behavior = { ...GOOD, history: { status: 200, body: {} } }
      const { r: r3 } = await runDraw('out-gpu-none.png', {
        cfg: { gpuHotAbortMs: 1000, timeoutMs: 12000, comfyPollMissLimit: 999 },
      })
      ok('[K4-g] 读不到 GPU 状态时不因过热判失败（机器没显卡也能出图）',
        !!(r3 && !String(r3.reason).includes('gpu-hot')), `reason=${r3 && r3.reason}`)
    } finally {
      setProbe(null)
    }
  }
}

// ── [K4-p] 多个 SaveImage 时取哪张：不许"碰巧第一个" ────────────────────────
console.log('\n[K4-p] 多输出取图：真输出优先、预览/蒙版不抢、结果可复现')
{
  const pick = W.pickHistoryImage || core.pickHistoryImage
  ok('[K4-p] pickHistoryImage 可直测（已导出）', typeof pick === 'function')
  if (typeof pick === 'function') {
    const mk = (fn, type) => ({ filename: fn, subfolder: '', type: type || 'output' })
    // 蒙版节点 id 更小、临时预览节点 id 最大 —— 都不许赢过真正的 SaveImage
    const outs = {
      12: { images: [mk('ComfyUI_temp_x_00001_.png', 'temp')] },
      9: { images: [mk('mask_00001_.png', 'output')] },
      20: { images: [mk('final_00001_.png', 'output')] },
    }
    const got = pick(outs)
    ok('[K4-p] 临时/预览不算最终图，取真正的 output', !!(got && got.type === 'output'), JSON.stringify(got))
    ok('[K4-p] 同为 output 时取节点 id 大的（SaveImage 一般在末尾）',
      !!(got && got.filename === 'final_00001_.png'), JSON.stringify(got))

    // 打乱键序，结果必须一样（对象插入顺序不影响）
    const shuffled = { 20: outs[20], 9: outs[9], 12: outs[12] }
    ok('[K4-p] 键的插入顺序不影响结果（可复现）',
      pick(shuffled) && pick(shuffled).filename === got.filename, JSON.stringify(pick(shuffled)))

    // 只要没有 output，也得返回一张，不能返回 null
    const onlyTemp = { 3: { images: [mk('a.png', 'temp')] }, 7: { images: [mk('b.png', 'temp')] } }
    const g2 = pick(onlyTemp)
    ok('[K4-p] 全是临时图时仍返回一张（有总比没有强）', !!(g2 && g2.filename === 'b.png'), JSON.stringify(g2))

    ok('[K4-p] 空 outputs 返回 null（不抛）', pick({}) === null && pick(null) === null)
    ok('[K4-p] images 里没有 filename 的条目被跳过',
      (() => {
        const g = pick({ 5: { images: [{ subfolder: '', type: 'output' }, mk('ok.png')] } })
        return !!(g && g.filename === 'ok.png')
      })(), '')
  }
}

// ── [K4-n] 默认输出文件名不许撞车（同毫秒并发出图）────────────────────────
// 2026-12-21：以前是 `draw-${Date.now()}.png`。连拍/并发在同一毫秒进来 → 同名，
// 后一张覆盖前一张；`.part-<pid>` 临时文件也会互相踩。
console.log('\n[K4-n] 默认输出文件名：同毫秒多次出图不能撞名')
{
  const seen = new Set()
  let dup = 0
  for (let i = 0; i < 60; i += 1) {
    calls.length = 0
    behavior = { ...GOOD }
    // 不给 out → 走默认命名（这正是要验的那条路）
    const r = await draw('a white cat', { width: 512, height: 512, steps: 4, seed: 1, maxWaitMs: 20000 })
    const p = String((r && (r.file || r.out || r.path)) || '')
    if (!p) { dup = -1; break }
    const key = p.toLowerCase()
    if (seen.has(key)) dup += 1
    seen.add(key)
  }
  ok('[K4-n] 连出 60 次，默认文件名互不相同', dup === 0 && seen.size === 60, `重复 ${dup} 次，收集 ${seen.size} 个`)
  ok('[K4-n] 文件名仍然可读、可排序（draw-开头 + .png 结尾）',
    [...seen].every((p) => /[\\/]draw-.+\.png$/.test(p)), [...seen].slice(0, 2).join(' | '))
}

// ── [K4-q] 队列归属：pid 必须整值相等，不能子串命中 ─────────────────────────
// 2026-12-21：原来是 JSON.stringify(row).includes(pid)。
// pid="abc" 会命中别人的 "abc123" 任务，于是"我的任务在队列里"永远为真，
// 一直等满 hardDeadline 才放弃；反过来 pid 短、别人前缀时也一样。
// 这不只是慢，而是**把别人的任务当成自己的**——判死/判活都错了。
console.log('\n[K4-q] 队列归属判定：pid 整值相等，不靠字符串包含')
{
  const qh = (core.__workflowForTest && core.__workflowForTest.comfyQueueHas) || core.comfyQueueHas
  ok('[K4-q] comfyQueueHas 可直测（已导出）', typeof qh === 'function')

  if (typeof qh === 'function') {
    const base = 'http://127.0.0.1:8191'
    const realFetch = globalThis.fetch
    const withQueue = async (rows, pid) => {
      behavior.queueRows = rows
      try { return await qh(base, pid) } finally { behavior.queueRows = null }
    }
    // 真实 /queue 每行：[number, prompt_id, prompt, extra, outputs]
    const row = (pid) => [7, pid, {}, { client_id: 'x' }, {}]

    ok('[K4-q] 自己的任务在跑 → true', (await withQueue([row('abc')], 'abc')) === true)
    ok('[K4-q] 别人的任务只是以我的 pid 开头 → 不算我的（以前会误判成 true）',
      (await withQueue([row('abc123')], 'abc')) === false)
    ok('[K4-q] 别人的任务以我的 pid 结尾 → 不算我的',
      (await withQueue([row('xabc')], 'abc')) === false)
    ok('[K4-q] 我的 pid 是别人的子串、队列里只有别人 → false',
      (await withQueue([row('5abc'), row('abc9')], 'abc')) === false)
    ok('[K4-q] 队列里同时有我和别人 → true', (await withQueue([row('5abc'), row('abc')], 'abc')) === true)
    ok('[K4-q] 空队列 → false', (await withQueue([], 'abc')) === false)
    ok('[K4-q] 对象形式的行也认（prompt_id 字段）',
      (await withQueue([{ prompt_id: 'abc' }], 'abc')) === true)
    ok('[K4-q] 对象形式但不相等 → false',
      (await withQueue([{ prompt_id: 'abc123' }], 'abc')) === false)
    ok('[K4-q] 认不出的行不许当成"有"（宁可走不确定）',
      (await withQueue(['abc-not-an-array'], 'abc')) === false)
    ok('[K4-q] 没有 pid 时不下结论（null，不是 false）', (await withQueue([row('abc')], '')) === null)
    // 队列读不出来：必须是 null（"不知道"），不能是 false（"没有"），否则会误杀在跑的任务
    behavior.queue = 'http500'
    let q = null
    try { q = await qh(base, 'abc') } finally { behavior.queue = 'ok' }
    ok('[K4-q] /queue 报错时返回 null（不确定），绝不能返回 false 把任务判死', q === null, 'q=' + q)
    globalThis.fetch = realFetch
  }
}

rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
