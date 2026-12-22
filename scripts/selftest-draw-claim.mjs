// -*- coding: utf-8 -*-
/**
 * 重启认领自检（K4：prompt_id 持久化 → 重启后先查历史 → 能复用就不重排）
 *
 * 关键：这里**不 patch 被测函数**，而是起一个假的 ComfyUI HTTP 服务，
 * 让 draw-core 真的去 fetch。判断"有没有重复排队"靠数假服务收到的
 * POST /prompt 次数——这是唯一能证明"没重排"的观测点。
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const E = process.env.QQBOT_EXT_DIR || join(process.cwd(), 'dshqqbot', '.qqbot-extensions')
const root = mkdtempSync(join(tmpdir(), 'qqbot-claim-'))
process.env.QQBOT_MEMORY_DATA_ROOT = root
const core = await import(pathToFileURL(join(E, 'lib', 'draw-core.mjs')).href)
const { claimTaskFromLedger, reclaimIfDuplicate, idempotencyKey, upsertTask, readTaskLedger, writeTaskLedger, taskLedgerPath } = core

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${detail !== undefined ? '  ← ' + JSON.stringify(detail) : ''}`) }
}

// ── 假 ComfyUI ─────────────────────────────────────────────────────────────
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(200, 0x42),
])
let state = {}
let hits = {}
// ComfyUI 出错时 /view 有时会回一页 HTML。必须造得**够长**，
// 否则会被"太小了（<40 字节）"那条规则先拦下，测不到 HTML 判定。
function htmlErrorPage() {
  return '<!DOCTYPE html><html><head><title>Internal Server Error</title></head>'
    + '<body><h1>500 Internal Server Error</h1><p>CUDA out of memory</p></body></html>'
}
function reset(s) {
  state = { history: {}, queue: [], promptStatus: 200, promptBody: { prompt_id: 'PID-1' }, viewBody: PNG, ...s }
  hits = { prompt: 0, history: 0, queue: 0, view: 0 }
}
reset({})

const srv = createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type })
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
  }
  if (u.pathname === '/prompt' && req.method === 'POST') {
    hits.prompt++
    // 模拟"提交成功了但回执丢了"：接了请求，回 200
    return send(state.promptStatus, state.promptBody)
  }
  if (u.pathname.startsWith('/history/')) {
    hits.history++
    const pid = decodeURIComponent(u.pathname.slice('/history/'.length))
    const h = state.history
    if (h === 'http500') return send(500, { error: 'boom' })
    if (h === 'http404') return send(404, { error: 'not found' })
    if (h === 'throw') { try { req.socket.destroy() } catch { /* */ } return }
    return send(200, h && h[pid] ? { [pid]: h[pid] } : {})
  }
  if (u.pathname === '/queue') {
    hits.queue++
    if (state.queue === 'throw') { try { req.socket.destroy() } catch { /* */ } return }
    if (state.queue === 'http500') return send(500, { error: 'boom' })
    const rows = state.queue === 'has' ? [[1, 'PID-1', {}, {}, []]] : []
    return send(200, { queue_running: rows, queue_pending: [] })
  }
  if (u.pathname === '/view') {
    hits.view++
    return send(200, state.viewBody, 'image/png')
  }
  if (u.pathname === '/system_stats') return send(200, { devices: [] })
  return send(404, {})
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + srv.address().port
// 2026-12-22（K4/H2）：认领/取图查的是 ComfyUI 的 comfyUrl，不是 SD 的 baseUrl。
// 真实配置只写 comfyUrl；测试原来只给 baseUrl，把「查错端口」这个 bug 盖住了。
const cfg = { dataRoot: root, baseUrl: base, comfyUrl: base, comfyPollTimeoutMs: 3000 }

const doneHist = (node = '9', file = 'final.png') => ({
  'PID-1': {
    status: { status_str: 'success', completed: true },
    outputs: { [node]: { images: [{ filename: file, subfolder: 'qqbot', type: 'output' }] } },
  },
})

// ── 1. claimTaskFromLedger 四种结论 ───────────────────────────────────────
console.log('\n[C1] claimTaskFromLedger：历史有图就直接复用（最省事也最正确）')
{
  reset({ history: doneHist() })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T1', promptId: 'PID-1', saveNode: '9' })
  ok('[C1] 结论是 done', r.state === 'done', r)
  ok('[C1] 带回了原图文件名', r.image && r.image.filename === 'final.png', r.image)
  ok('[C1] 查了历史', hits.history >= 1)
  ok('[C1] **没有**提交新任务（关键：不重复排队）', hits.prompt === 0, hits)
  ok('[C1] 查历史就够了，不必读队列', hits.queue === 0, hits)
}

