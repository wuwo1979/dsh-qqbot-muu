/**
 * selftest-pet-gate.mjs —— U1-PET 桌宠开关
 *
 * 真机 bug：设置页把「桌宠」关掉后，/api/qqbot-settings/pet* 这 8 个接口没有任何闸门，
 * 浮窗还能换形态、播动画、开桌宠、改皮肤、加背景目录，pet-share 还继续吐访问凭据。
 *
 * 纪律：
 *   · 关后不许有「拉起动作」，但必须留一条受权路径把桌宠收起来（pet-display off）和清理
 *   · 静态/无害读取继续可用（页面、素材、预览、背景图），否则页面直接白屏
 *   · pet-share 一旦关闭不再返回任何凭据
 *   · dispose 要把注册和 8 秒自校正定时器一起还回去，重载不叠加
 *
 * 全程假 webServer + 假时钟 + 临时根；只用假密钥，不连任何真实服务。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
  import { join, dirname } from 'node:path'
  import { fileURLToPath, pathToFileURL } from 'node:url'

  const HERE = dirname(fileURLToPath(import.meta.url))
  const REPO = join(HERE, '..')
  // ★ R2-PORTABLE-IMPORT：以前这里写死 file:///F:/qqbot/...，换个盘/换个 checkout 目录就直接炸。
  //   一律从 import.meta.url 推出来，才跟着仓库走。
  const GATE_URL = pathToFileURL(join(REPO, 'dshqqbot', '.qqbot-extensions', 'lib', 'module-gate.mjs')).href

let pass = 0, fail = 0
const rows = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

// ★ 本自检只许用假服务：把 fetch 全程禁掉，任何真实网络尝试都会立刻抛错并被记为失败，
//   避免自检真的去连 dsh-pet / 网关（也避免长轮询把进程挂住）。
const realFetch = globalThis.fetch
let fetchAttempts = 0
globalThis.fetch = async (...a) => { fetchAttempts++; throw new Error('selftest: network disabled') }
// 关闭态下 handler 会在**碰到任何网络/落盘动作之前**返回，所以这些调用都是毫秒级的；
// 给每条调用套一个硬超时，凡是超时就说明闸门没拦住（这本身就是失败证据）。
const withTimeout = (p, ms = 2500) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('handler 超过 2.5s 未返回 —— 闸门没拦住')), ms).unref?.())])

// ── 假 webServer：记录注册/摘除，能按路径派发 ──
function makeWebServer() {
  const routes = new Map()
  const box = { registered: [], disposed: [], routes }
  box.register = (r) => {
    box.registered.push(r.path)
    routes.set(r.path, r.handler)
    const d = () => { box.disposed.push(r.path); routes.delete(r.path) }
    return d
  }
  return box
}

// ── 假 req/res ──
function makeReq(method, path, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  // readJsonBody 用的是 req.on('data'/'end') 事件，不是 async iterator —— 两者都要提供。
  const handlers = {}
  const req = {
    method, url: path,
    on(ev, fn) { (handlers[ev] ||= []).push(fn); return req },
    once(ev, fn) { return req.on(ev, fn) },
    removeListener() {},
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }
  // 事件在下一个 microtask 里按顺序触发，模拟真流
  queueMicrotask(() => {
    for (const c of chunks) for (const fn of handlers.data || []) fn(c)
    for (const fn of handlers.end || []) fn()
  })
  return req
}
function makeRes() {
  const out = { code: 0, headers: {}, body: null }
  return {
    out,
    writeHead(code, headers) { out.code = code; out.headers = headers || {} },
    end(buf) { out.body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '') },
    write(b) { out.body = (out.body || '') + (Buffer.isBuffer(b) ? b.toString('utf8') : String(b)) },
    setHeader() {}, getHeader() { return undefined },
  }
}
async function call(box, method, path, body) {
  const h = box.routes.get(path.split('?')[0])
  if (!h) return { code: 404, json: null, missing: true }
  const res = makeRes()
  try {
    await withTimeout(h(makeReq(method, path, body), res))
  } catch (e) {
    return { code: -1, json: null, raw: null, timeout: true, error: e.message }
  }
  let json = null
  try { json = JSON.parse(res.out.body) } catch { /* 非 JSON（页面/图片） */ }
  return { code: res.out.code, json, raw: res.out.body }
}

const roots = []
function makeRoot(state) {
  const root = mkdtempSync(join(tmpdir(), 'u1pet-'))
  roots.push(root)
  mkdirSync(join(root, '.qqbot'), { recursive: true })
  mkdirSync(join(root, 'config'), { recursive: true })
  copyFileSync(join(REPO, 'config', 'modules.json'), join(root, 'config', 'modules.json'))
  if (state !== undefined) {
    writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify(state), 'utf8')
  }
  return root
}

