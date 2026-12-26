/**
 * selftest-pet-forms.mjs — 桌宠四形态：端点发现 / 显隐 / 切换 / 偏好落盘 / 路由挂载（离线）
 *
 * 全离线：假 dsh-pet helper（127.0.0.1:12345 + 假 token）+ 假宿主 webServer + 临时目录。
 * 不碰真实桌宠、真实 DSH、不动桌面。
 *
 * 这里守的是 2026-12 实际炸过的几件事（每条都真机复现过才写成用例）：
 *   ① resolveEndpoint() 不带 force 时必须能用
 *      —— 根因：parseHelperEndpoint 里 _ep 为 null 时读 .fileMtime 抛 TypeError，被
 *         catch{return null} 吞掉 ⇒ 只有 resolveEndpoint(true) 成功，插件平时调的全挂。
 *         这就是「本机 pet 启动有问题」的元凶，**以前的夹具只走 force，测不出来**。
 *   ② 全关之后还能重新打开 —— 以前 visibleForms() 把「一只都没配」当失败，
 *      关掉以后 petVisibility() 恒 null，showPet() 永远报「看不到状态」。
 *   ③ 切换失败/关不干净不许报成功；探测不到（无权限）不许冒充默认小蓝。
 *   ④ 偏好只写设置目录，旧安装目录只读一次做迁移（升级/同步副本不吞用户选择）。
 *   ⑤ 宿主换端口/前缀要自己跟上（真实日志里 13762 → 8483 换过两次）。
 *   ⑥ token 被打码时必须明确报 no-auth，不许发一发假请求再假装切好了。
 *   ⑦ pet-panel 的 8 条路由只许挂一次（inject + webServer 两条并行路径曾挂成 16 条），
 *      模块关着不许往宿主新增菜单，卸载后迟到的注入回调不许复活路由。
 */
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions')

let pass = 0, fail = 0
const rows = []
function check(title, cond, seen) {
  if (cond) { pass++; rows.push(`  ✔ ${title}`) }
  else { fail++; rows.push(`  ✘ ${title}  ${JSON.stringify(seen)}`) }
}

const tmp = mkdtempSync(join(tmpdir(), 'qqbot-pet-forms-'))
const home = join(tmp, 'fake-host'), lib = join(tmp, 'lib'), logs = join(tmp, 'logs')
const actualFetch = globalThis.fetch
let post = [], state = {}, failedIds = new Set(), rejectRead = false
const fetchLog = []

// 宿主「哪一只可见」直接代表用户看到的东西；形态无关。
const IDS = ['xiaolan', 'classic', 'de', 'main']
const formOf = (id) => ({ xiaolan: 'xiaolan', classic: 'classic', de: 'de', main: 'muu' }[id])
const shown = () => Object.keys(state).filter((id) => ['both', 'desktop'].includes(state[id]))

function writeHelperLog(port = 12345, prefix = '/dsh-pet-7340') {
  writeFileSync(join(home, 'dsh-pet', 'logs.txt'),
    `[info] boot\n[info] dsh-pet desktop helper started (config: http://127.0.0.1:${port}${prefix}/config)\n`)
}

