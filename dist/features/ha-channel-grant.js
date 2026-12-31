/**
 * 渠道（微信）业务权交接凭证：签发、验签、一次性消费与防重放。
 *
 * 设计要点（docs/DSH更新与手机微信-优化与验收.md 第 3 节）：
 *  - 交接凭证绑定来源(issuer)、目标(target)、部署、微信账号、渠道、代次、有效期与唯一编号(grantId)；
 *  - Ed25519 签名，验签方固定签发者公钥（ha-state.nodeKeys）或独立仲裁公钥（ha-arbiter.json）；
 *  - 凭证一经目标节点消费即记入持久账本（.qqbot/ha-grant-ledger.json），同一 grantId 再次使用一律拒绝；
 *  - 平板等第二备用节点不得自签：issuer 必须不等于 target；独立仲裁代签用 issuer='arbiter' 并需有效仲裁授权。
 *
 * 纯 Node，无第三方依赖；复用 ha-arbiter-grant.js 的规范化序列化与签名工具。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson, signPayloadB64, verifyPayloadB64 } from './ha-arbiter-grant.js';

export const CHANNEL_GRANT_VERSION = 1;
export const CHANNEL_GRANT_ALG = 'ed25519';

/** 渠道备用节点有序列表：缺省仅含原备用手机，平板只有显式登记才成为微信备用。 */
export function channelStandbyList(state, channel = 'wechat') {
  const cs = state?.channels && typeof state.channels === 'object' ? state.channels[channel] : null;
  const raw = (cs && Array.isArray(cs.standbys) && cs.standbys.length ? cs.standbys
    : (channel === 'wechat' && Array.isArray(state?.wechatStandbys) ? state.wechatStandbys : null));
  const list = raw || [state?.standby];
  const primary = state?.primary;
  const out = [];
  for (const n of list) {
    if (typeof n !== 'string' || !n || n === primary || out.includes(n)) continue;
    out.push(n);
  }
  return out;
}

export function isChannelStandby(state, node, channel = 'wechat') {
  return channelStandbyList(state, channel).includes(node);
}

export function grantLedgerPath(dataRoot) {
  return join(String(dataRoot || ''), '.qqbot', 'ha-grant-ledger.json');
}

export function readGrantLedger(dataRoot) {
  const p = grantLedgerPath(dataRoot);
  if (!existsSync(p)) return { schema: 1, channels: {} };
  try {
    const l = JSON.parse(readFileSync(p, 'utf8'));
    if (!l || typeof l !== 'object' || typeof l.channels !== 'object' || !l.channels) {
      return { schema: 1, channels: {} };
    }
    return l;
  } catch { return { schema: 1, channels: {} }; }
}

function writeGrantLedger(dataRoot, ledger) {
  const p = grantLedgerPath(dataRoot);
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
}

/** 生成待签名的凭证体（不含 sig）。部署、账号、渠道、来源、目标与唯一编号都必填。 */
export function channelGrantBody({ grantId, channel = 'wechat', account, deployment, issuer, target, epoch, leaseExpiresAt, issuedAt = Date.now(), renewal = false }) {
  const body = {
    v: CHANNEL_GRANT_VERSION, alg: CHANNEL_GRANT_ALG,
    grantId, channel, account, deployment, issuer, target, epoch, leaseExpiresAt, issuedAt,
  };
  if (renewal === true) body.renewal = true;
  for (const k of ['grantId', 'channel', 'issuer', 'target', 'deployment', 'account']) {
    if (typeof body[k] !== 'string' || !body[k]) throw new Error(`渠道交接凭证据字段无效：${k}`);
  }
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('渠道交接凭证 epoch 无效');
  if (!Number.isFinite(leaseExpiresAt) || !Number.isFinite(issuedAt)) throw new Error('渠道交接凭证有效期无效');
  if (issuer === target) throw new Error('交接凭证签发者与目标不得相同（禁止自授权）');
  return body;
}

