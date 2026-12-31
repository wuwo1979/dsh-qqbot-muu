/**
 * 独立仲裁 → 副机临时接管续租 → 主机恢复追平 → 自动交还 全链路隔离回归。
 * 全部使用临时目录、合成账号/消息、假时钟、注入传输与假设备；不触真实网络/账号/服务。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  defaultHaState, loadHaState, saveHaState, transition, assertCanSend,
} from '../dist/features/ha-authority.js';
import {
  issueHandbackRequest, verifyHandbackRequest, verifyHandbackReceipt, handbackReceiptProvesRelease, buildHandbackReceipt,
} from '../dist/features/ha-handback.js';
import { initArbiterDeployment, createArbiter } from './ha-arbiter.mjs';
import { ArbiterClient } from './ha-arbiter-client.mjs';
import {
  applyPrimaryArbiterResult, attemptArbiterHandback, handbackEligibility, readHandbackRecord, arbiterRecoveryStep,
  primaryRecoveryStep, phoneRecoveryProof,
} from './dsh-ha.mjs';

let pass = 0, fail = 0;
const failures = [];
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failures.push(name + ': ' + (e?.stack || e)); console.log('  ✗ ' + name + ' — ' + (e?.message || e)); }
}

const base = mkdtempSync(join(tmpdir(), 'ha-arb-hb-'));
const phoneRoot = join(base, 'phone');
for (const d of [phoneRoot, join(phoneRoot, 'phone'), join(phoneRoot, 'standby'), join(phoneRoot, 'standby', 'dshqqbot', '.qqbot')])
  mkdirSync(d, { recursive: true });
const APP_ID = '1905888395';
const ACCOUNT = createHash('sha256').update(APP_ID).digest('hex');
const phoneData = join(phoneRoot, 'standby', 'dshqqbot');
process.chdir(phoneRoot);

function resetPhone() {
  for (const rel of ['standby/qq-owner.json', 'standby/wx-owner.json', 'standby/ha-control.json', 'standby/ha-arbiter.json',
    'standby/ha-arbiter-record.json', 'standby/dshqqbot/.qqbot/ha-state.json', 'standby/dshqqbot/.qqbot/ha-arbiter.json',
    'standby/dshqqbot/.qqbot/ha-arbiter-grant.json', 'standby/dshqqbot/.qqbot/gateway-heartbeat.json',
    'standby/dshqqbot/.qqbot/messages.sqlite', 'standby/dshqqbot/ha-state.json', 'standby/duplex.sqlite', 'standby/duplex.sqlite-wal', 'standby/duplex.sqlite-shm',
    'standby/dshqqbot/.qqbot/catchup-' + ACCOUNT.slice(0, 24) + '.sqlite']) rmSync(join(phoneRoot, rel), { force: true });
  writeFileSync(join(phoneRoot, 'phone', 'pair.json'), JSON.stringify({ deployment: 'muu', node: 'x21a', primary: 'pc', peer: 'pc' }));
  writeFileSync(join(phoneRoot, 'standby', 'settings.json'), JSON.stringify({ appId: APP_ID, appSecret: 'fixture-secret', dataRoot: phoneData, disabled: true }));
  writeFileSync(join(phoneData, '.qqbot', 'messages.sqlite'), 'synthetic-business-db-sentinel');
}
resetPhone();
const live = await import('./x21a-live.mjs');

async function makeWorld(opts = {}) {
  resetPhone();
  const dir = mkdtempSync(join(base, 'world-'));
  const leaseMs = opts.leaseMs ?? 30000;
  const init = initArbiterDeployment({
    dir, deployment: 'muu', account: ACCOUNT, nodes: ['pc', 'x21a'], primary: 'pc',
    url: 'https://arbiter.invalid/arbiter', leaseMs, maxLeaseMs: 120000,
  });
  const serverConfig = JSON.parse(readFileSync(join(dir, 'arbiter.json'), 'utf8'));
  const pcCfg = JSON.parse(readFileSync(init.nodeConfigs.pc, 'utf8'));
  const xCfg = JSON.parse(readFileSync(init.nodeConfigs.x21a, 'utf8'));
  const clock = { t: 1_900_000_000_000 };
  const now = () => clock.t;
  const core = createArbiter({ config: serverConfig, statePath: join(dir, 'state.json'), now });
  const net = { online: true };
  const transport = async (req) => { if (!net.online) throw Error('arbiter-unreachable'); return core.handle(req); };
  const pcData = mkdtempSync(join(base, 'pc-'));
  mkdirSync(join(pcData, '.qqbot'), { recursive: true });
  writeFileSync(join(pcData, '.qqbot', 'ha-arbiter.json'), JSON.stringify({
    required: true, arbiterPublicKeyPem: serverConfig.arbiterPublicKeyPem, account: ACCOUNT, deployment: 'muu', node: 'pc',
  }));
  saveHaState(pcData, defaultHaState({ node: 'pc', deployment: 'muu', primary: 'pc', standby: 'x21a' }));
  const pcClient = new ArbiterClient({
    config: { ...pcCfg, node: 'pc', leaseMs }, transport, now,
    statePath: join(pcData, '.qqbot', 'ha-arbiter-record.json'), grantPath: join(pcData, '.qqbot', 'ha-arbiter-grant.json'),
  });
  const xClient = new ArbiterClient({
    config: { ...xCfg, node: 'x21a', leaseMs }, transport, now,
    statePath: join(phoneRoot, 'standby', 'ha-arbiter-record.json'), grantPath: join(phoneData, '.qqbot', 'ha-arbiter-grant.json'),
  });
  const cfg = {
    deployment: 'muu', primary: 'pc', standby: 'x21a', peer: 'x21a', node: 'pc', appId: APP_ID,
    stableMs: opts.stableMs ?? 0, leaseMs, arbiterConfig: { ...pcCfg, enabled: true, node: 'pc' },
  };
  const applyPc = (r) => {
    const st = applyPrimaryArbiterResult(loadHaState(pcData), r, { node: 'pc' });
    return saveHaState(pcData, st);
  };
  return { dir, init, serverConfig, pcCfg, xCfg, clock, now, core, net, transport, pcData, cfg, pcClient, xClient, applyPc };
}

function makeRig(w, init = {}) {
  const ph = {
    running: init.running ?? true, online: init.online ?? true, stopped: 0, started: 0,
    stopArbiterCalls: 0, releaseCalls: 0, restartCalls: 0,
    work: { inFlight: 0, inFlightIds: [], pendingWrites: 0, unresolvedWrites: 0, ...(init.work || {}) },
    stopMode: init.stopMode || 'stop',
    hooks: {},
  };
  ph.hooks = {
    now: () => w.clock.t,
    peerPublicKeyPem: w.pcCfg.publicKeyPem,
    nodePrivateKeyPem: w.xCfg.privateKeyPem,
    getRunning: () => ph.running,
    getQqOnline: () => ph.online,
    stopBusiness: async () => { ph.stopped++; if (ph.stopMode === 'stop') { ph.running = false; ph.online = false; } },
    startBusiness: () => { ph.started++; ph.running = true; ph.online = true; },
    getWorkState: () => ({ ...ph.work, inFlightIds: [...(ph.work.inFlightIds || [])] }),
    stopTimeoutMs: 30, workTimeoutMs: 30,
    stopArbiter: () => { ph.stopArbiterCalls++; },
    releaseArbiterGrant: async () => {
      ph.releaseCalls++;
      const r = await w.xClient.release();
      if (r.ok && !r.released && !r.alreadyReleased) return { ok: false, error: 'NO_ACTIVE_GRANT' };
      return r;
    },
    restartStandby: () => { ph.restartCalls++; },
  };
  return ph;
}

/** 独立仲裁启用 → 主机持 epoch1 → 主机失效 → 副机领取 epoch2 并本地生效 → 主机恢复发现被副机持权。 */
async function takeoverWorld(opts = {}) {
  const w = await makeWorld(opts);
  const p1 = await w.pcClient.tick();
  assert.equal(p1.status, 'granted'); assert.equal(p1.grant.node, 'pc'); assert.equal(p1.grant.epoch, 1);
  w.applyPc(p1);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  w.clock.t += 30001; // 主机故障，租约到期
  const pe = await w.pcClient.tick();
  assert.equal(pe.status, 'expired');
  const x2 = await w.xClient.tick();
  assert.equal(x2.status, 'granted'); assert.equal(x2.grant.node, 'x21a'); assert.equal(x2.grant.epoch, 2);
  writeFileSync(join(phoneRoot, 'standby', 'ha-arbiter.json'), JSON.stringify({ ...w.xCfg, node: 'x21a', enabled: true }));
  const phState = live.applyArbiterGrant(x2.grant, { now: w.clock.t });
  assert.equal(phState.state, 'ACTIVE');
  const phWx = live.wxOwner();
  assert.equal(phWx.enabled, true); assert.equal(phWx.source, 'arbiter'); assert.equal(phWx.leaseExpiresAt, x2.grant.leaseExpiresAt);
  assert.equal(phState.channels.wechat.owner, 'x21a'); assert.equal(phState.channels.wechat.leaseExpiresAt, x2.grant.leaseExpiresAt);
  assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 副机续租一次，证明故障期间独立续租正常
  const before = x2.grant.leaseExpiresAt;
  w.clock.t += 16000;
  const xr = await w.xClient.tick();
  assert.equal(xr.status, 'renewed'); assert.equal(xr.grant.epoch, 2); assert.ok(xr.grant.leaseExpiresAt > before);
  live.applyArbiterRenewal(xr.grant, { now: w.clock.t });
  assert.equal(live.wxOwner().leaseExpiresAt, xr.grant.leaseExpiresAt, '微信租约随仲裁续租延长');
  // 主机恢复：拿到的是 held，写入隔离/恢复状态，不得发送
  const held = await w.pcClient.tick();
  assert.equal(held.status, 'held'); assert.equal(held.owner, 'x21a'); assert.equal(held.epoch, 2);
  assert.equal(held.grantId, xr.grant.grantId);
  const pc = w.applyPc(held);
  assert.equal(pc.owner, 'x21a'); assert.equal(pc.state, 'RECOVERING');
  assert.equal(pc.channels.wechat.owner, 'x21a', '副机持仲裁授权时电脑微信渠道同步禁发');
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED|ARBITER_REQUIRED/);
  return { w, phState, x2: xr, held };
}

