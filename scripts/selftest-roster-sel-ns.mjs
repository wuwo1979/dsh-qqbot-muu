/**
 * selftest-roster-sel-ns.mjs — U2-GROUP 剩项：群组管理勾选集合（rosterSel）要不要分账号。
 *
 * 现象（未修版）：
 *   · rosterRows() 生成的 key 是 `group:<gid>` / `c2c:<openid>`，**不含账号**；
 *   · 切账号（#dk-ns 的 onchange）只清 gid/sendTo/sendName/wantPeer/msg，**不清 rosterSel**；
 *   · localStorage 只有一份 `qqs-roster-sel`，重开面板后照样读回来。
 *   → 在账号 A 勾了群 123，切到账号 B，若 B 也有 gid=123 的群，它会被当成"已勾选"带进群发。
 *     这是最容易出事的形态：不报错、界面上就是"勾着的"，一键群发就发到 B 的群去了。
 *
 * 断言分两类：
 *   [A类] 行为断言 —— 真跑 rewrite 出来的函数/处理器，注入两个账号的台账，看勾选会不会串。
 *   [B类] 结构断言 —— 只查源码里有/没有某个调用，**弱证据**，必须标注。
 *
 * 硬约束：中招只在临时副本发生；本体设置 `QQBOT_SELFTEST_NO_WRITE=1` 做栅栏。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __here = dirname(fileURLToPath(import.meta.url))
const REPO = join(__here, '..')
const CLIENT = join(REPO, 'client', 'qqbot-settings.js')
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const snapDir = (dir) => {
  const out = {}
  for (const n of readdirSync(join(REPO, dir))) {
    const st = statSync(join(REPO, dir, n))
    if (st.isFile()) out[n] = `${st.size}:${st.mtimeMs}`
  }
  return out
}
// 跑之前先留底（下面 [9] 用）
const CLI_SNAP = snapDir('client')
const SCRIPT_SNAP = snapDir('scripts')

let pass = 0
const fails = []
function ok(name, fn) {
  try {
    const r = fn()
    if (r && typeof r.then === 'function') { return r.then(() => { pass++; console.log('  ✓ ' + name) }, (e) => { fails.push([name, e]); console.log('  ✗ ' + name + '\n      ' + String((e && e.message) || e).replace(/\n/g, '\n      ')) }) }
    pass++; console.log('  ✓ ' + name)
  } catch (e) {
    fails.push([name, e]); console.log('  ✗ ' + name + '\n      ' + String((e && e.message) || e).replace(/\n/g, '\n      '))
  }
  return null
}
function eq(a, b, m) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b)
  if (sa !== sb) throw new Error(`${m}\n      实际 ${sa}\n      期望 ${sb}`)
}
function okAsync(name, fn) {
  return new Promise((res) => {
    Promise.resolve().then(fn).then(
      () => { pass++; console.log('  ✓ ' + name); res() },
      (e) => { fails.push([name, e]); console.log('  ✗ ' + name + '\n      ' + String((e && e.message) || e).replace(/\n/g, '\n      ')); res() },
    )
  })
}

const RAW = readFileSync(CLIENT, 'utf8')
const NORM = RAW.split('\r\n').join('\n')

// ── 抽取器（花括号配对；先跳过参数列表，参数里可能解构）──────────────
function extractFn(source, header) {
  const i = source.indexOf(header)
  if (i < 0) throw new Error(`找不到函数头: ${header}`)
  const open = source.indexOf('(', i)
  let pd = 0, p = open
  while (p < source.length) {
    const ch = source[p]
    if (ch === '(') pd++
    else if (ch === ')') { pd--; if (pd === 0) break }
    else if (ch === "'" || ch === '"' || ch === '`') { const q = ch; p++; while (p < source.length && source[p] !== q) { if (source[p] === '\\') p++; p++ } }
    p++
  }
  if (pd !== 0) throw new Error(`参数列表没配平: ${header}`)
  const j = source.indexOf('{', p)
  let depth = 0, k = j
  while (k < source.length) {
    const ch = source[k]
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) break }
    else if (ch === "'" || ch === '"' || ch === '`') { const q = ch; k++; while (k < source.length && source[k] !== q) { if (source[k] === '\\') k++; k++ } }
    k++
  }
  if (depth !== 0) throw new Error(`花括号没配平: ${header}`)
  return source.slice(i, k + 1)
}
const wrap = (b) => `return (${b});`

/** 行号取某行（1-based） */
const lineOf = (n) => NORM.split('\n')[n - 1] ?? ''

