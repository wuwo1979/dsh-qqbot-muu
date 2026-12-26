// v19 陪伴回归：只读动画素材解析（四形态 × Range/ETag/HEAD/拒绝）、
// 手机网桥（companionRemote）可直接读预览素材、面试页静态防回归、远程权限收口。
// 运行：node scripts/selftest-v19-companion.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join(REPO, 'dshqqbot');
const EXT = join(PLUGIN, '.qqbot-extensions');
let passed = 0, failed = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name); console.log('  ✗ ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}
function mockRes() {
  const r = { status: 0, headers: {}, chunks: [], ended: false, headersSent: false };
  r.writeHead = (code, headers) => { r.status = code; r.headers = headers || {}; r.headersSent = true; };
  r.end = (b) => { if (b && b.length) r.chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(String(b))); r.ended = true; };
  r.body = () => Buffer.concat(r.chunks);
  r.json = () => { try { return JSON.parse(r.body().toString('utf8')); } catch { return null; } };
  return r;
}
const roots = [];
const home = mkdtempSync(join(tmpdir(), 'qqbot-v19-home-'));
roots.push(home);
const WEBM = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('v19-fixture-webm-payload-0123456789')]);
for (const dir of ['xiaolan-animation', 'classic-animation', 'de-animation']) mkdirSync(join(home, 'dsh-pet', 'pet', dir), { recursive: true });
writeFileSync(join(home, 'dsh-pet', 'pet', 'xiaolan-animation', '小蓝-待机.webm'), WEBM);
writeFileSync(join(home, 'dsh-pet', 'pet', 'xiaolan-animation', '小蓝-开心.webm'), Buffer.from('not-a-media-file-at-all'));
writeFileSync(join(home, 'dsh-pet', 'pet', 'classic-animation', '小蓝-待机.webm'), WEBM);
writeFileSync(join(home, 'dsh-pet', 'pet', 'de-animation', 'de娘-待机.webm'), WEBM);
const muuDir = join(home, 'profiles', '.generations', 'live', 'dsh-pet+0.0.1', 'node_modules', 'dsh-pet', 'assets', 'webm');
mkdirSync(muuDir, { recursive: true });
writeFileSync(join(muuDir, '待机呼吸休闲.webm'), WEBM);
const prevHome = process.env.DSH_HOME;
process.env.DSH_HOME = home;

const media = await import(pathToFileURL(join(EXT, 'lib', 'pet-media.mjs')).href + '?t=' + Date.now());
const anim = await import(pathToFileURL(join(EXT, 'lib', 'pet-anim.mjs')).href);
const remote = await import(pathToFileURL(join(EXT, 'lib', 'remote-open.mjs')).href + '?t=' + Date.now());

console.log('[1] 只读素材白名单与形态目录隔离');
ok('classic 的小蓝-待机 指向 classic-animation 目录', (anim.animSourcePath('小蓝-待机', 'classic') || '').includes('classic-animation'));
ok('xiaolan 的小蓝-待机 指向 xiaolan-animation 目录', (anim.animSourcePath('小蓝-待机', 'xiaolan') || '').includes('xiaolan-animation'));
ok('de 的 de娘-待机 可解析（旧实现返回 null）', !!anim.animSourcePath('de娘-待机', 'de'));
ok('muu 的 待机呼吸休闲 从 live 插件目录解析', (anim.animSourcePath('待机呼吸休闲', 'muu') || '').includes('dsh-pet+0.0.1'));
ok('不存在的动作返回 null', anim.animSourcePath('小蓝-不存在', 'xiaolan') === null);
ok('带路径分隔符的动作被拒绝', anim.animSourcePath('../secret', 'xiaolan') === null);
ok('form 别名 main 归一为 muu', media.normalizePetMediaForm('main') === 'muu');
ok('非法形态被拒绝', media.resolvePetMediaRequest('evil', '小蓝-待机').ok === false);
ok('越权动作名被拒绝', media.resolvePetMediaRequest('xiaolan', '../x').reason === 'invalid-name');
ok('未登记动作被拒绝', media.resolvePetMediaRequest('xiaolan', '小蓝-未登记').reason === 'unregistered-anim');
ok('大肥鱼随机池动作名可读', media.resolvePetMediaRequest('muu', '写代码').ok === true);