/** 模拟主机追平完成、稳定观察通过，进入 HANDING_BACK；实际生产中由 daemon 的 syncBusiness/观察期判定。 */
function toHandingBack(w, held, statePatch = {}) {
  let st = loadHaState(w.pcData);
  st = { ...st, recoveryDetectedAt: new Date(w.clock.t - 60000).toISOString(), ...statePatch };
  st = saveHaState(w.pcData, st);
  const prior = st.state;
  if (prior !== 'HANDING_BACK') st = transition(st, 'CATCHUP_COMPLETE', { deployment: 'muu', primary: 'pc' });
  assert.equal(st.state, 'HANDING_BACK');
  st = saveHaState(w.pcData, st);
  return st;
}

function cleanTail() {
  return { ok: true, pair: { ok: true, local: 12, ack: 12 }, morePhone: false, morePc: false,
    receipts: { conflicting: 0, needsReview: 0, phoneOnly: 0, expiredPhoneAck: 0 } };
}

function sendViaPhone(rig, wrap = null) {
  let calls = 0;
  return async (req) => {
    calls++;
    if (wrap) return await wrap(req, calls);
    const r = await live.handleHandbackRequest({ kind: 'handback', body: JSON.stringify(req) }, rig.hooks);
    return { ok: true, receipts: r.receipt ? [r.receipt] : [], rejected: r.rejected };
  };
}

function attemptArgs(w, rig, st, held, overrides = {}) {
  return {
    cfg: w.cfg, state: st, dataRoot: w.pcData, arbiterResult: held, now: w.clock.t,
    sendHandback: sendViaPhone(rig), syncTail: async () => cleanTail(),
    claimArbiter: async () => await w.pcClient.tick(),
    ...overrides,
  };
}

/** 主机故障期间副机领到 epoch2 并用过；主机一直离线到副机旧租约也过期，随后直接 claim 到 epoch3（无 handback）。 */
async function directSkipWorld(opts = {}) {
  const w = await makeWorld(opts);
  const p1 = await w.pcClient.tick();
  assert.equal(p1.status, 'granted'); assert.equal(p1.grant.epoch, 1);
  w.applyPc(p1);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 主机离线，租约到期；副机独立领取 epoch2 并实际处理（phone 本地授权/运行态生效）。
  w.clock.t = p1.grant.leaseExpiresAt + 1;
  const x2 = await w.xClient.tick();
  assert.equal(x2.status, 'granted'); assert.equal(x2.grant.node, 'x21a'); assert.equal(x2.grant.epoch, 2);
  live.applyArbiterGrant(x2.grant, { now: w.clock.t });
  assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 副机旧租约也过期；主机重启后本地旧 grant 已失效，第一次 tick 只 fence，第二次才直接 claim 到 epoch3。
  w.clock.t = x2.grant.leaseExpiresAt + 1;
  const pe = await w.pcClient.tick();
  assert.equal(pe.status, 'expired'); assert.equal(pe.granted, false);
  w.applyPc(pe);
  const g3 = await w.pcClient.tick();
  assert.equal(g3.status, 'granted'); assert.equal(g3.grant.node, 'pc'); assert.equal(g3.grant.epoch, 3);
  const st = w.applyPc(g3);
  return { w, x2, g3, st };
}

function phoneSnapshot(w, { phase = 'idle', queue = null } = {}) {
  const g = live.gateway(0, 0, w.clock.t);
  return {
    phase, standbyOnly: !g.enabled, qq: g,
    wx: { enabled: false, authorized: false, inFlight: 0, queued: 0 },
    work: live.phoneWorkState({ dataRoot: phoneData, appId: APP_ID, queue }),
  };
}

console.log('[D] 独立仲裁 → 主机恢复 → 自动交还全链路');

await ok('D1 全链路：启用仲裁 → 主机故障副机领取/续租 → 主机恢复隔离追平 → duplex 请求副机停网关/清零/主动 release → 主机 claim 新 epoch 才启用', async () => {
  const { w, held } = await takeoverWorld();
  const rig = makeRig(w);
  const st = toHandingBack(w, held);
  const elig = handbackEligibility(st, w.cfg, { pending: 0, inFlight: 0, now: w.clock.t, duplexOk: true, arbiterResult: held });
  assert.equal(elig.ok, true); assert.equal(elig.mode, 'arbiter');
  let syncedTail = 0;
  const result = await attemptArbiterHandback({
    ...attemptArgs(w, rig, st, held),
    syncTail: async () => { syncedTail++; assert.equal(live.owner()?.enabled, false, '最后增量复核必须在副机已停网关/主动 release 之后'); return cleanTail(); },
  });
  assert.equal(result.ok, true, JSON.stringify({ stage: result.stage, reason: result.reason }));
  assert.equal(syncedTail, 1);
  // 副机真实状态：停止网关、旧授权主动释放、本地失权、业务库/独占数据未删除
  assert.equal(rig.stopped, 1); assert.equal(rig.online, false); assert.equal(rig.running, false);
  assert.equal(rig.releaseCalls, 1); assert.equal(rig.stopArbiterCalls, 1);
  assert.equal(live.wxOwner().enabled, false, '交还后手机微信渠道授权必须同步关闭');
  assert.equal(result.state.channels.wechat.owner, 'pc', '交还完成后电脑微信渠道恢复');
  assert.equal(live.owner()?.enabled, false);
  assert.equal(live.readControl().handback.phase, 'released');
  assert.equal(loadHaState(phoneData).state, 'FENCED');
  assert.equal(live.gateway(0, 0, w.clock.t).authorized, false);
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
  assert.equal(existsSync(join(phoneData, '.qqbot', 'messages.sqlite')), true, '交还不得删除业务数据');
  assert.equal(readFileSync(join(phoneData, '.qqbot', 'messages.sqlite'), 'utf8'), 'synthetic-business-db-sentinel');
  assert.equal(existsSync(join(phoneRoot, 'standby', 'qq-owner.json')), true, '只禁用旧授权文件，不删除');
  // 回执强证据 + 签名验证
  assert.equal(verifyHandbackReceipt(result.receipt, result.request, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t }).ok, true);
  assert.equal(handbackReceiptProvesRelease(result.receipt).ok, true);
  assert.equal(result.receipt.epoch, 2); assert.equal(result.receipt.released, true);
  // 仲裁：旧 epoch2 已 released；主机领取的是新 epoch3；本地 claim 后状态/闸门才恢复
  assert.equal(result.grant.node, 'pc'); assert.equal(result.grant.epoch, 3);
  assert.ok(result.grant.epoch > result.receipt.epoch);
  assert.equal(result.state.state, 'ACTIVE'); assert.equal(result.state.owner, 'pc'); assert.equal(result.state.epoch, 3);
  assert.equal(result.state.grantId, result.grant.grantId);
  assert.equal(loadHaState(w.pcData).state, 'ACTIVE');
  assert.equal(w.core.snapshot().current.node, 'pc'); assert.equal(w.core.snapshot().current.epoch, 3);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  const rec = readHandbackRecord(w.pcData);
  assert.equal(rec.pending, null); assert.equal(rec.last.status, 'complete'); assert.equal(rec.last.newEpoch, 3);
});