console.log('U2-GROUP 群组勾选集合（rosterSel）账号隔离自检\n')

// ── [1] 前提：key 不含账号（确认缺口真实存在的基础）─────────────────
ok('[1] 前提：rosterRows 的 key 只有 group:<gid> / c2c:<id>，不含账号', () => {
  const body = extractFn(NORM, 'function rosterRows(')
  if (!/key:\s*'group:'\s*\+\s*g\.gid/.test(body)) throw new Error('rosterRows 的 group key 形态变了，请复查本测试：\n' + body)
  if (!/key:\s*'c2c:'\s*\+\s*c\.id/.test(body)) throw new Error('rosterRows 的 c2c key 形态变了，请复查本测试：\n' + body)
  if (/\bns\b/.test(body)) throw new Error('rosterRows 里已经出现 ns —— 说明已按账号隔离，本测试需同步更新')
})

// ── [2] ★ 核心反例：A 账号的勾选不许带到 B 账号 ──────────────────────
// 真跑 rosterRows + rosterSelectedTargets 的组合：注入 A 的台账、勾选，再换成 B 的台账，
// 断言 B 的"已勾选目标"里不出现那些只属于 A 的 key。
await okAsync('[2] ★ 账号 A 勾选的群/私聊，切到账号 B 后不许被当成已勾选', async () => {
  const sb = makeUiSandbox()
  // A 账号的下发台账
  sb.state.ns = 'im-qqbot'
  sb.state.groups = [{ gid: 'G-SHARED', name: 'A 的群' }, { gid: 'G-ONLY-A', name: '只有 A 有' }]
  sb.state.c2cs = [{ id: 'C-ONLY-A', name: 'A 的私聊' }]
  // 用户在 A 下勾选
  sb.setSel({ 'group:G-ONLY-A': true, 'c2c:C-ONLY-A': true, 'group:G-SHARED': true })
  eq(sb.selected().map((t) => t.peerId).sort(), ['C-ONLY-A', 'G-ONLY-A', 'G-SHARED'], 'A 账号下的勾选应生效（基线）')

  // 切到 B：台账换成 B 的（同样有 G-SHARED，这个是真的两边都有）
  sb.switchAccount('im-qqbot-2')
  sb.state.groups = [{ gid: 'G-SHARED', name: 'B 的群' }, { gid: 'G-ONLY-B', name: '只有 B 有' }]
  sb.state.c2cs = [{ id: 'C-ONLY-B', name: 'B 的私聊' }]

  const after = sb.selected().map((t) => t.peerId).sort()
  eq(after.filter((x) => x === 'G-ONLY-A' || x === 'C-ONLY-A'), [],
    '只属于 A 的目标不许出现在 B 的可发列表里（当前会串）')
  // ★ 更硬的一层：B 里存在**同 gid** 的群（两边都有的群），它在 B 下也不该自动是勾上的。
  //   上面那层只要台账里没有 G-ONLY-A 就自动过了，挡不住"勾选状态本身串号"。
  const shared = sb.rowStateFor('group:G-SHARED')
  eq(shared, false, '两边都有的 G-SHARED，在 B 账号下必须是"未勾选"（勾选状态不许跟人走）')
})

