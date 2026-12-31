/**
 * ha-recovery-runtime.mjs — 把恢复协调器接到已有的主副机守护（dsh-ha-service）上（2026-12-29）
 *
 * 只有 ha.json 里显式配置了 recovery.enabled=true 且给出本机重启命令时，守护才会尝试恢复本机网关/DSH；
 * 没有配置时行为与旧版完全一致（只做双工心跳/同步/交还）。
 *
 * 恢复动作只来自**本机** ha.json 的 recovery.command（不接受远端传入命令）；备用路径（副机协助）由独立
 * 管理通道进程调用同一个账本与互斥锁，因此本地守护与备用路径不会同时重启。
 * 恢复是否成功只认 gatewayProbe + verifyReadiness（新鲜网关心跳+在线），不是 PID。
 */
import {assertCanSend} from '../dist/features/ha-authority.js';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  planRecovery, claimExecution, renewExecution, finishRecovery, verifyReadiness,
  withRecoveryLedger, loadRecoveryLedger, recoverySummary, faultKeyOf,
} from '../dist/features/ha-recovery.js';

/** 本机恢复是否真的可执行：不仅要 enabled=true，还必须填了非空的 recovery.command。 */
export function recoveryConfigured(cfg) {
  const rc = cfg?.recovery;
  return !!(rc && rc.enabled === true && String(rc.command || '').trim());
}

/** 读取本机网关真实证据（与 dsh-ha.mjs 的 readBotStatus 同源，但独立实现避免循环依赖）。 */
export function gatewayProbe(dataRoot, now = Date.now()) {
  let hb = null, ev = null;
  try { hb = JSON.parse(readFileSync(join(dataRoot, '.qqbot', 'gateway-heartbeat.json'), 'utf8')); } catch { /* ignore */ }
  try { ev = JSON.parse(readFileSync(join(dataRoot, '.qqbot', 'bot-status.json'), 'utf8')); } catch { /* ignore */ }
  const hbAge = hb ? now - (Date.parse(hb.at) || 0) : Infinity;
  const fresh = !!hb && hbAge >= 0 && hbAge <= 15_000;
  const pid = Number(hb?.pid || ev?.pid) || 0;
  let pidAlive = null;
  if (pid > 0) { try { process.kill(pid, 0); pidAlive = true; } catch (e) { pidAlive = e?.code === 'EPERM' ? true : false; } }
  return {
    stopping: hb?.stopping === true, appId: String(hb?.appId || ''),
    pid: pid || undefined, pidAlive,
    gatewayOnline: !!(fresh && hb.online === true && !hb.stopping),
    heartbeatAt: hb?.at || '',
    evidenceLevel: fresh ? 'heartbeat' : (hb ? 'stale' : (ev ? 'event-only' : 'none')),
    ageMs: Number.isFinite(hbAge) ? hbAge : null,
    why: ev?.why || hb?.why || '',
  };
}

/** 执行本机配置的恢复命令（shell=true 仅用于本机配置字符串；不接受任何远端输入）。 */
export function runRecoveryCommand(command, { cwd = process.cwd(), timeoutMs = 120_000, env = process.env } = {}) {
  timeoutMs = Math.min(900_000, Math.max(1000, Number(timeoutMs) || 120_000));
  return new Promise((resolve) => {
    if (!command || typeof command !== 'string') return resolve({ ok: false, code: null, error: '未配置恢复命令' });
    let done = false;
    let child;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child?.kill?.(); } catch { /* ignore */ } finish({ ok: false, code: null, error: `恢复命令超时 ${Math.round(timeoutMs / 1000)}s` }); }, timeoutMs);
    try {
      child = spawn(command, { shell: true, cwd, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return finish({ ok: false, code: null, error: e?.message || String(e) }); }
    let out = '';
    child.stdout?.on('data', (d) => { if (out.length < 4000) out += d; });
    child.stderr?.on('data', (d) => { if (out.length < 4000) out += d; });
    child.on('error', (e) => finish({ ok: false, code: null, error: e?.message || String(e) }));
    child.on('close', (code) => finish({ ok: code === 0, code, error: code === 0 ? '' : `退出码 ${code}: ${String(out).trim().slice(-200)}` }));
  });
}

/**
 * 守护每轮调用：只有当本机网关确实不健康达到确认窗口时才尝试恢复；重复/冷却/预算/用户停止都由账本挡住。
 * 返回 {action, ...}。不会抛异常给守护主循环（调用方仍可 try/catch）。
 */