await ok('D2 交还响应丢失：回执未达主机时保持 HANDING_BACK 禁发；同 requestId 重试取缓存回执，副机不重复停止/释放；新 epoch 成功', async () => {
  const { w, held } = await takeoverWorld();
  const rig = makeRig(w);
  const st = toHandingBack(w, held);
  const lost = sendViaPhone(rig, async (req) => {
    const r = await live.handleHandbackRequest({ kind: 'handback', body: JSON.stringify(req) }, rig.hooks);
    assert.equal(r.accepted, true);
    return { ok: true, receipts: [] }; // 副机已处理，回执在传输层丢失
  });
  const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held), sendHandback: lost });
  assert.equal(first.ok, false); assert.equal(first.stage, 'receipt'); assert.equal(first.reason, 'NO_HANDBACK_RECEIPT');
  assert.equal(rig.stopped, 1); assert.equal(rig.releaseCalls, 1);
  assert.equal(live.owner()?.enabled, false);
  assert.equal(w.core.snapshot().currentReleased, true, '副机已主动释放');
  assert.equal(w.core.snapshot().current.node, 'x21a'); assert.equal(w.core.snapshot().current.epoch, 2, '主机未 claim 前不得产生新 epoch');
  const mid = loadHaState(w.pcData);
  assert.equal(mid.state, 'HANDING_BACK'); assert.equal(mid.owner, 'x21a');
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED|ARBITER_REQUIRED/);
  assert.equal(readHandbackRecord(w.pcData).pending.requestId, first.request.requestId);
  // 同一 requestId 重试：副机命中已完成缓存，不重复停网关/释放；主机验回执后 claim 新 epoch
  const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
  assert.equal(second.ok, true, JSON.stringify({ stage: second.stage, reason: second.reason }));
  assert.equal(second.request.requestId, first.request.requestId, '中断重试必须复用同一 requestId');
  assert.equal(rig.stopped, 1, '副机不得重复停止副作用');
  assert.equal(rig.releaseCalls, 1, '副机不得重复 release');
  assert.equal(second.grant.epoch, 3); assert.equal(second.state.state, 'ACTIVE');
});

await ok('D3 请求丢失/网关未停/在途未清/未决外部写：不交还、不 claim、不抢发，条件满足后同请求幂等续做', async () => {
  // (a) 请求根本没送达：主机保持 HANDING_BACK，副机仍为 owner；重试成功
  {
    const { w, held } = await takeoverWorld();
    const rig = makeRig(w);
    const st = toHandingBack(w, held);
    let dropOnce = true;
    const flaky = sendViaPhone(rig, async (req) => {
      if (dropOnce) { dropOnce = false; throw Error('duplex-timeout-before-phone'); }
      const r = await live.handleHandbackRequest({ kind: 'handback', body: JSON.stringify(req) }, rig.hooks);
      return { ok: true, receipts: [r.receipt] };
    });
    const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held), sendHandback: flaky });
    assert.equal(first.ok, false); assert.equal(first.stage, 'send');
    assert.equal(rig.stopped, 0); assert.equal(live.owner()?.enabled, true);
    assert.equal(loadHaState(w.pcData).state, 'HANDING_BACK');
    assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
    const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(second.ok, true); assert.equal(second.request.requestId, first.request.requestId);
    assert.equal(second.grant.epoch, 3);
  }
  // (b) 网关停不下来：拒绝回执 accepted:false，不释放仲裁、不 claim；随后重试完成
  {
    const { w, held } = await takeoverWorld();
    const rig = makeRig(w, { stopMode: 'noop' });
    const st = toHandingBack(w, held);
    const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(first.ok, false); assert.equal(first.stage, 'release');
    assert.equal(first.receipt.accepted, false); assert.equal(first.receipt.reason, 'QQ_STILL_RUNNING');
    assert.equal(first.receipt.released, false); assert.equal(rig.releaseCalls, 0);
    assert.equal(live.owner()?.enabled, true, '未停网关不得释放旧授权');
    assert.equal(w.core.snapshot().current.node, 'x21a'); assert.equal(w.core.snapshot().currentReleased, false);
    assert.equal(w.core.snapshot().epoch, 2);
    assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
    assert.equal(live.gateway(0, 0, w.clock.t).authorized, false);
    rig.stopMode = 'stop'; // 网关仍在运行；重试时这次才真正停掉
    const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(second.ok, true, JSON.stringify({ stage: second.stage, reason: second.reason }));
    assert.equal(second.request.requestId, first.request.requestId);
    assert.equal(rig.stopped, 2, '第一次失败后重试才真正停止');
  }
  // (c) 在途任务未清零：停接/停网关，但不 release、不 claim；清零后重试成功
  {
    const { w, held } = await takeoverWorld();
    const rig = makeRig(w, { work: { inFlight: 2, inFlightIds: ['m1', 'm2'] } });
    const st = toHandingBack(w, held);
    const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(first.ok, false); assert.equal(first.receipt.reason, 'IN_FLIGHT'); assert.equal(rig.releaseCalls, 0);
    assert.equal(live.owner()?.enabled, true); assert.equal(live.gateway(0, 0, w.clock.t).authorized, false);
    assert.equal(loadHaState(phoneData).state, 'HANDING_BACK');
    assert.equal(w.core.snapshot().currentReleased, false); assert.equal(w.core.snapshot().epoch, 2);
    rig.work.inFlight = 0; rig.work.inFlightIds = [];
    const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(second.ok, true, JSON.stringify({ stage: second.stage, reason: second.reason }));
    assert.equal(second.request.requestId, first.request.requestId);
    assert.equal(rig.stopped, 1, '已停网关不重复停止');
  }
  // (d) 未决外部写 waiting/review：转人工核对，不自动 release、不重放；清零后重试成功
  {
    const { w, held } = await takeoverWorld();
    const rig = makeRig(w, { work: { unresolvedWrites: 3 } });
    const st = toHandingBack(w, held);
    const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(first.ok, false); assert.equal(first.receipt.reason, 'UNRESOLVED_WRITES');
    assert.equal(rig.releaseCalls, 0); assert.equal(live.owner()?.enabled, true);
    assert.equal(w.core.snapshot().currentReleased, false);
    assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
    assert.equal(existsSync(join(phoneData, '.qqbot', 'messages.sqlite')), true);
    rig.work.unresolvedWrites = 0;
    const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
    assert.equal(second.ok, true); assert.equal(second.request.requestId, first.request.requestId);
  }
});

