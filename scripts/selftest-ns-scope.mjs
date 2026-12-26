/**
 * selftest-ns-scope.mjs — U1-STORE 第 2 块（ns 归属）+ U2-GROUP 实证回归
 *
 * 为什么要有这一份：
 *   v4 第 54 行：设置页改 A、浮窗切 B、旧请求后到、磁盘回读、消费者实际执行、重启再验。
 *   v4 第 40-41 行：/group/target-groups 的读写都必须带正确 ns；旧的无归属分组**不许**
 *   自动推送到当前账号；保存失败必须显示出来，禁止静默成功。
 *
 * 做法（不是正则搜源码）：
 *   把 client 里的 api()/apiPost()/saveTgGroups()/loadTgGroupsFromHost()/loadModules()
 *   连同它们的直接依赖抽进一个 Function 沙盒，注入**伪 fetch**，
 *   然后断言"实际发出去的请求"是什么。这样断言的是行为，不是字符串长相。
 *
 *   注意：这份文件里所有"结构断言"都标了【弱证据】，真证据是下面沙盒里的行为断言。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ★ R2-PORTABLE 2026-12-20：以前写死 'F:/qqbot/client/qqbot-settings.js'，
//   换台机器/换 checkout 路径直接 ENOENT。改成从本文件位置推仓库根。
const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const REPO = join(__here, '..');
const CLIENT = join(REPO, 'client', 'qqbot-settings.js');
const src = readFileSync(CLIENT, 'utf8');
const NORM = src.split('\r\n').join('\n');

let pass = 0, fail = 0;
const rows = [];
function ok(name, fn) {
  try { fn(); pass++; rows.push(`  ✓ ${name}`); }
  catch (e) { fail++; rows.push(`  ✗ ${name}\n      ${(e && e.message) || e}`); }
}
// 异步用例：失败只记一笔，不打断后面的用例（否则一个红就看不到其余红）
const pendingCases = [];
function okAsync(name, fn) { pendingCases.push({ name, fn }); }
function eq(a, b, msg) { assert.deepEqual(a, b, `${msg}  ← 实际 ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`); }

/** 用花括号配对抽函数体（不要用 indexOf('\n  }') —— 会在嵌套对象处截断）
 *  ★ 必须先跳过参数列表再找函数体的 `{`：像 `f({ ns, scope })` 这种解构参数，
 *    参数里的 `{` 会先被 indexOf 命中，配对立刻结束，只抽到函数头。 */
function extractFn(source, header) {
  const i = source.indexOf(header);
  if (i < 0) throw new Error(`找不到函数头: ${header}`);
  const open = source.indexOf('(', i);
  if (open < 0) throw new Error(`函数头后没有 ( : ${header}`);
  let pd = 0, p = open;
  while (p < source.length) {
    const ch = source[p];
    if (ch === '(') pd++;
    else if (ch === ')') { pd--; if (pd === 0) break; }
    else if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch; p++;
      while (p < source.length && source[p] !== q) { if (source[p] === '\\') p++; p++; }
    }
    p++;
  }
  if (pd !== 0) throw new Error(`参数列表没配平: ${header}`);
  let j = source.indexOf('{', p);
  if (j < 0) throw new Error(`函数头后没有 { : ${header}`);
  let depth = 0, k = j;
  while (k < source.length) {
    const ch = source[k];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) break; }
    else if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch; k++;
      while (k < source.length && source[k] !== q) { if (source[k] === '\\') k++; k++; }
    }
    k++;
  }
  if (depth !== 0) throw new Error(`花括号没配平: ${header}`);
  return source.slice(i, k + 1);
}

console.log('U1-STORE ns 归属 + U2-GROUP 目标分组自检\n');

