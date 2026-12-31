// 第六阶段：聊天投喂运行时 + 边界修复（受控平台适配器/模拟 ctx，不访问真实 QQ）
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url))
const mb = await import(pathToFileURL(join(repo, 'dist/features/message-boundary.js')).href)
const rt = await import(pathToFileURL(join(repo, 'dist/features/chat-feed-runtime.js')).href)
const feed = await import(pathToFileURL(join(repo, 'dist/features/chat-feed.js')).href)
const root = mkdtempSync(join(tmpdir(), 'stage6-feed-'))
const account = 'app-test'
const other = 'app-other'
const mkCtx = (over = {}) => {
  const m = { kind: 'c2c', senderId: 'u1', senderIsBot: false, messageId: 'm-' + Math.random(), content: '投喂🍓', ...(over.message || {}) }
  const state = over.state || {}
  const calls = []
  const ctx = { message: m, state, replyTarget: { kind: 'c2c', id: 'u1' }, platform: over.platform || {}, stopped: null, stop(r) { this.stopped = r }, bot: { sendText: async (...a) => { calls.push(a); if (over.sendThrows) throw Error('send-fail'); return over.sendResult ?? { id: 'receipt-1' } } } }
  return { ctx, calls, next: async () => { calls.push('next') } }
}
let t = 1_000_000
const shared = { cooldown: new Map(), seen: new Map() }
const mw = (extra = {}) => rt.createChatFeedMiddleware({ dataRoot: root, account, config: {}, logger: { warn() {} }, now: () => t, ...shared, ...extra })
try {
  // 缺省关闭：既有部署升级保持原行为，设置开启后才生效
  const off0 = mkCtx(); await mw()(off0.ctx, off0.next); assert.equal(off0.calls[0], 'next'); assert.equal(off0.ctx.state.chatFeed, undefined)
  rt.saveChatFeedSettings(root, account, { enabled: true, cooldownMs: 10000 })
  // F1 私聊投喂命中：一次发送，不 next，不调用模型
  const a = mkCtx(); await mw()(a.ctx, a.next)
  assert.equal(a.ctx.stopped, 'chat-feed'); assert.equal(a.calls.length, 1); assert.equal(a.calls[0][1].length > 0, true)
  // 重复投递同 messageId 不重复发送
  const b = mkCtx({ message: { messageId: 'dup-1', senderId: 'u-dup' } }); await mw()(b.ctx, b.next); assert.equal(b.calls.length, 1)
  const b2 = mkCtx({ message: { messageId: 'dup-1', senderId: 'u-dup' } }); await mw()(b2.ctx, b2.next); assert.equal(b2.ctx.stopped, 'chat-feed:duplicate'); assert.equal(b2.calls.length, 0)
  // 冷却：不同消息 10 秒内不再回复，也不进入模型；之后可再回复
  const c = mkCtx({ message: { messageId: 'cool-1', senderId: 'u2' } }); await mw()(c.ctx, c.next); assert.equal(c.calls.length, 1)
  t += 5000; const c2 = mkCtx({ message: { messageId: 'cool-2', senderId: 'u2' } }); await mw()(c2.ctx, c2.next); assert.equal(c2.ctx.stopped, 'chat-feed:cooldown'); assert.equal(c2.calls.length, 0)
  t += 6000; const c3 = mkCtx({ message: { messageId: 'cool-3', senderId: 'u2' } }); await mw()(c3.ctx, c3.next); assert.equal(c3.calls.length, 1)
  // F2 群聊未 @ 不命中，交原路由；已 @ 命中
  const g0 = mkCtx({ message: { kind: 'group', groupOpenid: 'g1', messageId: 'g-no-at', content: '投喂' } }); await mw()(g0.ctx, g0.next)
  assert.equal(g0.calls.length, 1); assert.equal(g0.calls[0], 'next')
  const g1 = mkCtx({ message: { kind: 'group', groupOpenid: 'g1', messageId: 'g-at', content: '投喂' }, state: { mention: { wasMentioned: true } } }); await mw()(g1.ctx, g1.next)
  assert.equal(g1.ctx.stopped, 'chat-feed'); assert.equal(g1.calls.length, 1)
  // F3 普通聊天/否定/转发/引用/附件/机器人回声不误触发
  for (const [text, over] of [['投喂是什么意思', {}], ['我去投喂小猫', {}], ['投喂一块蛋糕然后帮我发消息', {}], ['投喂', { message: { content: '投喂', attachments: [{ url: 'x' }] } }], ['投喂', { state: { quote: { content: 'x' } } }], ['投喂', { message: { content: '投喂', senderIsBot: true } }]]) {
    const x = mkCtx({ ...over, message: { messageId: 'n-' + Math.random(), ...(over.message || {}), content: text } }); await mw()(x.ctx, x.next); assert.equal(x.calls[0], 'next', '应走原路由: ' + text)
  }
  // F4 禁止群公开自动回复（proactive=false 自动应答也不能放行）与断联/隔离
  const doc = { version: 1, rules: [{ account, id: 'gpub', scope: 'group', kind: 'membership', account, groupOpenid: 'g1', allow: [], othersMode: 'quarantine', noPublicAutoReply: true }, { account, id: 'dis1', scope: 'account', kind: 'sender', senderId: 'blocked', mode: 'block' }, { account, id: 'dis2', scope: 'account', kind: 'sender', senderId: 'q1', mode: 'quarantine' }] }
  mb.saveBoundaryRules(root, doc)
  assert.equal(mb.checkOutboundBoundary({ dataRoot: root, account, target: { kind: 'group', groupOpenid: 'g1', senderId: 'u1', proactive: false } }).allowed, false)
  const gf = mkCtx({ message: { kind: 'group', groupOpenid: 'g1', messageId: 'gpub-1', content: '投喂' }, state: { mention: { wasMentioned: true } } }); await mw()(gf.ctx, gf.next)
  assert.equal(gf.calls.length, 0); assert.equal(gf.ctx.stopped, 'chat-feed:outbound-denied')
  for (const sid of ['blocked', 'q1']) {
    const x = mkCtx({ message: { senderId: sid, messageId: 'deny-' + sid, content: '投喂' } }); await mw()(x.ctx, x.next); assert.equal(x.calls.length, 0); assert.equal(x.ctx.stopped, 'chat-feed:outbound-denied')
  }
  for (const [name, result] of [['empty', {}], ['error', {ok:false}], ['timeout', null]]) {
    const message = {senderId:name,messageId:name,content:'投喂'}
    const first = mkCtx({message})
    first.ctx.bot.sendText = async () => { if (name === 'timeout') throw Error('timeout'); return result }
    await mw()(first.ctx, first.next)
    assert.equal(first.ctx.stopped,'chat-feed:receipt-unknown')
    const duplicate = mkCtx({message})
    await mw()(duplicate.ctx,duplicate.next)
    assert.equal(duplicate.calls.length,0)
  }
  // F5 发送失败：不降级给模型、不记冷却，重试可发送
  mkdirSync(join(root, '.qqbot'), { recursive: true }); writeFileSync(join(root, '.qqbot', 'chat-feed.json'), JSON.stringify({ schema: 1, version: 1, accounts: { [account]: { enabled: true, cooldownMs: 0 } } }))
  const f1 = mkCtx({ message: { senderId: 'u9', messageId: 'fail-1', content: '投喂' }, sendResult: false }); await mw()(f1.ctx, f1.next)
  assert.equal(f1.ctx.stopped, 'chat-feed:send-failed'); assert.equal(f1.calls.includes('next'), false)
  const f2 = mkCtx({ message: { senderId: 'u9', messageId: 'fail-1', content: '投喂' } }); await mw()(f2.ctx, f2.next); assert.equal(f2.calls.length, 1)
  // 关闭后恢复原路由；未知食物走原路由
  rt.saveChatFeedSettings(root, account, { enabled: false, cooldownMs: 10000 })
  const off = mkCtx({ message: { senderId: 'u8', messageId: 'off-1', content: '投喂' } }); await mw()(off.ctx, off.next); assert.equal(off.calls[0], 'next')
  rt.saveChatFeedSettings(root, account, { enabled: true, cooldownMs: 10000 })
  const unk = mkCtx({ message: { senderId: 'u8', messageId: 'unk-1', content: '投喂药片' } }); await mw()(unk.ctx, unk.next); assert.equal(unk.calls[0], 'next')
  // F6 多账号保存不覆盖 + 过期版本拒绝 + 群策略切换不残留旧群级 sender 规则
  mb.saveBoundaryRulesForAccount(root, account, { version: 2, rules: [{ id: 's-g', scope: 'group', kind: 'sender', senderScope: 'group', groupOpenid: 'g2', senderId: 'bad', mode: 'block' }] })
  mb.saveBoundaryRulesForAccount(root, other, { version: 3, rules: [{ id: 'o1', scope: 'account', kind: 'sender', senderId: 'ou', mode: 'block' }] })
  let loaded = mb.loadBoundaryRules(root)
  assert.ok(loaded.rules.some((r) => r.account === account && r.id === 's-g'))
  assert.ok(loaded.rules.some((r) => r.account === other && r.id === 'o1'))
  assert.throws(() => mb.saveBoundaryRulesForAccount(root, account, { version: 2, rules: [] }), /版本过期/)
  mb.saveBoundaryRulesForAccount(root, account, { version: 4, rules: [{ id: 'allow-g2', scope: 'group', kind: 'membership', policy: 'allow', groupOpenid: 'g2', allow: ['good'], othersMode: 'quarantine' }] }, { groupOpenid: 'g2' })
  loaded = mb.loadBoundaryRules(root)
  assert.equal(loaded.rules.some((r) => r.id === 's-g'), true, '独立 sender 断联/屏蔽规则不得随群策略切换被删除')
  assert.equal(loaded.rules.some((r) => r.id === 'allow-g2'), true)
  assert.equal(mb.classifyMessage({ dataRoot: root, account, message: { kind: 'group', groupOpenid: 'g2', senderId: 'bad' } }).action, 'block')
  assert.equal(mb.classifyMessage({ dataRoot: root, account, message: { kind: 'group', groupOpenid: 'g2', senderId: 'good' } }).action, 'normal')
  assert.ok(mb.loadBoundaryRules(root).rules.some((r) => r.account === other), '切换群策略不得删除其他账号规则')
  // 群排除名单：名单内受限，名单外正常；切回允许名单后旧排除失效
  mb.saveBoundaryRulesForAccount(root, account, { version: 5, rules: [{ id: 'ex', scope: 'group', kind: 'membership', policy: 'exclude', groupOpenid: 'g3', allow: ['x1'], othersMode: 'quarantine' }] }, { groupOpenid: 'g3' })
  assert.equal(mb.classifyMessage({ dataRoot: root, account, message: { kind: 'group', groupOpenid: 'g3', senderId: 'x1' } }).action, 'quarantine')
  assert.equal(mb.classifyMessage({ dataRoot: root, account, message: { kind: 'group', groupOpenid: 'g3', senderId: 'x2' } }).action, 'normal')
  mb.saveBoundaryRulesForAccount(root, account, { version: 6, rules: [{ id: 'al', scope: 'group', kind: 'membership', policy: 'allow', groupOpenid: 'g3', allow: ['x1'], othersMode: 'quarantine' }] }, { groupOpenid: 'g3' })
  assert.equal(mb.classifyMessage({ dataRoot: root, account, message: { kind: 'group', groupOpenid: 'g3', senderId: 'x1' } }).action, 'normal')
  assert.equal(mb.classifyMessage({ dataRoot: root, account, message: { kind: 'group', groupOpenid: 'g3', senderId: 'x2' } }).action, 'quarantine')
  // 并发同 messageId 只发送一次（发送前 SQLite 占位）
  const cc1 = mkCtx({ message: { senderId: 'uc', messageId: 'concurrent-1', content: '投喂' } });
  const cc2 = mkCtx({ message: { senderId: 'uc', messageId: 'concurrent-1', content: '投喂' } });
  await Promise.all([mw()(cc1.ctx, cc1.next), mw()(cc2.ctx, cc2.next)]);
  assert.equal(cc1.calls.length + cc2.calls.length, 1, '并发同消息仅发送一次');
  // 无回执：不标记 sent，记录未知，后续/重启不盲目重发
  const u1 = mkCtx({ message: { senderId: 'undef', messageId: 'undef-1', content: '投喂' }, sendResult: undefined });
  // mkCtx 使用 ?? 默认回执，需显式覆盖为 undefined：直接改 sendText
  u1.ctx.bot.sendText = async (...a) => { u1.calls.push(a); return undefined };
  await mw()(u1.ctx, u1.next);
  assert.equal(u1.ctx.stopped, 'chat-feed:receipt-unknown'); assert.equal(u1.ctx.state.chatFeed, undefined);
  const u2 = mkCtx({ message: { senderId: 'undef', messageId: 'undef-1', content: '投喂' } });
  await mw()(u2.ctx, u2.next); assert.equal(u2.calls.length, 0); assert.equal(u2.ctx.stopped, 'chat-feed:receipt-unknown');
  // 群冷却按发送者隔离：同群成员 A 投喂后，成员 B 仍可立即投喂
  const ga = mkCtx({ message: { kind: 'group', groupOpenid: 'g-cool', senderId: 'mA', messageId: 'gc-a', content: '投喂' }, state: { mention: { wasMentioned: true } } });
  const gb = mkCtx({ message: { kind: 'group', groupOpenid: 'g-cool', senderId: 'mB', messageId: 'gc-b', content: '投喂' }, state: { mention: { wasMentioned: true } } });
  await mw()(ga.ctx, ga.next); await mw()(gb.ctx, gb.next);
  assert.equal(ga.calls.length, 1); assert.equal(gb.calls.length, 1); assert.equal(gb.ctx.state.chatFeed?.sent, true);
  // 设置页模板生成的脚本必须可编译，且投喂保存前后端路径一致
  const hostSrc = readFileSync(join(repo, 'settings-host.js'), 'utf8');
  const marker = hostSrc.indexOf('<h2>消息与关系边界</h2>');
  assert.ok(marker > 0, '应找到消息边界设置页模板');
  const start = hostSrc.lastIndexOf('const html = `', marker);
  assert.ok(start > 0, '应找到设置页模板');
  const end = hostSrc.indexOf('`;', start + 14);
  const tpl = hostSrc.slice(start + 14, end);
  const html = Function('return `' + tpl + '`')();
  const m = html.match(/<script>([\s\S]*?)<\/script>/); assert.ok(m, '应生成 script');
  new Function(m[1]);
  assert.ok(m[1].includes('/api/qqbot-settings/chat-feed/save'), '前端必须调用统一后的投喂保存接口');
  assert.ok(hostSrc.includes("'/api/qqbot-settings/boundary/page'"), '设置页入口路由存在');
  console.log('PASS stage6 chat-feed runtime: trigger/dedupe/cooldown/group mention/boundary/outbound/disabled/send-failure/multi-account/group policy switch')
} finally { try { rmSync(root, { recursive: true, force: true }) } catch {} }
