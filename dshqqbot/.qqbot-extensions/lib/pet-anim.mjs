/**
 * lib/pet-anim.mjs — 桌宠多形态底座：xiaolan(女仆立绘) / classic(原版少女) / de(de娘) / MuU大肥鱼
 *                     （2026-11-01 主人拍板：三种形象都要能上桌面，v2 双形态升级为四形态）
 *
 * 调 dsh-pet 插件挂在宿主 webServer 上的本地 API：
 *   POST /dsh-pet-7340/anim?pet=<id>&surface=<web|desktop|both|any>&token=<t>  body {"name":"动画名"}
 *     → {ok:true, playbackId} / {ok:false, reason, message}（HTTP 恒 200，语义看 body）
 *   POST /dsh-pet-7340/pet-display?token=<t>  body {"id":"<petId>","display":"none|web|desktop|both"}
 *     → 写回对应配置层文件并 syncDesktop（自动重启 helper），无需重启 harness
 *   GET  /dsh-pet-7340/config?token=<t> → 聚合后的成品配置（pets[].display 可探当前形态）
 *
 * 双形态规矩（主人 2026-10-31 定）：
 *   · 同一时刻桌面只显示一只 —— 两只 display 互斥，switchForm 负责修正；
 *   · 动作语义**跟随当前形态**（语义映射：挥手/开心/说话/指一指/拎起来/待机 + 随机）；
 *   · 保持零 token：切到大肥鱼时顺手把 main 的 whisperEnabled 关掉（碎碎念要烧钱）。
 *
 * token：harness 每次重启轮换，落在 harness.log 的「dsh web: http://…/?token=…」行里。
 * 这里惰性读日志尾部 + 缓存（按 mtime 失效），401/403 时强制刷新重试一次。
 * 硬约束：零模型调用、不碰 LLM、失败也不抛异常，只返回 {ok:false}。
 */

