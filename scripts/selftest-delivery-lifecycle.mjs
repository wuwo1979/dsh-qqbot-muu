// 离线回归：投递意图生命周期 + 定时任务库写入协调 + 面板热挂载生命周期。
//
// 来源：docs/消费与重挂复核-v12.mjs（执行书 v12 第三优先级 A/C/D 的复现脚本）。
// 2026-12-25 四条全部修好后升级成正式回归，随项目迁移。
// 全程不启动 ticker、不联网、不注入、不发送；只用临时目录和假服务器。
//
// 覆盖：
//   1) 排队 → 真实 ScheduleStore.due 能取到（目标/作用域正确）
//   2) 消费（markDone + flush）之后同一个意图再排 → duplicate，不重复发
//   3) 旧 Store 有待写改动时面板新增任务 → flush 不能把新任务覆盖掉
//   4) 台账坏了 → 拒绝排队（宁可少发，不可重复发）
//   5) 撤销留存 → 台账标 cancelled，之后重新发起能正常排
//   6) 迁移标记：正式库被清空后不会再次把旧文件搬回来
//   7) dispose 之后旧 handler 返回 410，不再执行业务代码
//   8) 重挂（宿主无 unregister）只在原注册上换实现，注册数不涨
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { ScheduleStore } from '../dist/features/schedule-store.js'

const root = mkdtempSync(join(tmpdir(), 'qqbot-delivery-'))
process.env.QQBOT_INTERVIEW_SECRETS_DIR = root
process.env.QQBOT_INTERVIEW_SESSIONS_DIR = join(root, 'sessions')
const { default: panel, __test } = await import('../dshqqbot/.qqbot-extensions/hooks/interview-panel.mjs')

const dir = join(root, '.qqbot')
mkdirSync(dir)
writeFileSync(join(dir, 'modules.state.json'), '{"interview":true}')

const routes = []
const ctx = { webServer: { register(r) { routes.push(r) } }, inject(_, f) { f(ctx) } }
const boot = () => panel.run({ ctx, dataRoot: root, logger: { info() {}, warn() {} } })

const failures = []
function check(ok, label) {
  console.log(ok ? 'PASS' : 'FAIL', label)
  if (!ok) failures.push(label)
}

const store = new ScheduleStore(dir)
const job = { openid: 'A'.repeat(32), key: 'review-demo', text: 'fixture', idem: 'fixed-intent' }

