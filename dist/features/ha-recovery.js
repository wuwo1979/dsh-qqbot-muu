/**
 * ha-recovery.js — 主副机「恢复执行权」协调（纯 Node，无第三方依赖，2026-12-29）
 *
 * 目的（见 docs/DSH主副机架构权威规范.md 恢复纪律）：
 *  - 同一次恢复只能有一个实际执行者：持久账本 + 租约 + fencing 序号（旧执行者恢复/超时后重新核对自己是否仍持有执行权）。
 *  - 正常由目标机本地守护（dsh-ha-service）执行；备用路径（副机协助，独立管理通道进程）走同一个账本与互斥锁，
 *    所以本地守护与备用路径不会同时重启同一个服务。
 *  - 同一故障重复请求去重；第一次恢复确实失败后，在「预算 + 冷却」内允许下一次尝试，不会因去重永久禁止。
 *  - 用户主动停止服务（stoppedByUser）后不再自动恢复，直到显式重新启用。
 *  - 恢复是否成功只看「业务真实就绪」（新鲜网关心跳 + 在线），不是只看 PID 存在。
 *
 * 账本：<dataRoot>/.qqbot/ha-recovery.json（原子写；进程间用 ha-recovery.lock 互斥）。
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const RECOVERY_SCHEMA = 1;
export const DEFAULT_BUDGET = Object.freeze({ windowMs: 30 * 60_000, maxAttempts: 3, cooldownMs: 60_000, leaseMs: 120_000 });
const LOCK_STALE_MS = 15_000;
const MAX_OPS = 50;
const MAX_FAULTS = 64;

export class RecoveryError extends Error {
  constructor(code, message) { super(`[${code}] ${message}`); this.name = 'RecoveryError'; this.code = code; }
}

export function recoveryLedgerPath(dataRoot) { return join(String(dataRoot || '.'), '.qqbot', 'ha-recovery.json'); }
function lockPathOf(dataRoot) { return join(String(dataRoot || '.'), '.qqbot', 'ha-recovery.lock'); }

export function defaultRecoveryLedger() {
  return {
    schema: RECOVERY_SCHEMA,
    enabled: true,
    stoppedByUser: false,
    stoppedAt: '',
    stopReason: '',
    reEnabledAt: '',
    fence: 0,
    activeOp: null,
    ops: [],
    faults: {},
    budget: { ...DEFAULT_BUDGET },
    updatedAt: new Date().toISOString(),
  };
}

function normalizeBudget(b) {
  const src = b && typeof b === 'object' ? b : {};
  const n = (v, d, min, max) => { const x = Number(v); return Number.isFinite(x) && x >= min && x <= max ? x : d; };
  return {
    windowMs: n(src.windowMs, DEFAULT_BUDGET.windowMs, 60_000, 24 * 3600_000),
    maxAttempts: n(src.maxAttempts, DEFAULT_BUDGET.maxAttempts, 1, 10),
    cooldownMs: n(src.cooldownMs, DEFAULT_BUDGET.cooldownMs, 5_000, 3600_000),
    leaseMs: n(src.leaseMs, DEFAULT_BUDGET.leaseMs, 10_000, 30 * 60_000),
  };
}

export function loadRecoveryLedger(dataRoot) {
  const p = recoveryLedgerPath(dataRoot);
  try {
    if (!existsSync(p)) return defaultRecoveryLedger();
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (!j || j.schema !== RECOVERY_SCHEMA || !Array.isArray(j.ops) || !j.faults || typeof j.faults !== 'object') throw Error('bad ledger');
    return {
      ...defaultRecoveryLedger(), ...j,
      ops: Array.isArray(j.ops) ? j.ops : [],
      faults: j.faults && typeof j.faults === 'object' ? j.faults : {},
      budget: normalizeBudget(j.budget),
    };
  } catch { throw new RecoveryError('RECOVERY_INVALID', '恢复账本不可读，禁止自动操作'); }
}

export function saveRecoveryLedger(dataRoot, ledger) {
  const p = recoveryLedgerPath(dataRoot);
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* ignore */ }
  const out = { ...ledger, schema: RECOVERY_SCHEMA, updatedAt: new Date().toISOString() };
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
  return out;
}

