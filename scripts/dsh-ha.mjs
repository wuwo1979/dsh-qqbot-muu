/**
 * DSH 主副机控制器（电脑侧）。
 *
 * 职责：持久全双工心跳/事件、双向增量业务同步、状态机推进、授权代次与租约管理、
 * 受控接管、电脑恢复后追平并自动交还。所有跨设备通信复用现有 Tailscale + mTLS + 证书固定，
 * 不共享星星部署的任何身份或数据。
 *
 * 安全边界：缺少独立仲裁或主机明确释放凭证时禁止自动接管，进入受控降级并明确告知维护者。
 */
import {registry,snapshot} from './ha-nodes.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync as _renameSyncFs, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { Agent as HttpsAgent } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { configOf } from '../dist/features/dsh-pair.js';
import {
  defaultHaState, loadHaState, saveHaState, transition, describeStatus,
  isSendAllowed, assertIdentity, HAError, haStatePath,
} from '../dist/features/ha-authority.js';
import {
  issueCommand, validateCommand, verifyAck, describeCommandOutcome,
} from '../dist/features/ha-command.js';
import { pullHistory,pullInbox } from './x21a-history.mjs';
import { compareReceipts } from './x21a-receipts.mjs';
import { syncPair } from './x21a-sync.mjs';
import { openPair } from '../dist/features/dsh-pair.js';
import { exportBusinessDelta, applyBusinessDelta, mergeRecoveryArchive, seedRecoveredCatchup, businessStats } from './dsh-business-merge.mjs';
import { openDuplexJournal, exchangeDuplex, appendEvent, headOf, outgoingPage, confirmPage } from './dsh-duplex-core.mjs';
import { recoveryTick, recoveryConfigured } from './ha-recovery-runtime.mjs';
import { setRecoveryEnabled, loadRecoveryLedger, recoverySummary } from '../dist/features/ha-recovery.js';
import { ArbiterClient } from './ha-arbiter-client.mjs';
import { verifyArbiterGrant } from '../dist/features/ha-arbiter-grant.js';
import {
  issueHandbackRequest, verifyHandbackReceipt, handbackReceiptProvesRelease,
} from '../dist/features/ha-handback.js';

export const REPO = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
export const PAIR_CONFIG = join(REPO, 'secrets', 'muu-pc', 'pair.json');
export const HA_CONFIG = join(REPO, 'secrets', 'muu-pc', 'ha.json');
export const RECOVERY_DB = join(REPO, 'secrets', 'muu-pc', 'recovery.sqlite');
export const DUPLEX_DB = join(REPO, 'secrets', 'muu-pc', 'duplex.sqlite');
export const PC_DATA_ROOT = join(REPO, 'dshqqbot');
const agent = new HttpsAgent({ keepAlive: true, keepAliveMsecs: 5000, maxSockets: 2 });

/** 真实 QQ 业务 AppID（pair.json 的 appId=mock 仅用于隔离配对日志，不能用于正式账本键）。 */
export function businessAppId(cfg = haConfig()) {
  try {
    const p = join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'qqbot-settings', 'desktop', 'im-qqbot.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    if (s && s.appId && /^\d{5,20}$/.test(String(s.appId))) return String(s.appId);
  } catch { /* 回落配对配置 */ }
  return String(cfg.appId);
}

/** 把正式业务的 AppID 写进 HA 状态；pair.json 的 mock 只是配对占位，不能拿来绑定正式 QQ 发信权。 */
export function bindBusinessAppId(state, cfg = haConfig()) {
  state.appId = businessAppId(cfg);
  return state;
}

export function haConfig() {
  const c = configOf(PAIR_CONFIG);
  if (c.deployment !== 'muu' || c.primary !== 'pc' || c.node !== 'pc' || c.peer !== 'x21a')
    throw new HAError('HA_CONFIG_INVALID', '配对身份不是 MuU 电脑主机 / X21A 备用机');
  let opt = {};
  try { opt = JSON.parse(readFileSync(HA_CONFIG, 'utf8')); } catch { /* 无仲裁配置 */ }
  return {
    ...c,
    observers:registry(c,opt.observers),
    heartbeatMs: Math.max(1000, Number(opt.heartbeatSec || 5) * 1000),
    suspectMs: Math.max(3000, Number(opt.suspectSec || 15) * 1000),
    confirmMs: Math.max(6000, Number(opt.confirmSec || 30) * 1000),
    leaseMs: Math.max(10000, Number(opt.leaseSec || 30) * 1000),
    stableMs: Math.max(10000, Number(opt.stableSec || 60) * 1000),
    arbiterUrl: String(opt.arbiterUrl || '').trim(),
    arbiterNodeId: String(opt.arbiterNodeId || 'pc').trim(),
    // 可选独立仲裁部署配置（secrets/muu-pc/arbiter.json）；不存在时保持旧行为，默认不自动接管。
    arbiterConfig: (() => { try { return JSON.parse(readFileSync(join(dirname(HA_CONFIG), 'arbiter.json'), 'utf8')); } catch { return null; } })(),
    // 2026-12-29：本机守护恢复（默认关闭）。只有 ha.json 显式写 recovery.enabled=true 且给出命令才生效。
    recovery: (opt.recovery && typeof opt.recovery === 'object') ? opt.recovery : {},
  };
}

/** 为电脑 primary 建立独立仲裁客户端；仅当 secrets/muu-pc/arbiter.json enabled=true 时生效。 */
export function createPrimaryArbiter(cfg, dataRoot = PC_DATA_ROOT) {
  const ac = cfg?.arbiterConfig;
  if (!ac || ac.enabled !== true) return null;
  if (ac.deployment !== cfg.deployment || ac.node !== cfg.node) throw new HAError('ARBITER_IDENTITY_MISMATCH', '仲裁配置与主副机身份不一致');
  const dir = join(dataRoot, '.qqbot');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ha-arbiter.json'), JSON.stringify({
    required: true, arbiterPublicKeyPem: ac.arbiterPublicKeyPem, account: ac.account,
    deployment: ac.deployment, node: cfg.node,
  }), { mode: 0o600 });
  return new ArbiterClient({
    config: { ...ac, node: cfg.node },
    statePath: join(dir, 'ha-arbiter-record.json'),
    grantPath: join(dir, 'ha-arbiter-grant.json'),
  });
}

/**
 * 整机仲裁结果同步到微信渠道：自动接管/恢复时微信与 QQ 同代次切换；
 * 电脑正常持权期间保留维护者手工 wx-takeover 的独立渠道授权，不被后台续租覆盖。
 */
function syncArbiterWechat(state, { owner, channelState = 'ACTIVE', epoch, leaseExpiresAt = 0, grantId = '' }, nowIso) {
  const cur = state.channels?.wechat;
  const manualActive = owner === state.primary && cur?.owner === state.standby && cur?.source !== 'arbiter' &&
    Number(cur?.leaseExpiresAt || 0) > Date.parse(nowIso);
  if (manualActive) return state;
  const ep = Number.isSafeInteger(epoch) ? epoch : (Number.isSafeInteger(cur?.epoch) ? cur.epoch : 0);
  state.channels = {
    ...(state.channels || {}),
    wechat: {
      owner, state: channelState, epoch: ep,
      leaseExpiresAt: owner === state.primary ? 0 : Math.max(0, Number(leaseExpiresAt) || 0),
      grantId: String(grantId || ''), source: 'arbiter', updatedAt: nowIso,
    },
  };
  return state;
}