/** 由持权节点或独立仲裁用私钥签发。 */
export function signChannelGrant(body, issuerPrivateKeyPem) {
  return { ...body, sig: signPayloadB64(body, issuerPrivateKeyPem) };
}

/** 去掉签名后的可序列化体，便于写进 ha-state 再验签。 */
export function grantBodyOf(grant) {
  if (!grant || typeof grant !== 'object') return null;
  const body = { ...grant };
  delete body.sig;
  return body;
}

/**
 * 校验渠道交接凭证。
 * opts: { target, channel, account, deployment, epoch?, now?, publicKeyPem?, arbiterPublicKeyPem?, ignoreExpiry? }
 * issuer 为 'arbiter' 时改用仲裁公钥验签；其余必须给出签发节点公钥（缺失即失败，禁止跳过验签）。
 */
export function verifyChannelGrant(grant, opts = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (!grant || typeof grant !== 'object') return fail('NO_GRANT');
  if (grant.v !== CHANNEL_GRANT_VERSION || grant.alg !== CHANNEL_GRANT_ALG) return fail('BAD_GRANT_VERSION');
  if (typeof grant.sig !== 'string' || !grant.sig) return fail('NO_SIGNATURE');
  if (typeof grant.grantId !== 'string' || !/^[a-f0-9]{16,128}$/.test(grant.grantId)) return fail('BAD_GRANT_ID');
  if (!Number.isSafeInteger(grant.epoch) || grant.epoch < 1) return fail('BAD_GRANT_EPOCH');
  if (!Number.isFinite(grant.leaseExpiresAt) || !Number.isFinite(grant.issuedAt)) return fail('BAD_LEASE');
  if (typeof grant.issuer !== 'string' || !grant.issuer) return fail('NO_ISSUER');
  if (typeof grant.target !== 'string' || !grant.target) return fail('NO_TARGET');
  if (grant.issuer === grant.target) return fail('SELF_GRANT');
  if (opts.target !== undefined && grant.target !== opts.target) return fail('TARGET_MISMATCH');
  if (opts.channel !== undefined && grant.channel !== opts.channel) return fail('CHANNEL_MISMATCH');
  if (opts.deployment !== undefined) {
    if (typeof grant.deployment !== 'string' || !grant.deployment) return fail('DEPLOYMENT_MISSING');
    if (grant.deployment !== opts.deployment) return fail('DEPLOYMENT_MISMATCH');
  }
  if (opts.account !== undefined && grant.account !== opts.account) return fail('ACCOUNT_MISMATCH');
  if (opts.epoch !== undefined && grant.epoch !== opts.epoch) return fail('EPOCH_MISMATCH');
  if (grant.issuedAt > now + 5 * 60 * 1000) return fail('ISSUED_IN_FUTURE');
  let key;
  if (grant.issuer === 'arbiter') {
    key = opts.arbiterPublicKeyPem;
    if (!key) return fail('ARBITER_KEY_REQUIRED');
  } else {
    key = opts.publicKeyPem;
    if (!key) return fail('NO_ISSUER_KEY');
  }
  const body = grantBodyOf(grant);
  if (!verifyPayloadB64(body, grant.sig, key)) return fail('BAD_SIGNATURE');
  if (opts.ignoreExpiry !== true && now >= grant.leaseExpiresAt) return fail('LEASE_EXPIRED');
  if (Number.isFinite(opts.maxLeaseMs) && grant.leaseExpiresAt > now + opts.maxLeaseMs + 5000) return fail('LEASE_TOO_LONG');
  return { ok: true, reason: 'OK', grant: body };
}

/**
 * 一次性消费：先验签，再检查账本（同 grantId 重放、代次回退）后落账。
 * opts 同 verifyChannelGrant，外加 dataRoot / node。
 */