// ══════════════════════════════════════════════════════════════════
// 沙盒：一个只能记账的假 fetch
// ══════════════════════════════════════════════════════════════════
function makeSandbox(opts = {}) {
  const calls = [];
  const fakeFetch = (url, init) => {
    // ★ 关键：任何"把 Promise 当 URL"的调用都会在这里现原形
    const s = String(url);
    calls.push({
      url: s,
      method: (init && init.method) || 'GET',
      body: (init && init.body) || null,
    });
    const reply = opts.reply ? opts.reply(s, init) : { ok: true };
    return Promise.resolve({
      json: () => Promise.resolve(reply),
      ok: true,
    });
  };
  // 伪 AbortController：只用 setTimeout 也能跑，但这里让超时永不触发（避免用例互相干扰）
  const fakeAC = class { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } };

  const apiSrc = extractFn(NORM, 'function api(path, q, timeoutMs)');
  const apiPostSrc = extractFn(NORM, 'function apiPost(path, body, timeoutMs)');
  const saveSrc = extractFn(NORM, 'function saveTgGroups()');
  const loadTgSrc = extractFn(NORM, 'function loadTgGroupsFromHost()');
  const loadModSrc = extractFn(NORM, 'function loadModules()');

  const body = `
    // 复刻真实文件里模块顶层的那一段：从 localStorage 恢复分组缓存
    // （这段在真实代码里也在 saveTgGroups 之前，所以一起搬进来才算同一个场景）
    try {
      var _tg = localStorage.getItem('qqs-target-groups')
      if (_tg) { var _tgo = JSON.parse(_tg); if (Array.isArray(_tgo)) state.tgGroups = _tgo }
    } catch (e0) {}
    ${apiSrc}
    ${apiPostSrc}
    ${saveSrc}
    ${loadTgSrc}
    ${loadModSrc}
    return { api, apiPost, saveTgGroups, loadTgGroupsFromHost, loadModules, state, panel };
  `;
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    'fetch', 'AbortController', 'localStorage', 'setTimeout', 'clearTimeout',
    'paintTgSyncErr', 'paintBody', 'applyModules', 'open', 'state', 'panel', 'esc',
    body,
  );
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const state = {
    ns: '', tgGroups: [], tgSyncErr: '', tgDirty: false,
    modulesData: null, tab: 'chat', tgCur: '',
  };
  Object.assign(state, opts.state || {});
  if (opts.preset) {
    for (const [k, v] of Object.entries(opts.preset)) store.set(k, v);
  }
  let panelObj = null;
  const paintTgSyncErrCalls = [];
  const got = factory.call(
    {},
    fakeFetch, fakeAC, localStorage, setTimeout, clearTimeout,
    () => { paintTgSyncErrCalls.push(1); },
    () => {}, () => false, opts.open === true,
    state, panelObj, (v) => String(v == null ? '' : v),
  );
  return { ...got, calls, store, state, paintTgSyncErrCalls };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// ══════════════════════════════════════════════════════════════════
// 1. api()/apiPost() 本身不补 ns —— 所以每个调用点都必须自己带
// ══════════════════════════════════════════════════════════════════
console.log('[1] api/apiPost 不自动补 ns（调用点必须自己带）');
okAsync("api 自己不该偷偷拼 ns", async () => {
    const sb = makeSandbox({ state: { ns: 'bot-B' } });
    await sb.api('modules');
    eq(sb.calls[0].url, '/api/qqbot-settings/modules', 'api 自己不该偷偷拼 ns');
});

// ══════════════════════════════════════════════════════════════════
// 2. 浮窗 loadModules：按当前账号读
// ══════════════════════════════════════════════════════════════════
console.log('[2] 浮窗模块清单：读的是当前账号那一份');
okAsync("只该发一次请求", async () => {
    const sb = makeSandbox({ state: { ns: 'bot-B' } });
    await sb.loadModules();
    eq(sb.calls.length, 1, '只该发一次请求');
    eq(sb.calls[0].url, '/api/qqbot-settings/modules?ns=bot-B', '读模块必须带当前账号');
});
okAsync("没账号时不许拼 ?ns=", async () => {
    // 没有账号（单账号部署）时不能硬拼一个空的 ns=
    const sb = makeSandbox({ state: { ns: '' } });
    await sb.loadModules();
    eq(sb.calls[0].url, '/api/qqbot-settings/modules', '没账号时不许拼 ?ns=');
});

