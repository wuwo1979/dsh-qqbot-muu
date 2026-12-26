/**
 * selftest-face-chat.mjs — 面对面闲聊 & 潮汐入口（2026-12-25）
 *
 * 通过真实 interview-panel 路由 + 临时数据根 + 假 OpenAI 兼容端点验证：
 *   · /face 页面可打开（含潮汐/面对面/近期消息/风格切换）；
 *   · /face/chat 必须带服务端签发的 token，回复来自模型，历史只在内存里；
 *   · 模型失败时不伪造回复；空输入拒绝；
 *   · /face/recent 默认关闭，显式请求才读，且只返回绑定本人的最近 5 条私聊、不带 openid；
 *   · 模块关闭时页面与接口都拒绝；
 *   · 浮窗/陪玩页已挂潮汐入口（继续练习/面对面/直播预演/日常）且不写死路径。
 */
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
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

// 假 OpenAI 兼容端点：记录请求内容，按最后一条用户消息回固定短句
const seen = [];
const fakeModel = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    seen.push({ url: req.url, body });
    const lastUser = (body.messages || []).slice().reverse().find((m) => m.role === 'user');
    const text = lastUser && String(lastUser.content || '').includes('FAILME')
      ? ''
      : '收到，我在听：' + String((lastUser && lastUser.content) || '').slice(0, 12);
    const payload = text
      ? { id: 'cmpl-test', choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
      : { choices: [{ message: { role: 'assistant', content: '' } }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
});
await new Promise((r) => fakeModel.listen(0, '127.0.0.1', r));
const modelPort = fakeModel.address().port;

const root = mkdtempSync(join(tmpdir(), 'qqbot-face-'));
const OPENID = 'ABCDEF0123456789ABCDEF0123456789';
mkdirSync(join(root, '.qqbot'), { recursive: true });
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true });
mkdirSync(join(root, '.qqbot', 'msg-history', `c2c_${OPENID}`), { recursive: true });
writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ interview: true }), 'utf8');
writeFileSync(join(root, '.qqbot-extensions', 'data', 'ids.json'),
  JSON.stringify({ owners: [OPENID] }), 'utf8');
writeFileSync(join(root, '.qqbot-extensions', 'local-llm-config.json'), JSON.stringify({
  enabled: true, provider: 'openai', baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: '',
  model: 'fake-chat', maxTokens: 220, timeoutMs: 4000, temperature: 0.7, topP: 0.9,
  residency: { enabled: false },
}), 'utf8');
{
  const rows = [];
  for (let i = 1; i <= 6; i++) {
    rows.push(JSON.stringify({
      id: 'm' + i, s: i === 3 ? 'self' : OPENID, n: i === 3 ? '机器人' : '我',
      t: 1798200000000 + i * 1000, k: 'text', x: i === 3 ? '小蓝回的第3句' : `第${i}条私聊内容`,
      ...(i === 3 ? { me: true } : {}),
    }));
  }
  rows.push(JSON.stringify({ id: 'err', s: 'self', n: '机器人', t: 1798200099000, k: 'text', x: '⚠️ 系统错误不该出现' }));
  writeFileSync(join(root, '.qqbot', 'msg-history', `c2c_${OPENID}`, '2026-12-25.jsonl'), rows.join('\n') + '\n', 'utf8');
}

const routes = new Map();
const fakeWs = {
  register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path); },
  unregister(path) { routes.delete(path); },
};
const panel = await import(pathToFileURL(join(EXT, 'hooks', 'interview-panel.mjs')).href + '?t=' + Date.now());
const silent = { info() {}, warn() {}, error() {}, debug() {}, log() {} };
const runRes = await panel.run({ dataRoot: root, logger: silent, ctx: { webServer: fakeWs } });
ok('panel.run 成功并注册路由', runRes === 'ok' && routes.size >= 26, { runRes, routes: routes.size });

