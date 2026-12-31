/**
 * 独立仲裁客户端（主/副机共用）。可注入 transport / now / 持久化路径，便于隔离测试与假时钟。
 *
 * 安全规则：
 *  - 只接受固定仲裁公钥验签通过、绑定本部署/账号/本节点、未过期的 grant；
 *  - 新授权 epoch 必须严格大于本地已知最大 epoch（防旧授权重放）；同 epoch 只允许同一 grantId 且租约单调延长（续租）；
 *  - 续租必须在旧租约过期前成功；过期/撤销/被拒立刻本地失效（fence），关闭发信；
 *  - 仲裁不可达时本地租约到期即失效；不会凭空产生新授权，也不会接受另一节点同 epoch 的授权。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { verifyArbiterGrant } from '../dist/features/ha-arbiter-grant.js';
import { makeSignedRequest } from './ha-arbiter.mjs';

// TLS 固定校验仲裁服务证书；允许部署配置注入专用 CA（caPem 或 caFile），不关闭证书校验。
let extraCaInstalled = '';
function installExtraCa(config) {
  let ca = typeof config?.caPem === 'string' ? config.caPem : '';
  if (!ca && config?.caFile) ca = readFileSync(config.caFile, 'utf8');
  if (!ca || extraCaInstalled === ca) return;
  const defaults = getCACertificates('default');
  setDefaultCACertificates([...defaults, ca]);
  extraCaInstalled = ca;
}

function saveJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  try { renameSync(tmp, path); }
  catch { try { writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 }); } finally { try { unlinkSync(tmp); } catch {} } }
}
function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
function defaultRecord() {
  return { schema: 1, lastEpoch: 0, grantId: '', node: '', grant: null, fenced: false, fenceReason: '', updatedAt: '' };
}

export class ArbiterClient {
  constructor({ config, transport = null, now = () => Date.now(), statePath, grantPath, writeGrant = true } = {}) {
    if (!config || !config.node || !config.deployment || !config.account || !config.privateKeyPem || !config.arbiterPublicKeyPem)
      throw Error('arbiter client config incomplete');
    this.config = config;
    this.now = now;
    this._transport = transport;
    this.statePath = statePath;
    this.grantPath = grantPath;
    this.writeGrant = writeGrant;
    this.inFlight = null;
    if (!transport && config.url) {
      let u;
      try { u = new URL(config.url); } catch { throw Error('invalid arbiter url'); }
      if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname))
        throw Error('arbiter url must use https for non-loopback hosts');
      try { installExtraCa(config); } catch (e) { throw Error('arbiter CA load failed: ' + (e?.message || e)); }
    }
  }

  _record() {
    const r = loadJson(this.statePath, null);
    return r && r.schema === 1 ? { ...defaultRecord(), ...r } : defaultRecord();
  }
  _saveRecord(r) {
    r.updatedAt = new Date(this.now()).toISOString();
    if (this.statePath) saveJsonAtomic(this.statePath, r);
  }
  _grantFile(grant) {
    if (this.grantPath && this.writeGrant) saveJsonAtomic(this.grantPath, grant);
  }
  _invalidateGrantFile(reason) {
    if (this.grantPath && this.writeGrant) saveJsonAtomic(this.grantPath, { v: 0, invalidated: true, reason, at: this.now() });
  }

  async _request(op, extra = {}) {
    const req = makeSignedRequest({
      op, node: this.config.node, deployment: this.config.deployment, account: this.config.account,
      privateKeyPem: this.config.privateKeyPem, extra, now: this.now(),
    });
    if (this._transport) return await this._transport(req);
    const r = await fetch(this.config.url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req),
      signal: AbortSignal.timeout(Number(this.config.timeoutMs) || 5000), redirect: 'error',
    });
    if (!r.ok) throw Error('arbiter http ' + r.status);
    return await r.json();
  }

  _verifyGrant(grant, t) {
    return verifyArbiterGrant(grant, {
      publicKeyPem: this.config.arbiterPublicKeyPem, deployment: this.config.deployment,
      account: this.config.account, node: this.config.node, now: t,
      maxLeaseMs: Number(this.config.maxLeaseMs) || undefined,
    });
  }

  /** 校验并持久化新 grant；拒绝旧 epoch/同 epoch 不同 grant/非单调续租。 */
  _accept(grant, { renew = false, t } = {}) {
    const rec = this._record();
    const v = this._verifyGrant(grant, t);
    if (!v.ok) return { ok: false, reason: v.reason };
    if (renew) {
      const prev = rec.grant;
      if (!prev) return { ok: false, reason: 'NO_PREVIOUS_GRANT' };
      if (grant.epoch !== prev.epoch || grant.grantId !== prev.grantId || grant.node !== prev.node)
        return { ok: false, reason: 'RENEW_BINDING_MISMATCH' };
      if (t >= prev.leaseExpiresAt) return { ok: false, reason: 'RENEW_AFTER_EXPIRY' };
      if (!(grant.leaseExpiresAt > prev.leaseExpiresAt)) return { ok: false, reason: 'NON_MONOTONIC_LEASE' };
    } else {
      if (grant.epoch <= (rec.lastEpoch || 0)) return { ok: false, reason: 'STALE_GRANT_EPOCH' };
    }
    rec.lastEpoch = Math.max(rec.lastEpoch || 0, grant.epoch);
    rec.grantId = grant.grantId;
    rec.node = grant.node;
    rec.grant = grant;
    rec.fenced = false;
    rec.fenceReason = '';
    this._saveRecord(rec);
    this._grantFile(grant);
    return { ok: true };
  }

  _fence(reason, t) {
    const rec = this._record();
    const prev = rec.grant;
    if (prev) rec.lastEpoch = Math.max(rec.lastEpoch || 0, prev.epoch);
    rec.grant = null;
    rec.fenced = true;
    rec.fenceReason = String(reason || 'fenced');
    this._saveRecord(rec);
    this._invalidateGrantFile(rec.fenceReason);
    return { status: /REVOKED/i.test(reason) ? 'revoked' : (reason === 'LEASE_EXPIRED' ? 'expired' : 'fenced'), granted: false, fenced: true, reason: rec.fenceReason };
  }

  async tick() {
    if (this.inFlight) return await this.inFlight;
    this.inFlight = this._tick().finally(() => { this.inFlight = null; });
    return await this.inFlight;
  }

  async _tick() {
    const t = this.now();
    const rec = this._record();
    const local = rec.grant;
    if (local) {
      const v = this._verifyGrant(local, t);
      if (!v.ok) return this._fence(v.reason === 'LEASE_EXPIRED' ? 'LEASE_EXPIRED' : v.reason, t);
      const leaseMs = Math.max(1000, Number(this.config.leaseMs) || 30_000);
      const renewBefore = Math.max(0, Number.isFinite(Number(this.config.renewBeforeMs)) ? Number(this.config.renewBeforeMs) : Math.floor(leaseMs / 2));
      if (t >= local.leaseExpiresAt - renewBefore) {
        try {
          const resp = await this._request('renew', { grantId: local.grantId, epoch: local.epoch, leaseMs });
          if (resp && resp.ok && resp.grant) {
            const r = this._accept(resp.grant, { renew: true, t });
            if (r.ok) return { status: 'renewed', granted: true, grant: resp.grant, renewed: true, validUntil: resp.grant.leaseExpiresAt };
            return this._fence('BAD_RENEW_GRANT:' + r.reason, t);
          }
          const reason = String(resp?.error || 'RENEW_DENIED');
          return this._fence(reason, t);
        } catch (e) {
          // 仲裁不可达：保留未过期本地租约直到到期；到期立即失效。
          if (t >= local.leaseExpiresAt) return this._fence('LEASE_EXPIRED', t);
          return { status: 'unreachable', granted: false, grant: local, validUntil: local.leaseExpiresAt, reason: String(e?.message || e) };
        }
      }
      return { status: 'valid', granted: true, grant: local, validUntil: local.leaseExpiresAt };
    }
    try {
      const resp = await this._request('claim', { leaseMs: Math.max(1000, Number(this.config.leaseMs) || 30_000) });
      if (resp && resp.ok && resp.grant) {
        const r = this._accept(resp.grant, { renew: false, t });
        if (r.ok) return { status: 'granted', granted: true, grant: resp.grant, validUntil: resp.grant.leaseExpiresAt };
        return this._fence('BAD_GRANT:' + r.reason, t);
      }
      return { status: 'held', granted: false, reason: String(resp?.error || 'CLAIM_DENIED'), owner: resp?.owner ?? null, epoch: resp?.epoch ?? null, leaseExpiresAt: resp?.leaseExpiresAt ?? 0, grantId: resp?.grantId ?? null };
    } catch (e) {
      return { status: 'unreachable', granted: false, reason: String(e?.message || e) };
    }
  }

  async release() {
    const rec = this._record();
    const g = rec.grant;
    if (!g) return { ok: true, released: false, alreadyReleased: rec.fenced && rec.fenceReason === 'RELEASED' };
    try {
      const resp = await this._request('release', { grantId: g.grantId, epoch: g.epoch });
      if (resp?.ok) { this._fence('RELEASED', this.now()); return { ok: true, released: true }; }
      return { ok: false, released: false, error: resp?.error || 'RELEASE_DENIED' };
    } catch (e) { return { ok: false, released: false, error: String(e?.message || e) }; }
  }

  /**
   * 启动独立续租定时器：不等待模型/业务长任务结束，事件循环内按时 tick。
   * 返回 stop()；每次结果交给 onResult（调用方据此落地/撤销本地业务权）。
   */
  start(onResult, intervalMs) {
    const leaseMs = Math.max(1000, Number(this.config.leaseMs) || 30_000);
    const every = Math.max(50, Number(intervalMs) || Math.min(5000, Math.max(200, Math.floor(leaseMs / 4))));
    let stopped = false;
    const run = () => {
      if (stopped) return;
      this.tick().then((r) => { if (!stopped) { try { onResult?.(r); } catch {} } }).catch(() => {});
    };
    const timer = setInterval(run, every);
    if (timer.unref) timer.unref();
    run();
    return () => { stopped = true; clearInterval(timer); };
  }
}

export function createArbiterClient(opts) { return new ArbiterClient(opts); }
export function loadArbiterRecord(statePath) { return loadJson(statePath, defaultRecord()); }
export function createArbiterAdminRequest({ config, op, extra = {}, privateKeyPem, now = Date.now() }) {
  const body = { ...extra };
  if (op === 'revoke') {
    return makeSignedRequest({ op, node: 'admin', deployment: config.deployment, account: config.account, privateKeyPem, extra: body, now });
  }
  return makeSignedRequest({ op, node: 'admin', deployment: config.deployment, account: config.account, privateKeyPem, extra: body, now });
}
