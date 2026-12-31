/**
 * selftest-broadcast.mjs — 群发队列（broadcast.js）的离线回归。
 *
 * 覆盖两类真 bug（都是 2026-12-23 审计里定位、本轮修的）：
 *   [1] 撤回窗口算错：以前拿整批 done_at 当"发送时刻"，批量发慢一点，
 *       最早那条明明在 2 分钟内也会被判超时拒绝撤回。要求按每个目标自己的发送时刻算。
 *   [2] 损坏库被静默吞成空库：broadcast-tasks.json 读了不是 JSON（断电写一半/手改坏）时，
 *       以前 loadStore 直接 return {tasks:[]}，下一次写就把这份空库覆盖回去，
 *       已确认的群发队列全丢。要求区分「文件不存在（首次）」与「文件损坏（必须报错、不许覆盖）」。
 *
 * 设计约束：
 *   · 不联网、不发真消息（client 用替身，只记账）。
 *   · 每个用例一个独立临时目录，跑完删干净。
 *   · 断言按行为（返回值/盘上内容），不按行号，不看源码文本。
 *
 * 用法：node scripts/selftest-broadcast.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')
const modUrl = pathToFileURL(join(repoRoot, 'dist', 'features', 'broadcast.js')).href

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) { pass += 1; return }
  fails.push(detail ? `${name} —— ${detail}` : name)
}
function eq(actual, expected, name) {
  ok(Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected), name, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

const mod = await import(modUrl)
const { createTask, getTask, advanceTask, recallTaskMessage, loadStoreSafe } = mod

// ── 替身客户端：只记账，永远成功 ──
function fakeClient() {
  const sent = []
  let seq = 0
  const mk = (kind) => async (peerId, content) => {
    seq += 1
    const id = `mid-${kind}-${seq}`
    sent.push({ kind, peerId, id })
    return { ok: true, data: { id } }
  }
  return {
    sent,
    sendGroupText: mk('group'),
    sendC2cText: mk('c2c'),
    sendGroupCard: mk('groupcard'),
    sendC2cCard: mk('c2ccard'),
    recallMessage: async (peerId, messageId, scope) => {
      sent.push({ kind: 'recall', peerId, messageId, scope })
      return { ok: true }
    },
  }
}

function freshDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `bcs-${tag}-`))
  return d
}

// ════════════════════════════════════════════════════════
// [1] 撤回窗口按每个目标自己的发送时刻算
// ════════════════════════════════════════════════════════
{
  const root = freshDir('recall')
  try {
    const t = createTask(root, {
      type: 'text',
      payload: { content: 'hello' },
      targets: [
        { scope: 'group', peerId: 'gA' },
        { scope: 'group', peerId: 'gB' },
      ],
      state: 'queued',
    })
    ok(!!t?.task_id, '[1] 建任务成功', JSON.stringify(t))
    // 建出来是草稿，必须先确认才会推进（这是本模块的既定状态机，不是测试要绕的东西）
    mod.confirmTask(root, t.task_id)

    const c = fakeClient()
    // 发第一个目标
    await advanceTask(root, t.task_id, c, {})
    const after1 = getTask(root, t.task_id)
    const r1 = after1.results?.[mod.targetKey('group', 'gA')]
    ok(r1?.ok === true, '[1] 目标 A 已发送', JSON.stringify(r1))
    ok(typeof r1?.sent_at === 'number' && r1.sent_at > 0, '[1] 目标 A 结果里带 sent_at（本次修复新增）', JSON.stringify(r1))

    // 把 A 的发送时刻伪造成 90 秒前（仍在 2 分钟内）
    // 把任务整批 done_at 伪造成 5 分钟前（模拟批量发送拖长，最后才写 done_at）
    const store = mod.loadStoreSafe(root).store
    const it = store.tasks.find((x) => x.task_id === t.task_id)
    const k1 = mod.targetKey('group', 'gA')
    it.results[k1].sent_at = Date.now() - 90 * 1000
    it.done_at = Date.now() - 5 * 60 * 1000
    writeFileSync(join(root, '.qqbot', 'broadcast-tasks.json'), JSON.stringify(store, null, 2), 'utf8')

    const rec = await recallTaskMessage(root, t.task_id, 'gA', c, 'group')
    ok(rec.ok === true, '[1] A 在 90 秒前发出 → 应允许撤回（旧代码用 done_at 会误判超时）', JSON.stringify(rec))

    // A 的发送时刻改成 3 分钟前 → 必须拒绝
    const store2 = mod.loadStoreSafe(root).store
    const it2 = store2.tasks.find((x) => x.task_id === t.task_id)
    it2.results[k1].sent_at = Date.now() - 3 * 60 * 1000
    it2.done_at = Date.now() - 10 * 1000 // done_at 很新，不允许因此放行
    writeFileSync(join(root, '.qqbot', 'broadcast-tasks.json'), JSON.stringify(store2, null, 2), 'utf8')

    const rec2 = await recallTaskMessage(root, t.task_id, 'gA', c, 'group')
    ok(rec2.ok === false, '[1] A 在 3 分钟前发出 → 必须拒绝撤回（不能拿新的 done_at 冒充）', JSON.stringify(rec2))
    ok(String(rec2.err || '').includes('2 分钟'), '[1] 拒绝理由说明 2 分钟窗口', String(rec2.err))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ════════════════════════════════════════════════════════
// [2] 损坏库不许被静默吞成空库、更不许被空库覆盖
// ════════════════════════════════════════════════════════
{
  const root = freshDir('corrupt')
  try {
    mkdirSync(join(root, '.qqbot'), { recursive: true })
    const file = join(root, '.qqbot', 'broadcast-tasks.json')

    // 2a. 文件不存在 = 首次使用，应正常返回空库、不报错
    const s0 = loadStoreSafe(root)
    ok(s0.ok === true && Array.isArray(s0.store?.tasks) && s0.store.tasks.length === 0, '[2a] 文件不存在 → 正常空库', JSON.stringify(s0))
    eq(s0.reason, 'missing', '[2a] reason 标为 missing')

    // 2b. 损坏文件（写一半的 JSON）→ 必须报 error，且不能当成空库
    writeFileSync(file, '[{"task_id":"t1","statu', 'utf8')
    const s1 = loadStoreSafe(root)
    ok(s1.ok === false, '[2b] 损坏文件 → ok=false', JSON.stringify(s1))
    eq(s1.reason, 'corrupt', '[2b] reason 标为 corrupt')
    ok(!s1.store || (s1.store.tasks || []).length === 0, '[2b] 损坏时不返回任何"看起来正常"的库')

    // 2c. 关键是「不许覆盖」：走一次写路径后，盘上必须还是那段坏数据（留给人工/备份恢复），
    //     而不是被一份空库覆盖掉。
    const before = readFileSync(file, 'utf8')
    await createTask(root, { type: 'text', payload: { content: 'x' }, targets: [{ scope: 'group', peerId: 'g' }], state: 'draft' })
    const after = readFileSync(file, 'utf8')
    ok(after === before, '[2c] 损坏库在写入失败后必须原样保留（不能被空库覆盖）', `before=${before.length}B after=${after.length}B`)

    // 2d. 损坏时写操作要明确失败，而不是假装成功
    const created = await createTask(root, { type: 'text', payload: { content: 'y' }, targets: [{ scope: 'group', peerId: 'g' }], state: 'draft' })
    ok(created === undefined || created === null, '[2d] 库损坏时 createTask 必须返回空（不许报"建成功"）', JSON.stringify(created))

    // 2e. 结构对但 tasks 不是数组 → 也算损坏
    writeFileSync(file, JSON.stringify({ tasks: 'oops' }), 'utf8')
    const s2 = loadStoreSafe(root)
    ok(s2.ok === false && s2.reason === 'corrupt', '[2e] tasks 非数组 → corrupt', JSON.stringify(s2))

    // 2f. 正常库原样读得出来
    writeFileSync(file, JSON.stringify({ tasks: [{ task_id: 'live1', state: 'done', targets: [], results: {}, retries: {} }] }), 'utf8')
    const s3 = loadStoreSafe(root)
    ok(s3.ok === true && s3.store.tasks.length === 1 && s3.store.tasks[0].task_id === 'live1', '[2f] 正常库正常读出', JSON.stringify(s3))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ════════════════════════════════════════════════════════
// [3] 回归护栏：修 [1][2] 不能把原有的隔离语义弄坏
// ════════════════════════════════════════════════════════
{
  const root = freshDir('guard')
  try {
    // 3a. 群和私聊同 id 各自一条结果，互不串
    const t = createTask(root, {
      type: 'text',
      payload: { content: 'hi' },
      targets: [
        { scope: 'group', peerId: 'same' },
        { scope: 'c2c', peerId: 'same' },
      ],
      state: 'queued',
    })
    const c = fakeClient()
    mod.confirmTask(root, t.task_id)
    await advanceTask(root, t.task_id, c, {})
    const st = getTask(root, t.task_id)
    ok(!!st.results[mod.targetKey('group', 'same')], '[3a] 群回执写在 group: 键下')
    ok(!st.results[mod.targetKey('c2c', 'same')], '[3a] 私聊键此时还没写（没有被群回执冒充）')

    // 3b. 取消后不复活
    const store = mod.loadStoreSafe(root).store
    const it = store.tasks.find((x) => x.task_id === t.task_id)
    it.state = 'cancelled'
    writeFileSync(join(root, '.qqbot', 'broadcast-tasks.json'), JSON.stringify(store, null, 2), 'utf8')
    await advanceTask(root, t.task_id, c, {})
    ok(getTask(root, t.task_id).state === 'cancelled', '[3b] 取消是终态，推进不得复活')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ════════════════════════════════════════════════════════
// [4] T2-2 发送结果未知/意图已落盘无回执：不自动重发，转待核对
// ════════════════════════════════════════════════════════
{
  const root = freshDir('unknown')
  try {
    const c = fakeClient()
    const t = createTask(root, { type: 'text', payload: { content: 'hi' }, targets: [{ scope: 'group', peerId: 'g1' }], state: 'queued' })
    mod.confirmTask(root, t.task_id)
    // 4a. 模拟进程在发送前已落盘意图但没有回执：重启后不得重发
    const store = mod.loadStoreSafe(root).store
    const it = store.tasks.find((x) => x.task_id === t.task_id)
    it.intents = { [mod.targetKey('group', 'g1')]: { state: 'sending', at: Date.now() } }
    writeFileSync(join(root, '.qqbot', 'broadcast-tasks.json'), JSON.stringify(store, null, 2), 'utf8')
    const after = await advanceTask(root, t.task_id, c, {})
    ok(c.sent.length === 0, '[4a] 意图已落盘但无回执 → 重启不重发', JSON.stringify(c.sent))
    ok(after?.state === 'pending_review', '[4a] 转待核对而非继续发送', after?.state)
    ok(after?.results?.[mod.targetKey('group', 'g1')]?.unknown === true, '[4a] 结果标 unknown', JSON.stringify(after?.results))

    // 4b. 发送抛错（平台可能已受理后回包丢失）→ 只写一次，第二次推进不重试
    const root2 = freshDir('unknown2')
    try {
      let calls = 0
      const c2 = {
        sendGroupText: async () => { calls++; throw Error('accepted, then connection lost') },
        sendC2cText: async () => { calls++; throw Error('accepted, then connection lost') },
        sendGroupCard: async () => { calls++; throw Error('accepted, then connection lost') },
        sendC2cCard: async () => { calls++; throw Error('accepted, then connection lost') },
      }
      const t2 = createTask(root2, { type: 'text', payload: { content: 'hi' }, targets: [{ scope: 'group', peerId: 'g1' }], state: 'queued' })
      mod.confirmTask(root2, t2.task_id)
      await advanceTask(root2, t2.task_id, c2, {})
      const r2 = await advanceTask(root2, t2.task_id, c2, {})
      ok(calls === 1, '[4b] 抛错结果未知只尝试一次', 'calls=' + calls)
      ok(r2?.state === 'pending_review' && r2?.results?.[mod.targetKey('group', 'g1')]?.unknown === true, '[4b] 保留待核对且不自动重发', JSON.stringify({ state: r2?.state, results: r2?.results }))
    } finally { rmSync(root2, { recursive: true, force: true }) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ════════════════════════════════════════════════════════
console.log('')
if (fails.length) {
  console.log(`selftest-broadcast: 通过 ${pass} 项，失败 ${fails.length} 项`)
  for (const f of fails) console.log(`  ✗ ${f}`)
  process.exitCode = 1
} else {
  console.log(`selftest-broadcast: 通过 ${pass} 项，失败 0 项`)
}
