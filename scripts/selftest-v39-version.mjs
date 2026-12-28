// v39 回归：浮窗版本状态模型 + 真实客户端 loadVersion/paintHead（VM 提取真实函数，含标题 DOM 断言）。
// 不启动生产 DSH、不访问 npm。
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { buildVersionInfo } from '../dist/shared/version-info.js'

let pass = 0, failed = 0
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { failed++; console.log('  ✗ ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')) }
}

const REPO = process.cwd()
const CLIENT_SRC = readFileSync(join(REPO, 'client', 'qqbot-settings.js'), 'utf8')
const HOST_SRC = readFileSync(join(REPO, 'settings-host.js'), 'utf8')

function extractFn(source, header) {
  const i = source.indexOf(header)
  if (i < 0) throw new Error('找不到函数头: ' + header)
  const open = source.indexOf('(', i)
  let pd = 0, p = open
  while (p < source.length) {
    const ch = source[p]
    if (ch === '(') pd++
    else if (ch === ')') { pd--; if (pd === 0) break }
    else if (ch === "'" || ch === '"' || ch === '`') { const q = ch; p++; while (p < source.length && source[p] !== q) { if (source[p] === '\\') p++; p++ } }
    p++
  }
  const j = source.indexOf('{', p)
  let depth = 0, k = j
  while (k < source.length) {
    const ch = source[k]
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) break }
    else if (ch === "'" || ch === '"' || ch === '`') { const q = ch; k++; while (k < source.length && source[k] !== q) { if (source[k] === '\\') k++; k++ } }
    k++
  }
  if (depth !== 0) throw new Error('花括号没配平: ' + header)
  return source.slice(i, k + 1)
}

// ── [1] 服务端版本状态模型（纯函数） ──
console.log('[1] 服务端版本状态模型')
{
  const base = { running: '0.1.38', runningBuild: 'b1', installed: '0.1.38', installedBuild: 'b1', disk: '0.1.38', loadedAtMs: 1766000000000, generation: 3 }
  const a = buildVersionInfo(base)
  ok('初始一致：inSync/needRestart/summary/version', a.inSync === true && a.needRestart === false && a.summary === 'running-current' && a.version === '0.1.38' && a.running === '0.1.38' && a.installed === '0.1.38', a)
  const b = buildVersionInfo({ ...base, installed: '0.1.39', installedBuild: 'b2', disk: '0.1.39' })
  ok('保持浮窗打开期间升级：已安装新版本但运行仍旧，需重启', b.running === '0.1.38' && b.version === '0.1.39' && b.needRestart === true && b.inSync === false && /已安装 v0\.1\.39/.test(b.banner) && /运行 v0\.1\.38/.test(b.banner) && /需重启/.test(b.banner), b)
  ok('安装新包仍运行旧版：运行版本不随磁盘改写', b.displayVersion === '0.1.38', b.displayVersion)
  const c = buildVersionInfo({ ...base, running: '0.1.39', runningBuild: 'b2', installed: '0.1.39', installedBuild: 'b2', disk: '0.1.39' })
  ok('重启后同步：恢复 current 且无需重启', c.inSync === true && c.needRestart === false && c.summary === 'running-current', c)
  const d = buildVersionInfo({ ...base, runningBuild: 'b1', installedBuild: 'b2' })
  ok('同版本热更新（构建不同）标注内容已更新', d.contentChanged === true && d.needRestart === true && d.summary === 'content-changed' && /内容已更新/.test(d.banner), d)
  const e = buildVersionInfo({ ...base, running: '0.1.39', runningBuild: 'b2', installed: '0.1.38', installedBuild: 'b1', disk: '0.1.38' })
  ok('回滚低版本：不按版本大小丢弃合法降级', e.installed === '0.1.38' && e.running === '0.1.39' && e.needRestart === true && e.inSync === false, e)
  const f = buildVersionInfo({ ...base, running: '' })
  ok('运行版本未知不宣称需要重启', f.runningUnknown === true && f.needRestart === false && f.summary === 'running-unknown' && f.inSync === false, f)
  const g = buildVersionInfo({ ...base, remoteOk: false, remoteError: 'offline', remoteLatest: '' })
  ok('远端查询失败不影响本地显示', g.running === '0.1.38' && g.installed === '0.1.38' && g.inSync === true && g.remote.ok === false && g.remote.latest === '', g)
  const h = buildVersionInfo({ ...base, remoteOk: true, remoteLatest: '0.1.40' })
  ok('远端最新独立字段，不充当运行版本', h.remote.latest === '0.1.40' && h.running === '0.1.38' && h.version === '0.1.38', h)
  ok('运行版本证据仅标注 settings-host，不冒充核心/扩展已换代', h.components && h.components.settingsHost && h.components.settingsHost.running === '0.1.38' && h.components.botCore.status === 'not-verified', h.components)
}

