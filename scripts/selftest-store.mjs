/**
 * scripts/selftest-store.mjs — U1-STORE 设置保存与运行时消费分层自检
 *
 * 依据 v4 第 51-55 行。本条专治六类事故：
 *   E1 注册表读不到/找不到模块 → module-gate 返回 enabled=true/from=unknown（**fail-open**）
 *      临时根 video=false + 显式缺失注册表 → 竟然放行。高成本/外发动作必须拒绝并解释。
 *   E2 parseEnabled 把 null / 漏传 / 2 / 乱码 都当成关闭 → 应该 400 且原文件逐字节不变
 *   E3 两个 POST 用 NSQ(...)（无 ns 兜底）而不是 __qqNsOf(req)（回落 NS）→ 账号错位
 *   E4 写失败 / 回读不一致时 enabled 字段给的是 !want（意图）而不是磁盘真实值
 *   E5 配置文件分支用 writeFileSync 直写，非原子；读失败会退成空对象覆盖其他字段
 *   E6 错误信息直传含绝对路径的异常
 *
 * 全程在临时根跑；真实配置只做只读对照。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, renameSync, unlinkSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = dirname(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const GATE = join(REPO, 'dshqqbot', '.qqbot-extensions', 'lib', 'module-gate.mjs')

let pass = 0, fail = 0
const rows = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

const roots = []
function mkRoot() {
  const r = mkdtempSync(join(tmpdir(), 'u1store-'))
  roots.push(r)
  mkdirSync(join(r, '.qqbot'), { recursive: true })
  mkdirSync(join(r, 'config'), { recursive: true })
  mkdirSync(join(r, '.qqbot-extensions'), { recursive: true })
  return r
}

console.log('U1-STORE 设置保存与运行时消费分层自检\n')

const { createModuleGate, readRegistry, moduleStateOf } = await import(
  `file://${GATE.replace(/\\/g, '/')}`
)

// ══ 1. 注册表缺失 / 损坏 / 拼错 ID：高成本动作必须拒绝 ══
{
  // 1.1 显式 registryPath 指向不存在的文件（v4 明确要求测这条）
  const r = mkRoot()
  const g = createModuleGate({ dataRoot: r, registryPath: join(r, 'config', 'modules.json') })
  const s = g.stateOf('video')
  ok('1.1 ★ 注册表缺失时 video 不再无条件放行（fail-open 必须收掉）',
    s.enabled === false || s.from === 'unknown-fail-closed' || s.reason === 'registry-missing',
    JSON.stringify(s))
  ok('1.2 ★ 注册表缺失时 video 的判定给得出原因（不能只是 false 一声不吭）',
    typeof s.reason === 'string' && s.reason.length > 0, JSON.stringify(s))
  ok('1.3 ★ 注册表缺失时 isOn("video") 为假（高成本动作拒绝）', g.isOn('video') === false)
  ok('1.4 ★ 注册表缺失时基础聊天不受牵连（chat 放行）', g.isOn('chat') === true)
  ok('1.5 ★ 注册表缺失时的拒绝话术是可读的、且不含本机绝对路径',
    (() => {
      const msg = g.message('video')
      return typeof msg === 'string' && msg.length > 0 && !/[A-Za-z]:\\/.test(msg) && !msg.includes('/tmp/')
    })(), g.message('video'))
}

{
  // 1.6 注册表是非法 JSON
  const r = mkRoot()
  writeFileSync(join(r, 'config', 'modules.json'), '{ 这不是 JSON ', 'utf8')
  const g = createModuleGate({ dataRoot: r })
  const s = g.stateOf('video')
  ok('1.6 ★ 注册表损坏（非法 JSON）时高成本动作拒绝', g.isOn('video') === false, JSON.stringify(s))
  ok('1.7 ★ 注册表损坏时仍能解释原因', typeof s.reason === 'string' && s.reason.length > 0, JSON.stringify(s))
  ok('1.8 ★ 注册表损坏不影响基础聊天', g.isOn('chat') === true)
}

{
  // 1.9 拼错 ID（注册表好着，只是没有这个模块）
  const r = mkRoot()
  cpSync(join(REPO, 'config', 'modules.json'), join(r, 'config', 'modules.json'))
  const g = createModuleGate({ dataRoot: r })
  const s = g.stateOf('vidoe')   // 手滑拼错
  ok('1.9 ★ 拼错模块 id 不再返回 enabled=true', s.enabled === false, JSON.stringify(s))
  ok('1.10 ★ 拼错 id 与注册表缺失的 reason 不同（能区分两种故障）',
    s.reason === 'unknown-module' && s.reason !== 'registry-missing', JSON.stringify(s))
  ok('1.11 ★ 拼错 id 时给出 reason=unknown-module', s.reason === 'unknown-module', JSON.stringify(s))
  ok('1.12 拼错 id 时 isOn 为假', g.isOn('vidoe') === false)
}

{
  // 1.13 仅 caps.dataRoot 可用（没有 registryPath，注册表在 dataRoot/config 下）
  const r = mkRoot()
  cpSync(join(REPO, 'config', 'modules.json'), join(r, 'config', 'modules.json'))
  const g = createModuleGate({ dataRoot: r })
  ok('1.13 只给 dataRoot 时能从 {dataRoot}/config/modules.json 读到注册表', g.isOn('video') === true)
  ok('1.14 只给 dataRoot 时仍能识别被关掉的模块', (() => {
    writeFileSync(join(r, '.qqbot', 'modules.state.json'), JSON.stringify({ video: false }), 'utf8')
    return g.isOn('video') === false
  })())

  // 1.15 独立 npm 安装：dataRoot 指向一个完全无关的目录，隔壁不该被误读。
  //   ★ 2026-12-24 改判据：原来写成「dataRoot 下没清单 ⇒ 不许回落仓库」，
  //     但真机 dataRoot 是 %APPDATA%\dsh-desktop\harness，它和上一级本来就都没有清单，
  //     仓库清单是代码自带的一部分 —— 照字面就等于"所有模块永远无法启用"。
  //     "独立安装"的真正含义是：**代码所在位置**认不出仓库清单（<包>/.qqbot-extensions/lib
  //     的上面没有 config/modules.json），那时才必须拒绝，不许去读隔壁无关的注册表。
  //     这里两种情形都验：
  //       a) dataRoot 无清单 → 仍能从代码自带的仓库清单读到（真机情形）
  //       b) 显式 dataRoot 下有一份坏清单 → 当场报错，不许拿仓库那份顶掉（见 1.6/1.16）
  const lonely = mkRoot()
  const g2 = createModuleGate({ dataRoot: lonely })
  ok('1.15 ★ dataRoot 下没清单时，回落到代码自带的仓库清单（真机上就必须这样）',
    g2.isOn('video') === true, JSON.stringify(g2.stateOf('video')))
  // 真的独立安装：把闸门代码"搬"到没有仓库结构的临时目录去，那里必须拒绝
  const isolated = join(lonely, 'node_modules', 'some-pkg', '.qqbot-extensions', 'lib')
  mkdirSync(isolated, { recursive: true })
  writeFileSync(join(isolated, 'module-gate.mjs'),
    readFileSync(join(REPO, 'dshqqbot', '.qqbot-extensions', 'lib', 'module-gate.mjs'), 'utf8'), 'utf8')
  const isoMod = await import(pathToFileURL(join(isolated, 'module-gate.mjs')).href)
  const gIso = isoMod.createModuleGate({ dataRoot: lonely })
  ok('1.15b ★ 代码不在仓库结构里（独立安装）时拒绝而不是瞎回落',
    gIso.isOn('video') === false, JSON.stringify(gIso.stateOf('video')))
}

{
  // 1.16 冲突版本：注册表 version 不认识的未来版本
  const r = mkRoot()
  const reg = JSON.parse(readFileSync(join(REPO, 'config', 'modules.json'), 'utf8'))
  reg.version = 999
  writeFileSync(join(r, 'config', 'modules.json'), JSON.stringify(reg), 'utf8')
  const g = createModuleGate({ dataRoot: r })
  const s = g.stateOf('video')
  ok('1.16 ★ 注册表版本不认识（version=999）时高成本动作拒绝而不是放行',
    g.isOn('video') === false, JSON.stringify(s))
  ok('1.17 ★ 版本冲突时给出 reason 说明（version 不被支持）',
    typeof s.reason === 'string' && /version/i.test(s.reason), JSON.stringify(s))
}

{
  // 1.18 一条路径异常 ≠ 全盘锁死：注册表缺失只影响"无法判定的模块"
  const r = mkRoot()
  const g = createModuleGate({ dataRoot: r })
  const sNoReg = g.stateOf('video')
  ok('1.18 ★ dataRoot 无清单时 chat 仍放行（基础聊天不受牵连）', g.isOn('chat') === true)
  ok('1.19 ★ dataRoot 无清单时 memory 也放行（核心模块是在代码里写死 default 的）', g.isOn('memory') === true)
  // ★ 1.20 原写「注册表缺失时 video 拒绝」。真机 dataRoot 下本来就没清单（仓库清单是代码自带的），
  //   照字面等于 video 永远关着。真正要守的是：**坏掉/读不到**时不能把高成本模块放行——
  //   这条已由 1.1/1.6/1.16 各自覆盖；这里改成断言"无清单时能给出可解释的来源"，不误伤正常部署。
  ok('1.20 ★ dataRoot 无清单时的判定有明确来源（不是一声不吭放行）',
    typeof sNoReg.from === 'string' && sNoReg.from.length > 0,
    JSON.stringify(sNoReg))
  ok('1.21 ★ 注册表缺失时 bili 拒绝（外发）', g.isOn('bili') === false)
  ok('1.22 ★ 注册表缺失时 live 拒绝（外发）', g.isOn('live') === false)
  ok('1.23 ★ 注册表缺失时 interview 拒绝', g.isOn('interview') === false)
}

// ══ 2. "最后有效配置"：坏掉一条路径时不能把已保存的关闭状态丢掉 ══
{
  const r = mkRoot()
  cpSync(join(REPO, 'config', 'modules.json'), join(r, 'config', 'modules.json'))
  // 先正常关掉 video
  writeFileSync(join(r, '.qqbot', 'modules.state.json'), JSON.stringify({ video: false }), 'utf8')
  const g = createModuleGate({ dataRoot: r })
  ok('2.1 正常路径：video 关着', g.isOn('video') === false)

  // 再把 state 文件写坏
  writeFileSync(join(r, '.qqbot', 'modules.state.json'), '{ 坏了', 'utf8')
  const g2 = createModuleGate({ dataRoot: r })
  ok('2.2 ★ state 文件损坏时 video 仍然关着（保留明确关闭，不能悄悄弹开）',
    g2.isOn('video') === false, JSON.stringify(g2.stateOf('video')))
  ok('2.3 ★ state 文件损坏时给出 reason', (() => {
    const s = g2.stateOf('video')
    return typeof s.reason === 'string' && s.reason.length > 0
  })(), JSON.stringify(g2.stateOf('video')))

  // 恢复后能读到原值
  writeFileSync(join(r, '.qqbot', 'modules.state.json'), JSON.stringify({ video: false }), 'utf8')
  ok('2.4 修好 state 文件后判定恢复', createModuleGate({ dataRoot: r }).isOn('video') === false)
}

// ══ 3. 有 config 的模块：读失败不能退成空对象再覆盖其他字段 ══
{
  const r = mkRoot()
  cpSync(join(REPO, 'config', 'modules.json'), join(r, 'config', 'modules.json'))
  const cfg = join(r, '.qqbot-extensions', 'draw-config.json')
  writeFileSync(cfg, JSON.stringify({ enabled: false, privacy: 'strict', steps: 20 }), 'utf8')
  const g = createModuleGate({ dataRoot: r })
  ok('3.1 draw 关着（来自扩展配置）', g.isOn('draw') === false)

  writeFileSync(cfg, '{ 坏了', 'utf8')
  const g2 = createModuleGate({ dataRoot: r })
  ok('3.2 ★ 扩展配置损坏时 draw 仍保持关闭（保留明确关闭）',
    g2.isOn('draw') === false, JSON.stringify(g2.stateOf('draw')))
  ok('3.3 ★ 扩展配置损坏时给出 reason', typeof g2.stateOf('draw').reason === 'string',
    JSON.stringify(g2.stateOf('draw')))
}

// ══ 4. 真实仓库注册表只读对照（可选诊断，不参与放行结论） ══
{
  const reg = readRegistry({ registryPath: join(REPO, 'config', 'modules.json') })
  ok('4.1 真实注册表可读（只读对照）', !!reg && Array.isArray(reg.modules) && reg.modules.length >= 15,
    `modules=${reg?.modules?.length}`)
  ok('4.2 真实注册表 version=2 被认识', Number(reg?.version) === 2, `version=${reg?.version}`)
  // 真实仓库下 video 应当是开的（除非用户手动关了）+ 能说清来源
  const s = moduleStateOf('video', { registryPath: join(REPO, 'config', 'modules.json') })
  ok('4.3 真实配置下 video 的判定带得出 from/file（供 UI 显示来源）',
    typeof s.from === 'string' && s.from !== 'unknown', JSON.stringify(s))
}

// ══ 5. 两个 POST 路由：非法输入 400 且原文件逐字节不变 ══
//    把 settings-host.js 里两个 POST 的处理器体**原样**取出来跑（花括号配对，不复制算法）。
function extractFn(src, header) {
  const i = src.indexOf(header)
  if (i < 0) return null
  // ★ 参数里若有解构（`f({a})`/`f([a])`），从函数头盲找 `{` 会把参数里的 `{` 当成函数体开头，
  //   只抽到函数头就配平结束 —— 抽出来的东西编译不过或语义残缺，测试会假绿。
  //   这里不静默兜底：直接 null，让上面的"函数都还在"断言打红，逼人先修抽取器。
  const paren = header.indexOf('(')
  if (paren >= 0) {
    const params = header.slice(paren + 1, header.lastIndexOf(')'))
    if (/[{[]/.test(params)) return null
  }
  let depth = 0, end = -1, started = false
  for (let k = i; k < src.length; k++) {
    const c = src[k]
    if (c === '{') { depth++; started = true }
    else if (c === '}' && started) { depth--; if (depth === 0) { end = k + 1; break } }
  }
  return end > i ? src.slice(i, end) : null
}

/**
 * 从 settings-host.js 抠出：parseEnabled / writeModulesState / readModulesState /
 * moduleStateOf / readExtCfg / featurePath 以及两个 POST 的 handler 体，
 * 用假的 req/res/根目录装配起来真跑。
 */
