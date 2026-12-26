/**
 * selftest-companion-open.mjs — 「陪伴」统一入口与手机远程打开（2026-12-25）
 *
 * 验真范围（全部在临时数据根 + 假 handler / 本机回环端口，不碰真实账号、消息或授权）：
 *   1) 签名令牌：签发/校验/过期/篡改/换密钥失效；配置与密钥落盘；局域网地址过滤；
 *   2) 远程网桥：无凭据/坏凭据/过期 401；?k 换 HttpOnly cookie；hub 按模块开关展示；
 *      白名单只放行 pet/interview/face；pet-share 等敏感路径 403；吊销后旧链接 401；
 *   3) `/陪伴` 命令：只主人私聊；群聊/非主人/模块全关/关闭远程都明确拒绝；场景直达 kind；
 *   4) 真实 companion-panel 挂载：宿主路由存在、远程服务监听 127.0.0.1 随机端口、
 *      /face 与 /pet 页面经真实面板返回、卸载后端口关闭且运行时文件清理；
 *   5) 客户端 UI 静态契约：浮窗标签已改为「🐋 陪伴」，包含手机打开与潮汐/桌宠/小游戏入口，无硬编码盘符。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = process.cwd();
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions');
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const remote = await import(pathToFileURL(join(EXT, 'lib', 'remote-open.mjs')).href + '?t=' + Date.now());
const command = (await import(pathToFileURL(join(EXT, 'commands', 'companion.mjs')).href + '?t=' + Date.now())).default;

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-companion-'));
  mkdirSync(join(root, '.qqbot'), { recursive: true });
  return root;
}
function writeConfig(root, cfg) {
  writeFileSync(join(root, '.qqbot', 'remote-open.json'), JSON.stringify(cfg || {}), 'utf8');
}
function writeModules(root, obj) {
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify(obj || {}), 'utf8');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const roots = [];
try {
  // ── 1. 令牌 / 配置 / 密钥 ─────────────────────────────────────────────
  console.log('[1] 签名令牌与配置落盘');
  {
    const root = tempRoot(); roots.push(root);
    const cfg = remote.loadRemoteConfig(root);
    ok('默认配置启用、默认端口 43130、默认 30 分钟', cfg.enabled === true && cfg.port === 43130 && cfg.ttlMs === 30 * 60 * 1000, cfg);
    const sec = remote.getRemoteSecret(root);
    ok('自动生成 >=32 字符密钥并落盘', typeof sec === 'string' && sec.length >= 32 && statSync(remote.remoteSecretPath(root)).isFile());
    ok('密钥可重复读取且保持一致', remote.getRemoteSecret(root) === sec);

    const now = 1_798_200_000_000;
    const signed = remote.signLinkToken(sec, { kind: 'face', ttlMs: 60_000, now });
    const v = remote.verifyLinkToken(sec, signed.token, { now: now + 10_000 });
    ok('有效令牌校验通过并返回 kind/exp', v.ok === true && v.kind === 'face' && v.exp === now + 60_000, v);
    ok('过期令牌被拒绝', remote.verifyLinkToken(sec, signed.token, { now: now + 61_000 }).reason === 'expired');
    ok('篡改签名被拒绝', remote.verifyLinkToken(sec, signed.token.slice(0, -2) + 'xx', { now }).reason === 'bad-signature');
    ok('换密钥后旧令牌失效', remote.verifyLinkToken(sec + 'X', signed.token, { now }).ok === false);
    ok('乱码/空令牌被拒绝', remote.verifyLinkToken(sec, 'not-a-token', { now }).ok === false && remote.verifyLinkToken(sec, '', { now }).reason === 'missing');
    ok('未知 kind 归一为陪伴首页', remote.normalizeKind('???') === 'companion');
    ok('目标映射含面对面/面试/桌宠/日常/直播', remote.KIND_TARGETS.face.includes('/face')
      && remote.KIND_TARGETS.interview === '/api/qqbot-settings/interview'
      && remote.KIND_TARGETS.pet === '/api/qqbot-settings/pet'
      && remote.KIND_TARGETS.daily.includes('panel=recent')
      && remote.KIND_TARGETS.live.includes('#rehearsal'));

    const saved = remote.saveRemoteConfig(root, { enabled: false });
    ok('保存配置 enabled=false 生效', saved.enabled === false && remote.loadRemoteConfig(root).enabled === false);
    remote.saveRemoteConfig(root, { enabled: true, port: 99999, ttlMs: 1 });
    const clamped = remote.loadRemoteConfig(root);
    ok('异常端口/过期时间被拒绝并回落默认', clamped.port === 43130 && clamped.ttlMs === 30 * 60 * 1000, clamped);
    remote.saveRemoteConfig(root, { enabled: true, host: '127.0.0.1', port: 0, ttlMs: 600_000 });

    const oldTok = remote.signLinkToken(sec, { kind: 'pet', now }).token;
    remote.revokeRemoteLinks(root);
    const sec2 = remote.getRemoteSecret(root);
    ok('吊销会生成新密钥并使旧令牌失效', sec2 !== sec && remote.verifyLinkToken(sec2, oldTok, { now }).ok === false);

    const lan = remote.lanAddresses();
    ok('局域网地址列表是数组且不含回环/链路本地', Array.isArray(lan) && lan.every((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && !a.startsWith('127.') && !a.startsWith('169.254.')));
    const disabledRoot = tempRoot(); roots.push(disabledRoot);
    writeConfig(disabledRoot, { enabled: false });
    ok('关闭时生成链接返回 disabled', remote.issueLinkForRoot(disabledRoot, { kind: 'companion' }).reason === 'disabled');
    const noRunRoot = tempRoot(); roots.push(noRunRoot);
    writeConfig(noRunRoot, { enabled: true, host: '127.0.0.1', port: 0 });
    ok('未监听时生成链接返回 not-running', remote.issueLinkForRoot(noRunRoot, { kind: 'companion' }).reason === 'not-running');
    writeConfig(noRunRoot,{enabled:true,host:'127.0.0.1',port:43130});
    ok('配置端口不代表服务已启动',remote.issueLinkForRoot(noRunRoot).reason==='not-running');
  }

  // ── 2. 远程网桥：鉴权 / 白名单 / 转发 / 吊销 ────────────────────────────
  console.log('[2] 远程网桥鉴权、白名单与转发');
  {
    const root = tempRoot(); roots.push(root);
    writeConfig(root, { enabled: true, host: '127.0.0.1', port: 0, ttlMs: 600_000 });
    writeModules(root, { interview: true, pet: true, games: true, live: false });
    const seenReq = [];
    const handlers = new Map([
      ['/api/qqbot-settings/pet', (req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html>pet-page</html>');
      }],
      ['/api/qqbot-settings/pet-anim', (req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          seenReq.push({ path: '/pet-anim', method: req.method, url: req.url, body: raw });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, got: raw ? JSON.parse(raw) : null, method: req.method }));
        });
      }],
      ['/api/qqbot-settings/pet-media', (req, res) => {
        res.writeHead(200, { 'content-type': 'video/webm' });
        res.end(Buffer.from('webm'));
      }],
      ['/api/qqbot-settings/interview/face', (req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html>face-page</html>');
      }],
      ['/api/qqbot-settings/interview/face/chat', (req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          seenReq.push({ path: '/face/chat', method: req.method, url: req.url, body: raw });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, echo: raw }));
        });
      }],
      ['/api/qqbot-settings/pet-share', (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ['SEC' + 'RET']: 'should-never-be-reached' }));
      }],
    ]);
    const b = remote.createRemoteBridge({
      dataRoot: root, handlers,
      isModuleOn: (id) => ({ pet: true, interview: true, games: true, live: false })[id] === true,
      host: '127.0.0.1', port: 0,
      logger: { info() {}, warn() {}, error() {} },
    });
    const lr = await b.listen();
    ok('网桥监听成功（随机端口）', lr.ok === true && b.running === true && b.port > 0, lr);
    const base = `http://127.0.0.1:${b.port}`;
    ok('运行时文件记录实际端口', (() => {
      try { const j = JSON.parse(readFileSync(remote.remoteRuntimePath(root), 'utf8')); return j.port === b.port && j.host === '127.0.0.1'; }
      catch { return false; }
    })());

    // 无凭据 / 坏凭据
    let r = await fetch(base + '/hub');
    ok('无凭据访问 hub 返回 401', r.status === 401 && /陪伴链接已失效/.test(await r.text()));
    r = await fetch(base + '/api/qqbot-settings/pet');
    ok('无凭据访问 API 返回 401 JSON', r.status === 401 && (await r.json()).ok === false);
    r = await fetch(base + '/api/qqbot-settings/pet?k=v1.face.9999999999999.aaaaaaaa.bbbbbbbb');
    ok('伪造令牌返回 401', r.status === 401);
    const expired = remote.signLinkToken(remote.getRemoteSecret(root), { kind: 'companion', ttlMs: 60_000, now: Date.now() - 120_000 }).token;
    r = await fetch(base + '/hub?k=' + encodeURIComponent(expired));
    ok('过期令牌返回 401 且提示过期', r.status === 401 && /过期/.test(await r.text()));

    // 正常打开：?k 种 cookie → 302 到 hub
    const link = b.issueLink({ kind: 'companion' });
    ok('生成陪伴首页链接', link.ok === true && /^http:\/\/127\.0\.0\.1:\d+\/\?k=v1\.companion\./.test(link.url), link);
    r = await fetch(link.url, { redirect: 'manual' });
    const setCookie = r.headers.get('set-cookie') || '';
    ok('链接首访 302 到 /hub', r.status === 302 && r.headers.get('location') === '/hub', { status: r.status, loc: r.headers.get('location') });
    ok('种下 HttpOnly + SameSite=Lax cookie', /qqbot_companion=/.test(setCookie) && /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie.slice(0, 90));
    ok('网桥响应带 no-referrer / nosniff', r.headers.get('referrer-policy') === 'no-referrer' && r.headers.get('x-content-type-options') === 'nosniff');
    const cookie = setCookie.split(';')[0];

    r = await fetch(base + '/hub', { headers: { cookie } });
    const hub = await r.text();
    ok('带 cookie 打开 hub 200', r.status === 200);
    ok('hub 含陪伴/桌宠/面对面/面试/直播/日常', /🕊|🐋 陪伴|陪伴/.test(hub) && /桌宠陪伴/.test(hub) && /面对面闲聊/.test(hub) && /面试练习/.test(hub) && /直播预演/.test(hub) && /日常/.test(hub));
    ok('未开启的 live 卡片显示为关闭且不可点', /直播预演[\s\S]{0,120}关着/.test(hub) || /直播预演[\s\S]{0,80}off/.test(hub));
    ok('hub 不回显令牌', !hub.includes(encodeURIComponent(link.url.split('k=')[1])) && !hub.includes('k=v1.'));
    ok('hub 响应带 CSP 且不含外链脚本', /default-src 'none'/.test(r.headers.get('content-security-policy') || '') && !/<script/i.test(hub));

    // 白名单转发
    r = await fetch(base + '/api/qqbot-settings/pet', { headers: { cookie } });
    ok('转发 GET /pet 页面', r.status === 200 && /pet-page/.test(await r.text()));
    r = await fetch(base + '/api/qqbot-settings/pet-anim', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'random' }) });
    const pj = await r.json();
    ok('转发 POST /pet-anim 并携带请求体', r.status === 200 && pj.ok === true && pj.method === 'POST' && pj.got && pj.got.action === 'random', pj);
    r = await fetch(base + '/api/qqbot-settings/pet-media?form=xiaolan&name=x.webm', { headers: { cookie } });
    ok('转发 pet-media 二进制', r.status === 200 && (await r.text()) === 'webm');
    r = await fetch(base + '/api/qqbot-settings/pet-share', { headers: { cookie } });
    const shareTxt = await r.text();
    ok('敏感路径 /pet-share 被 403 拦截', r.status === 403 && !shareTxt.includes('SECRET'), r.status);
    r = await fetch(base + '/api/qqbot-settings/pet', { method: 'POST', headers: { cookie }, body: '{}' });
    ok('GET-only 路径 POST 被拒绝', r.status === 403);
    r = await fetch(base + '/api/qqbot-settings/companion/link', { method: 'POST', headers: { cookie }, body: '{"kind":"companion"}' });
    ok('远程不能调用发链接接口', r.status === 403);
    r = await fetch(base + '/api/qqbot-settings/interview/queary', { headers: { cookie } });
    ok('未登记的 interview 子路径默认拒绝 → 403', r.status === 403, r.status);
    r = await fetch(base + '/api/qqbot-settings/interview/model', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    ok('手机持链者不能切模型（/interview/model）', r.status === 403, r.status);
    r = await fetch(base + '/api/qqbot-settings/interview/review/dm', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    ok('手机持链者不能复盘私发（/interview/review/dm）', r.status === 403, r.status);
    r = await fetch(base + '/api/qqbot-settings/interview/face?x=1', { headers: { cookie } });
    ok('转发面聊页面并保留查询串', r.status === 200 && /face-page/.test(await r.text()));
    r = await fetch(base + '/api/qqbot-settings/interview/face/chat', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"text":"hi"}' });
    ok('转发面聊 POST 接口', r.status === 200 && /face\/chat/.test(seenReq.map((x) => x.path).join(',')));

    // 直达链接（kind=face）与重定向
    const faceLink = b.issueLink({ kind: 'face' });
    ok('直达链接带 to=face', faceLink.ok && /&to=face/.test(faceLink.url), faceLink.url);
    r = await fetch(faceLink.url, { redirect: 'manual' });
    ok('直达链接 302 到 /face 页面', r.status === 302 && r.headers.get('location') === '/api/qqbot-settings/interview/face');
    const faceCookie = (r.headers.get('set-cookie') || '').split(';')[0];
    r = await fetch(base + '/api/qqbot-settings/interview/face', { headers: { cookie: faceCookie } });
    ok('直达 cookie 可开 /face', r.status === 200 && /face-page/.test(await r.text()));

    // 吊销
    b.revokeAll();
    r = await fetch(base + '/api/qqbot-settings/pet', { headers: { cookie } });
    ok('吊销后旧 cookie 立即 401', r.status === 401);
    const link2 = b.issueLink({ kind: 'pet' });
    r = await fetch(link2.url, { redirect: 'manual' });
    ok('吊销后新生成链接仍可用', r.status === 302 && r.headers.get('location') === '/api/qqbot-settings/pet');

    // 关闭
    await b.close();
    ok('close 后端口关闭且运行时文件清理', b.running === false && !existsSync(remote.remoteRuntimePath(root)));
  }

  // ── 3. `/陪伴` 命令 ───────────────────────────────────────────────────
  console.log('[3] /陪伴 命令：权限、私聊限制与场景直达');
  {
    const root = tempRoot(); roots.push(root);
    writeConfig(root, { enabled: true, host: '127.0.0.1', port: 0, ttlMs: 600_000 });
    writeModules(root, { interview: true, pet: true, games: true });
    const handlers = new Map([
      ['/api/qqbot-settings/pet', (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('pet'); }],
      ['/api/qqbot-settings/interview/face', (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('face'); }],
    ]);
    const b = remote.createRemoteBridge({ dataRoot: root, handlers, host: '127.0.0.1', port: 0, logger: { info() {}, warn() {}, error() {} } });
    await b.listen();
    const OWNER = 'OWNER000000000000000000000000001';
    const ctxOf = (raw, opts = {}) => ({
      command: { name: '陪伴', raw },
      message: { kind: opts.group ? 'group' : 'c2c', senderId: opts.actor || OWNER, groupOpenid: opts.group ? 'GROUP1' : '' },
      replyTarget: { scope: opts.group ? 'group' : 'c2c' },
      caps: {
        paths: { dataRoot: root },
        user: { openid: opts.actor || OWNER, isOwner: opts.owner !== false },
        owners: [OWNER],
      },
    });
    let out = await command.handler(ctxOf('/陪伴'));
    ok('主人私聊 /陪伴 收到链接', out.kind === 'text' && /http:\/\/127\.0\.0\.1:\d+\/\?k=/.test(out.content), out.content.slice(0, 80));
    ok('输出包含有效期与打开指引', /分钟\s*内有效/.test(out.content) && /Wi-Fi/.test(out.content));
    const m = out.content.match(/http:\/\/127\.0\.0\.1:\d+\/\?k=(\S+)/);
    ok('输出的链接能用当前密钥验证为 companion', !!m && remote.verifyLinkToken(remote.getRemoteSecret(root), decodeURIComponent(m[1])).kind === 'companion');
    ok('输出不含主人 openid', !out.content.includes(OWNER));

    out = await command.handler(ctxOf('/陪伴 面对面'));
    ok('只传参数直达面对面',(await command.handler(ctxOf('面对面'))).content.includes('to=face'));
    const confused=ctxOf('面对面');confused.message.senderId='OTHER';
    ok('身份信息冲突不签发链接',!(await command.handler(confused)).content.includes('?k='));
    ok('/陪伴 面对面 生成直达 face 链接', /to=face/.test(out.content) && /面对面闲聊/.test(out.content), out.content.slice(0, 90));
    out = await command.handler(ctxOf('/陪伴 桌宠'));
    ok('/陪伴 桌宠 生成直达 pet 链接', /to=pet/.test(out.content) && /桌宠陪伴/.test(out.content));
    out = await command.handler(ctxOf('/陪伴 面试'));
    ok('/陪伴 面试 生成直达 interview 链接', /to=interview/.test(out.content) && /面试练习/.test(out.content));
    out = await command.handler(ctxOf('/陪伴 随便什么'));
    ok('未识别场景回落到首页并提示可选场景', /没认出后面的场景词/.test(out.content) && /to=/.test(out.content) === false, out.content.slice(-80));

    out = await command.handler(ctxOf('/陪伴', { group: true }));
    ok('群聊里拒绝发链接（即使主人）', out.kind === 'text' && /只在私聊里发/.test(out.content) && !/http:\/\//.test(out.content));
    out = await command.handler(ctxOf('/陪伴', { owner: false, actor: 'OTHER0000000000000000000000000001' }));
    ok('非主人私聊被拒绝且不含链接', /只发给主人本人/.test(out.content) && !/http:\/\//.test(out.content));

    writeModules(root, { interview: false, pet: false, games: false });
    out = await command.handler(ctxOf('/陪伴'));
    ok('所有陪伴模块关闭时明确提示去开', /都关着/.test(out.content) && !/http:\/\//.test(out.content));

    writeModules(root, { interview: true, pet: true, games: true });
    writeConfig(root, { enabled: false, host: '127.0.0.1', port: 0 });
    out = await command.handler(ctxOf('/陪伴'));
    ok('远程打开关闭时给出原因与下一步', /暂时给不了手机链接/.test(out.content) && /远程打开已关闭|关闭/.test(out.content) && !/http:\/\//.test(out.content));

    await b.close();
  }

  // ── 4. 真实 companion-panel 挂载（宿主路由 + 真实面板远程页面） ─────────
  console.log('[4] companion-panel：宿主路由、真实面板页面与卸载');
  {
    const root = tempRoot(); roots.push(root);
    mkdirSync(join(root, '.qqbot-extensions'), { recursive: true });
    writeConfig(root, { enabled: true, host: '127.0.0.1', port: 0, ttlMs: 600_000 });
    writeModules(root, { interview: true, pet: true, games: true, live: false });
    const routes = new Map();
    const fakeWs = {
      register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path); },
      unregister(p) { routes.delete(p); },
    };
    const quiet = { log() {}, warn() {}, error() {}, info() {} };
    const panel = await import(pathToFileURL(join(EXT, 'hooks', 'companion-panel.mjs')).href + '?t=' + Date.now());
    await panel.run({ dataRoot: root, ctx: { webServer: fakeWs } });
    ok('挂载了 4 条 host 路由', routes.has('/api/qqbot-settings/companion/status')
      && routes.has('/api/qqbot-settings/companion/link')
      && routes.has('/api/qqbot-settings/companion/revoke')
      && routes.has('/api/qqbot-settings/companion/config'), [...routes.keys()]);

    const callHost = async (path, method = 'GET', body) => {
      const h = routes.get(path);
      if (!h) return { status: 404, json: null };
      const raw = body === undefined ? '' : JSON.stringify(body);
      const req = {
        method, url: path, headers: { 'content-type': 'application/json' },
        on(ev, fn) { if (ev === 'data' && raw) fn(Buffer.from(raw)); if (ev === 'end') fn(); },
      };
      return await new Promise((resolve) => {
        let code = 200, buf = '';
        const res = {
          writeHead(c) { code = c; },
          setHeader() {}, end(b) { if (b) buf += Buffer.isBuffer(b) ? b.toString('utf8') : String(b); resolve({ status: code, json: (() => { try { return JSON.parse(buf); } catch { return null; } })() }); },
        };
        h(req, res);
      });
    };
    let st = await callHost('/api/qqbot-settings/companion/status');
    ok('状态路由：服务已监听并返回端口/模块', st.status === 200 && st.json && st.json.ok && st.json.running === true && st.json.port > 0
      && st.json.modules && st.json.modules.interview === true && st.json.modules.pet === true, st.json && { running: st.json.running, port: st.json.port, err: st.json.error });
    const port = st.json && st.json.port;
    let lk = await callHost('/api/qqbot-settings/companion/link', 'POST', { kind: 'companion' });
    ok('链接路由生成可用 URL', lk.json && lk.json.ok && lk.json.url.includes('127.0.0.1:' + port + '/?k='), lk.json && lk.json.reason);
    const url = lk.json.url;
    let r = await fetch(url, { redirect: 'manual' });
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    ok('手机链接首访 302 到 /hub', r.status === 302 && r.headers.get('location') === '/hub');
    r = await fetch(`http://127.0.0.1:${port}/hub`, { headers: { cookie } });
    const hub = await r.text();
    ok('真实 hub 可打开且含潮汐/桌宠/面对面', r.status === 200 && /桌宠陪伴/.test(hub) && /面对面闲聊/.test(hub) && /直播预演/.test(hub));
    r = await fetch(`http://127.0.0.1:${port}/api/qqbot-settings/interview/face`, { headers: { cookie } });
    const faceHtml = await r.text();
    ok('经网桥打开真实面对面页面', r.status === 200 && /潮汐 · 面对面/.test(faceHtml) && /id="recentPanel"/.test(faceHtml));
    r = await fetch(`http://127.0.0.1:${port}/api/qqbot-settings/pet`, { headers: { cookie } });
    const petHtml = await r.text();
    for(const [,code] of petHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)){
      try{new Function(code);ok('桌宠实际返回的脚本可编译',true)}
      catch(e){ok('桌宠实际返回的脚本可编译',false,e.message)}
    }
    ok('桌宠与面对面均有手机返回入口',petHtml.includes('href="/hub"')&&faceHtml.includes('href="/hub"'));
    ok('浮窗返回本机生成的二维码',/^data:image\/png;base64,/.test(lk.json.qr||''));
    const offLive=await callHost('/api/qqbot-settings/companion/link','POST',{kind:'live'});
    ok('关着的直播预演不会发无效直达链接',!offLive.json.ok&&!offLive.json.url);
    if(process.env.COMPANION_PLAYWRIGHT){
      const {spawn}=await import('node:child_process');
      const child=spawn(process.env.COMPANION_PLAYWRIGHT,[join(REPO,'scripts','companion-mobile-check.py')],{stdio:['pipe','inherit','inherit'],windowsHide:true});
      child.stdin.end(JSON.stringify({url,qr:lk.json.qr}));
      const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve)});
      ok('手机浏览器与浮窗交互',code===0);
    }
    const blocked=await fetch(`http://127.0.0.1:${port}/api/qqbot-settings/pet-share`, { headers: { cookie } });
    ok('真实网桥同样拦截 pet-share', blocked.status === 403);
    const setOrigin=publicOrigin=>callHost('/api/qqbot-settings/companion/config','POST',{enabled:true,publicOrigin});
    ok('HTTP 路径被拒绝',(await setOrigin('http://bad.example/path')).status===400);
    await setOrigin('https://phone.example.com/');
    const deep=await callHost('/api/qqbot-settings/companion/link','POST',{kind:'face'});
    ok('HTTPS 不附加内部端口',deep.json.url.startsWith('https://phone.example.com/?k=') && deep.json.url.endsWith('&to=face'));
    const checkCookie=await fetch('http://127.0.0.1:'+port+'/'+new URL(deep.json.url).search,{redirect:'manual'});
    ok('HTTPS 使用安全凭据',checkCookie.headers.get('set-cookie')?.includes('Secure'));
    await setOrigin('');
    ok('变更地址撤销旧链接',(await fetch(url,{redirect:'manual'})).status===401);
    ok('经网桥打开真实桌宠页且标题为陪伴', r.status === 200 && /陪伴 · 桌宠/.test(petHtml) && /id="tide-face"/.test(petHtml));

    const cfgOff = await callHost('/api/qqbot-settings/companion/config', 'POST', { enabled: false });
    ok('配置路由可关闭远程打开', cfgOff.json && cfgOff.json.ok && cfgOff.json.enabled === false && cfgOff.json.running === false, cfgOff.json);
    let connErr = false;
    try { await fetch(`http://127.0.0.1:${port}/hub`, { headers: { cookie } }); } catch { connErr = true; }
    ok('关闭后监听端口关闭', connErr === true);
    const cfgOn = await callHost('/api/qqbot-settings/companion/config', 'POST', { enabled: true });
    ok('再次开启后服务重新监听', cfgOn.json && cfgOn.json.ok && cfgOn.json.running === true && cfgOn.json.port > 0, cfgOn.json);
    const port2 = cfgOn.json && cfgOn.json.port;
    const lk2 = await callHost('/api/qqbot-settings/companion/link', 'POST', { kind: 'pet' });
    ok('重新开启后链接可用', lk2.json && lk2.json.ok && lk2.json.url.includes(':' + port2 + '/'));
    const rv = await callHost('/api/qqbot-settings/companion/revoke', 'POST', {});
    ok('吊销路由返回成功', rv.json && rv.json.ok === true);
    const r2 = await fetch(lk2.json.url, { redirect: 'manual' });
    ok('吊销后旧链接 401', r2.status === 401);

    await panel.dispose();
    ok('卸载后 host 路由归还且运行时文件清理', routes.size === 0 && !existsSync(remote.remoteRuntimePath(root)), { routes: routes.size });

    // 静态约束：借来的面板不得启动第二套菜单轮询/自校正
    const petSrc = readFileSync(join(EXT, 'hooks', 'pet-panel.mjs'), 'utf8');
    ok('pet-panel remoteOnly 跳过菜单轮询与启动自校正', /if \(!_remoteOnly\) ensurePetMenu/.test(petSrc) && /if \(_remoteOnly\) return;/.test(petSrc));
    const hookSrc = readFileSync(join(EXT, 'hooks', 'companion-panel.mjs'), 'utf8');
    ok('companion-panel 不写死绝对路径', !/[A-Za-z]:[\\/](?:Users|qqbot|DSH)/.test(hookSrc));
    ok('remote-open 不写死绝对路径', !/[A-Za-z]:[\\/](?:Users|qqbot|DSH)/.test(readFileSync(join(EXT, 'lib', 'remote-open.mjs'), 'utf8')));
    void quiet;
  }

  // ── 5. 客户端 UI 与文案 ────────────────────────────────────────────────
  console.log('[5] 浮窗「陪伴」入口与文案契约');
  {
    const js = readFileSync(join(REPO, 'client', 'qqbot-settings.js'), 'utf8');
    ok('浮窗标签已改为「🐋 陪伴」且不再出现旧标签', /\{ key: 'games', label: '🐋 陪伴' \}/.test(js) && !/🐋 陪玩/.test(js));
    ok('浮窗有手机打开区块与四个 companion 接口', /id="dk-companion-remote-box"/.test(js) && /companion\/status/.test(js) && /companion\/link/.test(js) && /companion\/revoke/.test(js) && /companion\/config/.test(js));
    ok('浮窗包含复制链接/重新生成/旧链接失效/开启关闭', /dk-companion-copy/.test(js) && /dk-companion-link/.test(js) && /dk-companion-revoke/.test(js) && /dk-companion-enable/.test(js) && /dk-companion-disable/.test(js));
    ok('陪伴页整合潮汐/桌宠/小游戏与去开启入口', /🌊 潮汐 · 面对面与练习/.test(js) && /data-companion-goto="session"/.test(js) && /🐋 桌宠陪伴/.test(js) && /🎮 小游戏/.test(js) && /dk-pet-page/.test(js));
    ok('保留潮汐四个入口 id 与命名窗口', ['dk-tide-interview', 'dk-tide-face', 'dk-tide-live', 'dk-tide-daily'].every((id) => js.includes(id)) && /qqbot-face/.test(js));
    ok('客户端无新增硬编码盘符', !/[A-Za-z]:[\\/](?:Users|qqbot|DSH)/.test(js));
    const petSrc = readFileSync(join(EXT, 'hooks', 'pet-panel.mjs'), 'utf8');
    ok('桌宠页文案改为陪伴并移除旧 43129 内网地址提示', /陪伴 · 桌宠/.test(petSrc) && !/127\.0\.0\.1:43129|:43129\/api\/qqbot-settings\/pet/.test(petSrc) && /\/陪伴/.test(petSrc));
    const cmdSrc = readFileSync(join(EXT, 'commands', 'companion.mjs'), 'utf8');
    ok('命令文件不写死路径且提示私聊限制', /只在私聊里发/.test(cmdSrc) && !/[A-Za-z]:[\\/](?:Users|qqbot|DSH)/.test(cmdSrc));
  }
} catch (e) {
  fail += 1;
  console.log('  ✗ 测试夹具异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
} finally {
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }); } catch {} }
}
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