// ── [2] 客户端真实 loadVersion / paintHead / versionHeadText（VM + 标题 DOM 断言） ──
console.log('[2] 客户端标题 DOM 与并发/生命周期')
const loadVersionSrc = extractFn(CLIENT_SRC, 'function loadVersion()')
const versionHeadTextSrc = extractFn(CLIENT_SRC, 'function versionHeadText()')
const paintHeadSrc = extractFn(CLIENT_SRC, 'function paintHead()')
const closePanelSrc = extractFn(CLIENT_SRC, 'function closePanel()')
const schedulePollSrc = extractFn(CLIENT_SRC, 'function scheduleVersionPoll()')
const bindEventsSrc = extractFn(CLIENT_SRC, 'function bindVersionEvents()')

function makeHead() {
  const kids = {}
  const h = {
    _html: '', _setCount: 0, _sig: '',
    set innerHTML(v) {
      this._html = String(v); this._setCount++
      const m = this._html.match(/id="dk-headmsg"[^>]*>([\s\S]*?)<\/span>/)
      kids['#dk-headmsg'] = { innerHTML: m ? m[1] : '', style: {} }
    },
    get innerHTML() { return this._html },
    querySelector(sel) {
      if (sel === '#dk-headmsg') return kids['#dk-headmsg'] || null
      if (sel === '#dk-ver-refresh' || sel === '#dk-full' || sel === '#dk-close' || sel === '#dk-ns') return { onclick: null, onchange: null, textContent: '' }
      return null
    },
  }
  return { h, kids }
}

function deferred() { let resolve, reject; const p = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise: p, resolve, reject } }

function makeClient(apiImpl) {
  const { h, kids } = makeHead()
  const panel = { style: {}, innerHTML: '', querySelector(sel) { return sel === '.dk-h' ? h : null }, classList: { toggle() { return false } } }
  const ball = { style: {} }
  const ctx = {
    state: { accts: [] }, open: true, panel, ball, QQS_WHALE_B64: 'AA', Date, Number, String, Promise, JSON, Math, console,
    esc: (s) => String(s), layoutPanel() {}, setTimeout, clearTimeout,
    api: apiImpl,
    paintHead: null, versionHeadText: null, loadVersion: null, closePanel: null,
  }
  vm.createContext(ctx)
  vm.runInContext([versionHeadTextSrc, paintHeadSrc, loadVersionSrc, closePanelSrc].join('\n'), ctx)
  const info = (over = {}) => buildVersionInfo({ running: '0.1.38', runningBuild: 'b1', installed: '0.1.38', installedBuild: 'b1', disk: '0.1.38', loadedAtMs: 1766000000000, generation: 1, ...over })
  return { ctx, state: ctx.state, h, kids, info }
}
const tick = () => new Promise((r) => setImmediate(r))