const HOST = readFileSync(join(REPO, 'settings-host.js'), 'utf8')
const hostParts = {}
for (const h of [
  'function parseEnabled(v) {',
  'function writeModulesState(root, obj) {',
  'function readModulesStateDetailed(root) {',
  'function moduleStateOf(root, m, st, stCorrupt) {',
  'function readExtCfgDetailed(p) {',
  'function readExtCfg(p) {',
  'function featurePath(root, file) {',
  'function saneErrorCode(e, fallback) {',
]) hostParts[h] = extractFn(HOST, h)

const missing = Object.entries(hostParts).filter(([, v]) => !v).map(([k]) => k)
ok('5.0 settings-host 里的 8 个关键函数都还在（改名/删了要立刻知道）', missing.length === 0, missing.join(','))

/**
 * 装配一个可跑的 host 沙盒。root/registry 都指向临时根。
 * opts.failWrite   —— 让写入抛错
 * opts.corruptRead —— 让回读返回坏数据
 * opts.ns          —— 请求 URL 上的 ?ns=
 */
function makeHost(root, opts = {}) {
  const fns = hostParts
  const body = `
    const { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync } = arguments[0].fs
    const { join, dirname } = arguments[0].path
    const ROOT = arguments[0].root
    const CFG = arguments[0].cfg
    const lastModulesStateError = { v: '' }
    const INVALID_ENABLED = Symbol('invalid-enabled')
    const MR_CORE_SAFE = new Set(['chat','memory','localLlm'])
    function __repoRoot(){ return ROOT }
    function modulesFile(){ return join(ROOT,'config','modules.json') }
    function modulesStateFile(r){ return r ? join(r,'.qqbot','modules.state.json') : '' }
    ${fns['function saneErrorCode(e, fallback) {']}
    ${fns['function readExtCfgDetailed(p) {']}
    ${fns['function readExtCfg(p) {']}
    ${fns['function featurePath(root, file) {']}
    ${fns['function parseEnabled(v) {']}
    ${fns['function writeModulesState(root, obj) {']}
    ${fns['function readModulesStateDetailed(root) {']}
    function readModulesState(root){ return readModulesStateDetailed(root).value }
    ${fns['function moduleStateOf(root, m, st, stCorrupt) {']}
    function readModulesRegistry(){
      const j = JSON.parse(readFileSync(modulesFile(),'utf8'))
      const ext = ['wechat','xtc']
      return { version: Number(j.version)||1, groups: j.groups||[], modules: j.modules.map(m=>({
        ...m, default: m.default === true || m.default === undefined,
        managed: ext.includes(m.id) ? 'external' : 'internal',
        toggleable: !ext.includes(m.id) && m.toggleable !== false,
      })) }
    }
    const NS = arguments[0].ns
    const NSQ = (u) => (u.searchParams.get('ns') || '').trim() || undefined
    const __qqNsOf = (req) => { try { return new URL(req.url ?? '/', 'http://x').searchParams.get('ns') || NS } catch { return NS } }
    function nsBot(ns){ return { ns: ns === undefined ? '(undefined)' : ns } }
    function resolveMemoryRoot(bot){ return ROOT }
    function writeJson(res, code, obj){ res.code = code; res.json = obj }
    function readJsonBody(req){ return Promise.resolve(req.__body) }
    return { parseEnabled, moduleStateOf, writeModulesState, readModulesState,
             readModulesStateDetailed, readExtCfg, readExtCfgDetailed, featurePath,
             saneErrorCode, NSQ, __qqNsOf, INVALID_ENABLED,
             applyModuleSwitch: null }
  `
  const factory = new Function(body)
  return factory({
    fs: {
      readFileSync: opts.failWrite ? readFileSync : readFileSync,
      writeFileSync: opts.failWrite
        ? () => { throw new Error('EPERM: operation not permitted, open \'F:\\qqbot\\secrets\\x.json\'') }
        : writeFileSync,
      mkdirSync, existsSync,
      renameSync: opts.failRename ? () => { throw new Error('EBUSY: resource busy') } : renameSync,
      unlinkSync,
    },
    path: { join, dirname }, root, cfg: opts.cfg || {}, ns: opts.ns,
  })
}

