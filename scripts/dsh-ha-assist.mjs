/**
 * dsh-ha-assist.mjs — 电脑侧「受控备用恢复管理入口」（2026-12-29，独立于 DSH 与主副机守护的轻量进程）
 *
 * 为什么单独一个进程：本机守护（dsh-ha-service）自己挂了/卡死时，没有任何进程能替它重启；
 * 这个入口不依赖 DSH 插件，也不在守护进程里。只做三件事：
 *   GET  /status            → 恢复账本摘要（无命令、无凭据）
 *   GET  /health            → {ok:true}
 *   POST /assist/recovery   → 仅持有效 mTLS 客户端证书的已配置副机（cfg.peer）可调用；且本机 ha.json 必须
 *                           显式开启 recovery.assist.enabled=true；请求只能选择本机预置的两条命令之一
 *                           （restart-business / restart-guardian），绝不接受任意命令/参数/路径。
 *
 * 安全边界：HTTPS + 双向证书（ca=peer.pem, cert/key=node.pem）+ 对端指纹必须等于 pair.json 的 pin；
 * 部署/主机身份必须匹配；与本地守护共用 ha-recovery 账本（进程间互斥 + fencing），不会同时重启；
 * 同一故障的重复请求去重，失败后受冷却/预算约束；用户主动停止（stoppedByUser）后拒绝一切自动/协助恢复。
 *
 * 启动：node scripts/dsh-ha-assist.mjs   （默认监听 cfg.recovery.assist.port || 18448）
 * 开关：ha.json → "recovery": { "enabled": true, "command": "...", "guardianCommand": "...",
 *                              "assist": { "enabled": true, "port": 18448 } }
 * 未配置 assist.enabled 时本进程即使启动也拒绝恢复请求（/status 仍可读）。
 */
import { createServer } from 'node:https';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  withRecoveryLedger, planRecovery, claimExecution, renewExecution, finishRecovery,
  verifyReadiness, loadRecoveryLedger, recoverySummary, faultKeyOf,
} from '../dist/features/ha-recovery.js';
import { loadHaState } from "../dist/features/ha-authority.js";
import { recoveryLeaseMs, gatewayProbe, runRecoveryCommand } from './ha-recovery-runtime.mjs';

const ACTIONS = Object.freeze({ 'restart-business': 'command', 'restart-guardian': 'guardianCommand' });

function guardianState(state, now, cfg) {
  const pid = state.guardian?.pid;
  const age = now - Date.parse(state.guardian?.at);
  if (!Number.isSafeInteger(pid) || pid < 2 || !(age >= 0)) return 'unknown';
  try { process.kill(pid, 0); }
  catch (e) { return e.code === 'ESRCH' && age >= Math.max(30000,cfg.confirmMs || 0) ? 'dead' : 'unknown'; }
  return age <= Math.max(15000, 3 * (cfg.heartbeatMs || 5000)) ? 'live' : 'unknown';
}

// 手机只能查询电脑决定的动作。不能用请求中的故障编号、账户或自报授权覆盖本机证据。
export function assistPlan({dataRoot,cfg}, now = Date.now()) {
  const rc = cfg.recovery, until = Date.parse(rc?.assist?.until);
  const skip = reason => ({reason});
  if (rc?.enabled !== true || rc.assist?.enabled !== true || !(until > now)) return skip('disabled');
  const ledger = loadRecoveryLedger(dataRoot);
  if (ledger.stoppedByUser || !ledger.enabled) return skip('stopped');
  if (ledger.activeOp?.leaseUntil > now) return skip('busy');
  const state = loadHaState(dataRoot);
  if (state.deployment !== cfg.deployment || state.primary !== cfg.primary || state.node !== cfg.node ||
      ['FENCED','CONFLICT'].includes(state.state) || state.owner !== cfg.node || state.pause !== 'none' || !Number.isSafeInteger(state.epoch) ||
      existsSync(join(dataRoot,'.dsh-pair-required'))) return skip('blocked');
  const hb = gatewayProbe(dataRoot,now);
  if (hb.stopping) return skip('stopped');
  const guardian = guardianState(state,now,cfg);
  if (guardian === 'unknown') return skip('unknown');
  const dead = guardian === 'dead';
  const action = dead ? 'restart-guardian' : 'restart-business';
  const faultKey = faultKeyOf({deployment:cfg.deployment,node:cfg.node,component:dead?'guardian':'gateway',scope:dead?'':String(state.appId)});
  if (!dead) {
    if (!hb.appId || hb.appId !== String(state.appId) || !hb.pid || hb.ageMs == null || hb.ageMs < 0) return skip('unknown');
    if (hb.gatewayOnline && hb.pidAlive) return skip('healthy');
    const last = ledger.ops.findLast(o => o.faultKey === faultKey);
    if (last?.trigger !== 'local' || last.status !== 'failed' ||
        !(now - Date.parse(last.finishedAt) < ledger.budget.windowMs)) return skip('local');
  }
  if (!rc[ACTIONS[action]]?.trim()) return skip('unconfigured');
  if (ledger.faults[faultKey]?.cooldownUntil > now) return skip('cooldown');
  const requestId = [action,state.epoch,state.guardian.pid,ledger.fence].join('-');
  return {action,requestId,faultKey,expiresAt:Math.min(until,now+60000)};
}