// 2.1 初始一致 + 标题显示运行版本
{
  const { ctx, state, h, info } = makeClient(async () => info())
  await ctx.loadVersion()
  const msg = () => h.querySelector('#dk-headmsg').innerHTML
  ok('初始一致：标题显示运行版本 v0.1.38，无重启提示', state.runningVersion === '0.1.38' && state.needRestart === false && /v0\.1\.38/.test(msg()) && !/需重启/.test(msg()), { state: state.pluginVersion, msg: msg() })
  const rebuilds = h._setCount
  // 2.2 保持浮窗打开期间升级
  ctx.api = async () => info({ installed: '0.1.39', installedBuild: 'b2', disk: '0.1.39' })
  await ctx.loadVersion()
  ok('保持打开期间升级：标题出现「已安装 v0.1.39，运行 v0.1.38，需重启」', /已安装 v0\.1\.39/.test(msg()) && /运行 v0\.1\.38/.test(msg()) && /需重启/.test(msg()), msg())
  ok('版本刷新只改标题/状态，不重建 header（保留输入/焦点/滚动）', h._setCount === rebuilds, { before: rebuilds, after: h._setCount })
  // 2.3 重启后同步
  ctx.api = async () => info({ running: '0.1.39', runningBuild: 'b2', installed: '0.1.39', installedBuild: 'b2', disk: '0.1.39', generation: 2 })
  await ctx.loadVersion()
  ok('重启后同步：标题显示 v0.1.39 且无重启提示', state.runningVersion === '0.1.39' && !state.needRestart && /v0\.1\.39/.test(msg()) && !/需重启/.test(msg()), msg())
  // 2.4 同版本热更新
  ctx.api = async () => info({ running: '0.1.39', runningBuild: 'b2', installed: '0.1.39', installedBuild: 'b3', generation: 3 })
  await ctx.loadVersion()
  ok('同版本内容更新：标题提示内容已更新需重启', /内容已更新/.test(msg()) && /需重启/.test(msg()), msg())
  // 保持 exact 断言：与规范一致，不再出现别的含糊文案
  // 2.5 回滚低版本
  ctx.api = async () => info({ running: '0.1.39', runningBuild: 'b2', installed: '0.1.38', installedBuild: 'b1', disk: '0.1.38', generation: 4 })
  await ctx.loadVersion()
  ok('回滚低版本：标题如实显示 已安装 0.1.38 / 运行 0.1.39，不被版本大小丢弃', /已安装 v0\.1\.38/.test(msg()) && /运行 v0\.1\.39/.test(msg()), msg())
  // 2.6 账户切换：刷新标题不丢版本，并切换账号选项
  state.accts = [{ ns: 'A', appId: '1001', disabled: false }]; state.ns = 'A'
  ctx.paintHead()
  state.accts = [{ ns: 'B', appId: '2002', disabled: false }]; state.ns = 'B'
  ctx.paintHead()
  ok('切账号后标题仍显示正确版本并保留新账号选项', /v0\.1\.39/.test(msg()) && /value="B"/.test(h.innerHTML), { msg: msg(), hasB: /value="B"/.test(h.innerHTML) })
  // 2.7 关闭后响应不回写
  const d = deferred()
  ctx.api = () => d.promise
  const p = ctx.loadVersion()
  ctx.closePanel()
  d.resolve(info({ running: '0.1.99', installed: '0.1.99', installedBuild: 'bz', disk: '0.1.99' }))
  await p; await tick()
  ok('关闭面板后迟到的版本响应不得回写状态', state.runningVersion === '0.1.39', state.runningVersion)
  // 重新打开后正常刷新
  ctx.open = true
  ctx.api = async () => info({ running: '0.1.39', runningBuild: 'b2', installed: '0.1.40', installedBuild: 'b4', disk: '0.1.40', generation: 5 })
  await ctx.loadVersion()
  ok('关闭重开后可正常刷新版本', state.needRestart === true && /已安装 v0\.1\.40/.test(msg()), msg())
}

