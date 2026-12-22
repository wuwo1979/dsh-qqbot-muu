/**
 * selftest-chat-batch.mjs —— U2-UI 浮窗发送批次不可变 / 跨目标不误发
 *
 * 真机 bug：点发送之后、回调返回之前切了账号或目标，
 * 后面的媒体和文字就用**新目标**发出去（本该给 A/alpha 的发进了 B/beta）。
 *
 * 做法：从 client/qqbot-settings.js 源码里按**花括号配对**抽出发送链，
 * 装进假 DOM + 挂起式假 apiPost，只记录请求、绝不连真宿主。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'client', 'qqbot-settings.js')
const src = readFileSync(SRC, 'utf8')

// ── 花括号配对抽函数（绝不用 indexOf('\n  }') 猜结尾）──
function extractFn(name) {
  const re = new RegExp(`function\\s+${name}\\s*\\(`)
  const m = re.exec(src)
  if (!m) return null
  // ★ 参数里有解构时不能从函数头盲找 `{`（会撞上参数里的 `{`，只抽到函数头就配平结束）。
  //   直接返回 null，让"函数都还在"那条断言打红，别让测试假绿。
  const pStart = m.index + m[0].length
  const pClose = src.indexOf(')', pStart)
  if (pClose < 0) return null
  const params = src.slice(pStart, pClose)
  if (/[{[]/.test(params)) return null
  let i = src.indexOf('{', pClose)
  let depth = 0
  for (; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1) }
  }
  throw new Error(`函数 ${name} 花括号不配对`)
}

const CHAIN = [
  'chatSplitBbcode', 'chatSendMediaOne', 'chatMediaDesc', 'setSending',
  'chatTargetNameOf', 'makeChatBatch', 'chatBatchStillShown', 'chatClearDraftIfUnchanged',
  'chatPostStep', 'chatMediaBody', 'chatTextBody', 'chatRunBatch', 'chatSend', 'chatSendText',
  'chatKindLbl', 'chatUrls', 'chatKindOfMedia', 'chatPeerReady',
]
const bodies = {}
const missing = []
for (const n of CHAIN) {
  const f = extractFn(n)
  if (f) bodies[n] = f
  else missing.push(n)
}

let pass = 0, fail = 0
const rows = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

console.log('U2-UI 浮窗发送批次自检\n')

// ══ 0. 结构前提 ══
ok('0.1 源码里能找到发送链全部函数', !missing.length, `缺 ${missing.join(',')}`)
ok('0.2 存在批次工厂 makeChatBatch', !!bodies.makeChatBatch)
ok('0.3 存在 chatRunBatch（按批次执行）', !!bodies.chatRunBatch)
// 关键：媒体/文本请求体必须由批次构造，不能直接读 state
for (const fn of ['chatMediaBody', 'chatTextBody']) {
  const b = bodies[fn] || ''
  ok(`0.4 ${fn} 只认批次参数（不出现 state.）`, !/\bstate\./.test(b.replace(/\/\/.*$/gm, '')))
}

// ── 假宿主 ──
const VARS = 'var chatBatchRev = 0\nvar CHAT_SEND_TIMEOUT_MS = 45000'
function buildHarness(initState = {}) {
  const calls = []
  const resolvers = []
  const statusLog = []
  const dom = {}
  const state = Object.assign({
    ns: 'A', sendScope: 'c2c', sendTo: 'alpha', sendName: 'Alpha', gid: '', groups: [], c2cs: [],
    chatIns: true, chatText: '', chatBusy: '', chatItems: [], msg: '', sendName2: '',
  }, initState)
  const apiPost = (url, body) => new Promise((resolve) => {
    calls.push({ url, body: JSON.parse(JSON.stringify(body || {})) })
    resolvers.push(resolve)
  })
  const document = { getElementById: (id) => (dom[id] = dom[id] || { id, disabled: false, textContent: '', value: '' }) }
  const fnSrc = VARS + '\n\n' + Object.values(bodies).join('\n\n')
  const factory = new Function(
    'state', 'apiPost', 'document', 'renderChatInput', 'renderChatList', 'loadChat',
    'setChatStatus', 'flashStatus', 'esc', 'atM',
    `${fnSrc}\nreturn { ${Object.keys(bodies).join(', ')} }`,
  )
  const fns = factory(
    state, apiPost, document, () => {}, () => {}, () => {},
    (s) => statusLog.push(String(s)), (s) => statusLog.push(String(s)), (s) => String(s ?? ''),
    { members: [], key: '', open: false },
  )
  return { fns, state, calls, resolvers, statusLog }
}

// 逐步放行所有挂起请求
async function drain(resolvers, reply = () => ({ ok: true }), max = 12) {
  for (let i = 0; i < max; i++) {
    await new Promise((r) => setTimeout(r, 2))
    if (i >= resolvers.length) break
    const res = resolvers[i]
    if (res) res(reply(i))
    await new Promise((r) => setTimeout(r, 2))
  }
  await new Promise((r) => setTimeout(r, 5))
}

const who = (c) => c.body.openid || c.body.gid || c.body.peerId || ''
const targets = (calls) => calls.map((c) => `${c.begin ? '' : ''}${c.body.ns}/${who(c)}`)

// ══ 1. 核心：挂起期间切账号+切目标，全部仍发 A/alpha ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|one.png][MEDIA:image|two.png]hello' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  ok('1.1 首条请求已挂起', h.calls.length === 1)
  // 用户切到 B 账号、改用群聊、换目标、关掉记上下文、改草稿
  h.state.ns = 'B'; h.state.sendScope = 'group'; h.state.gid = 'beta'; h.state.sendTo = ''
  h.state.chatIns = false; h.state.chatText = 'otherdraft'
  await drain(h.resolvers)
  ok('1.2 共 3 个请求（2 媒体 + 1 文本）', h.calls.length === 3, `实际 ${h.calls.length}`)
  ok('1.3 ★ 三条全部发往 A/alpha', targets(h.calls).every((t) => t === 'A/alpha'), targets(h.calls).join(' → '))
  ok('1.4 ★ insertContext 保持提交时的 true', h.calls.every((c) => c.body.insertContext === true))
  ok('1.5 媒体用 peerId、文本用 openid（私聊）', h.calls[0].body.peerId === 'alpha' && h.calls[2].body.openid === 'alpha')
  ok('1.6 文本请求走 chat/send（私聊）', h.calls[2].url === 'chat/send')
  ok('1.7 ★ B 页面的草稿没被清空', h.state.chatText === 'otherdraft', JSON.stringify(h.state.chatText))
}

// ══ 2. 纯文字：挂起期间切目标 ══
{
  const h = buildHarness({ chatText: '你好啊' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  h.state.ns = 'B'; h.state.sendScope = 'group'; h.state.gid = 'beta'; h.state.chatText = 'draftB'
  await drain(h.resolvers)
  ok('2.1 纯文字也只发一条', h.calls.length === 1)
  ok('2.2 ★ 纯文字仍发往 A/alpha', targets(h.calls)[0] === 'A/alpha', targets(h.calls)[0])
}

// ══ 3. 纯链接自动判为媒体，挂起期间切目标 ══
{
  const h = buildHarness({ chatText: 'https://example.com/a.png 这句是描述' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  h.state.ns = 'B'; h.state.sendScope = 'group'; h.state.gid = 'beta'
  await drain(h.resolvers)
  ok('3.1 纯链接：媒体 + 残留文字共 2 个请求', h.calls.length === 2, `实际 ${h.calls.length}`)
  ok('3.2 ★ 两条都发往 A/alpha', targets(h.calls).every((t) => t === 'A/alpha'), targets(h.calls).join(' → '))
  ok('3.3 残留描述文字被补发', String(h.calls[1].body.text || '').includes('这句是描述'))
}

// ══ 4. 第二项失败 → 安全停止，不把后续丢给新目标 ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|one.png][MEDIA:image|two.png]tail' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  h.state.ns = 'B'; h.state.sendScope = 'group'; h.state.gid = 'beta'; h.state.chatText = 'draftB'
  await drain(h.resolvers, (i) => (i === 1 ? { ok: false, msg: '第二张太大' } : { ok: true }))
  ok('4.1 ★ 第二项失败后不再发文本', h.calls.length === 2, `实际 ${h.calls.length}`)
  ok('4.2 没有任何请求发给 B', !targets(h.calls).some((t) => t.startsWith('B/')))
  ok('4.3 失败提示带上进度和原因', h.statusLog.some((s) => /1\/3/.test(s) && /第二张太大/.test(s)), h.statusLog.slice(-2).join(' | '))
  ok('4.4 输入被保留（可改后重发）', /保留/.test(h.statusLog.join(' ')))
  ok('4.5 用户新草稿未被覆盖', h.state.chatText === 'draftB')
}

// ══ 5. 超时 / 无回包 → 状态未知，绝不自动重发、绝不清草稿 ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|one.png]hi' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  await drain(h.resolvers, () => ({ ok: false, timeout: true }))
  ok('5.1 超时后停在第一条', h.calls.length === 1, `实际 ${h.calls.length}`)
  ok('5.2 ★ 提示"结果未知"', h.statusLog.some((s) => /结果未知/.test(s)), h.statusLog.slice(-1)[0])
  ok('5.3 ★ 提示去核对而不是自动重发', h.statusLog.some((s) => /核对/.test(s)))
}
{
  const h = buildHarness({ chatText: 'x' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  await drain(h.resolvers, () => null)   // 没有回包
  ok('5.4 没有回包 → 也算状态未知', h.statusLog.some((s) => /结果未知/.test(s)))
  ok('5.5 没有回包时只发了 1 次（没重发）', h.calls.length === 1)
}

// ══ 6. 双击防重入 ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|one.png][MEDIA:image|two.png]' })
  h.fns.chatSend()
  h.fns.chatSend()
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  ok('6.1 ★ 连点三次只发一轮（不重复发）', h.calls.length === 1, `实际 ${h.calls.length}`)
  await drain(h.resolvers)
  ok('6.2 一轮完整：2 条媒体', h.calls.length === 2, `实际 ${h.calls.length}`)
}

// ══ 7. 草稿版本：没改才清 ══
{
  const h = buildHarness({ chatText: '成句' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  // 用户没动草稿 → 成功后可清
  await drain(h.resolvers)
  ok('7.1 没改草稿：成功后清空', h.state.chatText === '', JSON.stringify(h.state.chatText))
}
{
  const h = buildHarness({ chatText: '成句' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  h.state.chatText = '成句 但是我又加了一句'   // 用户在发送期间继续打字
  await drain(h.resolvers)
  ok('7.2 ★ 用户改过草稿：不清空他的字', h.state.chatText === '成句 但是我又加了一句', JSON.stringify(h.state.chatText))
}

// ══ 8. 切回同一会话继续输入 ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|a.png]first' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  // 切走再切回同一会话，并打了新草稿
  h.state.ns = 'A'; h.state.sendScope = 'group'; h.state.gid = 'g1'
  h.state.ns = 'A'; h.state.sendScope = 'c2c'; h.state.sendTo = 'alpha'
  h.state.chatText = 'second'
  await drain(h.resolvers)
  ok('8.1 切回同一会话也不覆盖新草稿', h.state.chatText === 'second', JSON.stringify(h.state.chatText))
  ok('8.2 请求仍全在 A/alpha', targets(h.calls).every((t) => t === 'A/alpha'), targets(h.calls).join(' → '))
}

// ══ 9. 关闭后重挂载：批次不受影响 ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|a.png]txt' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  // 模拟面板关闭 → state 被重置成默认值
  h.state.ns = ''; h.state.sendScope = 'group'; h.state.gid = ''; h.state.sendTo = ''; h.state.chatIns = false
  await drain(h.resolvers)
  ok('9.1 ★ 面板关闭后批次仍发往原目标', targets(h.calls).every((t) => t === 'A/alpha'), targets(h.calls).join(' → '))
  ok('9.2 共 2 个请求（媒体 + 文本）', h.calls.length === 2, `实际 ${h.calls.length}`)
}

// ══ 10. 目标失效：不发到别处 ══
{
  const h = buildHarness({ chatText: '[MEDIA:image|a.png]x' })
  h.fns.chatSend()
  await new Promise((r) => setTimeout(r, 5))
  h.state.ns = 'B'; h.state.gid = 'beta'
  await drain(h.resolvers, (i) => (i === 0 ? { ok: false, msg: '目标不存在' } : { ok: true }))
  ok('10.1 ★ 目标失效时不再继续', h.calls.length === 1)
  ok('10.2 没有兜底发到 B', !targets(h.calls).some((t) => t.startsWith('B/')))
  ok('10.3 提示发给谁失败了', h.statusLog.some((s) => /失败/.test(s) && /Alpha|alpha/.test(s)), h.statusLog.slice(-1)[0])
}

console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
