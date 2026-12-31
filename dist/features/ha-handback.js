/**
 * 主机恢复后「自动交还」的可信请求/回执协议（纯 Node，无第三方依赖）。
 *
 * 传输：复用现有 Tailscale + mTLS + 证书固定的双工通道（kind=handback）；
 * 另外由双方在独立仲裁部署时生成的节点 Ed25519 密钥签名/验签，形成双重绑定：
 *  - 请求绑定 deployment / primary / standby / 当前持权 owner / epoch / grantId / 有效期；
 *  - 回执绑定同一个 requestId 与 epoch / grantId，并必须报告真实停网关、禁发、在途清零；
 *  - 主机只有验签通过且确认副机已 release 后才向仲裁 claim 新 epoch，claim 成功才启用发送。
 * 本模块只做协议校验，不读写文件、不改变任何授权状态。
 */
import { createHash, randomBytes } from 'node:crypto';
import { canonicalJson, signPayloadB64, verifyPayloadB64 } from './ha-arbiter-grant.js';

export const HANDBACK_VERSION = 1;
export const HANDBACK_KIND = 'handback-request';
export const HANDBACK_RECEIPT_KIND = 'handback-receipt';
export const HANDBACK_MAX_TTL_MS = 300_000;
export const HANDBACK_CLOCK_SKEW_MS = 30000;

const HEX_ID = /^[a-f0-9]{16,128}$/;
const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra });

function requestBody(req) {
  const body = { ...req };
  delete body.sig;
  return body;
}

export function handbackRequestFingerprint(req) {
  // 统一用签名覆盖的稳定字段做指纹；调用方保存该指纹即可识别「同 requestId 但内容冲突」。
  try { return createHash('sha256').update(canonicalJson(requestBody(req))).digest('hex'); }
  catch { return ''; }
}

export function issueHandbackRequest({
  deployment, primary, standby, epoch, grantId, requestId, now = Date.now(), ttlMs = 60_000,
  reason = '主机恢复并追平数据，请求交还业务权限', privateKeyPem,
} = {}) {
  if (!deployment || !primary || !standby || primary === standby) throw Error('handback identity incomplete');
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw Error('handback epoch invalid');
  if (!HEX_ID.test(String(grantId || ''))) throw Error('handback grantId invalid');
  if (!privateKeyPem) throw Error('handback primary signing key missing');
  const ttl = Math.max(5000, Math.min(HANDBACK_MAX_TTL_MS, Number(ttlMs) || 60_000));
  const body = {
    v: HANDBACK_VERSION, kind: HANDBACK_KIND,
    requestId: requestId || randomBytes(16).toString('hex'),
    deployment, primary, standby, target: standby, issuer: primary, owner: standby,
    epoch, grantId, issuedAt: now, expiresAt: now + ttl,
    reason: String(reason || '').slice(0, 200),
  };
  return { ...body, sig: signPayloadB64(body, privateKeyPem) };
}

/** 副机校验主机请求；expected 给出本机当前 owner/epoch/grantId 时必须完全一致。 */
export function verifyHandbackRequest(req, opts = {}) {
  if (!req || typeof req !== 'object') return fail('NO_REQUEST');
  if (req.v !== HANDBACK_VERSION || req.kind !== HANDBACK_KIND) return fail('BAD_HANDBACK_VERSION');
  if (!HEX_ID.test(String(req.requestId || ''))) return fail('BAD_REQUEST_ID');
  if (!HEX_ID.test(String(req.grantId || ''))) return fail('BAD_GRANT_ID');
  if (!Number.isSafeInteger(req.epoch) || req.epoch < 1) return fail('BAD_EPOCH');
  if (!Number.isFinite(req.issuedAt) || !Number.isFinite(req.expiresAt) || req.expiresAt <= req.issuedAt ||
      req.expiresAt - req.issuedAt > HANDBACK_MAX_TTL_MS) return fail('BAD_REQUEST_WINDOW');
  if (req.issuer !== req.primary || req.target !== req.standby || req.owner !== req.standby) return fail('BAD_REQUEST_BINDING');
  if (typeof req.sig !== 'string' || !req.sig) return fail('NO_SIGNATURE');
  if (opts.deployment !== undefined && req.deployment !== opts.deployment) return fail('DEPLOYMENT_MISMATCH');
  if (opts.primary !== undefined && req.primary !== opts.primary) return fail('PRIMARY_MISMATCH');
  if (opts.standby !== undefined && req.standby !== opts.standby) return fail('STANDBY_MISMATCH');
  if (opts.issuer !== undefined && req.issuer !== opts.issuer) return fail('ISSUER_MISMATCH');
  if (opts.target !== undefined && req.target !== opts.target) return fail('TARGET_MISMATCH');
  if (opts.epoch !== undefined && req.epoch !== opts.epoch)
    return fail(req.epoch < opts.epoch ? 'STALE_EPOCH' : 'EPOCH_MISMATCH');
  if (opts.grantId !== undefined && req.grantId !== opts.grantId) return fail('GRANT_MISMATCH');
  if (!opts.publicKeyPem) return fail('NO_PRIMARY_PUBLIC_KEY');
  if (!verifyPayloadB64(requestBody(req), req.sig, opts.publicKeyPem)) return fail('BAD_SIGNATURE');
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (now < req.issuedAt - HANDBACK_CLOCK_SKEW_MS) return fail('REQUEST_NOT_YET_VALID');
  if (now > req.expiresAt) return fail('REQUEST_EXPIRED');
  return { ok: true, reason: 'OK', request: req };
}