import { openSync, readSync, closeSync, statSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { repoRoot } from './repo-root.mjs';

// ── 形态注册表 ─────────────────────────────────────────────────────────
// anims：语义动作表（浮窗按钮直接映射；旧「群口令+固定文案」链路已废弃，2026-10-31 主人拍板）。
// randomPool：「逗逗她」随机池。
export const FORMS = {
  xiaolan: {
    id: 'xiaolan',
    label: '小蓝',
    emoji: '🐋',
    anims: [
      { name: '小蓝-挥手', label: '挥手' },
      { name: '小蓝-开心', label: '开心' },
      { name: '小蓝-说话', label: '说话' },
      { name: '小蓝-指', label: '指一指' },
      { name: '小蓝-被拎起', label: '拎起来' },
      { name: '小蓝-待机', label: '待机' },
    ],
    randomPool: ['小蓝-挥手', '小蓝-开心', '小蓝-说话', '小蓝-指', '小蓝-被拎起'],
  },
  classic: {
    id: 'classic', // dsh-pet 条目「小蓝·原版」，素材在 classic-animation/
    label: '小蓝·原版',
    emoji: '🧜',
    anims: [
      { name: '小蓝-挥手', label: '挥手' },
      { name: '小蓝-开心', label: '开心' },
      { name: '小蓝-说话', label: '说话' },
      { name: '小蓝-指', label: '指一指' },
      { name: '小蓝-被拎起', label: '拎起来' },
      { name: '小蓝-待机', label: '待机' },
    ],
  },
  de: {
    id: 'de', // dsh-pet 条目「de娘」，素材在 de-animation/（姿势补齐后扩 anims）
    label: 'de娘',
    emoji: '🌀',
    anims: [
      { name: 'de娘-开心', label: '开心' },
      { name: 'de娘-待机', label: '待机' },
    ],
  },
  muu: {
    id: 'main', // dsh-pet 内置条目「MuU」（普通大肥鱼），素材在插件包 assets/webm/
    label: '大肥鱼',
    emoji: '🐟',
    anims: [
      { name: '点击回应-元气挥手', label: '挥手' },
      { name: '点击回应-开心跃动', label: '开心' },
      { name: '悠闲哼歌', label: '说话' },
      { name: '点击回应-傲娇生气', label: '指一指' },
      { name: '被鼠标拖拽悬空反馈', label: '拎起来' },
      { name: '待机呼吸休闲', label: '待机' },
    ],
    randomPool: [
      { name: '写代码' },
      { name: '吃Token' },
      { name: '蓝鲸现世' },
      { name: '优雅女仆舞' },
      { name: '轻快摇摆舞' },
      { name: '可爱宅舞' },
      { name: '超大伸懒腰' },
      { name: '原地专心玩魔方' },
      { name: '三球抛接' },
      { name: '撸猫' },
    ],
  },
};

export const FORM_IDS = Object.keys(FORMS);
/** 小蓝随机池 = 语义动作表去掉待机 */
FORMS.xiaolan.randomPool = FORMS.xiaolan.anims.filter((a) => a.name !== '小蓝-待机');
/** 兼容旧引用：xiaolan 的动作清单 */
export const PET_ANIMS = FORMS.xiaolan.anims;
export const PET_ID = 'xiaolan';

// ── 互动状态机（2026-11-07 主人要求：切换/待机/抚摸/对话各有清楚的动作）──────
// 四个对外状态固定，形态内部映射到各自素材；de 娘素材少，非 idle 统一复用开心。
export const PET_STATES = {
  xiaolan: { idle: '小蓝-待机', pet: '小蓝-开心', talk: '小蓝-说话', wave: '小蓝-挥手', point: '小蓝-指', pickup: '小蓝-被拎起' },
  classic: { idle: '小蓝-待机', pet: '小蓝-开心', talk: '小蓝-说话', wave: '小蓝-挥手', point: '小蓝-指', pickup: '小蓝-被拎起' },
  de: { idle: 'de娘-待机', pet: 'de娘-开心', talk: 'de娘-开心', wave: 'de娘-开心', point: 'de娘-开心', pickup: 'de娘-开心' },
  muu: { idle: '待机呼吸休闲', pet: '点击回应-开心跃动', talk: '悠闲哼歌', wave: '点击回应-元气挥手', point: '点击回应-傲娇生气', pickup: '被鼠标拖拽悬空反馈' },
};

export const PET_STATE_LABELS = {
  idle: '待机', pet: '抚摸', talk: '说话', wave: '挥手', point: '指一指', pickup: '拎起来',
};

/** 形态 + 状态 → 动作名；未知状态回落 idle（永不抛异常） */
export function stateAnim(formId, state) {
  const m = PET_STATES[formId] || PET_STATES.xiaolan;
  return m[String(state || '')] || m.idle;
}

/** 供面板渲染的状态清单：只列出该形态真有素材的状态 */
export function stateList(formId) {
  const f = FORMS[formId] || FORMS.xiaolan;
  const m = PET_STATES[formId] || PET_STATES.xiaolan;
  const known = new Set(f.anims.map((a) => a.name));
  return Object.keys(PET_STATE_LABELS)
    .map((k) => ({ state: k, label: PET_STATE_LABELS[k], anim: m[k], available: known.has(m[k]) }))
    .filter((x) => x.available);
}

// ── 第三方右键菜单（dsh-pet 官方扩展点，2026-10-31 主人要求「加一个切换形象」）────────
// 注册：POST {BASE}/menu/item {owner, labels}（整体覆盖；桌宿进程重启即清空 → 丢册自动重注册）
// 点击：渲染端 POST {BASE}/menu/click → 我们 GET {BASE}/menu/events?owner=… 长轮询取走（读取即消费）
// 条目出现在桌宠右键「更多」分支下（桌面 helper 与浏览器网页两端都会显示）。
export const MENU_OWNER = 'QQ机器人扩展';
const MENU_LABELS = [
  { label: '🐋 变小蓝', target: 'xiaolan' },
  { label: '🧜 变原版小蓝', target: 'classic' },
  { label: '🌀 变de娘', target: 'de' },
  { label: '🐟 变大肥鱼', target: 'muu' },
];
let _menuLoopStarted = false;
let _menuLoopStopped = false;

/** 停掉右键菜单消费循环（插件卸载/自检用）。重挂时 ensurePetMenu 会重新拉起。 */
export function stopPetMenu() {
  _menuLoopStopped = true;
  _menuLoopStarted = false;
}

async function registerPetMenu() {
  try {
    const r = await dshFetchRetry('menu/item', {
      method: 'POST',
      body: { owner: MENU_OWNER, labels: MENU_LABELS.map((x) => x.label) },
    });
    return !!(r && r.json && r.json.ok);
  } catch { return false; }
}

/** 菜单点击消费循环：长轮询（waitMs=10s）→ 命中 label 就 switchForm。
 *  失败退避 30s；桌宿重启导致 unknown-owner 会自动重注册。绝不抛异常、不烧 token。 */
async function petMenuLoop(enabled = null) {
  // 模块关着就不注册菜单（这是"拉起动作"）。之后用户打开模块，重载/重挂会再来一次。
  if (typeof enabled === 'function') {
    let on = true;
    try { on = enabled() !== false; } catch { on = true; }
    if (!on) { _menuLoopStarted = false; return; }
  }
  // 第一次进循环前再确认一次：init 的 await 期间可能已经被卸载/关模块了。
  if (_menuLoopStopped) return;
  let registered = false;
  for (;;) {
    let waitMs = 1500;
    try {
      if (!registered) {
        registered = await registerPetMenu();
        if (!registered) waitMs = 30000;
      } else {
        const r = await dshFetchRetry(`menu/events?owner=${encodeURIComponent(MENU_OWNER)}&waitMs=10000`).catch(() => null);
        const j = r && r.json;
        if (j && j.ok && j.events) {
          for (const hit of MENU_LABELS) {
            if (j.events[hit.label]) {
              try {
                const sw = await switchForm(hit.target);
                console.log(`[pet-anim] 右键菜单切换形态 → ${hit.target}: ${sw && sw.ok ? 'ok' : JSON.stringify(sw).slice(0, 120)}`);
              } catch { /* 单次切换失败不影响循环 */ }
            }
          }
        } else if (j && j.ok === false && j.reason === 'unknown-owner') {
          registered = false; // 桌宿重启过菜单注册表被清：下一拍重注册
        } else if (!j) {
          waitMs = 30000; // 探不到端点（桌宿没起/日志没就绪）：慢退避
        }
      }
    } catch { waitMs = 30000; }
    // 2026-12-20 U1-PET：卸载后不许再醒 —— 否则长轮询会一直挂着，重载还会叠出第二个循环。
    if (_menuLoopStopped) return;
    await new Promise((r2) => setTimeout(r2, Math.min(waitMs, 30000)));
    if (_menuLoopStopped) return;
  }
}

/** 挂载时调用（幂等）：启动菜单注册+点击消费后台循环。
 *  `enabled` 是宿主的模块总闸判定（pet 模块关着时不该往 dsh-pet 里塞菜单）。 */
export function ensurePetMenu(enabled = null) {
  if (_menuLoopStarted) return;
  _menuLoopStarted = true;
  _menuLoopStopped = false;
  petMenuLoop(enabled).catch(() => { _menuLoopStarted = false; });
}

// ── 端点发现（2026-12-24 重写：旧实现读死端口导致桌宠全挂） ────────────────
//
// 为什么会坏：以前只读 `%APPDATA%/dsh-desktop/logs/harness.log` 尾部，抓
// `dsh web: http://127.0.0.1:<port>/?token=<t>`。两个前提都失效了：
//   1. 宿主的 web 端口是 `port: 0`（随机），每次启动都变（实测 1986→13762→8483）；
//   2. DSH NEXT 现在把 token 落盘时打成 `****`，真实 token 根本不在磁盘上。
// 于是读到 12 月 10 日的死端口 1986 → ECONNREFUSED → 显隐/切换/动画全部报失败。
//
// 现在的真源是 dsh-pet helper 自己的日志 `DSH_HOME/dsh-pet/logs.txt`：
//   `[info] dsh-pet desktop helper started (config: http://127.0.0.1:8483/dsh-pet-7340/config)`
// 它给出 host+port+路由前缀（前缀不写死，从 URL 解析）。token 仍然只能在
// harness.log 里捡到就捡，捡不到就如实标 no-auth —— 绝不伪造、绝不猜。
//
// 失败时必须能说清是哪一段坏了，所以端点是「带原因的结论」而不是 null。

const DEFAULT_HOME = () => (process.env.DSH_HOME && process.env.DSH_HOME.trim())
  || join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness');

// 本文件所在目录。**不要用 import.meta.dirname**：带查询串的 URL（测试夹具用
// `?fixture=N` 拿独立模块实例）会让它是 null/抛错，于是日志路径拼成相对路径、
// 端点发现静默失败 —— 这正是 "pet 启动有问题" 的一类根因，必须彻底规避。
const SELF_DIR = (() => {
  try { return fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, ''); }
  catch { return process.cwd(); }
})();