// ── [3] ★ 勾选必须由账号自己决定：B 下不存在 A 的 key 就是"未勾选" ──
await okAsync('[3] ★ 切号后 rosterSel 里不许残留另一个账号的 key（不许靠台账过滤兜底）', async () => {
  const sb = makeUiSandbox()
  sb.state.ns = 'im-qqbot'
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  sb.setSel({ 'group:G1': true })
  sb.switchAccount('im-qqbot-2')
  sb.state.groups = [{ gid: 'G2', name: 'g2' }]
  const keys = Object.keys(sb.state.rosterSel || {}).filter((k) => sb.state.rosterSel[k])
  eq(keys, [], `切号后勾选集合必须清空（实际残留 ${JSON.stringify(keys)}）`)
})

// ── [4] 同一账号自己切回来，之前的勾选还在（别一刀切清成永久空）─────
await okAsync('[4] 切回原账号时，该账号自己的勾选能恢复（不能改成"切号即永久清空"）', async () => {
  const sb = makeUiSandbox()
  sb.state.ns = 'im-qqbot'
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  sb.setSel({ 'group:G1': true })
  sb.switchAccount('im-qqbot-2')
  sb.state.groups = [{ gid: 'G2', name: 'g2' }]
  sb.switchAccount('im-qqbot')
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  const keys = Object.keys(sb.state.rosterSel || {}).filter((k) => sb.state.rosterSel[k])
  eq(keys, ['group:G1'], '回到 A 账号，A 自己勾的 G1 应该在')
})

// ── [5] localStorage 也要按账号分开存（否则刷新后照样串）─────────────
await okAsync('[5] ★ localStorage 持久化必须按账号分键，不能一份通吃', async () => {
  const sb = makeUiSandbox()
  sb.state.ns = 'im-qqbot'
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  sb.setSel({ 'group:G1': true })
  sb.persistSel()
  const keys = [...sb.ls.keys()]
  if (!keys.some((k) => k !== 'qqs-roster-sel')) {
    throw new Error(`localStorage 里只有全局键 ${JSON.stringify(keys)}，不同账号会读到同一份勾选`)
  }
  // 读回来时也必须按账号取
  eq(sb.readBackFor('im-qqbot'), { 'group:G1': true }, '按账号读回应拿到自己的勾选')
  eq(sb.readBackFor('im-qqbot-2'), {}, '另一个账号不许读到 A 的勾选')
})

// ── [6] 空/未知 ns 不许把两个账号合并成同一格 ────────────────────────
await okAsync('[6] ns 为空时不许退化成"所有账号共用一格"（空串也要能区分）', async () => {
  const sb = makeUiSandbox()
  sb.state.ns = ''
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  sb.setSel({ 'group:G1': true })
  sb.persistSel()
  sb.switchAccount('im-qqbot')
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  const k = Object.keys(sb.state.rosterSel || {}).filter((x) => sb.state.rosterSel[x])
  eq(k, [], '空 ns 下勾的 G1 不许出现在具名账号下')
})

// ── [7] ★ 群发真正用到的目标集合必须带 ns（端到端不串）────────────────
await okAsync('[7] ★ rosterSelectedTargets 输出的目标必须能归属到当前账号', async () => {
  const sb = makeUiSandbox()
  sb.state.ns = 'im-qqbot'
  sb.state.groups = [{ gid: 'G1', name: 'g1' }]
  sb.setSel({ 'group:G1': true })
  const tg = sb.selected()
  eq(tg.length, 1, 'A 下应有 1 个目标')
  const withNs = tg[0].ns
  if (withNs === undefined || withNs === null || withNs === '') {
    throw new Error(`rosterSelectedTargets 没带账号：${JSON.stringify(tg[0])} —— 群发时只能靠调用方"猜"当前是哪个号`)
  }
  eq(String(withNs), 'im-qqbot', '目标应带上当前账号')
})