/**
 * 进程间互斥地读改写账本：fn(ledger) 返回结果；异常时不落盘（内存修改丢弃）。
 * 锁文件创建是原子的 (wx)；超过 LOCK_STALE_MS 的锁视为崩溃残留可回收。
 */
export function withRecoveryLedger(dataRoot, fn, { now = Date.now() } = {}) {
  const lock = lockPathOf(dataRoot);
  try { mkdirSync(dirname(lock), { recursive: true }); } catch { /* ignore */ }
  const token = randomBytes(12).toString('hex');
  let fd;
  for (let i = 0; i < 4; i++) {
    try { fd = openSync(lock, 'wx'); break; }
    catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e?.code)) throw e;
      try {
        const age = now - statSync(lock).mtimeMs;
        if (age > LOCK_STALE_MS) { unlinkSync(lock); continue; }
      } catch { /* 锁已消失：重试 */ }
      throw new RecoveryError('RECOVERY_BUSY', '另一个恢复协调者正在操作账本');
    }
  }
  if (fd === undefined) throw new RecoveryError('RECOVERY_BUSY', '取不到恢复账本锁');
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now, token })); } catch { /* ignore */ }
  try {
    let rawBefore = null;
    try { rawBefore = readFileSync(recoveryLedgerPath(dataRoot), 'utf8'); } catch { rawBefore = null; }
    const ledger = loadRecoveryLedger(dataRoot);
    const result = fn(ledger);
    // 提交前验证锁仍归本执行者且账本未被其他执行者更新（如被抢锁写入新代次/人工停止标记），旧写入一律拒绝。
    let owned = false;
    try { const cur = JSON.parse(readFileSync(lock, 'utf8')); owned = cur?.token === token; } catch { owned = false; }
    let rawAfter = null;
    try { rawAfter = readFileSync(recoveryLedgerPath(dataRoot), 'utf8'); } catch { rawAfter = null; }
    if (!owned || rawAfter !== rawBefore) {
      // 陈旧写入被拒绝：不能把未落盘的执行权结果当成成功返回，否则旧执行者可能继续动作。
      if (result && typeof result === 'object') {
        if (typeof result.ok === 'boolean') return { ...result, ok: false, stale: true, reason: 'STALE_LEDGER' };
        if (typeof result.action === 'string') return { ...result, action: 'lost-authority', stale: true, reason: 'STALE_LEDGER' };
      }
      return result;
    }
    saveRecoveryLedger(dataRoot, ledger);
    return result;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    // 只删除自己持有 token 的锁：若锁因超时被其他进程回收/替换，绝不误删别人的锁。
    try {
      const cur = JSON.parse(readFileSync(lock, 'utf8'));
      if (cur && cur.token === token) unlinkSync(lock);
    } catch { /* ignore */ }
  }
}

function attemptsInWindow(fault, windowMs, now) {
  return (Array.isArray(fault?.attempts) ? fault.attempts : []).filter((t) => Number.isFinite(t) && now - t < windowMs && t <= now);
}

function opRecord(ledger, opId) { return (ledger.ops || []).find((o) => o.id === opId); }

/**
 * 申请一次恢复执行权（修改 ledger）。返回：
 *  { action: 'execute'|'dedupe'|'already_recovered'|'cooldown'|'budget_exhausted'|'busy'|'stopped'|'disabled'|'unauthorized'|'invalid', op?, reason, nextAllowedAt? }
 * 只有 action === 'execute' 时调用方才可以真正执行恢复动作（且执行前仍需 claimExecution）。
 */