export async function recoveryTick({ cfg, state, downMs, dataRoot, now = Date.now(), probe = null, log = console } = {}) {
  const rc = cfg?.recovery;
  if (!rc || rc.enabled !== true) return { action: 'not-configured' };
  // 2026-12-29 真实验收修复：enabled=true 但 command 为空/纯空白时，过去会先申请执行权再执行空命令，
  // 白白消耗一次尝试预算、写入失败冷却并记为「恢复命令: 未配置恢复命令」。配置不完整不是故障，直接退出。
  if (!String(rc.command || '').trim()) return { action: 'unconfigured', reason: '未配置本机恢复命令（recovery.command），不申请执行权、不消耗重试预算' };
  const appId = String(state?.appId || cfg.appId || '');
  const permitted=()=>{
    if(['FENCED','CONFLICT'].includes(state?.state) || (state?.pause && state.pause!=='none') || (state?.owner && state.owner!==cfg.node))return false;
    try{assertCanSend({dataRoot,node:cfg.node || 'pc',appId});return true}catch{return false}
  };
  if(!permitted())return {action:'lost-authority'};
  const faultKey = faultKeyOf({ deployment: cfg.deployment || '', node: cfg.node || '', component: 'gateway', scope: appId });
  const p0 = probe || gatewayProbe(dataRoot, now);
  if (p0.stopping) return { action: 'stopped' };
  if (p0.appId && p0.appId !== appId) return { action: 'unknown-evidence' };
  if (verifyReadiness(p0, { now, maxEvidenceAgeMs: Number(rc.verifyAgeMs) || 15_000 }).ready) return { action: 'healthy' };
  // 旧网关进程仍存活（但心跳过期/离线）时不能直接重启，避免同一账号出现两个网关实例。
  if (p0.pidAlive === true) {
    return { action: 'old-process-alive', reason: `旧网关进程仍存活（PID ${p0.pid ?? '?'}），未退出前不重启`, pid: p0.pid ?? null };
  }
  // 无法判断具体故障（从来没有网关心跳证据 / 只有旧式事件状态）：显示未知，不盲目重启。
  if (rc.allowWithoutHeartbeat !== true && p0.evidenceLevel !== 'heartbeat' && p0.evidenceLevel !== 'stale') {
    return { action: 'unknown-evidence', reason: '缺乏网关心跳证据，无法判断业务是否异常（不盲目重启）' };
  }
  if (downMs < (Number(rc.confirmMs) || cfg.confirmMs || 30_000)) return { action: 'watching', downMs };

  // 1) 申请执行权（进程间互斥 + 去重 + 预算/冷却/用户停止）
  const plan = withRecoveryLedger(dataRoot, (ledger) => planRecovery(ledger, { faultKey, executor: cfg.node, trigger: 'local', now, leaseMs: recoveryLeaseMs(rc) }), { now });
  if (plan.action !== 'execute') { if (plan.action !== 'dedupe') log?.error?.(`[HA-RECOVERY] skip: ${plan.action} ${plan.reason || ''}`); return plan; }

  const { op, fence } = plan;
  // 2) 动手前核对执行权（旧执行者/被接管的操作拿不到）
  const claim = withRecoveryLedger(dataRoot, (ledger) => claimExecution(ledger, { opId: op.id, fence, executor: cfg.node, now: Date.now(), phase: 'restarting' }), { now });
  if (!claim.ok) return { action: 'lost-authority', reason: claim.reason };

  // 3) 执行本机配置的恢复命令
  const cmd = String(rc.command || '').trim();
  const cwd = String(rc.cwd || '');
  if(!permitted())return {action:'lost-authority'};
  const cmdRes = await runRecoveryCommand(cmd, { cwd: cwd || process.cwd(), timeoutMs: Number(rc.commandTimeoutMs) || 120_000 });

  // 4) 等待业务真实就绪（新鲜网关心跳 + 在线）
  const readyTimeoutMs = Number(rc.readyTimeoutMs) || 90_000;
  const pollMs = Math.max(500, Number(rc.pollMs) || 3000);
  const deadline = Date.now() + readyTimeoutMs;
  let readiness = { ready: false, reason: '等待恢复结果超时' };
  let lastProbe = p0;
  for (;;) {
    const t = Date.now();
    lastProbe = probe ? probe : gatewayProbe(dataRoot, t);
    readiness = verifyReadiness(lastProbe, { now: t, maxEvidenceAgeMs: Number(rc.verifyAgeMs) || 15_000 });
    if (readiness.ready) break;
    if (t >= deadline) break;
    // 继续持有/续租执行权；若已被别的执行者接管或租约丢了，立即停手
    const renew = withRecoveryLedger(dataRoot, (ledger) => renewExecution(ledger, { opId: op.id, fence, executor: cfg.node, now: t }), { now: t });
    if (!renew.ok) { log?.error?.(`[HA-RECOVERY] lost authority while waiting: ${renew.reason}`); return { action: 'lost-authority', reason: renew.reason }; }
    await sleep(Math.min(pollMs, Math.max(50, deadline - t)));
  }

  // 5) 结算：只有真实就绪才算成功
  const ok = readiness.ready === true;
  const fin = withRecoveryLedger(dataRoot, (ledger) => finishRecovery(ledger, {
    opId: op.id, fence, executor: cfg.node, ok, now: Date.now(),
    evidence: { ready: ok, reason: readiness.reason, ageMs: readiness.ageMs ?? null, pid: lastProbe?.pid ?? null, source: probe ? 'probe' : 'gatewayProbe' },
    error: ok ? '' : (cmdRes.error ? `恢复命令: ${cmdRes.error}; ${readiness.reason}` : readiness.reason),
  }));
  if (!fin.ok) return { action:'lost-authority', reason:fin.reason };
  const summary = recoverySummary(loadRecoveryLedger(dataRoot));
  log?.[ok ? 'info' : 'error']?.(`[HA-RECOVERY] ${ok ? '成功' : '失败'} fault=${faultKey} attempt=${op.attempt} op=${op.id}: ${ok ? readiness.reason : (fin.ok ? '已记录失败' : fin.reason)}`);
  return { action: ok ? 'recovered' : 'failed', ok, op: op.id, attempt: op.attempt, command: { ok: cmdRes.ok, code: cmdRes.code, error: cmdRes.error || '' }, readiness, summary };
}

// 执行命令期间尚未进入轮询续租，租约须覆盖整个命令超时。
export function recoveryLeaseMs(rc) {
  return Math.max(Number(rc.leaseMs) || 0, Math.min(900_000, Number(rc.commandTimeoutMs) || 120_000) + 15_000);
}