// ── [8] 结构断言：切号处理器里有清/换勾选的动作（弱证据）─────────────
ok('[8] 切号处理器里对 rosterSel 有动作【弱证据·结构】', () => {
  const src = NORM
  const m = /h\.querySelector\('#dk-ns'\)\.onchange\s*=\s*function\s*\(e\)\s*\{[\s\S]{0,900}?\n\s*\}\n/.exec(src)
  if (!m) throw new Error("找不到 #dk-ns 的 onchange 处理器（结构变了，请复查本测试）")
  if (!/rosterSel/.test(m[0])) {
    throw new Error('切号处理器里完全没提 rosterSel —— 账号 A 的勾选会原样带进账号 B：\n' + m[0].split('\n').slice(0, 8).join('\n'))
  }
})

// ── [9] 隔离自检：本套件不在真仓库里落任何文件 ───────────────────────
// ★ 不能靠"调用方记得传 QQBOT_SELFTEST_NO_WRITE"来保证安全（flows.mjs 是继承环境、不注入），
//   所以这里改成**自己证明**：读一遍真仓库该目录的文件清单与摘要，跑完整套再比一次。
ok('[9] 全套跑完，真仓库 client/ 与 scripts/ 目录没被本套件改动', () => {
  const nowC = snapDir('client'), nowS = snapDir('scripts')
  eq(nowC, CLI_SNAP, 'client/ 目录在本次运行前后不一致（本套件不该写那里）')
  eq(nowS, SCRIPT_SNAP, 'scripts/ 目录在本次运行前后不一致（本套件不该写那里）')
  eq(sha256(readFileSync(CLIENT, 'utf8')), sha256(RAW), 'client/qqbot-settings.js 内容被改动')
})

// ★ 收尾与退出码：本套件大量用 okAsync（不打断），必须在这里统一汇总并设置非零退出码，
//   否则「失败项全都报了」但进程 exit 0 —— CI 与变异脚本都会把红当成绿。
//   所有顶层 await 都在上面执行完，这里看到的 fails 已是终值。
process.on('beforeExit', () => { finish() })
function finish() {
  console.log('')
  if (fails.length) {
    console.log('失败项：')
    for (const [n, e] of fails) console.log('  - ' + n)
    console.log(`\n结果：通过 ${pass} 项，失败 ${fails.length} 项`)
    process.exitCode = 1
  } else {
    console.log(`结果：通过 ${pass} 项，失败 0 项 ✓`)
    process.exitCode = 0
  }
}

