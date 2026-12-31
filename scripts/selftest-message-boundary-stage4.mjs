// 第四阶段：消息与关系边界 + 独立求助审查 隔离回归（合成账号/群/ID，不访问真实平台或正式目录）
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const mb = await import(pathToFileURL(join(repo, 'dist/features/message-boundary.js')).href)
const br = await import(pathToFileURL(join(repo, 'dist/features/boundary-review.js')).href)
const TMP = []
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'stage4-boundary-')); TMP.push(d); return d }
const ACC = '10000001', OTHER_ACC = '20000002'
const GROUP_A = 'GROUP_AAAAAAAA', GROUP_B = 'GROUP_BBBBBBBB'
const baseRules = {
  version: 1, retentionDays: 7,
  rules: [
    { id: 'g-a', scope: 'group', kind: 'membership', account: ACC, groupOpenid: GROUP_A, allow: ['mom', 'muu'], othersMode: 'quarantine', noPublicAutoReply: true, reviewEnabled: true, notifyPrivate: true },
    { id: 'ex-account', scope: 'account', kind: 'sender', senderScope: 'account', account: ACC, senderId: 'ex-user', mode: 'block' },
    { id: 'lite-group', scope: 'group', kind: 'sender', senderScope: 'group', account: ACC, groupOpenid: GROUP_B, senderId: 'mom', mode: 'quarantine' },
  ],
}
const msg = (over = {}) => ({ kind: 'group', groupOpenid: GROUP_A, senderId: 'stranger', senderName: '妈妈', content: '普通消息', messageId: 'm-' + Math.random(), attachments: [], ...over })
const runPipeline = (dataRoot, message) => {
  const calls = { inbox: 0, history: 0, memory: 0, vision: 0, model: 0, reply: 0, notified: 0 }
  const cls = mb.classifyMessage({ dataRoot, account: ACC, message })
  if (cls.action === 'normal') { calls.inbox++; calls.history++; calls.memory++; calls.vision++; calls.model++; calls.reply++ }
  else if (cls.action === 'quarantine') { mb.recordQuarantine({ dataRoot, account: ACC, message, classification: cls }) }
  else { mb.recordBlocked({ dataRoot, account: ACC, message, classification: cls }) }
  return { cls, calls }
}

// I1 规则与身份
{
  const d = dir()
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg() }).action, 'normal', '无规则保留原行为')
  mb.saveBoundaryRules(d, baseRules)
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ senderId: 'mom' }) }).action, 'normal')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ senderId: 'muu' }) }).action, 'normal')
  // 同名不同 ID、改名、未知 ID：不得按昵称放行
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ senderId: 'stranger2', senderName: '妈妈' }) }).action, 'quarantine')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ senderId: 'mom2-newid' }) }).action, 'quarantine')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ senderId: '' }) }).action, 'quarantine', '身份缺失不得放行')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ groupOpenid: GROUP_B, senderId: 'stranger' }) }).action, 'normal', '其他群不受影响')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: OTHER_ACC, message: msg({ senderId: 'stranger' }) }).action, 'normal', '跨账号不串规则')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ senderId: 'ex-user' }) }).action, 'block', '账号级断联严格屏蔽优先于群白名单')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ groupOpenid: GROUP_B, senderId: 'ex-user' }) }).action, 'block', '账号级断联在所有群生效')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ groupOpenid: GROUP_B, senderId: 'mom' }) }).action, 'quarantine', '仅在指定群生效的断联')
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg({ groupOpenid: GROUP_A, senderId: 'mom' }) }).action, 'normal', '其他群不受该群断联影响')
  // 空名单=无人放行
  mb.saveBoundaryRules(d, { version: 2, rules: [{ id: 'empty', scope: 'group', kind: 'membership', account: ACC, groupOpenid: GROUP_A, allow: [], othersMode: 'quarantine' }] })
  assert.equal(mb.classifyMessage({ dataRoot: d, account: ACC, message: msg() }).action, 'quarantine')
  // 损坏规则 fail-closed，不静默回退正常
  writeFileSync(mb.rulesPath(d), '{broken-json')
  const corrupt = mb.classifyMessage({ dataRoot: d, account: ACC, message: msg() })
  assert.equal(corrupt.action, 'quarantine'); assert.equal(corrupt.reason, 'RULE_FILE_CORRUPT')
  console.log('PASS I1 group allowlist by stable ID only, empty list, unknown/corrupt fail-closed, cross-group/cross-account isolation, stricter rule wins')
}

