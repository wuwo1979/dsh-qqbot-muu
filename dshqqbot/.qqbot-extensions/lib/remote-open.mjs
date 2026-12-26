/**
 * lib/remote-open.mjs — 「手机/远程打开陪伴」的限时链接与移动端入口
 *
 * 背景（2026-12-25 主人要求）：
 *   QQ 机器人在电脑上跑，主人在手机上聊 QQ；希望能直接发一句 `/陪伴` 就在手机浏览器里
 *   打开桌宠 / 面对面 / 面试练习 / 直播预演 / 日常，不用手工抄内网 IP + 端口。
 *
 * 设计边界：
 *   · 链接只发给主人本人（命令侧校验；本模块只负责签发/校验）；
 *   · 令牌是 HMAC 签名的短时凭据（默认 30 分钟），只含 kind/exp/nonce，不含 openid/路径/密钥；
 *   · 校验失败不回显令牌，不记日志；`revokeAll` 直接换签名密钥，旧链接当场作废；
 *   · 远程服务由 companion-panel 在宿主里拉起，只转发陪伴相关白名单路径
 *     （pet 页面/动作/素材 + interview/face 页面与接口），绝不代理 pet-share /
 *     后台配置 / 待核对 / 群发等敏感接口；
 *   · 手机端首页是一张自带的卡片导航（不依赖外网 CDN），点进去直接落到对应页面。
 *
 * 数据落点（均在 dataRoot 下，跟随账号/数据根，不写死盘符）：
 *   {dataRoot}/.qqbot/remote-open.json             配置（enabled / port / host / ttlMs / publicHost）
 *   {dataRoot}/.qqbot/remote-open-secret           HMAC 密钥（0600，首次自动生成，不进包）
 *   {dataRoot}/.qqbot/companion-remote-runtime.json 运行时端口（bridge 监听后写入，关闭即删）
 */
import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';

export const SERVICE_TAG = 'qqbot-companion-remote';
export const COOKIE_NAME = 'qqbot_companion';
export const DEFAULT_REMOTE_CONFIG = Object.freeze({
  enabled: true,
  host: '0.0.0.0',
  port: 43130,
  ttlMs: 30 * 60 * 1000,
  publicHost: '',
  publicOrigin: '',
});

/** 支持直达的页面场景；未知值一律回落陪伴首页 */
export const KIND_TARGETS = Object.freeze({
  companion: '/hub',
  hub: '/hub',
  pet: '/api/qqbot-settings/pet',
  face: '/api/qqbot-settings/interview/face',
  interview: '/api/qqbot-settings/interview',
  daily: '/api/qqbot-settings/interview/face?panel=recent',
  live: '/api/qqbot-settings/interview#rehearsal',
});
export const KIND_LABELS = Object.freeze({
  companion: '陪伴首页',
  hub: '陪伴首页',
  pet: '桌宠陪伴',
  face: '面对面闲聊',
  interview: '面试练习',
  daily: '日常（近期消息）',
  live: '直播预演',
});

export const PET_MEDIA_PREFIX = '/api/qqbot-settings/';
export const INTERVIEW_BASE = '/api/qqbot-settings/interview';

const REMOTE_CONFIG_FILE = 'remote-open.json';
const REMOTE_SECRET_FILE = 'remote-open-secret';
const REMOTE_RUNTIME_FILE = 'companion-remote-runtime.json';

export function qqbotDir(dataRoot) {
  return join(String(dataRoot || ''), '.qqbot');
}
export function remoteConfigPath(dataRoot) {
  return join(qqbotDir(dataRoot), REMOTE_CONFIG_FILE);
}
export function remoteSecretPath(dataRoot) {
  return join(qqbotDir(dataRoot), REMOTE_SECRET_FILE);
}
export function remoteRuntimePath(dataRoot) {
  return join(qqbotDir(dataRoot), REMOTE_RUNTIME_FILE);
}

function ensureQqbotDir(dataRoot) {
  const d = qqbotDir(dataRoot);
  mkdirSync(d, { recursive: true });
  return d;
}

function toInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  const i = Math.floor(n);
  if (i < min || i > max) return def;
  return i;
}

export function httpsOrigin(value) {
  const raw=String(value||'').trim();
  if(!raw) return '';
  const u=new URL(raw);
  if(u.protocol!=='https:' || u.username || u.password || u.pathname!=='/' || u.search || u.hash)
    throw Error('请填写已配置的 HTTPS 专用域名，不含路径、账号或参数');
  return u.origin;
}

export function sceneError(kind,modules) {
  const k=normalizeKind(kind);
  if(k==='pet' && !modules.pet) return '桌宠已关闭，请先在电脑模块中心开启桌宠陪伴';
  if(['interview','face','daily','live'].includes(k) && !modules.interview)
    return '潮汐已关闭，请先在电脑模块中心开启面试官模式';
  if(k==='live' && !modules.live) return '直播模块已关闭，请先在电脑模块中心开启直播';
  if((k==='companion'||k==='hub')&&!modules.pet&&!modules.interview)
    return '手机陪伴模块都关着，请先开启桌宠或面试官模式';
  return '';
}

function sanitizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_REMOTE_CONFIG };
  out.enabled = c.enabled !== false;
  out.host = String(c.host || DEFAULT_REMOTE_CONFIG.host).trim() || DEFAULT_REMOTE_CONFIG.host;
  out.port = toInt(c.port, DEFAULT_REMOTE_CONFIG.port, 0, 65535);
  out.ttlMs = toInt(c.ttlMs, DEFAULT_REMOTE_CONFIG.ttlMs, 60_000, 24 * 3600 * 1000);
  out.publicHost = String(c.publicHost || '').trim().slice(0, 120);
  out.publicOrigin = httpsOrigin(c.publicOrigin);
  return out;
}

export function loadRemoteConfig(dataRoot) {
  try {
    const j = JSON.parse(readFileSync(remoteConfigPath(dataRoot), 'utf8'));
    return sanitizeConfig(j);
  } catch (err) {
    return sanitizeConfig(err?.code==='ENOENT'?null:{enabled:false});
  }
}

export function saveRemoteConfig(dataRoot, patch = {}) {
  const cur = loadRemoteConfig(dataRoot);
  let nextRaw = { ...cur };
  if (patch && typeof patch === 'object') {
    for (const k of ['enabled', 'host', 'port', 'ttlMs', 'publicHost','publicOrigin']) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) nextRaw[k] = patch[k];
    }
  }
  const next = sanitizeConfig(nextRaw);
  ensureQqbotDir(dataRoot);
  writeFileSync(remoteConfigPath(dataRoot), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/** 读签名密钥；不存在或 rotate 时生成新密钥并写盘（0600）。 */
export function getRemoteSecret(dataRoot, { rotate = false } = {}) {
  const p = remoteSecretPath(dataRoot);
  if (!rotate) {
    try {
      const s = readFileSync(p, 'utf8').trim();
      if (s.length >= 32) return s;
    } catch { /* 首次/损坏 → 重建 */ }
  }
  const s = randomBytes(32).toString('base64url');
  ensureQqbotDir(dataRoot);
  writeFileSync(p, s + '\n', { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(p, 0o600); } catch { /* Windows 上没有 POSIX 权限，忽略 */ }
  return s;
}

export function revokeRemoteLinks(dataRoot) {
  getRemoteSecret(dataRoot, { rotate: true });
  return { ok: true, at: Date.now() };
}

/** 局域网 IPv4 地址：排除回环/链路本地；私有网段优先，便于手机同 Wi-Fi 访问。 */
export function lanAddresses() {
  const out = [];
  try {
    const ifs = networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const it of ifs[name] || []) {
        if (!it || it.internal) continue;
        const fam = typeof it.family === 'string' ? it.family : (it.family === 4 ? 'IPv4' : '');
        if (fam !== 'IPv4') continue;
        const a = String(it.address || '').trim();
        if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(a)) continue;
        if (a.startsWith('127.') || a.startsWith('169.254.')) continue;
        if (!out.includes(a)) out.push(a);
      }
    }
  } catch { /* 无网络接口时返回空 */ }
  const rank = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1
    : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3);
  out.sort((a, b) => rank(a) - rank(b));
  return out;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function hmac(secret, text) {
  return createHmac('sha256', String(secret)).update(text).digest();
}

/** 签发短时链接令牌：v1.<kind>.<expMs>.<nonce>.<sig> */
export function signLinkToken(secret, opts = {}) {
  const kind = normalizeKind(opts.kind);
  const ttlMs = toInt(opts.ttlMs, DEFAULT_REMOTE_CONFIG.ttlMs, 60_000, 24 * 3600 * 1000);
  const now = Number(opts.now) || Date.now();
  const exp = now + ttlMs;
  const nonce = b64url(randomBytes(9));
  const payload = `v1.${kind}.${exp}.${nonce}`;
  const sig = b64url(hmac(secret, payload).subarray(0, 24));
  return { token: `${payload}.${sig}`, kind, exp, nonce, ttlMs };
}

export function normalizeKind(kind) {
  const k = String(kind || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(KIND_TARGETS, k) ? k : 'companion';
}

/** 校验令牌。返回 {ok:true, kind, exp, nonce} 或 {ok:false, reason}。 */
export function verifyLinkToken(secret, token, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const raw = String(token || '').trim();
  if (!raw) return { ok: false, reason: 'missing' };
  if (raw.length > 220) return { ok: false, reason: 'malformed' };
  const parts = raw.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return { ok: false, reason: 'malformed' };
  const [, kind, expStr, nonce, sig] = parts;
  if (!Object.prototype.hasOwnProperty.call(KIND_TARGETS, kind)) return { ok: false, reason: 'bad-kind' };
  if (!/^\d{10,16}$/.test(expStr)) return { ok: false, reason: 'malformed' };
  if (!/^[A-Za-z0-9_-]{8,32}$/.test(nonce)) return { ok: false, reason: 'malformed' };
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= now) return { ok: false, reason: 'expired', exp };
  const expect = b64url(hmac(secret, `v1.${kind}.${expStr}.${nonce}`).subarray(0, 24));
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expect, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' };
  return { ok: true, kind, exp, nonce };
}