await ok('D4 追平未完成/在途未清/观察期未到/仲裁不可达：不得进入交还；attempt 前置再次拒绝且无任何远端副作用', async () => {
  const { w, held } = await takeoverWorld();
  let st = loadHaState(w.pcData);
  st = saveHaState(w.pcData, { ...st, recoveryDetectedAt: new Date(w.clock.t - 60000).toISOString() });
  assert.equal(handbackEligibility(st, w.cfg, { pending: 1, inFlight: 0, now: w.clock.t, duplexOk: true, arbiterResult: held }).reason, 'CATCHUP_PENDING');
  assert.equal(handbackEligibility(st, w.cfg, { pending: 0, inFlight: 2, now: w.clock.t, duplexOk: true, arbiterResult: held }).reason, 'CATCHUP_PENDING');
  assert.equal(handbackEligibility({ ...st, state: 'HANDING_BACK', inFlight: { count: 1, ids: ['x'] } }, w.cfg, { pending: 0, inFlight: 0, now: w.clock.t, duplexOk: true, arbiterResult: held }).reason, 'CATCHUP_PENDING');
  assert.equal(handbackEligibility(st, w.cfg, { pending: 0, inFlight: 0, now: w.clock.t, duplexOk: false, arbiterResult: held }).reason, 'DUPLEX_UNREACHABLE');
  assert.equal(handbackEligibility(st, w.cfg, { pending: 0, inFlight: 0, now: w.clock.t, duplexOk: true, arbiterResult: { ...held, status: 'unreachable' } }).reason, 'ARBITER_UNREACHABLE');
  assert.equal(handbackEligibility(st, w.cfg, { pending: 0, inFlight: 0, now: w.clock.t, duplexOk: true, arbiterResult: { ...held, epoch: 1 } }).reason, 'STALE_ARBITER_RESULT');
  const rig = makeRig(w);
  const frozenNow = w.clock.t;
  assert.equal(handbackEligibility({ ...st, recoveryDetectedAt: new Date(frozenNow - 10).toISOString() }, { ...w.cfg, stableMs: 60000 }, { pending: 0, inFlight: 0, now: frozenNow, duplexOk: true, arbiterResult: held }).reason, 'OBSERVATION_PENDING');
  // 直接调用 attempt（绕过 daemon/状态机）也必须拒绝 pending/inFlight 的 HANDING_BACK
  let handed = toHandingBack(w, held, { sync: { seq: 9, ack: 9, pending: 1, lagMs: 0, lastSyncAt: '' } });
  let sendCalls = 0;
  const r1 = await attemptArbiterHandback({ ...attemptArgs(w, rig, handed, held), sendHandback: async () => { sendCalls++; return { receipts: [] }; } });
  assert.equal(r1.ok, false); assert.equal(r1.stage, 'precondition'); assert.equal(r1.reason, 'CATCHUP_PENDING');
  handed = saveHaState(w.pcData, { ...handed, sync: { ...handed.sync, pending: 0 }, inFlight: { count: 2, ids: ['a', 'b'] } });
  const r2 = await attemptArbiterHandback({ ...attemptArgs(w, rig, handed, held), sendHandback: async () => { sendCalls++; return { receipts: [] }; } });
  assert.equal(r2.ok, false); assert.equal(r2.stage, 'precondition'); assert.equal(r2.reason, 'CATCHUP_PENDING');
  assert.equal(sendCalls, 0, '未追平不得向副机发出交还请求');
  assert.equal(rig.stopped, 0); assert.equal(rig.releaseCalls, 0); assert.equal(live.owner()?.enabled, true);
  assert.equal(w.core.snapshot().current.node, 'x21a'); assert.equal(w.core.snapshot().epoch, 2);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
});

await ok('D5 重复请求/旧代/旧授权/过期/伪造请求与伪造回执全部拒绝；同请求重试幂等不重复副作用', async () => {
  const { w } = await takeoverWorld();
  const rig = makeRig(w);
  const grant = JSON.parse(readFileSync(join(phoneData, '.qqbot', 'ha-arbiter-grant.json'), 'utf8'));
  const mk = (extra = {}) => issueHandbackRequest({
    deployment: 'muu', primary: 'pc', standby: 'x21a', epoch: 2, grantId: grant.grantId,
    now: w.clock.t, ttlMs: 60000, privateKeyPem: w.pcCfg.privateKeyPem, ...extra,
  });
  const handle = (req) => live.handleHandbackRequest({ kind: 'handback', body: JSON.stringify(req) }, rig.hooks);
  // 伪造：错密钥签名
  const forged = mk({ privateKeyPem: w.xCfg.privateKeyPem });
  assert.equal((await handle(forged)).rejected, 'BAD_SIGNATURE');
  // 篡改签名后的字段
  const tampered = { ...mk(), reason: 'tampered-after-sign' };
  assert.equal((await handle(tampered)).rejected, 'BAD_SIGNATURE');
  // 旧 epoch / 错 grantId / 过期 / 错误目标
  assert.equal((await handle(mk({ epoch: 1 }))).rejected, 'STALE_EPOCH');
  assert.equal((await handle(mk({ grantId: 'f'.repeat(32) }))).rejected, 'GRANT_MISMATCH');
  assert.equal((await handle(mk({ now: w.clock.t - 120000, ttlMs: 60000 }))).rejected, 'REQUEST_EXPIRED');
  const wrongTarget = { ...mk(), target: 'pc' };
  assert.equal((await handle(wrongTarget)).rejected, 'BAD_REQUEST_BINDING');
  // 以上伪造/旧请求均未改变副机：仍持权、未停、未释放
  assert.equal(rig.stopped, 0); assert.equal(live.owner()?.enabled, true); assert.equal(w.core.snapshot().currentReleased, false);
  // 合法请求第一次完成
  const req = mk();
  const first = await handle(req);
  assert.equal(first.accepted, true); assert.equal(rig.stopped, 1); assert.equal(rig.releaseCalls, 1);
  const v = verifyHandbackReceipt(first.receipt, req, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t });
  assert.equal(v.ok, true);
  // 同一 requestId + 同内容重复：命中缓存，不重复停止/释放
  const dup = await handle(req);
  assert.equal(dup.cached, true); assert.equal(dup.receipt.sig, first.receipt.sig); assert.equal(rig.stopped, 1); assert.equal(rig.releaseCalls, 1);
  // 同一 requestId + 冲突内容：拒绝
  assert.equal((await handle({ ...req, reason: 'different' })).rejected, 'conflicting-handback-request-id');
  // 已完成后同 epoch/同 grant 的新 requestId（主机生成新请求的幂等重试）：不重复副作用，返回重新绑定新 requestId 的有效签名回执
  const req2 = mk();
  assert.notEqual(req2.requestId, req.requestId);
  const reused = await handle(req2);
  assert.equal(reused.reused, true); assert.equal(reused.accepted, true); assert.equal(reused.receipt.requestId, req2.requestId);
  assert.equal(verifyHandbackReceipt(reused.receipt, req2, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t }).ok, true);
  assert.equal(rig.stopped, 1); assert.equal(rig.releaseCalls, 1);
  // 完成后旧代/伪请求仍拒绝
  assert.equal((await handle(mk({ epoch: 1, requestId: 'a'.repeat(32) }))).rejected, 'STALE_EPOCH');
  assert.equal((await handle(mk({ requestId: 'b'.repeat(32), privateKeyPem: w.xCfg.privateKeyPem }))).rejected, 'BAD_SIGNATURE');
  // 回执校验拒绝：旧 epoch、错 requestId、篡改签名、错误公钥
  assert.equal(verifyHandbackReceipt({ ...first.receipt, epoch: 1 }, req, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t }).reason, 'STALE_EPOCH');
  assert.equal(verifyHandbackReceipt(first.receipt, req2, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t }).reason, 'WRONG_REQUEST_ID');
  assert.equal(verifyHandbackReceipt({ ...first.receipt, accepted: false }, req, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t }).reason, 'BAD_SIGNATURE');
  assert.equal(verifyHandbackReceipt(first.receipt, req, { publicKeyPem: w.pcCfg.publicKeyPem, now: w.clock.t }).reason, 'BAD_SIGNATURE');
  // 真机实测：X21A 时钟比电脑快约 6 秒，不能把合法回执误判为“未来回执”而永久阻塞自动交还。
  assert.equal(verifyHandbackReceipt(first.receipt, req, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: first.receipt.at - 6000 }).ok, true, '允许设备间秒级时钟偏差');
  assert.equal(verifyHandbackReceipt(first.receipt, req, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: first.receipt.at - 40000 }).reason, 'RECEIPT_IN_FUTURE');
  // 主机侧：伪造回执不得驱动 claim/激活
  {
    const { w: w2, held } = await takeoverWorld();
    const rig2 = makeRig(w2);
    const st = toHandingBack(w2, held);
    let claimed = 0;
    const seenObserved = first.receipt.observed;
    const r = await attemptArbiterHandback({
      ...attemptArgs(w2, rig2, st, held),
      // 结构/请求绑定全部正确，但由没有副机节点私钥的一方（PC 密钥）伪造签名
      sendHandback: async (request) => ({ ok: true, receipts: [buildHandbackReceipt({
        request, node: 'x21a', accepted: true, released: true, observed: seenObserved, now: w2.clock.t,
        privateKeyPem: w2.pcCfg.privateKeyPem,
      })] }),
      claimArbiter: async () => { claimed++; return await w2.pcClient.tick(); },
    });
    assert.equal(r.ok, false); assert.equal(r.stage, 'verify'); assert.equal(r.reason, 'BAD_SIGNATURE');
    assert.equal(claimed, 0); assert.equal(loadHaState(w2.pcData).state, 'HANDING_BACK');
    assert.throws(() => assertCanSend({ dataRoot: w2.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w2.clock.t }), /HA_SEND_DENIED/);
    assert.equal(w2.core.snapshot().current.node, 'x21a');
  }
});