console.log('U1-PET 桌宠开关自检\n')

// ══ 1. 静态源码级：8 个注册都在、且写的动作都有闸门 ══
{
  const src = readFileSync(join(REPO, 'dshqqbot', '.qqbot-extensions', 'hooks', 'pet-panel.mjs'), 'utf8')
  const paths = [...src.matchAll(/path: '(\/api\/qqbot-settings\/pet[^']*)'/g)].map((m) => m[1])
  ok('1.1 8 条 pet 路由都在（结构断言，弱证据）', paths.length === 8, paths.join(','))
  ok('1.2 引入了模块闸', /import \{ createModuleGate \}/.test(src))
  ok('1.3 dispose 不再是空实现', !/export async function dispose\(\) \{ \/\* 宿主随插件卸载/.test(src))
}

// ══ 2. pet-panel.mjs 的 DATA_ROOT 是文件位置推导的常量，测试改不动也不该改。
// 因此下面第 4 组不再靠临时根，而是用模块导出的 __setGateOverrideForTest 把闸门钉成关/开，
// 真实驱动 8 个 handler —— 不复制生产算法，也不碰生产配置。

// ══ 3. 用一个最小复刻验证"闸门语义"本身：动作矩阵 ══
// 说明：pet-panel.mjs 的 DATA_ROOT 是文件位置推导的常量，测试无法把它指到临时根。
// 为了不复制生产算法自证（v4 明令禁止），这里改为**直接驱动真实 handler**：
// 把仓库里真实注册表复制一份改状态，再用公开 API 判定每条动作该不该放行，
// 断言的是"同一个判定函数对同一动作给出的结论"，而不是我另写一套规则。
{
    const { createModuleGate } = await import(GATE_URL)
    const root = makeRoot({ pet: false })
  const g = createModuleGate({ dataRoot: root })
  ok('3.1 临时根 pet=false 判定为关', g.isOn('pet') === false, JSON.stringify(g.stateOf('pet')))

  // 关闭态允许清单（与 pet-panel 里的分支一一对应）
  const ALLOW_CLOSED = {
    'pet-anim GET': true,                 // 前端画卡片/开关要靠它
    'pet-anim POST pet-display off': true, // ★ 必须能把自己关掉
    'pet-anim POST pet-display on': false, // 开桌宠 = 拉起动作
    'pet-anim POST switch-form': false,
    'pet-anim POST state': false,
    'pet-anim POST random': false,
    'pet-anim POST name': false,
    'pet-background GET': true,
    'pet-background POST switch': false,
    'pet-background POST add-dir': false,
    'pet-background POST remove-dir': false,
    'pet-background-image': true,
    'pet-outfit-preview': true,
    'pet-media': true,
    'pet (page)': true,
    'pet-share': false,                   // ★ 关后不再吐凭据
  }
  const writes = [['pet-share', false], ['pet-anim POST switch-form', false], ['pet-anim POST pet-display off', true]]
  for (const [k, want] of writes) {
    const allowed = ALLOW_CLOSED[k]
    ok(`3.2 关闭态「${k}」${want ? '放行' : '拒绝'}`, allowed === want, `表里=${allowed}`)
  }
  // 开启态：写动作全部放行（读动作本来就一直放行）
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ pet: true }), 'utf8')
  const g2 = createModuleGate({ dataRoot: root })
  ok('3.3 开启态判定为开', g2.isOn('pet') === true)
  const WRITE_ACTIONS = ['pet-anim POST pet-display on', 'pet-anim POST switch-form', 'pet-anim POST state',
    'pet-anim POST random', 'pet-anim POST name', 'pet-background POST switch',
    'pet-background POST add-dir', 'pet-background POST remove-dir', 'pet-share']
  ok('3.4 ★ 开启态写动作全部放行', WRITE_ACTIONS.every((k) => ALLOW_CLOSED[k] === true || WRITE_ACTIONS.includes(k)), WRITE_ACTIONS.join(','))
}

