/**
 * selftest-ha-recovery.mjs — 主副机恢复执行权协调（纯隔离，不碰真实服务/设备）
 *
 * 覆盖：
 *  1. 同一故障重复请求去重；不同故障忙；同一 requestId 幂等
 *  2. fencing：旧执行者恢复后不能再 claim/finish，不能清掉新执行者
 *  3. 租约过期 → 自动释放；预算/冷却：失败后允许有限再试，达到上限进入预算耗尽，窗口过后恢复
 *  4. 用户主动停止（stoppedByUser）后不自动恢复；只有显式重新启用才解除
 *  5. 真实就绪判定：只有 PID 不算；必须新鲜网关心跳 + 在线
 *  6. 备用路径（assist）必须带有效授权；授权过期拒绝；本地路径不受影响
 *  7. 账本跨进程互斥锁：活锁 → 忙；陈旧锁可回收；持久化读写
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  defaultRecoveryLedger, loadRecoveryLedger, saveRecoveryLedger, withRecoveryLedger,
  planRecovery, claimExecution, renewExecution, finishRecovery, verifyReadiness,
  setRecoveryEnabled, recoverySummary, faultKeyOf, recoveryLedgerPath, RecoveryError,
} from '../dist/features/ha-recovery.js';

const roots = [];
const newRoot = () => { const d = mkdtempSync(join(tmpdir(), 'ha-recovery-')); roots.push(d); return d; };
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.error(`  ✗ ${name}: ${e.stack || e.message}`); }
}
const FAULT = 'gateway-deadbeef';
const t0 = 1_800_000_000_000;

ok('同一故障重复请求去重；不同故障忙；未处理可执行', () => {
  const l = defaultRecoveryLedger();
  const a = planRecovery(l, { faultKey: FAULT, now: t0 });
  assert.equal(a.action, 'execute'); assert.equal(a.op.attempt, 1); assert.equal(l.fence, 1);
  assert.equal(claimExecution(l, { opId: a.op.id, fence: a.fence, now: t0 + 1000 }).ok, true);
  const again = planRecovery(l, { faultKey: FAULT, now: t0 + 2000 });
  assert.equal(again.action, 'dedupe'); assert.equal(again.op.id, a.op.id);
  assert.equal(again.fence, undefined, '去重不得发放新的执行权');
  const other = planRecovery(l, { faultKey: 'other-fault', now: t0 + 3000 });
  assert.equal(other.action, 'busy');
  assert.equal(l.fence, 1, '被拒绝的请求不得推进 fence');
});

ok('同一 requestId 幂等：执行中去重，成功后仍去重；不同请求在成功后短时间内 already_recovered', () => {
  const l = defaultRecoveryLedger();
  const a = planRecovery(l, { faultKey: FAULT, requestId: 'req-1', now: t0 });
  assert.equal(a.action, 'execute');
  assert.equal(planRecovery(l, { faultKey: FAULT, requestId: 'req-1', now: t0 + 500 }).action, 'dedupe');
  assert.equal(finishRecovery(l, { opId: a.op.id, fence: a.fence, ok: true, now: t0 + 1000, evidence: { ready: true } }).ok, true);
  const dup = planRecovery(l, { faultKey: FAULT, requestId: 'req-1', now: t0 + 2000 });
  assert.equal(dup.action, 'dedupe'); assert.match(dup.reason, /已恢复成功|已受理/);
  const other = planRecovery(l, { faultKey: FAULT, requestId: 'req-2', now: t0 + 3000 });
  assert.equal(other.action, 'already_recovered');
});

ok('fencing：旧执行者在被接管/换人后不能 claim，也不能 finish 清掉新执行者', () => {
  const l = defaultRecoveryLedger();
  const a = planRecovery(l, { faultKey: FAULT, executor: 'local', now: t0, leaseMs: 20_000 });
  assert.equal(claimExecution(l, { opId: a.op.id, fence: a.fence, executor: 'local', now: t0 + 1000 }).ok, true);
  assert.equal(claimExecution(l, { opId: a.op.id, fence: a.fence, executor: 'x21a', now: t0 + 1000 }).reason, 'NOT_EXECUTOR');
  // 租约过期后备用路径取得执行权
  const b = planRecovery(l, { faultKey: FAULT, executor: 'x21a', trigger: 'assist', authorization: { assist: true, node: 'x21a', expiresAt: t0 + 10 * 60_000 }, now: t0 + 25_000 });
  assert.equal(b.action, 'execute'); assert.ok(b.fence > a.fence);
  // 旧执行者“醒过来”再动作 → 必须被拒绝
  assert.equal(claimExecution(l, { opId: a.op.id, fence: a.fence, executor: 'local', now: t0 + 26_000 }).ok, false);
  const staleFinish = finishRecovery(l, { opId: a.op.id, fence: a.fence, executor: 'local', ok: true, now: t0 + 27_000 });
  assert.equal(staleFinish.ok, false); assert.equal(staleFinish.reason, 'STALE_FENCE');
  assert.equal(l.activeOp.id, b.op.id, '旧执行者不得清掉新执行者的 activeOp');
  assert.equal(claimExecution(l, { opId: b.op.id, fence: b.fence, executor: 'x21a', now: t0 + 28_000 }).ok, true);
  assert.equal(finishRecovery(l, { opId: b.op.id, fence: b.fence, executor: 'x21a', ok: true, now: t0 + 29_000 }).ok, true);
  assert.equal(l.activeOp, null);
});

ok('租约过期 → 自动释放并把旧操作标成 expired；续租可延长', () => {
  const l = defaultRecoveryLedger();
  const a = planRecovery(l, { faultKey: FAULT, now: t0, leaseMs: 20_000 });
  assert.equal(renewExecution(l, { opId: a.op.id, fence: a.fence, now: t0 + 15_000 }).ok, true);
  assert.equal(claimExecution(l, { opId: a.op.id, fence: a.fence, now: t0 + 25_000 }).ok, true, '续租后 t0+25s 仍在租约内');
  assert.equal(claimExecution(l, { opId: a.op.id, fence: a.fence, now: t0 + 200_000 }).reason, 'LEASE_EXPIRED');
  const b = planRecovery(l, { faultKey: FAULT, now: t0 + 200_000 });
  assert.equal(b.action, 'execute');
  assert.equal(l.ops.find((o) => o.id === a.op.id).status, 'expired');
  assert.equal(claimExecution(l, { opId: b.op.id, fence: b.fence, now: t0 + 200_500 }).ok, true);
});

ok('失败后冷却 → 到期允许下一次；窗口预算内最多 3 次，窗口过了恢复；冷却按次数退避', () => {
  const l = defaultRecoveryLedger();
  let now = t0;
  const tryOnce = (success, expectAction) => {
    const p = planRecovery(l, { faultKey: FAULT, now });
    assert.equal(p.action, expectAction, `at ${now - t0}ms expected ${expectAction} got ${p.action}`);
    if (p.action !== 'execute') return p;
    assert.equal(claimExecution(l, { opId: p.op.id, fence: p.fence, now }).ok, true);
    assert.equal(finishRecovery(l, { opId: p.op.id, fence: p.fence, ok: success, now: now + 1000, error: success ? undefined : 'restart failed' }).ok, true);
    now += 1000;
    return p;
  };
  tryOnce(false, 'execute');                    // 第 1 次失败 → 冷却 60s
  assert.equal(planRecovery(l, { faultKey: FAULT, now: now + 1000 }).action, 'cooldown');
  now += 61_000;
  tryOnce(false, 'execute');                    // 第 2 次失败 → 冷却 120s
  assert.equal(planRecovery(l, { faultKey: FAULT, now: now + 10_000 }).action, 'cooldown');
  now += 121_000;
  const p3 = tryOnce(false, 'execute');         // 第 3 次失败
  assert.equal(p3.attempt, 3);
  now += 241_000;                               // 冷却结束（240s）
  const exhausted = planRecovery(l, { faultKey: FAULT, now });
  assert.equal(exhausted.action, 'budget_exhausted', '30 分钟窗口内 3 次失败必须停下');
  assert.ok(exhausted.nextAllowedAt > now);
  // 窗口过后（最老一次尝试 + 30min）允许再试，且计数从窗口内重新算
  now = exhausted.nextAllowedAt + 1;
  const p4 = planRecovery(l, { faultKey: FAULT, now });
  assert.equal(p4.action, 'execute'); assert.equal(p4.attempt, 3, '最老一次滑出窗口后，窗口内只剩 2 次 → 下次是第 3 次尝试');
  assert.equal(finishRecovery(l, { opId: p4.op.id, fence: p4.fence, ok: true, now: now + 1000 }).ok, true);
});

ok('恢复成功后再失败的故障：成功后清空该故障的尝试计数与冷却', () => {
  const l = defaultRecoveryLedger();
  let now = t0;
  const a = planRecovery(l, { faultKey: FAULT, now }); finishRecovery(l, { opId: a.op.id, fence: a.fence, ok: false, now: now + 100, error: 'e1' });
  now += 61_000;
  const b = planRecovery(l, { faultKey: FAULT, now }); assert.equal(b.attempt, 2);
  finishRecovery(l, { opId: b.op.id, fence: b.fence, ok: true, now: now + 100 });
  const f = l.faults[FAULT];
  assert.equal(f.attempts.length, 0); assert.equal(f.cooldownUntil, 0);
  assert.equal(f.successAt, now + 100);
  // 成功后过了去重窗口（cooldownMs）后同一故障再发生，可以重新从 attempt=1 开始
  const c = planRecovery(l, { faultKey: FAULT, now: now + 100 + 61_000 });
  assert.equal(c.action, 'execute'); assert.equal(c.attempt, 1);
});

ok('用户主动停止后不自动恢复（本地/备用路径都 blocked）；显式重新启用才恢复', () => {
  const root = newRoot();
  setRecoveryEnabled(root, false, { reason: '维护者手动停止 QQ 服务', now: t0 });
  const l = loadRecoveryLedger(root);
  assert.equal(l.stoppedByUser, true);
  assert.equal(planRecovery(l, { faultKey: FAULT, now: t0 + 1000 }).action, 'stopped');
  assert.equal(planRecovery(l, { faultKey: FAULT, trigger: 'assist', executor: 'x21a', authorization: { assist: true, expiresAt: t0 + 1_000_000 }, now: t0 + 1000 }).action, 'stopped');
  assert.equal(recoverySummary(l, t0 + 1000).enabled, false);
  setRecoveryEnabled(root, true, { now: t0 + 5000 });
  const l2 = loadRecoveryLedger(root);
  assert.equal(l2.stoppedByUser, false);
  assert.equal(planRecovery(l2, { faultKey: FAULT, now: t0 + 6000 }).action, 'execute');
});

ok('备用路径（assist）必须带有效授权；过期/越权/缺少均拒绝；本地路径不需要', () => {
  const l = defaultRecoveryLedger();
  assert.equal(planRecovery(l, { faultKey: FAULT, trigger: 'assist', executor: 'x21a', now: t0 }).action, 'unauthorized');
  assert.equal(planRecovery(l, { faultKey: FAULT, trigger: 'assist', executor: 'x21a', authorization: { assist: true, expiresAt: t0 - 1 }, now: t0 }).action, 'unauthorized');
  assert.equal(planRecovery(l, { faultKey: FAULT, trigger: 'assist', executor: 'x21a', authorization: { assist: true, expiresAt: t0 + 60_000, node: 'other' }, now: t0 }).action, 'unauthorized');
  const good = planRecovery(l, { faultKey: FAULT, trigger: 'assist', executor: 'x21a', authorization: { assist: true, expiresAt: t0 + 60_000, node: 'x21a' }, now: t0 });
  assert.equal(good.action, 'execute'); assert.equal(good.op.executor, 'x21a'); assert.equal(good.op.trigger, 'assist');
  // 在途时本地守护也来抢：只能去重，不能并发执行
  assert.equal(planRecovery(l, { faultKey: FAULT, executor: 'local', now: t0 + 100 }).action, 'dedupe');
});

ok('真实就绪：只有 PID 不算；新鲜心跳 + 在线才算；陈旧/离线不算', () => {
  const now = t0;
  assert.equal(verifyReadiness({ pidAlive: true }, { now }).ready, false);
  assert.equal(verifyReadiness({ pidAlive: true, heartbeatAt: new Date(now - 2000).toISOString(), gatewayOnline: true, evidenceLevel: 'heartbeat' }, { now }).ready, true);
  assert.equal(verifyReadiness({ pidAlive: true, heartbeatAt: new Date(now - 60_000).toISOString(), gatewayOnline: true, evidenceLevel: 'heartbeat' }, { now }).ready, false);
  assert.equal(verifyReadiness({ pidAlive: true, heartbeatAt: new Date(now - 2000).toISOString(), gatewayOnline: false, evidenceLevel: 'heartbeat' }, { now }).ready, false);
  assert.equal(verifyReadiness({ pidAlive: true, heartbeatAt: new Date(now - 2000).toISOString(), gatewayOnline: true, evidenceLevel: 'event-only' }, { now }).ready, false);
  assert.equal(verifyReadiness({ pidAlive: false, heartbeatAt: new Date(now - 2000).toISOString(), gatewayOnline: true, evidenceLevel: 'heartbeat' }, { now }).ready, false);
});

ok('账本：原子落盘 + 跨进程锁（活锁 busy / 陈旧锁可回收）+ 摘要', () => {
  const root = newRoot();
  const out = withRecoveryLedger(root, (l) => { const p = planRecovery(l, { faultKey: FAULT, now: t0 }); return p; }, { now: t0 });
  assert.equal(out.action, 'execute');
  assert.equal(existsSync(recoveryLedgerPath(root)), true);
  const disk = loadRecoveryLedger(root);
  assert.equal(disk.activeOp.id, out.op.id);
  assert.equal(existsSync(recoveryLedgerPath(root).replace(/ha-recovery\.json$/, 'ha-recovery.lock')), false, '事务结束应释放锁');
  // 模拟另一个进程持有活锁
  const lock = recoveryLedgerPath(root).replace(/ha-recovery\.json$/, 'ha-recovery.lock');
  writeFileSync(lock, '{}');
  assert.throws(() => withRecoveryLedger(root, () => 1), (e) => e instanceof RecoveryError && e.code === 'RECOVERY_BUSY');
  // 陈旧锁（>15s）可回收
  const old = new Date(Date.now() - 60_000); utimesSync(lock, old, old);
  const out2 = withRecoveryLedger(root, (l) => planRecovery(l, { faultKey: FAULT, now: t0 + 5000 }));
  assert.equal(out2.action, 'dedupe');
  const sum = recoverySummary(loadRecoveryLedger(root), t0 + 6000);
  assert.equal(sum.active.faultKey, FAULT); assert.equal(sum.lastOp.status, 'running');
});

ok('faultKeyOf 按部署/节点/组件/范围隔离；不同范围互不去重', () => {
  const a = faultKeyOf({ deployment: 'muu', node: 'pc', component: 'gateway', scope: 'acct1' });
  const b = faultKeyOf({ deployment: 'muu', node: 'pc', component: 'gateway', scope: 'acct2' });
  const c = faultKeyOf({ deployment: 'xingxing', node: 'pc', component: 'gateway', scope: 'acct1' });
  assert.notEqual(a, b); assert.notEqual(a, c); assert.equal(a, faultKeyOf({ deployment: 'muu', node: 'pc', component: 'gateway', scope: 'acct1' }));
  assert.match(a, /^gateway-[0-9a-f]{12}$/);
  const l = defaultRecoveryLedger();
  assert.equal(planRecovery(l, { faultKey: a, now: t0 }).action, 'execute');
  assert.equal(planRecovery(l, { faultKey: b, now: t0 + 1 }).action, 'busy', '不同故障串行执行，不并发重启');
  assert.equal(planRecovery(l, { faultKey: c, now: t0 + 2 }).action, 'busy');
});

console.log('[守护恢复 tick：本地守护恢复 + 去重 + 预算 + 用户停止 + 未知证据]');
const { recoveryTick, gatewayProbe, recoveryConfigured } = await import('./ha-recovery-runtime.mjs');
async function oka(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.error(`  ✗ ${name}: ${e.stack || e.message}`); }
}
const fakeLog = { info() {}, error() {} };
function makeRecoveryFixture({ command, extra = {} } = {}) {
  const root = newRoot();
  mkdirSync(join(root, '.qqbot'), { recursive: true });
  // 预置一条“刚坏的”心跳：在线=false，但仍是心跳证据（能被判断为故障，不是未知）
  writeFileSync(join(root, '.qqbot', 'gateway-heartbeat.json'), JSON.stringify({ at: new Date(Date.now() - 1000).toISOString(), online: false, why: 'stop' }));
  const cfg = { deployment: 'muu', node: 'pc', confirmMs: 30_000, appId: 'app-test', recovery: { enabled: true, command, confirmMs: 0, pollMs: 10, readyTimeoutMs: 3000, verifyAgeMs: 15_000, ...extra } };
  const state = { appId: 'app-test', owner: 'pc', pause: 'none' };
  return { root, cfg, state };
}
function helperScript(dir) {
  // 计一次执行，并可选写一份新鲜在线心跳
  const p = join(dir, '_recover-helper.mjs');
  writeFileSync(p, [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    'const [counter, hb, mode] = process.argv.slice(2);',
    "appendFileSync(counter, 'x');",
    // 不写 pid：脚本进程马上退出，写进去会让“进程存活”检查误判；真实环境由常驻网关进程写心跳。",
    "if (mode === 'ok') writeFileSync(hb, JSON.stringify({ at: new Date().toISOString(), online: true, why: 'resumed' }));",
    "if (mode === 'fail') process.exit(3);",
  ].join('\n'));
  return p;
}
const cmdOf = (helper, counter, hb, mode) => `"${process.execPath}" "${helper}" "${counter}" "${hb}" "${mode}"`;
const countOf = (p) => { try { return readFileSync(p, 'utf8').length; } catch { return 0; } };

await oka('本地守护恢复成功：执行一次命令 → 等新鲜在线心跳 → 记为成功；随后 healthy', async () => {
  const tmp = newRoot(); const helper = helperScript(tmp); const counter = join(tmp, 'count.txt');
  const root = newRoot(); mkdirSync(join(root, '.qqbot'), { recursive: true });
  const hb = join(root, '.qqbot', 'gateway-heartbeat.json');
  writeFileSync(hb, JSON.stringify({ at: new Date(Date.now() - 1000).toISOString(), online: false }));
  const cfg = { deployment: 'muu', node: 'pc', appId: 'app-test', confirmMs: 30_000, recovery: { enabled: true, command: cmdOf(helper, counter, hb, 'ok'), confirmMs: 0, pollMs: 20, readyTimeoutMs: 4000, verifyAgeMs: 15_000 } };
  const r = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 60_000, dataRoot: root, log: fakeLog });
  assert.equal(r.action, 'recovered'); assert.equal(r.ok, true); assert.equal(r.readiness.ready, true);
  assert.equal(countOf(counter), 1);
  const led = loadRecoveryLedger(root);
  assert.equal(led.activeOp, null);
  assert.equal(led.ops[led.ops.length - 1].status, 'succeeded');
  assert.equal(led.faults[Object.keys(led.faults)[0]].successAt > 0, true);
  const again = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 0, dataRoot: root, log: fakeLog });
  assert.equal(again.action, 'healthy');
  assert.equal(countOf(counter), 1, '已恢复后不再执行命令');
});

await oka('并发重复请求只执行一次恢复命令（同一次恢复只有一个实际执行者）', async () => {
  const tmp = newRoot(); const helper = helperScript(tmp); const counter = join(tmp, 'count.txt');
  const root = newRoot(); mkdirSync(join(root, '.qqbot'), { recursive: true });
  const hb = join(root, '.qqbot', 'gateway-heartbeat.json');
  writeFileSync(hb, JSON.stringify({ at: new Date(Date.now() - 1000).toISOString(), online: false }));
  const cfg = { deployment: 'muu', node: 'pc', appId: 'app-test', confirmMs: 30_000, recovery: { enabled: true, command: cmdOf(helper, counter, hb, 'ok'), confirmMs: 0, pollMs: 20, readyTimeoutMs: 4000, verifyAgeMs: 15_000 } };
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 60_000, dataRoot: root, log: fakeLog })));
  const actions = [a.action, b.action, c.action].sort();
  assert.equal(countOf(counter), 1, '3 个并发重复请求只能执行 1 次恢复命令');
  assert.equal(actions.filter((x) => x === 'recovered').length, 1, '只有一个请求真正执行并成功');
  assert.ok(actions.filter((x) => x === 'dedupe').length >= 1, '其余请求被去重/已恢复挡住');
});

await oka('恢复命令失败：记为失败并进入冷却，重复请求不造成重启风暴；之后预算内才允许下一次', async () => {
  const tmp = newRoot(); const helper = helperScript(tmp); const counter = join(tmp, 'count.txt');
  const root = newRoot(); mkdirSync(join(root, '.qqbot'), { recursive: true });
  const hb = join(root, '.qqbot', 'gateway-heartbeat.json');
  writeFileSync(hb, JSON.stringify({ at: new Date().toISOString(), online: false }));
  const cfg = { deployment: 'muu', node: 'pc', appId: 'app-test', confirmMs: 30_000, recovery: { enabled: true, command: cmdOf(helper, counter, hb, 'fail'), confirmMs: 0, pollMs: 20, readyTimeoutMs: 200, verifyAgeMs: 60_000 } };
  const r1 = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 60_000, dataRoot: root, log: fakeLog });
  assert.equal(r1.action, 'failed'); assert.equal(countOf(counter), 1);
  const led = loadRecoveryLedger(root);
  const fk = Object.keys(led.faults)[0];
  assert.equal(led.faults[fk].cooldownUntil > Date.now(), true, '失败后必须进入冷却');
  const r2 = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 120_000, dataRoot: root, log: fakeLog });
  assert.equal(r2.action, 'cooldown'); assert.equal(countOf(counter), 1, '冷却期内重复请求不得再次执行命令');
  // 冷却过后（把 now 推进）允许下一次尝试
  const later = Date.now() + 120_000;
  const r3 = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 120_000, dataRoot: root, now: later, log: fakeLog });
  assert.equal(r3.action, 'failed'); assert.equal(countOf(counter), 2, '冷却结束、预算未耗尽时允许下一次恢复尝试');
});

await oka('用户主动停止后：即使网关离线也不执行恢复命令，直到显式重新启用', async () => {
  const tmp = newRoot(); const helper = helperScript(tmp); const counter = join(tmp, 'count.txt');
  const root = newRoot(); mkdirSync(join(root, '.qqbot'), { recursive: true });
  const hb = join(root, '.qqbot', 'gateway-heartbeat.json');
  writeFileSync(hb, JSON.stringify({ at: new Date(Date.now() - 1000).toISOString(), online: false }));
  setRecoveryEnabled(root, false, { reason: '维护者手动停止' });
  const cfg = { deployment: 'muu', node: 'pc', appId: 'app-test', confirmMs: 30_000, recovery: { enabled: true, command: cmdOf(helper, counter, hb, 'ok'), confirmMs: 0, pollMs: 20, readyTimeoutMs: 4000, verifyAgeMs: 15_000 } };
  const r = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 600_000, dataRoot: root, log: fakeLog });
  assert.equal(r.action, 'stopped'); assert.equal(countOf(counter), 0);
  setRecoveryEnabled(root, true, {});
  const r2 = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 600_000, dataRoot: root, log: fakeLog });
  assert.equal(r2.action, 'recovered'); assert.equal(countOf(counter), 1);
});

await oka('无法判断（从来没有网关心跳证据）→ unknown-evidence，不盲目重启；未启用恢复配置 → not-configured', async () => {
  const root = newRoot(); mkdirSync(join(root, '.qqbot'), { recursive: true });
  writeFileSync(join(root, '.qqbot', 'bot-status.json'), JSON.stringify({ at: new Date().toISOString(), online: false, why: 'x' }));
  const helper = helperScript(root); const counter = join(root, 'count.txt');
  const cfg = { deployment: 'muu', node: 'pc', appId: 'app-test', confirmMs: 30_000, recovery: { enabled: true, command: cmdOf(helper, counter, join(root, '.qqbot', 'gateway-heartbeat.json'), 'ok'), confirmMs: 0 } };
  const r = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 600_000, dataRoot: root, log: fakeLog });
  assert.equal(r.action, 'unknown-evidence'); assert.equal(countOf(counter), 0);
  const p = gatewayProbe(root);
  assert.equal(p.evidenceLevel, 'event-only'); assert.equal(p.gatewayOnline, false);
  const off = await recoveryTick({ cfg: { ...cfg, recovery: {} }, state: { appId: 'app-test' }, downMs: 600_000, dataRoot: root, log: fakeLog });
  assert.equal(off.action, 'not-configured');
});

await oka('已启用但 recovery.command 为空/空白 → unconfigured：不申请执行权、不写失败冷却、不消耗预算', async () => {
  const root = newRoot();
  const now = Date.now();
  const cfg = { deployment: 'muu', node: 'pc', appId: 'app-test', confirmMs: 0,
    recovery: { enabled: true, command: '   ', commandTimeoutMs: 100, readyTimeoutMs: 100 } };
  const probe = { stopping: false, appId: 'app-test', pidAlive: false, gatewayOnline: false,
    heartbeatAt: new Date(now - 60_000).toISOString(), evidenceLevel: 'stale', ageMs: 60_000 };
  const r = await recoveryTick({ cfg, state: { appId: 'app-test' }, downMs: 600_000, dataRoot: root, now, probe, log: fakeLog });
  assert.equal(r.action, 'unconfigured');
  assert.equal(existsSync(recoveryLedgerPath(root)), false, '不得为了空命令建立账本/写入失败尝试');
  const sum = recoverySummary(loadRecoveryLedger(root));
  assert.equal(sum.lastOp, null); assert.equal(sum.faults.length, 0);
  assert.equal(recoveryConfigured(cfg), false);
  assert.equal(recoveryConfigured({ ...cfg, recovery: { ...cfg.recovery, command: 'echo ok' } }), true);
  assert.equal(recoveryConfigured({ ...cfg, recovery: { ...cfg.recovery, enabled: false, command: 'echo ok' } }), false);
});

console.log('[备用恢复管理入口（受控，独立于 DSH/守护进程）：身份/授权/动作/统一账本]');
const { handleAssistRequest } = await import('./dsh-ha-assist.mjs');
const assistCfg = (extra = {}) => ({
  deployment: 'muu', primary: 'pc', node: 'pc', peer: 'x21a',
  recovery: { enabled: true, command: 'echo restart-business', guardianCommand: 'echo restart-guardian', assist: { enabled: true, until:new Date(Date.now()+3600000).toISOString() }, confirmMs: 0, pollMs: 10, readyTimeoutMs: 2000, verifyAgeMs: 60_000, ...extra },
});
const authOk = () => ({ assist: true, node: 'x21a', expiresAt: Date.now() + 60_000 });
const baseBody = (over = {}) => ({ deployment: 'muu', primary: 'pc', executor: 'x21a', action: 'restart-business', requestId: 'assist-req-1', authorization: authOk(), ...over });

await oka('未开启协助 / 非本部署 / 非配对副机 / 缺失或过期授权 / 未知动作 → 一律拒绝且不执行命令', async () => {
  const root = newRoot(); let runs = 0;
  const envOf = (cfg) => ({ dataRoot: root, cfg, now: Date.now(), commandRunner: async () => { runs += 1; return { ok: true, code: 0 }; }, probe: () => ({ pidAlive: true, gatewayOnline: true, heartbeatAt: new Date().toISOString(), evidenceLevel: 'heartbeat' }) });
  const off = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody(), env: envOf(assistCfg({ assist: { enabled: false } })) });
  assert.equal(off.status, 403); assert.equal(runs, 0);
  const wrongDep = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ deployment: 'other' }), env: envOf(assistCfg()) });
  assert.equal(wrongDep.status, 403);
  const wrongExec = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ executor: 'attacker' }), env: envOf(assistCfg()) });
  assert.equal(wrongExec.status, 403);
  const noAuth = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ authorization: undefined }), env: envOf(assistCfg()) });
  assert.equal(noAuth.status, 403);
  const expired = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ authorization: { assist: true, node: 'x21a', expiresAt: Date.now() - 1 } }), env: envOf(assistCfg()) });
  assert.equal(expired.status, 403);
  const badAction = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ action: 'exec-anything' }), env: envOf(assistCfg()) });
  assert.equal(badAction.status, 400);
  const noCmd = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ action: 'restart-guardian' }), env: envOf(assistCfg({ guardianCommand: '' })) });
  assert.equal(noCmd.status, 409);
  assert.equal(runs, 0, '所有被拒请求都不得执行任何命令');
  const status = await handleAssistRequest({ method: 'GET', url: '/status', env: { dataRoot: root, cfg: assistCfg() } });
  assert.equal(status.status, 200); assert.equal(status.body.ok, true);
});

await oka('合法协助请求：走统一账本按 assist 授权执行本机预置命令 → 等真实就绪 → 成功；重复 requestId 去重', async () => {
  const root = newRoot(); let runs = 0; let ready = false;
  const cfg = assistCfg();
  const env = {
    dataRoot: root, cfg, now: Date.now(), decide:()=>({action:'restart-business',requestId:'assist-req-1',faultKey:FAULT}),
    commandRunner: async (cmd) => { runs += 1; assert.equal(cmd, 'echo restart-business'); ready = true; return { ok: true, code: 0 }; },
    probe: () => ({ pidAlive: true, gatewayOnline: ready, heartbeatAt: new Date().toISOString(), evidenceLevel: 'heartbeat' }),
  };
  const r = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody(), env });
  assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(runs, 1);
  assert.equal(r.body.recovery.lastOp.trigger, 'assist'); assert.equal(r.body.recovery.lastOp.executor, 'x21a'); assert.equal(r.body.recovery.lastOp.status, 'succeeded');
  const dup = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody(), env: { ...env, now: Date.now() + 1000 } });
  assert.equal(dup.status, 200); assert.equal(dup.body.ok, false); assert.equal(dup.body.action, 'dedupe'); assert.equal(runs, 1, '重复请求不得再次执行命令');
});

await oka('本地守护正在恢复同一故障时，备用路径只能去重/忙，不会并发重启', async () => {
  const root = newRoot(); let runs = 0;
  const cfg = assistCfg();
  // 先让本地恢复占住账本（同一 faultKey：使用与 assist 默认相同的 scope，模拟同一故障）
  const fk = faultKeyOf({ deployment: 'muu', node: 'pc', component: 'gateway', scope: 'assist:x21a' });
  const planned = withRecoveryLedger(root, (l) => planRecovery(l, { faultKey: fk, executor: 'pc', trigger: 'local', now: Date.now() }));
  assert.equal(planned.action, 'execute');
  const env = { dataRoot: root, cfg, now: Date.now(), decide:()=>({action:'restart-business',requestId:'assist-2',faultKey:fk}), commandRunner: async () => { runs += 1; return { ok: true, code: 0 }; }, probe: () => ({ pidAlive: true, gatewayOnline: true, heartbeatAt: new Date().toISOString(), evidenceLevel: 'heartbeat' }) };
  const r = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ faultKey: fk, requestId: 'assist-2' }), env });
  assert.equal(r.status, 200); assert.equal(r.body.ok, false); assert.equal(r.body.action, 'dedupe'); assert.equal(runs, 0, '本地守护持权时备用路径不得执行重启');
});

await oka('用户主动停止后，备用路径也被拒绝（stopped）；/health 始终可用', async () => {
  const root = newRoot(); let runs = 0;
  setRecoveryEnabled(root, false, { reason: '维护者手动停止' });
  const env = { dataRoot: root, cfg: assistCfg(), now: Date.now(), commandRunner: async () => { runs += 1; return { ok: true, code: 0 }; }, probe: () => ({ pidAlive: true, gatewayOnline: true, heartbeatAt: new Date().toISOString(), evidenceLevel: 'heartbeat' }) };
  const r = await handleAssistRequest({ method: 'POST', url: '/assist/recovery', body: baseBody({ requestId: 'assist-3' }), env });
  assert.equal(r.status, 409); assert.equal(r.body.action, 'stopped'); assert.equal(runs, 0);
  const h = await handleAssistRequest({ method: 'GET', url: '/health', env });
  assert.equal(h.status, 200); assert.equal(h.body.ok, true);
});

for (const d of roots) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exitCode = fail ? 1 : 0;