const app = createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400); res.end(); return; }
  const h = routes.get(url.pathname);
  if (!h) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false,"message":"not found"}'); return; }
  Promise.resolve(h(req, res)).catch(() => { try { res.writeHead(500); res.end('{"ok":false}'); } catch {} });
});
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.address().port}`;

async function call(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-interview-token'] = token;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const txt = await r.text();
  let json = null;
  try { json = JSON.parse(txt); } catch { /* html */ }
  return { status: r.status, json, text: txt };
}

let token = '';
try {
  // 1) 页面
  const page = await call('GET', '/api/qqbot-settings/interview/face');
  ok('/face 返回 200 HTML', page.status === 200 && /潮汐 · 面对面/.test(page.text));
  ok('页面含近期消息面板与默认隐藏', /id="recentPanel" hidden/.test(page.text) && /近期消息/.test(page.text));
  ok('页面含倾听/建议/提问三种回应方式', /data-style="listen"/.test(page.text) && /data-style="advice"/.test(page.text) && /data-style="question"/.test(page.text));
  ok('页面含带入草稿/撤销/清空展示按钮', /带入草稿/.test(page.text) && /撤销带入/.test(page.text) && /清空展示/.test(page.text));

  // 2) whoami 发 token
  const who = await call('POST', '/api/qqbot-settings/interview/whoami', {});
  ok('whoami 签发 token', who.status === 200 && who.json && who.json.ok && /^[a-f0-9]{48}$/.test(who.json.token || ''));
  token = who.json.token;

  // 3) 未认证拒绝
  const noAuth = await call('POST', '/api/qqbot-settings/interview/face/chat', { text: '在吗' });
  ok('无 token 聊天被拒 403', noAuth.status === 403 && noAuth.json && noAuth.json.ok === false);
  const recentNoAuth = await call('POST', '/api/qqbot-settings/interview/face/recent', {});
  ok('无 token 读近期消息被拒 403', recentNoAuth.status === 403);

  // 4) 正常聊天 + 服务端历史
  const c1 = await call('POST', '/api/qqbot-settings/interview/face/chat', { sid: '', text: '今天有点累，想随便聊聊', style: 'listen' }, token);
  ok('聊天成功并返回回复', c1.status === 200 && c1.json && c1.json.ok === true && /收到，我在听/.test(c1.json.reply || ''), c1.json);
  const sid = c1.json && c1.json.sid;
  ok('返回 face sid', !!sid);
  ok('模型收到面对面系统提示且不是评分场景', seen.length > 0 && /面对面闲聊/.test(seen[0].body.messages[0].content) && /不评分/.test(seen[0].body.messages[0].content));
  ok('模型收到用户原话', seen[0].body.messages.some((m) => m.content === '今天有点累，想随便聊聊'));

  const c2 = await call('POST', '/api/qqbot-settings/interview/face/chat', { sid, text: '嗯，就是期末有点多', style: 'question' }, token);
  ok('第二轮沿用同一会话', c2.status === 200 && c2.json.ok === true && c2.json.sid === sid);
  const lastReq = seen[seen.length - 1].body;
  ok('第二轮带上上一轮上下文', lastReq.messages.some((m) => m.content === '今天有点累，想随便聊聊') && /追问/.test(lastReq.messages[0].content), lastReq.messages.length);
  const st = await call('POST', '/api/qqbot-settings/interview/face/state', { sid }, token);
  ok('/face/state 返回内存历史（4 条）', st.json && st.json.ok && st.json.messages.length === 4, st.json);

  // 5) 模型失败不伪造
  const bad = await call('POST', '/api/qqbot-settings/interview/face/chat', { sid, text: 'FAILME 这次模型会空' }, token);
  ok('模型空回复时 ok:false 不伪造', bad.json && bad.json.ok === false && bad.json.reason === 'model-unavailable', bad.json);
  const st2 = await call('POST', '/api/qqbot-settings/interview/face/state', { sid }, token);
  ok('失败轮不写入历史', st2.json && st2.json.messages.length === 4, st2.json);

  // 6) 空输入
  const empty = await call('POST', '/api/qqbot-settings/interview/face/chat', { sid, text: '   ' }, token);
  ok('空输入返回 400', empty.status === 400 && empty.json.reason === 'empty');

  // 7) 近期消息：默认只在点击后读，只给绑定本人最近 5 条，不带 openid / 错误提示
  const rec = await call('POST', '/api/qqbot-settings/interview/face/recent', { limit: 5 }, token);
  ok('近期消息读取成功', rec.json && rec.json.ok === true && Array.isArray(rec.json.items));
  ok('只返回最近 5 条', rec.json.items.length === 5, rec.json.items.length);
  ok('不包含系统错误行', !rec.json.items.some((x) => /系统错误/.test(x.text)));
  ok('包含本人与小蓝两侧', rec.json.items.some((x) => x.from === 'user') && rec.json.items.some((x) => x.from === 'assistant'));
  ok('响应不含 openid', !JSON.stringify(rec.json).includes(OPENID));

  // 8) 模块关闭时页面与接口拒绝（状态现读）
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ interview: false }), 'utf8');
  const closedPage = await call('GET', '/api/qqbot-settings/interview/face');
  const closedChat = await call('POST', '/api/qqbot-settings/interview/face/chat', { text: '在吗' }, token);
  ok('模块关闭时 /face 被拦截', closedPage.status !== 200 || /已关闭/.test(closedPage.text), closedPage.status);
  ok('模块关闭时 /face/chat 回 disabled', closedChat.status === 503 && closedChat.json && closedChat.json.disabled === true, closedChat.json);
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ interview: true }), 'utf8');

  // 9) 潮汐入口（浮窗/陪玩页）
  const petSrc = readFileSync(join(EXT, 'hooks', 'pet-panel.mjs'), 'utf8');
  const setSrc = readFileSync(join(REPO, 'client', 'qqbot-settings.js'), 'utf8');
  ok('陪玩页有潮汐入口', /🌊 潮汐/.test(petSrc) && /id="tide-face"/.test(petSrc) && /id="tide-live"/.test(petSrc));
  ok('浮窗陪玩卡有潮汐入口', /🌊 潮汐/.test(setSrc) && /id="dk-tide-interview"/.test(setSrc) && /id="dk-tide-face"/.test(setSrc) && /id="dk-tide-live"/.test(setSrc) && /id="dk-tide-daily"/.test(setSrc));
  ok('陪玩页面对面走命名窗口', /qqbot-face/.test(petSrc));
  ok('页面不写死绝对路径', !/[A-Za-z]:[\\/](?:Users|qqbot|DSH)/.test(page.text));
  ok('独立服务数据根指向包目录（dirname(EXT_DIR)）', /const PKG_ROOT = dirname\(EXT_DIR\);/.test(readFileSync(join(EXT, 'interview', 'standalone.mjs'), 'utf8')));
} catch (e) {
  ok('夹具异常：' + (e && e.message ? e.message : String(e)), false);
} finally {
  try { app.close(); } catch {}
  try { fakeModel.close(); } catch {}
  try { panel.dispose && panel.dispose(); } catch {}
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