// ══════════════════════════════════════════════════════════════════
// 3. 保存目标分组：一次、正确方向、正确 ns  ★U2-GROUP 核心
// ══════════════════════════════════════════════════════════════════
console.log('[3] 保存目标分组（U2-GROUP：fetch(api(...)) 把 Promise 当 URL）');
okAsync("3.1 保存一次只发一次请求（不许 Promise 当 URL）", async () => {
    const sb = makeSandbox({ state: { ns: 'bot-A', tgGroups: [{ id: 'g1', name: '常用', members: [] }] } });
    sb.saveTgGroups();
    await tick();
    eq(sb.calls.length, 1, `保存一次只该发一次请求，实际 ${sb.calls.length} 次：${JSON.stringify(sb.calls.map((c) => c.method + ' ' + c.url))}`);
    eq(sb.calls[0].method, 'POST', '保存必须是 POST');
    eq(sb.calls[0].url, '/api/qqbot-settings/group/target-groups', `不许出现 [object Promise]（实际 ${sb.calls[0].url}）`);
    eq(sb.calls[0].url.includes('[object'), false, 'URL 里不许有 [object Promise]');
    const body = JSON.parse(sb.calls[0].body);
    eq(body.ns, 'bot-A', 'POST 必须带当前账号');
    eq(body.groups.length, 1, '要带上分组内容');
});
okAsync("disk-full", async () => {
    // 保存失败必须能被看见（以前是静默丢）
    const sb = makeSandbox({ state: { ns: 'bot-A', tgGroups: [] }, reply: () => ({ ok: false, error: 'disk-full' }) });
    sb.saveTgGroups();
    await tick(); await tick();
    eq(sb.state.tgSyncErr.includes('disk-full'), true, `保存失败要说出原因，实际 "${sb.state.tgSyncErr}"`);
    eq(sb.paintTgSyncErrCalls.length > 0, true, '保存失败要真的去刷新界面提示');
});
okAsync("成功后要把旧错误清掉", async () => {
    // 保存成功要清掉旧错误（否则修好了还一直红着）
    const sb = makeSandbox({ state: { ns: 'bot-A', tgGroups: [], tgSyncErr: '上次失败' } });
    sb.saveTgGroups();
    await tick(); await tick();
    eq(sb.state.tgSyncErr, '', '成功后要把旧错误清掉');
});

// ══════════════════════════════════════════════════════════════════
// 4. 从服务端读分组：按当前账号、不许 Promise 当 URL
// ══════════════════════════════════════════════════════════════════
console.log('[4] 读目标分组：带当前账号，且真的读到了服务端');
okAsync("4.1 读分组带当前账号并真的显示", async () => {
    const sb = makeSandbox({
      state: { ns: 'bot-B' },
      reply: () => ({ ok: true, groups: [{ id: 'h1', name: 'B的分组', members: ['group:1'] }] }),
    });
    sb.loadTgGroupsFromHost();
    await tick(); await tick();
    eq(sb.calls.length, 1, `读一次只该发一次请求，实际 ${sb.calls.length}`);
    eq(sb.calls[0].url, '/api/qqbot-settings/group/target-groups?ns=bot-B', '读分组必须带当前账号');
    eq(sb.calls[0].url.includes('[object'), false, 'URL 里不许有 [object Promise]');
    eq(sb.state.tgGroups.map((g) => g.id), ['h1'], '服务端的分组要真的显示出来');
});