console.log('\n── POST 路由：非法输入 400 且原文件逐字节不变 ──')

{
  // v4 第 53 行：null / 漏传 / 2 / 乱码 是**非法值**，必须 400，不能当成"关"
  const h = makeHost(mkRoot())
  const show = (v) => (v === h.INVALID_ENABLED ? 'INVALID' : String(v))
  const bad = [[null], [undefined], [2], [-1], ['nonsense'], ['maybe'], [{}], [[]], ['']]
  const seen = bad.map(([v]) => `${JSON.stringify(v) ?? 'undefined'}→${show(h.parseEnabled(v))}`)
  const good = [[true, true], [false, false], ['true', true], ['false', false], ['TRUE', true], ['Off', false], [1, true], [0, false], ['on', true], ['off', false], ['yes', true], ['no', false]]
  const goodBad = good.filter(([i, w]) => h.parseEnabled(i) !== w).map(([i, w]) => `${JSON.stringify(i)} 应为 ${w} 实际 ${show(h.parseEnabled(i))}`)
  ok('5.1 合法布尔写法仍被认（true/false/"true"/"TRUE"/1/0/on/off/yes/no）', goodBad.length === 0, goodBad.join('; '))
  ok('5.2 ★ parseEnabled 对非法值给"非法"哨兵而不是 false（不再静默当关）',
    bad.every(([v]) => h.parseEnabled(v) === h.INVALID_ENABLED), seen.join(' '))
  ok('5.3 ★ parseEnabled 能区分"明确关"和"非法"', h.parseEnabled(null) !== h.parseEnabled(false),
    `null→${show(h.parseEnabled(null))} false→${show(h.parseEnabled(false))}`)
  ok('5.4 哨兵是 Symbol，不会被误当成 falsy 落进 `if (!want)` 分支',
    typeof h.INVALID_ENABLED === 'symbol' && h.parseEnabled('zzz') !== false, String(typeof h.INVALID_ENABLED))
}