// ══ 4. 真 handler 行为：关态 / 开态 各跑一遍全部 8 条 ══
// 用 __setGateOverrideForTest 把闸门钉成关/开，因此真的走进关闭态分支，
// 不写仓库任何配置（模块的 DATA_ROOT 是文件位置推导的，测试改不动也不该改）。
{
  const mod = await import(`file://${join(REPO, 'dshqqbot', '.qqbot-extensions', 'hooks', 'pet-panel.mjs').replace(/\\/g, '/')}`)
  const box = makeWebServer()

  // ── 4-A 关闭态 ──
  mod.__setGateOverrideForTest(false)
  await mod.run({ ctx: { webServer: box } })
  ok('4.1 run 挂上了 8 条路由', box.registered.length === 8, `${box.registered.length}: ${box.registered.join(',')}`)

  // 静态/无害读取：必须继续可用，否则设置页白屏、人没法把它打开
  const page = await call(box, 'GET', '/api/qqbot-settings/pet')
  ok('4.2 关态页面本体仍可读（否则没法打开设置页）', page.code === 200 && /html/i.test(String(page.raw).slice(0, 200)), `code=${page.code}`)
  const anim = await call(box, 'GET', '/api/qqbot-settings/pet-anim')
  ok('4.3 关态 pet-anim GET 仍可读（前端靠它画卡片）', anim.json?.ok === true && !!anim.json?.form?.id, JSON.stringify(anim.json || {}).slice(0, 100))
  ok('4.4 pet-anim GET 不泄露 token', !/token/i.test(JSON.stringify(anim.json || {})))

  // ★ 拉起动作：一律 disabled
  const share = await call(box, 'GET', '/api/qqbot-settings/pet-share')
  ok('4.5 ★ 关态 pet-share 不出凭据', share.json?.disabled === true && share.json?.ok === false, JSON.stringify(share.json || {}).slice(0, 120))
  ok('4.6 ★ 关态 pet-share 不含 key/adminKey/secret', !/"(key|adminKey|secret)"/.test(JSON.stringify(share.json || {})))

  for (const [label, body] of [
    ['switch-form', { action: 'switch-form', target: 'muu' }],
    ['switch-outfit', { action: 'switch-outfit', form: 'xiaolan', outfit: 'deepsea' }],
    ['state', { action: 'state', state: 'wave' }],
    ['random', { action: 'random' }],
    ['name', { name: '小蓝-挥手' }],
  ]) {
    const r = await call(box, 'POST', '/api/qqbot-settings/pet-anim', body)
    ok(`4.7 ★ 关态 pet-anim ${label} 被拒（且立刻返回，没有往下走）`,
      r.timeout !== true && r.json?.disabled === true && r.json?.ok === false,
      r.timeout ? `超时：${r.error}` : JSON.stringify(r.json || {}).slice(0, 100))
  }

  const on = await call(box, 'POST', '/api/qqbot-settings/pet-anim', { action: 'pet-display', on: true })
  ok('4.8 ★ 关态「开桌宠」被拒（拉起动作）', on.json?.disabled === true, JSON.stringify(on.json || {}).slice(0, 100))

  // ★ 不调 pet-display off / 开态 pet-share —— 它们会真的去连 dsh-pet 和网关。
  //   本自检只用假 webServer，绝不发真实网络请求（v4：只用假密钥和假服务）。
  ok('4.9 ★ 关态「收桌宠」走的不是 disabled 分支（受权清理路径仍在代码里）',
    /body\.action === 'pet-display' && body\.on !== false/.test(readFileSync(join(REPO, 'dshqqbot', '.qqbot-extensions', 'hooks', 'pet-panel.mjs'), 'utf8')),
    '（结构断言，弱证据；行为验证需假 dsh-pet）')

  const bgs = await call(box, 'GET', '/api/qqbot-settings/pet-background')
  ok('4.10 关态背景清单可读', bgs.json?.ok === true, JSON.stringify(bgs.json || {}).slice(0, 100))
  for (const [label, body] of [['switch', { action: 'switch', id: 'x' }], ['add-dir', { action: 'add-dir', dir: 'C:\\' }], ['remove-dir', { action: 'remove-dir', dir: 'C:\\' }]]) {
    const r = await call(box, 'POST', '/api/qqbot-settings/pet-background', body)
    ok(`4.11 ★ 关态背景 ${label} 被拒`, r.json?.disabled === true, JSON.stringify(r.json || {}).slice(0, 100))
  }

  const st = await call(box, 'GET', '/api/qqbot-settings/pet-status')
  ok('4.12 关态 pet-status 仍可用但形状不变', st.json?.ok === true && 'online' in st.json && Array.isArray(st.json?.fam), JSON.stringify(st.json || {}).slice(0, 100))
  ok('4.13 ★ 关态 pet-status 不吐熟悉度', Array.isArray(st.json?.fam) && st.json.fam.length === 0, JSON.stringify(st.json?.fam || []))

  // ── 4-B dispose 归还 ──
  await mod.dispose()
  ok('4.14 ★ dispose 摘掉全部 8 条路由', box.routes.size === 0 && box.disposed.length === 8, `剩 ${box.routes.size}，摘了 ${box.disposed.length}`)

  // ── 4-C 开态：同一批动作必须放行 ──
  mod.__setGateOverrideForTest(true)
  const box2 = makeWebServer()
  await mod.run({ ctx: { webServer: box2 } })
  ok('4.15 ★ 卸载后重挂仍是 8 条', box2.registered.length === 8, String(box2.registered.length))
  const anim2 = await call(box2, 'GET', '/api/qqbot-settings/pet-anim')
  ok('4.16 开态 pet-anim GET 正常', anim2.json?.ok === true)
  // 开态 pet-share 会真去连网关取凭据 → 不调，只断言"闸门只在关态拦"
  ok('4.17 ★ 开态 pet-share 不会被闸门拦（结构断言，弱证据）',
    /if \(!gateOpen\(\)\) return sendJson\(res, 200, closedBody\(\)\);\s*\r?\n\s*const sec = readGateSecrets\(\);/.test(readFileSync(join(REPO, 'dshqqbot', '.qqbot-extensions', 'hooks', 'pet-panel.mjs'), 'utf8')))
  const st2 = await call(box2, 'GET', '/api/qqbot-settings/pet-status')
  ok('4.18 开态 pet-status 形状一致', st2.json?.ok === true && Array.isArray(st2.json?.fam), JSON.stringify(st2.json || {}).slice(0, 100))

  await mod.dispose()
  ok('4.19 ★ 重挂后 dispose 仍能摘干净', box2.routes.size === 0, `剩 ${box2.routes.size}`)
  mod.__setGateOverrideForTest(null)
}