/** 宿主 web 日志候选（按优先级）；token 可能被打码 */
function harnessLogPaths() {
  const home = DEFAULT_HOME();
  return [
    join(home, '..', 'logs', 'harness.log'),        // 旧布局（2026-12-10 前后）
    join(home, 'logs', 'desktop-next.log'),          // DSH NEXT 现布局（token=****）
  ];
}

/** dsh-pet helper 日志：端点权威来源 */
function petHelperLogPath() {
  return join(DEFAULT_HOME(), 'dsh-pet', 'logs.txt');
}

/** 日志新鲜度上限：helper 超过这么久没写过，就当它没活着 */
const ENDPOINT_STALE_MS = 24 * 3600 * 1000;

function tailText(path, bytes) {
  const st = statSync(path);
  const start = Math.max(0, st.size - bytes);
  const buf = Buffer.alloc(st.size - start);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
  return { text: buf.toString('utf8'), mtimeMs: Math.floor(st.mtimeMs) };
}

/** 从 helper 日志取最后一次 started 的 URL（含路由前缀）。返回 {url, base, prefix, port, mtimeMs} */
function parseHelperEndpoint(force) {
  try {
    const p = petHelperLogPath();
    const { text, mtimeMs } = tailText(p, 128 * 1024);
    // 注意：_ep 初始为 null，直接读 _ep.fileMtime 会抛 TypeError 并被外层 catch 吞掉，
    // 结果就是「不带 force 的调用永远 no-endpoint，只有 force 才行」—— 这是真实故障根因。
    if (!force && _ep?.fileMtime === mtimeMs && _ep.at && Date.now() - _ep.at < 30000) return _ep;
    const re = /dsh-pet desktop helper started \(config: (http:\/\/127\.0\.0\.1:(\d+)(\/[^/\s]*)?\/config)\)/g;
    let m, hit = null;
    while ((m = re.exec(text))) hit = { url: m[1], port: m[2], prefix: m[3] || '' };
    if (!hit) return null;
    const fresh = Date.now() - mtimeMs < ENDPOINT_STALE_MS;
    _ep = { ...hit, base: `http://127.0.0.1:${hit.port}${hit.prefix}`, fileMtime: mtimeMs, at: Date.now(), stale: !fresh };
    return _ep;
  } catch { return null; }
}

/** 从宿主 web 日志捡 token（捡不到返回 null；`****` 视为没有） */
function parseHarnessToken(port) {
  for (const p of harnessLogPaths()) {
    try {
      const { text } = tailText(p, 256 * 1024);
      const re = new RegExp(`dsh web: http://127\\.0\\.0\\.1:${port}/\\?token=(\\S+)`, 'g');
      let m, hit = null;
      while ((m = re.exec(text))) if (m[1] !== '****') hit = m[1];
      if (hit) return hit;
    } catch { /* 下一个候选 */ }
  }
  return null;
}

let _ep = null; // {url, base, prefix, port, token, fileMtime, at, stale, authSource}

/**
 * 解析当前 web 端点。**不联网、不猜 token**。
 * @returns {{ok:true, base:string, prefix:string, port:string, token:string|null,
 *            authSource:'log'|'none', stale:boolean, url:string}
 *          |{ok:false, reason:'no-helper-log'|'no-endpoint'|'endpoint-stale'|'no-auth', message:string}}
 */
export function resolveEndpoint(force = false) {
  const h = parseHelperEndpoint(force);
  if (!h) {
    let exists = false;
    try { exists = statSync(petHelperLogPath()).isFile(); } catch { exists = false; }
    return exists
      ? { ok: false, reason: 'no-endpoint', message: 'dsh-pet 日志里还没有 helper 启动记录（桌宠 helper 没起来）' }
      : { ok: false, reason: 'no-helper-log', message: `找不到 dsh-pet 日志：${petHelperLogPath()}` };
  }
  if (h.stale) {
    return { ok: false, reason: 'endpoint-stale', port: h.port, base: h.base,
      message: `dsh-pet helper 日志已超过 24 小时没更新（最后端口 ${h.port}），桌宠 helper 可能没在跑` };
  }
  const token = parseHarnessToken(h.port);
  return {
    ok: true, url: h.url, base: h.base, prefix: h.prefix, port: h.port,
    token, authSource: token ? 'log' : 'none', stale: false,
  };
}

/** 兼容旧调用：拿到可用的端点信息，拿不到 null（只给需要 port/token 的老地方用） */
export function readWebEndpoint(force = false) {
  const r = resolveEndpoint(force);
  return r.ok ? r : null;
}

/** 每种用途各自的超时：长轮询不能被 8s 一刀切砍掉 */
const TIMEOUT_MS = { default: 5000, longPoll: 20000 };

async function dshFetch(pathname, { method = 'GET', body = null, ep, timeoutMs } = {}) {
  const sep = pathname.includes('?') ? '&' : '?';
  const url = `${ep.base}/${pathname}${ep.token ? `${sep}token=${encodeURIComponent(ep.token)}` : ''}`;
  const r = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs || TIMEOUT_MS.default),
  });
  let json = null;
  try { json = await r.json(); } catch { /* 非 JSON 也照实返回状态码 */ }
  return { status: r.status, json };
}