function receiptBody(receipt) {
  const body = { ...receipt };
  delete body.sig;
  return body;
}

export function buildHandbackReceipt({
  request, node, accepted = false, released = false, reason = '', observed = {}, now = Date.now(), privateKeyPem,
} = {}) {
  if (!request || typeof request !== 'object' || !privateKeyPem) throw Error('handback receipt inputs missing');
  if (!observed || typeof observed !== 'object') throw Error('handback observed state missing');
  const body = {
    v: HANDBACK_VERSION, kind: HANDBACK_RECEIPT_KIND,
    requestId: request.requestId, deployment: request.deployment, primary: request.primary,
    standby: request.standby, target: request.primary, issuer: request.standby, node: request.standby,
    owner: request.standby, epoch: request.epoch, grantId: request.grantId,
    accepted: !!accepted, released: !!released, reason: String(reason || '').slice(0, 200),
    at: now, observed: { ...observed },
  };
  return { ...body, sig: signPayloadB64(body, privateKeyPem) };
}

/** 主机校验副机回执：必须与本次请求逐项绑定并由副机节点密钥签名。 */
export function verifyHandbackReceipt(receipt, request, opts = {}) {
  if (!receipt || typeof receipt !== 'object') return fail('NO_RECEIPT');
  if (!request || typeof request !== 'object') return fail('NO_REQUEST');
  if (receipt.v !== HANDBACK_VERSION || receipt.kind !== HANDBACK_RECEIPT_KIND) return fail('BAD_RECEIPT_VERSION');
  if (!HEX_ID.test(String(receipt.grantId || ''))) return fail('BAD_GRANT_ID');
  if (!Number.isSafeInteger(receipt.epoch) || receipt.epoch < 1) return fail('BAD_EPOCH');
  if (typeof receipt.sig !== 'string' || !receipt.sig) return fail('NO_SIGNATURE');
  if (receipt.requestId !== request.requestId) return fail('WRONG_REQUEST_ID');
  if (receipt.deployment !== request.deployment) return fail('DEPLOYMENT_MISMATCH');
  if (receipt.primary !== request.primary) return fail('PRIMARY_MISMATCH');
  if (receipt.standby !== request.standby || receipt.node !== request.standby || receipt.issuer !== request.standby)
    return fail('STANDBY_MISMATCH');
  if (receipt.target !== request.primary) return fail('TARGET_MISMATCH');
  if (receipt.owner !== request.standby) return fail('OWNER_MISMATCH');
  if (receipt.epoch !== request.epoch) return fail(receipt.epoch < request.epoch ? 'STALE_EPOCH' : 'EPOCH_MISMATCH');
  if (receipt.grantId !== request.grantId) return fail('GRANT_MISMATCH');
  if (typeof receipt.accepted !== 'boolean' || typeof receipt.released !== 'boolean') return fail('BAD_RECEIPT_FLAGS');
  if (!Number.isFinite(receipt.at)) return fail('BAD_RECEIPT_TIME');
  if (receipt.at < request.issuedAt - HANDBACK_CLOCK_SKEW_MS) return fail('RECEIPT_BEFORE_REQUEST');
  if (receipt.at > request.expiresAt + HANDBACK_CLOCK_SKEW_MS) return fail('RECEIPT_AFTER_REQUEST');
  if (Number.isFinite(opts.now) && receipt.at > opts.now + HANDBACK_CLOCK_SKEW_MS) return fail('RECEIPT_IN_FUTURE');
  if (!opts.publicKeyPem) return fail('NO_STANDBY_PUBLIC_KEY');
  if (!verifyPayloadB64(receiptBody(receipt), receipt.sig, opts.publicKeyPem)) return fail('BAD_SIGNATURE');
  return { ok: true, reason: 'OK', receipt };
}

/** 回执是否构成「已停接新业务、网关已停、在途/未决写清零、已主动释放且本地已失权」的强证据。 */
export function handbackReceiptProvesRelease(receipt) {
  if (!receipt || receipt.accepted !== true || receipt.released !== true) return { ok: false, reason: receipt?.reason || 'NOT_ACCEPTED' };
  const o = receipt.observed || {};
  if (o.canSend !== false) return { ok: false, reason: 'STANDBY_STILL_CAN_SEND' };
  if (o.readbackOk !== true) return { ok: false, reason: 'STANDBY_READBACK_FAILED' };
  if (o.qqRunning !== false || o.qqOnline !== false) return { ok: false, reason: 'STANDBY_QQ_STILL_RUNNING' };
  if (o.gatewayStopped !== true) return { ok: false, reason: 'STANDBY_GATEWAY_NOT_STOPPED' };
  if (Number(o.inFlight) !== 0 || Number(o.pendingWrites) !== 0) return { ok: false, reason: 'STANDBY_WORK_PENDING' };
  if (Number(o.unresolvedWrites) !== 0) return { ok: false, reason: 'STANDBY_UNRESOLVED_WRITES' };
  if (o.arbiterReleased !== true) return { ok: false, reason: 'STANDBY_ARBITER_NOT_RELEASED' };
  return { ok: true, reason: 'OK' };
}
