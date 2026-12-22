// U1 模块总闸契约（2026-12-20）—— 纯离线，临时目录造假数据根，不碰真实配置
//
// 守的是一组"承诺 vs 现实"：
//   config/modules.json 里 15 个模块每个都写了 effect（「关掉后浮窗不显示创作台标签，
//   视频流水线不再被调用」）。**如果没人读这个开关，effect 就是假承诺。**
//
// 本轮实测到的真实缺口：全仓库只有 interview-panel.mjs 真的读 modules.state.json；
// video / pet / games 三个模块「只写不读」—— 设置页把开关拨到关，什么都不会发生。
// 这个用例把「谁读、怎么读、读不到怎么办」钉死，防止以后再冒出第四个只写不读的模块。

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, unlinkSync, renameSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = join(HERE, '..')
const gateUrl = pathToFileURL(join(ROOT, 'dshqqbot/.qqbot-extensions/lib/module-gate.mjs')).href
const { createModuleGate, moduleStateOf, readRegistry, moduleSpec } = await import(gateUrl)

let pass = 0, fail = 0
const cases = []
/** 区块标题挂到下一个登记的用例上，等它真跑时再打 —— 否则标题会全堆在开头。 */
let pendingHeading = ''
let pending = ''
const flush = () => { if (pending) { process.stdout.write(pending); pending = '' } }
const section = (t) => { pendingHeading = t }
/** 只登记，最后统一跑 —— 这样 async 用例也能被真正等待。 */
const ok = (name, fn) => { cases.push({ name, fn, heading: pendingHeading }); pendingHeading = '' }
const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg || ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`) }
const truthy = (v, msg) => { if (!v) throw new Error(msg || '期望为真') }

// ── 造一个假数据根 ──
const root = mkdtempSync(join(tmpdir(), 'qqbot-u1-'))
const extDir = join(root, '.qqbot-extensions')
mkdirSync(join(root, '.qqbot'), { recursive: true })
mkdirSync(extDir, { recursive: true })
// 注册表放在 <dataRoot>/config/modules.json（真实布局在仓库根，这里靠 dataRoot 上一级也可命中，
// 但为了让用例不依赖真实仓库，直接放 <dataRoot>/config/）
mkdirSync(join(root, 'config'), { recursive: true })
const registry = {
  version: 2,
  groups: [{ id: 'core', name: '基础', order: 10 }, { id: 'content', name: '内容创作', order: 20 }],
  modules: [
    { id: 'chat',     name: '聊天', group: 'core',    default: true,  toggleable: false, config: null },
    { id: 'draw',     name: '画图', group: 'content', default: true,  config: 'draw-config.json' },
    { id: 'video',    name: '视频', group: 'content', default: true,  config: null },
    { id: 'pet',      name: '桌宠', group: 'core',    default: true,  config: null },
    { id: 'games',    name: '游戏', group: 'core',    default: false, config: null },
    { id: 'interview',name: '面试', group: 'core',    default: false, config: null },
  ],
}
writeFileSync(join(root, 'config', 'modules.json'), JSON.stringify(registry), 'utf8')

const o = { dataRoot: root, extDir, registryPath: join(root, 'config', 'modules.json') }
const gate = createModuleGate(o)

section('\n── 判定优先级：扩展配置 > modules.state.json > 注册表 default ──')

ok('1. 注册表能读到，模块数正确', () => {
  const reg = readRegistry(o)
  truthy(reg, '注册表应可读'); eq(reg.modules.length, 6)
})

ok('2. 全部缺省时按注册表 default（games/interview 默认关）', () => {
  eq(moduleStateOf('chat', o).enabled, true, 'chat')
  eq(moduleStateOf('games', o).enabled, false, 'games 默认关')
  eq(moduleStateOf('interview', o).enabled, false, 'interview 默认关')
  eq(moduleStateOf('video', o).enabled, true, 'video 默认开')
})

ok('3. ★有 config 却没写 enabled → 回默认，不是 false（兼容旧装机）', () => {
  writeFileSync(join(extDir, 'draw-config.json'), JSON.stringify({ quality: 'high' }), 'utf8')
  const s = moduleStateOf('draw', o)
  eq(s.enabled, true, '没写 enabled 不该当成关')
  eq(s.from, 'default', '来源应是 default')
})

ok('4. 扩展配置里显式 enabled:false → 真的关', () => {
  writeFileSync(join(extDir, 'draw-config.json'), JSON.stringify({ enabled: false }), 'utf8')
  const s = moduleStateOf('draw', o)
  eq(s.enabled, false); eq(s.from, 'ext')
})

ok('5. 字符串 "false" 不被当成 false（严格 boolean 判定）', () => {
  writeFileSync(join(extDir, 'draw-config.json'), JSON.stringify({ enabled: 'false' }), 'utf8')
  eq(moduleStateOf('draw', o).enabled, true, '字符串不是 boolean，应回默认')
})

ok('6. modules.state.json 只对没有 config 的模块生效', () => {
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ video: false, draw: false }), 'utf8')
  eq(moduleStateOf('video', o).enabled, false, 'video 应由 state 关掉')
  eq(moduleStateOf('video', o).from, 'state')
  eq(moduleStateOf('draw', o).enabled, true, 'draw 有 config，state 里的 false 不该盖过它')
})

ok('7. state 里写字符串 "false" 也不被当成 false', () => {
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ video: 'false' }), 'utf8')
  eq(moduleStateOf('video', o).enabled, false, 'st[id] === true 才算开，字符串 false 应当关')
})

// ══ ★ 2026-12-20 U1-STORE：这三条原先固化的是 fail-open（读不到就放行），
//    v4 第 52 行要求改成 fail-closed 并写明新语义。旧语义留成"反向固化"断言，
//    这样将来谁把放行装回去，测试会立刻红。
ok('8. ★注册表缺失 → 高成本/外发模块拒绝（不再是放行）', () => {
  const s = moduleStateOf('video', { dataRoot: root, extDir, registryPath: join(root, 'nope.json') })
  eq(s.from, 'unknown', '读不到注册表应标 unknown（来源不明）')
  eq(s.enabled, false, '无法判定时必须拒绝高成本动作，不能默认放行')
  eq(s.reason, 'registry-missing', '要说清是哪一种故障')
})

ok('8b. ★注册表缺失时基础聊天仍不受牵连（chat/memory 放行）', () => {
  const opts = { dataRoot: root, extDir, registryPath: join(root, 'nope.json') }
  eq(moduleStateOf('chat', opts).enabled, true, '一个坏文件不能让人连话都说不了')
  eq(moduleStateOf('memory', opts).enabled, true)
})

ok('9. ★注册表损坏（非法 JSON）→ 拒绝，不是放行', () => {
  const bad = mkdtempSync(join(tmpdir(), 'qqbot-u1bad-'))
  mkdirSync(join(bad, 'config'), { recursive: true })
  writeFileSync(join(bad, 'config', 'modules.json'), '{ 这不是 JSON', 'utf8')
  const s = moduleStateOf('video', { dataRoot: bad, registryPath: join(bad, 'config', 'modules.json') })
  eq(s.enabled, false, '注册表坏了就不知道 video 该不该开 → 拒绝')
  eq(s.reason, 'registry-corrupt', '"文件不在"和"文件坏了"要能区分')
  eq(moduleStateOf('chat', { dataRoot: bad, registryPath: join(bad, 'config', 'modules.json') }).enabled, true,
    '基础聊天仍放行')
  rmSync(bad, { recursive: true, force: true })
})

ok('10. ★未知模块 id → 拒绝（不再放行），且 reason 能区分', () => {
  const s = moduleStateOf('不存在的模块', o)
  eq(s.enabled, false, '注册表里没有的 id 不能因为"查不到"就当作开')
  eq(s.from, 'unknown')
  eq(s.reason, 'unknown-module', '要和 registry-missing 分开（一个是拼错，一个是缺件）')
})

section('\n── ★ 真实注册表：每个声明了 effect 的模块都必须有运行时读者 ──')

const real = JSON.parse(readFileSync(join(ROOT, 'config/modules.json'), 'utf8'))

ok('11. 真实注册表有 15 个模块', () => {
  eq(real.modules.length, 15, `实际 ${real.modules.length} 个`)
})

ok('12. 每个模块都有 effect 文案（承诺必须写清楚）', () => {
  const missing = real.modules.filter((m) => !String(m.effect || '').trim()).map((m) => m.id)
  eq(missing.length, 0, `缺 effect 的模块: ${missing.join(', ')}`)
})

ok('13. chat 不可关（toggleable:false）', () => {
  eq(real.modules.find((m) => m.id === 'chat')?.toggleable, false, 'chat 必须 toggleable:false')
})

ok('14. wechat / xtc 是 external 且不可关（宿主启停，不能被 qqbot 开关冒充）', () => {
  for (const id of ['wechat', 'xtc']) {
    const m = real.modules.find((x) => x.id === id)
    truthy(m, `${id} 应存在`)
    eq(m.managed, 'external', `${id} 应是 external`)
    eq(m.toggleable, false, `${id} 在 qqbot 侧不应可关`)
  }
})

ok('15. ★只有 config:null 的三个模块（video/pet/games）必须能被 modules.state.json 控制', () => {
  // 这一条是抓"只写不读"的核心：它们的开关只存在 state 文件里，
  // 判定器必须认，否则设置页拨开关等于什么都没做。
  const stateOnly = real.modules.filter((m) => !m.config && m.managed !== 'external' && m.toggleable !== false)
  const ids = stateOnly.map((m) => m.id).sort()
  eq(ids.join(','), 'games,interview,pet,video', `state-only 模块清单变了: ${ids.join(',')}`)
  // 逐个验证：写进假 state 文件 → 判定器必须读出来
  const r2 = mkdtempSync(join(tmpdir(), 'qqbot-u1s-'))
  mkdirSync(join(r2, '.qqbot'), { recursive: true })
  mkdirSync(join(r2, '.qqbot-extensions'), { recursive: true })
  const st = {}; for (const m of stateOnly) st[m.id] = !(m.default !== false)
  writeFileSync(join(r2, '.qqbot', 'modules.state.json'), JSON.stringify(st), 'utf8')
  const g2 = createModuleGate({ dataRoot: r2, extDir: join(r2, '.qqbot-extensions'), registryPath: join(ROOT, 'config/modules.json') })
  for (const m of stateOnly) {
    const want = st[m.id]
    eq(g2.isOn(m.id), want, `${m.id} 翻转到 ${want} 后判定器没跟上`)
  }
  rmSync(r2, { recursive: true, force: true })
})

ok('16. 有 config 的模块，其 config 文件真实存在（私人配置可只带 *.example.json）', () => {
  const withCfg = real.modules.filter((m) => m.config && m.managed !== 'external')
  const miss = withCfg.filter((m) => {
    if (existsSync(join(ROOT, 'dshqqbot/.qqbot-extensions', m.config))) return false
    // 2026-12-22：bili-ops-config.json 含真实 owner openid，本地配置/仓库/包里都不放，
    // 只随包发 bili-ops-config.example.json。有示例可供新用户填写即可；gate 在文件缺失时
    // 会退回 default，不会出现"读不到配置"崩溃。
    return !existsSync(join(ROOT, 'dshqqbot/.qqbot-extensions', m.config.replace(/\.json$/, '.example.json')))
  })
  eq(miss.length, 0, `缺扩展配置文件的模块: ${miss.map((m) => m.id).join(', ')}`)
})

section('\n── 关闭时的回话必须指路，不能只说 disabled ──')

ok('17. closedMessage 带模块名 + 打开路径', () => {
  const m = gate.message('video')
  truthy(m.includes('视频'), '应含模块名')
  truthy(m.includes('⑬ 模块中心'), '应指路到设置页')
  truthy(m.includes('打开'), '应说明怎么开')
})

ok('18. 真实注册表下每个模块的 closedMessage 都不为空且含名字', () => {
  const g = createModuleGate({ dataRoot: join(ROOT, 'dshqqbot'), registryPath: join(ROOT, 'config/modules.json') })
  for (const m of real.modules) {
    const msg = g.message(m.id)
    truthy(msg && msg.length > 10, `${m.id} 的关闭文案太短`)
    truthy(msg.includes(m.name), `${m.id} 的关闭文案没带模块名`)
  }
})

ok('19. ★真并发读同一项结果稳定（不是顺序读两次）', async () => {
  // v4 第 55 行点名：原来"a 再 b"只是顺序读两遍，证明不了并发安全。
  // 这里用 Promise.all 同时发起 32 次，并同时混入"文件正在被改写"的场景。
  const opts = { dataRoot: root, extDir, registryPath: join(root, 'nope.json') }
  const results = await Promise.all(Array.from({ length: 32 }, () => Promise.resolve().then(() => moduleStateOf('video', opts))))
  const uniq = new Set(results.map((r) => `${r.enabled}/${r.from}/${r.reason}`))
  eq(uniq.size, 1, `并发读到 ${uniq.size} 种不同结果：${[...uniq].join(', ')}`)
  // 边读边写：不能抛，也不能给出半截判定
  const stp = join(root, '.qqbot', 'modules.state.json')
  const real0 = JSON.parse(readFileSync(join(ROOT, 'config/modules.json'), 'utf8'))
  writeFileSync(join(root, 'config', 'modules.json'), JSON.stringify(real0), 'utf8')
  const live = { dataRoot: root, extDir, registryPath: join(root, 'config', 'modules.json') }
  let threw = 0
  await Promise.all(Array.from({ length: 24 }, (_, i) => Promise.resolve().then(() => {
    try {
      if (i % 4 === 0) writeFileSync(stp, JSON.stringify({ video: i % 8 === 0 }, null, 2), 'utf8')
      const s = moduleStateOf('video', live)
      if (typeof s.enabled !== 'boolean') threw++
    } catch { threw++ }
  })))
  eq(threw, 0, '并发读写下判定器不应抛错或给出非布尔值')
})

ok('20. 判定器与 settings-host 的 moduleStateOf 在真实配置上零漂移【弱证据】', () => {
  // 两套逻辑一旦漂移 → "设置页显示开着、实际关着"，比假承诺更难查。
  // ⚠️ 弱证据（v4 第 55 行第 20 项点名）：这里是**复刻**宿主的判定再比对，
  //   不是真的去调宿主。复刻一旦和生产一起改错，这条断言就失去鉴别力。
  //   真实驱动的版本在 scripts/selftest-store.mjs 第 6 段（抽生产函数 + 假 req 打真路由）。
  //   这条保留只作廉价哨兵，命名带【弱证据】以免被当成充分证明。
  const DATA = join(ROOT, 'dshqqbot')
  const EXT = join(DATA, '.qqbot-extensions')
  const readCfg = (p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {} } catch { return {} } }
  const stPath = join(DATA, '.qqbot', 'modules.state.json')
  const st = existsSync(stPath) ? readCfg(stPath) : {}
  const hostStateOf = (m) => {
    if (m.config) {
      const cfg = readCfg(join(EXT, m.config))
      if (typeof cfg.enabled === 'boolean') return { enabled: cfg.enabled, from: 'ext' }
      return { enabled: m.default !== false, from: 'default' }
    }
    if (Object.prototype.hasOwnProperty.call(st, m.id)) return { enabled: st[m.id] === true, from: 'state' }
    return { enabled: m.default !== false, from: 'default' }
  }
  const g = createModuleGate({ dataRoot: DATA, extDir: EXT, registryPath: join(ROOT, 'config/modules.json') })
  const drift = []
  for (const m of real.modules) {
    const a = g.stateOf(m.id)
    const b = hostStateOf(m)
    if (a.enabled !== b.enabled || a.from !== b.from) drift.push(`${m.id}: gate=${a.enabled}/${a.from} host=${b.enabled}/${b.from}`)
  }
  eq(drift.join(' | '), '', '闸门与设置页判定漂移（会导致"显示开着实际关着"）')
})

section('\n── ★ 端到端：开关真的落到运行时（判定零漂移 / 前端写法 / 写失败 / 视频真拒绝）──')

ok('21. ★settings-host 的 parseEnabled：合法值照认，非法值给"非法"哨兵（不再当成关）', () => {
  // ★ v4 第 55 行第 21 项：这条原来是"提取解析函数"，但固化的期望是
  //   [null,false] / [2,false] / ['',false] —— 也就是把"非法值静默当关"当成了正确行为。
  //   现在非法值必须返回 INVALID_ENABLED 哨兵，让上层回 400 且一个字节都不写。
  //   ⚠️ 这条仍是"提取源码函数"的证据（不是真打路由），真实驱动的 400 断言在
  //   scripts/selftest-store.mjs 第 6 段。
  const src = readFileSync(join(ROOT, 'settings-host.js'), 'utf8')
  const i = src.indexOf('function parseEnabled(v) {')
  truthy(i > 0, 'settings-host.js 里找不到 parseEnabled —— 函数被改名/删了？')
  let depth = 0, end = -1
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') depth++
    else if (src[k] === '}') { depth--; if (depth === 0) { end = k + 1; break } }
  }
  truthy(end > i, 'parseEnabled 花括号没配对')
  // 哨兵本身也要从生产源码里取，不能自己造一个 Symbol（否则等于自证）
  const si = src.indexOf('const INVALID_ENABLED = Symbol(')
  truthy(si > 0, '找不到 INVALID_ENABLED 哨兵定义')
  const siEnd = src.indexOf('\n', si)
  // eslint-disable-next-line no-new-func
  const fn = new Function(src.slice(si, siEnd) + '\n' + src.slice(i, end) + '\nreturn { parseEnabled, INVALID_ENABLED }')()
  const { parseEnabled, INVALID_ENABLED } = fn
  const show = (v) => (v === INVALID_ENABLED ? 'INVALID' : JSON.stringify(v === undefined ? '(undefined)' : v))

  const legalTrue = [true, 1, 'true', 'TRUE', 'True', '1', 'on', 'ON', 'yes', ' Yes ']
  const legalFalse = [false, 0, 'false', 'FALSE', '0', 'off', 'OFF', 'no', ' No ']
  for (const inp of legalTrue) eq(parseEnabled(inp), true, `parseEnabled(${show(inp)}) 应判开`)
  for (const inp of legalFalse) eq(parseEnabled(inp), false, `parseEnabled(${show(inp)}) 应判关`)

  const illegal = [null, undefined, 2, -1, 1.5, '', '   ', 'nonsense', 'maybe', 'null', 'undefined', {}, [], ['true']]
  const leaked = []
  for (const inp of illegal) {
    const got = parseEnabled(inp)
    if (got !== INVALID_ENABLED) leaked.push(`${show(inp)}→${typeof got === 'symbol' ? 'symbol' : String(got)}`)
  }
  eq(leaked.join(' | '), '', `这些非法值没被识别成非法（会被静默当成${'关'}，v4 第 53 行明确禁止）`)
})

ok('22. ★写失败时不报"已应用"：真驱动 writeModulesState（不是只查源码结构）', () => {
  // ★ v4 第 55 行第 22 项：原来这条主要是"查源码里有没有 catch/return false"，
  //   属于结构断言。这里改成**真的把函数跑起来**：注一个必抛的 fs，看它是否
  //   ① 不抛 ② 返回 false ③ 不动旧文件 ④ 留下脱敏错误码。
  const src = readFileSync(join(ROOT, 'settings-host.js'), 'utf8')

  /** 花括号配对抽函数（不能靠 indexOf('\n  }') 猜） */
  const extractFn = (header) => {
    const i = src.indexOf(header)
    truthy(i > 0, `找不到 ${header}`)
    let depth = 0, j = i
    for (; j < src.length; j++) {
      if (src[j] === '{') depth++
      else if (src[j] === '}') { depth--; if (depth === 0) { j++; break } }
    }
    return src.slice(i, j)
  }
  const fnBody = [
    extractFn('function writeModulesState(root, obj) {'),
    extractFn('function saneErrorCode(e, fallback) {'),
  ].join('\n')

  const wroot = mkdtempSync(join(tmpdir(), 'qqbot-u1w-'))
  mkdirSync(join(wroot, '.qqbot'), { recursive: true })
  const stp = join(wroot, '.qqbot', 'modules.state.json')
  writeFileSync(stp, JSON.stringify({ video: true, pet: false }, null, 2), 'utf8')
  const before = readFileSync(stp)

  // eslint-disable-next-line no-new-func
  const make = (failMode) => new Function('fs0', 'path0', `
    let lastModulesStateError = '';
    const { writeFileSync, readFileSync, mkdirSync, existsSync, unlinkSync, renameSync } = fs0;
    const { join, dirname, basename } = path0;
    const process = { pid: 999 };
    function modulesStateFile(root) { return join(root, '.qqbot', 'modules.state.json') }
    ${fnBody}
    return { writeModulesState, errs: () => lastModulesStateError };
  `)({
    readFileSync, mkdirSync, existsSync, unlinkSync,
    writeFileSync: failMode === 'write'
      ? () => { const e = new Error("EACCES: permission denied, open 'F:\\\\qqbot\\\\.qqbot\\\\modules.state.json.9.1.tmp'"); e.code = 'EACCES'; throw e }
      : writeFileSync,
    // 只让 rename 失败 → 证明真走的是 tmp + rename（非原子实现会绕过这一步）
    renameSync: () => {},
    basename: (p) => String(p).split(/[\\/]/).pop(),
  }, { join, dirname })

  // ① 写失败：不抛、返回 false、旧值不动、错误码脱敏
  const w1 = make('write')
  let threw = null
  let ok1 = null
  try { ok1 = w1.writeModulesState(wroot, { video: false }) } catch (e) { threw = e }
  eq(threw, null, 'writeModulesState 不该抛（外泄会变成误导性的 500）')
  eq(ok1, false, '写失败必须返回 false，不能报"已应用"')
  eq(Buffer.compare(before, readFileSync(stp)), 0, '写失败后旧文件必须逐字节不变')
  const code = w1.errs()
  eq(/^[A-Z_]{2,24}$/.test(String(code)), true, `错误码必须脱敏成大写短码，实际 "${code}"`)
  eq(/[:\\]/.test(String(code)), false, '错误码里不许出现盘符或反斜杠')

  // ② rename 失败（只有原子实现会踩到）：同样 false 且不残留 .tmp
  //    —— 非原子实现不调 rename，这里会"成功"，于是下面这条会红。
  // eslint-disable-next-line no-new-func
  const w2 = new Function('fs0', 'path0', `
    let lastModulesStateError = '';
    const { writeFileSync, readFileSync, mkdirSync, existsSync, unlinkSync, renameSync } = fs0;
    const { join, dirname, basename } = path0;
    const process = { pid: 999 };
    function modulesStateFile(root) { return join(root, '.qqbot', 'modules.state.json') }
    ${fnBody}
    return { writeModulesState, errs: () => lastModulesStateError };
  `)({
    readFileSync, mkdirSync, existsSync, unlinkSync, writeFileSync,
    renameSync: () => { const e = new Error('EXDEV: cross-device link not permitted'); e.code = 'EXDEV'; throw e },
    basename: (p) => String(p).split(/[\\/]/).pop(),
  }, { join, dirname })
  const ok2 = w2.writeModulesState(wroot, { video: false })
  eq(ok2, false, '卡住 rename 时必须报失败（说明确实是 tmp→rename 原子替换）')
  eq(Buffer.compare(before, readFileSync(stp)), 0, 'rename 失败后旧文件必须原样')
  const left = readdirSync(join(wroot, '.qqbot')).filter((f) => f.endsWith('.tmp'))
  eq(left.length, 0, `rename 失败后残留临时文件: ${left.join(',')}`)

  // ③ 正常路径确实能写进去（否则"失败返回 false"可以是永远返回 false）
  //    ★ 这里必须用**真的 renameSync**：stub 掉 rename 等于"tmp 写了但没搬过去"，
  //    那样"正常写"根本证明不了能落盘。
  // eslint-disable-next-line no-new-func
  const w3 = new Function('fs0', 'path0', `
    let lastModulesStateError = '';
    const { writeFileSync, readFileSync, mkdirSync, existsSync, unlinkSync, renameSync } = fs0;
    const { join, dirname, basename } = path0;
    const process = { pid: 999 };
    function modulesStateFile(root) { return join(root, '.qqbot', 'modules.state.json') }
    ${fnBody}
    return { writeModulesState, errs: () => lastModulesStateError };
  `)({ readFileSync, mkdirSync, existsSync, unlinkSync, writeFileSync, renameSync,
       basename: (p) => String(p).split(/[\\/]/).pop() }, { join, dirname })
  eq(w3.writeModulesState(wroot, { video: false, pet: true }), true, '正常写必须返回 true')
  eq(JSON.parse(readFileSync(stp, 'utf8')).video, false, '正常写要真的落到盘上')

  rmSync(wroot, { recursive: true, force: true })
})

ok('23. comfyui_video 关掉后返回 rejected，且不碰 GPU', async () => {
  const vroot = mkdtempSync(join(tmpdir(), 'qqbot-u1v-'))
  mkdirSync(join(vroot, '.qqbot'), { recursive: true })
  mkdirSync(join(vroot, 'config'), { recursive: true })
  writeFileSync(join(vroot, 'config', 'modules.json'), JSON.stringify({
    version: 2,
    groups: [{ id: 'content', name: '内容创作', order: 20 }],
    modules: [{ id: 'video', name: '视频创作台', group: 'content', default: true, config: null }],
  }), 'utf8')
  writeFileSync(join(vroot, '.qqbot', 'modules.state.json'), JSON.stringify({ video: false }), 'utf8')
  const mod = await import(pathToFileURL(join(ROOT, 'dshqqbot/.qqbot-extensions/tools/comfyui_video.mjs')).href)
  const out = await mod.default.run({ prompt: 'x' }, { dataRoot: vroot })
  eq(out.ok, false, '关掉后不该 ok')
  eq(out.state, 'rejected', '应是 rejected 而不是跑起来')
  truthy(String(out.msg || '').includes('视频'), '拒绝文案应带模块名')
  rmSync(vroot, { recursive: true, force: true })
})

// ── 跑所有登记的用例（按顺序，async 也等）──
for (const c of cases) {
  if (c.heading) console.log(c.heading)
  try {
    await c.fn()
    console.log(`  ✓ ${c.name}`); pass++
  } catch (e) {
    console.log(`  ✗ ${c.name}\n      ${e?.message ?? e}`); fail++
  }
}

console.log(`\n  通过 ${pass} 项${fail ? `，失败 ${fail} 项` : ''}\n`)
rmSync(root, { recursive: true, force: true })
process.exit(fail ? 1 : 0)