/** 把底层异常翻成人能看懂、能判定的 reason（ECONNREFUSED / 超时 / DNS…） */
function classifyError(e) {
  const name = (e && e.name) || '';
  const msg = String((e && e.message) || e || '');
  if (name === 'TimeoutError' || /timed? ?out/i.test(msg)) return { reason: 'timeout', message: '请求宿主超时' };
  if (/ECONNREFUSED/i.test(msg)) return { reason: 'conn-refused', message: '宿主 web 端口拒绝连接（端口已变或服务没起）' };
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return { reason: 'dns', message: '解析 127.0.0.1 失败' };
  if (/ECONNRESET|socket hang up/i.test(msg)) return { reason: 'conn-reset', message: '连接被重置（宿主正在重启？）' };
  return { reason: 'fetch-failed', message: msg.slice(0, 200) };
}

let _refreshing = null;
/** 并发重连合并：同一时刻只做一次端点刷新，其余等同一个 promise */
function refreshEndpoint() {
  if (_refreshing) return _refreshing;
  _refreshing = Promise.resolve().then(() => resolveEndpoint(true)).finally(() => { _refreshing = null; });
  return _refreshing;
}

/**
 * 带鉴权与重连的请求。返回 {status, json} 或 {status:0, reason, message}。
 * 连接类失败会强制重读端点后重试一次（端口/前缀可能已变）。
 */
async function dshFetchRetry(pathname, opts = {}) {
  const r0 = resolveEndpoint();
  if (!r0.ok) return { status: 0, json: null, reason: r0.reason, message: r0.message };
  if (!r0.token) {
    return { status: 0, json: null, reason: 'no-auth', authSource: r0.authSource, port: r0.port,
      message: '拿到了宿主端口，但日志里的 web token 被打码（DSH NEXT 不落盘真实 token），无法鉴权' };
  }
  let ep = r0;
  let res;
  try {
    res = await dshFetch(pathname, { ...opts, ep });
  } catch (e) {
    const c = classifyError(e);
    const ep2 = await refreshEndpoint();
    if (!ep2.ok) return { status: 0, json: null, ...c, endpoint: ep2.reason, message: `${c.message}；刷新端点也失败：${ep2.message}` };
    try { res = await dshFetch(pathname, { ...opts, ep: ep2 }); } catch (e2) { return { status: 0, json: null, ...classifyError(e2) }; }
    ep = ep2;
  }
  if (res.status === 401 || res.status === 403) {
    const ep2 = await refreshEndpoint();
    if (!ep2.ok || !ep2.token) {
      return { status: res.status, json: res.json, reason: 'no-auth', message: '宿主拒绝鉴权（401/403），且拿不到新 token' };
    }
    try { res = await dshFetch(pathname, { ...opts, ep: ep2 }); } catch (e) { return { status: 0, json: null, ...classifyError(e) }; }
  }
  return res;
}

// ── 当前形态探测（真源 = dsh-pet 配置里的 display） ────────────────────
let _formCache = { at: 0, form: null };
let _lastForm = 'xiaolan';              // 最近一个已知形态（关桌宠后回归用，不再写 'hidden'）
let _hidden = false;                    // 桌宠总开关关闭中；形态判断仍沿用 _lastForm
// 切换窗口：switchForm 先上后下，中间配置里会短暂两只都 visible。
// 以前 currentForm 会把这个中间态当 mixed 吐给前端 → 前端认为形态变了 → 清空/重设视频源 → 闪。
// 现在切换一开始就写目标，6 秒内探测直接返回目标（乐观态），mixed 不再外泄。
let _pendingForm = { form: null, until: 0 };

/** display 是否含「桌面/网页可见」 */
function isDisplayed(display) {
  return display === 'desktop' || display === 'both';
}

/** 当前形态：xiaolan | classic | de | muu | mixed（两只都可见，待修正）| null（探不到） */
export async function currentForm({ force = false, ignorePending = false } = {}) {
  const now = Date.now();
  if (!ignorePending && _pendingForm.form && now < _pendingForm.until) return _pendingForm.form;
  if (!force && _formCache.form && now - _formCache.at < 5000) return _formCache.form;
  const res = await dshFetchRetry('config');
  const j = res?.json;
  // /config 返回 { main:{pets:[{id,display,…}]}, xiaolan:{pets:[…]} }（按条目 key 组织）
  const pets = j && typeof j === 'object'
    ? Object.values(j).flatMap((e) => (e && Array.isArray(e.pets)) ? e.pets : [])
    : null;
  if (!pets || !pets.length) {
    // 2026-12-24：探不到就是探不到。以前这里回落 'xiaolan'，会让「无权限」看起来像
    // 「小蓝正在显示」，上层据此报成功 —— 用户看到的是"点了开但什么都没出现"。
    return null;
  }
  const shown = FORM_IDS.filter((fid) =>
    pets.some((p) => p && p.id === FORMS[fid].id && isDisplayed(String(p.display)))
  );
  let form;
  if (shown.length > 1) form = 'mixed';       // 异常态：多只都在
  else if (shown.length === 1) form = shown[0];
  else form = _lastForm || null;              // 都隐藏 → 维持上次（没有上次就是 null）
  if (form) _formCache = { at: now, form };
  if (FORMS[form]) _lastForm = form;
  return form;
}

function formOf(formId) {
  return FORMS[formId] || null;
}

// ── 形态偏好持久化（重启 harness 后自动回归用户最后选的形态） ──────────
// 2026-12-24：以前写在插件安装目录（import.meta.dirname/.pet-form.json），
// 升级/同步副本会把用户选择覆盖掉，打包也会把它带出去。现在分两条：
//   · 读：先读旧安装目录那份（迁移兼容，**只读不写**），再读写设置目录；
//   · 写：只写设置目录（QQBOT_DATA_ROOT 或 DSH_HOME 下的 .qqbot/），并按设备 + profile 隔离。
const PREF_PATH_LEGACY = () => join(SELF_DIR, '.pet-form.json');