export function planRecovery(ledger, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const faultKey = String(opts.faultKey || '').trim();
  if (!faultKey) return { action: 'invalid', reason: '缺少 faultKey' };
  const executor = String(opts.executor || 'local');
  const trigger = opts.trigger === 'assist' ? 'assist' : 'local';
  const b = normalizeBudget(ledger.budget);

  // 1) 过期租约：把上一个执行者标成 expired（它不能再继续动作），释放 activeOp
  if (ledger.activeOp && Number(ledger.activeOp.leaseUntil || 0) <= now) {
    const stale = ledger.activeOp;
    const rec = opRecord(ledger, stale.id);
    if (rec && rec.status === 'running') { rec.status = 'expired'; rec.finishedAt = new Date(now).toISOString(); rec.error = rec.error || '执行租约过期，未确认恢复结果'; }
    ledger.activeOp = null;
  }

  if (ledger.stoppedByUser) return { action: 'stopped', reason: '用户已主动停止服务，需显式重新启用后才允许自动恢复' };
  if (ledger.enabled === false) return { action: 'disabled', reason: '自动恢复未启用' };

  if (trigger === 'assist') {
    const a = opts.authorization || {};
    const ok = a.assist === true && Number(a.expiresAt || 0) > now && (!a.node || a.node === executor);
    if (!ok) return { action: 'unauthorized', reason: '备用路径缺少有效的协助恢复授权（本地未授权或授权已过期）' };
  }

  // 2) 已有在途恢复：同一故障 → 去重；不同故障 → 忙
  if (ledger.activeOp) {
    if (ledger.activeOp.faultKey === faultKey) return { action: 'dedupe', op: ledger.activeOp, reason: '同一故障的恢复正在执行，重复请求不重复执行' };
    return { action: 'busy', op: ledger.activeOp, reason: '另一项恢复正在执行' };
  }

  // 3) 同一 requestId 幂等：已受理/已成功 → 去重；已失败 → 走预算与冷却决定能否再次尝试
  const requestId = String(opts.requestId || '').trim();
  if (requestId) {
    const prior = (ledger.ops || []).find((o) => o.requestId === requestId && now - Date.parse(o.startedAt || 0) < Math.max(b.windowMs, 3600_000));
    if (prior && prior.status !== 'failed') return { action: 'dedupe', op: prior, reason: prior.status === 'succeeded' ? '同一请求已恢复成功' : '同一请求已受理' };
  }

  const fault = ledger.faults?.[faultKey] || { attempts: [], successAt: 0, cooldownUntil: 0 };
  // 4) 刚刚成功恢复的同一故障：短时间内的重复请求直接去重，不再重启
  if (fault.successAt && now - fault.successAt < b.cooldownMs) {
    return { action: 'already_recovered', reason: '该故障刚刚恢复成功，忽略重复请求', lastSuccessAt: new Date(fault.successAt).toISOString() };
  }
  // 5) 窗口预算
  const attempts = attemptsInWindow(fault, b.windowMs, now);
  if (attempts.length >= b.maxAttempts) {
    const oldest = Math.min(...attempts);
    return { action: 'budget_exhausted', reason: `${Math.round(b.windowMs / 60000)} 分钟内已尝试 ${attempts.length} 次，达到上限；不会无限重启`, nextAllowedAt: oldest + b.windowMs };
  }
  // 6) 失败冷却
  if (Number(fault.cooldownUntil || 0) > now) {
    return { action: 'cooldown', reason: '上次恢复失败，冷却中', nextAllowedAt: Number(fault.cooldownUntil) };
  }

  // 7) 授予执行权：fencing 序号单调递增（旧执行者持有的 fence 立即失效）
  const attempt = attempts.length + 1;
  const fence = Number(ledger.fence || 0) + 1;
  const leaseMs = Number.isFinite(Number(opts.leaseMs)) ? Math.max(10_000, Number(opts.leaseMs)) : b.leaseMs;
  const op = {
    id: `rec-${faultKey}-${now.toString(36)}-${fence}`, faultKey, attempt, executor, trigger, requestId,
    startedAt: new Date(now).toISOString(), startedAtMs: now, leaseUntil: now + leaseMs, fence, status: 'running', phase: 'planned',
  };
  ledger.fence = fence;
  ledger.ops = [...(ledger.ops || []).slice(-(MAX_OPS - 1)), op];
  const faults = { ...(ledger.faults || {}) };
  if (Object.keys(faults).length >= MAX_FAULTS && !faults[faultKey]) delete faults[Object.keys(faults)[0]];
  faults[faultKey] = { ...fault, attempts: [...attempts, now], lastAttemptAt: now, cooldownUntil: 0 };
  ledger.faults = faults;
  ledger.activeOp = { id: op.id, faultKey, executor, trigger, attempt, fence, leaseUntil: op.leaseUntil, startedAt: op.startedAt };
  return { action: 'execute', op: { ...op }, attempt, fence, reason: '获得恢复执行权' };
}