await ok('D6 仲裁不可用：副机拒绝释放、主机不 claim/不抢发；恢复后同请求重试完成', async () => {
  const { w, held } = await takeoverWorld();
  const rig = makeRig(w);
  const st = toHandingBack(w, held);
  w.net.online = false;
  const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
  assert.equal(first.ok, false); assert.equal(first.stage, 'release');
  assert.match(first.reason, /ARBITER_RELEASE_FAILED|arbiter-unreachable/);
  assert.equal(first.receipt.released, false); assert.equal(live.owner()?.enabled, true, '仲裁不可达时旧授权仍留本地但已停接/禁发');
  assert.equal(loadHaState(phoneData).state, 'HANDING_BACK');
  assert.equal(live.gateway(0, 0, w.clock.t).authorized, false);
  assert.equal(w.core.snapshot().current.node, 'x21a'); assert.equal(w.core.snapshot().currentReleased, false);
  const pc = loadHaState(w.pcData);
  assert.equal(pc.state, 'HANDING_BACK'); assert.equal(pc.owner, 'x21a'); assert.equal(pc.epoch, 2);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
  assert.equal(JSON.parse(readFileSync(join(w.pcData, '.qqbot', 'ha-arbiter-grant.json'), 'utf8')).invalidated, true, '主机旧授权文件已失效，未写入新授权');
  w.net.online = true;
  const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
  assert.equal(second.ok, true, JSON.stringify({ stage: second.stage, reason: second.reason }));
  assert.equal(second.request.requestId, first.request.requestId);
  assert.equal(second.grant.epoch, 3);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
});

await ok('D7 副机已释放但主机 claim 时仲裁不可达：主机保持 HANDING_BACK 无授权；恢复后凭缓存回执 claim 成功', async () => {
  const { w, held } = await takeoverWorld();
  const rig = makeRig(w);
  const st = toHandingBack(w, held);
  const releaseThenFailNet = sendViaPhone(rig, async (req) => {
    const r = await live.handleHandbackRequest({ kind: 'handback', body: JSON.stringify(req) }, rig.hooks);
    assert.equal(r.accepted, true);
    w.net.online = false; // 回执已生成，但主机 claim 时仲裁不可达
    return { ok: true, receipts: [r.receipt] };
  });
  const first = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held), sendHandback: releaseThenFailNet });
  assert.equal(first.ok, false); assert.equal(first.stage, 'claim');
  assert.equal(live.owner()?.enabled, false);
  assert.equal(w.core.snapshot().currentReleased, true); assert.equal(w.core.snapshot().current.node, 'x21a'); assert.equal(w.core.snapshot().epoch, 2);
  const mid = loadHaState(w.pcData);
  assert.equal(mid.state, 'HANDING_BACK'); assert.equal(mid.owner, 'x21a'); assert.equal(mid.epoch, 2);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED|ARBITER/);
  assert.equal(JSON.parse(readFileSync(join(w.pcData, '.qqbot', 'ha-arbiter-grant.json'), 'utf8')).invalidated, true, '主机没有可用新授权文件');
  assert.equal(readHandbackRecord(w.pcData).released, true, '主机已记录回执已核验');
  w.net.online = true;
  const second = await attemptArbiterHandback({ ...attemptArgs(w, rig, st, held) });
  assert.equal(second.ok, true, JSON.stringify({ stage: second.stage, reason: second.reason }));
  assert.equal(second.request.requestId, first.request.requestId);
  assert.equal(second.grant.epoch, 3); assert.equal(second.state.state, 'ACTIVE');
  assert.equal(rig.stopped, 1, '重试不应再次停网关/释放');
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
});

await ok('D8 claim 成功但主机落盘前中断：磁盘仍 HANDING_BACK 且不抢发；重启恢复凭已存 grant/缓存回执完成交还', async () => {
  const { w, held } = await takeoverWorld();
  const rig = makeRig(w);
  const st = toHandingBack(w, held);
  const crashed = await attemptArbiterHandback({
    ...attemptArgs(w, rig, st, held),
    saveState: () => { throw Error('simulated-crash-before-state-commit'); },
  });
  assert.equal(crashed.ok, false); assert.equal(crashed.stage, 'save');
  assert.equal(crashed.grant.epoch, 3);
  // 磁盘上的业务权仍是 HANDING_BACK/owner=副机，主机即使本地已有新 grant 也不得凭它抢发。
  const disk = loadHaState(w.pcData);
  assert.equal(disk.state, 'HANDING_BACK'); assert.equal(disk.owner, 'x21a'); assert.equal(disk.epoch, 2);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED|ARBITER_GRANT_MISMATCH/);
  // 交还中仲裁暂时不可达：保留 HANDING_BACK 与旧 grant 绑定，不能清掉 pending 请求的核对依据
  const unreachable = applyPrimaryArbiterResult(disk, { status: 'unreachable', reason: 'net' }, w.cfg);
  assert.equal(unreachable.state, 'HANDING_BACK'); assert.equal(unreachable.owner, 'x21a'); assert.equal(unreachable.epoch, 2);
  assert.equal(unreachable.arbiter.grantId, held.grantId);
  // 重启后仲裁客户端读到本地新 grant 返回 valid/granted；apply 不得破坏 HANDING_BACK/旧 epoch/旧 grantId 绑定
  const valid = await w.pcClient.tick();
  assert.equal(valid.granted, true); assert.equal(valid.grant.epoch, 3); assert.equal(valid.grant.node, 'pc');
  const recovered = w.applyPc(valid);
  assert.equal(recovered.state, 'HANDING_BACK'); assert.equal(recovered.owner, 'x21a'); assert.equal(recovered.epoch, 2);
  assert.equal(recovered.arbiter.grantId, held.grantId, '交还完成前保持副机旧 grant 绑定');
  assert.equal(readHandbackRecord(w.pcData).released, true);
  // 完成流程：再次取缓存回执（副机不再重复副作用）→ 最后增量复核 → 再次校验已 claim 的新 grant → HANDBACK_COMPLETE
  const done = await attemptArbiterHandback({ ...attemptArgs(w, rig, recovered, valid) });
  assert.equal(done.ok, true, JSON.stringify({ stage: done.stage, reason: done.reason }));
  assert.equal(done.grant.epoch, 3); assert.equal(done.state.state, 'ACTIVE'); assert.equal(done.state.owner, 'pc');
  assert.equal(rig.stopped, 1); assert.equal(rig.releaseCalls, 1);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
});