// ──────── 沙盒：从真源码改写出一组最小可跑函数 ────────────────────────
function makeUiSandbox() {
  const ls = new Map()
  const state = {
    ns: '',
    groups: [],
    c2cs: [],
    rosterSel: {},
    rosterScope: 'all',
    rosterQ: '',
    gid: '', sendTo: '', sendName: '', wantPeer: null, msg: '',
  }

  // rosterRows / rosterSelectedTargets / rosterToggle / rosterSelN 直接抽真源码
  const rosterSrc = extractFn(NORM, 'function rosterRows(')
  const rosterRows = new Function('state', wrap(rosterSrc))(state)

  let rosterSelectedTargets
  try {
    rosterSelectedTargets = new Function('state', 'rosterRows',
      wrap(extractFn(NORM, 'function rosterSelectedTargets(')))(state, rosterRows)
  } catch (e) {
    rosterSelectedTargets = null
  }

  // 切号处理器的**行为**：把真源码里 #dk-ns 的 onchange 整个函数体抽出来求值，
  // 只把 refreshAll/paintHead/localStorage 换成沙盒替身 —— 这样"清哪些字段、换哪份勾选"
  // 全部由生产代码自己决定，不靠我猜语句形态（上一版用正则抓 `state.X = 字面量;`，
  // 对象字面量 `{}` 就抓不到，测试自己先失真了）。
  const onc = /h\.querySelector\('#dk-ns'\)\.onchange\s*=\s*function\s*\(e\)\s*\{([\s\S]*?)\n\s*\}\n/.exec(NORM)
  if (!onc) throw new Error('找不到 #dk-ns 处理器')
  const body = onc[1]
  state.__rosterSelKey = null
  const fakeLocalStorage = {
    getItem: (k) => { if (!ls.has(k)) return null; const v = ls.get(k); return typeof v === 'string' ? v : JSON.stringify(v) },
    setItem: (k, v) => { ls.set(k, String(v)) },
  }
  const switchFn = new Function(
    'state', 'localStorage', 'refreshAll', 'paintHead', 'rosterSelKey',
    body,
  )
  void switchFn
  // 真正的切号入口：先摆好模拟的事件，再跑真处理器
  function doSwitch(ns) {
    // 产品代码里 bumpViewGen / resetAccountScopedState 与切号处理器同作用域。
    // 其中 resetAccountScopedState **必须从产品源码里抽**，不能手写桩：
    // 手写桩里自己就有 `state.rosterSel = {}`，删掉产品代码那一行也测不出来（已用 revert-roster 反向验证证实是假绿）。
    const bumpViewGen = () => { state._viewGen = (state._viewGen || 0) + 1; return state._viewGen }
    // 把闭包里的 state 改成形参，否则函数体里的 state 在新作用域里不存在
    const _rasSrc = extractFn(NORM, 'function resetAccountScopedState(')
      .replace('function resetAccountScopedState(', 'function resetAccountScopedState(state, ')
    const resetAccountScopedState = new Function(_rasSrc + '\n;return resetAccountScopedState;')()
    if (typeof resetAccountScopedState !== 'function') throw new Error('resetAccountScopedState 抽失败')
    const e = { target: { value: ns } }
    const fn2 = new Function('e', 'state', 'localStorage', 'refreshAll', 'paintHead', 'rosterSelKey', 'bumpViewGen', 'resetAccountScopedState', body)
    fn2(e, state, fakeLocalStorage, () => {}, () => {}, (n) => 'qqs-roster-sel:' + (n || ''), bumpViewGen, () => resetAccountScopedState(state))
  }

  // 持久化的**行为**：从真源码里找出 rosterSelKey 的真身，再找出所有 setItem 用的键表达式
  const keyFnSrc = extractFn(NORM, 'function rosterSelKey(')
  const rosterSelKey = new Function('state', wrap(keyFnSrc))(state)
  const persistExprs = [...NORM.matchAll(/localStorage\.setItem\(\s*(rosterSelKey\(state\.ns\)|'qqs-roster-sel:'\s*\+\s*[^,)]+)\s*,\s*JSON\.stringify\(state\.rosterSel\)\)/g)].map((m) => m[1])
  const readExprs = [...NORM.matchAll(/localStorage\.getItem\(\s*(rosterSelKey\(state\.ns\)|'qqs-roster-sel:'\s*\+\s*[^,)]+)\s*\)/g)].map((m) => m[1])

  function persistSel() {
    if (!persistExprs.length) throw new Error('源码里没有按账号键写入 rosterSel 的地方')
    for (const ex of persistExprs) {
      // eslint-disable-next-line no-new-func
      const k = new Function('state', 'rosterSelKey', 'return (' + ex + ');')(state, rosterSelKey)
      ls.set(k, JSON.stringify(state.rosterSel))
    }
  }
  function readBackFor(ns) {
    const saved = state.ns
    state.ns = ns
    try {
      if (!readExprs.length) throw new Error('源码里没有按账号键读回 rosterSel 的地方')
      // eslint-disable-next-line no-new-func
      const k = new Function('state', 'rosterSelKey', 'return (' + readExprs[0] + ');')(state, rosterSelKey)
      return ls.has(k) ? JSON.parse(ls.get(k)) : {}
    } finally { state.ns = saved }
  }

  return {
    state, ls,
    setSel(obj) { state.rosterSel = Object.assign({}, obj) },
    selected() { return rosterSelectedTargets ? rosterSelectedTargets() : [] },
    /** 判勾选这一步本身（不经过台账过滤）：这个 key 当前算不算勾上 */
    rowStateFor(key) { return !!state.rosterSel[key] },
    switchAccount: doSwitch,
    persistSel,
    readBackFor,
  }
}