/** 把一次仲裁结果落到电脑状态：有有效签名授权才持权；过期/撤销/被他人持有则本地禁发。 */
export function applyPrimaryArbiterResult(state, result, cfg) {
  if (!result) return state;
  cfg = { ...cfg, peer: cfg.peer || state.standby || 'x21a' };
  const nowIso = new Date().toISOString();
  const oldOwner = state.owner, oldEpoch = Number.isSafeInteger(state.epoch) ? state.epoch : 0, oldGrantId = state.grantId;
  if (oldOwner === cfg.peer && !state.standbyOwnershipSeenAt) state.standbyOwnershipSeenAt = nowIso;
  if (result.grant) {
    const g = result.grant;
    if (g.node === cfg.node) {
      // HANDING_BACK 期间即使已 claim 到新 grant，也必须由交还流程在最后增量复核后统一提交 HANDBACK_COMPLETE；
      // 这里不提前改写 owner/epoch/state，避免绕过交还检查或让后台 tick 抢先启用发送。
      if (state.state === 'HANDING_BACK') {
        // 保留 state.arbiter 仍指向副机旧 grant（epoch/grantId），供交还流程核对 pending request；
        // 新 grant 已在本地记录/文件中，交还流程会用 lastArbResult.grant + claim 再次校验后提交。
        return state;
      }
      const sameGrant = oldOwner === cfg.node && oldEpoch === g.epoch && oldGrantId === g.grantId;
      const gateActive = state.recoveryGate?.active === true;
      // 这个 grant 是否为本机已确认并启用过的同一授权（正常续租/有效 grant 复读）。
      const activatedSame = sameGrant && (!state.primaryGrantActivated ||
        (state.primaryGrantActivated.epoch === g.epoch && state.primaryGrantActivated.grantId === g.grantId));
      // 只要有过副机持权/恢复检测/历史代次，或仲裁代次跳过，就必须走恢复核对门，不得凭新 grant 直接发信。
      const recoveryEvidence = oldOwner === cfg.peer || !!state.standbyOwnershipSeenAt ||
        Number.isFinite(Date.parse(state.recoveryDetectedAt || '')) ||
        (oldEpoch >= 1 && !sameGrant) || (g.epoch > 1 && oldEpoch === 0);
      state.owner = cfg.node;
      state.epoch = g.epoch;
      state.grantId = g.grantId;
      state.leaseExpiresAt = g.leaseExpiresAt;
      if (gateActive || (!activatedSame && recoveryEvidence)) {
        // 新获得/恢复场景 grant：先保持隔离阶段 RECOVERING（或原有暂停/FENCED），持久记录检测起点与原因，
        // 后续只由 primaryRecoveryStep 在追平且确认副机已失权/无未决写并过稳定观察期后放行。
        const detectedAt = gateActive && Number.isFinite(Date.parse(state.recoveryGate.detectedAt || ''))
          ? state.recoveryGate.detectedAt
          : (Number.isFinite(Date.parse(state.recoveryDetectedAt || '')) ? state.recoveryDetectedAt : nowIso);
        state.recoveryDetectedAt = detectedAt;
        state.autoHandback = false;
        state.autoTakeover = false;
        state.primaryGrantActivated = null;
        state.recoveryGate = {
          active: true,
          reason: gateActive ? (state.recoveryGate.reason || 'PRIMARY_RECOVERY_IN_PROGRESS')
            : oldOwner === cfg.peer ? 'STANDBY_OWNER'
            : (g.epoch > oldEpoch + 1 || (oldEpoch === 0 && g.epoch > 1)) ? 'HIGHER_EPOCH_OR_NEW_GRANT'
            : 'NEW_PRIMARY_GRANT_AFTER_LEASE_OR_LOSS',
          detectedAt, updatedAt: nowIso, epoch: g.epoch, grantId: g.grantId,
          previousEpoch: gateActive ? (state.recoveryGate.previousEpoch ?? oldEpoch) : oldEpoch,
          previousOwner: gateActive ? (state.recoveryGate.previousOwner ?? oldOwner) : oldOwner,
        };
        if (oldOwner === cfg.peer && !state.standbyOwnershipSeenAt) state.standbyOwnershipSeenAt = nowIso;
        if (state.pause === 'none' && !['CONFLICT', 'HANDING_BACK'].includes(state.state)) state.state = 'RECOVERING';
        state.note = '主机取得新仲裁授权但存在恢复/接管历史：保持隔离禁发，先追平并确认副机已失权、无在途/未决写';
        // 恢复门关闭前微信渠道也不能提前恢复发送；等副机释放并完成追平后再切回主机。
        syncArbiterWechat(state, { owner: cfg.peer, channelState: 'ACTIVE', epoch: g.epoch, leaseExpiresAt: g.leaseExpiresAt, grantId: g.grantId }, nowIso);
      } else {
        // 仅限首次启用（无任何副机/恢复历史，仲裁首授权 epoch1）或本机同一已启用 grant 的正常续租/复读。
        if (state.pause === 'none' && !['CONFLICT', 'HANDING_BACK'].includes(state.state)) {
          state.state = 'ACTIVE';
          state.recoveryDetectedAt = '';
          state.autoHandback = false;
        }
        state.autoTakeover = false;
        state.primaryGrantActivated = {
          epoch: g.epoch, grantId: g.grantId,
          at: activatedSame && state.primaryGrantActivated?.at ? state.primaryGrantActivated.at : nowIso,
        };
        state.recoveryGate = {
          active: false, clearedAt: nowIso, epoch: g.epoch, grantId: g.grantId,
          reason: sameGrant ? 'CONTINUED_GRANT' : 'INITIAL_DEPLOYMENT',
        };
        syncArbiterWechat(state, { owner: cfg.node, channelState: 'ACTIVE', epoch: g.epoch, leaseExpiresAt: 0, grantId: g.grantId }, nowIso);
      }
    } else {
      if (g.node === cfg.peer && !state.standbyOwnershipSeenAt) state.standbyOwnershipSeenAt = nowIso;
      if (state.recoveryGate?.active) state.recoveryGate = { ...state.recoveryGate, active: false, clearedAt: nowIso, reason: 'ARBITER_OWNER_CHANGED' };
      state.primaryGrantActivated = null;
      state.owner = g.node;
      state.epoch = g.epoch;
      state.grantId = g.grantId;
      state.leaseExpiresAt = g.leaseExpiresAt;
      if (state.pause === 'none' && !['CONFLICT', 'RECOVERING', 'HANDING_BACK'].includes(state.state)) state.state = 'STANDBY';
      if (g.node === cfg.peer) syncArbiterWechat(state, { owner: cfg.peer, channelState: 'ACTIVE', epoch: g.epoch, leaseExpiresAt: g.leaseExpiresAt, grantId: g.grantId }, nowIso);
    }
    state.arbiter = { configured: true, reachable: result.status !== 'unreachable', mode: result.status === 'unreachable' ? 'unreachable' : 'active', owner: g.node, epoch: g.epoch, grantId: g.grantId, leaseExpiresAt: g.leaseExpiresAt, at: new Date().toISOString() };
    return state;
  }
  if (['expired', 'revoked', 'fenced', 'held', 'unreachable'].includes(result.status)) {
    const inHandback = state.state === 'HANDING_BACK' && state.owner === cfg.peer;
    const prevArb = { ...(state.arbiter || {}) };
    state.arbiter = {
      configured: true, reachable: !['unreachable', 'held'].includes(result.status), mode: result.status,
      owner: result.owner ?? null, epoch: result.epoch ?? null, grantId: result.grantId ?? null, leaseExpiresAt: result.leaseExpiresAt ?? 0, at: new Date().toISOString(),
    };
    // 交还进行中即使仲裁暂时不可达/结果为空，也保留副机旧 grant 绑定供 pending handback 幂等续做。
    if (inHandback) state.arbiter = { ...state.arbiter, owner: prevArb.owner ?? cfg.peer, epoch: prevArb.epoch ?? state.epoch, grantId: prevArb.grantId ?? null, leaseExpiresAt: prevArb.leaseExpiresAt ?? state.leaseExpiresAt, at: prevArb.at || state.arbiter.at };
    // 没有有效本地授权：若本机此前 ACTIVE 持权，必须禁发（不自动把别节点授权当成自己的）。
    if (state.pause === 'none' && state.owner === cfg.node && state.state === 'ACTIVE') {
      state.state = 'FENCED';
      state.note = '独立仲裁授权不可用：' + result.status + (result.reason ? ' (' + result.reason + ')' : '');
    }
    if (state.pause === 'none' && state.owner === cfg.node && state.recoveryGate?.active === true && state.state === 'RECOVERING') {
      state.state = 'FENCED';
      state.note = '主机恢复核对期间独立仲裁授权暂不可用：保持隔离等待有效新 grant/副机释放';
    }
    if (!inHandback && result.owner && result.owner !== cfg.node) {
      if (result.owner === cfg.peer && !state.standbyOwnershipSeenAt) state.standbyOwnershipSeenAt = nowIso;
      if (state.recoveryGate?.active) state.recoveryGate = { ...state.recoveryGate, active: false, clearedAt: nowIso, reason: 'ARBITER_OWNER_CHANGED' };
      state.primaryGrantActivated = null;
      state.owner = result.owner;
      if (result.epoch) state.epoch = result.epoch;
      if (result.grantId) state.grantId = result.grantId;
      state.leaseExpiresAt = result.leaseExpiresAt || 0;
      // 主机恢复后发现副机仍持有效仲裁授权：立即进入恢复隔离阶段，只能追平，不能再发信。
      if (state.pause === 'none' && !['CONFLICT', 'HANDING_BACK'].includes(state.state)) {
        state.state = 'RECOVERING';
        state.autoHandback = true;
        state.note = '主机恢复：副机仍持有效独立仲裁授权，本机已隔离发信并开始追平';
      }
      if (result.owner === cfg.peer) {
        syncArbiterWechat(state, { owner: cfg.peer, channelState: 'ACTIVE', epoch: state.epoch, leaseExpiresAt: state.leaseExpiresAt, grantId: state.grantId }, nowIso);
      }
    } else if (!inHandback && state.state === 'FENCED' && ['expired', 'revoked', 'fenced', 'held'].includes(result.status)) {
      syncArbiterWechat(state, { owner: cfg.node, channelState: 'FENCED', epoch: state.epoch, leaseExpiresAt: 0, grantId: state.grantId }, nowIso);
    }
  }
  return state;
}

const NODE_HOST_PATTERNS = { x21a: /^vivo[ _-]X21A$/i, tb132fu: /^pad-pro-2022/i };
const addressCache = new Map();
/** 按节点名解析在线备用端（手机优先；平板为可选第二微信备用）。 */
export function phoneAddress(node = 'x21a') {
  const key = String(node || 'x21a');
  const hit = addressCache.get(key);
  if (hit && Date.now() < hit.validUntil) return hit.address;
  const pattern = NODE_HOST_PATTERNS[key];
  if (!pattern) throw new Error('未知备用节点 ' + key);
  const hosts = JSON.parse(execFileSync('tailscale', ['status', '--json'], { windowsHide: true, encoding: 'utf8', timeout: 7000 }));
  const peers = Object.values(hosts.Peer || {}).filter((p) => p.OS === 'android' && pattern.test(p.HostName) && p.Online);
  if (peers.length !== 1) throw new Error('Tailscale 需要一台在线的 ' + key);
  const address = peers[0].TailscaleIPs[0];
  addressCache.set(key, { address, validUntil: Date.now() + 30000 });
  return address;
}

/** 节点定向传输身份：原备用手机沿用既有配对；平板等第二备用需在主机的 peers/<node>.json 单独配对（含各自 pin/证书与部署绑定）。 */
export function nodeTransport(c = haConfig(), node = 'x21a') {
  if (node === c.peer || node === 'x21a') {
    return { host: phoneAddress(node), pin: c.pin, cert: c.cert, ca: c.ca, dir: c.dir, nodeKeyPath: join(c.dir, 'node.key') };
  }
  const file = join(c.dir, 'peers', node + '.json');
  let o;
  try { o = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('备用节点 ' + node + ' 未与主机配对：缺少 ' + file); }
  if (String(o.node || '') !== node) throw new Error('备用节点配对文件身份不符：' + file);
  if (o.deployment !== undefined && c.deployment !== undefined && o.deployment !== c.deployment) throw new Error('备用节点部署不一致：' + node);
  if (String(o.primary || c.primary) !== String(c.primary)) throw new Error('备用节点主服务器绑定不一致：' + node);
  if (typeof o.pin !== 'string' || !o.pin) throw new Error('备用节点缺少证书指纹：' + node);
  let cert = o.cert, ca = o.ca;
  try { cert = readFileSync(join(c.dir, 'peers', node + '.cert')); ca = o.ca ? readFileSync(join(c.dir, 'peers', node + '.ca')) : c.ca; } catch { /* 允许内联 PEM */ }
  return { host: phoneAddress(node), pin: o.pin, cert: cert || c.cert, ca: ca || c.ca, dir: c.dir, nodeKeyPath: o.keyPath || join(c.dir, 'node.key') };
}

/** 按节点发起到备用端的 HTTPS 控制/同步请求（节点定向，不会回退到默认手机地址）。 */
export function nodeCall(cmd, frame, { cfg = haConfig(), node = 'x21a', timeoutMs = 12000 } = {}) {
  const t = nodeTransport(cfg, node);
  return phoneCall(cmd, frame, { ...cfg, pin: t.pin, cert: t.cert, ca: t.ca, nodeKeyPath: t.nodeKeyPath }, t.host, timeoutMs);
}

export function phoneCall(cmd, frame, c = haConfig(), host = phoneAddress(), timeoutMs = 12000, jpeg = false) {
  return new Promise((ok, fail) => {
    const body = frame === undefined ? undefined : JSON.stringify(frame);
    const req = httpsRequest({
      host, port: 18446, path: '/' + cmd, method: 'POST', agent, headers:jpeg?{accept:'image/jpeg'}:{},
      key: readFileSync(c.nodeKeyPath || join(c.dir, 'node.key')), cert: c.cert, ca: c.ca,
      rejectUnauthorized: true,
      checkServerIdentity: (_, cert) => cert.fingerprint256 === c.pin ? undefined : Error('备用端证书不匹配'),
      signal: AbortSignal.timeout(timeoutMs),
    }, (res) => {
      if(jpeg && res.statusCode===200 && res.headers['content-type']==='image/jpeg'){
        const chunks=[];let size=0;
        res.on('data',chunk=>{size+=chunk.length;if(size>16*1024*1024)res.destroy(Error('image too large'));else chunks.push(chunk)});
        res.on('error',fail);
        res.on('end',()=>ok({bytes:Buffer.concat(chunks),cameraMs:Number(res.headers['x-camera-ms'])}));
        return;
      }
      res.on('error',fail);
      let data = '';
      res.on('data', (d) => { data += d; if (data.length > 8 * 1024 * 1024) req.destroy(new Error('response too large')); });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (res.statusCode !== 200) fail(new Error(`${cmd} HTTP ${res.statusCode}: ${j.error || ''}`));
          else ok(j);
        } catch (e) { fail(e); }
      });
    });
    req.on('error',err=>{addressCache.clear();fail(err)});
    req.end(body);
  });
}