export function targetForKind(kind, withQueryHash = true) {
  const k = normalizeKind(kind);
  const t = KIND_TARGETS[k] || '/hub';
  if (withQueryHash) return t;
  return t.split(/[?#]/)[0] || '/hub';
}

function runtimeRead(dataRoot) {
  try {
    const j = JSON.parse(readFileSync(remoteRuntimePath(dataRoot), 'utf8'));
    if (!j || !Number.isFinite(Number(j.port)) || Number(j.port) <= 0) return null;
    return {
      port: Number(j.port),
      host: String(j.host || ''),
      pid: Number(j.pid) || 0,
      at: Number(j.at) || 0,
    };
  } catch { return null; }
}

function runtimeWrite(dataRoot, info) {
  try {
    ensureQqbotDir(dataRoot);
    writeFileSync(remoteRuntimePath(dataRoot), JSON.stringify({
      service: SERVICE_TAG,
      port: Number(info.port),
      host: String(info.host || ''),
      pid: process.pid,
      at: Date.now(),
    }, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

function runtimeClear(dataRoot, port) {
  try {
    const cur = runtimeRead(dataRoot);
    if (cur && port && Number(cur.port) !== Number(port)) return;
    rmSync(remoteRuntimePath(dataRoot), { force: true });
  } catch { /* ignore */ }
}

/**
 * 给某个数据根生成一条临时手机链接（命令 / 浮窗接口共用）。
 * opts: { kind, ttlMs, host, publicHost, portOverride, now }
 */
export async function checkedMobileLink(dataRoot,opts={}) {
  const link=issueLinkForRoot(dataRoot,opts);
  if(!link.ok) return link;
  const rt=runtimeRead(dataRoot);
  const address=rt?.host;
  const local=address==='::' || address==='::1'?'[::1]':lanAddresses().includes(address)?address:'127.0.0.1';
  try {
    const r=await fetch('http://'+local+':'+link.port+'/health',{redirect:'error',signal:AbortSignal.timeout(1800)});
    if(r.ok && (await r.json()).service===SERVICE_TAG) return link;
  } catch {}
  return {ok:false,reason:'not-running',message:'电脑端陪伴服务没有响应，请在浮窗的陪伴页刷新服务状态'};
}

export function issueLinkForRoot(dataRoot, opts = {}) {
  const cfg = loadRemoteConfig(dataRoot);
  if (!cfg.enabled) {
    return { ok: false, reason: 'disabled', message: '远程打开已关闭（设置页 → 浮窗「🐋 陪伴」→ 手机打开 → 开启）' };
  }
  const rt = runtimeRead(dataRoot);
  const port = Number(opts.portOverride) > 0 ? Number(opts.portOverride)
    : (rt && rt.port > 0 ? rt.port : 0);
  if (!port) {
    return { ok: false, reason: 'not-running', message: '手机打开服务还没启动（到设置页浮窗「🐋 陪伴」→ 手机打开 点一下生成，或重启一次 DSH）' };
  }
  const bindHost = String((rt && rt.host) || cfg.host || '').trim();
  let host = String(opts.host || cfg.publicHost || '').trim();
  if (!host) {
    if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::' && bindHost !== '[::]') host = bindHost;
    else host = lanAddresses()[0] || '';
  }
  if (!host && !cfg.publicOrigin) {
    return { ok: false, reason: 'no-lan', message: '这台电脑没有可用的局域网地址（连上 Wi-Fi/网线后再试，或在 remote-open.json 里配 publicHost）' };
  }
  const secret = getRemoteSecret(dataRoot);
  const signed = signLinkToken(secret, {
    kind: opts.kind,
    ttlMs: opts.ttlMs ?? cfg.ttlMs,
    now: opts.now,
  });
  const kind = signed.kind;
  const to = kind === 'companion' ? '' : `&to=${encodeURIComponent(kind)}`;
  const origin=cfg.publicOrigin || `http://${host}:${port}`;
  const url = `${origin}/?k=${encodeURIComponent(signed.token)}${to}`;
  return {
    ok: true,
    url,
    kind,
    label: KIND_LABELS[kind] || KIND_LABELS.companion,
    viaHttps: !!cfg.publicOrigin,
    exp: signed.exp,
    ttlMs: signed.ttlMs,
    host,
    port,
    target: KIND_TARGETS[kind],
  };
}

export function remoteStatusForRoot(dataRoot, extra = {}) {
  const cfg = loadRemoteConfig(dataRoot);
  const rt = runtimeRead(dataRoot);
  return {
    ok: true,
    enabled: cfg.enabled,
    running: !!extra.running,
    port: Number(extra.port) || (rt ? rt.port : 0),
    host: String(extra.host || (rt && rt.host) || cfg.host || ''),
    ttlMs: cfg.ttlMs,
    ttlSec: Math.round(cfg.ttlMs / 1000),
    lanHosts: lanAddresses(),
    publicHost: cfg.publicHost || '',
    publicOrigin: cfg.publicOrigin || '',
    error: extra.error || '',
  };
}

// ── 远程白名单：只允许陪伴页面与它们依赖的接口 ─────────────────────────────
export const REMOTE_GET_ONLY = new Set([
  '/api/qqbot-settings/pet',
  '/api/qqbot-settings/pet-media',
  '/api/qqbot-settings/pet-outfit-preview',
  '/api/qqbot-settings/pet-background-image',
  '/api/qqbot-settings/pet-status',
]);

// v19：访谈前缀不再「整段放行」——逐条显式登记手机端需要的接口。
// 新增接口默认不对手机开放；主人专属能力（切模型、复盘私发）显式拒绝。
export const REMOTE_INTERVIEW_ALLOW = new Set([
  INTERVIEW_BASE,
  `${INTERVIEW_BASE}/status`,
  `${INTERVIEW_BASE}/portrait`,
  `${INTERVIEW_BASE}/whoami`,
  `${INTERVIEW_BASE}/start`,
  `${INTERVIEW_BASE}/state`,
  `${INTERVIEW_BASE}/answer`,
  `${INTERVIEW_BASE}/proceed`,
  `${INTERVIEW_BASE}/back`,
  `${INTERVIEW_BASE}/end`,
  `${INTERVIEW_BASE}/tts`,
  `${INTERVIEW_BASE}/audio`,
  `${INTERVIEW_BASE}/record`,
  `${INTERVIEW_BASE}/frame`,
  `${INTERVIEW_BASE}/media/init`,
  `${INTERVIEW_BASE}/media/chunk`,
  `${INTERVIEW_BASE}/media/finish`,
  `${INTERVIEW_BASE}/privacy`,
  `${INTERVIEW_BASE}/models`,
  `${INTERVIEW_BASE}/face`,
  `${INTERVIEW_BASE}/face/state`,
  `${INTERVIEW_BASE}/face/chat`,
  `${INTERVIEW_BASE}/face/recent`,
  `${INTERVIEW_BASE}/live/status`,
  `${INTERVIEW_BASE}/live/feed`,
]);
// 明确列出的主人专属接口：手机持链者也拿不到（服务端仍会再查主体绑定）
export const REMOTE_INTERVIEW_OWNER_ONLY = new Set([
  `${INTERVIEW_BASE}/model`,      // 切换全局/本场工作模型
  `${INTERVIEW_BASE}/review/dm`,  // 复盘发到真实 QQ 私聊
]);
export function isAllowedRemotePath(pathname, method) {
  const m = String(method || 'GET').toUpperCase();
  if (m !== 'GET' && m !== 'HEAD' && m !== 'POST') return false;
  const p = String(pathname || '');
  if (!p.startsWith('/api/qqbot-settings/')) return false;
  if (p.includes('\\') || p.includes('\0') || /(^|\/)\.\.(\/|$)/.test(p)) return false;
  if (REMOTE_GET_ONLY.has(p)) return m !== 'POST';
  if (REMOTE_INTERVIEW_OWNER_ONLY.has(p)) return false;
  if (p === '/api/qqbot-settings/pet-anim') return true;
  if (REMOTE_INTERVIEW_ALLOW.has(p)) return true;
  return false;
}

function parseCookies(req) {
  const raw = String((req.headers && req.headers.cookie) || '');
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function cookieHeader(token, maxAgeSec) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`;
}

function escHtml(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtExp(exp) {
  try {
    return new Date(exp).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

/** 移动端陪伴首页（纯内联 CSS，不依赖外网资源）。 */
export function renderHubHtml({ token, exp, kind = 'companion', mod = {} } = {}) {
  const has = (id) => (typeof mod === 'function' ? !!mod(id) : !!(mod && mod[id]));
  const can = (k) => ((k === 'companion' || k === 'hub') ? true : k === 'pet' ? has('pet')
    : (k === 'face' || k === 'daily' || k === 'interview') ? has('interview')
      : k === 'live' ? (has('interview') && has('live')) : true);
  const cards = [
    { k: 'pet', icon: '🐋', title: '桌宠陪伴', desc: '多形态 / 动作 / 皮肤', on: can('pet'), off: '桌宠模块关着' },
    { k: 'face', icon: '💬', title: '面对面闲聊', desc: '不评分 · 想说就说', on: can('face'), off: '面试官模式关着' },
    { k: 'daily', icon: '🗂', title: '日常（近期消息）', desc: '默认关闭 · 只显示本人私聊最近几条', on: can('daily'), off: '面试官模式关着' },
    { k: 'interview', icon: '🎓', title: '面试练习', desc: '题库 / 追问 / 复盘', on: can('interview'), off: '面试官模式关着' },
    { k: 'live', icon: '📺', title: '直播预演', desc: '只预演，不推流', on: can('live'), off: '面试官模式或直播模块关着' },
  ];
  const links = cards.map((c) => {
    const href = targetForKind(c.k);
    if (!c.on) {
      return `<div class="card off"><div class="ico">${c.icon}</div><div class="tx"><b>${escHtml(c.title)}</b><span>${escHtml(c.off)} · 到电脑设置页 → ⑬ 模块中心 打开</span></div></div>`;
    }
    return `<a class="card" href="${escHtml(href)}"><div class="ico">${c.icon}</div><div class="tx"><b>${escHtml(c.title)}</b><span>${escHtml(c.desc)}</span></div><div class="go">打开 →</div></a>`;
  }).join('');
  const gamesTip = has('games')
    ? '<p class="note">🎮 小游戏：回到 QQ 里对她说「玩猜数字 / 玩成语接龙」就能开局，不在这个页面里。</p>'
    : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<title>🌊 陪伴</title>
<style>
*{box-sizing:border-box}html,body{margin:0;min-height:100%}
body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#e6f1ff;background:radial-gradient(circle at 50% 0%,#14375a 0%,#07111f 60%);min-height:100vh;padding:18px 14px calc(26px + env(safe-area-inset-bottom))}
.wrap{max-width:560px;margin:0 auto}
h1{font-size:20px;margin:4px 0 6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
h1 small{font-size:11px;color:#8fa9c4;font-weight:400;letter-spacing:1px}
.lead{font-size:12px;color:#9fb7d0;line-height:1.7;margin:0 0 12px}
.list{display:flex;flex-direction:column;gap:10px}
.card{display:flex;align-items:center;gap:12px;background:rgba(15,32,54,.92);border:1px solid #1e3a5f;border-radius:14px;padding:13px 14px;text-decoration:none;color:inherit;min-height:64px}
.card:hover,.card:active{border-color:#67e8f9}
.card.off{opacity:.58}
.ico{width:40px;height:40px;border-radius:12px;background:#0b1d33;border:1px solid #1e3a5f;display:flex;align-items:center;justify-content:center;font-size:22px;flex:none}
.tx{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.tx b{font-size:15px}.tx span{font-size:11.5px;color:#93acc7;line-height:1.5}
.go{font-size:12px;color:#67e8f9;flex:none}
.meta{margin-top:16px;padding:10px 12px;border:1px dashed #23456b;border-radius:12px;font-size:11.5px;color:#93acc7;line-height:1.8}
.meta b{color:#dbeafe}
.note{font-size:11px;color:#8fa9c4;line-height:1.7;margin:10px 2px 0}
</style></head><body><div class="wrap">
<h1>🌊 陪伴 <small>限时访问 · 请勿转发</small></h1>
<p class="lead">同一个入口：桌宠陪伴、面对面闲聊、面试练习、直播预演、日常。点哪张卡就进哪个页面。</p>
<div class="list">${links}</div>
${gamesTip}
<div class="meta">
  <div>本次链接有效至 <b>${escHtml(fmtExp(exp))}</b>（过期自动失效，不保存登录态）。</div>
  <div>链接失效后：在 QQ 私聊里再发一次 <b>/陪伴</b>（可带 桌宠 / 面对面 / 面试 / 直播 / 日常）。</div>
  <div>📱 <a href="/selfcheck" style="color:#67e8f9">手机自检</a>（检查麦克风/摄像头/HTTPS 能力；只回传是否授权，不含内容）</div>
  <div>🔒 请勿分享链接或二维码。电脑浮窗「🐋 陪伴」可撤销访问。手机语音与摄像头建议使用 HTTPS 和系统浏览器。</div>
</div>
</div></body></html>`;
}

/** 手机自检页：只在本机检查浏览器能力，不发网络请求、不含令牌/地址/账号 */
export function renderSelfCheckHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>手机自检 · 陪伴</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#07111f;color:#e6f1ff;padding:18px 14px;line-height:1.7}
.wrap{max-width:560px;margin:0 auto}h1{font-size:18px}li{margin:6px 0;font-size:13px;list-style:none;padding:8px 10px;border:1px solid #1e3a5f;border-radius:10px;background:#0f2036}
.ok{color:#34d399}.bad{color:#fbbf24}button{font:inherit;margin:10px 0;padding:8px 12px;border-radius:10px;border:1px solid #1e3a5f;background:#12263f;color:#e6f1ff}
a{color:#67e8f9}.small{font-size:11.5px;color:#93acc7}</style></head><body><div class="wrap">
<h1>📱 手机自检</h1><p class="small">本页只在你手机上做能力检查；结果只回传「安全上下文/麦克风/摄像头是否授权」给电脑端作设备凭证，不含内容、地址或令牌。</p>
<ul id="list"><li>检查中…</li></ul>
<button id="mic">点此测试麦克风授权（会弹出系统/浏览器询问）</button>
<button id="cam">点此测试摄像头授权</button>
<p class="small" id="msg"></p>
<p class="small">局域网 HTTP 能打开页面不等于能调用麦克风：浏览器只在 HTTPS（或 localhost）下开放麦克风/摄像头。QQ 内置页可能限制权限，并且切到系统浏览器后 Cookie 不共享——请从系统浏览器重新打开 /陪伴 链接。</p>
<p><a href="/hub">返回陪伴首页</a></p>
</div><script>
(function(){
  function row(k,v,ok){var li=document.createElement('li');li.innerHTML='<b>'+k+'</b>：<span class="'+(ok?'ok':'bad')+'">'+v+'</span>';document.getElementById('list').appendChild(li);}
  var list=document.getElementById('list');list.innerHTML='';
  var ua=navigator.userAgent||'';
  var inQQ=/QQ\\/|MQQBrowser|MicroMessenger/i.test(ua);
  var sec=!!window.isSecureContext;
  row('安全上下文', sec?'是（HTTPS 或本机）':'否：局域网 HTTP 下麦克风/摄像头会被浏览器禁用', sec);
  row('麦克风/摄像头接口', navigator.mediaDevices&&navigator.mediaDevices.getUserMedia?'存在':'不存在（浏览器不支持或被策略禁用）', !!(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia));
  row('录音 MediaRecorder', window.MediaRecorder?'存在':'不存在', !!window.MediaRecorder);
  row('浏览器语音识别', (window.SpeechRecognition||window.webkitSpeechRecognition)?'存在（多数需要联网）':'不存在（面试页会改用服务器转写）', !!(window.SpeechRecognition||window.webkitSpeechRecognition));
  row('QQ 内置浏览器', inQQ?'是：可能限制麦克风/摄像头，且与系统浏览器不共享登录；建议复制链接到系统浏览器打开':'否', !inQQ);
  row('局域网语音结论', sec?'可以申请麦克风/摄像头授权':'页面与文字可用；音视频需 HTTPS 域名（电脑设置页 → 陪伴 → 跨网络打开）', sec);
  var state={mic:'unverified',cam:'unverified'};
  function report(){
    try{
      fetch('/selfcheck/report',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({secure:sec,mic:state.mic,cam:state.cam})}).catch(function(){});
    }catch(e){}
  }
  report();
  function tryMedia(kind){
    var m=document.getElementById('msg');
    if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){state[kind]='fail';report();m.textContent=kind+'：浏览器不支持（或非安全上下文被禁用）';return;}
    m.textContent=kind+'：等待授权…';
    navigator.mediaDevices.getUserMedia(kind==='mic'?{audio:true}:{video:true}).then(function(s){
      s.getTracks().forEach(function(t){t.stop();});
      state[kind]='ok';report();
      m.textContent=kind+'：授权成功（已立即关闭设备；实际采集与播放仍需真机通话验证）';
    }).catch(function(e){
      var n=(e&&e.name)||'';
      state[kind]='fail';report();
      m.textContent=kind+'：被拒绝或不可用（'+n+'）——检查浏览器站点权限或改用 HTTPS';
    });
  }
  document.getElementById('mic').onclick=function(){tryMedia('mic');};
  document.getElementById('cam').onclick=function(){tryMedia('cam');};
})();
</script></body></html>`;
}

function setBaseHeaders(res) {
  try {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'SAMEORIGIN');
  } catch { /* ignore */ }
}

function sendJson(res, code, obj) {
  try {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
    res.end(body);
  } catch { /* client gone */ }
}

function sendHtml(res, code, html) {
  try {
    const body = Buffer.from(html, 'utf8');
    res.writeHead(code, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': body.length,
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    });
    res.end(body);
  } catch { /* ignore */ }
}

/**
 * 启动远程陪伴 HTTP 服务。
 * opts: { dataRoot, handlers:Map<path,fn>, isModuleOn:(id)=>boolean, config?, host?, port?, logger? }
 * 返回 { ok, server, port, host, url, issueLink, revokeAll, status, close }
 */
export function createRemoteBridge(opts = {}) {
  const dataRoot = String(opts.dataRoot || '').trim();
  if (!dataRoot) throw new Error('dataRoot required');
  const handlers = opts.handlers instanceof Map ? opts.handlers : new Map(Object.entries(opts.handlers || {}));
  const isModuleOn = typeof opts.isModuleOn === 'function' ? opts.isModuleOn : () => true;
  const log = opts.logger || console;
  const cfg = sanitizeConfig({ ...loadRemoteConfig(dataRoot), ...(opts.config || {}) });
  const hostWant = String(opts.host || cfg.host || '0.0.0.0');
  const portWant = opts.port != null ? toInt(opts.port, 0, 0, 65535) : cfg.port;
  let actualPort = 0;
  let listening = false;
  let lastError = '';
  // 手机访问证据：仅在带有效凭据的请求上更新，界面据此点亮「手机已连接」
  let lastDeviceAt = 0;
  let lastDeviceUa = '';
  // 客户端自检证据：手机上实际跑过自检并回传的能力状态（不含内容/地址/令牌）
  let lastSelfcheckAt = 0;
  let lastSelfcheck = { secure: null, mic: 'unverified', cam: 'unverified', ua: '' };

  const server = createServer((req, res) => {
    setBaseHeaders(res);
    let url;
    try { url = new URL(req.url || '/', 'http://localhost'); }
    catch { res.writeHead(400); res.end('bad url'); return; }
    const pathname = url.pathname || '/';
    const method = String(req.method || 'GET').toUpperCase();

    if (pathname === '/health' && (method === 'GET' || method === 'HEAD')) {
      return sendJson(res, 200, { ok: true, service: SERVICE_TAG });
    }

    const secret = getRemoteSecret(dataRoot);
    const now = Date.now();
    let token = String(url.searchParams.get('k') || '').trim();
    let fromQuery = !!token;
    if (!token) token = String(parseCookies(req)[COOKIE_NAME] || '').trim();
    const v = token ? verifyLinkToken(secret, token, { now }) : { ok: false, reason: 'missing' };
    if (!v.ok) {
      const msg = v.reason === 'expired'
        ? '链接已过期：在 QQ 私聊里再发一次 /陪伴 重新获取。'
        : '链接无效或已失效：在 QQ 私聊里再发一次 /陪伴 重新获取。';
      if (pathname.startsWith('/api/')) return sendJson(res, 401, { ok: false, reason: v.reason, message: msg });
      return sendHtml(res, 401, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>链接已失效</title></head><body style="font-family:system-ui,'Microsoft YaHei',sans-serif;padding:32px;line-height:1.8;color:#333"><h2 style="margin:0 0 8px">🌊 陪伴链接已失效</h2><p>${escHtml(msg)}</p></body></html>`);
    }

    try { lastDeviceAt = now; lastDeviceUa = String((req.headers && req.headers['user-agent']) || '').slice(0, 80); } catch { /* ignore */ }

    // 首次带 ?k= 进来：种 HttpOnly cookie，后续页面/接口不再需要在 URL 里带令牌
    if (fromQuery) {
      const secure=loadRemoteConfig(dataRoot).publicOrigin ? '; Secure' : '';
      try { res.setHeader('set-cookie', cookieHeader(token, Math.max(1, Math.round((v.exp - now) / 1000)))+secure); } catch { /* ignore */ }
      if (pathname === '/' || pathname === '/join') {
        const toParam = normalizeKind(url.searchParams.get('to') || (v.kind === 'hub' ? 'companion' : v.kind));
        const allowedTarget = v.kind === 'companion' || v.kind === 'hub' || toParam === v.kind;
        const target = allowedTarget ? targetForKind(toParam) : targetForKind(v.kind);
        res.writeHead(302, { location: target });
        res.end();
        return;
      }
    } else if (pathname === '/' || pathname === '/join') {
      const toParam = normalizeKind(url.searchParams.get('to') || (v.kind === 'hub' ? 'companion' : v.kind));
      const allowedTarget = v.kind === 'companion' || v.kind === 'hub' || toParam === v.kind;
      res.writeHead(302, { location: allowedTarget ? targetForKind(toParam) : targetForKind(v.kind) });
      res.end();
      return;
    }

    if (pathname === '/hub') {
      return sendHtml(res, 200, renderHubHtml({ token: '', exp: v.exp, kind: v.kind, mod: (id) => { try { return isModuleOn(id) !== false; } catch { return false; } } }));
    }

    if (pathname === '/selfcheck' && (method === 'GET' || method === 'HEAD')) {
      try {
        const body = Buffer.from(renderSelfCheckHtml(), 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': body.length,
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        });
        res.end(method === 'HEAD' ? undefined : body);
      } catch { /* ignore */ }
      return;
    }

    // 手机自检结果回传：只记能力状态（安全上下文/麦克风/摄像头授权），不存内容与地址
    if (pathname === '/selfcheck/report' && method === 'POST') {
      let raw = '';
      let tooBig = false;
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 4096) { tooBig = true; try { req.destroy(); } catch { /* ignore */ } }
      });
      req.on('end', () => {
        if (tooBig) return sendJson(res, 413, { ok: false, reason: 'too-large' });
        let b = {};
        try { b = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { ok: false, reason: 'bad-json' }); }
        if (!b || typeof b !== 'object' || Array.isArray(b)) return sendJson(res, 400, { ok: false, reason: 'bad-json' });
        const tri = (x) => (x === true || x === 'ok' ? 'ok' : (x === false || x === 'fail' ? 'fail' : 'unverified'));
        lastSelfcheckAt = Date.now();
        lastSelfcheck = {
          secure: b.secure === true ? true : (b.secure === false ? false : null),
          mic: tri(b.mic),
          cam: tri(b.cam),
          ua: String((req.headers && req.headers['user-agent']) || '').slice(0, 80),
        };
        return sendJson(res, 200, { ok: true });
      });
      req.on('error', () => { try { sendJson(res, 400, { ok: false, reason: 'bad-request' }); } catch { /* ignore */ } });
      return;
    }

    if (!pathname.startsWith('/api/')) {
      return sendHtml(res, 404, '<!doctype html><meta charset="utf-8"><title>404</title><body style="font-family:system-ui;padding:32px"><h3>404 · 没有这个页面</h3><p><a href="/hub">返回陪伴首页</a></p></body>');
    }

    if (!isAllowedRemotePath(pathname, method)) {
      return sendJson(res, 403, { ok: false, reason: 'path-not-allowed', message: '远程打开只允许陪伴相关页面与接口' });
    }
    const moduleId=pathname.startsWith(INTERVIEW_BASE)?'interview':'pet';
    let on=false;
    try {on=isModuleOn(moduleId)===true;} catch {}
    if (!on) return sendHtml(res,403,'<meta charset="utf-8"><p>此模块已关闭，请在电脑端开启。</p><a href="/hub">返回陪伴</a>');
    req.companionRemote=true;
    const handler = handlers.get(pathname);
    if (!handler) {
      return sendJson(res, 404, { ok: false, reason: 'not-found', message: '接口不存在（宿主面板未加载）' });
    }
    if (method === 'POST') {
      // 防止超大请求体打爆本机：这些接口本身各有上限，这里只挡异常大包
      const len = Number((req.headers && req.headers['content-length']) || 0);
      if (Number.isFinite(len) && len > 16 * 1024 * 1024) {
        return sendJson(res, 413, { ok: false, reason: 'too-large', message: '请求体过大' });
      }
    }
    try {
      const r = handler(req, res);
      if (r && typeof r.catch === 'function') {
        r.catch((e) => {
          try { log?.warn?.('[companion-remote] handler error', pathname, String((e && e.message) || e)); } catch { /* ignore */ }
          if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'handler-error', message: '处理失败' });
          else { try { res.end(); } catch { /* ignore */ } }
        });
      }
    } catch (e) {
      try { log?.warn?.('[companion-remote] handler threw', pathname, String((e && e.message) || e)); } catch { /* ignore */ }
      if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'handler-error', message: '处理失败' });
      else { try { res.end(); } catch { /* ignore */ } }
    }
  });

  function close() {
    return new Promise((resolve) => {
      if (!listening) { resolve(); return; }
      const p = actualPort;
      listening = false;
      try { server.close(() => { runtimeClear(dataRoot, p); resolve(); }); } catch { runtimeClear(dataRoot, p); resolve(); }
      // 保险：未完成的 keep-alive 连接不要拖住关闭
      try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
    });
  }

  const api = {
    ok: true,
    server,
    get port() { return actualPort; },
    get host() { return hostWant; },
    get running() { return listening; },
    get error() { return lastError; },
    get url() { return listening ? `http://${hostWant === '0.0.0.0' ? '127.0.0.1' : hostWant}:${actualPort}` : ''; },
    issueLink(o = {}) {
      return issueLinkForRoot(dataRoot, { ...o, portOverride: actualPort });
    },
    revokeAll() { return revokeRemoteLinks(dataRoot); },
    get lastDeviceAt() { return lastDeviceAt; },
    get lastDeviceUa() { return lastDeviceUa; },
    get lastSelfcheckAt() { return lastSelfcheckAt; },
    get lastSelfcheck() { return { ...lastSelfcheck }; },
    status() {
      return {
        ...remoteStatusForRoot(dataRoot, { running: listening, port: actualPort, host: hostWant, error: lastError }),
        lastDeviceAt,
        lastDeviceUa,
        lastSelfcheckAt,
        lastSelfcheck: { ...lastSelfcheck },
      };
    },
    close,
    listen() {
      return new Promise((resolve) => {
        if (listening) { resolve({ ok: true, port: actualPort, host: hostWant }); return; }
        const tries = (portWant > 0 && opts.port == null) ? 10 : 1;
        let attempt = 0;
        const tryListen = (p) => {
          const onErr = (e) => {
            lastError = String((e && e.code) || (e && e.message) || e);
            server.removeListener('listening', onOk);
            if (e && e.code === 'EADDRINUSE' && attempt + 1 < tries && p > 0) {
              attempt += 1;
              tryListen(p + 1);
              return;
            }
            resolve({ ok: false, error: lastError, host: hostWant, port: p });
          };
          const onOk = () => {
            server.removeListener('error', onErr);
            listening = true;
            actualPort = server.address().port;
            lastError = '';
            runtimeWrite(dataRoot, { port: actualPort, host: hostWant });
            resolve({ ok: true, port: actualPort, host: hostWant });
          };
          server.once('error', onErr);
          server.once('listening', onOk);
          try { server.listen(p, hostWant); } catch (e) { onErr(e); }
        };
        tryListen(portWant);
      });
    },
  };
  return api;
}

/** 兜底导出：供命令/测试直接按数据根取链接 */
export const buildLinkForRoot = issueLinkForRoot;

export default {
  createRemoteBridge,
  issueLinkForRoot,
  buildLinkForRoot,
  remoteStatusForRoot,
  revokeRemoteLinks,
  loadRemoteConfig,
  saveRemoteConfig,
  lanAddresses,
  isAllowedRemotePath,
  renderHubHtml,
  signLinkToken,
  verifyLinkToken,
  KIND_TARGETS,
  KIND_LABELS,
};
