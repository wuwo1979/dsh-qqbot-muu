// -*- coding: utf-8 -*-
/**
 * 出图终态落账自检（K4 · draw() 出口收口）
 *
 * 为什么必须真跑 draw()：
 *   台账里一张图交付完还挂在 queued，表面看不出任何毛病——图出了、用户也收到了，
 *   只是下次要同一张时会被自己的旧任务拦住。这种 bug 只有"跑完整条 draw() →
 *   再读磁盘上的台账"才能发现。静态扫源码挡不住"某个 return 忘了标"。
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const E = process.env.QQBOT_EXT_DIR || join(process.cwd(), 'dshqqbot', '.qqbot-extensions')
const root = mkdtempSync(join(tmpdir(), 'qqbot-term-'))
process.env.QQBOT_MEMORY_DATA_ROOT = root
// 档名从真配置里取，不写死——写死的话改了档名会整组假失败，
// 而且靠死名字也测不出“配置没生效”这类问题。
const REAL_CFG_DIR = join(E)
let REAL_CFG = {}
try { REAL_CFG = JSON.parse(readFileSync(join(REAL_CFG_DIR, 'draw-config.json'), 'utf8')) } catch { REAL_CFG = {} }
const PROF = String(REAL_CFG.activeProfile || 'krea2')
// 隔离根里也得有份配置，否则 draw() 看不到这个档（unknown-profile）
try {
  writeFileSync(join(root, 'draw-config.json'),
    JSON.stringify({ ...REAL_CFG, dataRoot: root, outputDir: join(root, 'out'), baseUrl: 'http://127.0.0.1:1' }, null, 2))
} catch { /* 拿不到真配置就让它自己报错 */ }