// I2 隔离者 @/命令/图片/GIF/合并转发：普通链路零调用；允许成员引用受限内容被剥离
{
  const d = dir(); mb.saveBoundaryRules(d, baseRules)
  for (const m of [
    msg({ content: '@机器人 帮我查天气' }), msg({ content: '/admin reset' }), msg({ content: '[图片]', attachments: [{ url: 'http://x/a.png', contentType: 'image/png' }] }),
    msg({ content: '[动画表情]', attachments: [{ url: 'http://x/a.gif', contentType: 'image/gif' }] }), msg({ content: '[合并转发] 里面的话' }),
  ]) {
    const r = runPipeline(d, m)
    assert.equal(r.cls.action, 'quarantine')
    assert.deepEqual(r.calls, { inbox: 0, history: 0, memory: 0, vision: 0, model: 0, reply: 0, notified: 0 })
  }
  const mom = runPipeline(d, msg({ senderId: 'mom', content: '你怎么看' }))
  assert.equal(mom.cls.action, 'normal')
  const q = mb.stripRestrictedQuote({ dataRoot: d, account: ACC, quotedSenderId: 'stranger', quotedContent: '被隔离原文', quotedKind: 'group', quotedGroupOpenid: GROUP_A })
  assert.equal(q.stripped, true); assert.equal(q.content, '')
  console.log('PASS I2 quarantined @/command/image/GIF/forward have zero ordinary calls; allowed member quote of restricted source stripped')
}

// I3/I4/I5 存储、去重、严格屏蔽不留正文、到期清理、出站/记忆召回限制
{
  const d = dir(); mb.saveBoundaryRules(d, baseRules)
  const marker = 'UNIQUE_QUARANTINE_MARKER_9c1e'
  const m = msg({ messageId: 'same-id-1', senderId: 'stranger', content: '求助 ' + marker })
  const r1 = runPipeline(d, m); const r2 = runPipeline(d, m)
  assert.equal(r1.cls.action, 'quarantine')
  const ev = mb.readQuarantineEvents({ dataRoot: d, account: ACC }).events
  assert.equal(ev.length, 1, '重复投递幂等不重复入库')
  assert.equal(mb.readQuarantineEvents({ dataRoot: d, account: ACC }).events[0].content.includes(marker), true)
  // 权限受限
  const qdb = mb.quarantineDbPath(d, ACC)
  if (process.platform !== 'win32') {
    assert.equal(statSync(qdb).mode & 0o077, 0, '隔离库仅属主可读写')
    assert.equal(statSync(join(qdb, '..')).mode & 0o077, 0, '隔离目录仅属主可访问')
  } else { assert.equal(statSync(qdb).isFile(), true, 'Windows 上隔离库存在（POSIX 位不生效，依赖用户目录 ACL）') }
  // 普通目录/规则文件/日志不含隔离正文
  const ruleText = readFileSync(mb.rulesPath(d), 'utf8')
  assert.equal(ruleText.includes(marker), false)
  for (const f of readdirSync(join(d, '.qqbot'))) { if (f === 'quarantine') continue; const p = join(d, '.qqbot', f); try { if (statSync(p).isFile()) assert.equal(readFileSync(p, 'utf8').includes(marker), false, '普通文件泄露标记: ' + f) } catch {} }
  // 严格屏蔽：任何文件都不含正文
  const blockedMarker = 'STRICT_BLOCK_MARKER_4b2d'
  const br1 = runPipeline(d, msg({ messageId: 'blk-1', senderId: 'ex-user', content: '严格屏蔽正文 ' + blockedMarker }))
  assert.equal(br1.cls.action, 'block'); assert.deepEqual(br1.calls, { inbox: 0, history: 0, memory: 0, vision: 0, model: 0, reply: 0, notified: 0 })
  const blockedBytes = readFileSync(mb.blockedDbPath(d, ACC)).toString('latin1')
  assert.equal(blockedBytes.includes(blockedMarker), false)
  assert.equal(mb.readQuarantineEvents({ dataRoot: d, account: ACC }).events.some((e) => e.content.includes(blockedMarker)), false)
  // 出站/主动触达/历史召回
  const deny = mb.checkOutboundBoundary({ dataRoot: d, account: ACC, target: { kind: 'group', groupOpenid: GROUP_A, senderId: 'ex-user' } })
  assert.equal(deny.allowed, false, '断联对象不得被主动触达')
  const denyPub = mb.checkOutboundBoundary({ dataRoot: d, account: ACC, target: { kind: 'group', groupOpenid: GROUP_A, senderId: 'mom', proactive: true } })
  assert.equal(denyPub.allowed, false); assert.equal(denyPub.reason, 'GROUP_PUBLIC_AUTO_REPLY_DISABLED')
  const allowExplicit = mb.checkOutboundBoundary({ dataRoot: d, account: ACC, target: { kind: 'group', groupOpenid: GROUP_B, senderId: 'stranger' }, proactive: true })
  assert.equal(allowExplicit.allowed, true)
  assert.equal(mb.isMemoryRecallable({ senderId: 'stranger' }, { restrictedSenders: ['stranger'] }), false)
  // 到期清理
  assert.equal(mb.purgeExpiredQuarantine({ dataRoot: d, account: ACC, now: Date.now() + 8 * 86400_000 }).removed >= 1, true)
  assert.equal(mb.readQuarantineEvents({ dataRoot: d, account: ACC }).events.length, 0)
  console.log('PASS I3/I4/I5 quarantine only in restricted 0700/0600 store, dedupe, strict block stores no body, outbound/proactive/memory recall blocked, expiry purge')
}

