/**
 * hooks/companion-panel.mjs — 「陪伴」统一入口：浮窗/QQ 命令拿手机链接 + 局域网远程陪伴服务
 *
 * 为什么单独一个 hook：
 *   · pet-panel 只管桌宠、interview-panel 只管面试/面对面；「手机打开」是跨模块的打开方式，
 *     不应该塞进任何一个业务面板的模块开关里（桌宠关着也要能开面对面）；
 *   · 远程服务需要同时提供 pet 页面与 interview/face 页面，这里用假 webServer 把两个面板的
 *     路由收进同一个白名单分发器，手机端只走签名短链 + 白名单，不暴露宿主 token。
 *
 * 宿主路由（仅本机设置页/命令使用；远程网桥不放行这些路径）：
 *   GET  /api/qqbot-settings/companion/status   远程服务状态 / 局域网地址 / 模块开关
 *   POST /api/qqbot-settings/companion/link     { kind } → 生成短时手机链接
 *   POST /api/qqbot-settings/companion/revoke   换签名密钥（旧链接全部失效）
 *   POST /api/qqbot-settings/companion/config   { enabled } → 开关远程打开
 *
 * 安全：
 *   · 默认只在本机/局域网监听；令牌 30 分钟有效，由 remote-open.mjs 做 HMAC 校验；
 *   · 远程可访问路径严格白名单：/pet 页面与素材/动作、/interview 与 /face 全部接口；
 *     不包含 pet-share / companion/* / 设置/群发/待核对等任何其它路由；
 *   · 热卸载时关闭监听、删除运行时端口文件并归还宿主路由，重载不叠加。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { createModuleGate } from '../lib/module-gate.mjs';
import {
  createRemoteBridge, issueLinkForRoot, remoteStatusForRoot, revokeRemoteLinks,
  loadRemoteConfig, saveRemoteConfig, KIND_TARGETS, KIND_LABELS, sceneError, httpsOrigin,
} from '../lib/remote-open.mjs';

const SELF = fileURLToPath(import.meta.url);
const FILE_ROOT = dirname(dirname(dirname(SELF)));       // …/dshqqbot
const EXT_DIR = join(FILE_ROOT, '.qqbot-extensions');

let DATA_ROOT = FILE_ROOT;
let _disposed = false;
let _attached = false;
let _listening = false;
let bridge = null;
let bridgePromise = null;
let childPanels = [];
const _disposers = [];

function resolveRoot(env) {
  const cand = String((env && env.dataRoot) || '').trim();
  if (cand && existsSync(join(cand, '.qqbot-extensions'))) return cand;
  return FILE_ROOT;
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); try { req.destroy(); } catch { /* ignore */ } return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const t = Buffer.concat(chunks).toString('utf8').trim();
        resolve(t ? JSON.parse(t) : {});
      } catch (e) { reject(e instanceof Error ? e : new Error(String(e))); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  try {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' });
    res.end(buf);
  } catch { /* 客户端断开等，忽略 */ }
}

function gateFor(root) {
  try { return createModuleGate({ dataRoot: root, extDir: EXT_DIR }); }
  catch { return { isOn: () => true }; }
}

function panelModules() {
  const g = gateFor(DATA_ROOT);
  const out = {};
  for (const id of ['pet', 'games', 'interview', 'live']) {
    try { out[id] = g.isOn(id) === true; } catch { out[id] = false; }
  }
  return out;
}

async function closeBridge() {
  const b = bridge;
  bridge = null;
  _listening = false;
  if (b) { try { await b.close(); } catch { /* ignore */ } }
  const panels = childPanels.splice(0);
  for (const p of panels) {
    try { if (p && typeof p.dispose === 'function') p.dispose(); } catch { /* ignore */ }
  }
  try { bridgePromise = null; } catch { /* ignore */ }
}

