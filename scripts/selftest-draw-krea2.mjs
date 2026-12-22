#!/usr/bin/env node
/**
 * 离线回归：Krea2 工作流构建（P1-e · 唯一事实源）
 *
 * 为什么单独有这个文件：
 *   selftest-draw-jobgate.mjs 已经断言"提交给协调口的那张图是对的"，但它测的是
 *   **一条**顺利路径。工作流这件事有一堆分支，每一个错了都会出问题，而且表现形式
 *   都不是"报错"而是"图不对/悄悄退化成默认画风"：
 *     · 模板文件缺了/坏了 → 必须退到内置图，并且**说出来**（不能装作读过文件）
 *     · 占位符没替换干净 → ComfyUI 拿到字面量 "<SEED>"，要么报错要么乱跑
 *     · 配了 lora 但模板没 lora 节点 → 旧代码装作挂上了，实际从没加载
 *     · 没配 lora 但模板有节点 → 必须摘节点改直连，不能留个空 lora_name
 *     · 二采开关 → 不该改模板已经自己写好二采的图
 *
 * 用法：node scripts/selftest-draw-krea2.mjs        （全绿 exit 0）
 * 依赖：只读仓库里的 config/workflows/krea2-t2i.json 的**副本**，不动原文件。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const CORE = join(REPO, 'dshqqbot/.qqbot-extensions/lib/draw-core.mjs')
const PY = process.env.QQBOT_PY || process.env.QQBOT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')

let pass = 0
let fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}

if (!existsSync(CORE)) {
  console.log(`找不到 ${CORE}`)
  process.exit(1)
}

// 资源根指向仓库，工作流模板才读得到；各用例会按需覆盖 cfg.comfyWorkflow
process.env.QQBOT_RESOURCE_ROOT = REPO
const { __workflowForTest: W } = await import(pathToFileURL(CORE).href)

const ROOT = mkdtempSync(join(tmpdir(), 'krea2-'))
const REAL_WF = join(REPO, 'config/workflows/krea2-t2i.json')
const base = {
  comfyArch: 'krea2',
  comfyUnet: 'krea2_turbo_fp8.safetensors',
  comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors',
  comfyVae: 'qwen_image_vae.safetensors',
  comfyCfg: 1,
  comfyGuidance: 0,
  comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
  comfyTwoPass: false,
  comfyWorkflow: REAL_WF,
}
const build = (cfg, over = {}) => W.krea2({ ...base, ...cfg },
  over.prompt ?? 'a white cat', over.negative ?? 'lowres',
  over.width ?? 1024, over.height ?? 1024,
  over.steps ?? 8, over.seed ?? 42, over.cfg ?? 1)
const classes = (wf) => Object.values(wf).filter((n) => n && n.class_type).map((n) => n.class_type)
const byClass = (wf, cn) => Object.entries(wf).filter(([, n]) => n && n.class_type === cn)

console.log('\n[1] 读真模板时：节点齐全、连线正确、诊断说清楚来源')
{
  const wf = build({})
  const d = wf.__diagnostics
  ok('来源是工作流文件（不是内置兜底）', d.source.startsWith('workflow-file'), `source=${d.source}`)
  ok('诊断里带上了文件路径且文件真的存在', !!d.file && existsSync(d.file), `file=${d.file}`)
  ok('没有 fallbackReason（正常路径不该有理由）', d.fallbackReason === '', `fallbackReason=${d.fallbackReason}`)
  const need = ['UNETLoader', 'CLIPLoader', 'VAELoader', 'LoraLoader', 'CLIPTextEncode', 'EmptySD3LatentImage', 'KSampler', 'VAEDecode', 'SaveImage']
  const have = classes(wf)
  const miss = need.filter((c) => !have.includes(c))
  ok('九类节点一个不少', miss.length === 0, `缺：${miss.join(',')}（实际：${have.join(',')}）`)

  const [loraId, lora] = byClass(wf, 'LoraLoader')[0] || []
  ok('Lora 名字来自配置（以配置为准，不是模板里的示例）',
    lora && lora.inputs.lora_name === 'krea2_style_reference.safetensors', lora ? JSON.stringify(lora.inputs) : '无 LoraLoader')
  ok('Lora 的 model 输入接的是 UNET 节点',
    !!(lora && Array.isArray(lora.inputs.model) && wf[lora.inputs.model[0]] && wf[lora.inputs.model[0]].class_type === 'UNETLoader'),
    lora ? JSON.stringify(lora.inputs.model) : '')
  ok('Lora 的 clip 输入接的是 CLIP 节点',
    !!(lora && Array.isArray(lora.inputs.clip) && wf[lora.inputs.clip[0]] && wf[lora.inputs.clip[0]].class_type === 'CLIPLoader'),
    lora ? JSON.stringify(lora.inputs.clip) : '')

  const ks = byClass(wf, 'KSampler')[0]
  ok('KSampler.model 走 Lora（不是直连 UNET）',
    !!(ks && String(ks[1].inputs.model[0]) === String(loraId)), ks ? `model=${JSON.stringify(ks[1].inputs.model)} loraId=${loraId}` : '无 KSampler')
  ok('两个 CLIPTextEncode 的 clip 都从 Lora 取（slot 1）',
    byClass(wf, 'CLIPTextEncode').length === 2 &&
    byClass(wf, 'CLIPTextEncode').every(([, n]) => String(n.inputs.clip[0]) === String(loraId) && n.inputs.clip[1] === 1),
    JSON.stringify(byClass(wf, 'CLIPTextEncode').map(([, n]) => n.inputs.clip)))

  const clip = byClass(wf, 'CLIPLoader')[0]
  ok('CLIPLoader.type 是 krea2', !!(clip && clip[1].inputs.type === 'krea2'), clip ? JSON.stringify(clip[1].inputs) : '')
  ok('诊断里的 lora 字段与实际节点一致', d.lora === 'krea2_style_reference.safetensors', `d.lora=${d.lora}`)
  ok('没有二采时 twoPass=false 且确实没有 20/21 节点', d.twoPass === false && !wf['20'] && !wf['21'], `twoPass=${d.twoPass}`)
  ok('__diagnostics 不可枚举（不会被当成节点发给 ComfyUI）',
    !Object.keys(wf).includes('__diagnostics') && Object.keys(wf).every((k) => /^\d+$/.test(k) || k.startsWith('_') === false),
    Object.keys(wf).join(','))
}

console.log('\n[2] 占位符全部替换（不许残留 <XXX>，数值位必须是 number）')
{
  const wf = build({}, { prompt: '一只鲸鱼', negative: 'blurry', width: 832, height: 1216, steps: 7, seed: 12345, cfg: 1 })
  const raw = JSON.stringify(wf)
  const left = raw.match(/<[A-Z_]{2,}>/g)
  ok('整张图里没有残留占位符', !left, left ? left.join(',') : '')
  const ks = byClass(wf, 'KSampler')[0][1]
  ok('seed 是数字且等于传入值', ks.inputs.seed === 12345 && typeof ks.inputs.seed === 'number', `seed=${JSON.stringify(ks.inputs.seed)}`)
  ok('steps 是数字且等于传入值', ks.inputs.steps === 7 && typeof ks.inputs.steps === 'number', `steps=${JSON.stringify(ks.inputs.steps)}`)
  ok('cfg 是数字且等于传入值', ks.inputs.cfg === 1 && typeof ks.inputs.cfg === 'number', `cfg=${JSON.stringify(ks.inputs.cfg)}`)
  const lat = byClass(wf, 'EmptySD3LatentImage')[0][1]
  ok('宽高是数字且等于传入值', lat.inputs.width === 832 && lat.inputs.height === 1216,
    `w=${JSON.stringify(lat.inputs.width)} h=${JSON.stringify(lat.inputs.height)}`)
  ok('正向提示词进了图（中文不被转义成 ?）', raw.includes('一只鲸鱼'))
  ok('负向提示词进了图', raw.includes('blurry'))

  // 小数宽高要四舍五入成整数（ComfyUI 只吃 int）
  const wf2 = build({}, { width: 832.6, height: 1215.4 })
  const lat2 = byClass(wf2, 'EmptySD3LatentImage')[0][1]
  ok('小数宽高被取整（不把 832.6 发给 ComfyUI）',
    lat2.inputs.width === 833 && lat2.inputs.height === 1215,
    `w=${JSON.stringify(lat2.inputs.width)} h=${JSON.stringify(lat2.inputs.height)}`)
}

console.log('\n[3] 改配置要反映到图上（width/steps/cfg 不是写死在模板里的）')
{
  const a = build({}, { width: 512, height: 640, steps: 4, cfg: 2 })
  const b = build({}, { width: 1280, height: 720, steps: 20, cfg: 3.5 })
  const latA = byClass(a, 'EmptySD3LatentImage')[0][1].inputs
  const latB = byClass(b, 'EmptySD3LatentImage')[0][1].inputs
  ok('两组不同尺寸确实产出不同 latent 尺寸',
    latA.width === 512 && latB.width === 1280 && latA.height === 640 && latB.height === 720,
    `A=${latA.width}x${latA.height} B=${latB.width}x${latB.height}`)
  const ksA = byClass(a, 'KSampler')[0][1].inputs
  const ksB = byClass(b, 'KSampler')[0][1].inputs
  ok('两组不同 steps/cfg 确实产出不同采样参数',
    ksA.steps === 4 && ksB.steps === 20 && ksA.cfg === 2 && ksB.cfg === 3.5,
    `A steps=${ksA.steps} cfg=${ksA.cfg} / B steps=${ksB.steps} cfg=${ksB.cfg}`)
}

console.log('\n[4] 工作流文件不存在/损坏 → 退到内置图，并且明确报出原因')
{
  const missing = join(ROOT, 'nope', 'krea2.json')
  const wf = build({ comfyWorkflow: missing })
  const d = wf.__diagnostics
  ok('来源标成 builtin-fallback', d.source === 'builtin-fallback', `source=${d.source}`)
  ok('fallbackReason 非空（能被日志/返回值带出去）', !!d.fallbackReason, `reason=${JSON.stringify(d.fallbackReason)}`)
  ok('兜底图本身也能用（节点齐全、占位符替换干净）',
    classes(wf).length >= 9 && !JSON.stringify(wf).match(/<[A-Z_]{2,}>/g),
    classes(wf).join(','))

  // 坏 JSON
  const badDir = join(ROOT, 'bad'); mkdirSync(badDir, { recursive: true })
  const badFile = join(badDir, 'krea2.json')
  writeFileSync(badFile, '{ "1": { "class_type": ', 'utf8')
  const wf2 = build({ comfyWorkflow: badFile })
  ok('坏 JSON 也退到兜底，且 reason 里能看出是解析失败',
    wf2.__diagnostics.source === 'builtin-fallback' && /JSON|Unexpected|position/i.test(wf2.__diagnostics.fallbackReason),
    `reason=${wf2.__diagnostics.fallbackReason}`)

  // 带不认识的占位符：不能把 "<FOO>" 发给 ComfyUI
  const weird = join(badDir, 'weird.json')
  writeFileSync(weird, JSON.stringify({
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_turbo_fp8.safetensors' } },
    '7': { class_type: 'KSampler', inputs: { seed: '<SEED>', steps: '<STEPS>', cfg: 1, model: ['1', 0], note: '<MYSTERY>' } },
  }), 'utf8')
  let threw = null
  let wf3 = null
  try { wf3 = build({ comfyWorkflow: weird }) } catch (e) { threw = e instanceof Error ? e.message : String(e) }
  const leaked = wf3 ? JSON.stringify(wf3).match(/<[A-Z_]{2,}>/g) : null
  ok('模板用了不认识的占位符时明确报错（不把问号发给 ComfyUI）',
    !!threw && /MYSTERY|未知占位符/.test(threw) && !leaked,
    threw ? `抛出：${threw}` : `没有抛错，图里残留 ${leaked}`)
}

console.log('\n[5] Lora 的三种情形：配了 / 没配 / 模板压根没有节点')
{
  // 配了但强度为 0 → 视为没配（0 强度的 lora 等于不挂，别留个假的节点）
  const wfZero = build({ comfyLora: { name: 'krea2_style_reference.safetensors', strength: 0 } })
  const lz = byClass(wfZero, 'LoraLoader')[0]
  ok('强度 0 时按"没配"处理：摘掉 Lora 节点',
    !lz && !classes(wfZero).includes('LoraLoader'), lz ? `仍有 LoraLoader：${JSON.stringify(lz[1].inputs)}` : '')
  ok('摘掉 Lora 后 KSampler 直连 UNET',
    String(byClass(wfZero, 'KSampler')[0][1].inputs.model[0]) ===
    byClass(wfZero, 'UNETLoader')[0][0],
    `model=${JSON.stringify(byClass(wfZero, 'KSampler')[0][1].inputs.model)}`)
  // CLIPLoader.RETURN_TYPES 只有一个 "CLIP"（ComfyUI nodes.py），输出口只有 slot 0。
  // 2026-12-22 修正：测试原来断言 slot 1（和命令模板 _lora_note 的同一处笔误），
  // 摘掉 LoRA 后会生成 ComfyUI 直接拒掉的图（不存在的输出槽）。按真实签名断言 slot 0。
  const clipIdZero = byClass(wfZero, 'CLIPLoader')[0][0]
  const clipsZero = byClass(wfZero, 'CLIPTextEncode').map(([, n]) => n.inputs.clip)
  ok('摘掉 Lora 后两个文本编码器改为直连 CLIP 的唯一输出口（slot 0）',
    clipsZero.length === 2 && clipsZero.every((c) => String(c[0]) === String(clipIdZero) && c[1] === 0),
    `期望全部 [${JSON.stringify(clipIdZero)},0]，实际 ${JSON.stringify(clipsZero)}`)
  ok('__diagnostics.lora 为空（说明本地没挂风格 lora）', wfZero.__diagnostics.lora === '', `lora=${JSON.stringify(wfZero.__diagnostics.lora)}`)

  // 配了具体 lora → 名字与强度都以配置为准（模板里写什么都覆盖掉）
  const wfOwn = build({ comfyLora: { name: 'my_own_style.safetensors', strength: 0.75 } })
  const lo = byClass(wfOwn, 'LoraLoader')[0][1]
  ok('配置里的 lora 名覆盖模板示例', lo.inputs.lora_name === 'my_own_style.safetensors', JSON.stringify(lo.inputs))
  ok('强度同时写到 model 与 clip 两个槽', lo.inputs.strength_model === 0.75 && lo.inputs.strength_clip === 0.75, JSON.stringify(lo.inputs))

  // 字符串形式的 comfyLora 也要认（老配置可能只写了个名字）
  const wfStr = build({ comfyLora: 'legacy_name.safetensors' })
  ok('comfyLora 只写文件名（字符串）也认，强度默认 1',
    byClass(wfStr, 'LoraLoader')[0][1].inputs.lora_name === 'legacy_name.safetensors' &&
    byClass(wfStr, 'LoraLoader')[0][1].inputs.strength_model === 1,
    JSON.stringify(byClass(wfStr, 'LoraLoader')[0][1].inputs))

  // 模板没有 lora 节点却配了 lora → 不能装作挂上了，必须在 fallbackReason 里说
  const noLoraFile = join(ROOT, 'nolora.json')
  const strip = JSON.parse(readFileSync(REAL_WF, 'utf8'))
  for (const [id, n] of Object.entries({ ...strip })) if (n && n.class_type === 'LoraLoader') delete strip[id]
  // 去掉 lora 后必须把引用改直连，否则是个坏模板
  for (const n of Object.values(strip)) {
    if (!n || !n.inputs) continue
    for (const [k, v] of Object.entries(n.inputs)) if (Array.isArray(v) && String(v[0]) === '10') n.inputs[k] = [v[1] === 1 ? '2' : '1', v[1] === 1 ? 1 : 0]
  }
  writeFileSync(noLoraFile, JSON.stringify(strip), 'utf8')
  const wfNoLora = build({ comfyWorkflow: noLoraFile })
  ok('模板没有 LoraLoader 却配了 comfyLora → 在 fallbackReason 里说明白（不假装加载）',
    /LoraLoader|comfyLora/.test(wfNoLora.__diagnostics.fallbackReason),
    `fallbackReason=${JSON.stringify(wfNoLora.__diagnostics.fallbackReason)}`)
}

console.log('\n[6] 二采开关：开关能加节点，模板自己写好二采时不许乱改')
{
  const off = build({ comfyTwoPass: false })
  ok('关掉二采时不加 20/21', !off['20'] && !off['21'], Object.keys(off).join(','))

  const on = build({ comfyTwoPass: true, comfyUpscaleBy: 1.5, comfyRefineSteps: 6, comfyRefineDenoise: 0.35 })
  ok('打开二采时加 LatentUpscaleBy(20) 与第二个 KSampler(21)', !!on['20'] && !!on['21'], Object.keys(on).join(','))
  ok('20 从第一个采样器取 latent（samples=7）', String(on['20'].inputs.samples[0]) === '7', JSON.stringify(on['20'].inputs.samples))
  ok('21 的 latent 来自 20', String(on['21'].inputs.latent_image[0]) === '20', JSON.stringify(on['21'].inputs.latent_image))
  ok('VAEDecode 改为读 21（否则二采白跑）', String(on['8'].inputs.samples[0]) === '21', JSON.stringify(on['8'].inputs.samples))
  ok('21 的 model 与第一遍一致（二采同模型同 lora）',
    JSON.stringify(on['21'].inputs.model) === JSON.stringify(on['7'].inputs.model),
    `第一遍=${JSON.stringify(on['7'].inputs.model)} 二采=${JSON.stringify(on['21'].inputs.model)}`)
  ok('二采步数/降噪来自配置', on['21'].inputs.steps === 6 && on['21'].inputs.denoise === 0.35,
    `steps=${on['21'].inputs.steps} denoise=${on['21'].inputs.denoise}`)
  ok('__diagnostics.twoPass 为 true', on.__diagnostics.twoPass === true)

  // 尺寸超过 comfyFinalMax 时插一个缩小节点（ComfyUI 显存有限）
  const shrink = build({ comfyTwoPass: true, comfyUpscaleBy: 2, comfyFinalMax: 1024 }, { width: 1024, height: 1024 })
  ok('二采后尺寸超上限时插 ImageScaleBy(30) 且在 SaveImage 之前',
    !!shrink['30'] && String(shrink['9'].inputs.images[0]) === '30',
    `有30=${!!shrink['30']} SaveImage.images=${JSON.stringify(shrink['9'].inputs.images)}`)

  // 模板已经自己写好二采（VAEDecode 不是直接读 7）→ 开关打开也不能再叠一层
  const own2 = join(ROOT, 'own-twopass.json')
  const t2 = JSON.parse(readFileSync(REAL_WF, 'utf8'))
  t2['8'].inputs.samples = ['99', 0]
  t2['99'] = { class_type: 'KSampler', inputs: { model: ['10', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['7', 0], seed: 1, steps: 5, cfg: 1, denoise: 0.3, sampler_name: 'euler', scheduler: 'simple' } }
  writeFileSync(own2, JSON.stringify(t2), 'utf8')
  const wfOwn = build({ comfyWorkflow: own2, comfyTwoPass: true })
  ok('模板自带二采时不再叠第二套 20/21（避免二采跑三遍）',
    !wfOwn['20'] && !wfOwn['21'], `多了：${['20', '21'].filter((k) => wfOwn[k]).join(',')}`)
  ok('模板自带二采时保留模板的接线', String(wfOwn['8'].inputs.samples[0]) === '99', JSON.stringify(wfOwn['8'].inputs.samples))
}

console.log('\n[7] 工作流路径解析：相对路径按资源根拼，绝对路径尊重配置')
{
  const rel = W.workflowPath({ comfyWorkflow: 'config/workflows/krea2-t2i.json' })
  ok('相对路径拼到资源根下',
    rel.replace(/\\/g, '/').endsWith('config/workflows/krea2-t2i.json') &&
    rel.replace(/\\/g, '/').startsWith(REPO.replace(/\\/g, '/')),
    rel)
  ok('拼出来的模板文件真的存在', existsSync(rel), rel)

  const abs = join(ROOT, 'x', 'abs.json')
  ok('绝对路径原样返回（不被资源根改写）', W.workflowPath({ comfyWorkflow: abs }) === abs, W.workflowPath({ comfyWorkflow: abs }))

  // 真配置里的 comfyWorkflow 必须指向真实文件（这条是"选 Krea2 到底加载啥"的答案）
  const realCfg = JSON.parse(readFileSync(join(REPO, 'dshqqbot/.qqbot-extensions/draw-config.json'), 'utf8').replace(/^\uFEFF/, ''))
  const p = W.workflowPath(realCfg)
  ok('真实 draw-config.json 的 comfyWorkflow 指向包里存在的文件', existsSync(p), p)
  const prof = (realCfg.profiles || {}).krea2 || {}
  ok('真实配置的 activeProfile 是 krea2', String(realCfg.activeProfile || '').toLowerCase() === 'krea2', `activeProfile=${realCfg.activeProfile}`)
  ok('krea2 档配了 comfyLora 与 twoPass（默认档该有的样子）',
    !!(prof.comfyLora && prof.comfyLora.name) && prof.comfyTwoPass === true,
    JSON.stringify({ lora: prof.comfyLora, twoPass: prof.comfyTwoPass }))
}

// ── K3：三份工作流必须同链，且"参与出图"要和"节点存在"分开看 ──────────────
//  为什么不能只检查节点类在不在：LoraLoader 建出来了却没被 KSampler/CLIPTextEncode 引用，
//  照样"节点存在"，但出图完全不经过它。这就是 2026-12-21 之前 gen-image.py 的真病：
//  它把 4/5 直连 CLIPLoader、7 直连 UNETLoader，LoRA 节点根本不存在，图照出，只是没画风锚点。
//  所以这里一律**从 SaveImage 反向遍历可达子图**再断言。
console.log('\n[K3] 从 SaveImage 反向遍历：真正参与出图的链')
{
  // 反向可达：返回真正会执行到的节点 id 集合
  const reachable = (wf, from) => {
    const seen = new Set()
    const stack = [from]
    while (stack.length) {
      const id = stack.pop()
      if (seen.has(id) || !wf[id]) continue
      seen.add(id)
      for (const v of Object.values(wf[id].inputs || {})) {
        if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string') stack.push(v[0])
      }
    }
    return seen
  }
  const byClass = (wf, cls) => Object.keys(wf).filter((k) => wf[k] && wf[k].class_type === cls)
  const saveIds = (wf) => byClass(wf, 'SaveImage')

  // 1) 真实模板：LoRA 必须在 SaveImage 的可达集合里，且模型/文本都经过它
  const tpl = JSON.parse(readFileSync(REAL_WF, 'utf8').replace(/^\uFEFF/, ''))
  const tplNodes = Object.fromEntries(Object.entries(tpl).filter(([k]) => !k.startsWith('_')))
  const sv = saveIds(tplNodes)[0]
  const live = reachable(tplNodes, sv)
  const loraIds = byClass(tplNodes, 'LoraLoader')
  ok('模板里有且只有一个 LoraLoader', loraIds.length === 1, loraIds.join(','))
  ok('模板的 LoraLoader 在 SaveImage 反向可达集合里', loraIds.length === 1 && live.has(loraIds[0]), [...live].join(','))
  const ks = byClass(tplNodes, 'KSampler')[0]
  ok('模板 KSampler.model 经过 LoRA（不是直连 UNETLoader）',
    tplNodes[ks].inputs.model[0] === loraIds[0], JSON.stringify(tplNodes[ks].inputs.model))
  for (const e of byClass(tplNodes, 'CLIPTextEncode')) {
    ok(`模板 CLIPTextEncode(${e}).clip 走 LoRA 的 1 号口`,
      tplNodes[e].inputs.clip[0] === loraIds[0] && tplNodes[e].inputs.clip[1] === 1,
      JSON.stringify(tplNodes[e].inputs.clip))
  }

  // 2) 运行时真正提交的那张图（comfyKrea2Workflow 的产物）也必须同链
  const wf = build({})
  const sv2 = saveIds(wf)[0]
  const live2 = reachable(wf, sv2)
  const lor2 = byClass(wf, 'LoraLoader')
  ok('运行时图里的 LoRA 也在反向可达集合里', lor2.length === 1 && live2.has(lor2[0]), [...live2].join(','))
  ok('运行时图两个文本编码都可达（不会漏掉负向）',
    byClass(wf, 'CLIPTextEncode').every((e) => live2.has(e)), byClass(wf, 'CLIPTextEncode').join(','))
  ok('运行时图 VAEDecode 取最后一段采样器的输出',
    wf[byClass(wf, 'VAEDecode')[0]].inputs.samples[0] === byClass(wf, 'KSampler').slice(-1)[0],
    JSON.stringify(wf[byClass(wf, 'VAEDecode')[0]].inputs.samples))

  // 3) 二采挂上后：VAEDecode 必须取**第二段**（20/21），不能还读基础段
  const wf2 = build({ comfyTwoPass: true, comfyUpscaleBy: 1.5, comfyRefineSteps: 6, comfyRefineDenoise: 0.35 })
  const dec = byClass(wf2, 'VAEDecode')[0]
  const samp = byClass(wf2, 'KSampler')
  ok('二采时有两个 KSampler', samp.length === 2, samp.join(','))
  ok('二采时 VAEDecode 读的是第二段采样器',
    wf2[dec].inputs.samples[0] === samp.slice(-1)[0], `${JSON.stringify(wf2[dec].inputs.samples)} vs ${samp.join(',')}`)
  const live2p = reachable(wf2, saveIds(wf2)[0])
  ok('二采时两段采样器都在可达集合里', samp.every((s) => live2p.has(s)), [...live2p].join(','))

  // 4) Python 生成器（gen-image.py）必须与模板同链 —— 就靠这一条拦住"绕过 LoRA"
  const py = join(REPO, 'scripts/gen-image.py')
  ok('scripts/gen-image.py 存在', existsSync(py), py)
  const pySrc = existsSync(py) ? readFileSync(py, 'utf8') : ''
  // 4a 静态哨兵：确认它把 loras 接进了 krea2（改了接线方式这条会提醒人回来看）
  ok('build_krea2_workflow 接受 loras 形参', /def build_krea2_workflow\([^)]*loras=/.test(pySrc))
  ok('krea2 档配了画风 LoRA（不再是没有 loras 的裸档）',
    /"krea2":\s*\{[^}]*"loras"/s.test(pySrc))
  ok('调用点把 profile 的 loras 传进去了',
    /build_krea2_workflow\([\s\S]{0,300}?loras=prof\.get\("loras"\)/.test(pySrc))
  // 4b 行为哨兵：真跑一次 Python，拿到它生成的图，按同一套反向遍历断言
  //     （静态正则只能证明"写了什么"，这里证明"生成的图长什么样"）
  const probe = join(ROOT, 'k3-probe.py')
  writeFileSync(probe, [
    'import sys, json, importlib.util',
    `spec = importlib.util.spec_from_file_location("g", r"${py}")`,
    'g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)',
    'wf = g.build_krea2_workflow("a cat","",1024,1024,8,42,1.0,' +
      '"krea2_turbo_fp8.safetensors","qwen3vl_4b_fp8_scaled.safetensors",' +
      '"qwen_image_vae.safetensors",loras=[{"name":"krea2_style_reference.safetensors","strength":1.0}])',
    'sys.stdout.write(json.dumps(wf))'
  ].join('\n'), 'utf8')
  let pyWf = null
  try {
    const r = spawnSync(PY, [probe], { encoding: 'utf8', timeout: 60000 })
    if (r.status === 0 && r.stdout) pyWf = JSON.parse(r.stdout)
    else ok('能跑 gen-image.py 的 build_krea2_workflow', false, `rc=${r.status} ${String(r.stderr || '').slice(0, 300)}`)
  } catch (e) {
    ok('能跑 gen-image.py 的 build_krea2_workflow', false, e.message)
  }
  if (pyWf) {
    const pySv = saveIds(pyWf)[0]
    const pyLive = reachable(pyWf, pySv)
    const pyLora = byClass(pyWf, 'LoraLoader')
    ok('[行为] gen-image.py 的图里有 LoRA', pyLora.length === 1, pyLora.join(','))
    ok('[行为] gen-image.py 的 LoRA 在反向可达集合里（真的参与出图）',
      pyLora.length === 1 && pyLive.has(pyLora[0]), 'live=' + [...pyLive].join(','))
    const pyKs = byClass(pyWf, 'KSampler')[0]
    ok('[行为] gen-image.py 的 KSampler.model 经过 LoRA',
      pyWf[pyKs].inputs.model[0] === pyLora[0], JSON.stringify(pyWf[pyKs].inputs.model))
    ok('[行为] gen-image.py 的文本编码都走 LoRA 的 1 号口',
      byClass(pyWf, 'CLIPTextEncode').every((e) => pyWf[e].inputs.clip[0] === pyLora[0] && pyWf[e].inputs.clip[1] === 1),
      JSON.stringify(byClass(pyWf, 'CLIPTextEncode').map((e) => pyWf[e].inputs.clip)))
    // 同链判据：可达子图的节点类多重集必须一致（编号可以不同）
    const shapeOf = (w, ids) => [...ids].map((i) => w[i].class_type).sort().join('|')
    ok('[行为] gen-image.py 与模板的可达子图结构一致',
      shapeOf(pyWf, pyLive) === shapeOf(tplNodes, live),
      `py=${shapeOf(pyWf, pyLive)}\ntpl=${shapeOf(tplNodes, live)}`)
    ok('[行为] gen-image.py 也是 krea2 而不是别的架构',
      byClass(pyWf, 'CLIPLoader').length === 1 &&
      pyWf[byClass(pyWf, 'CLIPLoader')[0]].inputs.type === 'krea2' &&
      byClass(pyWf, 'CheckpointLoaderSimple').length === 0)

    // 4c 强度 0 在 Python 侧也必须"摘节点"，不能用默认 1 顶上。
    //    这一条单独跑一次 Python：两条生成器各有一套 lora 分支，只测 Node 会漏掉 Python 那份。
    const probe0 = join(ROOT, 'k3-probe-zero.py')
    writeFileSync(probe0, [
      'import sys, json, importlib.util',
      `spec = importlib.util.spec_from_file_location("g", r"${py}")`,
      'g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)',
      'out = {}',
      'for tag, lor in [("zero",[{"name":"x.safetensors","strength":0}]),' +
        ' ("zeroStr",[{"name":"x.safetensors","strength":"0"}]),' +
        ' ("none",None),' +
        ' ("half",[{"name":"x.safetensors","strength":0.7}]),' +
        ' ("def",[{"name":"x.safetensors"}])]:',
      '    wf = g.build_krea2_workflow("a","",512,512,8,1,1.0,"krea2_turbo_fp8.safetensors",' +
        '"qwen3vl_4b_fp8_scaled.safetensors","qwen_image_vae.safetensors",loras=lor)',
      '    out[tag] = wf',
      'sys.stdout.write(json.dumps(out))'
    ].join('\n'), 'utf8')
    try {
      const r0 = spawnSync(PY, [probe0], { encoding: 'utf8', timeout: 60000 })
      if (r0.status !== 0) {
        ok('[行为] Python 侧强度 0 摘节点', false, `rc=${r0.status} ${String(r0.stderr || '').slice(0, 300)}`)
      } else {
        const z = JSON.parse(r0.stdout)
        const cnt = (wf2) => Object.values(wf2).filter((n) => n && n.class_type === 'LoraLoader').length
        ok('[行为] Python 侧强度 0 → 不接 LoraLoader', cnt(z.zero) === 0, 'count=' + cnt(z.zero))
        ok('[行为] Python 侧强度 "0" → 不接 LoraLoader', cnt(z.zeroStr) === 0, 'count=' + cnt(z.zeroStr))
        ok('[行为] Python 侧 loras=None → 不接 LoraLoader', cnt(z.none) === 0, 'count=' + cnt(z.none))
        ok('[行为] Python 侧 0.7 → 原样写入',
          cnt(z.half) === 1 && Number(Object.values(z.half).find((n) => n.class_type === 'LoraLoader').inputs.strength_model) === 0.7,
          JSON.stringify(Object.values(z.half).find((n) => n.class_type === 'LoraLoader')?.inputs))
        ok('[行为] Python 侧缺省 strength → 1',
          cnt(z.def) === 1 && Number(Object.values(z.def).find((n) => n.class_type === 'LoraLoader').inputs.strength_model) === 1,
          JSON.stringify(Object.values(z.def).find((n) => n.class_type === 'LoraLoader')?.inputs))
        // 强度 0 时连线必须自动回落到连接器，不能断
        const zk = Object.keys(z.zero).find((k) => z.zero[k].class_type === 'KSampler')
        const zu = Object.keys(z.zero).find((k) => z.zero[k].class_type === 'UNETLoader')
        ok('[行为] Python 侧摘掉 LoRA 后 KSampler 直连 UNETLoader',
          z.zero[zk].inputs.model[0] === zu, JSON.stringify(z.zero[zk].inputs.model))
      }
    } catch (e) {
      ok('[行为] Python 侧强度 0 摘节点', false, e.message)
    }
  }
}

console.log('\n[K3] LoRA 强度四态（0 / 缺省 / 显式关闭 / 无效值）在两条生成器上都要一致')
{
  const strengthOf = (wf) => {
    const ids = Object.keys(wf).filter((k) => wf[k] && wf[k].class_type === 'LoraLoader')
    if (!ids.length) return null
    return { model: wf[ids[0]].inputs.strength_model, clip: wf[ids[0]].inputs.strength_clip }
  }
  for (const [label, lora, want] of [
    ['强度 0 → 摘节点', { name: 'x.safetensors', strength: 0 }, null],
    ['强度 "0" 字符串 → 摘节点', { name: 'x.safetensors', strength: '0' }, null],
    ['没配 lora → 摘节点', null, null],
    ['缺省 strength → 1', { name: 'x.safetensors' }, 1],
    ['强度 0.7 → 原样 0.7', { name: 'x.safetensors', strength: 0.7 }, 0.7]
  ]) {
    const w = build({ comfyLora: lora })
    const s = strengthOf(w)
    if (want === null) ok(label, s === null, JSON.stringify(s))
    else ok(label, s && Number(s.model) === want, JSON.stringify(s))
  }
  // 摘掉 LoRA 后连线必须自动跟随，不能留断线（断线 ComfyUI 会直接 400 且报错难懂）
  const wNo = build({ comfyLora: null })
  const unetId = Object.keys(wNo).find((k) => wNo[k].class_type === 'UNETLoader')
  const clipId = Object.keys(wNo).find((k) => wNo[k].class_type === 'CLIPLoader')
  const ksNo = Object.keys(wNo).find((k) => wNo[k].class_type === 'KSampler')
  ok('摘掉 LoRA 后 KSampler.model 直连 UNETLoader',
    wNo[ksNo].inputs.model[0] === unetId, JSON.stringify(wNo[ksNo].inputs.model))
  ok('摘掉 LoRA 后两个文本编码直连 CLIPLoader',
    Object.keys(wNo).filter((k) => wNo[k].class_type === 'CLIPTextEncode')
      .every((e) => wNo[e].inputs.clip[0] === clipId), '')
  ok('摘掉 LoRA 后图里没有任何悬空引用',
    Object.values(wNo).every((n) => Object.values(n.inputs || {}).every((v) =>
      !(Array.isArray(v) && v.length === 2 && typeof v[0] === 'string') || !!wNo[v[0]])))
}

console.log('\n[K3-oi] 选 Krea2 之后缺组件要在提交前说清楚（假 object_info，不联网）')
{
  // 形状照 ComfyUI 真实返回：required 里是 [[候选...], {}]（已对运行中的 8191 实测过）
  const mkInfo = (over = {}) => ({
    UNETLoader: { input: { required: { unet_name: [[over.unet || 'krea2_turbo_fp8.safetensors'], {}] } } },
    CLIPLoader: { input: { required: { clip_name: [[over.clip || 'qwen3vl_4b_fp8_scaled.safetensors'], {}], type: [['krea2'], {}] } } },
    VAELoader: { input: { required: { vae_name: [[over.vae || 'qwen_image_vae.safetensors'], {}] } } },
    LoraLoader: { input: { required: { lora_name: [[over.lora || 'krea2_style_reference.safetensors'], {}] } } },
    CLIPTextEncode: { input: { required: {} } },
    EmptySD3LatentImage: { input: { required: {} } },
    KSampler: { input: { required: {} } },
    VAEDecode: { input: { required: {} } },
    SaveImage: { input: { required: {} } },
  })
  const kcfg = {
    comfyUnet: 'krea2_turbo_fp8.safetensors',
    comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors',
    comfyVae: 'qwen_image_vae.safetensors',
    comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
  }

  const good = W.verifyKrea2(mkInfo(), kcfg)
  ok('四件套齐全 → ok 且 hint 为空', good.ok === true && good.hint === '',
    JSON.stringify({ missing: good.missing, nodeMissing: good.nodeMissing, hint: good.hint }))
  ok('没配 LoRA 时不当成错误', W.verifyKrea2(mkInfo(), { ...kcfg, comfyLora: null }).ok === true)

  const noUnet = W.verifyKrea2(mkInfo({ unet: 'flux1-schnell-Q6_K.gguf' }), kcfg)
  ok('缺 UNET → ok=false 且点名文件', noUnet.ok === false && noUnet.missing.some((m) => m.want === kcfg.comfyUnet))
  ok('缺 UNET 的提示里给出两条落盘目录',
    /\.models\/krea2\/(unet|diffusion_models)/.test(noUnet.hint) && /\.models\/image\/unet/.test(noUnet.hint), noUnet.hint)
  ok('缺 UNET 的提示里点了 extra_model_paths.yaml', noUnet.hint.includes('extra_model_paths.yaml'), noUnet.hint)
  ok('缺 UNET 的提示里带上 ComfyUI 现有候选（方便对照拼写）',
    noUnet.hint.includes('flux1-schnell-Q6_K.gguf'), noUnet.hint)

  const noLora = W.verifyKrea2(mkInfo({ lora: 'someone_else.safetensors' }), kcfg)
  ok('配了 LoRA 但没装 → 报错且指向 loras 目录',
    noLora.ok === false && noLora.missing.some((m) => m.field === 'lora_name') && /loras/.test(noLora.hint))

  const noNode = mkInfo(); delete noNode.EmptySD3LatentImage
  const vN = W.verifyKrea2(noNode, kcfg)
  ok('缺节点 → 点名缺哪个节点', vN.ok === false && vN.nodeMissing.includes('EmptySD3LatentImage'),
    JSON.stringify(vN.nodeMissing))
  ok('缺节点提示指向"精简版/自定义节点"而不是权重文件', /精简版|自定义节点/.test(vN.hint), vN.hint)

  ok('object_info 拿不到 → 明确说无法核验，不装作通过',
    W.verifyKrea2(null, kcfg).ok === false && /拿不到/.test(W.verifyKrea2(null, kcfg).hint))
  ok('配置里文件名为空 → 指到 draw-config.json',
    /draw-config\.json/.test(W.verifyKrea2(mkInfo(), { ...kcfg, comfyUnet: '' }).hint))

  // V3 schema 的 COMBO 写法（字段直接是对象，外面没有数组）也要认
  const v3 = mkInfo()
  v3.UNETLoader = { input: { required: { unet_name: { type: 'COMBO', options: ['krea2_turbo_fp8.safetensors'] } } } }
  ok('兼容 V3 COMBO 形状', W.verifyKrea2(v3, kcfg).ok === true, JSON.stringify(W.verifyKrea2(v3, kcfg).missing))
  const v3b = mkInfo()
  v3b.VAELoader = { input: { required: { vae_name: [{ type: 'COMBO', options: ['qwen_image_vae.safetensors'] }, {}] } } }
  ok('兼容 V3 数组形态 [{type,options},{}]', W.verifyKrea2(v3b, kcfg).ok === true)

  // /prompt 的 400 要翻译成人话，别把一坨 JSON 甩给用户
  const rej = {
    error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' },
    node_errors: { '1': { class_type: 'UNETLoader', errors: [{ message: 'Value not in list', details: "unet_name: 'x.safetensors' not in []" }] } },
  }
  const why = W.explainComfyReject(rej, kcfg)
  ok('/prompt 400 翻译出节点编号+类名', /节点1\(UNETLoader\)/.test(why), why)
  ok('/prompt 400 归因到"权重不在候选列表"并给出检查项',
    /候选列表/.test(why) && /extra_model_paths\.yaml/.test(why), why)
  const rej2 = { node_errors: { '7': { class_type: 'KSampler', errors: [{ message: 'Required input is missing', details: 'model' }] } } }
  ok('缺输入 → 提示查连线而不是查权重', /连线/.test(W.explainComfyReject(rej2, kcfg)))
  ok('空/null 不产生噪音', W.explainComfyReject({}, kcfg) === '' && W.explainComfyReject(null, kcfg) === '')
}

console.log('\n[K3-ym] extra_model_paths.yaml 必须把 .models/krea2 列进搜索目录')
{
  const yp = join(REPO, 'services/comfyui/ComfyUI/extra_model_paths.yaml')
  const src = existsSync(yp) ? readFileSync(yp, 'utf8').replace(/^\uFEFF/, '') : ''
  if (!src) {
    console.log('  （跳过：本机没有 services/comfyui/ComfyUI/extra_model_paths.yaml —— ComfyUI 本体不入库/不相随）')
  } else {
  ok('yaml 存在', !!src)
  // 逐段取某个类型下的目录列表（这个 build 是按换行切分，不用 | 分隔）
  const dirsOf = (kind) => {
    const m = src.match(new RegExp('^    ' + kind + ':[^\\n]*\\n((?:        [^\\n]*\\n?)+)', 'm'))
    return m ? m[1].split('\n').map((s) => s.trim()).filter(Boolean) : []
  }
  for (const [kind, want] of [
    ['unet', 'krea2/diffusion_models'],
    ['diffusion_models', 'krea2/diffusion_models'],
    ['clip', 'krea2/text_encoders'],
    ['text_encoders', 'krea2/text_encoders'],
    ['vae', 'krea2/vae'],
    ['loras', 'krea2/loras'],
  ]) {
    ok(`${kind} 的搜索目录里有 ${want}`, dirsOf(kind).includes(want), dirsOf(kind).join(' | '))
  }
  ok('文件头注释提到 krea2（下一个人能顺着找到）', src.split('qqbot_models:')[0].includes('krea2'))
  }
}

// 2026-12-21：出图记录（可复现摘要）。
// 为什么：只记 source/lora/twoPass 的话，"再出一张一样的"复现不了——
// 步数/cfg/尺寸/seed 全是运行时算的，谁也没记。而 krea2 那种 cfg=1/8 步的档，
// 参数差一点画风就飘，光有 seed 没用。
// 两条铁律：① 绝不记录提示词（主人输的可能是私事）；② 指纹不能是假的。
// 踩过的坑：12.3 GB 的 unet 整份 readFileSync 再算 sha256 会失败，静默返回空串
// → 四个权重里两个指纹是空的，等于没记。现在只读头尾各 4 MB。
console.log('\n[sum] 出图记录：参数可复现、权重有指纹、绝不写提示词')
{
  const S = W.recordWorkflowSummary
  const kcfg = {
    comfyArch: 'krea2',
    activeProfile: 'krea2',
    comfyUnet: 'krea2_turbo_fp8.safetensors',
    comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors',
    comfyVae: 'qwen_image_vae.safetensors',
    comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
  }
  const secret = '一只戴帽子的鲸鱼娘'
  const mk = (seed, steps, cfgv = 1) => S(
    W.krea2(kcfg, secret, '', 1024, 1024, steps, seed, cfgv),
    { c: kcfg, arch: 'krea2', w: 1024, h: 1024, steps, seed, cfg: cfgv, guidance: null },
  ).__diagnostics
  // 调用方万一把提示词也塞进 spec（把整个 opts 传进来的常见写法），也必须丢掉。
  // 这条单独测：mk() 用的 wf 里本来就有提示词，但那是节点输入，不经过 spec。
  const leaky = S(
    W.krea2(kcfg, secret, '', 512, 512, 4, 1, 1),
    { c: kcfg, arch: 'krea2', w: 512, h: 512, steps: 4, seed: 1, cfg: 1, guidance: null, prompt: secret, text: secret },
  ).__diagnostics
  ok('★ spec 里误传 prompt/text 也不会被记进去',
    !JSON.stringify(leaky).includes('鲸鱼娘') && !JSON.stringify(leaky).includes('帽子'),
    JSON.stringify(leaky).slice(0, 200))

  ok('recordWorkflowSummary 是导出的', typeof S === 'function')
  const d = mk(12345, 8)
  ok('诊断块存在且记了架构', !!d && d.arch === 'krea2', JSON.stringify(Object.keys(d || {})))
  ok('记了 seed/步数/尺寸/cfg',
    d.params.seed === 12345 && d.params.steps === 8 && d.params.width === 1024
    && d.params.height === 1024 && d.params.cfg === 1, JSON.stringify(d.params))
  ok('krea2 档 guidance 记 null（不冒充有）', d.params.guidance === null, 'guidance=' + d.params.guidance)
  ok('原有字段没被覆盖（source/twoPass 还在）', !!d.source && 'twoPass' in d,
    JSON.stringify({ source: d.source, twoPass: d.twoPass }))
  ok('★ 记录里绝不出现提示词原文',
    !JSON.stringify(d).includes('鲸鱼娘') && !JSON.stringify(d).includes('帽子'), JSON.stringify(d).slice(0, 200))
  ok('记了四个权重', ['krea2_turbo_fp8', 'qwen3vl_4b_fp8', 'qwen_image_vae', 'krea2_style_reference']
    .every((n) => JSON.stringify(d.weights).includes(n)), JSON.stringify(d.weights.map((w) => w.file)))

  ok('换 seed → 记录跟着变', mk(1, 8).params.seed === 1 && mk(2, 8).params.seed === 2)
  ok('换步数 → 记录跟着变', mk(1, 9).params.steps === 9)
  const a = mk(7, 8); const b = mk(7, 8)
  ok('同参数两次除 seed 外完全相同（可复现的前提）',
    JSON.stringify({ ...a, params: { ...a.params, seed: 0 } }) === JSON.stringify({ ...b, params: { ...b.params, seed: 0 } }))

  // 指纹：假数据不能过关
  const fp = (p) => W.fileFingerprint(p)
  ok('不存在的文件返回 null（不编造指纹）', fp(join(REPO, '.models/nope.safetensors')) === null)
  ok('空路径返回 null', fp('') === null && fp(null) === null)
  const cfgJson = join(REPO, 'dshqqbot/.qqbot-extensions/draw-config.json')
  const f1 = fp(cfgJson)
  ok('小文件指纹形状对（file/size/mtime/sha256_12）',
    !!f1 && typeof f1.file === 'string' && typeof f1.size === 'number'
    && /^\d{4}-\d\d-\d\dT/.test(f1.mtime) && f1.sha256_12.length === 12, JSON.stringify(f1))
  ok('同一文件两次指纹一致（缓存不改变结果）', JSON.stringify(f1) === JSON.stringify(fp(cfgJson)))

  // 真权重：既要算得出来，也要和"独立按头尾规则算"一致
  const vae = join(REPO, '.models/krea2/vae/qwen_image_vae.safetensors')
  if (existsSync(vae)) {
    const { createHash } = await import('node:crypto')
    const { openSync, readSync, closeSync, statSync } = await import('node:fs')
    const st = statSync(vae)
    const CH = 4 * 1024 * 1024
    const hh = createHash('sha256')
    const fd = openSync(vae, 'r')
    const head = Buffer.allocUnsafe(CH)
    const tail = Buffer.allocUnsafe(CH)
    const nH = readSync(fd, head, 0, CH, 0)
    const nT = readSync(fd, tail, 0, CH, st.size - CH)
    closeSync(fd)
    hh.update(head.subarray(0, nH)); hh.update(tail.subarray(0, nT)); hh.update(String(st.size))
    const want = hh.digest('hex').slice(0, 12)
    const got = fp(vae)
    ok('大权重指纹与独立计算一致', got.sha256_12 === want, `${got.sha256_12} vs ${want}`)
    // 12.3 GB 那个以前会静默算成空串
    const unet = join(REPO, '.models/krea2/diffusion_models/krea2_turbo_fp8.safetensors')
    if (existsSync(unet)) {
      ok('12.3GB unet 也有指纹（旧实现整份读会失败→空串）', fp(unet).sha256_12.length === 12, JSON.stringify(fp(unet)))
    }
  }
}

rmSync(ROOT, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
