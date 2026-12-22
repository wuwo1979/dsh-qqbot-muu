/**
 * selftest-voice-isolation.mjs —— U2-VOICE 语音队列跨账号隔离 + 不丢件
 *
 * 守三件事（每件都对应一个真机 bug）：
 *   ① 两个账号共用 dataRoot、群 id 又恰好同名时，A 的语音**绝不能**被 B 发出去；
 *   ② 任何一步失败（正文抛错 / sendMedia false / sendMedia 抛错）都**不能丢件**，
 *      同时**不能盲目重发**（发过没发过要分得清）；
 *   ③ `action=status` 必须看得见队列，且**不回吐语音正文**。
 *
 * 纯离线：临时 dataRoot、假发送器、不发任何真实消息。
 */

import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const EXT = join(ROOT, 'dshqqbot/.qqbot-extensions')

const root = mkdtempSync(join(tmpdir(), 'qqbot-voiceself-'))
process.env.QQBOT_MEMORY_DATA_ROOT = root

const {
  scopeOf, enqueue, drain, pending, pendingReport, claim, ack, release, queueFile,
} = await import(`file:///${EXT.replace(/\\/g, '/')}/lib/voice-queue.mjs`)
const { onOutbound } = await import(`file:///${EXT.replace(/\\/g, '/')}/outbound/outbox.mjs`)

let pass = 0, fail = 0
const rows = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}
const freshQ = () => { rmSync(join(root, '.qqbot'), { recursive: true, force: true }); mkdirSync(join(root, '.qqbot'), { recursive: true }) }
const sent = []
const warns = []
const mkCtx = (targetId, sendMedia, phase = 'turnEnd', extra = {}) => ({
  phase, isLastChunk: true, dataRoot: root,
  target: { scope: 'group', targetId },
  logger: { warn: (m) => warns.push(String(m)) },
  sendMedia, ...extra,
})
const okSend = async (a) => { sent.push(a.path); return true }
const reset = () => { sent.length = 0; warns.length = 0 }

console.log('U2-VOICE 语音队列隔离自检\n')

// ══ A. 会话指纹必须带账号维度 ══
{
  const A = { ns: 'acctA', target: { scope: 'group', targetId: 'fake' } }
  const B = { ns: 'acctB', target: { scope: 'group', targetId: 'fake' } }
  const sa = scopeOf(A), sb = scopeOf(B)
  ok('A.1 不同账号 + 同 peerId → 指纹不同', sa !== sb && !!sa && !!sb, `${sa} vs ${sb}`)
  ok('A.2 指纹含账号维度', /acctA/.test(sa) && /acctB/.test(sb))
  // 同一输入必须稳定（生产者/消费者用同一个函数）
  ok('A.3 同一输入两次调用结果一致', scopeOf(A) === sa)
  // 账号在 peer 内部也要认
  const inner = scopeOf({ target: { scope: 'group', targetId: 'x', accountId: 'n1' } })
  const inner2 = scopeOf({ target: { scope: 'group', targetId: 'x', accountId: 'n2' } })
  ok('A.4 账号写在 peer 里也隔离', inner !== inner2, `${inner} vs ${inner2}`)
  // 无任何身份 → 空串（调用方 fail-closed）
  ok('A.5 完全无身份 → 空串', scopeOf({}) === '' && scopeOf(null) === '')
}

// ══ B. 跨账号不串台 ══
{
  freshQ(); reset()
  const SA = scopeOf({ ns: 'acctA', target: { scope: 'group', targetId: 'same' } })
  const SB = scopeOf({ ns: 'acctB', target: { scope: 'group', targetId: 'same' } })
  enqueue(root, { path: 'C:/v/A.mp3', text: '私密的话', voice: true }, SA)
  await onOutbound(mkCtx('same', okSend, 'turnEnd', { ns: 'acctB' }), async () => {})
  ok('B.1 ★ B 的回合不会发出 A 的语音', sent.length === 0, `发出了 ${JSON.stringify(sent)}`)
  ok('B.2 A 的语音仍在队列', pending(root, SA).length === 1)
  ok('B.3 B 的队列视角为空', pending(root, SB).length === 0)
}