/**
 * 执行者在真正动手前核对执行权；恢复过程中每次新的重启动作、以及旧执行者“醒过来”后都必须再调一次。
 * 失败原因：STALE_OPERATION / STALE_FENCE / NOT_EXECUTOR / LEASE_EXPIRED。返回 ok 时会把 phase 记进账本。
 */
export function claimExecution(ledger, { opId, fence, executor, now = Date.now(), phase } = {}) {
  if (ledger.stoppedByUser || ledger.enabled === false) return { ok:false, reason:'STOPPED', message:'维护停止' };
  const a = ledger.activeOp;
  if (!a || a.id !== opId) return { ok: false, reason: 'STALE_OPERATION', message: '这次恢复已被其他执行者接管或已经结束' };
  if (Number(fence) !== Number(a.fence)) return { ok: false, reason: 'STALE_FENCE', message: '执行权已换代，旧执行者不得继续动作' };
  if (executor !== undefined && String(executor) !== String(a.executor)) return { ok: false, reason: 'NOT_EXECUTOR', message: '当前节点不是这次恢复的执行者' };
  if (now >= Number(a.leaseUntil || 0)) return { ok: false, reason: 'LEASE_EXPIRED', message: '恢复租约已过期' };
  const rec = opRecord(ledger, opId);
  if (!rec || rec.status !== 'running') return { ok: false, reason: 'STALE_OPERATION', message: '恢复操作已不在运行状态' };
  if (phase) { rec.phase = String(phase).slice(0, 40); a.phase = rec.phase; }
  return { ok: true, op: rec };
}

/** 长耗时恢复（重启 + 等待就绪）可续租；续租同样要核对 fence。 */
export function renewExecution(ledger, { opId, fence, executor, now = Date.now(), leaseMs } = {}) {
  const chk = claimExecution(ledger, { opId, fence, executor, now });
  if (!chk.ok) return chk;
  const b = normalizeBudget(ledger.budget);
  const a = ledger.activeOp;
  a.leaseUntil = now + (Number.isFinite(Number(leaseMs)) ? Math.max(10_000, Number(leaseMs)) : b.leaseMs);
  const rec = opRecord(ledger, opId); if (rec) rec.leaseUntil = a.leaseUntil;
  return { ok: true, leaseUntil: a.leaseUntil };
}

/**
 * 结束一次恢复：ok=true 需要调用方已经用 verifyReadiness 验证业务真实就绪。
 * 旧执行者（fence 不匹配 / activeOp 已换人）拿不到结束权，也不能清掉新执行者的 activeOp。
 */
export function finishRecovery(ledger, { opId, fence, executor, ok, now = Date.now(), evidence, error } = {}) {
  const a = ledger.activeOp;
  if (!a || now >= a.leaseUntil || a.id !== opId || Number(fence) !== Number(a.fence) || (executor !== undefined && String(executor) !== String(a.executor))) {
    return { ok: false, reason: 'STALE_FENCE', message: '旧执行者或过期操作不得改写恢复结果' };
  }
  const rec = opRecord(ledger, opId);
  if (!rec) return { ok: false, reason: 'STALE_OPERATION', message: '找不到恢复操作记录' };
  const b = normalizeBudget(ledger.budget);
  rec.status = ok ? 'succeeded' : 'failed';
  rec.finishedAt = new Date(now).toISOString();
  rec.error = ok ? '' : String(error || '恢复失败').slice(0, 300);
  if (evidence !== undefined) rec.evidence = evidence;
  ledger.activeOp = null;
  const faults = { ...(ledger.faults || {}) };
  const fault = faults[rec.faultKey] || { attempts: [], successAt: 0, cooldownUntil: 0 };
  if (ok) {
    faults[rec.faultKey] = { ...fault, successAt: now, cooldownUntil: 0, attempts: [], lastError: '', lastExecutor: rec.executor };
  } else {
    // 失败后按尝试次数指数冷却（上限 = 窗口）；之后仍可在预算内再试
    const cooldown = Math.min(b.windowMs, b.cooldownMs * Math.max(1, 2 ** (Number(rec.attempt || 1) - 1)));
    faults[rec.faultKey] = { ...fault, cooldownUntil: now + cooldown, lastError: rec.error, lastExecutor: rec.executor };
  }
  ledger.faults = faults;
  return { ok: true, status: rec.status };
}