console.log('\n── ns 链路：两个 POST 必须和别的路由一样回落 NS ──')
{
  const r = mkRoot()
  cpSync(join(REPO, 'config', 'modules.json'), join(r, 'config', 'modules.json'))
  const h1 = makeHost(r, { ns: 'botA' })
  const h2 = makeHost(r, { ns: 'botA' })
  // 请求不带 ?ns= 时：__qqNsOf 回落 NS(botA)，NSQ 给 undefined
  const reqNoNs = { url: '/api/qqbot-settings/modules', __body: {} }
  ok('5.5 __qqNsOf 在无 ?ns= 时回落 NS', h1.__qqNsOf(reqNoNs) === 'botA', String(h1.__qqNsOf(reqNoNs)))
  ok('5.6 ★ NSQ 在无 ?ns= 时给的是 undefined（两个 POST 用的就是它 → 账号会错位）',
    h2.NSQ(new URL(reqNoNs.url, 'http://x')) === undefined, String(h2.NSQ(new URL(reqNoNs.url, 'http://x'))))
  // 带 ?ns= 时两者一致
  const withNs = { url: '/api/qqbot-settings/modules?ns=botB' }
  ok('5.7 带 ?ns= 时两者一致', h1.__qqNsOf(withNs) === 'botB' && h2.NSQ(new URL(withNs.url, 'http://x')) === 'botB')
}