const core = await import(pathToFileURL(join(E, 'lib', 'draw-core.mjs')).href)
const { draw, readTaskLedger, taskLedgerPath, pendingTasks, upsertTask, canAutoStartComfy } = core

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${detail !== undefined ? '  ← ' + JSON.stringify(detail) : ''}`) }
}

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(400, 0x42),
])
let S = {}
let H = {}
function reset(s) { S = { prompt: 200, promptBody: { prompt_id: 'PID-9' }, hist: 'ok', view: 200, ...s }; H = { prompt: 0, history: 0, view: 0 } }
reset({})

const srv = createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const j = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
  // 2026-12-22：原来没拦算力协调口，jobAcquire 会打真面板 8199（默认 180s 超时，
  // 还可能真的去停 35B / 占一份 GPU 凭证）。测试里一律给假凭证。
  if (u.pathname.includes('/api/job/acquire')) {
    return j(200, { ok: true, token: 'term-' + Date.now(), job: { mode: 'test' }, plan: {} })
  }
  if (u.pathname.includes('/api/job/release')) return j(200, { ok: true })
  // Krea2 四件套核验要看的节点清单（和 selftest-draw-jobgate 同一份最小集合）
  if (u.pathname.startsWith('/object_info')) {
    const combo = (arr) => [arr, {}]
    return j(200, {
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
  if (u.pathname === '/prompt' && req.method === 'POST') {
    H.prompt++
    if (S.prompt === 'hang') return // 不回，让客户端超时
    return j(S.prompt, S.promptBody)
  }
  if (u.pathname.startsWith('/history/')) {
    H.history++
    if (S.hist === 'ok') {
      return j(200, {
        'PID-9': {
          status: { status_str: 'success', completed: true },
          outputs: { 9: { images: [{ filename: 'done.png', subfolder: '', type: 'output' }] } },
        },
      })
    }
    return j(200, {})
  }
  if (u.pathname === '/view') {
    H.view++
    if (S.view === 200) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG) }
    res.writeHead(S.view, { 'content-type': 'text/html' })
    return res.end('<!DOCTYPE html><html><body>nope</body></html>')
  }
  if (u.pathname === '/queue') return j(200, { queue_running: [], queue_pending: [] })
  if (u.pathname === '/system_stats') return j(200, { devices: [{ vram_total: 1, vram_free: 1 }] })
  return j(404, {})
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + srv.address().port
process.env.COMPUTE_PANEL = base

const cfg = (extra = {}) => ({
  dataRoot: root,
  baseUrl: base,
  comfyUrl: base,
  backend: 'comfyui',
  activeProfile: PROF,
  comfySubmitTimeoutMs: 1500,
  comfyPollTimeoutMs: 1200,
  comfyViewTimeoutMs: 1500,
  comfyPollMissLimit: 2,
  // 2026-12-22：禁用自动拉起真实 ComfyUI（Windows cmd 在 Linux CI 上不存在；
  // 且本套用假 ComfyUI，不需要也不该 spawn 一个服务）；未提交/被拒路径仍照常测。
  comfyStartBat: join(root, 'no-such-comfy-start.bat'),
  outputDir: join(root, 'out'),
  profiles: REAL_CFG.profiles || {},
  ...extra,
})

const onlyTask = () => {
  const t = readTaskLedger(cfg()).tasks
  return t.length ? t[t.length - 1] : null
}
const clearLedger = () => { try { rmSync(taskLedgerPath(cfg()), { force: true }) } catch { /* */ } }

// ── T1 成功路径必须标 done ──────────────────────────────────────────
console.log('\n[T1] 交付成功 → 台账标 done（否则下次要同一张会被自己拦住）')
{
  clearLedger()
  reset({})
  const r = await draw('一只白猫，坐在窗台上', { profile: PROF, width: 512, height: 512 }, cfg())
  ok('[T1] draw 报成功', r && r.ok === true, r && r.reason)
  ok('[T1] 真的出图了', r && existsSync(r.path), r && r.path)
  const t = onlyTask()
  ok('[T1] 台账里有这条任务', !!t, t)
  ok('[T1] **状态是 done**', t && t.status === 'done', t && t.status)
  ok('[T1] 记下了 prompt_id', t && !!t.promptId, t && t.promptId)
  ok('[T1] 记下了字节数（排查对得上）', t && t.bytes > 0, t && t.bytes)
  ok('[T1] 记下了图在哪（重启后能直接拿）', t && t.path === r.path, { a: t && t.path, b: r.path })
  ok('[T1] 不再算待认领', pendingTasks(cfg()).length === 0, pendingTasks(cfg()).length)
  ok('[T1] 返回给调用方的对象里没有内部字段',
    r && r.__taskId === undefined && r.__promptId === undefined, Object.keys(r || {}).filter((k) => k.startsWith('__')))
}

// ── T2 内部字段不泄漏 ────────────────────────────────────────────
console.log('\n[T2] 内部字段不泄漏（上层会把它一路传到 QQ 消息里）')
{
  clearLedger()
  reset({})
  const r = await draw('一只黑猫，趴在书上', { profile: PROF, width: 512, height: 512 }, cfg())
  const leaked = JSON.stringify(r || {}).match(/__taskId|__promptId|__preTaskId/g)
  ok('[T2] 返回体 JSON 里搜不到内部字段', leaked === null, leaked)
  ok('[T2] 正常字段还在', r && typeof r.path === 'string' && typeof r.ms === 'number', r && Object.keys(r))
}

// ── T3 图已出完但取图失败 → 不能标 failed ──────────────────
console.log('\n[T3] 图已经出完、只是本地没取到 → 保留待认领')
{
  clearLedger()
  // 历史里有图（说明图真的出来了），但 /view 拿不到。
  // 这时标 failed 会让下次重提，结果重复出图。
  reset({ view: 500 })
  const r = await draw('一只橘猫，在阳光里', { profile: PROF, width: 512, height: 512 }, cfg())
  ok('[T3] draw 报失败', r && r.ok === false, r && r.ok)
  ok('[T3] 确实提交了', r && r.submitted === true, r && r.submitted)
  const t = onlyTask()
  ok('[T3] **台账不能是 failed**', t && t.status !== 'failed', t && t.status)
  ok('[T3] 还留在待认领里（下次先查历史拿图）',
    pendingTasks(cfg()).some((x) => x.taskId === (t && t.taskId)), (t || {}).taskId)
}

// ── T4 提交被拒 → failed ─────────────────────────────────────────
console.log('\n[T4] 提交被 ComfyUI 拒 → failed')
{
  clearLedger()
  reset({ prompt: 400, promptBody: { error: { message: 'bad workflow' } } })
  const r = await draw('一只灰猫，蹲在台阶上', { profile: PROF, width: 512, height: 512 }, cfg())
  ok('[T4] draw 报失败', r && r.ok === false, r && r.ok)
  ok('[T4] 明确是没提交', r && r.submitted === false, r && r.submitted)
  const t = onlyTask()
  ok('[T4] 台账状态是 failed', t && t.status === 'failed', t && t.status)
  ok('[T4] 记了失败原因', t && typeof t.why === 'string' && t.why.length > 0, t && t.why)
  ok('[T4] 不在待认领里（下次可以重提）',
    !pendingTasks(cfg()).some((x) => x.taskId === (t && t.taskId)))
}

// ── T5 提交超时 → 不能标 failed ─────────────────────────────
console.log('\n[T5] 提交超时 → 保留待认领（当 failed 会导致出两张图）')
{
  clearLedger()
  reset({ prompt: 'hang' })
  const r = await draw('一只花猫，窝在毯子里', { profile: PROF, width: 512, height: 512 }, cfg())
  ok('[T5] draw 报失败', r && r.ok === false, r && r.ok)
  ok('[T5] submitted 是 unknown', r && r.submitted === 'unknown', r && r.submitted)
  const t = onlyTask()
  ok('[T5] **台账不能是 failed**', t && t.status !== 'failed', t && t.status)
  ok('[T5] 字段里也记下了 unknown', t && t.submitted === 'unknown', t && t.submitted)
  ok('[T5] 还留在待认领里（下次先查历史）',
    pendingTasks(cfg()).some((x) => x.taskId === (t && t.taskId)), (t || {}).taskId)
}

// ── T6 GPU 调度器拒绝 → failed、且要有账 ─────────────────
console.log('\n[T6] GPU 调度器拒绝 → failed，而且不能查无踪迹')
{
  clearLedger()
  reset({})
  // 用一个不存在的后端地址，让 jobAcquire/ensure 失败。
  // 重点不在「为什么失败」，而在「失败了台账里有没有这一笔」。
  const r = await draw('一只奶牛猫，在沙发上', { profile: PROF, width: 512, height: 512 },
    cfg({ comfyUrl: 'http://127.0.0.1:1', baseUrl: 'http://127.0.0.1:1' }))
  ok('[T6] draw 报失败', r && r.ok === false, r && r.ok)
  const t = onlyTask()
  ok('[T6] **连提交都没到也要有一条账**', !!t, t)
  ok('[T6] 这条账是 failed（确定没成，可以重提）', t && t.status === 'failed', t && t.status)
  ok('[T6] 记了失败原因', t && typeof t.why === 'string' && t.why.length > 0, t && t.why)
}

// ── T7 空提示词 → failed（连档位都没查）──────────────────
console.log('\n[T7] 空提示词也要有账')
{
  clearLedger()
  reset({})
  const r = await draw('   ', { profile: PROF }, cfg())
  ok('[T7] 报错原因是 empty-prompt', r && r.reason === 'empty-prompt', r && r.reason)
  const t = onlyTask()
  ok('[T7] 台账里有这一次', !!t, t)
  ok('[T7] 状态是 failed', t && t.status === 'failed', t && t.status)
}

// ── T8 接线 ─────────────────────────────────────────────────────
console.log('\n[T8] 接线：所有出口都经过收口层')
{
  const src = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8').replace(/\r/g, '')
  ok('[T8] 对外导出的 draw 是包装层', /export async function draw\(prompt, opts = \{\}, cfg\) \{/.test(src))
  ok('[T8] 真正实现叫 drawInner', /async function drawInner\(prompt, opts = \{\}, cfg\) \{/.test(src))
  ok('[T8] 包装层调 drawInner', /await drawInner\(prompt, opts2, cfg\)/.test(src))
  ok('[T8] 任务号在进来时就分配', /const preTaskId = 'draw-' \+ Date\.now\(\)/.test(src))
  ok('[T8] 任务号会传进 drawInner', /__preTaskId: preTaskId/.test(src))
  ok('[T8] 包装层会标 done', /markTaskTerminal\(c, tid, 'done'/.test(src))
  ok('[T8] 包装层会标 failed', /markTaskTerminal\(c, tid, 'failed'/.test(src))
  ok('[T8] unknown/已提交不标 failed', /r\.submitted === true \|\| r\.submitted === 'unknown'/.test(src))
  ok('[T8] 复用路径不重复写', /if \(r\.reused\)/.test(src))
  ok('[T8] drawInner 一进来就先落一条账', /upsertTask\(c, __tid, \{ status: 'submitting'/.test(src))
  ok('[T8] drawComfyOnce 沿用预分配的任务号', /opts\.__preTaskId\) \|\| ''\) \|\| \('draw-'/.test(src))
  // 内部字段不能留在返回值里（上层会往 QQ 消息里拼）
  ok('[T8] 包装层会清理内部字段', /delete r\.__taskId; delete r\.__promptId;/.test(src))
  // 台账里绝不能出现提示词
  ok('[T8] 台账写入点不带提示词', !/upsertTask\(c, __tid, \{[^}]*prompt/.test(src) && !/upsertTask\(c, tid, \{[^}]*prompt/.test(src))
}

// ── T9 非 Windows 不尝试 cmd 自启 ─────────────────────────────────
console.log('\n[T9] ComfyUI 自启的平台闸门')
{
  ok('[T9] win32 允许自启', canAutoStartComfy('win32') === true)
  ok('[T9] linux/darwin 不允许', canAutoStartComfy('linux') === false && canAutoStartComfy('darwin') === false)
  const src = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8').replace(/\r/g, '')
  ok('[T9] ensureComfy 先过平台闸门', /if \(!canAutoStartComfy\(\)\) \{/.test(src))
  ok('[T9] spawn 的异步 error 有监听', /child\.once\('error', \(e\) => \{/.test(src))
}

srv.close()
rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