/**
 * 纯请求处理（便于离线测试，不涉及 TLS）。返回 { status, body }。
 * env: { dataRoot, cfg, now?, probe?, commandRunner? }
 */
export async function handleAssistRequest({ method = 'GET', url = '/', body = null, env = {} } = {}) {
  const { dataRoot, cfg } = env;
  const now = typeof env.now === 'number' ? env.now : Date.now();
  const path = String(url).split('?')[0];
  if (method === 'GET' && path === '/health') return { status: 200, body: { ok: true } };
  if (method === 'GET' && path === '/status') {
    const r = recoverySummary(loadRecoveryLedger(dataRoot),now);
    return { status:200, body:{ok:true,recovery:{enabled:r.enabled,stoppedByUser:r.stoppedByUser,active:!!r.active,lastStatus:r.lastOp?.status}} };
  }
  const decide = env.decide || assistPlan;
  if (method === 'GET' && path === '/assist/plan') {
    const {action,requestId,expiresAt,reason} = decide(env,now);
    return {status:200,body:{action,requestId,expiresAt,reason}};
  }
  if (method !== 'POST' || path !== '/assist/recovery') return { status: 404, body: { ok: false, error: 'not found' } };

  const b = body && typeof body === 'object' ? body : {};
  const deny = (status, error, extra = {}) => ({ status, body: { ok: false, error, ...extra } });
  // 1) 身份：只接受本部署的配对副机（或配置里显式允许的协助节点）
  if (b.deployment !== cfg.deployment || b.primary !== cfg.primary) return deny(403, '部署/主服务器身份不匹配');
  const executor = String(b.executor || '');
  if (!executor || executor !== cfg.peer) return deny(403, '该节点未被授权协助本机恢复');
  // 2) 本机显式开启协助恢复
  const assist = cfg.recovery && typeof cfg.recovery === 'object' ? cfg.recovery.assist : null;
  if (cfg.recovery?.enabled !== true || assist?.enabled !== true || !(Date.parse(assist.until)>now)) return deny(403, '本机未开启协助恢复（ha.json recovery.assist.enabled）');
  // 3) 只能选本机预置动作
  const action = String(b.action || '');
  const cmdField = ACTIONS[action];
  if (!Object.hasOwn(ACTIONS,action)) return deny(400, '不支持的协助动作');
  const command = String(cfg.recovery[cmdField] || '').trim();
  if (!command) return deny(409, `本机未配置 ${cmdField}，无法执行 ${action}`);
  // 4) 请求必须携带未过期的协助授权（由副机在获得操作者明确授权后附带；本机 assist.enabled 是第二道闸）
  const auth = b.authorization && typeof b.authorization === 'object' ? b.authorization : {};
  const expiresAt = Number(auth.expiresAt || 0);
  if (auth.assist !== true || !(expiresAt > now && expiresAt <= Date.parse(assist.until) && expiresAt <= now+90000) || auth.node !== executor) return deny(403, '协助恢复授权缺失或已过期');

  // 5) 走统一恢复账本：与本地守护互斥、去重、预算、冷却、用户停止保护
  const requestId = String(b.requestId || '');
  const plan = withRecoveryLedger(dataRoot, ledger => {
    if (ledger.stoppedByUser || !ledger.enabled) return {action:'stopped'};
    const prior = ledger.ops.find(o=>o.requestId===requestId && o.executor===executor && ['running','succeeded'].includes(o.status) && (o.status==='succeeded'||o.leaseUntil>now));
    if (requestId && prior) return {action:'dedupe'};
    const choice = decide(env,now);
    if (!requestId || choice.requestId !== requestId || choice.action !== action || !choice.faultKey)
      return {action:choice.reason || 'stale'};
    return planRecovery(ledger, {
      faultKey:choice.faultKey, executor, trigger:'assist', requestId, now,
      authorization:{ assist:true,node:executor,expiresAt }, leaseMs:recoveryLeaseMs(cfg.recovery),
    });
  }, {now});
  if (plan.action !== 'execute') return deny(plan.action === 'dedupe' ? 200 : 409, plan.action, {action:plan.action});
  const { op, fence } = plan;
  const claim = withRecoveryLedger(dataRoot, (ledger) => claimExecution(ledger, { opId: op.id, fence, executor, now: Date.now(), phase: 'assist-restarting' }));
  if (!claim.ok) return deny(409, claim.message, { reason: claim.reason });

  // 6) 执行本机预置命令并等待业务真实就绪（与本地守护同一判定）
  const runner = env.commandRunner || runRecoveryCommand;
  const cmdRes = await runner(command, { timeoutMs: Number(cfg.recovery.commandTimeoutMs) || 120_000 });
  const probe = env.probe || (() => gatewayProbe(dataRoot, Date.now()));
  const deadline = Date.now() + (Number(cfg.recovery.readyTimeoutMs) || 90_000);
  const pollMs = Math.max(500, Number(cfg.recovery.pollMs) || 3000);
  let readiness = { ready: false, reason: '等待恢复结果超时' };
  for (;;) {
    const t = Date.now();
    if (action === 'restart-guardian') {
      const state = loadHaState(dataRoot);
      const ready = guardianState(state,t,cfg)==='live' && Date.parse(state.guardian.at)>=op.startedAtMs;
      readiness = {ready, reason:ready?'守护心跳恢复':'等待新的守护心跳'};
    } else readiness = verifyReadiness(probe(t), { now: t, maxEvidenceAgeMs: Number(cfg.recovery.verifyAgeMs) || 15_000 });
    if (readiness.ready || t >= deadline) break;
    const renew = withRecoveryLedger(dataRoot, (ledger) => renewExecution(ledger, { opId: op.id, fence, executor, now: t }));
    if (!renew.ok) return deny(409, renew.message, { reason: renew.reason });
    await sleep(Math.min(pollMs, Math.max(50, deadline - t)));
  }
  const ok = readiness.ready === true;
  const fin = withRecoveryLedger(dataRoot, (ledger) => finishRecovery(ledger, {
    opId: op.id, fence, executor, ok, now: Date.now(),
    evidence: { ready: ok, reason: readiness.reason, source: 'assist', executor },
    error: ok ? '' : (cmdRes.error ? `恢复命令: ${cmdRes.error}; ${readiness.reason}` : readiness.reason),
  }));
  if (!fin.ok) return deny(409,'执行权已失效');
  return { status: ok ? 200 : 500, body: { ok, action, op: op.id, attempt: op.attempt, command: { ok: cmdRes.ok, code: cmdRes.code ?? null }, readiness, recovery: recoverySummary(loadRecoveryLedger(dataRoot), Date.now()) } };
}