console.log('\n── 原子写与"读失败不得覆盖其他字段" ──')
{
  const r = mkRoot()
  const cfgp = join(r, '.qqbot-extensions', 'draw-config.json')
  writeFileSync(cfgp, JSON.stringify({ enabled: false, privacy: 'strict', steps: 20, seed: 7 }), 'utf8')
  const h = makeHost(r)
  // 模拟"读失败"：文件坏了，readExtCfg 会返回空对象 —— 此时绝不能把 privacy/steps/seed 覆盖没
  writeFileSync(cfgp, '{ 坏了', 'utf8')
  const cur = h.readExtCfg(cfgp)
  ok('5.8 readExtCfg 对坏文件返回空对象（现状）', typeof cur === 'object' && cur !== null, JSON.stringify(cur))
  ok('5.9 ★ 坏配置下 readExtCfg 要能告诉调用方"我读失败了"，不能装作是空配置',
    cur.__readError === true || cur.__corrupt === true || Object.keys(cur).length > 0,
    JSON.stringify(cur))
}

// ══ 6. 真驱动两个 POST 路由 ══
//    v4 第 55 行点名原第 22 条「查源码结构」不算证据 —— 这里把 applyModuleSwitch
//    连同它依赖的整串函数装进沙盒，用假 req/res 真的发请求，断言状态码与落盘字节。
console.log('\n── 真驱动两个 POST：非法值 400 / 原文件不变 / 写失败 / 回读错 / 竞争写 ──')

const SWITCH_FNS = [
  'async function applyModuleSwitch(req, res, body, idKey) {',
]
const switchSrc = SWITCH_FNS.map((h) => extractFn(HOST, h))
ok('6.0 settings-host 里有统一的 applyModuleSwitch（两个 POST 共用一份实现）',
  !!switchSrc[0], switchSrc[0] ? 'ok' : '两个路由还在各写一份 → 会再次漂移')

/** 造一个真的能跑 applyModuleSwitch 的沙盒 */
function makeRouter(root, opts = {}) {
  const body = `
    const { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync, basename } = arguments[0].fs
    const { join, dirname } = arguments[0].path
    const ROOT = arguments[0].root
    let lastModulesStateError = ''
    const INVALID_ENABLED = Symbol('invalid-enabled')
    const MR_CORE_SAFE = new Set(['chat','memory','localLlm'])
    let regOverride = arguments[0].regOverride
    function __repoRoot(){ return ROOT }
    function modulesFile(){ return join(ROOT,'config','modules.json') }
    function modulesStateFile(r){ return r ? join(r,'.qqbot','modules.state.json') : '' }
    ${hostParts['function saneErrorCode(e, fallback) {']}
    ${hostParts['function readExtCfgDetailed(p) {']}
    ${hostParts['function readExtCfg(p) {']}
    ${hostParts['function featurePath(root, file) {']}
    ${hostParts['function parseEnabled(v) {']}
    ${hostParts['function writeModulesState(root, obj) {']}
    ${hostParts['function readModulesStateDetailed(root) {']}
    function readModulesState(root){ return readModulesStateDetailed(root).value }
    ${hostParts['function moduleStateOf(root, m, st, stCorrupt) {']}
    function readModulesRegistry(){
      if (regOverride === 'corrupt') throw new Error("Unexpected token in JSON at position 0 (F:\\\\qqbot\\\\config\\\\modules.json)")
      const j = JSON.parse(readFileSync(modulesFile(),'utf8'))
      const ext = ['wechat','xtc']
      return { version: Number(j.version)||1, groups: j.groups||[], modules: j.modules.map(m=>({
        ...m, default: m.default === true || m.default === undefined,
        managed: ext.includes(m.id) ? 'external' : 'internal',
        toggleable: !ext.includes(m.id) && m.toggleable !== false,
      })) }
    }
    const NS = arguments[0].ns
    // ★ 两个解析器必须能被分别观察到，否则"POST 用了哪个"根本测不出来
    //   （v44 踩过：两者共写 lastBot → 变异回 NSQ 也照样绿，断言没有鉴别力）
    let lastBot = null, viaNsq = 0
    const NSQ = (u) => { viaNsq++; return (u.searchParams.get('ns') || '').trim() || undefined }
    const __qqNsOf = (req) => { try { return new URL(req.url ?? '/', 'http://x').searchParams.get('ns') || NS } catch { return NS } }
    function nsBot(ns){ lastBot = { ns: ns === undefined ? '(undefined)' : ns }; return lastBot }
    function resolveMemoryRoot(bot){ return ROOT }
    function writeJson(res, code, obj){ res.code = code; res.json = obj }
    function readJsonBody(req){ return Promise.resolve(req.__body) }
    function __lastBot(){ return lastBot }
    function __viaNsq(){ return viaNsq }
    ${switchSrc[0] || ''}
    return { applyModuleSwitch, parseEnabled, moduleStateOf, readModulesState, readExtCfg,
             saneErrorCode, INVALID_ENABLED, NSQ, __lastBot, __viaNsq }
  `
  const factory = new Function(body)
  return factory({
    fs: {
      readFileSync, mkdirSync, existsSync, renameSync, unlinkSync, basename: (p) => String(p).split(/[\\/]/).pop(),
      writeFileSync: opts.failWrite
        ? () => { const e = new Error("EPERM: operation not permitted, open 'F:\\\\qqbot\\\\.qqbot-extensions\\\\draw-config.json'"); e.code = 'EPERM'; throw e }
        : writeFileSync,
      // ★ 只让 rename 失败：非原子实现根本不调 rename，
      //   于是"降到非原子写"这个变异会被这里抓出来（否则 failWrite 只挡 write，
      //   变异体直接 writeFileSync 到目标就能成功 → 断言失去鉴别力）。
      renameSync: opts.failRename
        ? () => { const e = new Error("EACCES: permission denied, rename 'F:\\\\qqbot\\\\.qqbot\\\\modules.state.json.1.2.tmp' -> 'F:\\\\qqbot\\\\.qqbot\\\\modules.state.json'"); e.code = 'EACCES'; throw e }
        : renameSync,
    },
    path: { join, dirname }, root, ns: opts.ns, regOverride: opts.regOverride,
  })
}