async function ensureBridge() {
  if (_disposed) return { ok: false, reason: 'disposed', message: '陪伴服务已卸载（重启 DSH 后再试）' };
  if (bridge && _listening) return { ok: true, port: bridge.port, host: bridge.host, url: bridge.url };
  if (bridgePromise) return bridgePromise;
  bridgePromise = (async () => {
    const cfg = loadRemoteConfig(DATA_ROOT);
    if (!cfg.enabled) return { ok: false, reason: 'disabled', message: '远程打开已关闭（设置页 → 浮窗「🐋 陪伴」→ 手机打开 → 开启）' };
    const handlers = new Map();
    const loaded = [];
    const fakeWs = {
      register({ path, handler }) {
        if (!path || typeof handler !== 'function') return () => {};
        handlers.set(path, handler);
        return () => { if (handlers.get(path) === handler) handlers.delete(path); };
      },
      unregister(path) { handlers.delete(path); },
    };
    const hooks = join(EXT_DIR, 'hooks');
    const mountOne = async (file, remoteOnly) => {
      const p = join(hooks, file);
      if (!existsSync(p)) return;
      try {
        const href = pathToFileURL(p).href + '?companion=' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        const mod = await import(href);
        if (mod && typeof mod.run === 'function') {
          await mod.run({ dataRoot: DATA_ROOT, logger: console, remoteOnly: remoteOnly === true, ctx: { webServer: fakeWs } });
          loaded.push(mod);
        }
      } catch (e) {
        console.warn(`[companion-panel] 面板 ${file} 未挂入远程服务:`, String((e && e.message) || e));
      }
    };
    await mountOne('interview-panel.mjs', false);
    await mountOne('pet-panel.mjs', true);
    childPanels = loaded;
    if (_disposed) {
      for (const p of loaded) { try { p.dispose && p.dispose(); } catch { /* ignore */ } }
      childPanels = [];
      return { ok: false, reason: 'disposed', message: '陪伴服务已卸载' };
    }
    if (!handlers.size) return { ok: false, reason: 'no-handlers', message: '面板路由没加载出来（重启 DSH 或检查扩展是否完整）' };
    const b = createRemoteBridge({
      dataRoot: DATA_ROOT,
      handlers,
      isModuleOn: (id) => { try { return gateFor(DATA_ROOT).isOn(id) === true; } catch { return false; } },
      logger: console,
    });
    const r = await b.listen();
    if (!r.ok) {
      for (const p of loaded) { try { p.dispose && p.dispose(); } catch { /* ignore */ } }
      childPanels = [];
      return { ok: false, reason: 'listen-failed', error: r.error || '', message: '端口监听失败：' + (r.error || '未知原因') };
    }
    if (_disposed) {
      try { await b.close(); } catch { /* ignore */ }
      for (const p of loaded) { try { p.dispose && p.dispose(); } catch { /* ignore */ } }
      childPanels = [];
      return { ok: false, reason: 'disposed', message: '陪伴服务已卸载' };
    }
    bridge = b;
    _listening = true;
    console.log(`[companion-panel] 远程陪伴已监听 ${b.host}:${b.port}（${handlers.size} 条路由；手机打开走签名短链）`);
    return { ok: true, port: b.port, host: b.host, url: b.url };
  })().catch((e) => ({ ok: false, reason: 'exception', message: String((e && e.message) || e) }))
    .finally(() => { bridgePromise = null; });
  return bridgePromise;
}

async function statusObj() {
  const cfg = loadRemoteConfig(DATA_ROOT);
  let err = '';
  let running = false;
  let port = 0;
  let host = cfg.host;
  if (cfg.enabled) {
    const r = await ensureBridge();
    if (r.ok) { running = true; port = r.port; host = r.host; }
    else err = r.message || r.reason || '启动失败';
  }
  return {
    ...remoteStatusForRoot(DATA_ROOT, { running, port, host, error: err }),
    lastDeviceAt: (bridge && bridge.lastDeviceAt) || 0,
    lastDeviceUa: (bridge && bridge.lastDeviceUa) || '',
    lastSelfcheckAt: (bridge && bridge.lastSelfcheckAt) || 0,
    lastSelfcheck: (bridge && bridge.lastSelfcheck) || { secure: null, mic: 'unverified', cam: 'unverified', ua: '' },
    kindTargets: KIND_TARGETS,
    kindLabels: KIND_LABELS,
    modules: panelModules(),
  };
}