/** 设置目录：优先 QQBOT_DATA_ROOT（宿主注入），否则 DSH_HOME/.qqbot */
function settingsDir() {
  const r = process.env.QQBOT_DATA_ROOT && process.env.QQBOT_DATA_ROOT.trim();
  if (r) return r;
  return join(DEFAULT_HOME(), '.qqbot');
}

/** 偏好文件：设置目录/pet-form-<profile>.json（不带 profile 就 pet-form.json） */
export function formPreferencePath() {
  const profile = (process.env.DSH_PROFILE || process.env.QQBOT_PROFILE || '').trim().replace(/[^\w.-]/g, '');
  return join(settingsDir(), profile ? `pet-form-${profile}.json` : 'pet-form.json');
}

/** 记下用户最后选的形态（switchForm 成功时自动写）。只写设置目录。 */
export function saveFormPreference(formId) {
  try {
    if (!FORMS[formId]) return { ok: false, reason: 'unknown-form' };
    const p = formPreferencePath();
    mkdirSync(settingsDir(), { recursive: true });
    writeFileSync(p, JSON.stringify({ form: formId, at: Date.now() }), 'utf8');
    // 读回一次：写完读不到（目录被清、权限不足、被别的进程覆盖）就不能算存住
    const back = JSON.parse(readFileSync(p, 'utf8'));
    if (back.form !== formId) return { ok: false, reason: 'verify-failed', path: p, got: back.form };
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, reason: 'write-failed', path: safePrefPath(), message: String((e && e.message) || e).slice(0, 200) };
  }
}

function safePrefPath() { try { return formPreferencePath(); } catch { return null; } }

/** 读形态偏好：设置目录优先，其次旧安装目录（只读迁移）。没有则 null */
export function loadFormPreference() {
  for (const p of [formPreferencePath(), PREF_PATH_LEGACY()]) {
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      if (FORMS[j.form]) return j.form;
    } catch { /* 下一处 */ }
  }
  return null;
}

/** 旧安装目录里的偏好（面板显示"需要迁移"用；不写回） */
export function legacyFormPreference() {
  try {
    const j = JSON.parse(readFileSync(PREF_PATH_LEGACY(), 'utf8'));
    return FORMS[j.form] ? j.form : null;
  } catch { return null; }
}

/** 当前形态的语义动作表（探不到形态时回落 xiaolan） */
export async function currentAnims() {
  const form = (await currentForm()) || 'xiaolan';
  return formOf(form)?.anims || FORMS.xiaolan.anims;
}

// ── 形态切换（display 互斥 + 关掉肥鱼的碎碎念保零 token） ───────────────
//
// 2026-12-24：所有改「谁在桌上」的操作（切换形态 / 全部关闭 / 重新开启）都过同一条
// 串行队列，后到者赢（用户连点两次，最后点的说了算）。以前并发切换会让两只同时
// visible；以前 hideAllPets 关掉一部分也报 ok:true，于是界面显示"已关闭"但鱼还在。
let _opChain = Promise.resolve();
let _opSeq = 0;
let _lastAppliedOp = 0;

/** 把一次显隐/切换操作排进队列；只有最新一次操作会真正改写状态 */
function enqueueOp(fn) {
  const my = ++_opSeq;
  const p = _opChain.then(() => {
    _lastAppliedOp = my;
    return fn(my);
  });
  // 队列本身不能因为一次失败断掉
  _opChain = p.then(() => {}, () => {});
  return p;
}

/** 是否已被更新的操作顶替（顶替者自己会写最终状态，本次不要再落盘/改缓存） */
function superseded(my) { return my !== _lastAppliedOp; }

const MAIN_CONFIG = () => {
  const home = (process.env.DSH_HOME && process.env.DSH_HOME.trim())
    || join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness');
  return join(home, 'dsh-pet', 'main-config.jsonc');
};

/** 把 main-config.jsonc 里 main 条目的 whisperEnabled 关成 false（字符串级精准替换，保注释） */
function silenceMuuWhisper() {
  try {
    const p = MAIN_CONFIG();
    const src = readFileSync(p, 'utf8');
    // 只在还没关的情况下替换（文件里仅 main 条目一处 "whisperEnabled": true）
    const next = src.replace(/("whisperEnabled"\s*:\s*)true/g, '$1false');
    if (next !== src) writeFileSync(p, next, 'utf8');
  } catch { /* 关不掉也不阻塞切换；顶多肥鱼碎碎念费点 token，下次切换再补 */ }
}

/**
 * 切换形态：目标→both、其余全部→none（display 互斥，杜绝两形态混用/抖动）。
 * dsh-pet 的 /pet-display 会把改动写回配置层文件并 syncDesktop（helper 自动重启换角）。
 * 排进串行队列，后到者赢。
 * @returns {Promise<{ok:true, form:string, label:string, changed:string[]}
 *                  |{ok:false, reason:string, message:string}>}
 */
export async function switchForm(target) {
  const t = String(target || '').trim();
  if (!FORMS[t]) {
    return { ok: false, reason: 'unknown-form', message: `不认识的形态: ${t}（可选：${FORM_IDS.join('/')}）` };
  }
  return enqueueOp((my) => doSwitchForm(t, my));
}

/** 把某只 pet 设成 display=both，返回是否确认成功 */
async function setDisplay(fid, display) {
  const r = await dshFetchRetry('pet-display', { method: 'POST', body: { id: FORMS[fid].id, display } });
  const ok = r.status === 200 && r.json && r.json.ok !== false;
  return { ok, r };
}