const reqOf = (url, body) => ({ url, __body: body, headers: {} })

/** 拷一份真实注册表到临时根，让沙盒读得到真模块（draw 有 config，video 没有） */
function rootWithRegistry() {
  const r = mkRoot()
  writeFileSync(join(r, 'config', 'modules.json'), readFileSync(join(REPO, 'config', 'modules.json')), 'utf8')
  return r
}

// 6.1 ★ 非法值：400 且原文件逐字节不变（两个路由都要）
for (const [label, idKey] of [['/modules 用 id', 'id'], ['/features 用 key', 'key']]) {
  const r = rootWithRegistry()
  const stp = join(r, '.qqbot', 'modules.state.json')
  writeFileSync(stp, JSON.stringify({ video: true, pet: false, games: true }, null, 2), 'utf8')
  const before = readFileSync(stp)
  const hr = makeRouter(r)
  const results = []
  for (const bad of [null, undefined, 2, 'nonsense', '']) {
    const res = {}
    await hr.applyModuleSwitch(reqOf('/api/qqbot-settings/modules', { [idKey]: 'video', enabled: bad }), res, { [idKey]: 'video', enabled: bad }, idKey)
    results.push(`${JSON.stringify(bad) ?? 'undefined'}→${res.code}`)
  }
  const after = readFileSync(stp)
  ok(`6.1 [${label}] ★ 非法 enabled 全部 400`, results.every((x) => x.endsWith('→400')), results.join(' '))
  ok(`6.2 [${label}] ★ 非法 enabled 时 modules.state.json 逐字节不变`, Buffer.compare(before, after) === 0,
    `before=${before.length}B after=${after.length}B`)
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', { [idKey]: 'video', enabled: null }), res, { [idKey]: 'video', enabled: null }, idKey)
  ok(`6.3 [${label}] ★ 非法值时回的是 invalid-enabled 码而不是 enabled:!want`,
    res.json.code === 'invalid-enabled' && !('enabled' in res.json), JSON.stringify(res.json))
}

// 6.4 ★ 合法值真写进去，且回的是磁盘回读值
{
  const r = rootWithRegistry()
  const stp = join(r, '.qqbot', 'modules.state.json')
  writeFileSync(stp, JSON.stringify({ video: true, pet: false, games: true }, null, 2), 'utf8')
  const hr = makeRouter(r)
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'video', enabled: 'off' }, 'id')
  const disk = JSON.parse(readFileSync(stp, 'utf8'))
  ok('6.4 合法值"off"写成 false 并回 200', res.code === 200 && res.json.ok === true && disk.video === false,
    `code=${res.code} disk.video=${disk.video}`)
  ok('6.5 ★ 写 video 时不碰别的模块（pet/games 保持原值）', disk.pet === false && disk.games === true, JSON.stringify(disk))
  ok('6.6 回的是磁盘回读的 enabled（不是入参）', res.json.enabled === false && res.json.source === 'state', JSON.stringify(res.json))
}

// 6.7 ★ state 文件坏了：必须拒绝，不许整份覆盖把别人的开关抹掉
{
  const r = rootWithRegistry()
  const stp = join(r, '.qqbot', 'modules.state.json')
  writeFileSync(stp, '{ 这是坏的 JSON', 'utf8')
  const before = readFileSync(stp)
  const hr = makeRouter(r)
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'video', enabled: false }, 'id')
  const after = readFileSync(stp)
  ok('6.7 ★ state 文件损坏时拒绝写入（不回 200）', res.code === 500 && res.json.ok === false, JSON.stringify(res.json))
  ok('6.8 ★ state 文件损坏时原文件逐字节不变（没被空对象覆盖）', Buffer.compare(before, after) === 0)
  ok('6.9 损坏时的错误码是 state-corrupt', res.json.code === 'state-corrupt', String(res.json.code))
}