/** 启动 mTLS 管理入口（仅在显式运行本脚本/测试时调用；不随插件自动启动）。 */
export function startAssistServer({ cfg, dataRoot, host = '0.0.0.0', port, commandRunner, log = console } = {}) {
  const p = Number(port ?? cfg.recovery?.assist?.port ?? 18448);
  const peerPin = cfg.pin; // = fingerprint(peer.pem) —— 配对的副机证书指纹
  const server = createServer({
    key: readFileSync(join(cfg.dir, 'node.key')),
    cert: cfg.cert, ca: cfg.ca,
    requestCert: true, rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  }, (req, res) => {
    // 双层校验：CA 验签 + 指纹必须等于配对时固定的副机证书（换证书/别的设备即使同一 CA 也拒绝）
    try {
      const cert = req.socket.getPeerCertificate?.();
      if (!cert || !cert.fingerprint256 || cert.fingerprint256 !== peerPin) {
        res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '对端证书与配对身份不符' })); return;
      }
    } catch { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '无法校验对端证书' })); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      let body = null;
      if (raw) { try { body = JSON.parse(raw); } catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'bad json' })); return; } }
      try {
        const out = await handleAssistRequest({ method: req.method || 'GET', url: req.url || '/', body, env: { dataRoot, cfg, commandRunner } });
        res.writeHead(out.status, { 'content-type': 'application/json' });
        const {ok,action,requestId,expiresAt,reason,error} = out.body;
        if(req.url==='/status') return res.end(JSON.stringify(out.body));
        res.end(JSON.stringify({ok,action,requestId,expiresAt,reason,error}));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '本机恢复证据不可用' }));
      }
    });
  });
  server.listen(p, host, () => log?.log?.(`[HA-ASSIST] mTLS 备用恢复入口监听 ${host}:${p}（assist.enabled=${cfg.recovery?.assist?.enabled === true}）`));
  return server;
}

// CLI
if (process.argv[1] && import.meta.url === new URL('file://' + String(process.argv[1]).replace(/\\/g, '/')).href) {
  const { haConfig, PC_DATA_ROOT, REPO } = await import('./dsh-ha.mjs');
  const cfg = haConfig();
  if (cfg.recovery?.enabled !== true || cfg.recovery.assist?.enabled !== true || !(Date.parse(cfg.recovery.assist.until)>Date.now())) throw Error('协助未授权或已过期，未监听');
  const server = startAssistServer({ cfg, dataRoot: PC_DATA_ROOT });
  const stop = () => { try { server.close(); } catch { /* ignore */ } process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
