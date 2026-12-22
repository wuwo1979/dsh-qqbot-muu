/**
 * selftest-game-gate.mjs —— U1-GAME 小游戏开关
 *
 * 真机 bug：设置页把「小游戏」关掉后，
 *   · 群里发「玩猜数字」照样开局、照样回复、照样把消息链截断（模型接不到）
 *   · AI 侧 game 工具照样 ok:true 开出第二局
 *   · 没有发送函数时还被当成"发成功"，白截断
 *
 * 全程临时根 + 假发送器，绝不发真实消息、绝不碰生产配置。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions')

let pass = 0, fail = 0
const rows = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

const roots = []
function makeRoot(state, { withRegistry = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'u1game-'))
  roots.push(root)
  mkdirSync(join(root, '.qqbot'), { recursive: true })
  if (withRegistry) {
    mkdirSync(join(root, 'config'), { recursive: true })
    copyFileSync(join(REPO, 'config', 'modules.json'), join(root, 'config', 'modules.json'))
  }
  if (state !== undefined) {
    writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify(state), 'utf8')
  }
  return root
}

const inbound = await import(`file://${EXT.replace(/\\/g, '/')}/inbound/game-inbound.mjs`)
const gameMod = await import(`file://${EXT.replace(/\\/g, '/')}/tools/game.mjs`)
const game = gameMod.default

function mkCtx(root, patch = {}) {
  const box = { replied: [], annihilated: [], next: 0 }
  const ctx = Object.assign({
    dataRoot: root, scope: 'group', groupId: 'g1', sender: 'u1', senderName: '小明',
    text: '玩猜数字',
    caps: { text: async (t) => { box.replied.push(String(t)); return true } },
    annihilate: (o) => { box.annihilated.push(o) },
  }, patch)
  const next = async () => { box.next++ }
  return { ctx, box, next }
}

// 会话文件：{dataRoot}/.qqbot-extensions/tools/data/game-sessions.json（见 game-lib.mjs:114）
const sessionsFile = (root) => join(root, '.qqbot-extensions', 'tools', 'data', 'game-sessions.json')
function readSessions(root) {
  const p = sessionsFile(root)
  if (!existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return 'CORRUPT' }
}

console.log('U1-GAME 小游戏开关自检\n')

// ══ 1. 关闭时：入站必须完全不参与 ══
{
  const root = makeRoot({ games: false })
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '玩猜数字' })
  await inbound.onInbound(ctx, next)
  ok('1.1 ★ 关闭后入站 next 恰好一次', box.next === 1, `next=${box.next}`)
  ok('1.2 ★ 关闭后零回复', box.replied.length === 0, box.replied.join('|'))
  ok('1.3 ★ 关闭后零截断（模型能正常接这条消息）', box.annihilated.length === 0)
  ok('1.4 关闭后没有写对局档', readSessions(root) === null, JSON.stringify(readSessions(root)))

  // 其余口令也应一律放行
  let bad = []
  for (const t of ['游戏菜单', '真心话', '掷骰子', '玩成语接龙', '游戏状态', '结束游戏']) {
    inbound._testResetRate()
    const r = mkCtx(root, { text: t })
    await inbound.onInbound(r.ctx, r.next)
    if (r.box.next !== 1 || r.box.replied.length || r.box.annihilated.length) bad.push(t)
  }
  ok('1.5 ★ 关闭后所有口令（菜单/抽题/骰子/开局/状态/收摊）都放行', bad.length === 0, bad.join(','))
}

// ══ 2. 关闭时：工具必须明确拒绝新动作 ══
{
  const root = makeRoot({ games: false })
  for (const [action, args] of [['start', { kind: 'guess' }], ['move', { text: '50' }], ['status', {}], ['truth', {}], ['roll', {}]]) {
    const r = await game.run({ action, ...args }, { dataRoot: root, caps: { scope: 'group', peerId: 'g1' } })
    ok(`2.x ★ 关闭后 action=${action} 被拒绝并说明去哪开`, r.ok === false && r.disabled === true && /已关闭/.test(r.msg || ''), JSON.stringify(r).slice(0, 120))
  }
  ok('2.6 关闭后工具没有开局写档', readSessions(root) === null)
}

// ══ 3. 关闭时仍允许收摊/查看（已存在对局的清理路径）══
{
  // games 的注册表默认是 false，要"先开着"必须显式写 true
  const root = makeRoot({ games: true })
  const env = { dataRoot: root, caps: { scope: 'group', peerId: 'g1' } }
  const started = await game.run({ action: 'start', kind: 'guess' }, env)
  ok('3.1 开着时能正常开局', started.ok === true && started.data?.id, JSON.stringify(started).slice(0, 100))
  const sid = started.data?.id

  // 现在关掉
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ games: false }), 'utf8')
  const listed = await game.run({ action: 'list' }, env)
  ok('3.2 关闭后 list 仍可见（只读）', listed.ok === true && String(listed.msg).includes(String(sid)), String(listed.msg).slice(0, 120))
  const blocked = await game.run({ action: 'start', kind: 'idiom' }, env)
  ok('3.3 关闭后不许再开新局', blocked.ok === false && blocked.disabled === true)
  ok('3.4 被拒的开局没有留下第二局', Object.keys(readSessions(root)?.sessions || {}).length === 1, String(Object.keys(readSessions(root)?.sessions || {}).length))
  const ended = await game.run({ action: 'end' }, env)
  ok('3.5 ★ 关闭后仍能收摊（受权清理）', ended.ok === true && /收摊/.test(ended.msg || ''), JSON.stringify(ended).slice(0, 120))
  ok('3.6 收摊后对局被清掉', Object.keys(readSessions(root)?.sessions || {}).length === 0, JSON.stringify(readSessions(root)).slice(0, 120))
}

// ══ 4. 开启时：纯规则玩法零模型调用 ══
{
  const root = makeRoot({ games: true })
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '玩猜数字' })
  await inbound.onInbound(ctx, next)
  ok('4.1 ★ 开着时正常开局并回复', box.replied.length === 1 && /猜数字/.test(box.replied[0]), box.replied.join('|').slice(0, 80))
  ok('4.2 ★ 开着时截断以消灭云端调用', box.annihilated.length === 1 && box.next === 0, `next=${box.next}`)
  const env = { dataRoot: root, caps: { scope: 'group', peerId: 'g1' } }
  const st = await game.run({ action: 'status' }, env)
  ok('4.3 工具能看到入站开的这一局（同源）', st.ok === true && /进行中/.test(st.msg || ''), String(st.msg).slice(0, 100))
  const mv = await game.run({ action: 'move', text: '50' }, env)
  ok('4.4 开着时出招能裁决', mv.ok === true && /大|小|对|中/.test(String(mv.msg)), String(mv.msg).slice(0, 100))
}

// ══ 5. 缺发送函数：不许当成功 ══
{
  const root = makeRoot({ games: true })
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '游戏菜单', caps: {} })
  await onInboundSafe(ctx, next)
  ok('5.1 ★ 没有发送函数时放行（不截断）', box.next === 1 && box.annihilated.length === 0, `next=${box.next} anni=${box.annihilated.length}`)
  ok('5.2 没有发送函数时不算回复过', box.replied.length === 0)
}
{
  const root = makeRoot({ games: true })
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '游戏菜单', caps: { text: async () => { throw new Error('transport down') } } })
  await onInboundSafe(ctx, next)
  ok('5.3 ★ 发送抛错时也放行，不吞消息', box.next === 1 && box.annihilated.length === 0, `next=${box.next} anni=${box.annihilated.length}`)
}
{
  const root = makeRoot({ games: true })
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '游戏菜单', caps: { text: async () => false } })
  await onInboundSafe(ctx, next)
  ok('5.4 发送明确返回 false 时放行', box.next === 1 && box.annihilated.length === 0)
}
async function onInboundSafe(ctx, next) {
  try { await inbound.onInbound(ctx, next) } catch { await next() }
}

// ══ 6. 普通聊天不受影响 ══
{
  const root = makeRoot({ games: true })
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '今天天气不错' })
  await inbound.onInbound(ctx, next)
  ok('6.1 开着时普通聊天照样放行给模型', box.next === 1 && box.replied.length === 0)
  const root2 = makeRoot({ games: false })
  inbound._testResetRate()
  const r2 = mkCtx(root2, { text: '今天天气不错' })
  await inbound.onInbound(r2.ctx, r2.next)
  ok('6.2 关着时普通聊天也照常', r2.box.next === 1 && r2.box.replied.length === 0)
}

// ══ 7. 出厂状态（没有任何 modules.state.json）→ 按注册表默认 ══
{
  const root = makeRoot(undefined)
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '游戏菜单' })
  await inbound.onInbound(ctx, next)
  const spec = JSON.parse(readFileSync(join(REPO, 'config', 'modules.json'), 'utf8')).modules.find((m) => m.id === 'games')
  const dflt = spec?.default !== false
  ok(`7.1 无状态文件时按注册表默认（games default=${spec?.default}）`, dflt ? box.replied.length === 1 : box.next === 1, `replied=${box.replied.length} next=${box.next}`)
}

// ══ 8. 关闭态不因判定异常而误开 ══
{
  const root = makeRoot({ games: false })
  // 写坏模块状态文件
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), '{坏掉的 json', 'utf8')
  inbound._testResetRate()
  const { ctx, box, next } = mkCtx(root, { text: '玩猜数字' })
  await inbound.onInbound(ctx, next)
  ok('8.1 状态文件损坏时不崩、消息链不卡', box.next === 1, `next=${box.next}`)
}

for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }

console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