await ok('D9 双工日志接受 handback 事件且重复帧幂等：请求/回执可经持久双工通道往返，不依赖主机接口', async () => {
  const { openDuplexJournal, exchangeDuplex, outgoingPage, confirmPage, headOf } = await import('./dsh-duplex-core.mjs');
  const { w } = await takeoverWorld();
  const rig = makeRig(w);
  const pcDb = openDuplexJournal(join(w.pcData, 'duplex.sqlite'));
  const phDb = openDuplexJournal(join(phoneRoot, 'duplex.sqlite'));
  try {
    const grant = JSON.parse(readFileSync(join(phoneData, '.qqbot', 'ha-arbiter-grant.json'), 'utf8'));
    const req = issueHandbackRequest({ deployment: 'muu', primary: 'pc', standby: 'x21a', epoch: 2, grantId: grant.grantId, now: w.clock.t, ttlMs: 60000, privateKeyPem: w.pcCfg.privateKeyPem });
    // PC 双工日志追加 handback 事件并发出首帧
    phDb.exec('CREATE TABLE IF NOT EXISTS events(src TEXT,seq INTEGER,kind TEXT,body TEXT,PRIMARY KEY(src,seq))');
    // 用 exchangeDuplex 同一路径写入 PC 侧：先通过一个空手机帧拿到 PC 接受事件？直接调用 appendEvent 等价
    const { appendEvent } = await import('./dsh-duplex-core.mjs');
    appendEvent(pcDb, 'pc', headOf(pcDb, 'pc') + 1, 'handback', JSON.stringify(req));
    const frame = { v: 1, deployment: 'muu', node: 'pc', peer: 'x21a', ack: 0, events: outgoingPage(pcDb, 'pc', 'x21a') };
    assert.equal(frame.events.length, 1); assert.equal(frame.events[0].kind, 'handback');
    // 手机端 duplexExchange 接收并持久化，重复帧不重复 accept
    let accepted = 0;
    const got = exchangeDuplex(phDb, frame, { deployment: 'muu', node: 'x21a', peer: 'pc' }, () => ({}), () => { accepted++; });
    assert.equal(accepted, 1); assert.equal(got.events.length, 0);
    const dup = exchangeDuplex(phDb, frame, { deployment: 'muu', node: 'x21a', peer: 'pc' }, () => ({}), () => { accepted++; });
    assert.equal(accepted, 1, '重复帧不得重复触发业务'); assert.equal(dup.ack, 1);
    // 处理事件并回传回执；PC 端 exchangeDuplex 接收 phone 帧
    const r = await live.handleHandbackRequest({ kind: 'handback', body: frame.events[0].body }, rig.hooks);
    assert.equal(r.accepted, true);
    const hb = r.receipt;
    const phoneFrame = { v: 1, deployment: 'muu', node: 'x21a', peer: 'pc', ack: got.ack, events: [{ seq: 1, kind: 'handback', body: JSON.stringify(hb) }], handbacks: [hb] };
    let pcAccepted = [];
    const pcReply = exchangeDuplex(pcDb, phoneFrame, { deployment: 'muu', node: 'pc', peer: 'x21a' }, () => ({}), (e) => { pcAccepted.push(e); });
    assert.equal(pcAccepted.length, 1); assert.equal(pcAccepted[0].kind, 'handback');
    assert.equal(verifyHandbackReceipt(JSON.parse(pcAccepted[0].body), req, { publicKeyPem: w.pcCfg.peerPublicKeyPem, now: w.clock.t }).ok, true);
    confirmPage(pcDb, 'pc', 'x21a', phoneFrame.ack);
    assert.equal(pcReply.events.length, 0);
  } finally { pcDb.close(); phDb.close(); }
});

await ok('D10 守护恢复步骤自动循环：追平未净只追平不交还 → 观察期未到只等待 → 达标后同一入口自动请求、验回执、claim 新 epoch 并 ACTIVE；仲裁不可达不交还', async () => {
  const { w, held } = await takeoverWorld({ stableMs: 1000 });
  const rig = makeRig(w);
  let state = loadHaState(w.pcData);
  assert.equal(state.state, 'RECOVERING'); assert.equal(state.owner, 'x21a');
  let syncCalls = 0, sendCalls = 0, claimCalls = 0;
  let mode = 'dirty';
  const fakeSync = async () => {
    syncCalls++;
    if (mode === 'dirty') return { ok: true, pair: { ok: true, local: 5, ack: 5 }, morePhone: true, morePc: false,
      receipts: { conflicting: 0, needsReview: 0, phoneOnly: 0, expiredPhoneAck: 0 } };
    return cleanTail();
  };
  const baseOpts = () => ({
    cfg: w.cfg, state, dataRoot: w.pcData, arbiterResult: held, duplexOk: true, now: w.clock.t,
    sync: fakeSync,
    sendHandback: async (req, ctx) => { sendCalls++; return await sendViaPhone(rig)(req, ctx); },
    claimArbiter: async () => { claimCalls++; return await w.pcClient.tick(); },
    tailSync: fakeSync,
  });
  // 第 1 轮：追平仍有更多手机增量 → 只更新 sync.pending，不发交还请求
  const r1 = await arbiterRecoveryStep(baseOpts());
  assert.equal(r1.action, 'catchup'); assert.equal(r1.reason, 'CATCHUP_PENDING'); assert.ok(r1.pending > 0);
  state = saveHaState(w.pcData, r1.state);
  assert.equal(sendCalls, 0); assert.equal(claimCalls, 0); assert.equal(rig.stopped, 0);
  assert.equal(state.state, 'RECOVERING'); assert.equal(live.owner()?.enabled, true);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
  // 第 2 轮：已追平但稳定观察期未到 → 只等待，不发交还请求
  mode = 'clean';
  const r2 = await arbiterRecoveryStep(baseOpts());
  assert.equal(r2.action, 'observing'); assert.equal(r2.reason, 'OBSERVATION_PENDING');
  state = saveHaState(w.pcData, r2.state);
  assert.equal(state.sync.pending, 0); assert.equal(sendCalls, 0); assert.equal(claimCalls, 0); assert.equal(rig.stopped, 0);
  assert.equal(live.owner()?.enabled, true); assert.equal(w.core.snapshot().current.node, 'x21a');
  // 第 3 轮：观察期已满，但仲裁不可达的旧结果 → 不交还
  w.clock.t += 1001;
  const rNet = await arbiterRecoveryStep({ ...baseOpts(), arbiterResult: { ...held, status: 'unreachable' } });
  assert.equal(rNet.action, 'none'); assert.equal(rNet.reason, 'ARBITER_NOT_HOLDING_CURRENT_GRANT');
  assert.equal(sendCalls, 0); assert.equal(rig.stopped, 0); assert.equal(live.owner()?.enabled, true);
  // 第 4 轮：达标 → 自动交还完成（catchup + tail 两次同步；一次请求；claim 新 epoch3）
  const before = syncCalls;
  const r3 = await arbiterRecoveryStep(baseOpts());
  assert.equal(r3.action, 'complete', JSON.stringify({ action: r3.action, stage: r3.stage, reason: r3.reason }));
  assert.equal(syncCalls - before, 2, '必须先追平再做交还后最后增量复核');
  assert.equal(sendCalls, 1); assert.equal(claimCalls, 1);
  assert.equal(rig.stopped, 1); assert.equal(rig.releaseCalls, 1);
  assert.equal(r3.state.state, 'ACTIVE'); assert.equal(r3.state.owner, 'pc'); assert.equal(r3.state.epoch, 3);
  assert.equal(r3.handback.grant.epoch, 3);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
});

await ok('D11 副机真实工作账本核对：在途队列 active+preparing 计入、pending 中 waiting/review 计未决写、损坏账本保守阻止自动交还', async () => {
  resetPhone();
  const dbPath = join(phoneData, '.qqbot', 'catchup-' + ACCOUNT.slice(0, 24) + '.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE pending(scope TEXT,peer TEXT,id TEXT,state TEXT,ts INTEGER)');
  const ins = db.prepare('INSERT INTO pending(scope,peer,id,state,ts) VALUES(?,?,?,?,?)');
  ins.run('group', 'g1', 'm1', 'ack', 1);
  ins.run('group', 'g1', 'm2', 'waiting', 2);
  ins.run('c2c', 'u1', 'm3', 'review', 3);
  ins.run('c2c', 'u1', 'm4', 'silent', 4);
  db.close();
  let w = live.phoneWorkState({ dataRoot: phoneData, appId: APP_ID, queue: { active: 2, preparing: 1, pending: 9, waiting: 4 } });
  assert.equal(w.inFlight, 3); assert.equal(w.pendingWrites, 0); assert.equal(w.unresolvedWrites, 2);
  w = live.phoneWorkState({ dataRoot: phoneData, appId: APP_ID, queue: null });
  assert.equal(w.inFlight, 0); assert.equal(w.unresolvedWrites, 2);
  // 清掉未决状态后为 0；损坏账本读不出来时保守返回 >=1
  const db2 = new DatabaseSync(dbPath);
  db2.exec("UPDATE pending SET state='ack' WHERE state IN ('waiting','review')");
  db2.close();
  assert.equal(live.phoneWorkState({ dataRoot: phoneData, appId: APP_ID, queue: null }).unresolvedWrites, 0);
  writeFileSync(dbPath, 'not-a-sqlite-db');
  assert.ok(live.phoneWorkState({ dataRoot: phoneData, appId: APP_ID, queue: null }).unresolvedWrites >= 1);
  rmSync(dbPath, { force: true });
  assert.equal(live.phoneWorkState({ dataRoot: phoneData, appId: APP_ID, queue: null }).unresolvedWrites, 0);
});