export async function arbiterHeartbeat(cfg, state, leaseMs) {
  if (!cfg.arbiterUrl) return { configured: false, reachable: false, mode: 'none', at: '' };
  try {
    if(new URL(cfg.arbiterUrl).protocol!=='https:')throw Error('arbiter requires TLS');
    const r = await fetch(cfg.arbiterUrl, {
      redirect:'error',
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (process.env.DSH_HA_ARBITER_TOKEN || '') },
      body: JSON.stringify({ node: cfg.arbiterNodeId, deployment: cfg.deployment, primary: cfg.primary,
        owner: state.owner, epoch: state.epoch, leaseMs, pause: state.pause, at: Date.now() }),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return { configured: true, reachable: false, mode: 'unreachable', at: new Date().toISOString() };
    const j = await r.json();
    return { configured: true, reachable: true, mode: String(j.mode || 'active'),
      owner: j.owner, epoch: j.epoch, leaseExpiresAt: j.leaseExpiresAt || 0, at: new Date().toISOString() };
  } catch {
    return { configured: true, reachable: false, mode: 'unreachable', at: new Date().toISOString() };
  }
}

/** 持久双工日志（电脑侧）：src=pc / x21a，seq 连续、确认单调、重复幂等。 */
function dbOf(path) {
  try { mkdirSync(dirname(path), { recursive: true }); } catch { /* ignore */ }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  return db;
}

export async function duplexRound(cfg, state, events = []) {
  const db = openDuplexJournal(DUPLEX_DB);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of events) appendEvent(db, cfg.node, headOf(db, cfg.node) + 1, e.kind, e.body);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    const local = headOf(db, cfg.node);
    const remote = headOf(db, cfg.peer);
    const frame = { v: 1, deployment: cfg.deployment, node: cfg.node, peer: cfg.peer,
      ack: remote, events: outgoingPage(db,cfg.node,cfg.peer) };
    let reply;
    try { reply = await phoneCall('duplex', frame, cfg); }
    catch (err) { return { ok: false, reason: 'unreachable', detail: err.message, local, remote }; }
    if (reply.v !== 1 || reply.deployment !== cfg.deployment || reply.node !== cfg.peer || reply.peer !== cfg.node ||
        !Number.isSafeInteger(reply.ack) || reply.ack > local || !Array.isArray(reply.events) || reply.events.length > 16)
      throw new HAError('DUPLEX_BAD_FRAME', '手机返回无效双工帧');
    db.exec('BEGIN IMMEDIATE');
    try {
      confirmPage(db,cfg.node,cfg.peer,reply.ack);
      for (const e of reply.events) appendEvent(db, cfg.peer, e.seq, e.kind, e.body);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    const acks = Array.isArray(reply.acks) ? reply.acks.filter(a => a && typeof a === 'object').slice(0, 16) : [];
    const handbacks = Array.isArray(reply.handbacks) ? reply.handbacks.filter(r => r && typeof r === 'object').slice(0, 16) : [];
    return { ok: true, ack: reply.ack, received: reply.events.length, acks, handbacks,
      state: reply.state, lease: reply.lease?{epoch:reply.lease.epoch,leaseExpiresAt:reply.lease.leaseExpiresAt}:null, lastContactAt: reply.lastContactAt };
  } finally { db.close(); }
}

// ── 暂停/恢复远端确认（绑定 commandId/epoch/owner/目标节点；只有匹配的权威 ACK 才算全局成功） ──
export function commandRecordPath(dataRoot = PC_DATA_ROOT) {
  return join(dataRoot, '.qqbot', 'ha-command.json');
}
export function readCommandRecord(dataRoot = PC_DATA_ROOT) {
  try {
    const r = JSON.parse(readFileSync(commandRecordPath(dataRoot), 'utf8'));
    if (r && r.schema === 1) return { pending: r.pending || null, last: r.last || null };
  } catch { /* ignore */ }
  return { pending: null, last: null };
}
export function writeCommandRecord(dataRoot, record) {
  const p = commandRecordPath(dataRoot);
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ schema: 1, ...record, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  // rename 覆盖：Windows 上目标存在时 rename 失败则先写回原文件（临时文件仍为原子替换语义）。
  try { renameSyncSafe(tmp, p); }
  catch { try { writeFileSync(p, readFileSync(tmp, 'utf8'), { mode: 0o600 }); } finally { try { unlinkSync(tmp); } catch {} } }
}
function renameSyncSafe(from, to) {
  try { _renameSyncFs(from, to); } catch (e) { try { unlinkSync(to); } catch {} _renameSyncFs(from, to); }
}

async function defaultControlTransport(cmd, { dataRoot } = {}) {
  let cfg;
  try { cfg = haConfig(); } catch (e) { return { ok: false, acks: [], reason: 'ha-unconfigured: ' + (e?.message || e) }; }
  try {
    const st = loadHaState(dataRoot || PC_DATA_ROOT);
    // 同一帧先带主机心跳（更新副机对 owner/epoch 的观测），再带控制指令，保证副机 standby 也有代次/owner 上下文。
    const r = await duplexRound(cfg, st, [
      { kind: 'heartbeat', body: JSON.stringify({ owner: st.owner, epoch: st.epoch, gatewayOnline: false, pause: st.pause }) },
      { kind: cmd.kind, body: JSON.stringify(cmd) },
    ]);
    if (!r.ok) return { ok: false, acks: [], reason: r.reason || 'unreachable' };
    return { ok: true, acks: r.acks || [], duplex: r };
  } catch (e) { return { ok: false, acks: [], reason: 'duplex-error: ' + (e?.message || e) }; }
}

/**
 * 执行暂停/恢复并尽量取得副机权威 ACK。
 *  - pause：先本地持久化暂停（立即禁发），再发远端指令；只有匹配 ACK 才宣称“已全部暂停”。
 *  - resume：先发远端指令，只有匹配 ACK 才清除本地暂停并恢复持权；owner 仍为副机时电脑不接管。
 *  - 断链/丢 ACK/旧代 ACK/超时：返回 ok:false, confirmed:false, global:false 与明确说明。
 * transport 可注入（隔离测试使用假传输/假时钟）；默认走现有 mTLS 双工通道。
 */
export async function controlCommand({
  action, dataRoot = PC_DATA_ROOT, state = null, cfg = null,
  transport = null, now = Date.now(), ttlMs = 60000, isConfiguredTransport = null, timeoutMs = 8000,
} = {}) {
  const kind = String(action || '');
  if (!['pause', 'resume'].includes(kind)) throw new HAError('BAD_COMMAND', '仅支持 pause / resume');
  let st = state || loadHaState(dataRoot);
  let record = readCommandRecord(dataRoot);
  const ctxTarget = st.node === st.primary ? st.standby : st.primary;

  if (kind === 'resume' && st.pause === 'none') {
    if (!['FENCED', 'CONFLICT'].includes(st.state))
      return { ok: true, confirmed: true, global: true, action: 'resume', noop: true, state: st.state, pause: st.pause,
        owner: st.owner, epoch: st.epoch, note: '本机当前未暂停，无需恢复' };
    return { ok: false, confirmed: false, global: false, action: 'resume', state: st.state, pause: st.pause,
      owner: st.owner, epoch: st.epoch, reason: 'FENCED_NOT_PAUSED',
      note: '当前处于隔离/冲突状态，恢复业务不能解除，请先处理授权或冲突' };
  }
  if (kind === 'pause' && st.pause === 'pause-all' && st.state === 'FENCED') {
    // 已在本机暂停：不重复写状态；若已有同代次 pending 指令则复用它做幂等重试。
  }

  // 选择/复用 pending 指令：同动作、同代次、同 owner、同目标且未过期才复用 commandId。
  let cmd = null;
  const p = record.pending;
  if (p && p.kind === kind && p.epoch === st.epoch && p.owner === st.owner && p.target === ctxTarget &&
      p.deployment === st.deployment && p.primary === st.primary && Number.isFinite(p.expiresAt) && now <= p.expiresAt)
    cmd = p;
  else {
    if (kind === 'pause' && !(st.pause === 'pause-all' && st.state === 'FENCED')) {
      // 代次/owner 来自发出前状态
    }
    cmd = issueCommand(st, kind, { target: ctxTarget, now, ttlMs });
  }

  let localState = st;
  if (kind === 'pause') {
    // 先本地暂停：立即阻止本机发信。
    localState = transition(st, 'PAUSE_ALL', { pause: 'pause-all', reason: '主副机首页暂停全部业务' });
    saveHaState(dataRoot, localState);
    st = localState;
    record.pending = cmd;
    record.last = { commandId: cmd.commandId, kind, status: 'pending', at: new Date(now).toISOString() };
    writeCommandRecord(dataRoot, record);
  } else {
    record.pending = cmd;
    record.last = { commandId: cmd.commandId, kind, status: 'pending', at: new Date(now).toISOString() };
    writeCommandRecord(dataRoot, record);
  }

  // 发送并校验 ACK。transport 失败/超时/丢 ACK 都归为未确认。
  let reply = null, transportError = '';
  let timeoutTimer = null;
  try {
    const fn = transport || defaultControlTransport;
    reply = await Promise.race([
      Promise.resolve(fn(cmd, { dataRoot, state: st, cfg, now })),
      new Promise((_, fail) => { timeoutTimer = setTimeout(() => fail(new Error('control-timeout')), Math.max(1, timeoutMs)); }),
    ]);
  } catch (e) { transportError = String(e?.message || e); }
  finally { if (timeoutTimer) clearTimeout(timeoutTimer); }
  const acks = Array.isArray(reply?.acks) ? reply.acks : [];
  let ack = null, ackCheck = { ok: false, reason: '' };
  if (acks.length) {
    const matching = acks.filter(a => a && a.commandId === cmd.commandId);
    ack = matching.length ? matching[matching.length - 1] : null;
    ackCheck = ack
      ? verifyAck(ack, cmd, { node: cmd.target, epoch: st.epoch, owner: st.owner }, now)
      : { ok: false, reason: transportError || 'NO_MATCHING_ACK' };
  } else {
    ackCheck = { ok: false, reason: transportError || reply?.reason || (reply && reply.ok === false ? 'transport-failed' : 'NO_ACK') };
  }

  // T3-2：提交 ACK 前重读盘面，旧代次 ACK/状态已变化时不得回滚授权代次或覆盖新状态。
  if (ackCheck.ok) {
    let fresh = null;
    try { fresh = loadHaState(dataRoot); } catch { fresh = null; }
    if (!fresh || fresh.node !== st.node || fresh.epoch !== st.epoch || fresh.owner !== st.owner ||
        fresh.state !== st.state || fresh.pause !== st.pause || fresh.deployment !== st.deployment) {
      ackCheck = { ok: false, reason: 'STALE_STATE' };
    }
  }

  let finalLocal = st;
  if (kind === 'resume' && ackCheck.ok) {
    // 本机若仍是 owner，还要确认本机自身（租约/代次/暂停）确实可发信，避免过期租约下误称已恢复持权。
    if (st.owner === st.node && !isSendAllowed({ ...st, pause: 'none', state: 'ACTIVE' }, st.node, now).ok) {
      ackCheck = { ok: false, reason: 'LOCAL_NOT_AUTHORIZED' };
    } else {
      finalLocal = transition(st, 'RESUME', { reason: '主副机首页恢复业务' });
      saveHaState(dataRoot, finalLocal);
    }
  }
  const outcome = describeCommandOutcome(cmd, {
    ack, ackCheck,
    local: { state: finalLocal.state, pause: finalLocal.pause, owner: finalLocal.owner, epoch: finalLocal.epoch },
  });
  if (kind === 'resume' && !ackCheck.ok) {
    outcome.state = st.state; outcome.pause = st.pause; outcome.owner = st.owner; outcome.epoch = st.epoch;
  }
  if (outcome.ok) {
    record.pending = null;
    record.last = { commandId: cmd.commandId, kind, status: 'confirmed', reason: 'OK', at: new Date(now).toISOString(), ack: ack || null };
  } else {
    record.pending = cmd;
    record.last = { commandId: cmd.commandId, kind, status: 'unconfirmed', reason: ackCheck.reason || transportError || 'NO_ACK', at: new Date(now).toISOString(), ack: ack || null };
  }
  writeCommandRecord(dataRoot, record);
  return { ...outcome, command: { commandId: cmd.commandId, kind, epoch: cmd.epoch, owner: cmd.owner, target: cmd.target, expiresAt: cmd.expiresAt }, lastCommand: record.last };
}

// ── 自动交还（独立仲裁）：主机追平后经可信双工请求副机停接/停网关/主动 release，主机 claim 新代次后才激活 ──
export function handbackRecordPath(dataRoot = PC_DATA_ROOT) {
  return join(dataRoot, '.qqbot', 'ha-handback.json');
}
export function readHandbackRecord(dataRoot = PC_DATA_ROOT) {
  try {
    const r = JSON.parse(readFileSync(handbackRecordPath(dataRoot), 'utf8'));
    if (r && r.schema === 1) return { pending: r.pending || null, released: r.released === true, lastReceipt: r.lastReceipt || null, last: r.last || null };
  } catch { /* ignore */ }
  return { pending: null, released: false, lastReceipt: null, last: null };
}
export function writeHandbackRecord(dataRoot, record) {
  const p = handbackRecordPath(dataRoot);
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ schema: 1, ...record, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  try { renameSyncSafe(tmp, p); }
  catch { try { writeFileSync(p, readFileSync(tmp, 'utf8'), { mode: 0o600 }); } finally { try { unlinkSync(tmp); } catch {} } }
}