async function doSwitchForm(t, my) {
  // 先读真实当前形态（ignorePending：避免上一次切换的乐观态把这次误判成「已经切好了」）
  const cur = await currentForm({ force: true, ignorePending: true });
  const changed = [];
  // 1) 目标上场（先上后下，保证任一时刻至少逻辑上有一只在）
  const up = await setDisplay(t, 'both');
  if (!up.ok) {
    const reason = (up.r.json && up.r.json.reason) || up.r.reason || `http-${up.r.status}`;
    const message = (up.r.json && up.r.json.message) || up.r.message || `${FORMS[t].label} 上场失败`;
    return { ok: false, reason, message };
  }
  changed.push(`${FORMS[t].id}:both`);
  // 2) 除目标外全部下场（不再只关"探测到的当前形态"：探测失败、mixed、陈旧缓存都会漏）
  for (const fid of FORM_IDS) {
    if (fid === t) continue;
    if (cur && cur !== 'mixed' && fid !== cur) continue; // 本来就不该在台上的，别白打一轮
    const down = await setDisplay(fid, 'none');
    if (!down.ok) {
      return {
        ok: false, partial: true, reason: (down.r.json && down.r.json.reason) || down.r.reason || `http-${down.r.status}`,
        message: `${FORMS[t].label} 已上场，但${FORMS[fid].label}关不掉，现在会有两只同时在`,
        changed, form: t,
      };
    }
    changed.push(`${FORMS[fid].id}:none`);
  }
  // 3) 核验：真的只剩目标一只才算切换成功。
  // **必须 ignorePending**：第 1 步 setDisplay 之后配置里已经可能有上一次切换
  // 留下的乐观态，带 pending 的读法会直接把 pending 当成结果返回，于是
  // 「上一轮点了 de、这一轮点 classic」会被误判成 verify-failed。
  const after = await currentForm({ force: true, ignorePending: true });
  if (after !== t) {
    return {
      ok: false, reason: 'verify-failed', form: after || null, changed,
      message: after === 'mixed'
        ? `切换后有多只同时可见（探测到 mixed），请再点一次`
        : `切换后核验没看到${FORMS[t].label}（探测到 ${after || '未知'}）`,
    };
  }
  // 4) 零 token 纪律：肥鱼条目的碎碎念必须关（写在 main-config.jsonc）
  if (t === 'muu') silenceMuuWhisper();
  let saved = null;
  if (!superseded(my)) {
    _pendingForm = { form: t, until: Date.now() + 6000 };
    _formCache = { at: Date.now(), form: t };
    _lastForm = t;
    _hidden = false;
    // 偏好落盘：重启 harness 后 hooks 启动自校正用。
    // 存不住不算切换失败（桌面上确实换过去了），但要如实告诉调用方，不能假装存好了。
    saved = saveFormPreference(t);
  }
  return { ok: true, form: t, label: FORMS[t].label, changed, ...(saved && !saved.ok ? { preference: saved } : {}) };
}

// ── 动作触发（跟随当前形态） ───────────────────────────────────────────
/**
 * 触发一个动画；form 缺省 = 当前形态。name 必须属于该形态的动作表 ∪ 随机池。
 * @returns {Promise<{ok:true, playbackId:string}|{ok:false, reason:string, message:string}>}
 */
export async function petAnim(name, { form = null, surface = 'any' } = {}) {
  name = String(name || '');
  const fid = form || (await currentForm()) || 'xiaolan';
  const f = formOf(fid);
  if (!f) return { ok: false, reason: 'unknown-form', message: `不认识的形态: ${fid}` };
  // classic 没有 randomPool：旧代码在这里会 TypeError，原版小蓝的动作全触发不了
  const known = new Set([...f.anims.map((a) => a.name), ...((f.randomPool || []).map((a) => a.name || a))]);
  if (!known.has(name)) {
    return { ok: false, reason: 'unknown-anim', message: `${f.label}不会这个动作: ${name}` };
  }
  // 走统一的带鉴权/重连通道（旧实现自己拼 URL，端点和 token 都过期时没人重读）
  const res = await dshFetchRetry(
    `anim?pet=${encodeURIComponent(f.id)}&surface=${encodeURIComponent(surface)}`,
    { method: 'POST', body: { name } },
  );
  const body = res.json;
  if (res.status === 200 && body && body.ok) {
    // 顺手把语义 cue 推给 2D 表情层（前端 /ll2d-pose 用）；失败不影响原动作。
    // petId 用当前真实形态（切形态有过渡期，不能拿目标形态的 id 冒充）。
    pushCue(name, _lastForm || f.id);
    return { ok: true, playbackId: body.playbackId };
  }
  return {
    ok: false,
    reason: res.reason || (body && body.reason) || `http-${res.status}`,
    message: res.message || (body && body.message) || String(res.status),
  };
}

// ── 2D 表情层桥（可选） ────────────────────────────────────────────────
/**
 * 动作名 → 语义 cue，交给桌宿注入的前端脚本去切动作。
 * 不做就什么都不发生：桌宠照常播原动画。
 */
const ANIM_CUE = {
  '被鼠标拖拽悬空反馈': 'screen', '小蓝-被拎起': 'screen',
  '小蓝-待机': 'wait', 'MuU-待机': 'wait', '待机呼吸休闲': 'think',
  '小蓝-挥手': 'call', 'MuU-挥手': 'call',
  '小蓝-说话': 'say', 'MuU-说话': 'say',
  '小蓝-看看': 'scan', '小蓝-指': 'point',
  '小蓝-开心': 'greet', 'MuU-开心': 'greet',
};

function cueOf(name) {
  return ANIM_CUE[name] || String(name || '').replace(/^(小蓝|MuU|de娘)-/, '');
}

let _lastCue = { cue: "", at: 0 };

/** 最近一次推出去的 cue（排查「表情没跟动作」用） */
export function lastCuePushed() { return { ..._lastCue }; }

/**
 * cue 送给 dsh-pet 注入的客户端脚本。
 * 走子进程 + 加载器垫片：harness 进程的模块解析根不是 F:\qqbot，直接 import 会炸。
 * 失败全静默——桌面照常播老动画。
 */
