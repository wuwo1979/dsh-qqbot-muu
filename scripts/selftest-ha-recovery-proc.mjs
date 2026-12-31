/**
 * selftest-ha-recovery-proc.mjs — 本机恢复的「真进程 + 真文件 + 真命令」隔离验收（2026-12-29）
 *
 * 不碰真实 DSH、真实守护账本、真实手机或真实网络：
 *  - 在临时目录启动一个假业务进程，每 300ms 写 gateway-heartbeat.json（与正式网关同字段）；
 *  - SIGKILL 模拟非预期退出；等心跳过期（>15s 容忍窗）后由 recoveryTick 读取真实文件判定故障；
 *  - recovery.command 通过 runRecoveryCommand(shell:true) 真正拉起新进程（detached），
 *    再以「新 PID 存活 + 心跳新鲜且在线 + 账号一致」判定成功；
 *  - 同时触发 3 次只产生 1 个新进程；失败命令受冷却阻挡；用户停止/未知证据/维护停止不执行命令。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { recoveryTick, gatewayProbe } from './ha-recovery-runtime.mjs';
import { loadRecoveryLedger, recoverySummary, setRecoveryEnabled, verifyReadiness } from '../dist/features/ha-recovery.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'ha-recovery-proc-'));
const quiet = { log() {}, error() {} };
const spawned = new Set();
let pass = 0, fail = 0;
const ok = async (name, fn) => {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + (e?.message || e)); }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const quote = (s) => '"' + String(s).replace(/"/g, '\\"') + '"';

// 与正式网关写出的字段一致的最小假业务（仅写临时目录）。
const fakeGateway = join(root, 'fake-gateway.mjs');
writeFileSync(fakeGateway, [
  "import { mkdirSync, renameSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  "const [dataRoot, interval = '300'] = process.argv.slice(2);",
  "const dir = join(dataRoot, '.qqbot'); mkdirSync(dir, { recursive: true });",
  "const target = join(dir, 'gateway-heartbeat.json');",
  "let stopping = false;",
  "const write = () => { try {",
  "  const tmp = target + '.' + process.pid + '.tmp';",
  "  writeFileSync(tmp, JSON.stringify({ online: !stopping, stopping, at: new Date().toISOString(), pid: process.pid, instance: 'fake-gateway', appId: 'test-app' }), 'utf8');",
  "  renameSync(tmp, target);",
  "} catch {} };",
  "write(); setInterval(write, Number(interval));",
  "process.on('SIGTERM', () => { stopping = true; write(); setTimeout(() => process.exit(0), 20); });",
].join('\n'), 'utf8');

// 恢复命令：真实起一个 detached 子进程后退出 0；每个 PID 追加进 pids.log 以核对只拉起一次。
const restartScript = join(root, 'restart-gateway.mjs');
writeFileSync(restartScript, [
  "import { spawn } from 'node:child_process';",
  "import { appendFileSync } from 'node:fs';",
  "import { dirname, join } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const [dataRoot] = process.argv.slice(2);",
  "const here = dirname(fileURLToPath(import.meta.url));",
  "const child = spawn(process.execPath, [join(here, 'fake-gateway.mjs'), dataRoot, '300'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: here });",
  "child.unref();",
  "appendFileSync(join(here, 'pids.log'), String(child.pid) + '\\n', 'utf8');",
].join('\n'), 'utf8');

const failingScript = join(root, 'fail-command.mjs');
writeFileSync(failingScript, [
  "import { appendFileSync } from 'node:fs';",
  "import { dirname, join } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "appendFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fail-runs.log'), 'x\\n');",
  "process.exit(3);",
].join('\n'), 'utf8');

function readPids() { try { return readFileSync(join(root, 'pids.log'), 'utf8').split(/\r?\n/).filter(Boolean).map(Number); } catch { return []; } }
function countFile(name) { try { return readFileSync(join(root, name), 'utf8').split(/\r?\n/).filter(Boolean).length; } catch { return 0; } }

try {
  console.log('[真进程恢复：SIGKILL 假业务 → 过期心跳 → 真命令拉起新进程 → 新鲜心跳+在线才成功]');
  const first = spawn(process.execPath, [fakeGateway, root, '300'], { stdio: 'ignore', windowsHide: true, cwd: root });
  spawned.add(first.pid);
  let p = null;
  for (let i = 0; i < 40; i++) { p = gatewayProbe(root); if (p.gatewayOnline && p.pidAlive) break; await sleep(100); }
  assert.equal(p?.gatewayOnline, true); assert.equal(p?.pidAlive, true); assert.equal(p?.pid, first.pid);

  let exited = false; first.once('exit', () => { exited = true; });
  first.kill('SIGKILL');
  for (let i = 0; i < 40 && !exited; i++) await sleep(50);
  assert.equal(exited, true, '假业务应已退出');
  const dead = gatewayProbe(root);
  assert.equal(dead.pidAlive, false, 'PID 不应再存活');
  assert.equal(verifyReadiness(dead, { now: Date.now() }).ready, false, 'PID 刚死时心跳仍新鲜，尚不能判定，必须等容忍窗');
  let stale = null;
  for (let i = 0; i < 90; i++) { stale = gatewayProbe(root); if (stale.evidenceLevel === 'stale') break; await sleep(300); }
  assert.equal(stale?.evidenceLevel, 'stale', '15 秒心跳容忍窗过后应判定为心跳过期');
  assert.equal(stale.pidAlive, false);

  const cfg = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 1000,
    recovery: { enabled: true, command: quote(process.execPath) + ' ' + quote(restartScript) + ' ' + quote(root),
      commandTimeoutMs: 10000, readyTimeoutMs: 20000, pollMs: 300, confirmMs: 1000, verifyAgeMs: 15000 } };
  const state = { appId: 'test-app', pause: 'none', owner: 'pc' };

  const results = await Promise.all([1, 2, 3].map(() => recoveryTick({ cfg, state, downMs: 600_000, dataRoot: root, log: quiet })));
  const actions = results.map((r) => r.action).sort();
  assert.deepEqual(actions, ['dedupe', 'dedupe', 'recovered'], '三个并发触发只有一个实际恢复');
  const pids = readPids();
  assert.equal(pids.length, 1, '恢复命令只应拉起一个新进程');
  const fresh = gatewayProbe(root, Date.now());
  assert.equal(fresh.pid, pids[0], '新心跳必须来自新拉起的 PID');
  assert.notEqual(fresh.pid, first.pid);
  assert.equal(fresh.pidAlive, true);
  assert.equal(fresh.gatewayOnline, true);
  assert.equal(fresh.appId, 'test-app');
  const ready = verifyReadiness(fresh, { now: Date.now() });
  assert.equal(ready.ready, true);
  const sum = recoverySummary(loadRecoveryLedger(root));
  assert.equal(sum.lastOp.status, 'succeeded'); assert.equal(sum.lastOp.attempt, 1);
  assert.equal(sum.active, null); assert.equal(sum.stoppedByUser, false);

  await ok('恢复成功后业务心跳持续在线：再次 tick → healthy，不重复拉起进程', async () => {
    const r = await recoveryTick({ cfg, state, downMs: 600_000, dataRoot: root, log: quiet });
    assert.equal(r.action, 'healthy');
    assert.equal(readPids().length, 1);
  });

  // 失败与用户停止：另起隔离目录，构造已过期的真实心跳文件，不依赖上面的假业务。
  const root2 = mkdtempSync(join(tmpdir(), 'ha-recovery-proc2-'));
  try {
    mkdirSync(join(root2, '.qqbot'), { recursive: true });
    const staleAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(join(root2, '.qqbot', 'gateway-heartbeat.json'), JSON.stringify({ online: false, stopping: false, at: staleAt, pid: 999999, instance: 'fake-gateway', appId: 'test-app' }));
    let root2probe = null;
    await ok('命令真实失败（退出码 3）→ 记录 failed + 冷却；冷却内再触发不再次执行命令', async () => {
      const c2 = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 1000,
        recovery: { enabled: true, command: quote(process.execPath) + ' ' + quote(failingScript), commandTimeoutMs: 5000, readyTimeoutMs: 400, pollMs: 200, confirmMs: 1000 } };
      root2probe = gatewayProbe(root2);
      assert.equal(root2probe.evidenceLevel, 'stale'); assert.equal(root2probe.gatewayOnline, false);
      const r1 = await recoveryTick({ cfg: c2, state: { appId: 'test-app' }, downMs: 600_000, dataRoot: root2, log: quiet });
      assert.equal(r1.action, 'failed'); assert.equal(r1.command.code, 3);
      assert.match(String(r1.command.error || ''), /退出码 3/); assert.equal(countFile('fail-runs.log'), 1);
      const r2 = await recoveryTick({ cfg: c2, state: { appId: 'test-app' }, downMs: 600_000, dataRoot: root2, log: quiet });
      assert.equal(r2.action, 'cooldown'); assert.equal(countFile('fail-runs.log'), 1);
      const s2 = recoverySummary(loadRecoveryLedger(root2));
      assert.equal(s2.lastOp.status, 'failed'); assert.equal(s2.faults[0].attemptsInWindow, 1);
      assert.match(s2.lastOp.error, /退出码 3/);
      assert.ok(Date.parse(s2.faults[0].cooldownUntil) > Date.now());
    });
    await ok('用户主动停止（recovery-stop）→ stopped，不执行命令', async () => {
      setRecoveryEnabled(root2, false, { reason: '隔离测试：用户停止' });
      const c3 = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 0,
        recovery: { enabled: true, command: quote(process.execPath) + ' ' + quote(failingScript), confirmMs: 0 } };
      const r = await recoveryTick({ cfg: c3, state: { appId: 'test-app' }, downMs: 600_000, dataRoot: root2, log: quiet });
      assert.equal(r.action, 'stopped'); assert.equal(countFile('fail-runs.log'), 1);
    });
    await ok('网关主动停机标记 stopping=true → stopped（不当作崩溃拉起）', async () => {
      setRecoveryEnabled(root2, true);
      writeFileSync(join(root2, '.qqbot', 'gateway-heartbeat.json'), JSON.stringify({ online: false, stopping: true, at: new Date().toISOString(), pid: 999999, appId: 'test-app' }));
      const c3 = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 0,
        recovery: { enabled: true, command: quote(process.execPath) + ' ' + quote(failingScript), confirmMs: 0 } };
      const r = await recoveryTick({ cfg: c3, state: { appId: 'test-app' }, downMs: 600_000, dataRoot: root2, log: quiet });
      assert.equal(r.action, 'stopped'); assert.equal(countFile('fail-runs.log'), 1);
    });
    await ok('完全没有心跳证据（状态未知）→ unknown-evidence，不执行命令', async () => {
      rmSync(join(root2, '.qqbot', 'gateway-heartbeat.json'), { force: true });
      const c3 = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 0,
        recovery: { enabled: true, command: quote(process.execPath) + ' ' + quote(failingScript), confirmMs: 0 } };
      const r = await recoveryTick({ cfg: c3, state: { appId: 'test-app' }, downMs: 600_000, dataRoot: root2, log: quiet });
      assert.equal(r.action, 'unknown-evidence'); assert.equal(countFile('fail-runs.log'), 1);
    });
    await ok('账号不一致的心跳（appId 不同）→ unknown-evidence，不执行命令', async () => {
      writeFileSync(join(root2, '.qqbot', 'gateway-heartbeat.json'), JSON.stringify({ online: false, stopping: false, at: staleAt, pid: 999999, appId: 'other-app' }));
      const c3 = { deployment: 'muu', node: 'pc', appId: 'test-app', confirmMs: 0,
        recovery: { enabled: true, command: quote(process.execPath) + ' ' + quote(failingScript), confirmMs: 0 } };
      const r = await recoveryTick({ cfg: c3, state: { appId: 'test-app' }, downMs: 600_000, dataRoot: root2, log: quiet });
      assert.equal(r.action, 'unknown-evidence'); assert.equal(countFile('fail-runs.log'), 1);
    });
  } finally { rmSync(root2, { recursive: true, force: true }); }
} finally {
  for (const pid of new Set([...spawned, ...readPids()])) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exitCode = fail ? 1 : 0;