await ok('D12 副机旧租约过期后主机直接 claim 到高 epoch：先隔离禁发；双工不可达/追平未净/副机仍授权/缺状态/在途/未决写未清均不启用，确认失权并清零后过观察期才 ACTIVE', async () => {
  const { w, x2, g3, st } = await directSkipWorld();
  assert.equal(g3.grant.epoch, 3); assert.equal(st.owner, 'pc'); assert.equal(st.epoch, 3);
  assert.equal(st.grantId, g3.grant.grantId);
  // 关键缺口修复：拿到全新 grant 也不得 ACTIVE；持久门控立即写盘并禁发。
  assert.equal(st.state, 'RECOVERING'); assert.equal(st.recoveryGate.active, true);
  assert.equal(st.recoveryGate.reason, 'HIGHER_EPOCH_OR_NEW_GRANT');
  assert.ok(Number.isFinite(Date.parse(st.recoveryDetectedAt || '')));
  assert.equal(st.primaryGrantActivated, null);
  const disk = loadHaState(w.pcData);
  assert.equal(disk.state, 'RECOVERING'); assert.equal(disk.recoveryGate.active, true); assert.equal(disk.owner, 'pc'); assert.equal(disk.epoch, 3);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /PRIMARY_RECOVERY_GATE|HA_SEND_DENIED/);
  // 模拟主机在恢复核对期间重启/后台 tick 复读同一新 grant：持久门控仍在，绝不退回 ACTIVE。
  const reloaded = w.applyPc(g3);
  assert.equal(reloaded.state, 'RECOVERING'); assert.equal(reloaded.recoveryGate.active, true); assert.equal(reloaded.recoveryGate.detectedAt, st.recoveryGate.detectedAt);
  assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /PRIMARY_RECOVERY_GATE|HA_SEND_DENIED/);

  const base = (over = {}) => ({
    cfg: w.cfg, state: loadHaState(w.pcData), dataRoot: w.pcData, arbiterResult: g3,
    duplexOk: true, now: w.clock.t, sync: async () => ({ ...cleanTail(), phone: phoneSnapshot(w, { phase: 'idle' }) }),
    ...over,
  });
  const run = async (over = {}) => {
    const r = await primaryRecoveryStep(base(over));
    if (r.action !== 'complete' && r.action !== 'state-changed') saveHaState(w.pcData, r.state);
    return r;
  };
  const stillBarred = () => {
    const s = loadHaState(w.pcData);
    assert.equal(s.owner, 'pc'); assert.equal(s.epoch, 3); assert.equal(s.recoveryGate.active, true);
    assert.ok(['RECOVERING', 'FENCED', 'CONFLICT'].includes(s.state), '意外状态 ' + s.state);
    assert.throws(() => assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
  };
  // 1) 双工不可达：不联网同步、不启用
  let syncCalls = 0;
  let r = await run({ duplexOk: false, sync: async () => { syncCalls++; return { ...cleanTail(), phone: phoneSnapshot(w) }; } });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'DUPLEX_UNREACHABLE'); assert.equal(syncCalls, 0); stillBarred();
  // 2) 同步抛错/未净/回执需人工核对：只追平，不启用
  r = await run({ sync: async () => { throw Error('phone-unreachable'); } });
  assert.equal(r.action, 'catchup'); assert.equal(r.reason, 'SYNC_FAILED:phone-unreachable'); assert.ok(r.pending > 0); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), morePhone: true, phone: phoneSnapshot(w) }) });
  assert.equal(r.action, 'catchup'); assert.equal(r.reason, 'CATCHUP_PENDING'); assert.ok(r.pending > 0);
  assert.equal(loadHaState(w.pcData).sync.pending, 1); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), receipts: { conflicting: 0, needsReview: 2, phoneOnly: 0, expiredPhoneAck: 0 }, phone: phoneSnapshot(w) }) });
  assert.equal(r.action, 'catchup'); assert.ok(r.pending > 0); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), historyError: 'archive-timeout', phone: phoneSnapshot(w) }) });
  assert.equal(r.action, 'catchup'); assert.ok(r.pending > 0); stillBarred();
  // 3) 仲裁结果不是主机当前有效 grant（旧结果/held/缺 grant）：不启用
  r = await run({ arbiterResult: { status: 'held', owner: 'x21a', epoch: 2 } });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'ARBITER_NOT_HOLDING_PRIMARY_GRANT'); stillBarred();
  // 4) 副机状态缺失/仍有授权/缺工作账本/在途/未决写：全部拒绝启用
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...phoneSnapshot(w), phase: '' } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_PHASE_MISSING'); stillBarred();
  const cleanPhone = phoneSnapshot(w);
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...cleanPhone, qq: { ...cleanPhone.qq, authorized: true } } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_STILL_AUTHORIZED'); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...cleanPhone, wx: { ...cleanPhone.wx, enabled: true, authorized: true } } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_WX_STILL_AUTHORIZED'); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...cleanPhone, wx: { ...cleanPhone.wx, inFlight: 1 } } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_WX_WORK_PENDING'); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...cleanPhone, work: { ...cleanPhone.work, unresolvedWrites: 2 } } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_UNRESOLVED_WRITES'); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), phone: phoneSnapshot(w, { queue: { active: 1, preparing: 1, pending: 0, waiting: 0 } }) }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_WORK_PENDING'); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...cleanPhone, work: { inFlight: 0, pendingWrites: 3, unresolvedWrites: 0 } } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_WORK_PENDING'); stillBarred();
  r = await run({ sync: async () => ({ ...cleanTail(), phone: { ...cleanPhone, work: null } }) });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_WORK_STATUS_MISSING'); stillBarred();
  r = await run({ sync: async () => cleanTail() });
  assert.equal(r.action, 'waiting'); assert.equal(r.reason, 'PHONE_STATUS_MISSING'); stillBarred();
  // 副机在主机新 epoch3 之后才自行发现旧 epoch2 过期并 fence/停网关；仍未过稳定观察期 → 只等待
  const xf = await w.xClient.tick();
  assert.equal(xf.status, 'expired'); assert.equal(xf.fenced, true); assert.equal(xf.granted, false);
  live.fenceArbiterGrant('LEASE_EXPIRED');
  const realPhone = phoneSnapshot(w, { phase: 'idle' });
  assert.equal(realPhone.qq.epoch, 2); assert.equal(realPhone.qq.enabled, false); assert.equal(realPhone.qq.authorized, false); assert.equal(realPhone.qq.online, false);
  assert.equal(phoneRecoveryProof(realPhone, g3.grant).ok, true);
  // 副机显式交还后已回到 standby（DSH WEB 子进程 phase=ready，但 QQ 网关 disabled/未授权）也可作为已失权证据。
  const standbyReady = { ...realPhone, phase: 'ready' };
  assert.equal(phoneRecoveryProof(standbyReady, g3.grant).ok, true);
  const detectedAt = new Date(w.clock.t).toISOString();
  let cur = loadHaState(w.pcData);
  cur = saveHaState(w.pcData, { ...cur, recoveryDetectedAt: detectedAt, recoveryGate: { ...cur.recoveryGate, detectedAt } });
  const cfgObs = { ...w.cfg, stableMs: 1000 };
  r = await run({ cfg: cfgObs, sync: async () => ({ ...cleanTail(), phone: standbyReady }) });
  assert.equal(r.action, 'observing'); assert.equal(r.reason, 'OBSERVATION_PENDING'); stillBarred();
  // 观察期满足 + 数据追平 + 副机真实已停/失权/无未决写 → 只在这里恢复 ACTIVE
  w.clock.t += 1001;
  r = await run({ cfg: cfgObs, sync: async () => ({ ...cleanTail(), phone: standbyReady }) });
  assert.equal(r.action, 'complete', JSON.stringify({ action: r.action, reason: r.reason }));
  assert.equal(r.state.state, 'ACTIVE'); assert.equal(r.state.owner, 'pc'); assert.equal(r.state.epoch, 3);
  assert.equal(r.state.recoveryGate.active, false); assert.equal(r.state.recoveryGate.reason, 'PRIMARY_RECOVERY_CONFIRMED');
  assert.equal(r.state.primaryGrantActivated.epoch, 3); assert.equal(r.state.primaryGrantActivated.grantId, g3.grant.grantId);
  assert.equal(r.state.recoveryDetectedAt, '');
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  assert.throws(() => assertCanSend({ dataRoot: phoneData, node: 'x21a', deployment: 'muu', appId: APP_ID, now: w.clock.t }), /HA_SEND_DENIED/);
  // 同一已确认 grant 的后台 tick 复读/续租不再误触发隔离，也不会重复要求副机 status。
  const again = w.applyPc(g3);
  assert.equal(again.state, 'ACTIVE'); assert.equal(again.recoveryGate.active, false);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  const after = await run({ sync: async () => { throw Error('should-not-run'); } });
  assert.equal(after.action, 'waiting'); assert.equal(after.reason, 'NO_PRIMARY_RECOVERY_GATE');
});