export function consumeChannelGrant(dataRoot, grant, opts = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const channel = opts.channel || grant?.channel || 'wechat';
  const v = grant && grant.delegation && grant.renewal === true
    ? verifyDelegatedRenewal(grant, { ...opts, channel, now })
    : verifyChannelGrant(grant, { ...opts, channel, now });
  if (!v.ok) return v;
  const ledger = readGrantLedger(dataRoot);
  const rec = ledger.channels[channel] || { lastEpoch: 0, active: null, consumed: {} };
  const consumed = rec.consumed && typeof rec.consumed === 'object' ? rec.consumed : {};
  if (consumed[grant.grantId]) return fail('GRANT_REPLAY');
  const lastEpoch = Number.isSafeInteger(rec.lastEpoch) ? rec.lastEpoch : 0;
  // 续租：同一代次、明确 renewal=true 的新编号凭证允许延长租约；其余同代次或更低代次一律视为回退。
  if (grant.epoch < lastEpoch || (grant.epoch === lastEpoch && grant.renewal !== true)) return fail('STALE_GRANT');
  if (grant.epoch === lastEpoch && grant.renewal === true && rec.active && grant.issuer !== rec.active.issuer) return fail('RENEWAL_ISSUER_MISMATCH');
  if (grant.epoch === lastEpoch && grant.renewal === true && rec.active && grant.target !== rec.active.target) return fail('RENEWAL_TARGET_MISMATCH');
  if (grant.epoch === lastEpoch && grant.renewal === true && rec.active && !(grant.leaseExpiresAt > rec.active.leaseExpiresAt)) return fail('RENEWAL_NOT_EXTENDED');
  if (Number.isFinite(opts.maxLeaseMs) && grant.leaseExpiresAt > now + opts.maxLeaseMs + 5000) return fail('LEASE_TOO_LONG');
  const next = {
    schema: 1,
    channels: {
      ...ledger.channels,
      [channel]: {
        lastEpoch: grant.epoch,
        active: { grantId: grant.grantId, target: grant.target, issuer: grant.issuer, epoch: grant.epoch, leaseExpiresAt: grant.leaseExpiresAt, account: grant.account || '', at: new Date(now).toISOString() },
        consumed: { ...consumed, [grant.grantId]: { target: grant.target, epoch: grant.epoch, at: new Date(now).toISOString() } },
      },
    },
  };
  writeGrantLedger(dataRoot, next);
  return { ok: true, reason: 'OK', grant: v.grant, ledger: next };
}

/** 校验账本中的当前生效凭证与本机渠道状态一致（assertChannelCanSend 的持久化防重放环节）。 */
export function verifyActiveChannelGrant(dataRoot, { node, channel = 'wechat', state, now = Date.now(), account, deployment }) {
  const fail = (reason) => ({ ok: false, reason });
  const cs = state?.channels?.[channel];
  if (!cs || typeof cs !== 'object') return fail('NO_CHANNEL_STATE');
  const grant = cs.grant;
  if (!grant || typeof grant !== 'object') return fail('NO_GRANT');
  if (grant.grantId !== cs.grantId || grant.epoch !== cs.epoch || grant.target !== node || grant.issuer !== cs.issuer)
    return fail('GRANT_STATE_MISMATCH');
  let issuerKey;
  let arbiterKey;
  if (grant.issuer === 'arbiter') {
    try {
      const policy = JSON.parse(readFileSync(join(String(dataRoot || ''), '.qqbot', 'ha-arbiter.json'), 'utf8'));
      if (policy?.required !== true) return fail('ARBITER_POLICY_REQUIRED');
      arbiterKey = policy.arbiterPublicKeyPem;
    } catch { return fail('ARBITER_POLICY_UNAVAILABLE'); }
  } else {
    issuerKey = state?.nodeKeys?.[grant.issuer];
    if (!issuerKey) return fail('NO_ISSUER_KEY');
  }
  let v;
  if (grant.delegation && grant.renewal === true) {
    // 原签发者离线期间的委托续租：由当前持权设备签名，但必须携带原签发者签发的、限定目标/账号/部署/代次/截止时间的委托书。
    v = verifyDelegatedRenewal(grant, {
      target: node, channel, account: account ?? cs.account, deployment: deployment ?? state?.deployment, epoch: cs.epoch, now,
      issuerPublicKeyPem: issuerKey, delegatePublicKeyPem: state?.nodeKeys?.[node],
    });
  } else {
    v = verifyChannelGrant(grant, {
      target: node, channel, account: account ?? cs.account, deployment: deployment ?? state?.deployment, epoch: cs.epoch, now,
      publicKeyPem: issuerKey, arbiterPublicKeyPem: arbiterKey,
    });
  }
  if (!v.ok) return v;
  if (Number.isFinite(cs.leaseExpiresAt) && cs.leaseExpiresAt > 0 && grant.leaseExpiresAt !== cs.leaseExpiresAt)
    return fail('LEASE_MISMATCH');
  const ledger = readGrantLedger(dataRoot);
  const rec = ledger.channels?.[channel];
  if (!rec || !rec.active || rec.active.grantId !== grant.grantId || rec.active.target !== node || rec.active.epoch !== cs.epoch)
    return fail('GRANT_NOT_CONSUMED');
  return { ok: true, reason: 'OK', grant: v.grant };
}