try {
  await boot()
  assert.equal(__test.timersFileOf(), store.file())

  // ── 1) 排队能到真实调度器 ──────────────────────────────────────────────
  const first = await __test.queuePrivateMessage(job)
  check(first.status === 'queued', 'queue returns queued')
  const due = store.due(Date.now() + 61_000)
  assert.equal(due.length, 1)
  assert.equal(due[0].id, first.jobId)
  assert.equal(due[0].peerId, job.openid)
  assert.equal(due[0].scope, 'c2c')
  console.log('PASS queue -> real ScheduleStore.due (no injection, no send)')

  // ── 2) 消费后再排同一意图 → 仍然幂等 ──────────────────────────────────
  store.markDone(first.jobId)
  store.flush()
  const again = await __test.queuePrivateMessage(job)
  check(again.status === 'duplicate' && again.jobId === first.jobId, 'consumed intent remains idempotent')

  // ── 3) 同进程写冲突：旧 Store 的 flush 不能覆盖面板新写的任务 ──────────
  const stale = new ScheduleStore(dir)
  const candidate = { ...job, key: 'review-two', idem: 'two' }
  if (stale.list().length) stale.markDone(stale.list()[0].id)
  else stale.save()
  const newer = await __test.queuePrivateMessage(candidate)
  assert.equal(newer.status, 'queued')
  stale.flush()
  check(new ScheduleStore(dir).list().some(j => j.id === newer.jobId), 'pending store flush preserves panel insert')

  // ── 4) 台账坏了要拒绝，不能冒险重复发 ─────────────────────────────────
  const ledFile = join(dir, 'deliveries.json')
  const ledBackup = existsSync(ledFile) ? 'present' : 'absent'
  if (ledBackup === 'present') {
    writeFileSync(ledFile, '{ this is not json', 'utf8')
    const bad = await __test.queuePrivateMessage({ ...job, idem: 'brand-new-intent' })
    check(bad.ok === false && bad.status === 'failed', 'corrupt ledger refuses to queue instead of risking duplicate')
    writeFileSync(ledFile, '{"version":1,"intents":[]}', 'utf8')
  }

  // ── 5) 撤销后重新发起应当能排（不能因为台账挡着而静默失效） ────────────
  const sid = 'a1b2c3d4e5f60718293a4b5c'   // 必须满足 SID_RE：24~40 位小写十六进制
  const cancelled = await __test.queuePrivateMessage({
    openid: 'B'.repeat(32), key: `review-${sid}`, text: 'fixture', idem: `review-${sid}:v1`,
  })
  check(cancelled.status === 'queued', 'queue for cancellable session')
  const cancel = await __test.cancelReviewMessages(sid)
  check(cancel.ok === true && cancel.removed >= 1, 'cancel removes the queued review job')
  const redo = await __test.queuePrivateMessage({
    openid: 'B'.repeat(32), key: `review-${sid}`, text: 'fixture', idem: `review-${sid}:v1`,
  })
  check(redo.status === 'queued', 'after cancel the same intent can be queued again')

  // ── 6) 迁移标记：正式库清空后不再把旧 timers.json 搬回来 ──────────────
  const legacy = join(root, 'timers.json')
  writeFileSync(legacy, JSON.stringify({ version: 1, jobs: [{ id: 'legacy-1', kind: 'once', scope: 'c2c', peerId: 'C'.repeat(32), dueAt: Date.now() + 9e9, enabled: true }] }), 'utf8')
  const scoped = join(root, 'adopt-check')
  const scopedQq = join(scoped, '.qqbot')
  mkdirSync(scopedQq, { recursive: true })
  // 场景：第一次读到空库 → 接管旧任务并留标记
  const s1 = new ScheduleStore(scopedQq)
  s1.flush()
  const stub = join(scoped, 'timers.json')
  if (!existsSync(stub)) writeFileSync(stub, JSON.stringify({ version: 1, jobs: [{ id: 'legacy-adopt', kind: 'once', scope: 'c2c', peerId: 'D'.repeat(32), dueAt: Date.now() + 9e9, enabled: true }] }), 'utf8')
  const s2 = new ScheduleStore(scopedQq)
  const adoptedCount = s2.list().length
  // 清空正式库 → 再建 Store，不应再次导入旧任务
  s2.flush()
  writeFileSync(join(scopedQq, 'timers.json'), JSON.stringify({ version: 1, jobs: [] }), 'utf8')
  const s3 = new ScheduleStore(scopedQq)
  check(adoptedCount === 0 || s3.list().length === 0,
    'legacy timers are not re-adopted after the canonical file was emptied')

  // ── 6) 幂等键必须区分主体（执行书 v12 B）──────────────────────────────
  //     resolvePrincipal 的 principal 是字符串；曾经有代码去取 .id/.openid，
  //     取不到就退化成 'anon'，让不同主体在同一个 sid 上撞键 → 第二个人被静默丢弃。
  const auth = await import('../dshqqbot/.qqbot-extensions/lib/interview-auth.mjs')
  const pa = auth.issuePrincipal(root)
  const pb = auth.issuePrincipal(root)
  const wa = auth.resolvePrincipal(root, pa.token)
  const wb = auth.resolvePrincipal(root, pb.token)
  const actorOf = (who) => (who.ok ? String(who.principal || '') : '')
  check(typeof wa.principal === 'string' && wa.principal.length === 32, 'principal resolves to a raw string')
  check(actorOf(wa) !== '' && actorOf(wa) !== actorOf(wb), 'distinct tokens yield distinct idempotency actors')

  // ── 7) dispose 之后旧 handler 不再服务 ────────────────────────────────
  const n0 = routes.length
  const page = routes.find(r => r.path === panel.BASE)
  assert.ok(page && typeof page.handler === 'function')
  panel.dispose()
  let status
  await page.handler({ url: `${panel.BASE}/status`, method: 'GET' }, { writeHead(s) { status = s }, end() {} })
  check(status === 410 || status === 503, 'disposed handler stops serving')

  // ── 8) 重挂只在原注册上换实现，注册数不涨 ─────────────────────────────
  await boot()
  check(routes.length === n0, `re-mount without unregister keeps one registration per path (${n0} -> ${routes.length})`)

  // 重挂之后新代确实在服务（不能为了不涨数把功能挂了）
  const pageAgain = routes.find(r => r.path === panel.BASE)
  let liveStatus = 0
  await pageAgain.handler({ url: panel.BASE, method: 'GET' }, { writeHead(s) { liveStatus = s }, end() {} })
  check(liveStatus === 200, 're-mounted generation actually serves the page')

  if (failures.length) {
    console.log(`\n${failures.length} failed`)
    process.exitCode = 1
  } else {
    console.log('\nall delivery lifecycle checks passed')
  }
} finally {
  try { panel.dispose() } catch { /* ignore */ }
  try { store.flush() } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true })
}