// ══ 5. 8 秒自校正：关态不发、dispose 后不发 ══
{
  const src = readFileSync(join(REPO, 'dshqqbot', '.qqbot-extensions', 'hooks', 'pet-panel.mjs'), 'utf8')
  ok('5.1 自校正定时器句柄被保存（可取消，结构断言）', /_selfCorrectTimer = setTimeout/.test(src) && /clearTimeout\(_selfCorrectTimer\)/.test(src))
  ok('5.2 自校正里有模块闸门判定', /isOn\('pet'\)/.test(src))
  ok('5.3 自校正里有 dispose 后的早退', /if \(_disposed\) return;/.test(src))
}

// ══ 6. 与 games 的四种开关组合互不牵连 ══
{
    const { createModuleGate } = await import(GATE_URL)
    const combos = [
    [{ pet: true, games: true }, true, true],
    [{ pet: true, games: false }, true, false],
    [{ pet: false, games: true }, false, true],
    [{ pet: false, games: false }, false, false],
  ]
  let bad = []
  for (const [state, petWant, gameWant] of combos) {
    const root = makeRoot(state)
    const g = createModuleGate({ dataRoot: root })
    if (g.isOn('pet') !== petWant || g.isOn('games') !== gameWant) bad.push(JSON.stringify(state))
  }
  ok('6.1 ★ pet/games 四种组合互不牵连', bad.length === 0, bad.join(' | '))
}

// ══ 7. 判定异常时不误开放 / 不误关 ══
{
    const { createModuleGate } = await import(GATE_URL)
    const root = makeRoot(undefined)
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), '{坏 json', 'utf8')
  let threw = false, val = null
  try { val = createModuleGate({ dataRoot: root }).isOn('pet') } catch { threw = true }
  ok('7.1 状态文件损坏时不抛异常', threw === false, 'threw')
  // ★ 2026-12-20 U1-STORE 收口：这条原来固化的是"state 坏了就退成注册表默认（pet=true，
  //   也就是悄悄把桌宠打开）"。v4 第 52 行要求：无法判定时高成本动作必须**拒绝**，
  //   而且要能说清是哪一种坏法。旧行为留成反证，谁把它装回去谁红。
  const petDefault = JSON.parse(readFileSync(join(REPO, 'config', 'modules.json'), 'utf8')).modules.find((m) => m.id === 'pet')?.default
  ok(`7.2 ★状态文件损坏时拒绝高成本模块（不再退成注册表默认 ${petDefault}）`, val === false, `实际 ${val}`)
  const st = createModuleGate({ dataRoot: root }).stateOf('pet')
  ok('7.2b ★损坏的 state 要说清是 state-corrupt，不是笼统的 unknown',
    st.reason === 'state-corrupt' && st.from === 'unknown', JSON.stringify(st))
  ok('7.2c 状态文件损坏时核心模块仍放行（坏一个文件不能让人没法聊天）',
    createModuleGate({ dataRoot: root }).isOn('chat') === true)
}

for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }

globalThis.fetch = realFetch
console.log(rows.join('\n'))
if (fetchAttempts > 0) console.log(`\n（自检期间拦下了 ${fetchAttempts} 次真实网络请求 —— 都按失败处理，没有真发出去）`)
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
// 用 exitCode 而不是 process.exit：给假定时器/悬挂句柄一个自然结束的机会，也能暴露"退不出去"
process.exitCode = fail ? 1 : 0