await ok('D13 初次部署不误伤：仲裁首授权 epoch1 且无副机/恢复历史，无需等副机同步即可立即 ACTIVE；正常续租保持 ACTIVE', async () => {
  const w = await makeWorld();
  assert.equal(w.core.snapshot().current, null);
  const r1 = await w.pcClient.tick();
  assert.equal(r1.status, 'granted'); assert.equal(r1.grant.node, 'pc'); assert.equal(r1.grant.epoch, 1);
  const st = w.applyPc(r1);
  assert.equal(st.state, 'ACTIVE'); assert.equal(st.owner, 'pc'); assert.equal(st.epoch, 1);
  assert.equal(st.recoveryGate.active, false); assert.equal(st.recoveryGate.reason, 'INITIAL_DEPLOYMENT');
  assert.equal(st.recoveryDetectedAt, ''); assert.equal(st.primaryGrantActivated.epoch, 1);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 正常有效 grant 复读/续租：同一 epoch+grantId，不得被新恢复门锁死。
  const again = await w.pcClient.tick();
  assert.equal(again.granted, true); assert.equal(again.grant.epoch, 1); assert.equal(again.grant.grantId, r1.grant.grantId);
  const st2 = w.applyPc(again);
  assert.equal(st2.state, 'ACTIVE'); assert.equal(st2.recoveryGate.active, false);
  assertCanSend({ dataRoot: w.pcData, node: 'pc', deployment: 'muu', appId: APP_ID, now: w.clock.t });
  // 升级前遗留的正常持权状态（无新字段，同一 grant 有效）同样不误伤。
  const legacy = { ...defaultHaState({ node: 'pc' }), owner: 'pc', state: 'ACTIVE', epoch: 7, grantId: r1.grant.grantId, leaseExpiresAt: r1.grant.leaseExpiresAt };
  const lg = applyPrimaryArbiterResult(legacy, { status: 'valid', granted: true, grant: { ...r1.grant, epoch: 7 } }, { node: 'pc', peer: 'x21a' });
  assert.equal(lg.state, 'ACTIVE'); assert.equal(lg.recoveryGate.active, false); assert.equal(lg.epoch, 7);
});

await ok('D14 持久证据判定：曾见 owner=standby / recoveryDetectedAt / 历史代次或跳代新 grant 均进恢复门；同 grant 续租、旧版持权、首次启用直通', async () => {
  const cfg = { node: 'pc', peer: 'x21a' };
  const mkGrant = (epoch, grantId) => ({ node: 'pc', epoch, grantId, leaseExpiresAt: 1_900_100_000_000 });
  const base = () => ({ ...defaultHaState({ node: 'pc' }), owner: 'pc', state: 'ACTIVE', epoch: 3, grantId: 'g3', primaryGrantActivated: { epoch: 3, grantId: 'g3', at: '' } });
  // (a) 正常同一已启用 grant 复读/续租：直通
  let s = applyPrimaryArbiterResult(base(), { status: 'renewed', granted: true, grant: mkGrant(3, 'g3') }, cfg);
  assert.equal(s.state, 'ACTIVE'); assert.equal(s.recoveryGate.active, false);
  // (b) 曾见副机 owner：即使旧 epoch 是 0，拿到的首个 grant 也视为恢复接管场景
  s = applyPrimaryArbiterResult({ ...defaultHaState({ node: 'pc' }), owner: 'x21a', state: 'RECOVERING' }, { status: 'granted', granted: true, grant: mkGrant(2, 'g2') }, cfg);
  assert.equal(s.state, 'RECOVERING'); assert.equal(s.recoveryGate.active, true); assert.equal(s.recoveryGate.reason, 'STANDBY_OWNER');
  assert.ok(Number.isFinite(Date.parse(s.standbyOwnershipSeenAt || ''))); assert.equal(s.primaryGrantActivated, null);
  // (c) 持久 recoveryDetectedAt 仍在：即使 owner 字段看似主机，新 grant 仍进恢复门
  s = applyPrimaryArbiterResult({ ...base(), recoveryDetectedAt: '2026-01-01T00:00:00.000Z' }, { status: 'granted', granted: true, grant: mkGrant(4, 'g4') }, cfg);
  assert.equal(s.state, 'RECOVERING'); assert.equal(s.recoveryGate.active, true); assert.equal(s.recoveryGate.reason, 'NEW_PRIMARY_GRANT_AFTER_LEASE_OR_LOSS');
  // (d) 历史代次新 claim（同一主机租约过期后重新领取 epoch4）：同样先隔离
  s = applyPrimaryArbiterResult(base(), { status: 'granted', granted: true, grant: mkGrant(4, 'g4') }, cfg);
  assert.equal(s.state, 'RECOVERING'); assert.equal(s.recoveryGate.active, true); assert.equal(s.recoveryGate.previousEpoch, 3);
  // (e) 仲裁代次跳跃（本地 epoch1，直接新 grant epoch3，无 standbySeen）：更高 epoch 证据
  s = applyPrimaryArbiterResult({ ...base(), epoch: 1, grantId: 'g1' }, { status: 'granted', granted: true, grant: mkGrant(3, 'g3x') }, cfg);
  assert.equal(s.state, 'RECOVERING'); assert.equal(s.recoveryGate.active, true); assert.equal(s.recoveryGate.reason, 'HIGHER_EPOCH_OR_NEW_GRANT');
  // (f) 旧版正常持权状态（无 primaryGrantActivated/recoveryGate，同一 grant 有效）：直通且补写已启用标记
  const legacy = { ...defaultHaState({ node: 'pc' }), owner: 'pc', state: 'ACTIVE', epoch: 5, grantId: 'g5' };
  s = applyPrimaryArbiterResult(legacy, { status: 'valid', granted: true, grant: mkGrant(5, 'g5') }, cfg);
  assert.equal(s.state, 'ACTIVE'); assert.equal(s.recoveryGate.active, false); assert.equal(s.primaryGrantActivated.epoch, 5);
  // (g) 恢复等待期间被维护暂停：新 grant 仍记录门控；RESUME 只能回到 RECOVERING，发信闸门继续拒绝
  s = applyPrimaryArbiterResult({ ...base(), pause: 'pause-all', state: 'FENCED' }, { status: 'granted', granted: true, grant: mkGrant(4, 'g4') }, cfg);
  assert.equal(s.state, 'FENCED'); assert.equal(s.recoveryGate.active, true);
  s = transition(s, 'RESUME', { deployment: 'muu', primary: 'pc' });
  assert.equal(s.state, 'RECOVERING'); assert.equal(s.recoveryGate.active, true);
  assert.equal((await import('../dist/features/ha-authority.js')).isSendAllowed(s, 'pc', 1_900_000_000_001).ok, false);
});

console.log(`\n自动交还隔离回归结果：通过 ${pass} 项，失败 ${fail} 项`);
if (fail) { for (const f of failures) console.log('FAILED:', f); process.exitCode = 1; }