/**
 * 业务“真实就绪”判定：新鲜网关心跳 + 在线 + 进程存活；只有 PID/端口存在不算。
 * probe: { pidAlive?, heartbeatAt?, gatewayOnline?, evidenceLevel? }
 */
export function verifyReadiness(probe, { now = Date.now(), maxEvidenceAgeMs = 15_000 } = {}) {
  const p = probe || {};
  if (p.pidAlive === false) return { ready: false, reason: '业务进程已退出' };
  const at = Date.parse(String(p.heartbeatAt || ''));
  const ageMs = Number.isFinite(at) ? now - at : Infinity;
  const fresh = ageMs >= 0 && ageMs <= maxEvidenceAgeMs;
  if (!fresh) return { ready: false, reason: '没有新鲜的网关心跳，不能仅凭进程存在判定恢复成功', ageMs: Number.isFinite(ageMs) ? ageMs : null };
  if (p.gatewayOnline !== true || p.evidenceLevel !== 'heartbeat') return { ready: false, reason: '网关心跳存在但未在线/证据不足', ageMs };
  return { ready: true, reason: '网关心跳新鲜且在线', ageMs };
}

/** 用户主动停止 / 显式重新启用自动恢复（只有显式重新启用才会解除 stoppedByUser）。 */
export function setRecoveryEnabled(dataRoot, enabled, { reason = '', now = Date.now() } = {}) {
  return withRecoveryLedger(dataRoot, (ledger) => {
    if (enabled) {
      ledger.stoppedByUser = false;
      ledger.enabled = true;
      ledger.stopReason = '';
      ledger.reEnabledAt = new Date(now).toISOString();
    } else {
      ledger.stoppedByUser = true;
      ledger.enabled = false;
      ledger.stoppedAt = new Date(now).toISOString();
      ledger.stopReason = String(reason || '用户主动停止').slice(0, 200);
    }
    return ledger;
  }, { now });
}

/** 状态页/诊断用的摘要（不泄露命令、路径等敏感信息）。 */
export function recoverySummary(ledger, now = Date.now()) {
  const l = ledger || defaultRecoveryLedger();
  const b = normalizeBudget(l.budget);
  const active = l.activeOp ? { ...l.activeOp } : null;
  if (active && Number(active.leaseUntil || 0) <= now) active.expired = true;
  const faults = Object.entries(l.faults || {}).map(([faultKey, f]) => ({
    faultKey, attemptsInWindow: attemptsInWindow(f, b.windowMs, now).length,
    lastAttemptAt: f.lastAttemptAt ? new Date(f.lastAttemptAt).toISOString() : '',
    lastSuccessAt: f.successAt ? new Date(f.successAt).toISOString() : '',
    cooldownUntil: f.cooldownUntil && f.cooldownUntil > now ? new Date(f.cooldownUntil).toISOString() : '',
    lastError: String(f.lastError || '').slice(0, 200),
  }));
  const last = (l.ops || [])[l.ops?.length - 1] || null;
  return {
    enabled: l.enabled !== false && !l.stoppedByUser,
    stoppedByUser: !!l.stoppedByUser, stopReason: l.stopReason || '',
    active, activeOp: active, // activeOp 兼容旧命名
    lastOp: last ? { id: last.id, faultKey: last.faultKey, status: last.status, attempt: last.attempt, executor: last.executor, trigger: last.trigger, phase: last.phase || '', startedAt: last.startedAt, finishedAt: last.finishedAt || '', error: last.error || '' } : null,
    lastError: last?.error || faults.map((f) => f.lastError).find(Boolean) || '',
    faults, budget: b,
  };
}

/** 便捷：faultKey 规范化（同一故障源 → 同一个 key；不同账号/设备互不去重）。 */
export function faultKeyOf({ deployment = '', node = '', component = 'gateway', scope = '' } = {}) {
  const raw = [deployment, node, component, scope].join('|').toLowerCase();
  return `${String(component || 'gateway').slice(0, 24)}-${createHash('sha1').update(raw).digest('hex').slice(0, 12)}`;
}

export default {
  loadRecoveryLedger, saveRecoveryLedger, withRecoveryLedger, planRecovery, claimExecution, renewExecution,
  finishRecovery, verifyReadiness, setRecoveryEnabled, recoverySummary, faultKeyOf, recoveryLedgerPath, defaultRecoveryLedger,
};