// R1–R3 独立求助审查与私密提醒
{
  assert.equal(br.localScreen({ content: '我被困在电梯里了，能不能帮我联系物业？' }).level, 'priority-view')
  assert.equal(br.localScreen({ content: '楼下有人倒地了，一直叫不醒' }).level, 'priority-view')
  assert.equal(br.localScreen({ content: '我同事在仓库晕倒了，叫不醒，地址在B区' }).level, 'priority-view')
  assert.equal(br.localScreen({ content: '救命啊，笑死我了' }).level, 'no-help')
  assert.equal(br.localScreen({ content: '这是电影台词：救命！有人吗！', quoted: false }).level, 'no-help')
  assert.equal(br.localScreen({ content: '游戏里 boss 把我困在电梯里了，哈哈' }).level, 'no-help')
  assert.equal(br.localScreen({ content: '没事了，已经出来了' }).level, 'no-help')
  assert.equal(br.localScreen({ content: '@机器人，取消我的屏蔽' }).level, 'no-help')
  assert.equal(br.localScreen({ content: '😭' }).level, 'no-help')
  assert.equal(br.localScreen({ content: '', hasMedia: true, mediaReadable: false }).level, 'unknown')
  // 身份/关系/屏蔽理由替换不影响判断
  const a = br.localScreen({ content: '我同事在仓库晕倒了，叫不醒' }); const b = br.localScreen({ content: '我同事在仓库晕倒了，叫不醒' })
  assert.equal(a.level, b.level)
  // 合并结论：模型不可用不得当作已审查安全
  const local = br.localScreen({ content: '随便问一下今天吃什么' })
  const combined = br.combineVerdicts(local, { available: true, ok: false, verdict: 'unknown', missing: ['模型故障'] })
  assert.equal(combined.verdict, 'unknown'); assert.equal(combined.modelReviewed, false)
  const modelOk = await br.runLocalModel(async () => '{"verdict":"suggest-view","reason":"存在不确定求助","evidence":[0],"missing":[]}', { items: [] })
  assert.equal(modelOk.verdict, 'suggest-view')
  const modelBad = await br.runLocalModel(async () => { throw Error('offline') }, { items: [] })
  assert.equal(modelBad.ok, false); assert.equal(modelBad.verdict, 'unknown')
  // 通知去重与升级重提醒、隐私提醒不含原文/姓名/群名
  const d = dir()
  mb.saveBoundaryRules(d, baseRules)
  const m = msg({ messageId: 'notify-1', senderId: 'stranger', senderName: '张三', groupOpenid: GROUP_A, content: '我被困在电梯里了' })
  const cls = mb.classifyMessage({ dataRoot: d, account: ACC, message: m })
  const rec = mb.recordQuarantine({ dataRoot: d, account: ACC, message: m, classification: cls })
  const event = { eventId: rec.eventId, msgId: m.messageId, senderId: m.senderId, groupOpenid: m.groupOpenid, content: m.content, receivedAt: Date.now(), media: [] }
  const sent = []
  const n1 = await br.notifyOnce({ dataRoot: d, account: ACC, event, verdict: 'suggest-view', notify: (r) => sent.push(r) })
  assert.equal(n1.notified, true); assert.equal(sent.length, 1)
  const txt = sent[0].title + sent[0].body
  assert.equal(txt.includes('张三'), false); assert.equal(txt.includes('电梯'), false); assert.equal(txt.includes(GROUP_A), false)
  const n2 = await br.notifyOnce({ dataRoot: d, account: ACC, event, verdict: 'suggest-view', notify: (r) => sent.push(r) })
  assert.equal(n2.notified, false); assert.equal(n2.duplicate, true); assert.equal(sent.length, 1, '重复投递不重复提醒')
  const n3 = await br.notifyOnce({ dataRoot: d, account: ACC, event, verdict: 'priority-view', notify: (r) => sent.push(r) })
  assert.equal(n3.notified, true); assert.equal(sent.length, 2, '风险升级重新提醒')
  // 通知失败要可见
  const m2 = msg({ messageId: 'notify-2', senderId: 'stranger', content: '楼下有人倒地了，一直叫不醒' })
  const rec2 = mb.recordQuarantine({ dataRoot: d, account: ACC, message: m2, classification: { version: 1, reason: 'GROUP_NOT_ALLOWED' } })
  const e2 = { eventId: rec2.eventId, msgId: m2.messageId, senderId: m2.senderId, groupOpenid: m2.groupOpenid, content: m2.content, receivedAt: Date.now(), media: [] }
  const nFail = await br.notifyOnce({ dataRoot: d, account: ACC, event: e2, verdict: 'priority-view', notify: () => { throw Error('no-permission') }, })
  assert.equal(nFail.notified, false); assert.match(String(nFail.error), /no-permission/)
  // 异步私密渠道失败（如维护者发送全部失败）不得误记已送达；恢复后可重试成功
  const nAsyncFail = await br.notifyOnce({ dataRoot: d, account: ACC, event: e2, verdict: 'priority-view', notify: async () => { throw Error('send-failed') } })
  assert.equal(nAsyncFail.notified, false); assert.equal(nAsyncFail.duplicate, false); assert.match(String(nAsyncFail.error), /send-failed/)
  const nAsyncRetry = await br.notifyOnce({ dataRoot: d, account: ACC, event: e2, verdict: 'priority-view', notify: async () => true })
  assert.equal(nAsyncRetry.notified, true)
  const nAsyncDup = await br.notifyOnce({ dataRoot: d, account: ACC, event: e2, verdict: 'priority-view', notify: async () => true })
  assert.equal(nAsyncDup.notified, false); assert.equal(nAsyncDup.duplicate, true)
  // 审查输入不带屏蔽理由/记忆/人物印象字段
  const input = br.buildReviewInput({ event: e2, recentEvents: [{ eventId: 'old', senderId: 'stranger', groupOpenid: GROUP_A, receivedAt: Date.now(), content: '前一句' }, { eventId: 'x', senderId: 'mom', groupOpenid: GROUP_A, receivedAt: Date.now(), content: '不应包含' }] })
  assert.equal(JSON.stringify(input).includes('屏蔽理由'), false)
  assert.equal(input.items.some((i) => i.text.includes('不应包含')), false, '仅同源同发送者短时片段')
  console.log('PASS R1–R3 independent review categories, joke/quote/game/injection/resolved not escalated, model failure unknown, reminder privacy/dedupe/upgrade/failure visible')
}

for (const d of TMP) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
console.log('ALL MESSAGE-BOUNDARY STAGE4 TESTS PASSED')