// 2.8 旧响应最后返回（真实 loadVersion 两次调用倒序完成）
{
  const pending = []
  const { ctx, state, h, info } = makeClient(() => new Promise((resolve) => pending.push(resolve)))
  ctx.loadVersion(); ctx.loadVersion()
  const first = pending[0], second = pending[1]
  second(info({ running: '0.1.38', installed: '0.1.38', installedBuild: 'b1', disk: '0.1.38' }))
  await tick()
  first(info({ running: '0.1.37', installed: '0.1.37', installedBuild: 'b0', disk: '0.1.37' }))
  await tick(); await tick()
  ok('旧响应最后返回不覆盖新版本（显示 0.1.38）', state.pluginVersion === '0.1.38' && state.runningVersion === '0.1.38' && /v0\.1\.38/.test(h.querySelector('#dk-headmsg').innerHTML), { pluginVersion: state.pluginVersion, runningVersion: state.runningVersion })
}

// 2.9 网络失败保留最后成功信息并标过期，恢复后自动纠正
{
  const { ctx, state, h, info } = makeClient(async () => info())
  await ctx.loadVersion()
  ctx.api = async () => { throw new Error('fetch failed') }
  await ctx.loadVersion()
  const staleMsg = h.querySelector('#dk-headmsg').innerHTML
  ok('网络失败保留上次成功版本并标记过期/时间', state.pluginVersion === '0.1.38' && state.versionStale === true && /版本信息过期/.test(staleMsg) && /上次/.test(staleMsg), { state: state.pluginVersion, staleMsg })
  ctx.api = async () => info({ running: '0.1.39', runningBuild: 'b2', installed: '0.1.39', installedBuild: 'b2', disk: '0.1.39', generation: 2 })
  await ctx.loadVersion()
  const backMsg = h.querySelector('#dk-headmsg').innerHTML
  ok('接口恢复后自动纠正版本并清除过期标记', state.runningVersion === '0.1.39' && state.versionStale === false && /v0\.1\.39/.test(backMsg) && !/版本信息过期/.test(backMsg), backMsg)
}

// 2.10 手动刷新 / 可见性 / 焦点 / 30s 兜底轮询 / 十次热重载无重复定时器和事件
{
  let apiCalls = 0
  const { ctx, state, info } = makeClient(async () => { apiCalls++; return info() })
  const listeners = { doc: {}, win: {} }
  const timers = new Map(); let nextTimer = 1
  const fakeWindow = {
    addEventListener(n, fn) { (listeners.win[n] = listeners.win[n] || []).push(fn) },
  }
  const fakeDocument = {
    hidden: false,
    addEventListener(n, fn) { (listeners.doc[n] = listeners.doc[n] || []).push(fn) },
  }
  const fakeSetInterval = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id }
  const fakeClearInterval = (id) => { timers.delete(id) }
  const vctx = {
    state, open: true, panel: null, loadVersion: ctx.loadVersion, paintHead: ctx.paintHead,
    window: fakeWindow, document: fakeDocument, Promise, Date, Number, String, JSON, Math, console,
    setInterval: fakeSetInterval, clearInterval: fakeClearInterval,
  }
  vm.createContext(vctx)
  vm.runInContext('function refreshVersionNow() { if (open) loadVersion() }', vctx)
  vm.runInContext([schedulePollSrc, bindEventsSrc].join('\n'), vctx)
  // 模拟十次热重载：每次重跑监听绑定与轮询调度
  for (let i = 0; i < 10; i++) { vctx.bindVersionEvents(); vctx.scheduleVersionPoll() }
  const allListeners = [].concat(listeners.win.focus || [], listeners.win.pageshow || [], listeners.doc.visibilitychange || [])
  ok('十次热重载后事件监听不重复（focus/pageshow/visibility 各 1 个）', (listeners.win.focus || []).length === 1 && (listeners.win.pageshow || []).length === 1 && (listeners.doc.visibilitychange || []).length === 1, { win: Object.keys(listeners.win).map((k) => k + ':' + listeners.win[k].length), doc: Object.keys(listeners.doc).map((k) => k + ':' + listeners.doc[k].length), all: allListeners.length })
  ok('十次热重载后只保留 1 个 30 秒轮询定时器', timers.size === 1 && [...timers.values()][0].ms === 30000, { size: timers.size, timers: [...timers.values()] })
  // 事件触发：可见性恢复
  apiCalls = 0
  fakeDocument.hidden = false
  ;(listeners.doc.visibilitychange || []).forEach((fn) => fn())
  await tick(); await tick()
  ok('重新可见立即刷新版本（本地接口正常响应即反映）', apiCalls === 1, apiCalls)
  // 焦点恢复
  apiCalls = 0
  ;(listeners.win.focus || []).forEach((fn) => fn())
  await tick(); await tick()
  ok('恢复焦点立即刷新版本', apiCalls === 1, apiCalls)
  // 无事件时一个轮询周期内更新
  apiCalls = 0
  const timer = [...timers.values()][0]
  timer.fn()
  await tick(); await tick()
  ok('无事件时 30 秒兜底轮询一个周期内刷新', apiCalls === 1, apiCalls)
  // 关闭后轮询不发请求
  apiCalls = 0; vctx.open = false
  timer.fn(); await tick()
  ok('面板关闭期间轮询不触发请求', apiCalls === 0, apiCalls)
}