// ══ C. claim 不提前删（旧 drain 的病灶）══
{
  freshQ(); reset()
  const S = scopeOf({ target: { scope: 'group', targetId: 'c1' } })
  enqueue(root, { path: 'C:/v/c1.mp3', voice: true }, S)
  const c = claim(root, S)
  ok('C.1 claim 拿到 1 条', c.ok && c.items.length === 1)
  ok('C.2 ★ claim 后仍在队列（没提前删）', pending(root, S).length === 1, `剩 ${pending(root, S).length}`)
  const c2 = claim(root, S)
  ok('C.3 ★ 重复 claim 领不到（防 send/turnEnd 双发）', c2.ok && c2.items.length === 0)
  release(root, c.items)
  ok('C.4 release 后可重新领取', claim(root, S).items.length === 1)
  ok('C.5 ack 之后才真正删除', (() => { freshQ(); enqueue(root, { path: 'C:/v/c2.mp3', voice: true }, 'group:c5'); const k = claim(root, 'group:c5'); ack(root, k.items); return pending(root, 'group:c5').length === 0 })())
}

// ══ D. 失败不丢件、状态未知不重发 ══
{
  freshQ(); reset()
  const S = scopeOf({ target: { scope: 'group', targetId: 'd1' } })
  enqueue(root, { path: 'C:/v/d1.mp3', voice: true }, S)
  let threw = null
  try { await onOutbound(mkCtx('d1', okSend), async () => { throw new Error('正文炸') }) } catch (e) { threw = e }
  ok('D.1 正文失败异常照常抛出', threw instanceof Error)
  ok('D.2 ★ 正文失败时语音一条都没发', sent.length === 0)
  ok('D.3 ★ 正文失败不丢件（条目还在）', pending(root, S).length === 1, `剩 ${pending(root, S).length}`)
  ok('D.4 放回后 claimAt 被清除', !pending(root, S)[0]?.claimAt)
}
{
  freshQ(); reset()
  const S = scopeOf({ target: { scope: 'group', targetId: 'd2' } })
  enqueue(root, { path: 'C:/v/d2.mp3', voice: true }, S)
  await onOutbound(mkCtx('d2', async () => false), async () => {})
  ok('D.5 sendMedia=false → 确定未发，条目留队', pending(root, S).length === 1)
  ok('D.6 且无 claim 标记（可立即重试）', !pending(root, S)[0]?.claimAt)
}
{
  freshQ(); reset()
  const S = scopeOf({ target: { scope: 'group', targetId: 'd3' } })
  enqueue(root, { path: 'C:/v/d3.mp3', voice: true }, S)
  await onOutbound(mkCtx('d3', async () => { throw new Error('超时') }), async () => {})
  const left = pending(root, S)
  ok('D.7 ★ sendMedia 抛错 → 不丢件', left.length === 1)
  ok('D.8 ★ 保留 claim 标记（状态未知，不盲目重发）', !!left[0]?.claimAt)
  ok('D.9 日志说明状态未知', warns.some((w) => /状态未知/.test(w)))
}
{
  freshQ(); reset()
  const S = scopeOf({ target: { scope: 'group', targetId: 'd4' } })
  enqueue(root, { path: 'C:/v/p1.mp3', voice: true }, S)
  enqueue(root, { path: 'C:/v/p2.mp3', voice: true }, S)
  await onOutbound(mkCtx('d4', async (a) => a.path.endsWith('p1.mp3')), async () => {})
  const left = pending(root, S)
  ok('D.10 部分成功：成功的删掉', !left.some((x) => x.path.endsWith('p1.mp3')))
  ok('D.11 部分成功：失败的留下', left.some((x) => x.path.endsWith('p2.mp3')))
}