console.log('[2] 响应语义：MIME / ETag / 304 / Range 206 / 416 / HEAD / 405');
{
  let res = mockRes();
  let rr = await media.serveAnimMedia({ method: 'GET', url: '/api/qqbot-settings/pet-media?form=xiaolan&name=' + encodeURIComponent('小蓝-待机'), headers: {} }, res, { form: 'xiaolan', name: '小蓝-待机' });
  ok('GET 200 video/webm 且字节一致', rr.served && res.status === 200 && res.headers['content-type'] === 'video/webm' && res.body().equals(WEBM), { status: res.status, ct: res.headers['content-type'] });
  ok('带 accept-ranges 与 ETag/版本', res.headers['accept-ranges'] === 'bytes' && /^"[0-9a-f]{16}"$/.test(res.headers.etag || '') && !!res.headers['x-content-version']);
  const etag = res.headers.etag;
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'GET', headers: { 'if-none-match': etag } }, res, { form: 'xiaolan', name: '小蓝-待机' });
  ok('If-None-Match 走 304 空体', rr.status === 304 && res.status === 304 && res.body().length === 0);
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'GET', headers: { range: 'bytes=0-9' } }, res, { form: 'xiaolan', name: '小蓝-待机' });
  ok('Range bytes=0-9 返回 206 与正确 Content-Range', rr.status === 206 && res.status === 206 && res.headers['content-range'] === `bytes 0-9/${WEBM.length}` && res.body().length === 10);
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'HEAD', headers: {} }, res, { form: 'xiaolan', name: '小蓝-待机' });
  ok('HEAD 200 无 body 且 Content-Length 为全长', res.status === 200 && res.headers['content-length'] === WEBM.length && res.body().length === 0);
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'GET', headers: { range: 'bytes=99999-' } }, res, { form: 'xiaolan', name: '小蓝-待机' });
  ok('越界 Range 返回 416', res.status === 416 && res.headers['content-range'] === `bytes */${WEBM.length}`);
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'POST', headers: {} }, res, { form: 'xiaolan', name: '小蓝-待机' });
  ok('POST 被拒绝 405（素材接口只读）', res.status === 405 && rr.reason === 'method-not-allowed');
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'GET', headers: {} }, res, { form: 'xiaolan', name: '小蓝-未登记' });
  ok('未登记动作 400 JSON 带原因', res.status === 400 && res.json() && res.json().reason === 'unregistered-anim');
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'GET', headers: {} }, res, { form: 'classic', name: '小蓝-开心' });
  ok('文件缺失返回 missing-file 且不伪装 200', rr.served === false && rr.status === 404 && rr.reason === 'missing-file' && !res.headersSent, rr);
  res = mockRes();
  rr = await media.serveAnimMedia({ method: 'GET', headers: {} }, res, { form: 'xiaolan', name: '小蓝-开心' });
  ok('非媒体魔数被拒绝（unsupported-magic）', rr.served === false && rr.reason === 'unsupported-magic');
}