// 6.10 ★ 写失败（EPERM）：500 + 脱敏码 + 回磁盘真实值 + 保留旧值
{
  // ★ 用 failRename 而不是 failWrite：非原子实现的旧版根本不调 rename，
  //   只有卡在 rename 上才能同时证明"确实是 tmp+rename 原子替换"和"失败时旧值完好"。
  const r = rootWithRegistry()
  const stp = join(r, '.qqbot', 'modules.state.json')
  // ★ 磁盘上必须是 true、请求写 false：这样"磁盘真实值 true"与"!want = true"仍然相同……
  //   所以再补一组反方向（磁盘 true、写 true、但 rename 失败 → 磁盘仍是 true，!want=false 才能分辨）。
  //   两条一起才真正锁住"回的是磁盘值，不是入参取反"。
  writeFileSync(stp, JSON.stringify({ video: false }, null, 2), 'utf8')
  const before = readFileSync(stp)
  const hr = makeRouter(r, { failRename: true })
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'video', enabled: true }, 'id')
  ok('6.10 ★ 写失败时 500 而不是假装成功', res.code === 500 && res.json.ok === false, JSON.stringify(res.json))
  // 磁盘 false、请求 true → 磁盘真实值 false，而 !want 也等于 false —— 这一条分不开，仅作基础检查
  ok('6.11 写失败时返回里带 enabled 且是布尔', typeof res.json.enabled === 'boolean', String(res.json.enabled))
  // ★ 反方向：磁盘 true、请求 true → 磁盘真实值 true，而旧的 enabled:!want 会给 false
  writeFileSync(stp, JSON.stringify({ video: true }, null, 2), 'utf8')
  const resA = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), resA, { id: 'video', enabled: true }, 'id')
  ok('6.11b ★ 写失败时必须回磁盘真实值 true，而不是入参取反的 false',
    resA.code === 500 && resA.json.enabled === true, `code=${resA.code} enabled=${String(resA.json.enabled)}`)
  writeFileSync(stp, JSON.stringify({ video: false }, null, 2), 'utf8')
  ok('6.12 ★ 写失败时旧值保留', Buffer.compare(before, readFileSync(stp)) === 0)
  ok('6.13 ★ 错误码脱敏：不含盘符/绝对路径', /^[A-Z_]+$/.test(String(res.json.code)) && !/[:\\]/.test(String(res.json.code)), String(res.json.code))
  ok('6.14 ★ 错误文案里不出现 F:\\ 这类本机绝对路径', !/F:\\|qqbot\\|\.tmp/.test(String(res.json.error || '')), String(res.json.error))
}

// 6.15 ★ 扩展配置文件写：坏配置不覆盖其他字段；正常写保留其他字段
{
  const r = rootWithRegistry()
  const cfgp = join(r, '.qqbot-extensions', 'draw-config.json')
  writeFileSync(cfgp, JSON.stringify({ enabled: true, privacy: 'strict', steps: 20, seed: 7 }, null, 2), 'utf8')
  const hr = makeRouter(r)
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'draw', enabled: false }, 'id')
  const cfg = JSON.parse(readFileSync(cfgp, 'utf8'))
  ok('6.15 写 draw 成功但 privacy/steps/seed 全保留（不整份覆盖）',
    cfg.enabled === false && cfg.privacy === 'strict' && cfg.steps === 20 && cfg.seed === 7, JSON.stringify(cfg))
  // 坏配置：拒绝且文件不变
  writeFileSync(cfgp, '{ 坏了', 'utf8')
  const before = readFileSync(cfgp)
  const res2 = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res2, { id: 'draw', enabled: true }, 'id')
  ok('6.16 ★ 扩展配置损坏时拒绝写入（不拿空对象覆盖）',
    res2.code === 500 && res2.json.code === 'ext-config-corrupt' && Buffer.compare(before, readFileSync(cfgp)) === 0,
    JSON.stringify(res2.json))

  // 6.16b ★ 配置文件分支的**写失败**：同样要回磁盘真实值，不能回 !want
  writeFileSync(cfgp, JSON.stringify({ enabled: true, privacy: 'strict' }, null, 2), 'utf8')
  const beforeW = readFileSync(cfgp)
  const hrF = makeRouter(r, { failRename: true })
  const res3 = {}
  await hrF.applyModuleSwitch(reqOf('/x', {}), res3, { id: 'draw', enabled: true }, 'id')
  ok('6.16b ★ 配置文件分支写失败：500 + 回磁盘真实值 true（不是入参取反的 false）',
    res3.code === 500 && res3.json.ok === false && res3.json.enabled === true, JSON.stringify(res3.json))
  ok('6.16c ★ 配置文件分支写失败：旧文件逐字节不变', Buffer.compare(beforeW, readFileSync(cfgp)) === 0)
  ok('6.16d 配置文件分支写失败：错误文案不泄路径',
    !/F:\\|qqbot\\|\.tmp/.test(String(res3.json.error || '')), String(res3.json.error))
}


// 6.16e ★ 证明 6.10–6.12 有鉴别力：卡住 rename 时，非原子实现会照样写成功，
//         生产实现必须失败且目标文件纹丝不动 —— 这就是"原子替换"可被观测的地方。
{
  const r = rootWithRegistry()
  const stp = join(r, '.qqbot', 'modules.state.json')
  writeFileSync(stp, JSON.stringify({ video: false }, null, 2), 'utf8')
  const hr = makeRouter(r, { failRename: true })
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'video', enabled: true }, 'id')
  ok('6.16e ★ 卡住 rename 时目标文件没被写过（证明写的是同目录 tmp 再原子替换）',
    res.code === 500 && JSON.parse(readFileSync(stp, 'utf8')).video === false, `code=${res.code}`)
  const leftovers = readdirSync(join(r, '.qqbot')).filter((f) => f.endsWith('.tmp'))
  ok('6.16f ★ rename 失败后不残留 .tmp 临时文件', leftovers.length === 0, leftovers.join(','))
}