// ══════════════════════════════════════════════════════════════════
// 5. ★ v4 第 41 行：无归属旧缓存**不许**自动推送到当前账号
// ══════════════════════════════════════════════════════════════════
console.log('[5] 旧的无归属分组：只显示，不自动上传');
okAsync("5.1 无归属旧分组不许自动上传", async () => {
    // 服务端这个账号还没有分组，本机 localStorage 里躺着改版前留下的旧分组
    const legacy = JSON.stringify([{ id: 'old', name: '改版前的组', members: ['group:9'] }]);
    const sb = makeSandbox({
      state: { ns: 'bot-B' },
      preset: { 'qqs-target-groups': legacy },
      reply: () => ({ ok: true, groups: [] }),
    });
    sb.loadTgGroupsFromHost();
    await tick(); await tick(); await tick();
    const posts = sb.calls.filter((c) => c.method === 'POST');
    eq(posts.length, 0, `无归属旧分组不许被自动 POST 上去，实际发了 ${JSON.stringify(posts.map((p) => p.url + ' ' + p.body))}`);
    eq(sb.state.tgSyncErr.includes('不会自动上传'), true, `要明确告诉主人这些组只在本机，实际 "${sb.state.tgSyncErr}"`);
});
okAsync("5.2 只是打开浮窗不许把并集灌回", async () => {
    // 两边都有：合并结果 ≠ 服务端，但本会话没动过 → 不许回写（否则删掉的组会复活）
    const legacy = JSON.stringify([{ id: 'x', name: '本地独有', members: [] }]);
    const sb = makeSandbox({
      state: { ns: 'bot-B', tgDirty: false },
      preset: { 'qqs-target-groups': legacy },
      reply: () => ({ ok: true, groups: [{ id: 'y', name: '服务端', members: [] }] }),
    });
    sb.loadTgGroupsFromHost();
    await tick(); await tick(); await tick();
    const posts = sb.calls.filter((c) => c.method === 'POST');
    eq(posts.length, 0, `只是打开浮窗不该把并集灌回服务端，实际发了 ${JSON.stringify(posts.map((p) => p.url))}`);
});
okAsync("真改过就要能同步上去（否则等于把同步功能关死）", async () => {
    // 本会话真的改过分组（tgDirty）→ 该推的时候还是要推，别一刀切禁掉
    const sb = makeSandbox({
      state: { ns: 'bot-B', tgDirty: true },
      preset: { 'qqs-target-groups': JSON.stringify([{ id: 'x', name: '本地独有', members: [] }]) },
      reply: () => ({ ok: true, groups: [{ id: 'y', name: '服务端', members: [] }] }),
    });
    sb.loadTgGroupsFromHost();
    await tick(); await tick(); await tick();
    const posts = sb.calls.filter((c) => c.method === 'POST');
    eq(posts.length, 1, '真改过就要能同步上去（否则等于把同步功能关死）');
    const b = JSON.parse(posts[0].body);
    eq(b.ns, 'bot-B', '推回去也要带当前账号');
    eq(b.groups.length, 2, '推的是合并后的两份');
});

// ══════════════════════════════════════════════════════════════════
// 6. 【弱证据】设置页的开关也用同一账号（静态结构断言，真证据在下面真跑）
// ══════════════════════════════════════════════════════════════════
console.log('[6] 设置页 FeatureSwitches 的 ns 传递【弱证据】');
{
  ok('6.1 渲染点把 ctx.ns 传进 FeatureSwitches', () => {
    assert.match(NORM, /h\(FeatureSwitches, \{ ns: \(ctx && ctx\.ns\) \|\| '' \}\)/);
  });
  ok('6.2 FeatureSwitches 读和写都拼了 ns', () => {
    const fn = extractFn(NORM, 'function FeatureSwitches(props)');
    assert.match(fn, /var nsq = ns \? '\?ns=' \+ encodeURIComponent\(ns\) : ''/);
    assert.match(fn, /'\/api\/qqbot-settings\/modules' \+ nsq/);
    assert.match(fn, /ns: ns \}/);
  });
  ok('6.3 ns 变了要重读（useEffect 依赖 [ns] 不是 []）', () => {
    const fn = extractFn(NORM, 'function FeatureSwitches(props)');
    assert.match(fn, /useEffect\(load, \[ns\]\)/);
    assert.equal(/useEffect\(load, \[\]\)/.test(fn), false, '还残留 useEffect(load, [])');
  });
  ok('6.4 成功后以服务端回读值为准，不再直接信 want', () => {
    const fn = extractFn(NORM, 'function FeatureSwitches(props)');
    assert.match(fn, /typeof j\.enabled === 'boolean'/);
    assert.match(fn, /real !== want/);
  });
}

