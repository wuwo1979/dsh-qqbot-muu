// 出站「延迟发送」跨会话串台契约（U2 离线实验固化为回归）
//
// 背景：lib/voice-queue.mjs 旧版是全局单文件队列，条目不带会话标识，
//       outbound/outbox.mjs 取出全部后用**当前回合**的 ctx 补发 ⇒
//       A 群的语音会被发进 B 群，同时 A 群自己也丢了。2026-12-19 已修（条目带 scope + drain 按 scope 过滤）。
//
// 本测试守 4 条契约：
//   [1] 队列条目必须带会话标识（否则无法判断归属）
//   [2] A 群的残留**不许**被 B 群的回合发出（串台 = 把私聊内容发到群里）
//   [3] A 群自己仍然发得出去（修复不能靠"谁都不发"来换绿）
//   [4] 拿不到会话标识时：拒绝入队 / 拒绝补发（fail-closed，宁可漏发不可错发）
//
// 全程：假数据根（系统临时目录）+ 假 ctx + 发送记录器。**不发任何真实请求。**
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ★ R2-PORTABLE 2026-12-20：这里以前写死 file:///F:/qqbot/...，换个盘/换个目录（或 CI 里 checkout 到
//   其它路径）就直接 "Cannot find module"，测试等于只在作者那台机器上存在。
//   改成从本文件位置往上找仓库根：scripts/ 的上一级就是仓库根。
const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')
const REPO = join(__here, '..')
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions')
const qm = await import(pathToFileURL(join(EXT, 'lib', 'voice-queue.mjs')).href)
const ob = await import(pathToFileURL(join(EXT, 'outbound', 'outbox.mjs')).href)