console.log('\n[C2] 历史按 saveNode 取图（不会拿蒙版/预览顶上）')
{
  reset({
    history: {
      'PID-1': {
        status: { status_str: 'success' },
        outputs: {
          9: { images: [{ filename: 'mask.png', type: 'temp' }] },
          12: { images: [{ filename: 'real.png', type: 'output' }] },
        },
      },
    },
  })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T2', promptId: 'PID-1', saveNode: '12' })
  ok('[C2] 认的是记录里的节点', r.image && r.image.filename === 'real.png', r.image)
  const r2 = await claimTaskFromLedger(cfg, { taskId: 'T3', promptId: 'PID-1', saveNode: '9' })
  ok('[C2] 换个节点就取到另一张（说明 saveNode 真的生效）', r2.image && r2.image.filename === 'mask.png', r2.image)
}

console.log('\n[C3] 还在队列里 → running（不重提）')
{
  reset({ history: {}, queue: 'has' })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T4', promptId: 'PID-1' })
  ok('[C3] 结论是 running', r.state === 'running', r)
  ok('[C3] 理由指向队列', r.why === 'in-queue', r)
  ok('[C3] 没有提交新任务', hits.prompt === 0)
}

console.log('\n[C4] 队列和历史都没有 → absent（可以安全重提）')
{
  reset({ history: {}, queue: [] })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T5', promptId: 'PID-1' })
  ok('[C4] 结论是 absent', r.state === 'absent', r)
  ok('[C4] 没提交新任务（这里只做判定）', hits.prompt === 0)
}

console.log('\n[C5] 查不清时必须 unknown，绝不能当成 absent')
{
  reset({ history: 'http500' })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T6', promptId: 'PID-1' })
  ok('[C5] /history 500 → unknown', r.state === 'unknown', r)

  reset({ history: 'throw' })
  const r2 = await claimTaskFromLedger(cfg, { taskId: 'T7', promptId: 'PID-1' })
  ok('[C5] /history 连接炸了 → unknown', r2.state === 'unknown', r2)

  reset({ history: {}, queue: 'throw' })
  const r3 = await claimTaskFromLedger(cfg, { taskId: 'T8', promptId: 'PID-1' })
  ok('[C5] /queue 连接炸了 → unknown', r3.state === 'unknown', r3)

  reset({ history: {}, queue: 'http500' })
  const r4 = await claimTaskFromLedger(cfg, { taskId: 'T9', promptId: 'PID-1' })
  ok('[C5] /queue 500 → unknown', r4.state === 'unknown', r4)

  ok('[C5] 这几次都没有提交新任务', hits.prompt === 0)
}

console.log('\n[C6] /history 404 是"确实没有"（ComfyUI 重启清历史），可以重提')
{
  reset({ history: 'http404' })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T10', promptId: 'PID-1' })
  ok('[C6] 404 → absent', r.state === 'absent', r)
  ok('[C6] 理由说得清', r.why === 'history-404', r)
}

console.log('\n[C7] 历史里有记录但报错 → absent（确实失败过，重提合理）')
{
  reset({
    history: { 'PID-1': { status: { status_str: 'error', completed: false }, outputs: {} } },
  })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T11', promptId: 'PID-1' })
  ok('[C7] 报错的历史 → absent', r.state === 'absent', r)
}

console.log('\n[C8] 历史有记录但还没出图 → running（别急着重提）')
{
  reset({
    history: { 'PID-1': { status: { status_str: 'success', completed: false }, outputs: {} } },
  })
  const r = await claimTaskFromLedger(cfg, { taskId: 'T12', promptId: 'PID-1', saveNode: '9' })
  ok('[C8] 还没出图 → running', r.state === 'running', r)
}