// ---------------------------------------------------------------------------
// 原签发者离线期间的「委托续租」：原签发者用长期私钥签发一张限定范围与截止时间的委托书，
// 持权设备在委托书有效期内可用自己的设备密钥续租（issuer 仍记为原签发者，代次不变，租约不得超过 validUntil）。
// 委托书不含发信权本身，只允许续租；超过 validUntil 一律失效，不能无限延长或自授。
// ---------------------------------------------------------------------------
export const RENEWAL_DELEGATION_VERSION = 1;

export function renewalDelegationBody({ delegationId, issuer, target, account, deployment, epoch, validUntil, issuedAt = Date.now() }) {
  const body = { v: RENEWAL_DELEGATION_VERSION, alg: CHANNEL_GRANT_ALG, kind: 'wechat-renewal-delegation', delegationId, channel: 'wechat', issuer, target, account, deployment, epoch, validUntil, issuedAt };
  for (const k of ['delegationId', 'issuer', 'target', 'account', 'deployment']) {
    if (typeof body[k] !== 'string' || !body[k]) throw new Error(`续租委托书字段无效：${k}`);
  }
  if (typeof delegationId !== 'string' || !/^[a-f0-9]{16,128}$/.test(delegationId)) throw new Error('续租委托书编号无效');
  if (issuer === target) throw new Error('续租委托书签发者与目标不得相同（禁止自授权）');
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('续租委托书代次无效');
  if (!Number.isFinite(validUntil) || !Number.isFinite(issuedAt) || validUntil <= issuedAt) throw new Error('续租委托书有效期无效');
  return body;
}

export function signRenewalDelegation(body, issuerPrivateKeyPem) {
  return { ...body, sig: signPayloadB64(body, issuerPrivateKeyPem) };
}