try {
  for (const d of [home, lib, logs, join(home, 'dsh-pet')]) mkdirSync(d, { recursive: true })
  process.env.DSH_HOME = home
  process.env.QQBOT_ROOT = tmp
  process.env.QQBOT_DATA_ROOT = join(tmp, 'data')
  delete process.env.DSH_PROFILE
  writeHelperLog()
  // token 在宿主日志里；行为和 DSH NEXT 一致（捡得到就用，捡不到就是 no-auth）
  writeFileSync(join(logs, 'harness.log'), 'dsh web: http://127.0.0.1:12345/?token=fake\n')
  for (const name of ['pet-anim.mjs', 'repo-root.mjs'])
    copyFileSync(join(EXT, 'lib', name), join(lib, name))

  globalThis.fetch = async (url, o = {}) => {
    const u = new URL(url)
    fetchLog.push(String(url))
    if (u.port !== '12345') throw Error('自测禁止联网 ' + url)
    if (!u.pathname.startsWith('/dsh-pet-7340/')) throw Error('路由前缀不对 ' + u.pathname)
    const reply = (status, body) => ({ status, ok: status === 200, json: async () => body })
    if (u.searchParams.get('token') !== 'fake') return reply(401, { ok: false, reason: 'bad-token' })
    if (u.pathname.endsWith('/config')) {
      if (rejectRead) return reply(401, { ok: false })
      // 真实 /config 是按条目分区聚合：{ main:{pets:[…]}, xiaolan:{pets:[…]} }
      const part = { xiaolan: {}, classic: {}, de: {}, main: {} }
      for (const [id, display] of Object.entries(state)) part[id].pets = [{ id, display }]
      return reply(200, part)
    }
    if (!u.pathname.endsWith('/pet-display')) throw Error('未预期的调用 ' + u.pathname)
    const { id, display } = JSON.parse(o.body)
    post.push([id, display])
    if (failedIds.has(id)) return reply(200, { ok: false, reason: 'fixture' })
    state[id] = display
    return reply(200, { ok: true })
  }

  // 每个用例都从「刚装好的机器」开始：模块重新 import 一份（查询串区分实例），
  // 设置目录清空 —— 否则上一个用例存下的偏好会被这个用例读回来。
  async function reset(tag, visible = 'xiaolan') {
    post = []; failedIds = new Set(); rejectRead = false
    state = Object.fromEntries(IDS.map((id) => [id, id === visible ? 'desktop' : 'none']))
    fetchLog.length = 0
    writeFileSync(join(lib, '.pet-form.json'),
      JSON.stringify({ form: formOf(visible === 'none' ? 'xiaolan' : visible) }))
    rmSync(join(tmp, 'data'), { recursive: true, force: true })
    return import(pathToFileURL(join(lib, 'pet-anim.mjs')).href + '?fixture=' + tag)
  }

  // ① 端点发现：不带 force 也必须能用（本机 pet 起不来的真实根因）
  {
    const pf = await reset('ep')
    const warm = pf.resolveEndpoint(true)
    let noForceOk = 0
    for (let i = 0; i < 5; i++) if (pf.resolveEndpoint().ok) noForceOk++
    check('不带 force 的端点探测也必须能用（缓存路径不许退化成 no-endpoint）',
      warm.ok && noForceOk === 5, { warm: warm.ok, noForceOk })
    // 宿主换端口后，不带 force 的读法要能跟上（mtime 变了就得重读）
    writeHelperLog(54321, '/dsh-pet-9999')
    const after = pf.resolveEndpoint()
    check('宿主换端口后不带 force 也要跟上', after.ok && after.port === '54321', { port: after.port, reason: after.reason })
    writeHelperLog()
  }

  // ② 关掉再打开（四只都测：muu 的内部 id 叫 main，最容易漏）
  for (const id of ['xiaolan', 'main']) {
    const pf = await reset(id, id)
    const vis0 = await pf.petVisibility()
    if (!vis0)
      throw Error('正对照失败 ' + JSON.stringify({ id, state, ep: pf.resolveEndpoint(true), vis: await pf.petVisibilityDetail() }))
    await pf.currentForm({ force: true })
    const off = await pf.hideAllPets()
    if (!off.ok || shown().length) throw Error('未收起 ' + JSON.stringify({ off, shown: shown() }))
    post = []
    const on = await pf.showPet()
    check(id + ' 关闭后重新开启应真正显示', on.ok && shown().length === 1 && shown()[0] === id,
      { ok: on.ok, post, shown: shown() })
  }

  // ③ 关不干净 / 切不过去 / 无权限，都不许报成功
  {
    const p = await reset(2); failedIds.add('xiaolan')
    const off = await p.hideAllPets()
    check('仍有一只可见不能报告已全部关闭', !off.ok && !p.isHidden(), { ok: off.ok, hidden: p.isHidden(), shown: shown() })
    const p3 = await reset(3); failedIds.add('xiaolan')
    const sw = await p3.switchForm('de')
    check('旧形态关闭失败不可报切换成功', !sw.ok || shown().length === 1, { ok: sw.ok, shown: shown() })
    const p4 = await reset(4, 'none'); rejectRead = true
    const vis = await p4.petVisibility()
    const on = await p4.showPet().catch(() => ({ ok: false }))
    check('无权限读配置不应把默认小蓝当显示成功', vis === null && !on.ok && post.length === 0, { vis, ok: on.ok, post })
  }

  // ④ 偏好落盘：只写设置目录，旧安装目录只读不写
  {
    const p5 = await reset(5)
    await p5.switchForm('de')
    const legacy = JSON.parse(readFileSync(join(lib, '.pet-form.json'), 'utf8'))
    check('切换偏好不应写入安装目录', legacy.form === 'xiaolan', legacy.form)
    const p5b = await reset('5b')
    const sw5b = await p5b.switchForm('de')
    const savedPath = p5b.formPreferencePath()
    const got = p5b.loadFormPreference()
    check('切换偏好应写入设置目录', existsSync(savedPath) && got === 'de',
      { path: savedPath, got, ok: sw5b.ok, preference: sw5b.preference })
    // 存不住时必须如实回报（不许假装存好了）：把设置目录指到一个**普通文件**下面，
    // 让 mkdir 必然失败 —— 这是真机上「数据目录只读/被占」的等价物。
    const p5c = await reset('5c')
    const blocker = join(tmp, 'blocked-parent')
    writeFileSync(blocker, 'not a directory')
    process.env.QQBOT_DATA_ROOT = join(blocker, 'data')
    const sw5c = await p5c.switchForm('de')
    process.env.QQBOT_DATA_ROOT = join(tmp, 'data')
    check('偏好存不住时如实回报而不是假装成功',
      sw5c.ok === true && sw5c.preference && sw5c.preference.ok === false,
      { ok: sw5c.ok, preference: sw5c.preference, shown: shown() })
  }

  // ⑤ 并发切换：后到者赢，且桌上只剩一只
  {
    const p6 = await reset(6)
    const all = await Promise.all([p6.switchForm('de'), p6.switchForm('classic')])
    check('交错切换后只保留最后选择', shown().length === 1 && shown()[0] === 'classic',
      { results: all.map((x) => x.ok), shown: shown() })
  }

  // ⑥ 宿主换端口 / 前缀（带 force 的显式路径）
  {
    const p7 = await reset(7)
    const oldEp = p7.resolveEndpoint(true)
    writeHelperLog(54321, '/dsh-pet-9999')
    const newEp = p7.resolveEndpoint(true)
    check('宿主换端口后端点应跟着换',
      oldEp.ok && oldEp.port === '12345' && newEp.ok && newEp.port === '54321' && newEp.prefix === '/dsh-pet-9999',
      { old: oldEp.port, next: newEp.port, prefix: newEp.prefix })
    writeHelperLog()
  }

  // ⑦ token 打码 → no-auth，不许假装切好
  {
    const p8 = await reset(8)
    writeFileSync(join(logs, 'harness.log'), 'dsh web: http://127.0.0.1:12345/?token=****\n')
    const ep8 = p8.resolveEndpoint(true)
    const sw8 = await p8.switchForm('de')
    check('token 打码应明确报 no-auth 而非假成功',
      ep8.ok && ep8.authSource === 'none' && !sw8.ok && sw8.reason === 'no-auth',
      { authSource: ep8.authSource, reason: sw8.reason })
    writeFileSync(join(logs, 'harness.log'), 'dsh web: http://127.0.0.1:12345/?token=fake\n')
  }

  // ⑧ pet-panel：路由只挂一次 / 关模块不新增菜单 / 卸载后迟到的 inject 不复活路由
  {
    const panel = await import(pathToFileURL(join(EXT, 'hooks', 'pet-panel.mjs')).href)
    const originalTimeout = globalThis.setTimeout, originalClear = globalThis.clearTimeout
    const routes = new Map(), pending = new Map()
    let count = 0, menu = 0, injectCb
    globalThis.fetch = async (url) => {
      if (new URL(url).pathname.endsWith('/menu/item')) menu++
      return { status: 200, json: async () => ({ ok: true }) }
    }
    const host = {
      webServer: {
        register(r) {
          count++; routes.set(r.path, r.handler)
          return () => routes.delete(r.path)
        },
      },
      // 真实宿主两条路径都会命中：inject 回调里给的是 serverCtx（= ctx 本身）
      inject(_, f) { injectCb = f; f(host) },
    }
    try {
      globalThis.setTimeout = (cb) => { const k = {}; pending.set(k, cb); return k }
      globalThis.clearTimeout = (k) => pending.delete(k)
      panel.__setGateOverrideForTest(false) // 桌宠模块关着
      await panel.run({ ctx: host, dataRoot: tmp })
      await new Promise((r) => setImmediate(r))
      if (!routes.size) throw Error('未挂载测试路由')
      check('同一宿主每条路由只注册一次', count === routes.size, [count, routes.size])
      check('模块关闭不向宿主新增菜单', menu === 0, menu)
      await panel.dispose()
      if (routes.size) throw Error('dispose 后路由未清空')
      injectCb(host)
      check('卸载后迟到的注入回调不应复活路由', routes.size === 0, routes.size)
    } finally {
      await panel.dispose()
      panel.__setGateOverrideForTest(null)
      globalThis.setTimeout = originalTimeout
      globalThis.clearTimeout = originalClear
    }
  }
} catch (e) {
  fail++
  rows.push(`  ✘ 夹具异常终止：${String((e && e.stack) || e).split('\n').slice(0, 4).join(' | ')}`)
} finally {
  globalThis.fetch = actualFetch
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清不掉不影响结论 */ }
}

console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exitCode = fail ? 1 : 0