// ══════════════════════════════════════════════════════════════════
// 7. 浮窗模块开关：pending/applied 四态不能再一律说"立刻生效"
// ══════════════════════════════════════════════════════════════════
console.log('[7] 浮窗开关提示：已保存 / 已应用 / 等待重启 / 失败 要分开说');
{
  ok('7.1 bindModules 的 POST 带 ns', () => {
    const fn = extractFn(NORM, 'function bindModules()');
    assert.match(fn, /apiPost\('modules', state\.ns \? \{ id: id, enabled: want, ns: state\.ns \}/);
  });
  ok('7.2 失败/等待重启不再写"立刻生效"', () => {
    const fn = extractFn(NORM, 'function bindModules()');
    assert.match(fn, /j\.pending/, '要认 pending');
    assert.match(fn, /已保存，等待重启生效/);
    assert.match(fn, /没落盘/);
    // 旧写法：无条件 (want ? '已开启 ' : '已关闭 ') + id + ' · 立刻生效'
    assert.equal(/hint\.textContent = \(want \? '已开启 ' : '已关闭 '\) \+ id \+ ' · 立刻生效'/.test(fn), false,
      '还残留无条件"立刻生效"');
  });
  ok('7.3 复查请求也带 ns', () => {
    const fn = extractFn(NORM, 'function bindModules()');
    assert.match(fn, /api\('modules' \+ \(state\.ns \? '\?ns=' \+ encodeURIComponent\(state\.ns\) : ''\)\)/);
  });
}

// ══════════════════════════════════════════════════════════════════
// [8] 浮窗的标签/卡片缓存也要按账号分（U2-GROUP 收尾）
//   qqs-dock-hidden-tabs / qqs-dock-modules-on 是 applyModules() 从 /modules 算出来的投影缓存。
//   危害不是"数据泄露"（下次打开会被重算覆盖），而是 **切了账号但 /modules 没回来时，
//   屏幕上留着上一个账号的标签和卡片**。所以键要带账号，且**不许**回落到旧全局键。
// ══════════════════════════════════════════════════════════════════
{
  // 真跑：把 dockCacheKey 抽出来，配上不同的 state.ns 看它产出什么键
  const src = extractFn(NORM, 'function dockCacheKey(base)');
  const makeKeyer = (ns) => new Function('state', src + '\nreturn dockCacheKey;')({ ns });

  ok('8.1 有账号时键带账号后缀', () => {
    const k = makeKeyer('bot-B');
    assert.equal(k('qqs-dock-hidden-tabs'), 'qqs-dock-hidden-tabs:bot-B');
    assert.equal(k('qqs-dock-modules-on'), 'qqs-dock-modules-on:bot-B');
  });

  ok('8.2 两个账号拿到的是不同的键（不会互相覆盖）', () => {
    const a = makeKeyer('bot-A')('qqs-dock-hidden-tabs');
    const b = makeKeyer('bot-B')('qqs-dock-hidden-tabs');
    assert.notEqual(a, b);
  });

  ok('8.3 无账号时就是裸键（兼容默认账号）', () => {
    assert.equal(makeKeyer('')('qqs-dock-modules-on'), 'qqs-dock-modules-on');
    assert.equal(makeKeyer(undefined)('qqs-dock-modules-on'), 'qqs-dock-modules-on');
  });

  // 真跑读写：模拟"先以 A 登录写入，再切 B 打开"，确认 B 读不到 A 的缓存
  ok('8.4 切账号读不到上个账号的缓存（这是本条的意义）', () => {
    const store = new Map();
    const ls = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    };
    const write = (ns, obj) => {
      const k = makeKeyer(ns);
      ls.setItem(k('qqs-dock-hidden-tabs'), JSON.stringify(obj));
    };
    const read = (ns) => {
      const k = makeKeyer(ns);
      try { const r = ls.getItem(k('qqs-dock-hidden-tabs')); return r ? JSON.parse(r) : {}; } catch { return {}; }
    };
    write('bot-A', { video: true });
    assert.deepEqual(read('bot-A'), { video: true }, 'A 自己还读得到');
    assert.deepEqual(read('bot-B'), {}, 'B 不该看到 A 藏了哪些标签');
  });

  ok('8.5 不许回落到旧的无账号全局键（旧键不知道是谁的）', () => {
    // 源码里读侧只认 dockCacheKey(...) 算出来的键，没有任何一处裸读旧键
    const raw = /localStorage\.getItem\(\s*['"]qqs-dock-(hidden-tabs|modules-on)['"]\s*\)/.test(NORM);
    assert.equal(raw, false, '还有裸读旧全局键的地方');
  });

  ok('8.6 写侧也必须带账号（否则 A 的缓存被 B 覆盖）', () => {
    const rawW = /localStorage\.setItem\(\s*['"]qqs-dock-(hidden-tabs|modules-on)['"]\s*,/.test(NORM);
    assert.equal(rawW, false, '还有裸写旧全局键的地方');
  });

  ok('8.7 ★ 真跑 applyModules：写入的键带当前账号', () => {
    // 不只是搜源码 —— 把 applyModules 抽出来真跑一遍，看它往哪个键写。
    const fn = extractFn(NORM, 'function applyModules(j)');
    const written = [];
    const sandbox = new Function(
      'state', 'localStorage', 'DOCK_TABS', 'dockCacheKey', 'paintBody',
      `var dockHidden = {}; var moduleOn = {};
       ${fn}
       return applyModules;`,
    )(
      { ns: 'bot-B', tab: 'chat' },
      { setItem: (k, v) => written.push(k), getItem: () => null },
      [{ key: 'video' }],
      (b) => b + ':bot-B',
      () => {},
    );
    sandbox({ ok: true, modules: [{ id: 'video', enabled: false, dock: ['video'] }] });
    assert.ok(written.length >= 1, '一次都没写');
    assert.ok(written.every((k) => k.endsWith(':bot-B')),
      '写到不带账号的键上了：' + JSON.stringify(written));
  });
}

// ══════════════════════════════════════════════════════════════════
// [8] 视图代次：切账号时在飞的旧响应必须被丢弃（P0-B 防串号）
//
// 起因（主人实测）：账号 A 的群/私聊/草稿会出现在账号 B 的界面上。
// 机制：loadGroups / loadC2cs / sendNow 发起时记下「代次|账号」，响应回来时账号变了就整个丢掉。
// 这里直接跑**真实函数源码**，只注入假 api / 假 state，不按行号断言。
// ══════════════════════════════════════════════════════════════════
{
  // 抽出三个真实函数，装进同一个作用域（它们要共享同一个 state 才能互相验证）
  const srcLoadGroups = extractFn(NORM, 'function loadGroups()');
  const srcLoadC2cs = extractFn(NORM, 'function loadC2cs()');
  const srcSendNow = extractFn(NORM, 'function sendNow()');

  // 用假 api/apiPost 搭一个能手工控制"响应什么时候回来"的沙箱
  function makeSandbox(initialState, dataDir) {
    const pendingApi = [];
    const pendingPost = [];
    const st = Object.assign({ _viewGen: 0, ns: 'A' }, initialState);
    const box = new Function(
      'state', 'paintBody', 'curDataDir', 'api', 'apiPost',
      `${srcLoadGroups}
       ${srcLoadC2cs}
       ${srcSendNow}
       return { loadGroups, loadC2cs, sendNow };`,
    )(
      st,
      () => {},
      () => dataDir || '',
      (p, q) => new Promise((r) => pendingApi.push({ p, q, r })),
      (p, body) => new Promise((r) => pendingPost.push({ p, body, r })),
    );
    return { st, box, pendingApi, pendingPost };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  okAsync('切账号后 A 的群响应不会覆盖 B 的群', async () => {
    const { st, box, pendingApi } = makeSandbox({ ns: 'A', gid: 'GA', groups: [] });
    box.loadGroups();                         // A 发起
    st.ns = 'B'; st.gid = '';                 // 切到 B（模拟 onchange 直接改 ns）
    box.loadGroups();                         // B 发起
    await tick();
    // 先让 B 回来，再让 A 迟到回来
    const byQ = (q) => pendingApi.find((x) => x.q === q);
    byQ('ns=B').r({ groups: [{ gid: 'GB' }] });
    await tick();
    assert.equal(st.gid, 'GB', 'B 的群没加载上');
    byQ('ns=A').r({ groups: [{ gid: 'GA' }] });
    await tick();
    assert.equal(st.gid, 'GB', 'A 的迟到响应覆盖了 B 的群');
    assert.ok(!st.groups.some((g) => g.gid === 'GA'), 'A 的群混进了 B 的列表');
  });

  okAsync('切账号后 A 的私聊台账不会进 B 的列表', async () => {
    const { st, box, pendingApi } = makeSandbox({ ns: 'A', c2cs: [], sendScope: 'c2c' }, 'DD');
    box.loadC2cs();
    st.ns = 'B'; st.sendTo = '';
    box.loadC2cs();
    await tick();
    const chats = pendingApi.filter((x) => x.p.includes('known-chats'));
    const mems = pendingApi.filter((x) => x.p.includes('members_local'));
    const forB = chats.find((x) => x.q.includes('ns=B'));
    const forA = chats.find((x) => x.q.includes('ns=A'));
    assert.ok(forB, 'B 的台账请求没带 ns（多账号会互相串数据）');
    // Promise.all 两支都要回来，否则整支挂住
    mems.forEach((x) => x.r({ members: [] }));
    forB.r({ chats: [{ scope: 'c2c', id: 'b'.repeat(32), name: 'B', lastSeen: 9 }] });
    await tick();
    const idsB = st.c2cs.map((x) => x.id);
    assert.deepEqual(idsB, ['b'.repeat(32)], 'B 的私聊列表不对');
    forA.r({ chats: [{ scope: 'c2c', id: 'a'.repeat(32), name: 'A', lastSeen: 9 }] });
    await tick();
    assert.ok(!st.c2cs.some((x) => x.id === 'a'.repeat(32)), 'A 的私聊对象混进了 B 的列表');
  });

  okAsync('切账号后 A 的发送回执不会贴到 B 的草稿上', async () => {
    const { st, box, pendingPost } = makeSandbox({ ns: 'A', gid: 'GA', sendText: 'A draft', sendScope: 'group' });
    box.sendNow();                            // A 点发送（真的会发出去）
    st.ns = 'B'; st.gid = 'GB'; st.sendText = 'B draft'; st.msg = '';
    pendingPost[0].r({ ok: true, msg: 'A OK' });   // A 的回执迟到
    await tick();
    assert.equal(st.msg, '', 'A 的回执贴到了 B 的界面上');
    assert.equal(st.sendText, 'B draft', 'A 的发送成功把 B 的草稿清掉了');
  });

  okAsync('同账号重复加载仍以最后一次为准', async () => {
    const { st, box, pendingApi } = makeSandbox({ ns: 'A', gid: '', groups: [] });
    box.loadGroups(); box.loadGroups();       // 同账号连发两次，代次不变
    await tick();
    const [f, s] = pendingApi;
    s.r({ groups: [{ gid: 'G2' }] });
    await tick();
    f.r({ groups: [{ gid: 'G1' }] });
    await tick();
    // 同账号内允许后到覆盖（这是"刷新"，不是串号），但结果必须是某一次的完整结果，不能混
    assert.ok(['G1', 'G2'].includes(st.gid), '群选择乱掉了：' + st.gid);
    assert.equal(st.groups.length, 1, '两次响应被混在一起了');
  });
}

// ══════════════════════════════════════════════════════════════════
for (const c of pendingCases) {
  try { await c.fn(); pass++; rows.push('  ✓ ' + c.name); }
  catch (e) { fail++; rows.push('  ✗ ' + c.name + '\n      ' + ((e && e.message) || e)); }
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) { console.log(rows.join('\n')); process.exitCode = 1; }