// ── 2. reclaimIfDuplicate：入口处到底会不会重复排队 ──────────────────────
console.log('\n[C9] reclaimIfDuplicate：已有图在跑时**真的不提交**')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const key = idempotencyKey({ prompt: '一只白猫', width: 1024, height: 1024, steps: 8, seed: 7, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLD1', { status: 'queued', submitted: true, promptId: 'PID-1', idempotencyKey: key, createdAt: new Date().toISOString() })

  reset({ history: {}, queue: 'has' })
  const r = await reclaimIfDuplicate(cfg, key, { excludeTaskId: 'NEW1' })
  ok('[C9] 返回了阻断结果（不是 null）', r !== null, r)
  ok('[C9] 标成 busy', r && r.busy === true, r)
  ok('[C9] ok=false（上层不会当成功）', r && r.ok === false, r)
  ok('[C9] 理由指明"同一组输入在跑"', r && /comfy-inflight/.test(r.reason), r && r.reason)
  ok('[C9] 带着 taskId 方便排查', r && r.taskId === 'OLD1', r && r.taskId)
  ok('[C9] 标了 submitted（上层据此不会立刻重试）', r && r.submitted === true, r && r.submitted)
  ok('[C9] **一次都没提交**', hits.prompt === 0, hits)
}

console.log('\n[C10] 已经出过图 → 直接复用（真的把图取回本地），也不提交')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const out = join(root, 'reuse', 'final.png')
  const key = idempotencyKey({ prompt: '一只黑猫', width: 1024, height: 1024, steps: 8, seed: 7, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLD2', { status: 'queued', submitted: true, promptId: 'PID-1', saveNode: '9', idempotencyKey: key, createdAt: new Date().toISOString() })
  reset({ history: doneHist('9', 'reuse-me.png') })
  const r = await reclaimIfDuplicate(cfg, key, { excludeTaskId: 'NEW2', out })
  ok('[C10] 返回成功', r && r.ok === true, r)
  ok('[C10] 标了 reused', r && r.reused === true, r)
  ok('[C10] 落到了调用方指定的路径', r && r.path === out, r && r.path)
  ok('[C10] 文件真的存在且非空', existsSync(out) && readFileSync(out).length > 100, existsSync(out))
  ok('[C10] 字节数对得上', r && r.bytes === readFileSync(out).length, r && r.bytes)
  ok('[C10] 取图走的是 /view（不是凭空造文件）', hits.view === 1, hits)
  ok('[C10] **没有提交**', hits.prompt === 0, hits)
  ok('[C10] 旧任务被标成 done', (readTaskLedger(cfg).tasks.find((t) => t.taskId === 'OLD2') || {}).status === 'done')
  ok('[C10] 留下复用痕迹（排查时看得出这张不是新出的）',
    (readTaskLedger(cfg).tasks.find((t) => t.taskId === 'OLD2') || {}).reusedBy === 'restart-claim')
  ok('[C10] 没留 .part- 垃圾', !readdirSync(join(root, 'reuse')).some((f) => f.includes('.part-')))

  // 服务端回一页 HTML（出错时的典型表现）→ 绝不能当 png 存下。
  // ⚠️ 必须够长（>40 字节）！短字符串会先被"太小了"那条规则拦下，
  //    根本没走到魔数/HTML 判定，等于没测到点子上（这条踩过一次坑）。
  // 服务端回一页 HTML（出错时的典型表现）→ 绝不能当 png 存下。
  // ⚠️ 必须够长（>40 字节）！短字符串会先被"太小了"那条规则拦下，
  //    根本没走到魔数/HTML 判定，等于没测到点子上（这条踩过一次坑）。
  // ⚠️ 而且必须**重新放一条 pending 任务**：上面那次成功已经把它标成 done 了，
  //    照原样再调 reclaim 会直接返回 null —— 根本没走到下载，
  //    "删掉字节校验"的变异就能轻松溜过去（这条也踩过）。
  const keyH = idempotencyKey({ prompt: '一只橘猫', width: 1024, height: 1024, steps: 8, seed: 9, arch: 'krea2', lora: '' })
  const arm = (outPath) => {
    rmSync(taskLedgerPath(cfg), { force: true })
    upsertTask(cfg, 'HTML1', { status: 'queued', submitted: true, promptId: 'PID-1', saveNode: '9', idempotencyKey: keyH, createdAt: new Date().toISOString() })
    reset({ history: doneHist('9', 'reuse-me.png'), viewBody: htmlErrorPage() })
    return outPath
  }
  const out2 = arm(join(root, 'reuse', 'bad.png'))
  const r2 = await reclaimIfDuplicate(cfg, keyH, { excludeTaskId: 'NEW2b', out: out2 })
  ok('[C10] 服务端回 HTML 时不复用（不存一个假 png）', r2 === null, r2)
  ok('[C10] 也没有留下假 png 文件', !existsSync(out2))
  ok('[C10] 这时放行让调用方正常出图', r2 === null)
  ok('[C10] 那次仍然没有偷偷提交', hits.prompt === 0)
  ok('[C10] 那次确实走到了下载（否则等于没测校验）', hits.view >= 1, hits)
  // ★ 上面几条挡不住"删掉字节校验"：校验删了之后 write 可能因为各种原因失败，
  //   也被兜成 null —— 结果一模一样，测试却以为在测校验。
  //   这里换个**父目录本来就有**的落点，排除"写盘炸了"这个干扰因素；
  //   于是唯一的区别就只剩"校验有没有拦住"，断言才真的管校验。
  const out3 = arm(join(root, 'reuse', 'bad2.png')) // 父目录 reuse/ 上面已经建好了
  const r3 = await reclaimIfDuplicate(cfg, keyH, { excludeTaskId: 'NEW3b', out: out3 })
  ok('[C10] 父目录已存在时，HTML 依然不能被当成图存下来', r3 === null, r3)
  ok('[C10] 而且确实没落盘（说明是靠校验拦的，不是靠写盘失败）', !existsSync(out3))
}

console.log('\n[C10b] 没给 out 就不充充复用（不知道放哪就别乱放）')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const key = idempotencyKey({ prompt: '一只白狗', width: 1024, height: 1024, steps: 8, seed: 7, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLD6', { status: 'queued', submitted: true, promptId: 'PID-1', idempotencyKey: key, createdAt: new Date().toISOString() })
  reset({ history: doneHist() })
  const r = await reclaimIfDuplicate(cfg, key, { excludeTaskId: 'NEW6' })
  ok('[C10b] 没给 out 时返回 null（放行）', r === null, r)
  ok('[C10b] 而且根本没去下载', hits.view === 0, hits)
  ok('[C10b] 没有提交', hits.prompt === 0)
}

console.log('\n[C11] 查不清 → 也阻断（宁可多等，不要重复排队）')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const key = idempotencyKey({ prompt: '一只灰猫', width: 1024, height: 1024, steps: 8, seed: 7, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLD3', { status: 'queued', submitted: 'unknown', promptId: 'PID-1', idempotencyKey: key, createdAt: new Date().toISOString() })
  reset({ history: 'http500' })
  const r = await reclaimIfDuplicate(cfg, key, { excludeTaskId: 'NEW3' })
  ok('[C11] 返回阻断', r !== null && r.busy === true, r)
  ok('[C11] submitted 是 unknown（不是 true 也不是 false）', r && r.submitted === 'unknown', r && r.submitted)
  ok('[C11] 提示说清"先别重提"', r && /先别重提/.test(String(r.hint)), r && r.hint)
  ok('[C11] 没有提交', hits.prompt === 0)
}

console.log('\n[C12] 确实没有了 → 放行（返回 null），并把旧任务标 failed')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const key = idempotencyKey({ prompt: '一只花猫', width: 1024, height: 1024, steps: 8, seed: 7, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLD4', { status: 'queued', submitted: true, promptId: 'PID-1', idempotencyKey: key, createdAt: new Date().toISOString() })
  reset({ history: {}, queue: [] })
  const r = await reclaimIfDuplicate(cfg, key, { excludeTaskId: 'NEW4' })
  ok('[C12] 返回 null（放行，允许正常提交）', r === null, r)
  const rec = readTaskLedger(cfg).tasks.find((t) => t.taskId === 'OLD4')
  ok('[C12] 旧任务被标成 failed（不会下次又被翻出来）', rec && rec.status === 'failed', rec && rec.status)
  ok('[C12] 记下了原因', rec && !!rec.why, rec && rec.why)
  ok('[C12] 这一步仍然没有提交（提交是调用方的事）', hits.prompt === 0)
}

console.log('\n[C13] 幂等键不同 → 不拦（用户真想再来一张时就该放行）')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const keyA = idempotencyKey({ prompt: '一只白猫', width: 1024, height: 1024, steps: 8, seed: 7, arch: 'krea2', lora: '' })
  const keyB = idempotencyKey({ prompt: '一只白猫', width: 1024, height: 1024, steps: 8, seed: 8, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLD5', { status: 'queued', submitted: true, promptId: 'PID-1', idempotencyKey: keyA, createdAt: new Date().toISOString() })
  reset({ history: {}, queue: 'has' })
  const r = await reclaimIfDuplicate(cfg, keyB, { excludeTaskId: 'NEW5' })
  ok('[C13] 换个 seed 就不拦（能正常再来一张）', r === null, r)
  ok('[C13] 而且根本没去打 ComfyUI 问', hits.history === 0 && hits.queue === 0, hits)
}

console.log('\n[C14] 已结束的旧任务不再参与认领')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const key = idempotencyKey({ prompt: '一只黄猫', width: 512, height: 512, steps: 4, seed: 1, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OLDD', { status: 'done', promptId: 'PID-1', idempotencyKey: key, createdAt: new Date().toISOString() })
  reset({ history: {}, queue: 'has' })
  const r = await reclaimIfDuplicate(cfg, key, {})
  ok('[C14] done 的不拦', r === null, r)
  reset({ history: {}, queue: 'has' })
  rmSync(taskLedgerPath(cfg), { force: true })
  upsertTask(cfg, 'OLDF', { status: 'failed', promptId: 'PID-1', idempotencyKey: key, createdAt: new Date().toISOString() })
  const r2 = await reclaimIfDuplicate(cfg, key, {})
  ok('[C14] failed 的也不拦', r2 === null, r2)
}

console.log('\n[C15] 没有 prompt_id 时靠"同类幂等键还在跑"推断')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const key = idempotencyKey({ prompt: '一只粉猫', width: 512, height: 512, steps: 4, seed: 2, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'OTHER', { status: 'queued', submitted: true, promptId: 'PID-X', idempotencyKey: key, createdAt: new Date().toISOString() })
  reset({ history: {}, queue: [] })
  const r = await claimTaskFromLedger(cfg, { taskId: 'SELF', promptId: '', idempotencyKey: key })
  ok('[C15] 同类任务还在 → running（上次很可能其实提交成功了）', r.state === 'running', r)
  ok('[C15] 点出了是哪一条', r.byIdempotency === 'OTHER', r)

  // 只有自己那条（没有别的同类）→ 说明真的没提交
  const r2 = await claimTaskFromLedger(cfg, { taskId: 'OTHER', promptId: '', idempotencyKey: key })
  ok('[C15] 同类只有自己（被 exclude 掉）→ absent', r2.state === 'absent', r2)

  // 2026-12-22（K4/H7）：提交超时留下的 unknown 任务没有 prompt_id —— 必须判 unknown，
  // 不许当 absent 放行重提（否则同一张图在 ComfyUI 里排两遍）。
  const r3 = await claimTaskFromLedger(cfg, {
    taskId: 'TIMEDOUT', promptId: '', idempotencyKey: key,
    status: 'submitting', submitted: 'unknown', uncertain: true,
  })
  ok('[C15] 无 prompt_id 但上次提交超时(unknown) → 不能判成 absent', r3.state === 'unknown', r3)
  ok('[C15] 判 unknown 时带原因，方便排查', /submit-inflight|prompt-id/.test(String(r3.reason || '')), r3)
}

// ── 3. 接线 ────────────────────────────────────────────────────────────────
console.log('\n[C16] 接线：draw() 入口真的会先认领')
{
  const src = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8').replace(/\r/g, '')
  ok('[C16] 入口调了 reclaimIfDuplicate', /await reclaimIfDuplicate\(c,\s*drawIdemKey/.test(src))
  ok('[C16] 认领在 upsertTask 之前（否则先落一条新任务就认不出旧的）',
    // 2026-12-22：draw() 外层现在会先用 __preTaskId 预落一条 early ledger（status:'submitting'），
    // 所以不能再拿「全文第一次出现 status:'submitting'」当基准。改为比较「认领」与它后面
    // 那条真正的 upsertTask(c, drawTaskId, …) 的先后。
    (() => {
      const at = src.indexOf('const reclaimed = await reclaimIfDuplicate(c, drawIdemKey')
      const up = src.indexOf('upsertTask(c, drawTaskId', at)
      return at > 0 && up > at
    })(), 'order')
  ok('[C16] 认领命中时直接 return（不会继续往下提交）',
    /const reclaimed = await reclaimIfDuplicate[\s\S]{0,200}\n\s*if \(reclaimed\) return reclaimed;/.test(src))
  ok('[C16] saveNode 扫描在台账之前（重启才能按同节点取图）',
    src.indexOf('wf.__saveNode = saves.length') < src.indexOf('saveNode: wf.__saveNode'), 'order')
}

srv.close()
rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
