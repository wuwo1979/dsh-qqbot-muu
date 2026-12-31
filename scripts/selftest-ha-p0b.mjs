/**
 * P0-B 主副机自主工作与安全交还回归（完全隔离：临时目录、合成消息、注入传输、假时钟/假设备、不触网）。
 *
 * 覆盖：
 *  A. 暂停/恢复诚实确认：断链、丢 ACK 重试幂等、旧代/错命令/错节点 ACK、超时、真实禁发、owner 仍为副机时恢复不交还、租约过期恢复拒绝。
 *  B. 独立仲裁：无授权保持备用、授权成功、主机持权互斥、主机提前退出后副机独立领取、续租（含忙时真实定时器）、
 *     过期拒绝、重放/旧代、撤销、分区停发、primary 同样受约束。
 *  C. 安全交还/恢复：恢复锁只删自己 token、旧网关进程存活不重启、稳定观察起点为检测到恢复、守护停止先核身份再写永久停止、
 *     未决回执/待同步阻止交还、未决写不重放（由既有 selftest-x21a-return 覆盖并在此复核心断言）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  defaultHaState, loadHaState, saveHaState, transition, assertCanSend, isSendAllowed, HAError,
} from '../dist/features/ha-authority.js';
import {
  issueCommand, validateCommand, buildAck, verifyAck, describeCommandOutcome,
} from '../dist/features/ha-command.js';
import { verifyArbiterGrant, canonicalJson } from '../dist/features/ha-arbiter-grant.js';
import {
  initArbiterDeployment, createArbiter, makeSignedRequest, startArbiterServer,
} from './ha-arbiter.mjs';
import { ArbiterClient } from './ha-arbiter-client.mjs';
import {
  controlCommand, applyPrimaryArbiterResult, recoveryObservationReady, stopDaemonAt, reconciled,
} from './dsh-ha.mjs';
import { withRecoveryLedger, loadRecoveryLedger } from '../dist/features/ha-recovery.js';
import { recoveryTick } from './ha-recovery-runtime.mjs';

let pass = 0, fail = 0;
const failures = [];
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failures.push(name + ': ' + (e?.stack || e)); console.log('  ✗ ' + name + ' — ' + (e?.message || e)); }
}

const oldCwd = process.cwd();
const base = mkdtempSync(join(tmpdir(), 'ha-p0b-'));
const pcBase = mkdtempSync(join(tmpdir(), 'ha-p0b-pc-'));
const phoneRoot = join(base, 'phone');
for (const d of [phoneRoot, join(phoneRoot, 'phone'), join(phoneRoot, 'standby'), join(phoneRoot, 'standby', 'dshqqbot', '.qqbot')])
  mkdirSync(d, { recursive: true });
const APP_ID = '1905888395';
const ACCOUNT = createHash('sha256').update(APP_ID).digest('hex');
const phoneData = join(phoneRoot, 'standby', 'dshqqbot');
const settingsFixture = { appId: APP_ID, appSecret: 'fixture-secret', dataRoot: phoneData, disabled: true };
function resetPhone() {
  for (const rel of ['standby/qq-owner.json', 'standby/ha-control.json', 'standby/ha-arbiter-record.json',
    'standby/dshqqbot/.qqbot/ha-state.json', 'standby/dshqqbot/.qqbot/ha-arbiter.json',
    'standby/dshqqbot/.qqbot/ha-arbiter-grant.json', 'standby/dshqqbot/.qqbot/gateway-heartbeat.json']) {
    rmSync(join(phoneRoot, rel), { force: true });
  }
  writeFileSync(join(phoneRoot, 'phone', 'pair.json'), JSON.stringify({ deployment: 'muu', node: 'x21a', primary: 'pc', peer: 'pc' }));
  writeFileSync(join(phoneRoot, 'standby', 'settings.json'), JSON.stringify(settingsFixture));
}
resetPhone();
process.chdir(phoneRoot);
const live = await import('./x21a-live.mjs');

function pcState(extra = {}) {
  return { ...defaultHaState({ deployment: 'muu', primary: 'pc', standby: 'x21a', node: 'pc' }), ...extra };
}
function freshPc(extra = {}) {
  const dir = mkdtempSync(join(pcBase, 'pc-'));
  const st = pcState(extra);
  saveHaState(dir, st);
  return { dir, st };
}
function captureCmdTransport(phoneHandler, opts = {}) {
  const box = { cmd: null, calls: 0 };
  const transport = async (cmd) => {
    box.cmd = cmd; box.calls++;
    if (opts.timeout) return await new Promise(() => {});
    if (opts.offline) throw Error('offline-link-down');
    if (opts.overrideAck) return { ok: true, acks: [await opts.overrideAck(cmd)] };
    if (opts.beforeDeliver) await opts.beforeDeliver(cmd);
    const r = await phoneHandler({ kind: cmd.kind, body: JSON.stringify(cmd) });
    if (opts.loseAck) return { ok: true, acks: [] };
    return { ok: true, acks: r?.ack ? [r.ack] : [] };
  };
  return { transport, box };
}
function phoneHooks(init = {}) {
  const s = { running: init.running === true, started: 0, stopped: 0, online: init.online === true };
  return {
    state: s,
    hooks: {
      stopBusiness: async () => { await new Promise((r) => setTimeout(r, 5)); s.running = false; s.online = false; s.stopped++; },
      startBusiness: () => { s.started++; if (init.startRunning !== false) s.running = true; },
      getRunning: () => s.running,
      getQqOnline: () => s.online,
      stopTimeoutMs: 1500,
    },
  };
}

// ══════════════════════ A. 暂停 / 恢复诚实确认 ══════════════════════
console.log('[A] 暂停/恢复远端确认协议');

await ok('A1 副机 standby 实际停止并回读后才 ACK；PC 匹配 ACK 才宣称已全部暂停', async () => {
  resetPhone();
  const ph = phoneHooks({ running: true });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  live.observePeerHeartbeat({ kind: 'heartbeat', body: JSON.stringify({ owner: 'pc', epoch: 0, pause: 'none', gatewayOnline: true }) });
  const { dir } = freshPc();
  const { transport, box } = captureCmdTransport(handler);
  const res = await controlCommand({ action: 'pause', dataRoot: dir, transport, timeoutMs: 3000 });
  assert.equal(res.ok, true);
  assert.equal(res.confirmed, true);
  assert.equal(res.global, true);
  assert.match(res.note, /已全部暂停/);
  assert.equal(ph.state.running, false, '副机 QQ 业务进程必须实际停止');
  assert.equal(ph.state.stopped, 1);
  const st = loadHaState(dir);
  assert.equal(st.state, 'FENCED');
  assert.equal(st.pause, 'pause-all');
  const ack = res.remote.ack;
  assert.equal(ack.commandId, box.cmd.commandId);
  assert.equal(ack.commandKind, 'pause');
  assert.equal(ack.epoch, 0);
  assert.equal(ack.owner, 'pc');
  assert.equal(ack.target, 'x21a');
  assert.equal(ack.node, 'x21a');
  assert.equal(ack.observed.qqRunning, false);
  assert.equal(ack.observed.canSend, false);
  assert.equal(ack.observed.pause, 'pause-all');
  assert.equal(ack.observed.readbackOk, true);
  assert.equal(ack.accepted, true);
  // 副机持久化暂停状态，出站闸门立即拒绝
  assert.equal(live.readControl().pause, 'pause-all');
  const phoneState = loadHaState(phoneData);
  assert.equal(phoneState.pause, 'pause-all');
  assert.equal(phoneState.state, 'FENCED');
  assert.equal(isSendAllowed(phoneState, 'x21a').ok, false);
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: Date.now() }), /HA_SEND_DENIED/);
  // ACK 绑定校验：旧代 / 错节点 / 错命令 / 旧 commandId 一律拒绝
  const ctx = { node: 'x21a', epoch: 0, owner: 'pc' };
  assert.equal(verifyAck(ack, box.cmd, ctx, Date.now()).ok, true);
  assert.equal(verifyAck(ack, { ...box.cmd, epoch: 1 }, { ...ctx, epoch: 1 }, Date.now()).reason, 'STALE_EPOCH');
  assert.equal(verifyAck({ ...ack, node: 'tb132fu' }, box.cmd, ctx, Date.now()).reason, 'WRONG_NODE');
  assert.equal(verifyAck({ ...ack, commandKind: 'resume' }, box.cmd, ctx, Date.now()).reason, 'WRONG_KIND');
  assert.equal(verifyAck(ack, { ...box.cmd, commandId: 'f'.repeat(32) }, ctx, Date.now()).reason, 'WRONG_COMMAND_ID');
  assert.equal(verifyAck({ ...ack, epoch: 1 }, box.cmd, ctx, Date.now()).reason, 'STALE_EPOCH');
  assert.equal(verifyAck({ ...ack, observed: { ...ack.observed, qqRunning: true } }, box.cmd, ctx, Date.now()).reason, 'REMOTE_QQ_NOT_STOPPED');
  assert.equal(verifyAck({ ...ack, accepted: false, reason: 'QQ_STILL_RUNNING' }, box.cmd, ctx, Date.now()).reason, 'QQ_STILL_RUNNING');
});

await ok('A2 standby 恢复：ACK 后 PC 继续持权；未确认时保持暂停', async () => {
  const ph = phoneHooks({ running: false });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  const { dir } = freshPc();
  // 先确认暂停（同上）
  const t1 = captureCmdTransport(handler);
  const p = await controlCommand({ action: 'pause', dataRoot: dir, transport: t1.transport, timeoutMs: 3000 });
  assert.equal(p.ok, true);
  // 断链恢复：无 ACK 时 PC 必须保持暂停
  const tBad = captureCmdTransport(handler, { offline: true });
  const r0 = await controlCommand({ action: 'resume', dataRoot: dir, transport: tBad.transport, timeoutMs: 1000 });
  assert.equal(r0.ok, false); assert.equal(r0.confirmed, false); assert.equal(r0.global, false);
  assert.equal(loadHaState(dir).state, 'FENCED');
  assert.equal(loadHaState(dir).pause, 'pause-all');
  assert.match(r0.note, /保持暂停|未确认恢复/);
  // 恢复 ACK
  const t2 = captureCmdTransport(handler);
  const r = await controlCommand({ action: 'resume', dataRoot: dir, transport: t2.transport, timeoutMs: 3000 });
  assert.equal(r.ok, true); assert.equal(r.confirmed, true);
  assert.equal(r.pcOwnsBusiness, true);
  assert.match(r.note, /电脑继续持有发信权/);
  const st = loadHaState(dir);
  assert.equal(st.state, 'ACTIVE'); assert.equal(st.pause, 'none'); assert.equal(st.owner, 'pc');
  assert.equal(t2.box.cmd.kind, 'resume');
});

await ok('A3 断链返回明确非全局成功：本机已暂停，副机未确认', async () => {
  resetPhone();
  live.observePeerHeartbeat({ kind: 'heartbeat', body: JSON.stringify({ owner: 'pc', epoch: 0, pause: 'none', gatewayOnline: true }) });
  const ph = phoneHooks({ running: false });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  const { dir } = freshPc();
  const { transport } = captureCmdTransport(handler, { offline: true });
  const res = await controlCommand({ action: 'pause', dataRoot: dir, transport, timeoutMs: 1000 });
  assert.equal(res.ok, false);
  assert.equal(res.confirmed, false);
  assert.equal(res.global, false);
  assert.equal(res.state, 'FENCED');
  assert.equal(res.pause, 'pause-all');
  assert.match(res.note, /本机已暂停，副机未确认/);
  assert.equal(res.remote.confirmed, false);
  const st = loadHaState(dir);
  assert.equal(st.state, 'FENCED'); assert.equal(st.pause, 'pause-all');
  assert.throws(() => assertCanSend({ dataRoot: dir, node: 'pc', now: Date.now() }), /HA_SEND_DENIED/);
  // 副机并未暂停（指令没送达），页面不能声称全部已停
  assert.notEqual(live.readControl().pause, 'pause-all');
  const rec = JSON.parse(readFileSync(join(dir, '.qqbot', 'ha-command.json'), 'utf8'));
  assert.equal(rec.last.status, 'unconfirmed');
  assert.ok(rec.pending && rec.pending.kind === 'pause');
});

await ok('A4 丢 ACK：PC 不宣称成功；同 commandId 幂等重试，副机不重复停止动作', async () => {
  resetPhone();
  live.observePeerHeartbeat({ kind: 'heartbeat', body: JSON.stringify({ owner: 'pc', epoch: 0, pause: 'none', gatewayOnline: true }) });
  const ph = phoneHooks({ running: true });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  const { dir } = freshPc();
  const t1 = captureCmdTransport(handler, { loseAck: true });
  const r1 = await controlCommand({ action: 'pause', dataRoot: dir, transport: t1.transport, timeoutMs: 2000 });
  assert.equal(r1.ok, false); assert.equal(r1.confirmed, false); assert.equal(r1.global, false);
  assert.match(r1.note, /本机已暂停，副机未确认/);
  assert.equal(ph.state.stopped, 1);
  assert.equal(live.readControl().pause, 'pause-all');
  // 同一 commandId 重试：副机返回缓存 ACK，不再执行停止
  const t2 = captureCmdTransport(handler);
  const r2 = await controlCommand({ action: 'pause', dataRoot: dir, transport: t2.transport, timeoutMs: 2000 });
  assert.equal(r2.ok, true); assert.equal(r2.confirmed, true);
  assert.equal(r2.command.commandId, r1.command.commandId, '重试必须复用同一 commandId');
  assert.equal(ph.state.stopped, 1, '重复指令不得重复执行副作用');
  // 新 commandId 的旧代 ACK 不能确认新指令
  const { dir: dir2 } = freshPc();
  const t3 = captureCmdTransport(handler, { overrideAck: async (cmd) => buildAck(cmd, 'x21a', { pause: 'pause-all', state: 'FENCED', owner: 'pc', epoch: cmd.epoch + 1, canSend: false, qqRunning: false, readbackOk: true }, { accepted: true }) });
  const r3 = await controlCommand({ action: 'pause', dataRoot: dir2, transport: t3.transport, timeoutMs: 2000 });
  assert.equal(r3.ok, false); assert.equal(r3.reason, 'ACK_OBSERVED_STALE_EPOCH');
});

await ok('A5 旧代 ACK / 错节点 ACK / 错命令 ACK / 超时 一律非全局成功', async () => {
  resetPhone();
  live.observePeerHeartbeat({ kind: 'heartbeat', body: JSON.stringify({ owner: 'pc', epoch: 0, pause: 'none', gatewayOnline: true }) });
  const ph = phoneHooks({ running: false });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  const baseAck = (cmd) => buildAck(cmd, 'x21a', { pause: 'pause-all', state: 'FENCED', owner: 'pc', epoch: 0, canSend: false, qqRunning: false, readbackOk: true }, { accepted: true });
  {
    const { dir } = freshPc();
    const t = captureCmdTransport(handler, { overrideAck: async (cmd) => ({ ...baseAck(cmd), epoch: 9 }) });
    const r = await controlCommand({ action: 'pause', dataRoot: dir, transport: t.transport, timeoutMs: 1500 });
    assert.equal(r.ok, false); assert.equal(r.global, false); assert.equal(r.reason, 'STALE_EPOCH');
  }
  {
    const { dir } = freshPc();
    const t = captureCmdTransport(handler, { overrideAck: async (cmd) => ({ ...baseAck(cmd), node: 'tb132fu' }) });
    const r = await controlCommand({ action: 'pause', dataRoot: dir, transport: t.transport, timeoutMs: 1500 });
    assert.equal(r.ok, false); assert.equal(r.reason, 'WRONG_NODE');
  }
  {
    const { dir } = freshPc();
    const t = captureCmdTransport(handler, { overrideAck: async (cmd) => ({ ...baseAck(cmd), commandKind: 'resume' }) });
    const r = await controlCommand({ action: 'pause', dataRoot: dir, transport: t.transport, timeoutMs: 1500 });
    assert.equal(r.ok, false); assert.equal(r.reason, 'WRONG_KIND');
  }
  {
    const { dir } = freshPc();
    const t = captureCmdTransport(handler, { timeout: true });
    const t0 = Date.now();
    const r = await controlCommand({ action: 'pause', dataRoot: dir, transport: t.transport, timeoutMs: 80 });
    assert.equal(r.ok, false); assert.equal(r.confirmed, false); assert.equal(r.reason, 'control-timeout');
    assert.ok(Date.now() - t0 < 1500);
  }
});

await ok('A6 副机持权时暂停真实禁发（租约内也生效）；恢复业务不交还权限', async () => {
  resetPhone();
  const grantEpoch = 3;
  const lease = Date.now() + 300000;
  const grant = { id: 'a'.repeat(64), account: ACCOUNT, epoch: grantEpoch, mode: 'x21a-exclusive', leaseExpiresAt: lease, care: { priority: [], priorityPeople: [] } };
  live.enable(grant);
  assert.equal(assertCanSend({ dataRoot: phoneData, node: 'x21a', appId: APP_ID, now: Date.now() }).ok, true);
  assert.equal(live.gateway(0, 0, Date.now()).authorized, true);
  const { dir } = freshPc({ owner: 'x21a', state: 'ACTIVE', epoch: grantEpoch, leaseExpiresAt: lease });
  const ph = phoneHooks({ running: true });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  const tp = captureCmdTransport(handler);
  const paused = await controlCommand({ action: 'pause', dataRoot: dir, transport: tp.transport, timeoutMs: 3000 });
  assert.equal(paused.ok, true); assert.equal(paused.global, true);
  assert.equal(loadHaState(dir).owner, 'x21a');
  assert.equal(loadHaState(dir).state, 'FENCED');
  assert.equal(ph.state.running, false);
  assert.ok(Date.now() < lease, '仍在租约有效期内');
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', appId: APP_ID, now: Date.now() }), /HA_SEND_DENIED/);
  const g1 = live.gateway(0, 0, Date.now());
  assert.equal(g1.authorized, false); assert.equal(g1.enabled, false);
  assert.equal(g1.why, 'paused');
  // 恢复业务：副机仍为 owner 时恢复其 ACTIVE，但 owner 不变、电脑不接管
  const tr = captureCmdTransport(handler);
  const resumed = await controlCommand({ action: 'resume', dataRoot: dir, transport: tr.transport, timeoutMs: 3000 });
  assert.equal(resumed.ok, true); assert.equal(resumed.confirmed, true);
  assert.equal(resumed.owner, 'x21a');
  assert.equal(resumed.ownerIsStandby, true);
  assert.equal(resumed.pcOwnsBusiness, false);
  assert.match(resumed.note, /副机仍持有发信权，电脑未接管/);
  const pcAfter = loadHaState(dir);
  assert.equal(pcAfter.owner, 'x21a');
  assert.equal(pcAfter.state, 'STANDBY', 'PC 不得因 RESUME 误以为已接管');
  assert.equal(pcAfter.pause, 'none');
  assert.throws(() => assertCanSend({ dataRoot: dir, node: 'pc', now: Date.now() }), /HA_SEND_DENIED/);
  assert.equal(assertCanSend({ dataRoot: phoneData, node: 'x21a', appId: APP_ID, now: Date.now() }).ok, true);
  // 纯状态机：owner=副机但 state=STANDBY 时副机绝不可发
  const standByOwner = { ...defaultHaState({ node: 'x21a' }), owner: 'x21a', state: 'STANDBY', epoch: 4, leaseExpiresAt: Date.now() + 60000 };
  assert.equal(isSendAllowed(standByOwner, 'x21a').ok, false);
  // 恢复不等于交还：owner 仍为副机
  assert.equal(live.owner()?.enabled, true);
});

await ok('A7 副机持权但租约已过期：恢复请求被拒，PC 保持暂停不误称已恢复', async () => {
  resetPhone();
  const grant = { id: 'b'.repeat(64), account: ACCOUNT, epoch: 4, mode: 'x21a-exclusive', leaseExpiresAt: Date.now() + 300000, care: { priority: [], priorityPeople: [] } };
  live.enable(grant);
  const { dir } = freshPc({ owner: 'x21a', state: 'ACTIVE', epoch: 4, leaseExpiresAt: grant.leaseExpiresAt });
  const ph = phoneHooks({ running: true });
  const handler = (event) => live.handlePhoneControl(event, { now: Date.now(), ...ph.hooks });
  const tp = captureCmdTransport(handler);
  const paused = await controlCommand({ action: 'pause', dataRoot: dir, transport: tp.transport, timeoutMs: 3000 });
  assert.equal(paused.ok, true);
  // 模拟租约到期
  const g = JSON.parse(readFileSync(join(phoneRoot, 'standby', 'qq-owner.json'), 'utf8'));
  g.leaseExpiresAt = Date.now() - 10;
  writeFileSync(join(phoneRoot, 'standby', 'qq-owner.json'), JSON.stringify(g));
  const hs = loadHaState(phoneData); hs.leaseExpiresAt = g.leaseExpiresAt; saveHaState(phoneData, hs);
  const tr = captureCmdTransport(handler);
  const resumed = await controlCommand({ action: 'resume', dataRoot: dir, transport: tr.transport, timeoutMs: 3000 });
  assert.equal(resumed.ok, false); assert.equal(resumed.confirmed, false); assert.equal(resumed.global, false);
  assert.equal(resumed.state, 'FENCED'); assert.equal(resumed.pause, 'pause-all');
  assert.match(resumed.note, /保持暂停|未确认恢复/);
  const st = loadHaState(dir);
  assert.equal(st.state, 'FENCED'); assert.equal(st.pause, 'pause-all');
  assert.equal(isSendAllowed(loadHaState(phoneData), 'x21a', Date.now()).ok, false);
});

await ok('A8 现有 x21a 消费者（SDK/网关/出站）在暂停后拒绝；未授权副机默认拒绝', async () => {
  resetPhone();
  // 未授权副机：无 ha-state 默认拒绝；即使有状态也是 NOT_OWNER
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', appId: APP_ID }), /HA_SEND_DENIED|缺少有效业务权状态/);
  const grant = { id: 'c'.repeat(64), account: ACCOUNT, epoch: 5, mode: 'x21a-exclusive', leaseExpiresAt: Date.now() + 300000, care: { priority: [], priorityPeople: [] } };
  live.enable(grant);
  assert.equal(live.gateway(0, 0).authorized, true);
  // 通过合法 pause 指令暂停（同步入口也用于校验持久化禁发）
  const st = loadHaState(phoneData);
  const cmd = issueCommand({ ...pcState(), owner: st.owner, epoch: st.epoch, node: 'pc', primary: 'pc', standby: 'x21a', deployment: 'muu' }, 'pause', { target: 'x21a', now: Date.now(), ttlMs: 60000 });
  // 需要 peer 心跳上下文：先喂一次主机心跳（owner x21a epoch5）
  live.observePeerHeartbeat({ kind: 'heartbeat', body: JSON.stringify({ owner: 'x21a', epoch: 5, pause: 'none', gatewayOnline: true }) });
  // 但副机持权时控制上下文来自 grant（owner x21a epoch5），指令匹配
  const ack = live.applyControl({ kind: 'pause', body: JSON.stringify(cmd) });
  assert.equal(ack?.accepted, true);
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', appId: APP_ID, now: Date.now() }), /HA_SEND_DENIED/);
  assert.equal(live.gateway(0, 0, Date.now()).authorized, false);
  assert.equal(live.gateway(0, 0, Date.now()).enabled, false);
});

// ══════════════════════ B. 独立仲裁 ══════════════════════
console.log('[B] 独立仲裁授权闭环');

async function arbiterWorld(opts = {}) {
  const dir = mkdtempSync(join(base, 'arb-'));
  const init = initArbiterDeployment({
    dir, deployment: 'muu', account: ACCOUNT, nodes: ['pc', 'x21a'], primary: 'pc',
    url: 'https://arbiter.invalid/arbiter', leaseMs: opts.leaseMs ?? 30000, maxLeaseMs: opts.maxLeaseMs ?? 120000,
  });
  const serverConfig = JSON.parse(readFileSync(join(dir, 'arbiter.json'), 'utf8'));
  const admin = JSON.parse(readFileSync(join(dir, 'admin.key.json'), 'utf8'));
  const pcCfg = JSON.parse(readFileSync(init.nodeConfigs.pc, 'utf8'));
  const xCfg = JSON.parse(readFileSync(init.nodeConfigs.x21a, 'utf8'));
  const clock = { t: opts.start ?? Date.now() };
  const now = opts.realClock ? () => Date.now() : () => clock.t;
  const core = createArbiter({ config: serverConfig, statePath: join(dir, 'state.json'), now });
  const net = { online: true };
  const transport = async (req) => { if (!net.online) throw Error('arbiter-unreachable'); return core.handle(req); };
  const pcData = mkdtempSync(join(base, 'arb-pc-'));
  const xData = mkdtempSync(join(base, 'arb-x-'));
  mkdirSync(join(pcData, '.qqbot'), { recursive: true });
  mkdirSync(join(xData, '.qqbot'), { recursive: true });
  const requirement = (node) => ({ required: true, arbiterPublicKeyPem: serverConfig.arbiterPublicKeyPem, account: ACCOUNT, deployment: 'muu', node });
  writeFileSync(join(pcData, '.qqbot', 'ha-arbiter.json'), JSON.stringify(requirement('pc')));
  writeFileSync(join(xData, '.qqbot', 'ha-arbiter.json'), JSON.stringify(requirement('x21a')));
  const pcClient = new ArbiterClient({ config: { ...pcCfg, node: 'pc' }, transport, now, statePath: join(pcData, '.qqbot', 'ha-arbiter-record.json'), grantPath: join(pcData, '.qqbot', 'ha-arbiter-grant.json') });
  const xClient = new ArbiterClient({ config: { ...xCfg, node: 'x21a' }, transport, now, statePath: join(xData, '.qqbot', 'ha-arbiter-record.json'), grantPath: join(xData, '.qqbot', 'ha-arbiter-grant.json') });
  const pcHa = () => loadHaState(pcData);
  saveHaState(pcData, defaultHaState({ deployment: 'muu', primary: 'pc', standby: 'x21a', node: 'pc' }));
  saveHaState(xData, defaultHaState({ deployment: 'muu', primary: 'pc', standby: 'x21a', node: 'x21a' }));
  const applyPc = (r) => { const st = applyPrimaryArbiterResult(pcHa(), r, { node: 'pc' }); saveHaState(pcData, st); return st; };
  return { dir, serverConfig, admin, pcCfg, xCfg, clock, now, core, net, transport, pcData, xData, pcClient, xClient, applyPc, pcHa };
}

await ok('B1 无可信授权时副机保持备用/拒绝发信；primary 也被同一仲裁约束', async () => {
  resetPhone();
  const w = await arbiterWorld();
  // 没有任何 grant：PC（primary）同样被拒
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_REQUIRED/);
  // 副机：required 配置存在且无 grant -> 拒绝
  assert.throws(() => assertCanSend({ dataRoot: w.xData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_REQUIRED|HA_SEND_DENIED/);
  assert.equal(live.gateway(0, 0, w.clock.t).enabled, false);
  // 篡改/过期 grant 验签失败
  const r = await w.pcClient.tick();
  assert.equal(r.status, 'granted');
  assert.equal(verifyArbiterGrant(r.grant, { publicKeyPem: w.serverConfig.arbiterPublicKeyPem, deployment: 'muu', account: ACCOUNT, node: 'pc', now: w.clock.t }).ok, true);
  assert.equal(verifyArbiterGrant({ ...r.grant, node: 'x21a' }, { publicKeyPem: w.serverConfig.arbiterPublicKeyPem, deployment: 'muu', account: ACCOUNT, now: w.clock.t }).reason, 'BAD_SIGNATURE');
  assert.equal(verifyArbiterGrant(r.grant, { publicKeyPem: w.serverConfig.arbiterPublicKeyPem, deployment: 'muu', account: ACCOUNT, node: 'pc', now: w.clock.t + 30000 }).reason, 'LEASE_EXPIRED');
  assert.equal(verifyArbiterGrant(r.grant, { publicKeyPem: w.serverConfig.arbiterPublicKeyPem, deployment: 'other', account: ACCOUNT, node: 'pc', now: w.clock.t }).reason, 'DEPLOYMENT_MISMATCH');
});

await ok('B2 授权成功 + 互斥发放：PC 持权时副机领取被拒', async () => {
  const w = await arbiterWorld();
  const r1 = await w.pcClient.tick();
  assert.equal(r1.status, 'granted');
  assert.equal(r1.grant.node, 'pc'); assert.equal(r1.grant.epoch, 1);
  w.applyPc(r1);
  assert.equal(assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }).ok, true);
  const h = await w.xClient.tick();
  assert.equal(h.granted, false);
  assert.equal(h.status, 'held');
  assert.equal(h.owner, 'pc');
  assert.equal(existsSync(join(w.xData, '.qqbot', 'ha-arbiter-grant.json')), false);
  assert.throws(() => assertCanSend({ dataRoot: w.xData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_REQUIRED|HA_SEND_DENIED/);
  assert.equal(w.core.snapshot().current.node, 'pc');
});

await ok('B3 租约到期立即停发；副机凭独立仲裁领取新代次，主机被拒/禁发（分区互斥）', async () => {
  const w = await arbiterWorld();
  const r1 = await w.pcClient.tick();
  w.applyPc(r1);
  w.clock.t += 30000; // PC 租约到期
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /LEASE_EXPIRED|HA_SEND_DENIED/);
  const rExpired = await w.pcClient.tick();
  assert.equal(rExpired.status, 'expired');
  assert.equal(rExpired.fenced, true);
  assert.equal(existsSync(join(w.pcData, '.qqbot', 'ha-arbiter-grant.json')), true);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_GRANT_INVALID|LEASE_EXPIRED|HA_SEND_DENIED/);
  // 副机独立领取
  const r2 = await w.xClient.tick();
  assert.equal(r2.status, 'granted');
  assert.equal(r2.grant.node, 'x21a');
  assert.equal(r2.grant.epoch, 2);
  // 写入副机运行状态/授权文件（不触碰主机接口）
  resetPhone();
  writeFileSync(join(phoneData, '.qqbot', 'ha-arbiter.json'), JSON.stringify({ required: true, arbiterPublicKeyPem: w.serverConfig.arbiterPublicKeyPem, account: ACCOUNT, deployment: 'muu', node: 'x21a' }));
  writeFileSync(join(phoneData, '.qqbot', 'ha-arbiter-grant.json'), JSON.stringify(r2.grant));
  live.applyArbiterGrant(r2.grant);
  assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  assert.equal(live.gateway(0, 0, w.clock.t).authorized, true);
  // 主机再尝试领取：被互斥拒绝，仍无有效授权
  const pcClaim = await w.pcClient.tick();
  assert.equal(pcClaim.granted, false);
  assert.equal(pcClaim.status, 'held');
  assert.equal(pcClaim.owner, 'x21a');
  w.applyPc(pcClaim);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_REQUIRED|ARBITER_GRANT_INVALID|HA_SEND_DENIED/);
});

await ok('B4 主机在授予前退出：隔离手机进程不依赖主机接口，独立领取并续租', async () => {
  resetPhone();
  const w = await arbiterWorld();
  // 主机持有 epoch1 后“突然退出”，没有 release、没有授予动作
  const r1 = await w.pcClient.tick();
  assert.equal(r1.grant.epoch, 1);
  w.clock.t += 30001;
  const r2 = await w.xClient.tick();
  assert.equal(r2.status, 'granted');
  assert.equal(r2.grant.epoch, 2);
  writeFileSync(join(phoneData, '.qqbot', 'ha-arbiter.json'), JSON.stringify({ required: true, arbiterPublicKeyPem: w.serverConfig.arbiterPublicKeyPem, account: ACCOUNT, deployment: 'muu', node: 'x21a' }));
  writeFileSync(join(phoneData, '.qqbot', 'ha-arbiter-grant.json'), JSON.stringify(r2.grant));
  live.applyArbiterGrant(r2.grant);
  assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 续租（直接在假时钟推进到续租窗口）
  const before = r2.grant.leaseExpiresAt;
  w.clock.t += 20000; // 距到期 10s < renewBefore 15s
  const ren = await w.xClient.tick();
  assert.equal(ren.status, 'renewed');
  assert.equal(ren.grant.epoch, 2);
  assert.equal(ren.grant.grantId, r2.grant.grantId);
  assert.ok(ren.grant.leaseExpiresAt > before);
  // 落到副机本地授权文件并续期
  writeFileSync(join(phoneData, '.qqbot', 'ha-arbiter-grant.json'), JSON.stringify(ren.grant));
  live.applyArbiterRenewal(ren.grant);
  assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t });
});

await ok('B5 续租在模型忙/长任务期间仍按独立定时器进行（真实时钟）', async () => {
  const w = await arbiterWorld({ leaseMs: 700, maxLeaseMs: 5000, realClock: true });
  // 重新设置客户端 leaseMs 与续租窗口
  const cfg = { ...w.pcCfg, node: 'pc', leaseMs: 700, maxLeaseMs: 5000, renewBeforeMs: 400 };
  const results = [];
  let st = w.pcHa();
  const client = new ArbiterClient({
    config: cfg, transport: w.transport, now: () => Date.now(),
    statePath: join(w.pcData, '.qqbot', 'ha-arbiter-busy-record.json'),
    grantPath: join(w.pcData, '.qqbot', 'ha-arbiter-grant.json'),
  });
  // 让 requirement 指向 busy 授权文件
  writeFileSync(join(w.pcData, '.qqbot', 'ha-arbiter.json'), JSON.stringify({ required: true, arbiterPublicKeyPem: w.serverConfig.arbiterPublicKeyPem, account: ACCOUNT, deployment: 'muu', node: 'pc' }));
  const stop = client.start((r) => {
    results.push(r.status);
    if (r.grant) { st = applyPrimaryArbiterResult(st, r, { node: 'pc' }); saveHaState(w.pcData, st); }
  }, 80);
  try {
    for (let i = 0; i < 40 && !results.includes('granted'); i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok(results.includes('granted'), '应先取得授权');
    const firstExpiry = JSON.parse(readFileSync(join(w.pcData, '.qqbot', 'ha-arbiter-grant.json'), 'utf8')).leaseExpiresAt;
    // 模拟模型忙/长任务：主流程 await 一个 900ms 的长任务，期间只有独立定时器运行
    let busy = true;
    let checks = 0;
    const busyWork = (async () => {
      const until = Date.now() + 900;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 40));
        // 业务侧（非改状态）持续检查授权仍可发信
        assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: Date.now() });
        checks++;
      }
      busy = false;
    })();
    await busyWork;
    assert.equal(busy, false);
    assert.ok(checks > 5);
    assert.ok(results.filter((x) => x === 'renewed').length >= 1, '忙时应至少续租一次：' + JSON.stringify(results));
    const latest = JSON.parse(readFileSync(join(w.pcData, '.qqbot', 'ha-arbiter-grant.json'), 'utf8'));
    assert.ok(latest.leaseExpiresAt > firstExpiry, '续租后租约应延长');
    assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: Date.now() });
  } finally { stop(); }
});

await ok('B6 过期拒绝续租 + 旧授权重放/旧 epoch 被拒', async () => {
  const w = await arbiterWorld();
  const r1 = await w.pcClient.tick();
  assert.equal(r1.status, 'granted');
  const oldGrant = r1.grant;
  w.clock.t += 30000;
  // 过期后续租由仲裁端拒绝（GRANT_EXPIRED）
  const renewReq = makeSignedRequest({ op: 'renew', node: 'pc', deployment: 'muu', account: ACCOUNT, privateKeyPem: w.pcCfg.privateKeyPem, extra: { grantId: oldGrant.grantId, epoch: oldGrant.epoch, leaseMs: 30000 }, now: w.clock.t });
  const rr = w.core.handle(renewReq);
  assert.equal(rr.ok, false); assert.equal(rr.error, 'GRANT_EXPIRED');
  // 带过期授权调用本地 assertCanSend 被拒
  writeFileSync(join(w.pcData, '.qqbot', 'ha-arbiter-grant.json'), JSON.stringify(oldGrant));
  const st = { ...w.pcHa(), owner: 'pc', state: 'ACTIVE', epoch: oldGrant.epoch, leaseExpiresAt: oldGrant.leaseExpiresAt, grantId: oldGrant.grantId };
  saveHaState(w.pcData, st);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /LEASE_EXPIRED|ARBITER_GRANT_INVALID|HA_SEND_DENIED/);
  // 新客户端本地 lastEpoch=2 时收到旧 epoch1 grant 重放被拒绝
  const replayDir = mkdtempSync(join(base, 'replay-'));
  const replayState = join(replayDir, 'rec.json'), replayGrant = join(replayDir, 'grant.json');
  writeFileSync(replayState, JSON.stringify({ schema: 1, lastEpoch: 2, grantId: 'f'.repeat(32), node: 'pc', grant: null, fenced: false }));
  const replayClient = new ArbiterClient({
    config: { ...w.pcCfg, node: 'pc' }, now: w.clock.now,
    transport: async () => ({ ok: true, action: 'granted', grant: oldGrant }),
    statePath: replayState, grantPath: replayGrant,
  });
  const rep = await replayClient.tick();
  assert.equal(rep.granted, false);
  assert.equal(rep.fenced, true);
  assert.match(rep.reason, /STALE_GRANT_EPOCH/);
  assert.equal(verifyArbiterGrant(JSON.parse(readFileSync(replayGrant, 'utf8')), { publicKeyPem: w.serverConfig.arbiterPublicKeyPem, deployment: 'muu', account: ACCOUNT, node: 'pc', now: w.clock.t }).ok, false);
  // 请求 nonce 重放被拒
  const statusReq = makeSignedRequest({ op: 'status', node: 'pc', deployment: 'muu', account: ACCOUNT, privateKeyPem: w.pcCfg.privateKeyPem, now: w.clock.t });
  assert.equal(w.core.handle(statusReq).ok, true);
  assert.equal(w.core.handle(statusReq).error, 'REPLAY_NONCE');
  // 错签名被拒
  const forged = makeSignedRequest({ op: 'claim', node: 'pc', deployment: 'muu', account: ACCOUNT, privateKeyPem: w.xCfg.privateKeyPem, now: w.clock.t });
  assert.equal(w.core.handle(forged).error, 'BAD_SIGNATURE');
  // 跨部署/账号拒绝
  const wrongAcct = makeSignedRequest({ op: 'claim', node: 'pc', deployment: 'muu', account: '0'.repeat(64), privateKeyPem: w.pcCfg.privateKeyPem, now: w.clock.t });
  assert.equal(w.core.handle(wrongAcct).error, 'DEPLOYMENT_OR_ACCOUNT_MISMATCH');
});

await ok('B7 撤销：续租被拒并本地停发；被撤销节点不可再领取，解除封锁后可恢复', async () => {
  const w = await arbiterWorld();
  const r1 = await w.pcClient.tick();
  w.applyPc(r1);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  const revoke = makeSignedRequest({
    op: 'revoke', node: 'admin', deployment: 'muu', account: ACCOUNT, privateKeyPem: w.admin.privateKeyPem,
    extra: { grantId: r1.grant.grantId, targetNode: 'pc', reason: '隔离测试撤销' }, now: w.clock.t,
  });
  const rv = w.core.handle(revoke);
  assert.equal(rv.ok, true);
  // 进入续租窗口后客户端向仲裁续租，发现被撤销并本地失效
  w.clock.t += 16000;
  const t = await w.pcClient.tick();
  assert.equal(t.status, 'revoked');
  assert.equal(t.fenced, true);
  assert.equal(t.granted, false);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_GRANT_INVALID|LEASE_EXPIRED|HA_SEND_DENIED/);
  // 被撤销节点再次尝试领取：被封锁
  const again = await w.pcClient.tick();
  assert.equal(again.granted, false);
  assert.match(again.reason, /REVOKED/);
  // 副机未被封锁，主机授权被撤销后可独立领取新代次
  const xr = await w.xClient.tick();
  assert.equal(xr.status, 'granted');
  assert.equal(xr.grant.node, 'x21a');
  assert.ok(xr.grant.epoch > r1.grant.epoch);
  // 管理员解除封锁后可重新领取（等副机租约到期）
  const unblock = makeSignedRequest({ op: 'unblock', node: 'admin', deployment: 'muu', account: ACCOUNT, privateKeyPem: w.admin.privateKeyPem, extra: { targetNode: 'pc' }, now: w.clock.t });
  assert.equal(w.core.handle(unblock).ok, true);
  w.clock.t += 30001;
  const pcAgain = await w.pcClient.tick();
  assert.equal(pcAgain.status, 'granted');
  assert.equal(pcAgain.grant.node, 'pc');
});

await ok('B8 分区/仲裁不可达：两节点都不能获得同一 epoch 合法发信权，过期即停发', async () => {
  const w = await arbiterWorld();
  const r1 = await w.pcClient.tick();
  w.applyPc(r1);
  w.net.online = false;
  w.clock.t += 10000; // 未到续租窗口：PC 本地租约仍有效，副机不可领取
  const x1 = await w.xClient.tick();
  assert.equal(x1.status, 'unreachable'); assert.equal(x1.granted, false);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  assert.throws(() => assertCanSend({ dataRoot: w.xData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_REQUIRED|HA_SEND_DENIED/);
  // 分区期间到达临界过期：续租网络失败，仍靠本地尚未过期的租约支撑到到期时刻
  w.clock.t = r1.grant.leaseExpiresAt - 1;
  const pcNear = await w.pcClient.tick();
  assert.equal(pcNear.status, 'unreachable');
  assert.equal(pcNear.granted, false);
  assert.equal(pcNear.grant?.leaseExpiresAt, r1.grant.leaseExpiresAt);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 到到期时刻立即停发（不需要等网络恢复）
  w.clock.t = r1.grant.leaseExpiresAt;
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /LEASE_EXPIRED|ARBITER_GRANT_INVALID|HA_SEND_DENIED/);
  const pcExpired = await w.pcClient.tick();
  assert.equal(pcExpired.status, 'expired');
  assert.equal(pcExpired.fenced, true);
  const x2 = await w.xClient.tick();
  assert.equal(x2.status, 'unreachable'); assert.equal(x2.granted, false);
  assert.throws(() => assertCanSend({ dataRoot: w.xData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /ARBITER_REQUIRED|HA_SEND_DENIED/);
  // 恢复联网：只有副机能取得新代次，主机被互斥拒绝；不存在两节点同 epoch 有效授权
  w.net.online = true;
  const x3 = await w.xClient.tick();
  assert.equal(x3.status, 'granted');
  assert.equal(x3.grant.epoch, r1.grant.epoch + 1);
  const pcHeld = await w.pcClient.tick();
  assert.equal(pcHeld.granted, false);
  assert.equal(pcHeld.status, 'held');
  assert.notEqual(x3.grant.epoch, r1.grant.epoch);
});

await ok('B9 可实际运行的独立仲裁服务：回环 HTTP 服务 + 默认 fetch 传输完成领取/验签；非回环明文拒绝启动', async () => {
  const w = await arbiterWorld();
  assert.throws(() => startArbiterServer({ config: { ...w.serverConfig, host: '0.0.0.0' }, port: 0 }), /TLS/);
  const srv = await startArbiterServer({ config: w.serverConfig, statePath: join(w.dir, 'http-state.json'), port: 0, host: '127.0.0.1' });
  try {
    const health = await (await fetch(srv.url.replace(/\/arbiter$/, '/health'))).json();
    assert.equal(health.ok, true); assert.equal(health.service, 'ha-arbiter');
    const d = mkdtempSync(join(base, 'http-client-'));
    const client = new ArbiterClient({
      config: { ...w.pcCfg, node: 'pc', url: srv.url },
      statePath: join(d, 'record.json'), grantPath: join(d, 'grant.json'),
    });
    const r = await client.tick();
    assert.equal(r.status, 'granted');
    assert.equal(r.grant.node, 'pc'); assert.equal(r.grant.epoch, 1);
    assert.equal(verifyArbiterGrant(r.grant, { publicKeyPem: w.serverConfig.arbiterPublicKeyPem, deployment: 'muu', account: ACCOUNT, node: 'pc', now: Date.now() }).ok, true);
    const x = new ArbiterClient({
      config: { ...w.xCfg, node: 'x21a', url: srv.url },
      statePath: join(d, 'record-x.json'), grantPath: join(d, 'grant-x.json'),
    });
    const xr = await x.tick();
    assert.equal(xr.granted, false); assert.equal(xr.status, 'held');
  } finally {
    await new Promise((res) => srv.server.close(res));
  }
});

// ══════════════════════ C. 安全交还 / 恢复 ══════════════════════
console.log('[C] 安全交还与恢复残留修复');

await ok('C1 恢复锁 finally 只删除自己 token 的锁（不误删被接管的新锁）', async () => {
  const dir = mkdtempSync(join(base, 'lock-'));
  mkdirSync(join(dir, '.qqbot'), { recursive: true });
  const lockPath = join(dir, '.qqbot', 'ha-recovery.lock');
  let sawLock = false;
  withRecoveryLedger(dir, (ledger) => {
    const own = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.ok(own.token, '锁文件应带唯一 token');
    assert.equal(own.pid, process.pid);
    // 模拟本进程卡顿超过 LOCK_STALE_MS 后，另一进程回收并创建了自己的锁
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now(), token: 'other-tok' }));
    sawLock = true;
    ledger.note = 'x';
  });
  assert.equal(sawLock, true);
  assert.equal(existsSync(lockPath), true, '绝不能删除别人的锁');
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'other-tok');
  // 正常路径仍释放自己的锁
  rmSync(lockPath, { force: true });
  withRecoveryLedger(dir, () => {});
  assert.equal(existsSync(lockPath), false);
});

await ok('C2 恢复前旧网关 PID 仍存活：不重启第二个实例', async () => {
  const dir = mkdtempSync(join(base, 'pid-'));
  mkdirSync(join(dir, '.qqbot'), { recursive: true });
  writeFileSync(join(dir, '.qqbot', 'gateway-heartbeat.json'), JSON.stringify({
    online: false, stopping: false, at: new Date(Date.now() - 60000).toISOString(), pid: process.pid, appId: 'test-app',
  }));
  let runs = 0;
  const cfg = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 1000,
    recovery: { enabled: true, command: 'echo should-not-run', confirmMs: 1000 } };
  const r = await recoveryTick({
    cfg, state: { appId: 'test-app', pause: 'none', owner: 'pc' }, downMs: 600000, dataRoot: dir,
    probe: { stopping: false, appId: 'test-app', pid: process.pid, pidAlive: true, gatewayOnline: false, evidenceLevel: 'stale', heartbeatAt: new Date(Date.now() - 60000).toISOString() },
    log: { log() {}, error() {} },
  });
  assert.equal(r.action, 'old-process-alive');
  assert.match(r.reason, /旧网关进程仍存活/);
  // 旧进程退出（pidAlive=false）后才允许进入恢复流程（此处无命令/会失败，但至少不是 old-process-alive）
  const r2 = await recoveryTick({
    cfg: { ...cfg, recovery: { ...cfg.recovery, command: '' } },
    state: { appId: 'test-app', pause: 'none', owner: 'pc' }, downMs: 600000, dataRoot: dir,
    probe: { stopping: false, appId: 'test-app', pid: 999999, pidAlive: false, gatewayOnline: false, evidenceLevel: 'stale' },
    log: { log() {}, error() {} },
  });
  assert.equal(r2.action, 'unconfigured');
});

await ok('C3 稳定观察起点是检测到恢复，不是守护启动时间；未达观察期禁止交还', async () => {
  const now = Date.now();
  const cfg = { stableMs: 60000 };
  // 刚检测到恢复（哪怕守护已经跑了一天）也不满足
  assert.equal(recoveryObservationReady({ recoveryDetectedAt: new Date(now - 1000).toISOString() }, cfg, now), false);
  assert.equal(recoveryObservationReady({}, cfg, now), false);
  assert.equal(recoveryObservationReady({ recoveryDetectedAt: new Date(now - 59000).toISOString() }, cfg, now), false);
  assert.equal(recoveryObservationReady({ recoveryDetectedAt: new Date(now - 61000).toISOString() }, cfg, now), true);
  // 状态机：PRIMARY_RECOVERED 后仍需 CATCHUP_COMPLETE -> HANDING_BACK -> HANDBACK_COMPLETE，且不能跳过
  const baseSt = { ...defaultHaState({ node: 'pc' }), owner: 'x21a', state: 'ACTIVE', epoch: 2, leaseExpiresAt: now + 60000, autoHandback: true };
  let s = transition(baseSt, 'PRIMARY_RECOVERED', {});
  assert.equal(s.state, 'RECOVERING');
  assert.throws(() => transition(s, 'HANDBACK_COMPLETE', { epoch: 3 }), /必须先追平/);
  s = transition(s, 'CATCHUP_COMPLETE', {});
  assert.equal(s.state, 'HANDING_BACK');
  s = transition(s, 'HEARTBEAT', { sync: { pending: 1 }, inFlight: { count: 0 } });
  assert.throws(() => transition(s, 'HANDBACK_COMPLETE', { epoch: 3 }), /SYNC_PENDING/);
  s = transition(s, 'HEARTBEAT', { sync: { pending: 0 }, inFlight: { count: 2 } });
  assert.throws(() => transition(s, 'HANDBACK_COMPLETE', { epoch: 3 }), /SYNC_PENDING/);
  s = transition(s, 'HEARTBEAT', { sync: { pending: 0 }, inFlight: { count: 0 } });
  const done = transition(s, 'HANDBACK_COMPLETE', { epoch: 3 });
  assert.equal(done.owner, 'pc'); assert.equal(done.state, 'ACTIVE'); assert.equal(done.recoveryDetectedAt, '');
  // 未决外部写入（待核对回执）不算追平
  assert.equal(reconciled({ ok: true, pair: { ok: true }, morePhone: false, morePc: false, receipts: { conflicting: false, needsReview: true, phoneOnly: 0, expiredPhoneAck: 0 } }), false);
  assert.equal(reconciled({ ok: true, pair: { ok: true }, morePhone: false, morePc: false, receipts: { conflicting: true, needsReview: false, phoneOnly: 0, expiredPhoneAck: 0 } }), false);
  assert.equal(reconciled({ ok: true, pair: { ok: true }, morePhone: false, morePc: false, receipts: { conflicting: false, needsReview: false, phoneOnly: 0, expiredPhoneAck: 0 } }), true);
});

await ok('C4 守护停止先核验实例身份，再写永久停止/关闭自动恢复', async () => {
  const dir = mkdtempSync(join(base, 'daemon-'));
  const dr = mkdtempSync(join(base, 'daemon-data-'));
  mkdirSync(join(dr, '.qqbot'), { recursive: true });
  // 1) 无 pid 文件：拒绝且不写 logon.disabled / 不改恢复账本
  assert.throws(() => stopDaemonAt({ dir, dataRoot: dr }), /身份未核验|未发现/);
  assert.equal(existsSync(join(dir, 'logon.disabled')), false);
  // 2) pid 文件与 guardian 不一致：拒绝，不写永久停止
  writeFileSync(join(dir, 'ha-daemon.pid'), '4242');
  saveHaState(dr, { ...defaultHaState(), guardian: { id: 'guardian-a', pid: 1111, at: new Date().toISOString() } });
  assert.throws(() => stopDaemonAt({ dir, dataRoot: dr }), /尚未核验/);
  assert.equal(existsSync(join(dir, 'logon.disabled')), false);
  assert.equal(loadRecoveryLedger(dr).enabled, true, '身份核验失败不得关闭自动恢复');
  assert.equal(existsSync(join(dir, 'ha-daemon.stop')), false);
  // 3) 身份一致：写 logon.disabled、恢复禁用、stop 文件带 guardian.id
  saveHaState(dr, { ...defaultHaState(), guardian: { id: 'guardian-b', pid: 4242, at: new Date().toISOString() } });
  const stopped = stopDaemonAt({ dir, dataRoot: dr });
  assert.equal(stopped.id, 'guardian-b');
  assert.equal(existsSync(join(dir, 'logon.disabled')), true);
  assert.equal(readFileSync(join(dir, 'ha-daemon.stop'), 'utf8'), 'guardian-b');
  assert.equal(loadRecoveryLedger(dr).enabled, false);
});

await ok('C5 暂停/交还流程不删独占标记、不清库；未授权状态保持保守', async () => {
  const dir = mkdtempSync(join(base, 'marker-'));
  mkdirSync(join(dir, '.qqbot'), { recursive: true });
  const marker = join(dir, '.dsh-pair-required');
  writeFileSync(marker, JSON.stringify({ mode: 'x21a-exclusive', epoch: 2, id: 'x'.repeat(64) }));
  saveHaState(dir, defaultHaState({ node: 'pc' }));
  assert.throws(() => assertCanSend({ dataRoot: dir, node: 'pc', deployment: 'muu', now: Date.now() }), /HA_SEND_DENIED/);
  let st = transition(loadHaState(dir), 'PAUSE_ALL', { pause: 'pause-all' });
  saveHaState(dir, st);
  assert.equal(existsSync(marker), true, '暂停不得删除独占标记');
  st = transition(st, 'RESUME', {});
  saveHaState(dir, st);
  assert.equal(existsSync(marker), true, '恢复也不得绕过独占标记');
  assert.throws(() => assertCanSend({ dataRoot: dir, node: 'pc', deployment: 'muu', now: Date.now() }), /HA_SEND_DENIED/);
});

try {
  console.log(`\nP0-B 结果：通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) { console.log(failures.join('\n---\n')); process.exitCode = 1; }
} finally {
  process.chdir(oldCwd);
  try { rmSync(base, { recursive: true, force: true }); } catch {}
  try { rmSync(pcBase, { recursive: true, force: true }); } catch {}
}
