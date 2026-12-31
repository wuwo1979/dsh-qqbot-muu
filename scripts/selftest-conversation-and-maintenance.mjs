import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const repo = fileURLToPath(new URL('..', import.meta.url))
const imp = (p) => import(pathToFileURL(join(repo, p)).href)
const cc = await imp('dist/features/conversation-control.js')
const uc = await imp('dist/features/user-corrections.js')
const fc = await imp('dist/features/chat-feed-context.js')
const ep = await imp('dist/features/expression-policy.js')
const mc = await imp('dist/features/maintenance.js')
const rc = await imp('dist/features/recall-control.js')
const cache = await imp('dist/transport/msg-content-cache.js')
const mb = await imp('dist/features/message-boundary.js')
const rt = await imp('dist/features/chat-feed-runtime.js')
const root = mkdtempSync(join(tmpdir(), 'qqbot-conv-'))
const now = 2_000_000_000_000
try {
  // 1) 对话控制：改变主意/撤回/结束/纯表情，显式任务控制命令不误判
  assert.equal(cc.isChangeOfMind('等等'), true)
  assert.equal(cc.isChangeOfMind('算了，改成一段宣传语吧'), true)
  assert.equal(cc.isChangeOfMind('取消目标 #abc'), false)
  assert.equal(cc.isRecallCue('撤回刚才那条'), true)
  assert.equal(cc.isRecallCue('忽略上一条'), true)
  assert.equal(cc.isEndCue('晚安'), true)
  assert.equal(cc.isOnlyEmojiOrAck('😂😂'), true)
  assert.equal(cc.isOnlyEmojiOrAck('好的'), true)
  assert.equal(cc.isOnlyEmojiOrAck('帮我看看这个报错'), false)
  assert.equal(cc.shouldRestrainGroupReply({ text: '哈哈哈', mentioned: false }).restrain, true)
  assert.equal(cc.shouldRestrainGroupReply({ text: '哈哈哈', mentioned: true }).restrain, false)
  assert.equal(cc.shouldRestrainGroupReply({ text: '问题在这', mentioned: false, publicAutoReply: false }).reason, 'group-public-reply-disabled')

  // 2) 自然语言纠正：只提取明确陈述、按账号/发送者隔离、格式简短
  const entries = cc.detectCorrections('以后别叫我老板，叫我阿明。我已经换工作了。上次说的面试已经解决了。别再提跳槽了。最近少主动找我')
  assert.ok(entries.some(e => e.type === 'nickname' && e.action === 'avoid' && e.value === '老板'))
  assert.ok(entries.some(e => e.type === 'nickname' && e.action === 'prefer' && e.value === '阿明'))
  assert.ok(entries.some(e => e.type === 'fact' && e.key === 'job'))
  assert.ok(entries.some(e => e.type === 'resolved'))
  assert.ok(entries.some(e => e.type === 'topic'))
  assert.ok(entries.some(e => e.type === 'contact'))
  let wr = uc.applyUserCorrections({ dataRoot: root, account: 'acct', senderId: 'u1', text: '以后别叫我老板，叫我阿明。我已经换工作了。', now })
  assert.equal(wr.changed, true)
  let st = uc.loadUserCorrectionState({ dataRoot: root, account: 'acct', senderId: 'u1' })
  assert.equal(st.nickname.prefer, '阿明'); assert.ok(st.nickname.avoid.includes('老板')); assert.ok(st.facts.job)
  const block = uc.formatCorrectionBlock(st)
  assert.ok(block.includes('[用户更正]') && block.includes('阿明') && block.includes('旧工作信息作废'))
  const other = uc.loadUserCorrectionState({ dataRoot: root, account: 'acct', senderId: 'u2' })
  assert.equal(other.nickname.prefer, '')
  const otherAcct = uc.loadUserCorrectionState({ dataRoot: root, account: 'acct2', senderId: 'u1' })
  assert.equal(otherAcct.nickname.prefer, '')
  wr = uc.applyUserCorrections({ dataRoot: root, account: 'acct', senderId: 'u1', text: '别叫我阿明', now: now + 1 })
  st = uc.loadUserCorrectionState({ dataRoot: root, account: 'acct', senderId: 'u1' })
  assert.equal(st.nickname.prefer, ''); assert.ok(st.nickname.avoid.includes('阿明'))

  // 3) 投喂承接：真实回执后才保存；两轮或 5 分钟先到先失效；规则保存立即失效
  fc.recordFeedContext({ dataRoot: root, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1', type: 'food', item: { name: '草莓' }, now })
  assert.equal(fc.consumeFeedContext({ dataRoot: root, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1', now: now + 1 }).type, 'food')
  assert.ok(fc.consumeFeedContext({ dataRoot: root, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1', now: now + 2 }))
  assert.equal(fc.consumeFeedContext({ dataRoot: root, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1', now: now + 3 }), null, '两轮后失效')
  fc.recordFeedContext({ dataRoot: root, account: 'acct', kind: 'group', peer: 'g1', senderId: 'u1', type: 'food', item: { name: '草莓' }, now })
  assert.equal(fc.consumeFeedContext({ dataRoot: root, account: 'acct', kind: 'group', peer: 'g1', senderId: 'u1', now: now + 5 * 60 * 1000 }), null, '五分钟失效')
  fc.recordFeedContext({ dataRoot: root, account: 'acct', kind: 'group', peer: 'g1', senderId: 'u1', type: 'food', item: { name: '草莓' }, now })
  mb.saveBoundaryRules(root, { version: 1, rules: [] })
  assert.equal(fc.consumeFeedContext({ dataRoot: root, account: 'acct', kind: 'group', peer: 'g1', senderId: 'u1', now: now + 10 }), null, '规则保存后立即失效')
  assert.ok(fc.formatFeedContextBlock({ type: 'food', item: { name: '草莓' } }).includes('[投喂线索]'))

  // 4) 投喂运行时：确认回执写入承接线索；未知回执不写入
  const mroot = mkdtempSync(join(tmpdir(), 'qqbot-feedmw-'))
  try {
    rt.saveChatFeedSettings(mroot, 'acct', { enabled: true, cooldownMs: 0 })
    const mkCtx = (messageId, content) => {
      const calls = []
      return {
        calls,
        ctx: { message: { kind: 'c2c', senderId: 'u1', senderIsBot: false, messageId, content }, state: {}, replyTarget: { kind: 'c2c', id: 'u1' }, bot: { sendText: async (...a) => { calls.push(a); return { id: 'r-1' } } }, stop(r) { this.stopped = r } },
        next: async () => calls.push('next'),
      }
    }
    const mw = rt.createChatFeedMiddleware({ dataRoot: mroot, account: 'acct', config: {}, logger: { warn() {} }, cooldown: new Map() })
    const x = mkCtx('m1', '投喂🍓'); await mw(x.ctx, x.next)
    assert.equal(x.ctx.stopped, 'chat-feed')
    assert.ok(fc.consumeFeedContext({ dataRoot: mroot, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1' }).type)
    assert.ok(fc.consumeFeedContext({ dataRoot: mroot, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1' }).type, '第二轮仍可承接')
    const y = mkCtx('m2', '投喂🍓'); y.ctx.bot.sendText = async () => undefined; await mw(y.ctx, y.next)
    assert.equal(y.ctx.stopped, 'chat-feed:receipt-unknown')
    assert.equal(fc.consumeFeedContext({ dataRoot: mroot, account: 'acct', kind: 'c2c', peer: 'u1', senderId: 'u1' }), null, '无回执不保存承接')
  } finally { rmSync(mroot, { recursive: true, force: true }) }

  // 5) 本轮表达策略：简短/低落/正式/结束；出站 split-reply 遵循不主动拆条
  assert.equal(ep.inferExpressionPolicy('说短一点，别啰嗦').brief, true)
  assert.equal(ep.inferExpressionPolicy('我今天好难过').suppressSticker, true)
  assert.equal(ep.inferExpressionPolicy('说正事，别卖萌').noBabyTalk, true)
  assert.equal(ep.inferExpressionPolicy('晚安').endConversation, true)
  assert.equal(ep.inferExpressionPolicy('今天吃什么').brief, undefined)
  ep.saveExpressionPolicy({ dataRoot: root, account: 'acct', kind: 'c2c', peer: 'u1', policy: { brief: true }, now })
  assert.equal(ep.loadExpressionPolicy({ dataRoot: root, account: '', kind: 'c2c', peer: 'u1', now: now + 10 }).brief, true)
  process.env.QQBOT_MEMORY_DATA_ROOT = root
  const split = await imp('dshqqbot/.qqbot-extensions/outbound/split-reply.mjs')
  let nextCalled = 0; let rewritten = 0
  await split.onOutbound({ phase: 'send', kind: 'text', text: '第一句话在这里。第二句话也在这里。', target: { scope: 'c2c', peerId: 'u1' }, rewrite() { rewritten++ }, logger: { debug() {} } }, async () => { nextCalled++ })
  assert.equal(nextCalled, 1); assert.equal(rewritten, 0, '简短要求下不拆气泡')
  delete process.env.QQBOT_MEMORY_DATA_ROOT

  // 6) 早挂点扩展：纠正/表达/投喂承接真正写入入站上下文，且不改普通消息原文以外的状态
  process.env.QQBOT_MEMORY_DATA_ROOT = root
  fc.recordFeedContext({ dataRoot: root, account: 'acct', kind: 'c2c', peer: 'u2', senderId: 'u2', type: 'food', item: { name: '小蛋糕' }, now })
  const ext = await import(pathToFileURL(join(repo, 'dshqqbot/.qqbot-extensions/inbound/00-conversation-context.mjs')).href + '?t=' + Date.now())
  const ectx = { message: { kind: 'c2c', senderId: 'u2', senderIsBot: false, content: '以后叫我小林，说简短点' }, text: '以后叫我小林，说简短点', caps: { appId: 'acct' }, state: {}, rewrite(o) { this._text = o.text }, logger: {} }
  let n = 0; await ext.onInbound(ectx, async () => { n++ })
  assert.equal(n, 1)
  assert.ok(ectx._text.includes('[用户更正]') && ectx._text.includes('小林'))
  assert.ok(ectx._text.includes('[本轮表达]'))
  assert.ok(ectx._text.includes('[投喂线索]') && ectx._text.includes('小蛋糕'))
  delete process.env.QQBOT_MEMORY_DATA_ROOT

  // 7) 撤回：引用台账按 messageId 失效；平台事件只取消匹配的在途回合
  cache.rememberMsgContent(root, 'group:g1', 'idx1', { t: '旧引用', m: 'msg-recall-1' })
  assert.equal(cache.lookupMsgContent(root, 'group:g1', 'idx1').t, '旧引用')
  assert.equal(cache.forgetMsgContent(root, { messageId: 'msg-recall-1' }), 1)
  assert.equal(cache.lookupMsgContent(root, 'group:g1', 'idx1'), undefined)
  let canceled = 0
  const record = { turnActive: true, replyTarget: { requester: 'u1', originals: [{ msgId: 'msg-recall-2', requester: 'u1' }] }, agent: { cancel() { canceled++ } } }
  const manager = { findByPeer(kind, peer) { return peer === 'g1' ? record : undefined } }
  const r1 = rc.handlePlatformRecall({ data: { message_id: 'msg-recall-2', group_openid: 'g1', sender_id: 'u1' }, config: { appId: 'acct' }, dataRoot: root, manager, logger: { info() {} } })
  assert.equal(r1.handled, true); assert.equal(r1.canceled, true); assert.equal(canceled, 1)
  const r2 = rc.handlePlatformRecall({ data: { message_id: 'other-msg', group_openid: 'g1' }, config: { appId: 'acct' }, dataRoot: root, manager, logger: { info() {} } })
  assert.equal(r2.canceled, false); assert.equal(canceled, 1)
  assert.equal(rc.extractRecallEvent({ group_openid: 'g', message_id: 'm' }).kind, 'group')

  // 8) 维护：有界缓存/日志轮转/只清插件自有过期 tmp/SQLite 健康检查
  const map = new Map([['a', 1], ['b', 2], ['c', 3]])
  assert.equal(mc.trimMap(map, 2), 1); assert.equal(map.has('a'), false)
  const big = join(root, '.qqbot', 'big.jsonl'); mkdirSync(join(root, '.qqbot'), { recursive: true })
  writeFileSync(big, 'x'.repeat(200))
  assert.equal(mc.rotateIfLarge(big, { maxBytes: 100 }), true); assert.equal(existsSync(big), false); assert.equal(existsSync(big + '.1'), true)
  const tmpDir = join(root, '.qqbot', 'tmpcheck'); mkdirSync(tmpDir, { recursive: true })
  const oldTmp = join(tmpDir, 'old.tmp'); const newTmp = join(tmpDir, 'new.tmp'); const keep = join(tmpDir, 'keep.json')
  writeFileSync(oldTmp, 'x'); writeFileSync(newTmp, 'x'); writeFileSync(keep, '{}')
  const realNow = Date.now()
  const past = new Date(realNow - 48 * 3600 * 1000); utimesSync(oldTmp, past, past)
  assert.equal(mc.pruneExpiredTempFiles(tmpDir, { maxAgeMs: 24 * 3600 * 1000, suffix: '.tmp', now: realNow }).removed, 1)
  assert.equal(existsSync(oldTmp), false); assert.equal(existsSync(newTmp), true); assert.equal(existsSync(keep), true)
  const db = new DatabaseSync(':memory:')
  assert.equal(mc.sqliteHealth(db).ok, true); db.close()

  console.log('PASS v0.1.42 conversation-control/corrections/feed-context/expression-policy/recall/maintenance')
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}