/**
 * 判断此刻能否进入/继续交还。追平未完成、在途未清、观察期未到、仲裁不可达或仍由他人持权都返回不可交还。
 */
export function handbackEligibility(state, cfg, { pending = 0, inFlight = 0, now = Date.now(), duplexOk = true, arbiterResult = null, explicitReady = false } = {}) {
  if (state.pause !== 'none') return { ok: false, reason: 'PAUSED' };
  if (state.state === 'CONFLICT') return { ok: false, reason: 'CONFLICT' };
  if (state.owner !== cfg.peer) return { ok: false, reason: 'NOT_STANDBY_OWNER' };
  if (!duplexOk) return { ok: false, reason: 'DUPLEX_UNREACHABLE' };
  if (state.state !== 'RECOVERING' && state.state !== 'HANDING_BACK') return { ok: false, reason: 'NOT_RECOVERING' };
  let mode = '';
  if (arbiterResult) {
    if (arbiterResult.status !== 'held') return { ok: false, reason: arbiterResult.status === 'unreachable' ? 'ARBITER_UNREACHABLE' : 'ARBITER_NOT_HOLDING' };
    if (arbiterResult.owner !== cfg.peer) return { ok: false, reason: 'WRONG_STANDBY_OWNER' };
    if (arbiterResult.epoch !== state.epoch) return { ok: false, reason: 'STALE_ARBITER_RESULT' };
    if (!arbiterResult.grantId || arbiterResult.grantId !== state.arbiter?.grantId) return { ok: false, reason: 'ARBITER_GRANT_MISMATCH' };
    mode = 'arbiter';
  } else if (explicitReady) {
    if (!state.autoHandback) return { ok: false, reason: 'AUTO_HANDBACK_DISABLED' };
    mode = 'explicit';
  } else return { ok: false, reason: 'NO_RECOVERY_AUTHORITY' };
  if (Number(pending || 0) > 0 || Number(inFlight || 0) > 0 || Number(state.inFlight?.count || 0) > 0)
    return { ok: false, reason: 'CATCHUP_PENDING' };
  if (!recoveryObservationReady(state, cfg, now)) return { ok: false, reason: 'OBSERVATION_PENDING' };
  return { ok: true, reason: 'OK', mode };
}

async function defaultHandbackTransport(request, { dataRoot = PC_DATA_ROOT } = {}) {
  let cfg;
  try { cfg = haConfig(); } catch (e) { return { ok: false, receipts: [], reason: 'ha-unconfigured: ' + (e?.message || e) }; }
  try {
    const st = loadHaState(dataRoot);
    const r = await duplexRound(cfg, st, [{ kind: 'handback', body: JSON.stringify(request) }]);
    if (!r.ok) return { ok: false, receipts: [], reason: r.reason || 'unreachable' };
    return { ok: true, receipts: r.handbacks || [], duplex: r };
  } catch (e) { return { ok: false, receipts: [], reason: 'duplex-error: ' + (e?.message || e) }; }
}

/**
 * 执行一次自动交还尝试（可被守护每轮调用，任何中断可幂等重试）：
 *  - 前置：已追平（state.sync.pending=0/inFlight=0）、HANDING_BACK、仲裁结果仍为副机持有且 epoch/grantId 匹配；
 *  - 复用/生成签名 handback 请求并通过双工发送；验签回执 + 强证据（停网关/清零/已 release）；
 *  - 回执成功后做最后增量复核，再让电脑仲裁客户端 claim 新 epoch；只有 claim 成功且验签/epoch 递增才 HANDBACK_COMPLETE；
 *  - 发送丢失、回执无效、最后增量未净、仲裁不可达/仍被持有：全部保持非 ACTIVE、不启用发送，下轮用同一 requestId 重试。
 * 依赖通过参数注入，隔离测试使用假传输/假同步；默认走真实双工与仲裁客户端。
 */
export async function attemptArbiterHandback({
  cfg, state, dataRoot = PC_DATA_ROOT, arbiterResult, now = Date.now(),
  sendHandback = null, claimArbiter = null, syncTail = null, readState = null, saveState = null,
  isTailReconciled = reconciled,
} = {}) {
  const ac = cfg?.arbiterConfig;
  if (!ac || ac.enabled !== true || !ac.privateKeyPem || !ac.peerPublicKeyPem || !ac.arbiterPublicKeyPem)
    return { ok: false, stage: 'config', reason: 'ARBITER_HANDBACK_NOT_CONFIGURED' };
  if (!state || state.pause !== 'none' || state.owner !== cfg.peer || state.state !== 'HANDING_BACK')
    return { ok: false, stage: 'precondition', reason: 'NOT_READY_FOR_HANDBACK' };
  if (Number(state.sync?.pending || 0) > 0 || Number(state.inFlight?.count || 0) > 0 || (Array.isArray(state.inFlight?.ids) && state.inFlight.ids.length > 0))
    return { ok: false, stage: 'precondition', reason: 'CATCHUP_PENDING' };
  if (!Number.isFinite(now)) now = Date.now();
  const read = readState || (() => loadHaState(dataRoot));
  const save = saveState || ((s) => saveHaState(dataRoot, s));
  let record = readHandbackRecord(dataRoot);
  // 正常路径：仲裁结果仍是副机持有的当前 grant。恢复路径：上次已成功 claim 新代次但未来得及提交本地状态，此时须已有 released 回执。
  let phoneGrantId = null;
  if (arbiterResult && arbiterResult.status === 'held' && arbiterResult.owner === cfg.peer &&
      arbiterResult.epoch === state.epoch && arbiterResult.grantId && arbiterResult.grantId === state.arbiter?.grantId) {
    phoneGrantId = arbiterResult.grantId;
  } else if (arbiterResult && arbiterResult.granted === true && arbiterResult.grant &&
             arbiterResult.grant.node === cfg.node && arbiterResult.grant.epoch > state.epoch &&
             record.released === true && record.pending && record.pending.epoch === state.epoch &&
             record.pending.owner === cfg.peer && record.pending.grantId === state.arbiter?.grantId) {
    phoneGrantId = record.pending.grantId;
  } else return { ok: false, stage: 'precondition', reason: 'ARBITER_NOT_HOLDING_CURRENT_GRANT' };
  const bindingMatches = (req) => !!(req && req.v === 1 && req.kind === 'handback-request' &&
    req.deployment === cfg.deployment && req.primary === cfg.primary && req.standby === cfg.peer &&
    req.owner === cfg.peer && req.target === cfg.peer && req.issuer === cfg.primary &&
    req.epoch === state.epoch && req.grantId === phoneGrantId);
  let req = record.pending;
  if (!bindingMatches(req) || (!record.released && now > req.expiresAt)) {
    req = issueHandbackRequest({
      deployment: cfg.deployment, primary: cfg.primary, standby: cfg.peer,
      epoch: state.epoch, grantId: phoneGrantId, now, ttlMs: 120_000,
      privateKeyPem: ac.privateKeyPem,
    });
    record = { pending: req, released: false, lastReceipt: null, last: { requestId: req.requestId, status: 'requested', at: new Date(now).toISOString() } };
    writeHandbackRecord(dataRoot, record);
  }
  const failAt = (stage, reason, extra = {}) => {
    record = { ...record, pending: req, last: { requestId: req.requestId, status: 'incomplete', stage, reason, at: new Date(now).toISOString() } };
    writeHandbackRecord(dataRoot, record);
    return { ok: false, stage, reason, request: req, ...extra };
  };
  let reply;
  try {
    const send = sendHandback || defaultHandbackTransport;
    reply = await send(req, { cfg, state, dataRoot, now });
  } catch (e) { return failAt('send', 'HANDBACK_SEND_FAILED:' + String(e?.message || e)); }
  const receipts = Array.isArray(reply?.receipts) ? reply.receipts : (Array.isArray(reply?.handbacks) ? reply.handbacks : []);
  const receipt = receipts.filter((r) => r && r.requestId === req.requestId).at(-1) || null;
  if (!receipt) return failAt('receipt', reply?.reason || 'NO_HANDBACK_RECEIPT');
  const vr = verifyHandbackReceipt(receipt, req, { publicKeyPem: ac.peerPublicKeyPem, now });
  if (!vr.ok) return failAt('verify', vr.reason, { receipt });
  const proof = handbackReceiptProvesRelease(receipt);
  if (receipt.accepted !== true || receipt.released !== true || !proof.ok)
    return failAt('release', receipt.reason || proof.reason || 'RELEASE_NOT_CONFIRMED', { receipt });
  record = { ...record, pending: req, released: true, lastReceipt: receipt };
  writeHandbackRecord(dataRoot, record);

  // 副机已停网关、失权且没有在途/未决写；主机做最后增量复核，未净绝不 claim/启用。
  if (typeof syncTail === 'function') {
    let tail;
    try { tail = await syncTail(); } catch (e) { return failAt('tail', 'TAIL_SYNC_FAILED:' + String(e?.message || e), { receipt }); }
    if (!tail || !tail.ok || !isTailReconciled(tail)) return failAt('tail', 'TAIL_NOT_RECONCILED', { receipt });
  }
  const current = read();
  if (!current || current.updatedAt !== state.updatedAt) return failAt('state', 'STATE_CHANGED_DURING_HANDBACK', { receipt });

  // 主机只在副机已 release 之后向仲裁 claim 新 epoch；失败/不可达/仍被持有则保持隔离，下轮重试。
  let claim;
  try {
    if (typeof claimArbiter !== 'function') throw Error('claim transport missing');
    claim = await claimArbiter();
  } catch (e) { return failAt('claim', 'ARBITER_CLAIM_FAILED:' + String(e?.message || e), { receipt }); }
  if (!claim || claim.granted !== true || !claim.grant) return failAt('claim', 'ARBITER_CLAIM_NOT_GRANTED:' + String(claim?.status || claim?.reason || ''), { receipt, claim });
  const g = claim.grant;
  if (g.node !== cfg.node) return failAt('claim', 'CLAIM_WRONG_NODE', { receipt, claim });
  if (!Number.isSafeInteger(g.epoch) || g.epoch <= state.epoch) return failAt('claim', 'CLAIM_NOT_NEW_EPOCH', { receipt, claim });
  const gv = verifyArbiterGrant(g, { publicKeyPem: ac.arbiterPublicKeyPem, deployment: cfg.deployment, account: ac.account, node: cfg.node, now });
  if (!gv.ok) return failAt('claim', 'BAD_CLAIM_GRANT:' + gv.reason, { receipt, claim });
  let next;
  try {
    next = transition(state, 'HANDBACK_COMPLETE', {
      epoch: g.epoch, deployment: cfg.deployment, primary: cfg.primary,
      reason: '副机主动释放仲裁授权并停网关，主机追平后取得新代次自动交还',
    });
  } catch (e) { return failAt('transition', 'HANDBACK_TRANSITION_FAILED:' + String(e?.message || e), { receipt, claim }); }
  next = {
    ...next, owner: cfg.node, epoch: g.epoch, grantId: g.grantId, leaseExpiresAt: g.leaseExpiresAt,
    autoTakeover: false, autoHandback: false, recoveryDetectedAt: '',
    channels: { ...(next.channels || {}), wechat: { owner: cfg.node, state: 'ACTIVE', epoch: g.epoch, leaseExpiresAt: 0, grantId: g.grantId, source: 'arbiter', updatedAt: new Date(now).toISOString() } },
    recoveryGate: { active: false, clearedAt: new Date(now).toISOString(), epoch: g.epoch, grantId: g.grantId, reason: 'HANDBACK_COMPLETE' },
    primaryGrantActivated: { epoch: g.epoch, grantId: g.grantId, at: new Date(now).toISOString() },
    arbiter: { configured: true, reachable: true, mode: 'active', owner: cfg.node, epoch: g.epoch, grantId: g.grantId, leaseExpiresAt: g.leaseExpiresAt, at: new Date(now).toISOString() },
    note: '主机恢复并追平，副机已停网关并主动释放仲裁授权，主机取得新代次后自动恢复业务',
  };
  try { save(next); } catch (e) { return failAt('save', 'STATE_SAVE_FAILED:' + String(e?.message || e), { receipt, claim, grant: g }); }
  record = { pending: null, released: false, lastReceipt: receipt, last: { requestId: req.requestId, status: 'complete', oldEpoch: state.epoch, newEpoch: g.epoch, at: new Date(now).toISOString() } };
  writeHandbackRecord(dataRoot, record);
  return { ok: true, state: next, request: req, receipt, claim, grant: g };
}