// 6.17 ★ ns：两个 POST 必须走 __qqNsOf（无 ?ns= 时回落当前账号 NS），不能落到 undefined
{
  const r = rootWithRegistry()
  const hr = makeRouter(r, { ns: 'botA' })
  const res = {}
  await hr.applyModuleSwitch(reqOf('/api/qqbot-settings/modules', {}), res, { id: 'video', enabled: false }, 'id')
  ok('6.17 ★ 无 ?ns= 时 POST 用的是当前账号 botA（不是 undefined）',
    hr.__lastBot() && hr.__lastBot().ns === 'botA', JSON.stringify(hr.__lastBot()))
  ok('6.17b ★ POST 走的是 __qqNsOf 而不是 NSQ（NSQ 会把 undefined 漏给 nsBot）',
    hr.__viaNsq() === 0, `NSQ 被调用 ${hr.__viaNsq()} 次（应为 0）`)
  const hr1b = makeRouter(r, { ns: 'botA' })
  await hr1b.applyModuleSwitch(reqOf('/x', {}), {}, { id: 'video', enabled: false }, 'id')
  ok('6.17c 反证：直接调 NSQ（无 ?ns=）确实给 undefined —— 所以换成 __qqNsOf 是必要的',
    hr1b.NSQ(new URL('/x', 'http://x')) === undefined && hr1b.__lastBot().ns === 'botA',
    `NSQ→${String(hr1b.NSQ(new URL('/x', 'http://x')))}，POST 实际→${hr1b.__lastBot().ns}`)
  const hr2 = makeRouter(r, { ns: 'botA' })
  const res2 = {}
  await hr2.applyModuleSwitch(reqOf('/api/qqbot-settings/modules?ns=botB', {}), res2, { id: 'video', enabled: true }, 'id')
  ok('6.18 带 ?ns=botB 时用的是 botB（跨账号切换生效）', hr2.__lastBot() && hr2.__lastBot().ns === 'botB', JSON.stringify(hr2.__lastBot()))
}

// 6.19 ★ 注册表读不出来时：POST 不许拿 MODULE_FALLBACK 当真注册表写下去
{
  const r = rootWithRegistry()
  const hr = makeRouter(r, { regOverride: 'corrupt' })
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'video', enabled: false }, 'id')
  ok('6.19 ★ 注册表读不出时 POST 500 拒绝，不拿 fallback 当真', res.code === 500 && res.json.ok === false, JSON.stringify(res.json))
  ok('6.20 ★ 注册表异常的错误码也不含路径', !/[:\\]/.test(String(res.json.code)), String(res.json.code))
}

// 6.21 ★ 竞争写：两次并发改不同模块，都要落盘（原子替换不互相吃掉）
{
  const r = rootWithRegistry()
  const stp = join(r, '.qqbot', 'modules.state.json')
  writeFileSync(stp, JSON.stringify({ video: true, pet: true, games: true }, null, 2), 'utf8')
  const hr = makeRouter(r)
  // 串行是必然的（readFileSync/writeFileSync 同步），这里验的是"后一次没有丢掉前一次"
  const r1 = {}, r2 = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), r1, { id: 'video', enabled: false }, 'id')
  await hr.applyModuleSwitch(reqOf('/x', {}), r2, { id: 'pet', enabled: false }, 'id')
  const disk = JSON.parse(readFileSync(stp, 'utf8'))
  ok('6.21 ★ 连续改两个模块，两次都留在盘上（没有后写覆盖前写）',
    disk.video === false && disk.pet === false, JSON.stringify(disk))
  ok('6.22 两次都回 200', r1.code === 200 && r2.code === 200, `${r1.code}/${r2.code}`)
  // 临时文件不许残留
  const leftovers = readdirSync(join(r, '.qqbot')).filter((f) => f.endsWith('.tmp'))
  ok('6.23 ★ 原子写不留 .tmp 残骸', leftovers.length === 0, leftovers.join(','))
}

// 6.24 ★ 回读不一致：写完但判定仍是 default（等于没生效）→ 不许报成功
{
  const r = rootWithRegistry()
  const hr = makeRouter(r)
  // chat 是 core，toggleable=false → 应该 400 not-toggleable
  const res = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res, { id: 'chat', enabled: false }, 'id')
  ok('6.24 基础模块 chat 仍不可关（400 not-toggleable）', res.code === 400 && res.json.code === 'not-toggleable', JSON.stringify(res.json))
  // wechat 是 external
  const res2 = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res2, { id: 'wechat', enabled: false }, 'id')
  ok('6.25 外部插件 wechat 仍不给这里关（400 external-plugin）',
    res2.code === 400 && res2.json.code === 'external-plugin', JSON.stringify(res2.json))
  // 不存在的模块
  const res3 = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res3, { id: 'vidoe', enabled: false }, 'id')
  ok('6.26 拼错的模块 id 400 unknown-module', res3.code === 400 && res3.json.code === 'unknown-module', JSON.stringify(res3.json))
  // 缺 id
  const res4 = {}
  await hr.applyModuleSwitch(reqOf('/x', {}), res4, { enabled: false }, 'id')
  ok('6.27 缺 id 400', res4.code === 400 && res4.json.code === 'missing-id', JSON.stringify(res4.json))
}

for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }
console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exitCode = fail ? 1 : 0