// ══ E. status 看得见、且不吐正文 ══
{
  freshQ(); reset()
  enqueue(root, { path: 'C:/v/e1.mp3', text: '用户说的私密内容', voice: true }, 'group:e1')
  ok('E.1 ★ pending(root) 不带 scope 能看到条目', pending(root).length === 1, `实际 ${pending(root).length}`)
  const rep = pendingReport(root, '')
  ok('E.2 无身份时如实标记 identified=false', rep.identified === false && rep.n === 1)
  ok('E.3 无身份时给出解释而不是"0 条"', /管理视角/.test(String(rep.note || '')))
  const rep2 = pendingReport(root, 'group:e1')
  ok('E.4 有身份时只报本会话', rep2.identified === true && rep2.n === 1)
  ok('E.5 有身份但队列空 → n=0 且 identified=true', (() => { const r = pendingReport(root, 'group:nope'); return r.n === 0 && r.identified === true })())
  // E.6：voice.mjs 的 status 分支必须只用元信息，不得回吐 i.text（用户原话）
  const voiceSrc = readFileSync(join(EXT, 'tools/voice.mjs'), 'utf8')
  const statusBlock = voiceSrc.slice(voiceSrc.indexOf("action === 'status'"), voiceSrc.indexOf('const text = String(args?.text'))
  // 先整行剔掉注释（注释里本来就写着"旧版把 i.text 吐出来"这句说明，不能算违规）
  const codeOnly = statusBlock.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  ok('E.6 ★ status 不回吐语音正文（代码里无 .text）', !/\.text\b/.test(codeOnly), 'status 可执行代码里出现了 .text')
  ok('E.7 status 走 pendingReport 而不是裸 pending(root)', /pendingReport\s*\(/.test(statusBlock))
}

// ══ F. 边界：损坏 JSON / 容量 / 老条目 / 原子写 ══
{
  freshQ(); reset()
  writeFileSync(queueFile(root), '{ 坏掉的 json', 'utf8')
  ok('F.1 损坏 JSON 不抛异常', Array.isArray(pending(root)))
  ok('F.2 损坏后仍能入队', enqueue(root, { path: 'C:/v/f.mp3', voice: true }, 'group:f').ok === true)
}
{
  freshQ(); reset()
  for (let i = 0; i < 10; i++) enqueue(root, { path: `C:/v/cap${i}.mp3`, voice: true }, 'group:cap')
  const q = pending(root, 'group:cap')
  ok('F.3 每会话上限 6 条', q.length === 6, `实际 ${q.length}`)
  ok('F.4 超出时保留最新的', q.some((x) => x.path.endsWith('cap9.mp3')))
}
{
  freshQ(); reset()
  writeFileSync(queueFile(root), JSON.stringify([{ path: 'C:/old.mp3', ts: Date.now() }]), 'utf8')
  ok('F.5 ★ 老条目（无 scope）不被任何会话认领', pending(root, 'group:X').length === 0)
  ok('F.6 老条目在管理视角仍可见（不被静默删）', pending(root).length === 1)
}
{
  freshQ(); reset()
  enqueue(root, { path: 'C:/v/t.mp3', voice: true }, 'group:t')
  const raw = readFileSync(queueFile(root), 'utf8')
  ok('F.7 队列文件是合法 JSON（原子写没留半截）', (() => { try { return Array.isArray(JSON.parse(raw)) } catch { return false } })())
  const leftovers = readdirSync(join(root, '.qqbot')).filter((f) => f.endsWith('.tmp'))
  ok('F.8 原子写没有留下 .tmp 残渣', leftovers.length === 0, JSON.stringify(leftovers))
}

// ══ G. 跨会话互不干扰 ══
{
  freshQ(); reset()
  enqueue(root, { path: 'C:/v/aa.mp3', voice: true }, 'group:AA')
  enqueue(root, { path: 'C:/v/bb.mp3', voice: true }, 'group:BB')
  const cb = claim(root, 'group:BB')
  ok('G.1 claim BB 不影响 AA', pending(root, 'group:AA').length === 1 && cb.items.length === 1)
  ack(root, cb.items)
  ok('G.2 ack BB 后 AA 仍在', pending(root, 'group:AA').length === 1)
  ok('G.3 无 scope 的 drain 返回空（不回退成全取）', drain(root, '').length === 0 && pending(root, 'group:AA').length === 1)
}

console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
rmSync(root, { recursive: true, force: true })
process.exit(fail ? 1 : 0)