export function verifyRenewalDelegation(d, { issuerPublicKeyPem, target, account, deployment, epoch, now = Date.now() } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!d || typeof d !== 'object') return fail('NO_DELEGATION');
  if (d.v !== RENEWAL_DELEGATION_VERSION || d.kind !== 'wechat-renewal-delegation' || d.channel !== 'wechat') return fail('BAD_DELEGATION_VERSION');
  if (typeof d.sig !== 'string' || !d.sig) return fail('NO_DELEGATION_SIGNATURE');
  for (const k of ['delegationId', 'issuer', 'target', 'account', 'deployment']) {
    if (typeof d[k] !== 'string' || !d[k]) return fail('BAD_DELEGATION');
  }
  if (d.issuer === d.target) return fail('DELEGATION_SELF_ISSUE');
  if (!Number.isSafeInteger(d.epoch) || d.epoch < 1) return fail('BAD_DELEGATION_EPOCH');
  if (!Number.isFinite(d.validUntil) || !Number.isFinite(d.issuedAt)) return fail('BAD_DELEGATION_LEASE');
  if (target !== undefined && d.target !== target) return fail('DELEGATION_TARGET_MISMATCH');
  if (account !== undefined && d.account !== account) return fail('DELEGATION_ACCOUNT_MISMATCH');
  if (deployment !== undefined && d.deployment !== deployment) return fail('DELEGATION_DEPLOYMENT_MISMATCH');
  if (epoch !== undefined && d.epoch !== epoch) return fail('DELEGATION_EPOCH_MISMATCH');
  if (d.issuedAt > now + 5 * 60 * 1000) return fail('DELEGATION_ISSUED_IN_FUTURE');
  if (now >= d.validUntil) return fail('DELEGATION_EXPIRED');
  if (!issuerPublicKeyPem) return fail('DELEGATION_ISSUER_KEY_REQUIRED');
  const body = { ...d }; delete body.sig;
  if (!verifyPayloadB64(body, d.sig, issuerPublicKeyPem)) return fail('BAD_DELEGATION_SIGNATURE');
  return { ok: true, reason: 'OK', delegation: body };
}

/** 校验委托续租凭证：委托书由原签发者签发，续租凭证由持权设备（委托目标）签发。 */
export function verifyDelegatedRenewal(grant, opts = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (!grant || typeof grant !== 'object') return fail('NO_GRANT');
  if (grant.renewal !== true) return fail('NOT_RENEWAL');
  const d = verifyRenewalDelegation(grant.delegation, {
    issuerPublicKeyPem: opts.issuerPublicKeyPem, target: opts.target, account: opts.account, deployment: opts.deployment, epoch: opts.epoch, now,
  });
  if (!d.ok) return d;
  if (grant.issuer !== grant.delegation.issuer) return fail('DELEGATION_ISSUER_MISMATCH');
  if (typeof grant.sig !== 'string' || !grant.sig) return fail('NO_SIGNATURE');
  if (grant.issuer === grant.target) return fail('SELF_GRANT');
  if (grant.v !== CHANNEL_GRANT_VERSION || grant.alg !== CHANNEL_GRANT_ALG) return fail('BAD_GRANT_VERSION');
  if (typeof grant.grantId !== 'string' || !/^[a-f0-9]{16,128}$/.test(grant.grantId)) return fail('BAD_GRANT_ID');
  if (opts.target !== undefined && grant.target !== opts.target) return fail('TARGET_MISMATCH');
  if (opts.channel !== undefined && grant.channel !== opts.channel) return fail('CHANNEL_MISMATCH');
  if (opts.account !== undefined && grant.account !== opts.account) return fail('ACCOUNT_MISMATCH');
  if (opts.deployment !== undefined && grant.deployment !== opts.deployment) return fail('DEPLOYMENT_MISMATCH');
  if (opts.epoch !== undefined && grant.epoch !== opts.epoch) return fail('EPOCH_MISMATCH');
  if (!Number.isFinite(grant.leaseExpiresAt) || !Number.isFinite(grant.issuedAt)) return fail('BAD_LEASE');
  if (grant.leaseExpiresAt > grant.delegation.validUntil) return fail('LEASE_EXCEEDS_DELEGATION');
  if (grant.issuedAt > now + 5 * 60 * 1000) return fail('ISSUED_IN_FUTURE');
  if (!opts.delegatePublicKeyPem) return fail('DELEGATE_KEY_REQUIRED');
  const body = { ...grant }; delete body.sig;
  if (!verifyPayloadB64(body, grant.sig, opts.delegatePublicKeyPem)) return fail('BAD_SIGNATURE');
  if (now >= grant.leaseExpiresAt) return fail('LEASE_EXPIRED');
  return { ok: true, reason: 'OK', grant: body };
}