// 2.11 手动刷新按钮（真实 paintHead 绑定）
{
  const { ctx, state, h, info } = makeClient(async () => info())
  await ctx.loadVersion()
  let calls = 0
  ctx.api = async () => { calls++; return info({ installed: '0.1.39', installedBuild: 'b2', disk: '0.1.39' }) }
  // 重新渲染 header 取得真实刷新按钮
  h._sig = ''
  ctx.paintHead()
  // 通过源码绑定检查按钮存在且标题包含手动刷新入口
  ok('标题区提供手动刷新入口 id=dk-ver-refresh', /dk-ver-refresh/.test(h.innerHTML), h.innerHTML.slice(0, 120))
  ok('loadVersion 走 api(\'version\') 且 api 对 version 关闭缓存', loadVersionSrc.includes("api('version')") && /path === 'version'\) fetchOpts\.cache = 'no-store'/.test(CLIENT_SRC), true)
}

// 2.12 服务端入口静态契约
{
  ok('version 接口禁用陈旧缓存（no-store）', /\/api\/qqbot-settings\/version[\s\S]*?no-store/.test(HOST_SRC), true)
  ok('version 接口使用统一状态模型 buildVersionInfo', /buildVersionInfo\(/.test(HOST_SRC) && /version-info\.js/.test(HOST_SRC), true)
  ok('运行版本来自 LOADED_VERSION 而非磁盘', /const running = LOADED_VERSION/.test(HOST_SRC), true)
  ok('远端查询独立且带失败兜底（queryRemoteLatest catch）', /async function queryRemoteLatest/.test(HOST_SRC) && /catch \(e\)[\s\S]{0,120}remoteVersionCache/.test(HOST_SRC), true)
  ok('活动安装目标从 profile 的安装目录解析', /readInstalledTarget\(/.test(HOST_SRC) && /local-plugins/.test(HOST_SRC) && /node_modules/.test(HOST_SRC), true)
}

// ── [3] 真实浏览器（Edge/Chrome headless）渲染标题 DOM ──
console.log('[3] 真实浏览器 DOM 渲染标题')
{
  const exe = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
  if (!exe) {
    console.log('  ⚠ 未找到本机 Edge/Chrome，跳过真实 DOM 渲染（Node VM 已覆盖其余断言）')
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'qq-v39-dom-'))
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="panel"><div class="dk-h"></div><div class="dk-body"><input id="keep" value="draft-text"></div></div>
<pre id="result">PENDING</pre>
<script>
(function(){
  var panel = document.getElementById('panel');
  var ball = {style:{}};
  var open = true;
  var state = { accts: [], ns: 'A' };
  var QQS_WHALE_B64 = 'AA';
  function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
  function layoutPanel(){}
  function closePanel(){}
  var pending = [];
  function api(){ return new Promise(function(res){ pending.push(res) }) }
  ${versionHeadTextSrc}
  ${paintHeadSrc}
  ${loadVersionSrc}
  function info(o){ o=o||{}; var running=o.running||'0.1.38', installed=o.installed||running; var nr=running!==installed;
    return { ok:true, version:installed, installed:installed, running:running, needRestart:nr, inSync:!nr,
      summary:nr?'restart-needed':'running-current', banner:'', contentChanged:false, buildId:'b', generation:1,
      loadedAt:'2026-12-27T00:00:00.000Z', remote:{latest:'',ok:false,error:''} }; }
  function wait(){ return new Promise(function(r){ setTimeout(r, 0) }) }
  (async function(){
    var res = {};
    loadVersion();
    pending.shift()(info({running:'0.1.38',installed:'0.1.38'}));
    await wait(); await wait();
    res.initial = (document.getElementById('dk-headmsg')||{}).textContent || '';
    loadVersion(); loadVersion();
    var first = pending.shift(), second = pending.shift();
    second(info({running:'0.1.39',installed:'0.1.39'}));
    await wait(); await wait();
    first(info({running:'0.1.38',installed:'0.1.38'}));
    await wait(); await wait();
    res.lateOld = (document.getElementById('dk-headmsg')||{}).textContent || '';
    var inp = document.getElementById('keep'); inp.value = 'draft-text'; inp.focus();
    loadVersion();
    pending.shift()(info({running:'0.1.39',installed:'0.1.40'}));
    await wait(); await wait();
    res.upgrade = (document.getElementById('dk-headmsg')||{}).textContent || '';
    res.inputKept = (document.getElementById('keep') === inp && inp.value === 'draft-text');
    res.hasRefresh = !!document.getElementById('dk-ver-refresh');
    document.getElementById('result').textContent = JSON.stringify(res);
  })();
})();
</script></body></html>`
    writeFileSync(join(dir, 'index.html'), html, 'utf8')
    const args = ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--user-data-dir=' + join(dir, 'profile'), '--virtual-time-budget=6000', '--dump-dom', 'file:///' + join(dir, 'index.html').replace(/\\/g, '/')]
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 45000, windowsHide: true })
    const out = String(r.stdout || '')
    const m = out.match(/<pre id="result">([\s\S]*?)<\/pre>/)
    let data = null
    if (m) {
      try {
        data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'))
      } catch { data = null }
    }
    ok('真实浏览器渲染：初始标题显示运行版本 v0.1.38', !!data && /v0\.1\.38/.test(data.initial) && !/需重启/.test(data.initial), data)
    ok('真实浏览器渲染：旧响应最后返回不覆盖新版本（标题 v0.1.39）', !!data && /v0\.1\.39/.test(data.lateOld) && !/v0\.1\.38/.test(data.lateOld), data && data.lateOld)
    ok('真实浏览器渲染：升级后标题显示 已安装 v0.1.40 / 运行 v0.1.39 / 需重启', !!data && /已安装 v0\.1\.40/.test(data.upgrade) && /运行 v0\.1\.39/.test(data.upgrade) && /需重启/.test(data.upgrade), data && data.upgrade)
    ok('真实浏览器渲染：刷新只改标题，输入值与输入节点保持不变，刷新按钮存在', !!data && data.inputKept === true && data.hasRefresh === true, data)
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

console.log(`\nselftest-v39-version: 通过 ${pass} 项，失败 ${failed} 项`)
if (failed) process.exitCode = 1
