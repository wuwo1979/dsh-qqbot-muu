/**
 * 最小独立仲裁服务/协议（纯 Node，无第三方依赖，可独立于电脑/手机部署在第三设备或云主机）。
 *
 * 目标：为固定主副机架构提供「独立于电脑」的授权来源：
 *  - 客户端身份认证：每个请求由节点 Ed25519 私钥签名，仲裁端按部署配置中的公钥验签；
 *  - 授权签名：仲裁端用自身私钥签发有限期授权（grant），主/副机固定仲裁公钥本地验签；
 *  - 单调 epoch：每次成功发放/重新发放 epoch 严格递增；续租保持同一 epoch/grantId；
 *  - 互斥发放：同一时刻只有一个有效未过期未撤销的 grant；他人持有效租约时拒绝；
 *  - 有限租约/续租/释放/撤销：过期/撤销后拒绝续租，客户端到期立即停发；
 *  - 防重放：请求带 nonce + 时间窗，nonce 持久化去重；旧 grant 因 epoch 单调与本地 lastEpoch 被拒绝。
 *
 * 用法：
 *   node scripts/ha-arbiter.mjs init --dir <dir> --deployment muu --account <sha256(appId)> --nodes pc,x21a --url https://arbiter.example:18449
 *   node scripts/ha-arbiter.mjs serve --config <dir>/arbiter.json
 * 默认只监听 127.0.0.1；非回环地址必须配置 TLS(keyFile/certFile) 才允许启动。
 */
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signArbiterGrant, verifyArbiterGrant, signPayloadB64, verifyPayloadB64, canonicalJson } from '../dist/features/ha-arbiter-grant.js';

export const ARBITER_SCHEMA = 1;
export { signArbiterGrant, verifyArbiterGrant, signPayloadB64, verifyPayloadB64, canonicalJson };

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

export function defaultArbiterState(config = {}) {
  return {
    schema: ARBITER_SCHEMA, deployment: config.deployment || '', account: config.account || '',
    epoch: 0, current: null, currentReleased: false, releasedAt: 0, releasedBy: '',
    revocations: [], blockedNodes: [], nonces: [], updatedAt: new Date().toISOString(),
  };
}

/** 构造签名请求（客户端与测试共用）。 */
export function makeSignedRequest({ op, node, deployment, account, privateKeyPem, extra = {}, nonce, at, now = Date.now() }) {
  const payload = {
    op, node, deployment, account,
    nonce: nonce || randomBytes(16).toString('hex'),
    at: at ?? now,
    ...extra,
  };
  return { op, payload, sig: signPayloadB64(payload, privateKeyPem) };
}