/**
 * 核对副机已失权且没有未决写（主机凭仲裁新 grant 恢复时使用，不依赖副机主动 handback 回执）。
 * 证据来自副机 /status 的网关状态 + 工作账本；任何一项缺失/不满足都 fail-closed。
 */
export function phoneRecoveryProof(phone, grant) {
  const bad = (reason) => ({ ok: false, reason });
  if (!phone || typeof phone !== 'object') return bad('PHONE_STATUS_MISSING');
  if (phone.standbyOnly !== true) return bad('PHONE_NOT_STANDBY_ONLY');
  // phase 是副机 DSH/WEB 子进程状态：显式交还后副机可能已回到 standby（phase=ready）但 QQ 网关未授权；
  // 因此不要求进程一定 idle，只用 gateway 的 enabled/authorized/online 与旧 epoch 证明其已失权、不能发信。
  if (typeof phone.phase !== 'string' || !phone.phase) return bad('PHONE_PHASE_MISSING');
  const q = phone.qq;
  if (!q || typeof q !== 'object') return bad('PHONE_GATEWAY_STATUS_MISSING');
  if (q.enabled !== false || q.authorized !== false || q.online !== false) return bad('PHONE_STILL_AUTHORIZED');
  if (!Number.isSafeInteger(q.epoch) || q.epoch < 0 || q.epoch >= grant.epoch) return bad('PHONE_EPOCH_NOT_RELEASED');
  const wx = phone.wx;
  if (!wx || typeof wx !== 'object') return bad('PHONE_WX_STATUS_MISSING');
  if (wx.enabled !== false || wx.authorized !== false) return bad('PHONE_WX_STILL_AUTHORIZED');
  if (Number(wx.inFlight || 0) > 0 || Number(wx.queued || 0) > 0) return bad('PHONE_WX_WORK_PENDING');
  const w = phone.work;
  if (!w || typeof w !== 'object') return bad('PHONE_WORK_STATUS_MISSING');
  if (Number(w.unresolvedWrites || 0) > 0) return bad('PHONE_UNRESOLVED_WRITES');
  if (Number(w.inFlight || 0) > 0 || Number(w.pendingWrites || 0) > 0) return bad('PHONE_WORK_PENDING');
  return { ok: true, reason: 'OK' };
}

/**
 * 主机新获得仲裁 grant 后的恢复核对步骤（守护每轮调用；可注入同步/状态用于隔离测试）：
 *  - 只在持久 recoveryGate.active（applyPrimaryArbiterResult 设置）时运行，绝不凭 grant 直接发信；
 *  - 必须先通过 mTLS/双工可达性、逐表业务同步/回执对账（reconciled），并核到副机进程已停、
 *    网关失权（enabled/authorized/online=false，旧 epoch < 主机新 epoch）、在途/未决写为 0；
 *  - 稳定观察期从持久 recoveryDetectedAt 起算；任何条件缺失/副机不可达/仍有未决写都只返回等待，
 *    状态保持 RECOVERING/FENCED 且发信闸门拒绝，下一轮继续重试或等待人工处理。
 * action: waiting | catchup | observing | state-changed | complete
 */
export async function primaryRecoveryStep({
  cfg, state, dataRoot = PC_DATA_ROOT, arbiterResult, duplexOk = true, now = Date.now(),
  sync, readState = null, saveState = null, isTailReconciled = reconciled,
} = {}) {
  const read = readState || (() => loadHaState(dataRoot));
  const save = saveState || ((s) => saveHaState(dataRoot, s));
  const mk = (action, st, reason, extra = {}) => {
    if (st && st.recoveryGate?.active === true) {
      st.recoveryGate = { ...st.recoveryGate, lastCheckAt: new Date(now).toISOString(), lastReason: reason };
    }
    return { action, state: st, reason, ...extra };
  };
  let st = state;
  if (!cfg?.arbiterConfig || cfg.arbiterConfig.enabled !== true) return mk('waiting', st, 'ARBITER_NOT_CONFIGURED');
  if (!st || st.owner !== cfg.node || st.recoveryGate?.active !== true) return mk('waiting', st, 'NO_PRIMARY_RECOVERY_GATE');
  if (st.pause !== 'none') return mk('waiting', st, 'PAUSED');
  if (st.state === 'CONFLICT') return mk('waiting', st, 'CONFLICT');
  if (typeof sync !== 'function') return mk('waiting', st, 'NO_SYNC');
  // 仲裁结果必须仍是本机、本 epoch/grantId 的有效签名授权，且未过期；否则保持隔离等待。
  const ac = cfg.arbiterConfig, g = arbiterResult?.grant;
  if (!g || g.node !== cfg.node || g.epoch !== st.epoch || g.grantId !== st.grantId)
    return mk('waiting', st, 'ARBITER_NOT_HOLDING_PRIMARY_GRANT');
  const gv = verifyArbiterGrant(g, {
    publicKeyPem: ac.arbiterPublicKeyPem, deployment: cfg.deployment,
    account: ac.account, node: cfg.node, now,
  });
  if (!gv.ok) return mk('waiting', st, 'ARBITER_GRANT_INVALID:' + gv.reason);
  if (!duplexOk) return mk('waiting', st, 'DUPLEX_UNREACHABLE');
  let synced;
  try { synced = await sync(); }
  catch (e) { return mk('catchup', st, 'SYNC_FAILED:' + String(e?.message || e), { pending: 1 }); }
  if (!synced || typeof synced !== 'object') return mk('catchup', st, 'SYNC_FAILED:empty-result', { pending: 1 });
  const pending = Number(!isTailReconciled(synced)) + (synced.historyError ? 1 : 0) +
    (synced.phoneToPcError ? 1 : 0) + (synced.pcToPhoneError ? 1 : 0) +
    (synced.pairError ? 1 : 0) + (synced.receiptError ? 1 : 0);
  st.sync = {
    ...(st.sync || {}), seq: synced.pair?.local || 0, ack: synced.pair?.ack || 0,
    pending, lagMs: 0, lastSyncAt: new Date(now).toISOString(),
  };
  const inFlightNow = Number(st.inFlight?.count || 0) + (Array.isArray(st.inFlight?.ids) ? st.inFlight.ids.length : 0);
  if (pending > 0 || inFlightNow > 0) return mk('catchup', st, 'CATCHUP_PENDING', { pending: Math.max(pending, inFlightNow), synced });
  const proof = phoneRecoveryProof(synced.phone, g);
  if (!proof.ok) return mk('waiting', st, proof.reason, { pending: 0, synced });
  if (!Number.isFinite(Date.parse(st.recoveryDetectedAt || '')) || !recoveryObservationReady(st, cfg, now))
    return mk('observing', st, 'OBSERVATION_PENDING', { pending: 0, synced });
  const current = read();
  if (!current || current.updatedAt !== st.updatedAt)
    return mk('state-changed', st, 'STATE_CHANGED_DURING_PRIMARY_RECOVERY', { pending: 0, synced });
  const atIso = new Date(now).toISOString();
  st = transition(st, 'CATCHUP_COMPLETE', {
    deployment: cfg.deployment, primary: cfg.primary,
    reason: '主机新取得仲裁授权：副机已失权且数据追平、无在途/未决写，过稳定观察期后恢复业务',
  });
  st = {
    ...st, owner: cfg.node, state: 'ACTIVE', autoTakeover: false, autoHandback: false,
    recoveryDetectedAt: '',
    recoveryGate: {
      active: false, clearedAt: atIso, epoch: st.epoch, grantId: st.grantId,
      reason: 'PRIMARY_RECOVERY_CONFIRMED', previousEpoch: state.recoveryGate?.previousEpoch,
      previousOwner: state.recoveryGate?.previousOwner, detectedAt: state.recoveryDetectedAt || state.recoveryGate?.detectedAt,
    },
    primaryGrantActivated: { epoch: st.epoch, grantId: st.grantId, at: atIso },
    channels: { ...(st.channels || {}), wechat: { owner: cfg.node, state: 'ACTIVE', epoch: st.epoch, leaseExpiresAt: 0, grantId: st.grantId, source: 'arbiter', updatedAt: atIso } },
    note: '主机取得新仲裁授权后完成隔离追平，已确认副机失权且无在途/未决写，恢复业务',
    arbiter: { ...(st.arbiter || {}), configured: true, reachable: true, mode: 'active', owner: cfg.node, epoch: st.epoch, grantId: st.grantId, leaseExpiresAt: st.leaseExpiresAt, at: atIso },
  };
  let saved;
  try { saved = save(st); } catch (e) { return mk('waiting', state, 'STATE_SAVE_FAILED:' + String(e?.message || e)); }
  return { action: 'complete', state: saved || st, pending: 0, synced, proof };
}

/**
 * 守护每轮的「独立仲裁恢复 → 追平 → 自动交还」步骤（与 daemonLoop 共用；可注入同步/传输用于隔离全链路测试）。
 * 返回 action: none | catchup | observing | state-changed | complete | handback-pending。
 * 只有 action=complete 才表示主机已凭新仲裁 grant 恢复 ACTIVE/发信；其余状态一律保持隔离。
 */
