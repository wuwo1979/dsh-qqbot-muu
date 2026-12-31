/**
 * DSH 首页一键操作后端回归（隔离临时目录，不触碰真实设备/账户/守护进程）。
 * 真实调用 settings-host.apply(ctx) 注册的 /api/qqbot-settings/ha-status 与 /ha/action。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const home = mkdtempSync(join(tmpdir(), 'qq-ha-home-'));
const dataRoot = mkdtempSync(join(tmpdir(), 'qq-ha-data-'));
process.env.DSH_HOME = home;
process.env.DSH_PROFILE = 'fakeprofile';
process.env.DSH_PROFILE_DIR = home;
process.env.QQBOT_ROOT = home;
process.env.QQBOT_REPO_ROOT = home;
mkdirSync(join(home, 'qqbot-settings', 'fakeprofile'), { recursive: true });
mkdirSync(join(dataRoot, '.qqbot'), { recursive: true });
writeFileSync(join(home, 'cordis.patch.yml'), [
  '- id: im-qqbot',
  '  config:',
  '    appId: fixture-app',
  '    appSecret: fixture-secret',
  `    dataRoot: ${dataRoot}`,
  '',
].join('\n'));
writeFileSync(join(dataRoot, '.qqbot', 'bot-status.json'), JSON.stringify({ online: true, why: 'ready', at: new Date().toISOString() }));
writeFileSync(join(dataRoot, '.qqbot', 'gateway-heartbeat.json'), JSON.stringify({ online: true, at: new Date().toISOString(), pid: 4242 }));

const { apply } = await import('../settings-host.js');
const routes = [];
apply({
  webServer: { register(r) { routes.push(r); } },
  effect(fn) { try { fn(); } catch {} },
  on() {},
  settings: { list() { return []; }, get() { return null; } },
  logger: { info() {}, warn() {}, error() {} },
});
const statusRoute = routes.find((r) => r.path === '/api/qqbot-settings/ha-status');
const actionRoute = routes.find((r) => r.path === '/api/qqbot-settings/ha/action');
assert.ok(statusRoute && actionRoute, '首页状态与一键操作路由已注册');

function call(route, method, url, body) {
  return new Promise((resolve) => {
    const req = {
      method, url,
      headers: { host: '127.0.0.1:8080' },
      socket: { localAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body), 'utf8'); },
    };
    const res = {
      status: 0, payload: '',
      writeHead(s) { this.status = s; },
      end(s) { this.payload = String(s || ''); resolve({ status: this.status, json: JSON.parse(this.payload || '{}') }); },
    };
    route.handler(req, res);
  });
}
try {
  const st = await call(statusRoute, 'GET', '/api/qqbot-settings/ha-status');
  assert.equal(st.json.ok, true);
  assert.equal(st.json.gateway.online, true);
  assert.equal(st.json.gateway.evidenceLevel, 'heartbeat');
  assert.ok(st.json.labels.active, '显示当前业务节点');

  const invalid = await call(actionRoute, 'POST', '/api/qqbot-settings/ha/action', { action: 'make-phone-primary' });
  assert.equal(invalid.status, 400);

  const pause = await call(actionRoute, 'POST', '/api/qqbot-settings/ha/action', { action: 'pause' });
  // 没有远端可用通道时只能诚实报告“本机已暂停，副机未确认”，绝不能返回全局成功。
  assert.equal(pause.json.ok, false);
  assert.equal(pause.json.confirmed, false);
  assert.equal(pause.json.global, false);
  assert.equal(pause.json.state, 'FENCED');
  assert.equal(pause.json.pause, 'pause-all');
  assert.match(pause.json.note, /本机已暂停.*副机未确认/);

  const resume = await call(actionRoute, 'POST', '/api/qqbot-settings/ha/action', { action: 'resume' });
  assert.equal(resume.json.ok, false);
  assert.equal(resume.json.confirmed, false);
  assert.equal(resume.json.state, 'FENCED');
  assert.equal(resume.json.pause, 'pause-all');
  assert.match(resume.json.note, /未确认恢复/);

  const back = await call(actionRoute, 'POST', '/api/qqbot-settings/ha/action', { action: 'return' });
  assert.equal(back.json.ok, true);
  assert.match(back.json.note, /无需交还/);

  const client = readFileSync(new URL('../client/qqbot-settings.js', import.meta.url), 'utf8');
  assert.match(client, /haButtons/);
  assert.match(client, /data-ha-action/);
  assert.doesNotMatch(client, /⚪ QQ 未知/);
  console.log('PASS DSH 首页一键操作路由、暂停/恢复、状态证据与按钮契约');
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(dataRoot, { recursive: true, force: true });
}