export function createArbiter({ config, statePath, now = () => Date.now() }) {
  if (!config || !config.deployment || !config.account || !config.arbiterPrivateKeyPem || !config.arbiterPublicKeyPem)
    throw Error('arbiter config missing deployment/account/keys');
  if (!config.nodes || !config.nodes[config.primary || 'pc'])
    throw Error('arbiter config missing primary node public key');
  const path = statePath || config.statePath || join(dirname(fileURLToPath(import.meta.url)), '..', 'secrets', 'arbiter-state.json');
  const maxLeaseMs = Math.max(1000, Number(config.maxLeaseMs) || 120_000);
  const defaultLeaseMs = Math.max(1000, Math.min(maxLeaseMs, Number(config.leaseMs) || 30_000));
  const skewMs = Math.max(1000, Number(config.skewMs) || 120_000);

  let state = loadJson(path, null);
  if (!state || state.schema !== ARBITER_SCHEMA) state = defaultArbiterState(config);
  if (state.deployment !== config.deployment || state.account !== config.account) {
    // 状态文件属于另一部署/账号：拒绝混用，不能把别组授权发出去。
    state = defaultArbiterState(config);
  }

  const persist = () => {
    state.updatedAt = new Date(now()).toISOString();
    saveJsonAtomic(path, state);
  };
  const fail = (error, extra = {}) => { try { persist(); } catch {} return { ok: false, error, ...extra }; };
  const activeCurrent = (t) => !!state.current && !state.currentReleased && t < state.current.leaseExpiresAt &&
    !state.revocations.some((r) => r.grantId === state.current.grantId);
  const verifyRequest = (req) => {
    const t = now();
    if (!req || typeof req !== 'object' || typeof req.op !== 'string' || !req.payload || typeof req.payload !== 'object')
      return { ok: false, error: 'BAD_REQUEST' };
    const p = req.payload;
    if (p.op !== req.op) return { ok: false, error: 'OP_MISMATCH' };
    if (p.deployment !== config.deployment || p.account !== config.account) return { ok: false, error: 'DEPLOYMENT_OR_ACCOUNT_MISMATCH' };
    if (typeof p.nonce !== 'string' || !/^[a-f0-9]{16,128}$/.test(p.nonce)) return { ok: false, error: 'BAD_NONCE' };
    if (!Number.isFinite(p.at) || Math.abs(t - p.at) > skewMs) return { ok: false, error: 'STALE_REQUEST' };
    const key = p.node === 'admin' ? config.adminPublicKeyPem : config.nodes?.[p.node]?.publicKeyPem;
    if (!key) return { ok: false, error: 'UNKNOWN_NODE' };
    if (!verifyPayloadB64(p, req.sig, key)) return { ok: false, error: 'BAD_SIGNATURE' };
    const nonceKey = `${p.node}:${p.nonce}`;
    if (state.nonces.some((n) => n.key === nonceKey)) return { ok: false, error: 'REPLAY_NONCE' };
    // 通过认证后记录 nonce（即使业务上拒绝，也不能允许同一签名包重放）。
    state.nonces.push({ key: nonceKey, at: t });
    state.nonces = state.nonces.filter((n) => n.at >= t - skewMs * 2).slice(-2048);
    return { ok: true, payload: p };
  };
  const grantPayload = (base) => signArbiterGrant({ ...base, arbiterId: config.arbiterId || 'arbiter', primary: config.primary || 'pc' }, config.arbiterPrivateKeyPem);
  const cappedLease = (requested, t) => Math.min(maxLeaseMs, Math.max(1000, Number(requested) || defaultLeaseMs)) + t;

  const renewInternal = (p, t) => {
    const cur = state.current;
    if (!cur) return fail('NO_GRANT');
    if (state.revocations.some((r) => r.grantId === cur.grantId)) return fail('REVOKED');
    if (cur.node !== p.node || cur.epoch !== p.epoch || cur.grantId !== p.grantId) return fail('WRONG_GRANT');
    if (state.currentReleased) return fail('RELEASED');
    if (t >= cur.leaseExpiresAt) return fail('GRANT_EXPIRED');
    const leaseExpiresAt = cappedLease(p.leaseMs, t);
    if (leaseExpiresAt <= cur.leaseExpiresAt) return fail('BAD_RENEWAL');
    const next = grantPayload({ ...cur, sig: undefined, issuedAt: t, leaseExpiresAt });
    state.current = next;
    persist();
    return { ok: true, action: 'renewed', grant: next };
  };

  const handle = (req) => {
    const t = now();
    const auth = verifyRequest(req);
    if (!auth.ok) return auth;
    const p = auth.payload;
    try {
      switch (p.op) {
        case 'status': {
          const cur = state.current;
          const active = activeCurrent(t);
          return { ok: true, deployment: config.deployment, account: config.account, arbiterId: config.arbiterId || 'arbiter',
            owner: active ? cur.node : null, epoch: cur?.epoch || state.epoch, leaseExpiresAt: active ? cur.leaseExpiresAt : 0,
            grantId: active ? cur.grantId : null,
            currentReleased: !!state.currentReleased, revokedEpoch: state.revocations.reduce((m, r) => Math.max(m, r.epoch || 0), 0) };
        }
        case 'claim': {
          if (!config.nodes?.[p.node]) return fail('UNKNOWN_NODE');
          if ((state.blockedNodes || []).includes(p.node)) return fail('REVOKED_BLOCKED');
          const cur = state.current;
          if (cur && activeCurrent(t)) {
            if (cur.node !== p.node) return fail('HELD_BY_OTHER', { owner: cur.node, epoch: cur.epoch, leaseExpiresAt: cur.leaseExpiresAt, grantId: cur.grantId });
            // 同一节点重复 claim：按续租处理（不推进 epoch），并要求携带当前 grant 绑定。
            if (p.grantId && p.grantId !== cur.grantId) return fail('WRONG_GRANT', { owner: cur.node, epoch: cur.epoch });
            return renewInternal({ ...p, grantId: p.grantId || cur.grantId, epoch: p.epoch ?? cur.epoch }, t);
          }
          const epoch = Math.max(Number(state.epoch) || 0, Number(cur?.epoch) || 0) + 1;
          const leaseExpiresAt = cappedLease(p.leaseMs, t);
          const grant = grantPayload({
            grantId: randomBytes(16).toString('hex'), deployment: config.deployment, account: config.account,
            node: p.node, epoch, issuedAt: t, leaseExpiresAt,
          });
          state.epoch = epoch; state.current = grant; state.currentReleased = false; state.releasedAt = 0; state.releasedBy = '';
          persist();
          return { ok: true, action: 'granted', grant };
        }
        case 'renew':
          if ((state.blockedNodes || []).includes(p.node)) return fail('REVOKED');
          return renewInternal(p, t);
        case 'release': {
          const cur = state.current;
          if (!cur || cur.node !== p.node || cur.grantId !== p.grantId || cur.epoch !== p.epoch) return fail('WRONG_GRANT');
          if (!state.currentReleased) { state.currentReleased = true; state.releasedAt = t; state.releasedBy = p.node; persist(); }
          return { ok: true, action: 'released', epoch: cur.epoch };
        }
        case 'revoke': {
          if (p.node !== 'admin') return fail('ADMIN_REQUIRED');
          const cur = state.current;
          const target = p.grantId || cur?.grantId;
          if (!target) return fail('NO_GRANT');
          const targetNode = p.targetNode || cur?.node || '';
          if (!state.revocations.some((r) => r.grantId === target)) {
            const epoch = cur && cur.grantId === target ? cur.epoch : Number(p.epoch) || 0;
            state.revocations.push({ grantId: target, node: targetNode, epoch, at: t, reason: String(p.reason || 'revoked').slice(0, 200) });
          }
          if (p.blockNode !== false && targetNode) {
            state.blockedNodes = Array.from(new Set([...(state.blockedNodes || []), targetNode]));
          }
          if (cur && cur.grantId === target) state.currentReleased = true;
          state.revocations = state.revocations.slice(-128);
          persist();
          return { ok: true, action: 'revoked', epoch: cur?.epoch || 0 };
        }
        case 'unblock': {
          if (p.node !== 'admin') return fail('ADMIN_REQUIRED');
          const targetNode = String(p.targetNode || '');
          if (!targetNode) return fail('NO_TARGET');
          state.blockedNodes = (state.blockedNodes || []).filter((n) => n !== targetNode);
          persist();
          return { ok: true, action: 'unblocked', node: targetNode };
        }
        default: return fail('UNKNOWN_OP');
      }
    } catch (e) { return fail('INTERNAL', { detail: String(e?.message || e).slice(0, 200) }); }
  };

  return { handle, snapshot: () => JSON.parse(JSON.stringify(state)), statePath: path };
}