export async function arbiterRecoveryStep({
  cfg, state, dataRoot = PC_DATA_ROOT, arbiterResult, duplexOk = true, now = Date.now(),
  sync, sendHandback = null, claimArbiter = null, tailSync = null, readState = null, saveState = null,
  isTailReconciled = reconciled,
} = {}) {
  const read = readState || (() => loadHaState(dataRoot));
  const save = saveState || ((s) => saveHaState(dataRoot, s));
  let st = state;
  if (typeof sync !== 'function') return { action: 'none', state: st, reason: 'NO_SYNC' };
  if (!cfg?.arbiterConfig || cfg.arbiterConfig.enabled !== true) return { action: 'none', state: st, reason: 'ARBITER_NOT_CONFIGURED' };
  if (st.pause !== 'none' || st.owner !== cfg.peer) return { action: 'none', state: st, reason: 'NOT_RECOVERING_FOR_STANDBY' };
  if (!duplexOk) return { action: 'none', state: st, reason: 'DUPLEX_UNREACHABLE' };
  const hbRec = readHandbackRecord(dataRoot);
  const heldByPeer = !!(arbiterResult?.status === 'held' && arbiterResult.owner === cfg.peer &&
    arbiterResult.epoch === st.epoch && arbiterResult.grantId && arbiterResult.grantId === st.arbiter?.grantId);
  const claimedForHandback = !!(arbiterResult?.granted === true && arbiterResult.grant?.node === cfg.node &&
    arbiterResult.grant.epoch > st.epoch && hbRec.released === true &&
    hbRec.pending && hbRec.pending.epoch === st.epoch && hbRec.pending.grantId === st.arbiter?.grantId);
  if (!heldByPeer && !claimedForHandback) return { action: 'none', state: st, reason: 'ARBITER_NOT_HOLDING_CURRENT_GRANT' };
  if (st.state !== 'RECOVERING' && st.state !== 'HANDING_BACK') {
    try { st = transition(st, 'PRIMARY_RECOVERED', { deployment: cfg.deployment, primary: cfg.primary }); }
    catch (e) { return { action: 'none', state: st, reason: 'RECOVERY_TRANSITION_FAILED:' + String(e?.message || e) }; }
  }
  // 稳定观察起点：首次检测到主机恢复并确认副机持权；跨轮持久化到 state.recoveryDetectedAt。
  if (!Number.isFinite(Date.parse(st.recoveryDetectedAt || ''))) st.recoveryDetectedAt = new Date(now).toISOString();
  let synced;
  try { synced = await sync(); }
  catch (e) { return { action: 'catchup', state: st, pending: 1, reason: 'SYNC_FAILED:' + String(e?.message || e) }; }
  const pending = Number(!isTailReconciled(synced)) + (synced.historyError ? 1 : 0) +
    (synced.phoneToPcError ? 1 : 0) + (synced.pcToPhoneError ? 1 : 0);
  st.sync = { ...(st.sync || {}), seq: synced.pair?.local || 0, ack: synced.pair?.ack || 0,
    pending, lagMs: 0, lastSyncAt: new Date(now).toISOString() };
  const inFlightNow = Number(st.inFlight?.count || 0);
  if (pending > 0 || inFlightNow > 0) return { action: 'catchup', state: st, pending: Math.max(pending, inFlightNow), synced, reason: 'CATCHUP_PENDING' };
  const eligibility = handbackEligibility(st, cfg, {
    pending, inFlight: inFlightNow, now, duplexOk: true,
    arbiterResult: heldByPeer ? arbiterResult : null, explicitReady: false,
  });
  if (!eligibility.ok && !claimedForHandback) return { action: eligibility.reason === 'OBSERVATION_PENDING' ? 'observing' : 'catchup', state: st, pending, synced, reason: eligibility.reason };
  if (!recoveryObservationReady(st, cfg, now)) return { action: 'observing', state: st, pending, synced, reason: 'OBSERVATION_PENDING' };
  const current = read();
  if (!current || current.updatedAt !== st.updatedAt) return { action: 'state-changed', state: st, pending, synced, reason: 'STATE_CHANGED_DURING_RECOVERY' };
  st = transition(st, 'CATCHUP_COMPLETE', { deployment: cfg.deployment, primary: cfg.primary });
  if (st.state !== 'HANDING_BACK') return { action: 'catchup', state: st, pending, synced, reason: 'NOT_HANDING_BACK' };
  st = save(st); // 落盘 updatedAt，供 attempt 校验交还期间状态未被并发改写
  let hb;
  try {
    hb = await attemptArbiterHandback({
      cfg, state: st, dataRoot, arbiterResult, now, sendHandback, claimArbiter,
      syncTail: tailSync || sync, readState: read, saveState: save, isTailReconciled,
    });
  } catch (e) { hb = { ok: false, stage: 'exception', reason: String(e?.message || e) }; }
  if (hb.ok) return { action: 'complete', state: hb.state, handback: hb, pending: 0, synced };
  return { action: 'handback-pending', state: st, handback: hb, stage: hb.stage, reason: hb.reason, pending, synced };
}

/** 网关实时证据：优先 5s 心跳，缺失时回退事件型 bot-status.json 并标注证据级别。 */
function readBotStatus(dataRoot = PC_DATA_ROOT) {
  let ev = null, hb = null;
  try { ev = JSON.parse(readFileSync(join(dataRoot, '.qqbot', 'bot-status.json'), 'utf8')); } catch { /* ignore */ }
  try { hb = JSON.parse(readFileSync(join(dataRoot, '.qqbot', 'gateway-heartbeat.json'), 'utf8')); } catch { /* ignore */ }
  if (!ev && !hb) return null;
  const base = ev || hb;
  const hbAge = hb ? Date.now() - (Date.parse(hb.at) || 0) : Infinity;
  const evAge = ev ? Date.now() - (Date.parse(ev.at) || 0) : Infinity;
  const evidenceLevel = hb && hbAge >= 0 && hbAge <= 15000 ? 'heartbeat'
    : (ev && evAge >= 0 && evAge <= 5 * 60 * 1000 ? 'event-only' : 'stale-event');
  const online = hb?.stopping ? false : evidenceLevel === 'heartbeat' ? !!hb.online
    : (evidenceLevel === 'event-only' ? !!ev?.online : false);
  return { ...base, online, why: ev?.why || '', evidenceLevel,
    ageMs: evidenceLevel === 'heartbeat' ? hbAge : evAge,
    heartbeatAt: hb?.at || '', eventAt: ev?.at || '' };
}
function pairInfo(cfg) {
  const db = dbOf(join(cfg.dir, 'pair.sqlite'), false);
  try { return db.prepare('SELECT owner,epoch,ack,paired FROM state').get(); }
  catch { return null; }
  finally { db.close(); }
}
function recoveryCounts() {
  if (!existsSync(RECOVERY_DB)) return { mobileMessages: 0, historyRows: 0, pendingReview: 0 };
  const db = dbOf(RECOVERY_DB, false);
  try {
    const hash=createHash('sha256').update(businessAppId()).digest('hex');
    const mobileMessages = db.prepare('SELECT count(*) n FROM mobile_messages WHERE account=?').get(hash).n;
    const historyRows = db.prepare('SELECT count(*) n FROM history WHERE account=?').get(hash.slice(0,24)).n;
    let pendingReview = 0;
    try { pendingReview = db.prepare("SELECT count(*) n FROM history WHERE account=? AND result IN ('review','waiting')").get(hash.slice(0,24)).n; } catch { /* 旧归档无 history 表 */ }
    return { mobileMessages, historyRows, pendingReview };
  } catch { return { mobileMessages: 0, historyRows: 0, pendingReview: 0 }; }
  finally { db.close(); }
}

/** 统一状态查询：区分网关连接、业务归属、同步进度与未验证能力，不把任何状态笼统写成「未知」。 */
export async function haStatus({ cfg = haConfig(), remote = true } = {}) {
  const state = loadHaState(PC_DATA_ROOT);
  bindBusinessAppId(state, cfg);
  assertIdentity(state, { deployment: cfg.deployment, primary: cfg.primary, node: cfg.node });
  const bot = readBotStatus();
  const arbiter = {...state.arbiter,configured:!!cfg.arbiterUrl};
  const age=Date.now()-Date.parse(arbiter.at);
  if(!(age>=0&&age<=cfg.suspectMs))arbiter.reachable=false;
  let phone = null, phoneError = '';
  if (remote) {
    try {
      const status = await phoneCall('status',undefined,cfg,phoneAddress(),1500);
      phone = { phase: status.phase, assistStatus:String(status.assistStatus||"").slice(0,40), standbyOnly: status.standbyOnly,
        observedAt:new Date().toISOString(), lastContactAt:status.lastContactAt, cameraBusy:status.cameraBusy, qq: status.qq, flashConfigured: status.flashConfigured, webReady: status.webReady,
        rssKiB: status.rssKiB, uptimeSec: status.uptimeSec };
    } catch (e) { phoneError = e.message; }
  }
  const nodes=[snapshot({id:cfg.peer,label:cfg.peer.toUpperCase(),priority:0,enabled:true},phone,state.owner)];
  if(remote)nodes.push(...await Promise.all((cfg.observers||[]).map(async node=>{
    let view=null;
    if(node.enabled)try{
      const peer=configOf(join(cfg.dir,'observers',node.id,'pair.json'));
      if(peer.deployment!==cfg.deployment||peer.primary!==cfg.primary||peer.node!==cfg.node||peer.peer!==node.id||peer.pin===cfg.pin)throw Error('identity mismatch');
      view=await phoneCall('status',undefined,peer,node.host,1600);
    }catch{}
    return snapshot(node,view,state.owner);
  })));
  const gatewayOnline = !!bot?.online && bot.evidenceLevel==='heartbeat' && state.owner===cfg.node;
  const evidenceNote = bot?.evidenceLevel === 'event-only' ? '（仅事件状态，暂无实时心跳证据）' : '';
  const staleHint = bot?.evidenceLevel === 'stale-event' ? '；事件状态陈旧且无实时心跳，请同步插件并重启桌面 DSH 后复核' : '';
  const gatewayLabel = gatewayOnline
    ? (state.owner === cfg.peer ? '在线（备用服务器临时接管）' : '在线') + evidenceNote
    : (bot ? `离线/证据不足（${bot.why || 'start-failed'}，${Math.round(bot.ageMs / 1000)} 秒前更新${staleHint}）` : '未启动/状态文件缺失');
  const wechat = (() => {
    try {
      const port = Number(readFileSync(join(REPO, 'wechat-bridge', '.port'), 'utf8').trim());
      return port > 1023 ? { configured: true, port } : { configured: false };
    } catch { return { configured: false }; }
  })();
  const douyin = {
    commentAuthorized: existsSync(join(PC_DATA_ROOT, 'douyin-cookie.json')),
    publishAuthorized: existsSync(join(PC_DATA_ROOT, 'douyin-cookie.json')),
    note: '仅只读核对凭据文件存在；授权有效性以实际平台回执为准',
  };
  const out = describeStatus(state, {
    gateway: { online: gatewayOnline, label: gatewayLabel, why: bot?.why || '', at: bot?.at || '', ageMs: bot?.ageMs ?? null },
    arbiter,
    nodes, phone, phoneError,
    wechat, douyin,
    pair: pairInfo(cfg),
    syncLagMs: state.sync?.lastSyncAt ? Math.max(0, Date.now() - (Date.parse(state.sync.lastSyncAt) || 0)) : null,
    recovery: recoveryCounts(),
    business: businessStats({ dataRoot: PC_DATA_ROOT }),
    // 独立仲裁启用后副机可自主领取/续租；主机恢复时自动走 handback 协议交还，不再依赖旧的明确释放标记。
    autoTakeoverReady: !!(cfg.arbiterConfig && cfg.arbiterConfig.enabled === true),
    autoHandbackReady: state.owner === cfg.peer && (state.autoHandback || !!(cfg.arbiterConfig && cfg.arbiterConfig.enabled === true)),
    autoHandbackInProgress: state.state === 'HANDING_BACK',
    // 2026-12-29：最近一次恢复进度/异常/用户停止状态（账本摘要，不含命令等敏感信息）
    recoveryCoord: (() => {
      const s = recoverySummary(loadRecoveryLedger(PC_DATA_ROOT));
      const configured = recoveryConfigured(cfg);
      // enabled 必须是「本机恢复真的可用」：ledger 未停止 且 enabled=true 且填了 command。
      // ledgerEnabled 保留账本层原始开关，避免把「配置缺失/未启用」误读成自动恢复已开启。
      return {
        ...s,
        ledgerEnabled: s.enabled,
        enabled: s.enabled && configured,
        configured,
        assistEnabled: s.enabled && cfg.recovery?.enabled === true && cfg.recovery.assist?.enabled === true &&
          Date.parse(cfg.recovery.assist.until) > Date.now() &&
          !!String(cfg.recovery.command || cfg.recovery.guardianCommand || '').trim(),
      };
    })(),
  });
  delete out.appId;
  return out;
}

