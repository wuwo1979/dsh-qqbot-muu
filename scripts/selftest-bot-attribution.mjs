// 多机器人消息归属回归（2026-12-23）
//
// 群里有别的机器人时：
//   [1] 本实例只按自己出站 messageId 精确过滤回声；不能把 senderIsBot 一刀切当自己；
//   [2] 别的机器人在消息台账/最近缓冲/上下文里必须带“其他机器人”标记；
//   [3] 别的机器人不能进 me=true（自己）或群成员台账（可禁言名单）。
//
// 全程假数据根；不发任何真实请求、不 import 宿主模块。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')
const REPO = join(__here, '..')
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href)
const selfEcho = await imp('dist/features/self-echo.js')
const labels = await imp('dist/shared/sender-label.js')
const history = await imp('dist/features/msg-history.js')
const recent = await imp('dist/features/msg-recent.js')
const ledger = await imp('dist/features/chat-ledger.js')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${detail !== undefined ? '  — ' + detail : ''}`) }
}
const tmp = (tag) => mkdtempSync(join(tmpdir(), `qqbot-botattr-${tag}-`))

console.log('\n[1] 只认自己出站 messageId，别的机器人不是 self-echo')
{
  selfEcho.clearOwnMessages()
  ok('未登记的消息不是自己', selfEcho.isOwnEcho({ messageId: 'own-1', senderIsBot: true }) === false)
  selfEcho.rememberOwnMessage('own-1')
  ok('本实例出站登记后是自己', selfEcho.isOwnEcho({ messageId: 'own-1', senderIsBot: true }) === true)
  ok('别的机器人的消息不是自己', selfEcho.isOwnEcho({ messageId: 'other-1', senderIsBot: true }) === false)
  ok('可带 TTL 登记（短 TTL 也能识别）', (() => {
    selfEcho.clearOwnMessages()
    selfEcho.rememberOwnMessage('own-ttl', 1000)
    return selfEcho.isOwnEcho({ messageId: 'own-ttl' }) === true
  })())
  ok('多 Bot 同 messageId 不互相吞：按 appId 隔离', (() => {
    selfEcho.clearOwnMessages()
    selfEcho.rememberOwnMessage('shared-id', undefined, 'bot-A')
    return selfEcho.isOwnEcho({ messageId: 'shared-id' }, 'bot-A') === true
      && selfEcho.isOwnEcho({ messageId: 'shared-id' }, 'bot-B') === false
  })())
  selfEcho.clearOwnMessages()
}

console.log('\n[2] 别的机器人有独立显示标记')
{
  ok('普通群友不变', labels.formatSenderName('群友', false) === '群友')
  ok('别的机器人加前缀', labels.formatSenderName('测试机器人', true) === '其他机器人:测试机器人')
  ok('已经是前缀的不重复加', labels.formatSenderName('其他机器人:测试机器人', true) === '其他机器人:测试机器人')
  ok('历史里自己标成「你」', labels.formatHistorySenderName('机器人', 'self', false) === '你')
  ok('历史里别的机器人带短码', labels.formatHistorySenderName('测试机器人', 'B'.repeat(32), true) === '其他机器人:测试机器人#BBBBBBBB')
  ok('同名机器人也能分开', labels.formatHistorySenderName('测试机器人', 'A'.repeat(32), true) !== labels.formatHistorySenderName('测试机器人', 'B'.repeat(32), true))
}

console.log('\n[3] 消息台账：别的机器人 bot=true / me 不成立')
{
  const root = tmp('history')
  history.initMsgHistory(root)
  const now = Date.now()
  history.appendMsgHistory('group', 'G1', { id: 'h-other', s: 'otheropenid', n: '测试机器人', t: now, k: 'text', x: 'hello', bot: true })
  history.appendMsgHistory('group', 'G1', { id: 'h-own', s: 'self', n: '机器人', t: now, k: 'text', x: 'hi', me: true })
  const rows = history.readMsgHistory('group', 'G1', { limit: 10 })
  const other = rows.find((r) => r.id === 'h-other') || {}
  const own = rows.find((r) => r.id === 'h-own') || {}
  ok('别的机器人保留 bot=true', other.bot === true, JSON.stringify(other))
  ok('别的机器人不会被标 me', other.me !== true, JSON.stringify(other))
  ok('自己的消息保留 me=true', own.me === true, JSON.stringify(own))
  ok('自己的消息不带 bot', own.bot !== true, JSON.stringify(own))
  rmSync(root, { recursive: true, force: true })
}

console.log('\n[4] 最近缓冲：from_self 不把别的机器人算进去')
{
  recent.clearRecent()
  recent.rememberInbound('group', 'G2', { msgId: 'r-other', senderId: 'otheropenid', senderName: '测试机器人', senderIsBot: true, text: 'hello', kind: 'text', at: Date.now() })
  const self = recent.filterRecent('group', 'G2', { fromSelf: true })
  const others = recent.filterRecent('group', 'G2', { fromSelf: false })
  ok('from_self=true 不含别的机器人', self.length === 0, self.length)
  ok('from_self=false 命中且带 senderIsBot', others.some((x) => x.msgId === 'r-other' && x.senderIsBot === true))
  recent.clearRecent()
}

console.log('\n[5] 群成员台账：别的机器人不进可禁言名单')
{
  const root = tmp('ledger')
  const mw = ledger.chatLedgerRecorder(root)
  const botId = 'B'.padEnd(32, 'x')
  await mw({ message: { kind: 'group', groupOpenid: 'G3', senderId: botId, senderName: '测试机器人', senderIsBot: true } }, async () => {})
  const membersFile = join(root, 'group-members.jsonl')
  const knownFile = join(root, 'known-chats.jsonl')
  ok('别的机器人未进群成员账', !existsSync(membersFile) || !readFileSync(membersFile, 'utf8').includes(botId))
  ok('别的机器人未进 known-chats', !existsSync(knownFile) || !readFileSync(knownFile, 'utf8').includes(botId))
  const humanId = 'H'.padEnd(32, 'y')
  await mw({ message: { kind: 'group', groupOpenid: 'G3', senderId: humanId, senderName: '测试群友', senderIsBot: false } }, async () => {})
  ok('人类仍正常进群成员账', existsSync(membersFile) && readFileSync(membersFile, 'utf8').includes(humanId))
  rmSync(root, { recursive: true, force: true })
}

console.log('\n[6] 接线：不靠 SDK 一刀切，上下文/历史都带 bot 标记')
{
  const mw = readFileSync(join(REPO, 'dist/gateway/middleware-setup.js'), 'utf8')
  ok('实际调用仍是 skipSelfEcho:false（保留别的机器人）', /bot\.use\(messageFilter\(\{ skipSelfEcho: false \}\)\)/.test(mw))
  ok('没有实际启用 skipSelfEcho:true', !/bot\.use\(messageFilter\(\{[^}]*skipSelfEcho:\s*true/.test(mw))
  ok('入站先过 isOwnEcho（按 appId 作用域）', /isOwnEcho\(ctx\.message,\s*String\(config\.appId/.test(mw))
  const bs = readFileSync(join(REPO, 'dist/gateway/bootstrap.js'), 'utf8')
  ok('出站发送拿到 id 后按 appId 登记', /rememberOwnMessage\(id,\s*undefined,\s*String\(config\.appId/.test(bs))
  const mh = readFileSync(join(REPO, 'dist/middleware/media-history.js'), 'utf8')
  ok('历史缓冲写入 bot 标记', /senderIsBot \? \{ bot: true \}/.test(mh))
  const inb = readFileSync(join(REPO, 'dist/transport/inbound.js'), 'utf8')
  ok('当前消息带其他机器人标记', /formatSenderName\(senderName \?\? shortSenderId\(senderId\), senderIsBot/.test(inb))
  ok('台账补历史时保留 me 标记', /r\.me \? \{ me: true \}/.test(inb))
  ok('历史行自己标成「你」', /const self = h\.me === true \|\| String\(h\.senderId \?\? ''\) === 'self'/.test(inb) && /const name = self\s*\?\s*'你'/.test(inb))
  ok('历史行别的机器人带短码', /formatHistorySenderName\(h\.senderName \?\? shortSenderId\(h\.senderId\), h\.senderId, h\.bot/.test(inb))
  ok('上下文说明区分自己和其他机器人', /标「你」的是你自己之前发的/.test(inb) && /标「其他机器人:」的不是群友，也不是你/.test(inb))
  const db = readFileSync(join(REPO, 'dist/gateway/debounce.js'), 'utf8')
  ok('聚合历史保留 bot 标记', /m\.bot \? \{ bot: true \}/.test(db))
  ok('当前消息继承 senderIsBot', /curMsg\.senderIsBot = cur\.bot === true/.test(db))
  ok('插话行带其他机器人标记', /formatSenderName\(shortSender\(m\.senderName/.test(db))
  const ct = readFileSync(join(REPO, 'dist/channel-tools.js'), 'utf8')
  ok('搜索/批量禁言不把别的机器人当自己', /m\.me \? '🤖' : m\.bot \? '🤖别' : '👤'/.test(ct) && /!p\.me && !p\.bot/.test(ct))
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