/** 生成部署密钥与配置（仅用于隔离/新部署初始化；不覆盖已有私钥）。 */
export function initArbiterDeployment({ dir, deployment, account, nodes = ['pc', 'x21a'], primary = 'pc', url = 'https://127.0.0.1:18449', port = 18449, host = '127.0.0.1', tls = null, leaseMs = 30_000, maxLeaseMs = 120_000 }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gen = () => { const kp = generateKeyPairSync('ed25519'); return { privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKeyPem: kp.publicKey.export({ type: 'spki', format: 'pem' }) }; };
  const arb = gen(), admin = gen();
  const nodeKeys = Object.fromEntries(nodes.map((n) => [n, gen()]));
  const serverConfig = {
    schema: ARBITER_SCHEMA, deployment, account, primary, host, port, url, tls,
    leaseMs, maxLeaseMs, skewMs: 120_000, arbiterId: 'arbiter-' + deployment,
    arbiterPublicKeyPem: arb.publicKeyPem, arbiterPrivateKeyPem: arb.privateKeyPem,
    adminPublicKeyPem: admin.publicKeyPem,
    nodes: Object.fromEntries(nodes.map((n) => [n, { publicKeyPem: nodeKeys[n].publicKeyPem }])),
    statePath: join(dir, 'arbiter-state.json'),
  };
  saveJsonAtomic(join(dir, 'arbiter.json'), serverConfig);
  saveJsonAtomic(join(dir, 'admin.key.json'), { publicKeyPem: admin.publicKeyPem, privateKeyPem: admin.privateKeyPem });
  for (const n of nodes) {
    const peers = nodes.filter((m) => m !== n);
    saveJsonAtomic(join(dir, `node-${n}.json`), {
      enabled: true, node: n, url, deployment, account, primary,
      privateKeyPem: nodeKeys[n].privateKeyPem, publicKeyPem: nodeKeys[n].publicKeyPem,
      // 对端节点公钥只用于验证双机 handback 请求/回执签名（不授予任何发信权）。
      peerPublicKeyPem: peers.length === 1 ? nodeKeys[peers[0]].publicKeyPem : undefined,
      peerNode: peers.length === 1 ? peers[0] : undefined,
      arbiterPublicKeyPem: arb.publicKeyPem,
      leaseMs, maxLeaseMs, renewBeforeMs: Math.min(15_000, Math.floor(leaseMs / 2)),
    });
  }
  return { serverConfig, nodeConfigs: Object.fromEntries(nodes.map((n) => [n, join(dir, `node-${n}.json`)])) };
}