/** 双向增量数据同步：消息历史归档 → 正式业务库合并 → 回执对账 → 业务表双向增量 → 配对日志。 */
export async function syncBusiness({ cfg = haConfig(), full = false, duplex = true, node = 'x21a' } = {}) {
  const result = { ok: true, node, historyAdded: 0, mergedChat: 0, phoneToPc: {}, pcToPhone: {}, receipts: null, duplex: null, pair: null };
  if (duplex && node === 'x21a') {
    try {
      const state = loadHaState(PC_DATA_ROOT);
      result.duplex = await duplexRound(cfg, state, [{ kind: 'heartbeat', body: JSON.stringify({ at: Date.now(), owner: state.owner, epoch: state.epoch }) }]);
    } catch (e) { result.duplex = { ok: false, reason: e.message }; }
  }
  const appId = businessAppId(cfg);
  if(!appId||appId==='mock')throw Error('missing business account');
  const accountHash = createHash('sha256').update(appId).digest('hex');
  // 节点定向：所有请求都发往指定备用端（手机或平板），不会回退到默认手机地址；游标按来源节点隔离。
  const cursorSide = node === 'x21a' ? 'phone' : node;
  const call = (cmd, frame, timeoutMs = 12000) => nodeCall(cmd, frame, { cfg, node, timeoutMs });
  try {
    const status = await call('status');
    // 恢复核对证据：副机网关是否已停/失权、旧 epoch 是否低于主机新 grant、在途/未决写是否清零。
    result.phone = { phase: status?.phase, standbyOnly: status?.standbyOnly, qq: status?.qq || null, wx: status?.wx || null, work: status?.work || null };
    if(status.inboxVersion===1)result.inboxAdded=await pullInbox(RECOVERY_DB,accountHash,cursor=>call('inbox',cursor));
    const archive = await pullHistory(RECOVERY_DB, accountHash, (cursor) => call('history', cursor, 20000));
    result.historyAdded = archive.added;
    {
      const merged=mergeRecoveryArchive({dataRoot:PC_DATA_ROOT,recoveryPath:RECOVERY_DB,account:accountHash});
      if(!merged.ok)throw Error('archive merge failed');
      result.mergedChat=merged.added;
      result.catchupSeed=await seedRecoveredCatchup({dataRoot:PC_DATA_ROOT,recoveryPath:RECOVERY_DB,account:accountHash,appId});
    }
  } catch (e) { result.historyError = e.message; }
  try {
    result.receipts = await compareReceipts(PC_DATA_ROOT, appId, RECOVERY_DB, (cursor) => call('receipts', cursor));
  } catch (e) { result.receiptError = e.message; }
  // 双向业务增量（记录级只增不覆盖；每轮有界，后续轮次按来源节点游标继续）
  try {
    const remoteDelta = await call('business-delta', { cursor: readSyncCursor(cursorSide), limit: 256 });
    if (!remoteDelta?.tables || typeof remoteDelta.done!=='boolean')throw Error('invalid business response');
    if (remoteDelta && remoteDelta.tables) {
      const delta = { ...remoteDelta, id: createHash('sha256').update(JSON.stringify(remoteDelta)).digest('hex').slice(0, 32) };
      result.phoneToPc = applyBusinessDelta({ dataRoot: PC_DATA_ROOT, delta, origin: node });
      if(!result.phoneToPc.ok)throw Error('local merge failed');
      result.morePhone=!remoteDelta.done;
      writeSyncCursor(cursorSide, remoteDelta.cursor);
    }
  } catch (e) { result.phoneToPcError = e.message; }
  try {
    const localDelta = exportBusinessDelta({ dataRoot: PC_DATA_ROOT, cursor: readSyncCursor('pc'), limit: 256 });
    if (!localDelta.done) {
      const delta = { ...localDelta, id: createHash('sha256').update(JSON.stringify(localDelta.tables)).digest('hex').slice(0, 32) };
      result.pcToPhone = await call('business-apply', { delta, origin: cfg.node }, 20000);
      if(!result.pcToPhone.ok)throw Error('remote merge failed');
      result.morePc=true;
      writeSyncCursor('pc', localDelta.cursor);
    }
  } catch (e) { result.pcToPhoneError = e.message; }
  if (node === 'x21a') {
    try {
      const pair = openPair(cfg);
      try { result.pair = await syncPair(pair, (frame) => phoneCall('sync', frame, cfg)); }
      finally { pair.close(); }
    } catch (e) { result.pairError = e.message; }
  }
  if (result.pairError || result.historyError || result.receiptError || result.phoneToPcError || result.pcToPhoneError ||
      result.duplex?.ok === false || result.pair?.ok === false) result.ok = false;
  return result;
}

function cursorPath(side) { return join(REPO, 'secrets', 'muu-pc', `sync-${side}.json`); }
function readSyncCursor(side) {
  try { return JSON.parse(readFileSync(cursorPath(side), 'utf8')); } catch { return {}; }
}
function writeSyncCursor(side, cursor) {
  const p = cursorPath(side);
  try { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(cursor), 'utf8'); } catch { /* ignore */ }
}

/** 持续守护：5s 心跳、15s 疑似、30s 确认、恢复稳定观察后自动交还。 */
export function holdGuardian(dir) {
  const db = new DatabaseSync(join(dir,'ha-daemon.sqlite'));
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch(e) { db.close(); throw new Error('守护已运行或无法取得独占权',{cause:e}); }
  return db;
}
export function primaryReady(root,state,now=Date.now()){
  try {
    const grant=JSON.parse(readFileSync(join(root,'.dsh-pair-required'),'utf8'))
    const r=JSON.parse(readFileSync(join(root,'.qqbot','primary-ready.json'),'utf8'))
    if(grant.mode!=='x21a-exclusive'||!state.appId||grant.account!==createHash('sha256').update(String(state.appId)).digest('hex')||
       grant.epoch!==state.epoch||r.epoch!==state.epoch||r.id!==grant.id||r.account!==grant.account||
       !Number.isSafeInteger(r.pid)||r.pid<2||!(now-r.at>=0&&now-r.at<15000))return false
    process.kill(r.pid,0)
    return true
  }catch{return false}
}
export function reconciled(result){
  return !!(result?.ok && result.pair?.ok && !result.morePhone && !result.morePc && result.receipts &&
    !result.receipts.conflicting && !result.receipts.needsReview &&
    !(result.receipts.phoneOnly>result.receipts.expiredPhoneAck))
}
export async function runDaemon({ once = false, cfg = haConfig() } = {}) {
  if (once) return daemonLoop(true,cfg);
  const lock = holdGuardian(cfg.dir);
  const pidFile = join(cfg.dir,'ha-daemon.pid');
  const id = randomUUID();
  const stopFile = join(cfg.dir,'ha-daemon.stop');
  try {
    writeFileSync(pidFile,String(process.pid),{mode:0o600});
    return await daemonLoop(false,cfg,id,()=>{
      try { return readFileSync(stopFile,'utf8')===id; }
      catch { return false; }
    });
  } finally {
    try { unlinkSync(pidFile); } catch {}
    lock.close();
  }
}
export function stopDaemonAt({ dir, dataRoot = PC_DATA_ROOT } = {}) {
  const pidPath=join(dir,'ha-daemon.pid');
  // 先核验当前守护实例身份（账本里的 guardian.id + pid 文件一致），核验失败绝不写永久停止标记/关闭恢复开关。
  if (!existsSync(pidPath)) throw Error('未发现运行中的守护 PID 文件，身份未核验，未写永久停止');
  const guardian=loadHaState(dataRoot).guardian;
  const pidOnDisk=Number(readFileSync(pidPath,'utf8'));
  if (!guardian?.id || !Number.isSafeInteger(pidOnDisk) || guardian.pid!==pidOnDisk)
    throw Error('守护实例尚未核验，未请求停止');
  writeFileSync(join(dir,'logon.disabled'),'stopped',{mode:0o600});
  setRecoveryEnabled(dataRoot,false);
  writeFileSync(join(dir,'ha-daemon.stop'),guardian.id,{mode:0o600});
  return { id: guardian.id, pid: guardian.pid };
}
function stopDaemon() {
  return stopDaemonAt({ dir: dirname(PAIR_CONFIG), dataRoot: PC_DATA_ROOT });
}
/** 恢复稳定观察判定：起点必须是检测到恢复的时间（state.recoveryDetectedAt），不是守护启动时间。 */
export function recoveryObservationReady(state, cfg, now = Date.now()) {
  const detected = Date.parse(state?.recoveryDetectedAt || '');
  return Number.isFinite(detected) && now - detected > Number(cfg?.stableMs || 0) && detected <= now;
}
async function daemonLoop(once,cfg,id,stopping=()=>false) {
  let state = loadHaState(PC_DATA_ROOT);
  state = bindBusinessAppId(state, cfg);
  state.node = cfg.node;
  let nextPull=0,background=null,lastArchiveAt='',archivePending=false;
  // Do not override the configured handback policy on daemon startup.
  const started = Date.now();
  let localRecovery = null;
  let lastHealthyAt = started;
  let lastSummary = '';
  let primaryArbiter = null, stopArbiterTimer = null, lastArbResult = null;
  try {
    primaryArbiter = createPrimaryArbiter(cfg, PC_DATA_ROOT);
    if (primaryArbiter) stopArbiterTimer = primaryArbiter.start((r) => { lastArbResult = r; });
  } catch (e) { console.error('[HA] arbiter init failed:', e instanceof Error ? e.message : String(e)); }
  while (!stopping()) {
    try {
      state=bindBusinessAppId(loadHaState(PC_DATA_ROOT),cfg);
      if (primaryArbiter && lastArbResult) {
        state = applyPrimaryArbiterResult(state, lastArbResult, cfg);
        // 恢复核对门必须在任何 await/同步前落盘：即使进程立刻崩溃，重启也只能看到隔离态，不会出现磁盘旧 ACTIVE。
        const disk = loadHaState(PC_DATA_ROOT);
        if (state.recoveryGate?.active === true && (
          disk.recoveryGate?.active !== true || disk.owner !== state.owner || disk.state !== state.state ||
          disk.epoch !== state.epoch || disk.grantId !== state.grantId || disk.recoveryDetectedAt !== state.recoveryDetectedAt)) {
          state = saveHaState(PC_DATA_ROOT, state);
        }
      }
      else if (primaryArbiter && !lastArbResult) state.arbiter = { ...(state.arbiter || {}), configured: true, reachable: false, mode: 'starting', at: new Date().toISOString() };
      const revision=state.updatedAt;
      const bot = readBotStatus();
      const gatewayOnline = !!bot?.online && bot.evidenceLevel === 'heartbeat';
      // 独立仲裁客户端（new）已把真实持有者/epoch/grantId 写入 state.arbiter；旧 HTTP 心跳仅作无仲裁客户端时的兼容证据。
      const arbiter = primaryArbiter ? { ...(state.arbiter || {}), configured: true } : await arbiterHeartbeat(cfg, state, cfg.leaseMs);
      state.arbiter = arbiter;
      const duplex = await duplexRound(cfg, state, [
        { kind: 'heartbeat', body: JSON.stringify({ owner: state.owner, epoch: state.epoch, gatewayOnline, pause: state.pause }) },
      ]);
      if(duplex.ok && state.pause==='none' && state.owner===cfg.node && !once && !background && Date.now()>=nextPull){
        nextPull=Date.now()+60000;
        const account=createHash('sha256').update(businessAppId(cfg)).digest('hex');
        background=Promise.resolve().then(async()=>{
          if(businessAppId(cfg)==='mock')throw Error('no business binding');
          if(duplex.state?.inboxVersion===1)await pullInbox(RECOVERY_DB,account,cursor=>phoneCall('inbox',cursor,cfg));
          return pullHistory(RECOVERY_DB,account,cursor=>phoneCall('history',cursor,cfg,phoneAddress(),20000))})
          .then(async()=>{const r=mergeRecoveryArchive({dataRoot:PC_DATA_ROOT,recoveryPath:RECOVERY_DB,account});if(!r.ok)throw Error('merge failed');await seedRecoveredCatchup({dataRoot:PC_DATA_ROOT,recoveryPath:RECOVERY_DB,account,appId:businessAppId(cfg)});lastArchiveAt=new Date().toISOString();archivePending=false})
          .catch(()=>{archivePending=true;console.error('[HA] history retry pending')}).finally(()=>{background=null});
      }
      if (gatewayOnline) lastHealthyAt = Date.now();
      const downMs = Date.now() - lastHealthyAt;
      // 2026-12-29：本机守护恢复（默认关闭；ha.json 的 recovery.enabled=true 才启用）。
      // 恢复执行权、去重、重启预算/冷却、用户主动停止保护都在 ha-recovery 账本里；成功只认新鲜网关心跳+在线。
      const operable=state.pause==='none' && !['FENCED','CONFLICT'].includes(state.state);
      let handledByPrimaryRecovery = false;
      // 主机凭新仲裁 grant 恢复（含副机旧租约过期后的直接 claim）：先隔离追平并确认副机失权/无未决写。
      // 这段先于本机恢复和普通 owner 分支运行，确保不会被 gatewayOnline 直接覆盖成 ACTIVE。
      if (state.owner === cfg.node && state.recoveryGate?.active === true) {
        if (state.state !== 'HANDING_BACK') {
          const rec = await primaryRecoveryStep({
            cfg, state, dataRoot: PC_DATA_ROOT, arbiterResult: lastArbResult, duplexOk: duplex.ok, now: Date.now(),
            sync: () => syncBusiness({ cfg, full: true, duplex: false }),
            readState: () => loadHaState(PC_DATA_ROOT),
            saveState: (s) => saveHaState(PC_DATA_ROOT, s),
          });
          state = rec.state;
          if (rec.action === 'complete') {
            if (once) return { state, duplex, primaryRecovery: rec.action };
            continue;
          }
          if (rec.action === 'state-changed') {
            if (once) return { state: loadHaState(PC_DATA_ROOT), duplex };
            continue;
          }
        }
        handledByPrimaryRecovery = true;
      }
      if (cfg.recovery?.enabled === true && operable && state.owner === cfg.node && !state.recoveryGate?.active && state.state !== 'RECOVERING') {
        // 不让命令超时或等待就绪阻塞双工、同步和守护心跳。
        if (!once && !localRecovery && !existsSync(join(PC_DATA_ROOT,'.dsh-pair-required'))) {
          localRecovery = recoveryTick({ cfg, state, downMs, dataRoot: PC_DATA_ROOT })
            .catch(()=>console.error('[HA] 本机恢复失败，请检查恢复账本'))
            .finally(()=>{localRecovery=null});
        }
      }
      if (operable && !handledByPrimaryRecovery) {
        if (state.owner === cfg.node) {
          state.state = gatewayOnline ? 'ACTIVE' : downMs > cfg.confirmMs ? 'DEGRADED' : downMs > cfg.suspectMs ? 'SUSPECT' : 'ACTIVE';
        } else {
          const explicitReady = duplex.ok && state.owner === cfg.peer && primaryReady(PC_DATA_ROOT,state);
          let handledByArbiter = false;
          if (primaryArbiter && duplex.ok && state.owner === cfg.peer && state.epoch >= 1) {
            const rec = await arbiterRecoveryStep({
              cfg, state, dataRoot: PC_DATA_ROOT, arbiterResult: lastArbResult, duplexOk: duplex.ok, now: Date.now(),
              sync: () => syncBusiness({ cfg, full: true, duplex: false }),
              claimArbiter: async () => { const r = await primaryArbiter.tick(); lastArbResult = r; return r; },
              tailSync: () => syncBusiness({ cfg, full: true, duplex: false }),
              readState: () => loadHaState(PC_DATA_ROOT),
              saveState: (s) => saveHaState(PC_DATA_ROOT, s),
            });
            if (rec.action === 'complete') {
              state = rec.state;
              if (once) return { state, duplex };
              continue;
            }
            if (rec.action === 'handback-pending') {
              state = { ...rec.state, note: '自动交还暂未完成，主机保持隔离/禁发并按原请求幂等重试：' + rec.stage + ':' + rec.reason };
              try { saveHaState(PC_DATA_ROOT, state); } catch { /* 保守保持隔离；下轮重新读取 */ }
              if (once) return { state, duplex, handback: { ok: false, stage: rec.stage, reason: rec.reason } };
              continue;
            }
            if (rec.action !== 'none') { state = rec.state; handledByArbiter = true; }
          }
          if (!handledByArbiter && explicitReady) {
            // 旧「主机明确释放凭证」路径：主机恢复后同步、稳定观察，达到条件再走 /return 显式交还。
            if (state.state !== 'RECOVERING' && state.state !== 'HANDING_BACK') {
              state = transition(state, 'PRIMARY_RECOVERED', { deployment: cfg.deployment, primary: cfg.primary });
            }
            // 稳定观察起点是「首次检测到主机恢复」，不是守护进程启动时间；跨轮次/重启持久化在状态里。
            if (!Number.isFinite(Date.parse(state.recoveryDetectedAt))) state.recoveryDetectedAt = new Date().toISOString();
            const synced = await syncBusiness({ cfg, full: true, duplex: false });
            const pending = Number(!reconciled(synced)) + (synced.historyError ? 1 : 0) +
              (synced.phoneToPcError ? 1 : 0) + (synced.pcToPhoneError ? 1 : 0);
            state.sync = { seq: synced.pair?.local || 0, ack: synced.pair?.ack || 0,
              pending, lagMs: 0, lastSyncAt: new Date().toISOString() };
            const inFlightNow = Number(state.inFlight?.count || 0);
            if (pending === 0 && inFlightNow === 0 && recoveryObservationReady(state, cfg) && loadHaState(PC_DATA_ROOT).updatedAt===revision && state.autoHandback) {
              state = transition(state, 'CATCHUP_COMPLETE', { deployment: cfg.deployment, primary: cfg.primary });
              if (state.state === 'HANDING_BACK') {
              try {
                const grant = JSON.parse(readFileSync(join(PC_DATA_ROOT, '.dsh-pair-required'), 'utf8'));
                if(!primaryReady(PC_DATA_ROOT,state)||grant.epoch!==state.epoch)throw Error('stale readiness');
                const released=await phoneCall('return', grant, cfg);
                if(released.qq?.enabled!==false || released.qq.online!==false || released.qq.epoch!==grant.epoch)
                  throw Error('release unconfirmed');
                const tail=await syncBusiness({cfg,full:true,duplex:false});
                if(!reconciled(tail)||loadHaState(PC_DATA_ROOT).updatedAt!==revision||
                  JSON.parse(readFileSync(join(PC_DATA_ROOT,'.dsh-pair-required'),'utf8')).id!==grant.id)throw Error('tail unconfirmed');
                state = transition(state, 'HANDBACK_COMPLETE', {
                  epoch: state.epoch + 1, deployment: cfg.deployment, primary: cfg.primary,
                  reason: '电脑恢复并追平数据，自动交还业务',
                });
                state.recoveryDetectedAt = '';
                // Commit the owner first. Even if this process dies now the marker still fences the PC.
                saveHaState(PC_DATA_ROOT,state);
                unlinkSync(join(PC_DATA_ROOT,'.dsh-pair-required'));
                if(once)return {state,duplex};
                continue;
              } catch (e) {
                state.state = 'DEGRADED';
                state.note = '自动交还未确认，保持备用机服务至明确释放：' + e.message;
              }
              }
            }
          }
        }
      }
      if(lastArchiveAt)state.sync.lastArchiveAt=lastArchiveAt;
      state.sync.archivePending=archivePending;
      if(existsSync(join(PC_DATA_ROOT,'.qqbot','ha-state.json'))&&loadHaState(PC_DATA_ROOT).updatedAt!==revision){
        if(once)return {state:loadHaState(PC_DATA_ROOT),duplex};
        continue;
      }
      if (!once) state.guardian = {id,pid:process.pid, at:new Date().toISOString()};
      state.lastHeartbeatAt = new Date().toISOString();
      saveHaState(PC_DATA_ROOT, state);
      const summary = `${state.owner}/${state.state}/epoch${state.epoch}/duplex:${duplex.ok ? 'ok' : 'off'}`;
      if (summary !== lastSummary) { console.log('[HA]', summary); lastSummary = summary; }
      if (once) return { state, duplex };
    } catch (e) {
      console.error('[HA] round error:', e instanceof Error ? e.message : String(e));
      if (once) throw e;
    }
    if (once) return { state };
    await sleep(cfg.heartbeatMs);
  }
  try { stopArbiterTimer?.(); } catch {}
}