console.log('[3] 手机网桥（companionRemote）挂载真实 pet-panel 路由仍能取素材');
{
  const root = mkdtempSync(join(tmpdir(), 'qqbot-v19-root-'));
  roots.push(root);
  mkdirSync(join(root, '.qqbot'), { recursive: true });
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ pet: true, interview: true, games: true }), 'utf8');
  const routes = new Map();
  const fakeWs = { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path); }, unregister(p) { routes.delete(p); } };
  const pet = await import(pathToFileURL(join(EXT, 'hooks', 'pet-panel.mjs')).href + '?companion=' + Date.now());
  await pet.run({ dataRoot: root, ctx: { webServer: fakeWs }, remoteOnly: true });
  const h = routes.get('/api/qqbot-settings/pet-media');
  ok('remoteOnly 模式仍注册 pet-media 路由', typeof h === 'function');
  const call = (url, method = 'GET', extra = {}) => new Promise((res) => {
    const req = { method, url, headers: {}, companionRemote: true, ...extra };
    const rr = mockRes();
    rr.end = ((orig) => (b) => { orig(b); res(rr); })(rr.end);
    h(req, rr);
  });
  let r = await call('/api/qqbot-settings/pet-media?form=classic&name=' + encodeURIComponent('小蓝-待机'));
  ok('手机（remoteOnly）读 classic 素材 200 video/webm', r.status === 200 && r.headers['content-type'] === 'video/webm' && r.body().equals(WEBM), { status: r.status, ct: r.headers['content-type'] });
  r = await call('/api/qqbot-settings/pet-media?form=de&name=' + encodeURIComponent('de娘-待机'));
  ok('手机读 de 素材 200', r.status === 200 && r.body().equals(WEBM));
  r = await call('/api/qqbot-settings/pet-media?form=muu&name=' + encodeURIComponent('待机呼吸休闲'));
  ok('手机读大肥鱼素材 200', r.status === 200 && r.body().equals(WEBM));
  r = await call('/api/qqbot-settings/pet-media?form=classic&name=' + encodeURIComponent('小蓝-开心'));
  ok('手机缺动作返回 404 JSON 原因（不重定向、不伪装）', r.status === 404 && r.json() && r.json().reason === 'missing-file', r.json());
  r = await call('/api/qqbot-settings/pet-media?form=xiaolan&name=' + encodeURIComponent('../../secret'));
  ok('手机越权动作名 400', r.status === 400);
  r = await call('/api/qqbot-settings/pet-media?form=xiaolan&name=' + encodeURIComponent('小蓝-待机'), 'POST');
  ok('手机 POST 素材接口 405', r.status === 405);
  pet.dispose && pet.dispose();

  // 面试页只读预览备用路径 /interview/portrait：本机与手机网桥都要能取到登记动作
  const iv = await import(pathToFileURL(join(EXT, 'hooks', 'interview-panel.mjs')).href + '?t=' + Date.now());
  await iv.run({ dataRoot: root, ctx: { webServer: fakeWs }, logger: { log() {}, info() {}, warn() {}, error() {} } });
  const ph = routes.get('/api/qqbot-settings/interview/portrait');
  ok('interview-panel 注册 portrait 只读预览路由', typeof ph === 'function');
  if (typeof ph === 'function') {
    const callPh = (url, extra = {}) => new Promise((res) => {
      const req = { method: 'GET', url, headers: {}, ...extra };
      const rr = mockRes();
      rr.end = ((orig) => (b) => { orig(b); res(rr); })(rr.end);
      ph(req, rr);
    });
    let pr = await callPh('/api/qqbot-settings/interview/portrait?form=xiaolan&name=' + encodeURIComponent('小蓝-待机'), { companionRemote: true });
    ok('手机（companionRemote）portrait 200 video/webm', pr.status === 200 && pr.headers['content-type'] === 'video/webm' && pr.body().equals(WEBM), { status: pr.status, ct: pr.headers['content-type'] });
    pr = await callPh('/api/qqbot-settings/interview/portrait?form=classic&name=' + encodeURIComponent('小蓝-待机'));
    ok('本机 portrait 按 classic 目录取素材 200', pr.status === 200 && pr.body().equals(WEBM));
    pr = await callPh('/api/qqbot-settings/interview/portrait?form=classic&name=' + encodeURIComponent('小蓝-开心'));
    ok('手机 portrait 缺文件 404 JSON 带原因', pr.status === 404 && pr.json() && pr.json().reason === 'missing-file', pr.json());
    pr = await callPh('/api/qqbot-settings/interview/portrait?form=xiaolan&name=' + encodeURIComponent('../x'), { companionRemote: true });
    ok('手机 portrait 越权动作名 400', pr.status === 400);
  }
  try { iv.dispose(); } catch { /* ignore */ }
}