function pushCue(name, petId) {
  try {
    if (_hidden) return; // 桌宠藏着就别发
    const cue = cueOf(name);
    if (!cue) return;
    const ep = readWebEndpoint();
    if (!ep) return;
    _lastCue = { cue, at: Date.now() };
    // 2026-12-22：回退值不再写死作者盘符，和别的扩展一样从 repo-root 推。
    const root = (process.env.QQBOT_ROOT || process.env.DSH_QQBOT_ROOT || repoRoot()).replace(/\\/g, "/");
    // 2026-12-21：默认关。真浏览器验过「注入脚本接得住 SSE + /ll2d-pose 能播」再打开，
    // 否则每次动作都白跑一个节点进程（还会让钩子测出 ECONNREFUSED）。
    if (process.env.QQBOT_PET_CUE !== "1") return;
    const script = root + "/qqbot-mod/scripts/pet-cue-send.mjs";
    if (!existsSync(script)) return;
    const shim = "file:///" + root + "/qqbot-mod/scripts/pet-cue-shim.mjs";
    const spawn = process.getBuiltinModule("node:child_process").spawn;
    const cp = spawn(process.execPath, ["--import", shim, script, cue, petId], {
      cwd: root,
      env: { ...process.env, QQBOT_ROOT: root, QQBOT_DSH_PORT: String(ep.port), QQBOT_DSH_TOKEN: ep.token },
      stdio: "ignore",
      windowsHide: true,
      detached: false,
    });
    cp.on("error", () => {});
    cp.unref();
  } catch { /* 没装/没端点/平台不支持都算了 */ }
}

/** 随机挑一个动作（当前形态；不含待机语义） */
export async function randomAnim(form = null) {
  const fid = form || (await currentForm()) || 'xiaolan';
  const f = formOf(fid) || FORMS.xiaolan;
  const pool = (f.randomPool && f.randomPool.length)
    ? f.randomPool
    : f.anims.filter((a) => !/待机/.test(a.name)); // classic/de 没有随机池：退化成“除了待机随便一个”
  return pool[Math.floor(Math.random() * pool.length)];
}

/** 按 label 或动画名在【当前形态】里找动作（找不到回 null） */
export async function animByLabel(label, form = null) {
  const fid = form || (await currentForm()) || 'xiaolan';
  const f = formOf(fid) || FORMS.xiaolan;
  return f.anims.find((a) => a.name === label || a.label === label) || null;
}

// ── 桌宠显隐总开关（2026-11-01 主人要求：浮窗陪玩页加「开启/关闭」按钮）──────
/**
 * 读 /config 得到实际显示的形态清单。
 * 成功 → {ok:true, shown:[...]}；**「一只都没配置 pets」也算成功**（shown 为空 =
 * 确实全关着）。只有请求层面失败才 ok:false。以前把「没 pets」当成失败，
 * 于是桌宠全关着的状态下 hide/show 一律报「看不到状态」—— 关掉以后就再也打不开了。
 */
async function visibleForms() {
  let res;
  try {
    res = await dshFetchRetry('config');
  } catch (e) {
    return { ok: false, reason: 'threw', message: String((e && e.message) || e).slice(0, 200), shown: null };
  }
  if (!res || res.status !== 200 || !res.json || typeof res.json !== 'object') {
    return { ok: false, reason: (res && res.reason) || `http-${res && res.status}`, message: res && res.message, shown: null };
  }
  const j = res.json;
  const pets = Object.values(j).flatMap((e) => (e && Array.isArray(e.pets)) ? e.pets : []);
  const shown = FORM_IDS.filter((fid) =>
    pets.some((p) => p && p.id === FORMS[fid].id && isDisplayed(String(p.display)))
  );
  return { ok: true, shown, pets };
}

/** 探测桌宠当前是否可见（任一已知形态 display 含桌面/网页 = 开）。探不到回 null。 */
export async function petVisibility() {
  try {
    const r = await visibleForms();
    if (!r.ok) return null;
    return r.shown.length > 0;
  } catch { return null; }
}

/** 详细可见性（面板显示"为什么关不掉"用）：{ok, shown, reason?, message?} */
export async function petVisibilityDetail() {
  try {
    const r = await visibleForms();
    if (!r.ok) {
      const ep = resolveEndpoint();
      return {
        ok: false, shown: null, reason: r.reason,
        message: r.reason === 'no-auth' ? '宿主端口拿到了，但 web token 不在磁盘上（DSH NEXT 打码落盘），插件无法鉴权'
          : (ep.ok ? `读宿主配置失败：${r.reason}` : ep.message),
      };
    }
    return { ok: true, shown: r.shown };
  } catch (e) { return { ok: false, shown: null, reason: 'threw', message: String(e && e.message).slice(0, 200) }; }
}

/**
 * 关闭桌宠：所有已知形态全部隐藏（display:none）。
 * **只有核验到一只都不剩**才 ok:true 且才把 _hidden 置真 —— 否则如实报还有谁在。
 */
export async function hideAllPets() {
  return enqueueOp(async (my) => {
    const before = await visibleForms();
    if (!before.ok) {
      return { ok: false, reason: before.reason, message: '看不到桌宠状态，不敢报已关闭', off: [] };
    }
    const off = [], failed = [];
    for (const fid of FORM_IDS) {
      if (!before.shown.includes(fid)) continue; // 本来就不在，别白打一轮
      const r = await setDisplay(fid, 'none');
      if (r.ok) off.push(FORMS[fid].id);
      else failed.push({ id: FORMS[fid].id, reason: (r.r.json && r.r.json.reason) || r.r.reason || `http-${r.r.status}` });
    }
    // 核验：真的一只都不剩才算关掉
    const after = await visibleForms();
    const stillShown = after.ok ? after.shown : before.shown;
    if (!after.ok || stillShown.length) {
      if (!superseded(my)) _hidden = false; // 没关干净就别自称关闭
      return {
        ok: false, reason: after.ok ? 'still-visible' : after.reason, off, failed,
        shown: stillShown,
        message: after.ok
          ? `还有 ${stillShown.map((f) => FORMS[f].label).join('、')} 在桌上，没关掉`
          : `关闭后无法核验（${after.reason}），按未关闭处理`,
      };
    }
    // 不再把形态写成 'hidden'（FORMS 里没有它，会让前端回落小蓝、并反复触发刷新）。
    // 只记开关状态，形态继续沿用 _lastForm；下次开启直接用偏好或上次形态。
    if (!superseded(my)) {
      _hidden = true;
      _pendingForm = { form: null, until: 0 };
      _formCache = { at: 0, form: null };
    }
    return { ok: true, off, shown: [] };
  });
}

