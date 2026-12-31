/**
 * 独立仲裁授权的签名与校验（Ed25519，纯 Node）。
 * 仲裁服务用自身私钥签发有限期授权；主/副机固定仲裁公钥并本地验签，
 * 不依赖主机接口或本机配置文件即可独立判断授权是否有效。
 */
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export const ARBITER_GRANT_VERSION = 1;

/** 稳定序列化：对象键排序、无空白，保证签名端/验签端字节一致。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function signPayloadB64(payload, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  return sign(null, Buffer.from(canonicalJson(payload), 'utf8'), key).toString('base64');
}

export function verifyPayloadB64(payload, signatureB64, publicKeyPem) {
  try {
    if (typeof signatureB64 !== 'string' || !signatureB64) return false;
    const key = createPublicKey(publicKeyPem);
    return verify(null, Buffer.from(canonicalJson(payload), 'utf8'), key, Buffer.from(signatureB64, 'base64'));
  } catch { return false; }
}

export function signArbiterGrant(grant, arbiterPrivateKeyPem) {
  const body = { ...grant, v: ARBITER_GRANT_VERSION, alg: 'ed25519' };
  delete body.sig;
  return { ...body, sig: signPayloadB64(body, arbiterPrivateKeyPem) };
}

/**
 * 校验仲裁授权：签名由固定仲裁公钥验证，且绑定 deployment / account / node / 有效期。
 * 返回 { ok, reason, grant }；任何缺字段、错签名、过期、绑定不符都拒绝。
 */
export function verifyArbiterGrant(grant, opts = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (!grant || typeof grant !== 'object') return fail('NO_GRANT');
  if (grant.v !== ARBITER_GRANT_VERSION || grant.alg !== 'ed25519') return fail('BAD_GRANT_VERSION');
  if (typeof grant.sig !== 'string' || !grant.sig) return fail('NO_SIGNATURE');
  if (typeof grant.grantId !== 'string' || !/^[a-f0-9]{16,128}$/.test(grant.grantId)) return fail('BAD_GRANT_ID');
  if (!Number.isSafeInteger(grant.epoch) || grant.epoch < 1) return fail('BAD_GRANT_EPOCH');
  if (!Number.isFinite(grant.leaseExpiresAt) || !Number.isFinite(grant.issuedAt)) return fail('BAD_LEASE');
  if (opts.deployment !== undefined && grant.deployment !== opts.deployment) return fail('DEPLOYMENT_MISMATCH');
  if (opts.account !== undefined && grant.account !== opts.account) return fail('ACCOUNT_MISMATCH');
  if (opts.node !== undefined && grant.node !== opts.node) return fail('NODE_MISMATCH');
  if (opts.primary !== undefined && opts.primary !== null && grant.primary !== undefined && grant.primary !== opts.primary) return fail('PRIMARY_MISMATCH');
  if (!opts.publicKeyPem) return fail('NO_ARBITER_KEY');
  const body = { ...grant };
  delete body.sig;
  if (!verifyPayloadB64(body, grant.sig, opts.publicKeyPem)) return fail('BAD_SIGNATURE');
  if (opts.ignoreExpiry !== true && now >= grant.leaseExpiresAt) return fail('LEASE_EXPIRED');
  if (Number.isFinite(opts.maxLeaseMs) && grant.leaseExpiresAt > now + opts.maxLeaseMs + 5000) return fail('LEASE_TOO_LONG');
  return { ok: true, reason: 'OK', grant };
}