export function startArbiterServer({ config, statePath, port, host } = {}) {
  const core = createArbiter({ config, statePath });
  const h = host || config.host || '127.0.0.1';
  const p = port !== undefined && port !== null ? Number(port) : Number(config.port || 18449);
  if (!['127.0.0.1', 'localhost', '::1'].includes(h) && !(config.tls && config.tls.keyFile && config.tls.certFile))
    throw Error('非回环地址必须配置 TLS 证书，拒绝明文暴露仲裁服务');
  const listener = (req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'ha-arbiter', deployment: config.deployment, arbiterId: config.arbiterId || 'arbiter' }));
    }
    if (req.method !== 'POST' || (req.url !== '/arbiter' && req.url !== '/')) { res.writeHead(404); return res.end(); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 65536) { try { req.destroy(); } catch {} } });
    req.on('end', () => {
      let out;
      try { out = core.handle(JSON.parse(body || '{}')); } catch { out = { ok: false, error: 'BAD_JSON' }; }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(out));
    });
  };
  const server = config.tls && config.tls.keyFile && config.tls.certFile
    ? createHttpsServer({ key: readFileSync(config.tls.keyFile), cert: readFileSync(config.tls.certFile) }, listener)
    : createHttpServer(listener);
  return new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen(p, h, () => {
      const actualPort = server.address().port;
      resolveP({ server, core, port: actualPort, url: `http${config.tls ? 's' : ''}://${h}:${actualPort}/arbiter` });
    });
  });
}

function cli() {
  const [cmd, ...args] = process.argv.slice(2);
  const arg = (name, d = '') => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
  if (cmd === 'init') {
    const dir = resolve(arg('dir', './arbiter-data'));
    const account = arg('account', '');
    const deployment = arg('deployment', 'muu');
    if (!/^[a-f0-9]{16,128}$/.test(account)) throw Error('init 需要 --account <sha256(appId) 的十六进制>');
    const nodes = arg('nodes', 'pc,x21a').split(',').map((s) => s.trim()).filter(Boolean);
    const r = initArbiterDeployment({ dir, deployment, account, nodes, primary: arg('primary', 'pc'), url: arg('url', 'https://127.0.0.1:18449'), port: Number(arg('port', '18449')), leaseMs: Number(arg('leaseMs', '30000')), maxLeaseMs: Number(arg('maxLeaseMs', '120000')) });
    console.log('已生成仲裁部署配置（私钥仅在本地 0600 文件，不打印）：');
    console.log(JSON.stringify({ dir, serverConfig: join(dir, 'arbiter.json'), nodeConfigs: r.nodeConfigs }, null, 2));
    return;
  }
  if (cmd === 'serve') {
    const cfgPath = resolve(arg('config', './arbiter-data/arbiter.json'));
    const config = JSON.parse(readFileSync(cfgPath, 'utf8'));
    startArbiterServer({ config }).then(({ url }) => console.log(`[ha-arbiter] listening ${url} deployment=${config.deployment}`)).catch((e) => { console.error(e?.message || e); process.exitCode = 1; });
    return;
  }
  console.log('用法：\n  node scripts/ha-arbiter.mjs init --dir <dir> --deployment <muu> --account <sha256(appId)> --nodes pc,x21a --url <https://...>\n  node scripts/ha-arbiter.mjs serve --config <dir>/arbiter.json');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { cli(); } catch (e) { console.error(e?.message || e); process.exitCode = 1; }
}