function attach(serverCtx) {
  if (_disposed || _attached) return;
  const realWs = serverCtx && serverCtx.webServer;
  if (!realWs || typeof realWs.register !== 'function') return;
  _attached = true;
  const ws = {
    register: (...a) => {
      const d = realWs.register(...a);
      if (typeof d === 'function') _disposers.push(d);
      return d;
    },
  };
  const reg = (path, handler) => {
    try { ws.register({ kind: 'exact', path, handler }); }
    catch (e) { console.warn('[companion-panel] 注册路由失败', path, String((e && e.message) || e)); }
  };

  reg('/api/qqbot-settings/companion/status', async (req, res) => {
    try {
      if (String(req.method || 'GET').toUpperCase() !== 'GET') return sendJson(res, 405, { ok: false, message: '只支持 GET' });
      return sendJson(res, 200, await statusObj());
    } catch (e) { return sendJson(res, 500, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg('/api/qqbot-settings/companion/link', async (req, res) => {
    try {
      if (String(req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, message: '只支持 POST' });
      let body = {};
      try { body = await readJsonBody(req); } catch { body = {}; }
      const kind = String(body.kind || 'companion');
      const message=sceneError(kind,panelModules());
      if(message) return sendJson(res,200,{ok:false,reason:'module-off',message});
      const cfg = loadRemoteConfig(DATA_ROOT);
      if (!cfg.enabled) return sendJson(res, 200, { ok: false, reason: 'disabled', message: '远程打开已关闭（点「开启」后再生成）' });
      const r0 = await ensureBridge();
      if (!r0.ok) return sendJson(res, 200, { ok: false, reason: r0.reason || 'not-running', message: r0.message || '服务未启动' });
      const link = bridge && bridge.running ? bridge.issueLink({ kind }) : issueLinkForRoot(DATA_ROOT, { kind });
      if(link.ok){
        res.setHeader?.('Cache-Control','no-store');
        try {
          const qr=await import('qrcode');
          link.qr=await (qr.default||qr).toDataURL(link.url,{margin:3,width:240,errorCorrectionLevel:'M'});
        } catch { link.qrError='本机二维码组件不可用，请复制链接'; }
      }
      return sendJson(res, 200, link);
    } catch (e) { return sendJson(res, 500, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg('/api/qqbot-settings/companion/revoke', async (req, res) => {
    try {
      if (String(req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, message: '只支持 POST' });
      revokeRemoteLinks(DATA_ROOT);
      return sendJson(res, 200, { ok: true, message: '旧链接已全部失效；需要时重新生成即可' });
    } catch (e) { return sendJson(res, 500, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg('/api/qqbot-settings/companion/config', async (req, res) => {
    try {
      if (String(req.method || 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, message: '只支持 POST' });
      let body = {};
      try { body = await readJsonBody(req); } catch { body = {}; }
      if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, message: 'enabled 必须是 true/false' });
      const patch={enabled:body.enabled};
      const prev=loadRemoteConfig(DATA_ROOT);
      if(Object.hasOwn(body,'publicOrigin')){
        try {patch.publicOrigin=httpsOrigin(body.publicOrigin)}
        catch {return sendJson(res,400,{ok:false,message:'请输入 HTTPS 专用域名，如 https://phone.example.com，不带路径'})}
      }
      saveRemoteConfig(DATA_ROOT, patch);
      if(!body.enabled || ('publicOrigin' in patch && prev.publicOrigin!==patch.publicOrigin)) revokeRemoteLinks(DATA_ROOT);
      if (body.enabled === false) await closeBridge();
      const st = await statusObj();
      return sendJson(res, 200, { ok: true, ...st });
    } catch (e) { return sendJson(res, 500, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 启动即把远程服务拉起（默认开启）；未开启时保持关闭，等用户 /config 打开
  try { void ensureBridge().catch(() => {}); } catch { /* ignore */ }
}

export async function run(env = {}) {
  DATA_ROOT = resolveRoot(env);
  _disposed = false;
  _attached = false;
  _listening = false;
  const { ctx } = env;
  if (!ctx) return;
  try { ctx.inject(['webServer'], (serverCtx) => attach(serverCtx)); } catch { /* ignore */ }
  try { if (ctx.webServer) attach(ctx); } catch { /* ignore */ }
}

export async function dispose() {
  _disposed = true;
  _attached = false;
  const ds = _disposers.splice(0);
  for (const d of ds) {
    try { if (typeof d === 'function') d(); } catch { /* ignore */ }
  }
  await closeBridge();
}

export default { run, dispose };