console.log('[4] 面试页静态防回归（预览备用路径 / 自动动作 / 语音兜底 / 迟到 TTS）');
{
  const page = readFileSync(join(EXT, 'interview', 'page.html'), 'utf8');
  ok('备用路径不再因 /hub 链接跳过（手机可回退 portrait）', !/document\.querySelector\('a\[href="\/hub"\]'\)/.test(page));
  ok('预览有脱敏诊断面板（#mediaDiag）', page.includes('id="mediaDiag"'));
  ok('待机预览会轮播真实动作（LIFE_KINDS）', /LIFE_KINDS\s*=\s*\['wave', 'happy', 'point'\]/.test(page));
  ok('素材探测带 6 秒超时与失败原因说明', page.includes("'超时'") && page.includes('explainClipFailure'));
  ok('素材失败保留原画面并可回退', page.includes('保留原画面') && page.includes('_backupTried'));
  ok('浏览器识别不可用时改走服务端转写', page.includes('S.srBroken') && page.includes('startServerListen') && page.includes("analyze: 'transcript'"));
  ok('麦克风可打断播报（barge-in）', page.includes('function stopTtsForListen') && page.includes('已打断朗读'));
  ok('挂断/关闭朗读后迟到 TTS 丢弃', page.includes("S.ttsEnabled === false || S.stage === 'ended'") && page.includes('S.audioSeq++'));
  ok('摄像头轨道被系统收回时清理', page.includes("vt.addEventListener('ended'"));
  ok('隐藏/卸载释放空闲动作与媒体', page.includes('function stopIdleLife') && page.includes('stopIdleLife(false)'));
  const face = readFileSync(join(EXT, 'interview', 'face.html'), 'utf8');
  ok('面对面页保持默认不自动读取近期消息', /loadRecent\(false\)|if\(.*panel=.recent/.test(face) || face.includes('panel=recent'));
  const client = readFileSync(join(REPO, 'client', 'qqbot-settings.js'), 'utf8');
  ok('内嵌 iframe 委托 microphone/camera/autoplay 权限', client.includes("allow','microphone; camera; autoplay; fullscreen'"));
  ok('关闭场景页先卸载 iframe', client.includes("frame.src='about:blank'"));
}

console.log('[5] 远程打开权限收口');
{
  const B = '/api/qqbot-settings/interview';
  ok('手机可打开面试页与面聊页', remote.isAllowedRemotePath(B, 'GET') && remote.isAllowedRemotePath(B + '/face', 'GET') && remote.isAllowedRemotePath(B + '/face/chat', 'POST'));
  ok('手机可读只读预览素材 portrait', remote.isAllowedRemotePath(B + '/portrait', 'GET') && remote.isAllowedRemotePath(B + '/portrait', 'HEAD'));
  ok('手机不能切模型 /interview/model', remote.isAllowedRemotePath(B + '/model', 'POST') === false);
  ok('手机不能复盘私发 /interview/review/dm', remote.isAllowedRemotePath(B + '/review/dm', 'POST') === false);
  ok('未登记的新接口默认拒绝', remote.isAllowedRemotePath(B + '/new-owner-api', 'POST') === false);
  ok('pet-media GET 允许、POST 拒绝', remote.isAllowedRemotePath('/api/qqbot-settings/pet-media', 'GET') && remote.isAllowedRemotePath('/api/qqbot-settings/pet-media', 'POST') === false);
  ok('pet-anim 写动作仍经白名单转发', remote.isAllowedRemotePath('/api/qqbot-settings/pet-anim', 'POST'));
  ok('敏感路径 /pet-share 仍拒绝', remote.isAllowedRemotePath('/api/qqbot-settings/pet-share', 'GET') === false);
  const sets = remote.REMOTE_INTERVIEW_ALLOW && remote.REMOTE_INTERVIEW_OWNER_ONLY;
  ok('权限表显式导出且互不包含', !!sets && [...remote.REMOTE_INTERVIEW_ALLOW].every((p) => !remote.REMOTE_INTERVIEW_OWNER_ONLY.has(p)));
}

console.log('[6] 手机自检页与访问证据');
{
  const root = mkdtempSync(join(tmpdir(), 'qqbot-v19-bridge-'));
  roots.push(root);
  mkdirSync(join(root, '.qqbot'), { recursive: true });
  writeFileSync(join(root, '.qqbot', 'remote-open.json'), JSON.stringify({ enabled: true, host: '127.0.0.1', port: 0, ttlMs: 600_000 }), 'utf8');
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ interview: true, pet: true, games: true }), 'utf8');
  const b = remote.createRemoteBridge({ dataRoot: root, handlers: new Map(), isModuleOn: () => true, host: '127.0.0.1', port: 0, logger: { info() {}, warn() {}, error() {} } });
  const lr = await b.listen();
  ok('临时网桥监听成功', lr.ok === true && b.port > 0);
  const link = b.issueLink({ kind: 'companion' });
  let r = await fetch(link.url, { redirect: 'manual' });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  ok('无凭据访问自检页返回 401', (await fetch(`http://127.0.0.1:${b.port}/selfcheck`)).status === 401);
  const sc = await fetch(`http://127.0.0.1:${b.port}/selfcheck`, { headers: { cookie } });
  const scHtml = await sc.text();
  ok('自检页 200 且说明 HTTPS/麦克风/QQ 内置页', sc.status === 200 && scHtml.includes('手机自检') && scHtml.includes('isSecureContext') && scHtml.includes('getUserMedia') && scHtml.includes('QQ 内置浏览器'));
  ok('自检页不回显链接令牌', !scHtml.includes(encodeURIComponent(link.url.split('k=')[1])) && !scHtml.includes('k=v1.'));
  ok('自检页 CSP 只允许本页内联脚本/样式与同源回传', /script-src 'unsafe-inline'/.test(sc.headers.get('content-security-policy') || '') && /connect-src 'self'/.test(sc.headers.get('content-security-policy') || '') && /default-src 'none'/.test(sc.headers.get('content-security-policy') || ''));
  ok('自检页含能力回传逻辑但不含令牌', scHtml.includes('/selfcheck/report') && !/k=v1\./.test(scHtml));
  const repNo = await fetch(`http://127.0.0.1:${b.port}/selfcheck/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secure: true, mic: 'ok' }) });
  ok('无凭据回传自检结果返回 401', repNo.status === 401);
  const rep = await fetch(`http://127.0.0.1:${b.port}/selfcheck/report`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ secure: false, mic: 'fail', cam: 'ok' }) });
  ok('带凭据回传自检结果只记能力状态', rep.status === 200 && b.lastSelfcheckAt > 0 && b.status().lastSelfcheck.mic === 'fail' && b.status().lastSelfcheck.cam === 'ok' && b.status().lastSelfcheck.secure === false, JSON.stringify(b.status().lastSelfcheck));
  const repBad = await fetch(`http://127.0.0.1:${b.port}/selfcheck/report`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{oops' });
  ok('自检回传坏 JSON 返回 400 且不覆盖上次状态', repBad.status === 400 && b.status().lastSelfcheck.mic === 'fail');
  const hub = await fetch(`http://127.0.0.1:${b.port}/hub`, { headers: { cookie } });
  ok('首页提供手机自检入口', hub.status === 200 && (await hub.text()).includes('href="/selfcheck"'));
  ok('带凭据访问后记录手机连接证据', b.lastDeviceAt > 0 && b.status().lastDeviceAt > 0);
  await b.close();
}

for (const r of roots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
if (failed) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1); }