/** 受控接管：必须有主机明确释放凭证或独立仲裁授权，且 epoch 单调递增。 */
export async function controlledTakeover({ reason = '故障接管', releasedByPrimary = false, arbiterGrant = false, epoch, leaseExpiresAt } = {}) {
  const cfg = haConfig();
  const state = loadHaState(PC_DATA_ROOT);
  assertIdentity(state, { deployment: cfg.deployment, primary: cfg.primary });
  if (state.pause !== 'none') throw new HAError('PAUSED', '维护者已暂停全部业务，禁止接管');
  const nextEpoch = Number.isSafeInteger(epoch) ? epoch : state.epoch + 1;
  const next = transition(state, 'TAKEOVER_GRANTED', {
    epoch: nextEpoch, releasedByPrimary, arbiterGrant,
    leaseExpiresAt, deployment: cfg.deployment, primary: cfg.primary, reason,
  });
  bindBusinessAppId(next, cfg);
  const check=await syncBusiness({ cfg, full: true, duplex: false });
  if(!check.ok||!check.pair?.ok||check.morePhone||check.morePc||!check.receipts||check.receipts.conflicting||check.receipts.needsReview)throw Error('sync pending');
  saveHaState(PC_DATA_ROOT, next);
  return next;
}

export function cliHelp() {
  return `DSH 主副机控制器
  node scripts/dsh-ha.mjs status    只读查看统一状态
  node scripts/dsh-ha.mjs sync      执行一次全双工与业务增量同步
  node scripts/dsh-ha.mjs daemon    持续运行 5 秒心跳、同步与自动交还
  node scripts/dsh-ha.mjs recovery-stop / recovery-enable  停止或重新允许恢复
  node scripts/dsh-ha.mjs once      执行一轮守护逻辑后退出`;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const action = process.argv[2] || 'status';
  (async () => {
    switch (action) {
      case 'status': console.log(JSON.stringify(await haStatus(), null, 2)); break;
      case 'sync': console.log(JSON.stringify(await syncBusiness(), null, 2)); break;
      case 'daemon-stop': stopDaemon(); break;
      case 'recovery-stop':
      case 'recovery-enable':
        setRecoveryEnabled(PC_DATA_ROOT, action === 'recovery-enable');
        const optOut=join(dirname(PAIR_CONFIG),'logon.disabled');
        if(action==='recovery-enable' && existsSync(optOut))unlinkSync(optOut);
        console.log(action === 'recovery-enable' ? '已解除维护停止，仍按配置执行' : '已停止本地与协助恢复');
        break;
      case 'daemon': await runDaemon(); break;
      case 'once': console.log(JSON.stringify(await runDaemon({ once: true }), null, 2)); break;
      default: console.log(cliHelp());
    }
  })().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
}

let cameraActive=false;
export async function captureDevicePhoto(){
  if(cameraActive)throw Error('摄像头正在处理上次请求');
  cameraActive=true;
  try{
    const t=Date.now(),cfg=haConfig(),host=phoneAddress(),start=Date.now();
    const result=await phoneCall('camera',undefined,cfg,host,30000,true);
    const received=Date.now();
    let buf=result.bytes || (result.photo?.b64 && Buffer.from(result.photo.b64,'base64'));
    // 部分 Android 相机在 JPEG EOI 后追加动态照片/传感器尾数据，截到真实 EOI 后再校验完整 JPEG。
    const eoi=buf?.lastIndexOf(Buffer.from([0xff,0xd9]));
    if(eoi>0)buf=buf.subarray(0,eoi+2);
    if(!buf||buf.length<1000||buf.readUInt16BE(0)!==0xffd8||buf.readUInt16BE(buf.length-2)!==0xffd9)throw Error('未收到完整 JPEG，未重试');
    const dir=join(REPO,'data','x21a-camera');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const file=join(dir,'x21a-'+Date.now()+'.jpg');
    writeFileSync(file,buf,{mode:0o600,flag:'wx'});
    return {ok:true,file,out:'照片已保存 '+file,bytes:buf.length,lookupMs:start-t,cameraMs:result.cameraMs??null,
      transferMs:result.bytes?Math.max(0,received-start-result.cameraMs):null,requestMs:received-start,saveMs:Date.now()-received};
  }finally{cameraActive=false}
}