/**
 * 开启桌宠：回归用户偏好 / 上次形态。**必须核验真的出现在桌上**才报成功。
 * 读不到配置（如 401）时直接返回 no-auth，且一次 pet-display 都不发 ——
 * 以前这里会乐观地"显示默认小蓝"并报成功，用户看到的是"点了开但没出现"。
 */
export async function showPet() {
  const pref = loadFormPreference() || _lastForm || 'xiaolan';
  return enqueueOp(async (my) => {
    const vis = await visibleForms();
    if (!vis.ok) {
      const ep = resolveEndpoint();
      return {
        ok: false, reason: vis.reason || (ep.ok ? 'read-failed' : ep.reason),
        message: vis.reason === 'no-auth'
          ? '宿主需要鉴权但插件拿不到 web token，无法确认真实显示状态'
          : (ep.ok ? '读不到桌宠当前状态' : ep.message),
        form: pref,
      };
    }
    if (vis.shown.length === 1 && vis.shown[0] === pref) {
      if (!superseded(my)) { _hidden = false; _lastForm = pref; }
      return { ok: true, form: pref, label: FORMS[pref].label, changed: [], message: '已经在显示' };
    }
    if (!superseded(my)) _hidden = false;
    // 走同一条切换路径（它自带"只留一只 + 核验"）
    const sw = await doSwitchForm(pref, my);
    if (sw.ok) return { ...sw, changed: sw.changed };
    // 切换失败时交代现在到底是什么状态，别只说一句失败
    const now = await visibleForms();
    return { ...sw, shown: now.ok ? now.shown : null };
  });
}

/** 显隐总开关的推荐入口：现在可见就关，现在不可见就开。返回带 action 的结果。 */
export async function togglePet() {
  const vis = await petVisibilityDetail();
  if (!vis.ok) return { ok: false, action: 'none', reason: vis.reason, message: vis.message };
  if (vis.shown && vis.shown.length) {
    const r = await hideAllPets();
    return { ...r, action: 'hide' };
  }
  const r = await showPet();
  return { ...r, action: 'show' };
}

/** 桌宠总开关是否关闭（前端显示状态用；配置探不到时按进程内记录） */
export function isHidden() { return _hidden; }

// ── 对外小工具（P2 群动画 / P3 网页桌宠用） ────────────────────────────
/** 暴露 web 端点（port+token）给 hooks 做媒体代理；force=true 强刷 token。勿把 token 写进任何响应体 */
export function webEndpoint(force = false) {
  return readWebEndpoint(force);
}

const DSH_HOME = () => (process.env.DSH_HOME && process.env.DSH_HOME.trim())
  || join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness');

// 每个形态各自的素材目录（xiaolan / classic / de 三套同名「小蓝-*」，不能混目录）。
const FORM_ANIM_DIRS = {
  xiaolan: () => join(DSH_HOME(), 'dsh-pet', 'pet', 'xiaolan-animation'),
  classic: () => join(DSH_HOME(), 'dsh-pet', 'pet', 'classic-animation'),
  de: () => join(DSH_HOME(), 'dsh-pet', 'pet', 'de-animation'),
};

let _muuDir = null;
/** 大肥鱼（muu）的素材来自 dsh-pet 插件包 assets/webm/（版本目录会随升级换，每次重探 live） */
function muuAnimPath(name) {
  try {
    if (_muuDir) {
      const p = join(_muuDir, `${name}.webm`);
      if (existsSync(p)) return p;
    }
    const live = join(DSH_HOME(), 'profiles', '.generations', 'live');
    for (const e of readdirSync(live)) {
      if (!e.startsWith('dsh-pet+')) continue;
      const dir = join(live, e, 'node_modules', 'dsh-pet', 'assets', 'webm');
      const p = join(dir, `${name}.webm`);
      if (existsSync(p)) { _muuDir = dir; return p; }
    }
  } catch { /* 探不到 */ }
  return null;
}

/** 按动作名推断形态（仅供旧调用方；同名「小蓝-*」默认 xiaolan，classic 必须显式传 form） */
function inferForm(name) {
  if (name.startsWith('小蓝-')) return 'xiaolan';
  if (name.startsWith('de娘-')) return 'de';
  return 'muu';
}

/**
 * 动画 webm 的本地源文件路径。form 决定目录（xiaolan/classic/de 同名不同目录）；
 * 不传 form 时按旧规则推断。找不到回 null，绝不接受请求里的任意路径。
 */
export function animSourcePath(name, form) {
  try {
    name = String(name || '');
    if (!name || /[\\/]/.test(name) || name.includes('..')) return null;
    const fid = form || inferForm(name);
    if (fid === 'muu' || fid === 'main') return muuAnimPath(name);
    const dirFn = FORM_ANIM_DIRS[fid];
    if (!dirFn) return null;
    const p = join(dirFn(), `${name}.webm`);
    return existsSync(p) ? p : null;
  } catch { return null; }
}

/** 测试钩子：清空缓存状态 */
export function _testReset() {
  _ep = null;
  _formCache = { at: 0, form: null };
  _pendingForm = { form: null, until: 0 };
  _opChain = Promise.resolve();
  _opSeq = 0;
  _lastAppliedOp = 0;
  _refreshing = null;
  _lastForm = 'xiaolan';
  _hidden = false;
}

/** 稳定快照串：只有形态/开关/动作表/皮肤真正变化时才变，供前端判重避免重绘 */
export function formRev({ form = '', petOn = true, anims = [], outfits = [] } = {}) {
  return [
    form,
    petOn ? 'on' : 'off',
    anims.map((a) => a.name || a).join(','),
    outfits.map((o) => `${o.id}${o.active ? '*' : ''}`).join(','),
  ].join('|');
}