let pass = 0, fail = 0
const ok = (n, c, d) => { if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${d ? `  — ${d}` : ''}`) } }

const root = mkdtempSync(join(tmpdir(), 'qqbot-u2-'))
const A = { scope: 'group', targetId: 'GROUP_A', msgId: 'm1' }
const B = { scope: 'group', targetId: 'GROUP_B', msgId: 'm2' }

// 假 ctx：形状对齐 dist/features/ext-outbound.js:188-217 的 makeOutboundCtx
function makeCtx(dataRoot, target, phase = 'turnEnd') {
  const log = []
  return {
    log, dataRoot, target, phase, isLastChunk: true,
    logger: { warn() {}, info() {}, error() {} },
    async sendMedia({ path, kind }) { log.push({ to: target?.targetId, path, kind }); return true },
    next: async () => {},
  }
}

console.log('[1] 队列条目必须带会话标识')
{
  qm.enqueue(root, { path: 'C:/fake/a.mp3', text: 'A' }, qm.scopeOf({ target: A }))
  const raw = JSON.parse(readFileSync(qm.queueFile(root), 'utf8'))
  ok('条目带 scope 字段', !!raw[0]?.scope, `实际字段 ${JSON.stringify(Object.keys(raw[0] || {}))}`)
  ok('scope 能区分 A/B 两个群', qm.scopeOf({ target: A }) !== qm.scopeOf({ target: B }))
  ok('scope 对同一会话稳定', qm.scopeOf({ target: A }) === qm.scopeOf({ target: { ...A, msgId: 'other' } }),
    'msgId 变化不应改变会话归属')
}

console.log('\n[2] ★ 串台：队列里真的躺着别人条目时，B 群的回合不许发出它')
{
  // ★ 必须**直接摆队列文件**，不能用 enqueue 造数据 ——
  //   enqueue 自己就按 scope 隔离，用它造出来的队列天然干净，
  //   于是"drain 忘了过滤"这个 bug 不会暴露（第一版反向验证就因此漏掉了，A 拆掉过滤仍全绿）。
  const { writeFileSync, mkdirSync } = await import('node:fs')
  mkdirSync(join(root, '.qqbot'), { recursive: true })
  writeFileSync(qm.queueFile(root), JSON.stringify([
    { path: 'C:/fake/a.mp3', text: 'A', scope: qm.scopeOf({ target: A }), bytes: 1, ts: Date.now() },
  ]), 'utf8')

  const ctxB = makeCtx(root, B)
  await ob.onOutbound(ctxB, ctxB.next)
  const leaked = ctxB.log.some((x) => String(x.path).includes('/a.mp3'))
  ok('B 群没有发出 A 群的语音', !leaked, leaked ? `实际发出 ${JSON.stringify(ctxB.log)}` : '')
  ok('A 群的条目仍在队列里（没被 B 抽干）',
    qm.pending(root, qm.scopeOf({ target: A })).length === 1,
    '被别家 drain 掉了 ⇒ A 群那条永久丢失')
}

console.log('\n[3] A 群自己仍发得出去（修复不能靠"谁都不发"换绿）')
{
  const ctxA = makeCtx(root, A)
  await ob.onOutbound(ctxA, ctxA.next)
  ok('A 群发出自己的语音', ctxA.log.length === 1 && String(ctxA.log[0].path).includes('/a.mp3'),
    `实际 ${JSON.stringify(ctxA.log)}`)
  ok('A 群这条发给了 A（不是 B）', ctxA.log[0]?.to === 'GROUP_A', `实际 ${ctxA.log[0]?.to}`)
}

console.log('\n[4] 拿不到会话标识 ⇒ fail-closed')
{
  const r = qm.enqueue(root, { path: 'C:/fake/noscope.mp3' }, '')
  ok('没 scope 时拒绝入队', r.ok === false, `实际 ok=${r.ok}`)
  ok('拒绝原因说清楚了', /会话标识/.test(String(r.msg)), `实际 msg=${r.msg}`)

  // 造一条无 target 的 ctx（模拟宿主没给会话身份）
  const r2 = mkdtempSync(join(tmpdir(), 'qqbot-u2n-'))
  qm.enqueue(r2, { path: 'C:/fake/x.mp3' }, 'group:G')
  const ctxNoTarget = makeCtx(r2, null)
  try { await ob.onOutbound(ctxNoTarget, ctxNoTarget.next) } catch { /* 允许抛，只要不发 */ }
  ok('无会话身份的回合一条都不发', ctxNoTarget.log.length === 0, `实际发出 ${JSON.stringify(ctxNoTarget.log)}`)
  rmSync(r2, { recursive: true, force: true })
}

console.log('\n[5] 老数据兼容：没有 scope 的历史条目谁也不发（等 TTL 作废）')
{
  const r3 = mkdtempSync(join(tmpdir(), 'qqbot-u2l-'))
  const { writeFileSync, mkdirSync } = await import('node:fs')
  mkdirSync(join(r3, '.qqbot'), { recursive: true })
  writeFileSync(qm.queueFile(r3),
    JSON.stringify([{ path: 'C:/fake/legacy.mp3', text: 'old', ts: Date.now() - 60_000 }]), 'utf8')
  const ctxA2 = makeCtx(r3, A)
  await ob.onOutbound(ctxA2, ctxA2.next)
  ok('无 scope 的历史条目不会被任何人认领发出', ctxA2.log.length === 0, `实际 ${JSON.stringify(ctxA2.log)}`)
  rmSync(r3, { recursive: true, force: true })
}

console.log('\n[6] 别家条目不被误删：B 补发过 A 之后，B 自己排的还在')
{
  const r4 = mkdtempSync(join(tmpdir(), 'qqbot-u2k-'))
  qm.enqueue(r4, { path: 'C:/fake/a2.mp3' }, 'group:A')
  qm.enqueue(r4, { path: 'C:/fake/b2.mp3' }, 'group:B')
  const gotB = qm.drain(r4, 'group:B')
  ok('B 只取到自己的 1 条', gotB.length === 1 && String(gotB[0].path).includes('b2'), `实际 ${JSON.stringify(gotB)}`)
  const left = qm.pending(r4, 'group:A')
  ok('A 的条目还在队列里', left.length === 1 && String(left[0].path).includes('a2'), `实际 ${JSON.stringify(left)}`)
  rmSync(r4, { recursive: true, force: true })
}

rmSync(root, { recursive: true, force: true })

console.log('')
if (fail) { console.log(`✗ 出站跨会话契约失败：${pass} 通过 / ${fail} 失败`); process.exit(1) }
console.log(`✅ 出站跨会话契约通过（${pass} 项）`)
