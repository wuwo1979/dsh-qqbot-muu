/**
 * 主副机唯一授权与状态机（纯 Node，无第三方依赖）。
 *
 * 架构硬约束（见 AGENTS.md / docs/DSH主副机架构权威规范.md）：
 *  - `primary` 是固定的主服务器身份，任何临时故障切换都不能改写它；
 *  - `owner` 是当前持有有效发信权的节点，`active` 是当前实际承担业务的节点；
 *  - 手机仅在主机故障期间临时接管，主机恢复后先追平数据再自动交还；
 *  - 全双工同步 ≠ 两个 QQ 网关同时发信；所有正式发送路径必须调用 assertCanSend()。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { verifyArbiterGrant } from './ha-arbiter-grant.js';
import { channelStandbyList, verifyActiveChannelGrant } from './ha-channel-grant.js';

export const STATES = Object.freeze([
  'ACTIVE', 'STANDBY', 'SUSPECT', 'TAKING_OVER', 'RECOVERING',
  'HANDING_BACK', 'FENCED', 'DEGRADED', 'CONFLICT',
]);
export const PAUSE_KINDS = Object.freeze([
  'none', 'maintenance', 'pause-all', 'graceful-shutdown', 'unexpected',
]);
export const HA_SCHEMA = 1;

export class HAError extends Error {
  constructor(code, message) {
    super(`[${code}] ${message}`);
    this.name = 'HAError';
    this.code = code;
  }
}

export function haStatePath(dataRoot) {
  return join(String(dataRoot || ''), '.qqbot', 'ha-state.json');
}

export function defaultHaState({ deployment = 'muu', primary = 'pc', standby = 'x21a', auxiliary = 'tb132fu', node = 'pc' } = {}) {
  return {
    schema: HA_SCHEMA,
    deployment,
    primary,
    standby,
    auxiliary,
    node,
    owner: primary,
    state: primary === node ? 'ACTIVE' : 'STANDBY',
    pause: 'none',
    epoch: 0,
    leaseExpiresAt: 0,
    lastHeartbeatAt: '',
    arbiter: { configured: false, reachable: false, mode: 'none', at: '' },
    autoTakeover: false,
    autoHandback: false,
    sync: { seq: 0, ack: 0, pending: 0, lagMs: 0, lastSyncAt: '' },
    inFlight: { count: 0, ids: [] },
    evidence: { gateway: 'unknown', inboundAt: '', modelAt: '', sentAt: '', receiptAt: '', dbAt: '' },
    note: '',
    updatedAt: new Date().toISOString(),
  };
}

export function loadHaState(dataRoot) {
  const path = haStatePath(dataRoot);
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    if (!s || s.schema !== HA_SCHEMA || !s.primary || !s.owner || !STATES.includes(s.state)) {
      throw new HAError('HA_STATE_INVALID', `ha-state.json 结构无效：${path}`);
    }
    return s;
  } catch (e) {
    if (e instanceof HAError && !existsSync(path)) return defaultHaState();
    if (e instanceof HAError) throw e;
    if (!existsSync(path)) return defaultHaState();
    throw new HAError('HA_STATE_INVALID', `ha-state.json 解析失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

export function saveHaState(dataRoot, state, basePath = haStatePath(dataRoot)) {
  const dir = dirname(basePath);
  try { mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  const tmp = `${basePath}.${process.pid}.${Date.now()}.tmp`;
  const out = { ...state, updatedAt: new Date().toISOString() };
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, basePath);
  return out;
}

/** 固定身份校验：primary 永不因故障切换而改变。 */
export function assertIdentity(state, { deployment, primary, node }) {
  if (deployment && state.deployment !== deployment)
    throw new HAError('DEPLOYMENT_MISMATCH', `部署不匹配：${state.deployment} ≠ ${deployment}`);
  if (primary && state.primary !== primary)
    throw new HAError('PRIMARY_IMMUTABLE', '主服务器身份固定，禁止通过切换改写 primary');
  if (node && ![state.primary, state.standby].includes(node))
    throw new HAError('UNKNOWN_NODE', `未知节点 ${node}`);
}

export function isSendAllowed(state, node, now = Date.now()) {
  if (state.pause && state.pause !== 'none' && state.pause !== 'unexpected')
    return { ok: false, reason: `PAUSED:${state.pause}` };
  if (state.state === 'FENCED') return { ok: false, reason: 'FENCED' };
  if (state.state === 'CONFLICT') return { ok: false, reason: 'CONFLICT' };
  // 主机新获得仲裁 grant 后的恢复核对门：RECOVERING/HANDING_BACK 以及持久门控未清除前，任何节点都不得发信。
  if (state.state === 'RECOVERING') return { ok: false, reason: 'RECOVERING' };
  if (state.state === 'HANDING_BACK') return { ok: false, reason: 'HANDING_BACK' };
  if (state.recoveryGate && state.recoveryGate.active === true) return { ok: false, reason: 'PRIMARY_RECOVERY_GATE' };
  if (state.owner !== node) return { ok: false, reason: `NOT_OWNER:${state.owner}` };
  // 备用机只有在 ACTIVE（临时承担业务）且持有效有限租约/代次时才可发信；
  // STANDBY / RECOVERING / HANDING_BACK / SUSPECT 等状态下即使 owner 字段残留为副机也一律禁发。
  if (node !== state.primary) {
    if (node !== state.standby || state.state !== 'ACTIVE' ||
        !Number.isSafeInteger(state.leaseExpiresAt) || state.leaseExpiresAt <= 0 ||
        !Number.isSafeInteger(state.epoch) || state.epoch < 1)
      return { ok: false, reason: 'INVALID_GRANT' };
  }
  if (state.leaseExpiresAt > 0 && now >= state.leaseExpiresAt)
    return { ok: false, reason: 'LEASE_EXPIRED' };
  return { ok: true, reason: 'AUTHORIZED' };
}

/**
 * 独立仲裁强制校验：当 dataRoot/.qqbot/ha-arbiter.json 声明 required=true 时，
 * 包括 primary（电脑/云服务器）在内的所有节点必须持有仲裁签名的有限期授权才能发信。
 * 默认不存在该文件时保持旧行为（固定主机身份放行），不自动开启自动接管。
 */
export function assertArbiterGrant({ dataRoot, node, state, now = Date.now() }) {
  const cfg = readArbiterPolicy(dataRoot);
  if (!cfg.required) {
    // 状态已声明处于独立仲裁模式时，策略文件缺失/被删不得静默退化为免仲裁直接发信。
    if (state?.arbiter?.configured === true && state?.arbiter?.policyRequired !== false)
      throw new HAError('ARBITER_REQUIRED', '已启用独立仲裁但策略文件缺失或关闭，禁止发信');
    return { required: false };
  }
  let grant;
  try { grant = JSON.parse(readFileSync(join(String(dataRoot || ''), '.qqbot', 'ha-arbiter-grant.json'), 'utf8')); }
  catch { throw new HAError('ARBITER_REQUIRED', '缺少独立仲裁授权，禁止发信'); }
  const v = verifyArbiterGrant(grant, {
    publicKeyPem: cfg.arbiterPublicKeyPem, deployment: state.deployment,
    account: cfg.account, node, now,
  });
  if (!v.ok) {
    const code = v.reason === 'LEASE_EXPIRED' ? 'LEASE_EXPIRED' : 'ARBITER_GRANT_INVALID';
    throw new HAError(code, `独立仲裁授权无效：${v.reason}`);
  }
  if (grant.node !== node || state.owner !== node || grant.epoch !== state.epoch ||
      (Number.isSafeInteger(state.leaseExpiresAt) && state.leaseExpiresAt > 0 && grant.leaseExpiresAt < state.leaseExpiresAt) ||
      (state.grantId && grant.grantId !== state.grantId))
    throw new HAError('ARBITER_GRANT_MISMATCH', '独立仲裁授权与本机业务权状态不一致');
  return { required: true, grant };
}

/** 配对绑定标记与临时独占标记语义不同：前者必须与 pair.json/节点/部署/账号一致才视为合法绑定。 */
function pairMarkerStatus({ dataRoot, node, deployment, appId }) {
  const mp = join(dataRoot, '.dsh-pair-required');
  if (!existsSync(mp)) return { present: false, exclusive: false, valid: false };
  let m = null;
  try { m = JSON.parse(readFileSync(mp, 'utf8')); } catch { return { present: true, exclusive: false, valid: false }; }
  if (m && typeof m.mode === 'string' && m.mode !== 'pair' && m.mode !== 'pair-binding')
    return { present: true, exclusive: true, valid: false };
  let pair = null;
  try { pair = JSON.parse(readFileSync(join(dataRoot, 'pair.json'), 'utf8')); } catch { pair = null; }
  const ok = !!pair && !!m && m.node === node && pair.node === node &&
    m.deployment === pair.deployment && (!deployment || pair.deployment === deployment) &&
    (!appId || String(pair.appId) === String(appId)) &&
    (!m.generation || m.generation === pair.generation);
  return { present: true, exclusive: false, valid: ok };
}
function readArbiterPolicy(dataRoot) {
  try {
    const cfg = JSON.parse(readFileSync(join(dataRoot, '.qqbot', 'ha-arbiter.json'), 'utf8'));
    if (typeof cfg?.required === 'boolean') return cfg;
  } catch (err) {
    if (err?.code === 'ENOENT') return { required: false };
  }
  throw new HAError('ARBITER_CONFIG_INVALID', '独立仲裁约束文件不可读或缺少布尔型 required');
}
/** 所有正式发送路径的闸门。未初始化 ha-state.json 时按固定主服务器身份放行，避免破坏既有部署。 */
export function assertCanSend({ dataRoot, node, deployment, appId, now = Date.now() }) {
  const path = haStatePath(dataRoot);
  if (!existsSync(path)) {
    const pm = pairMarkerStatus({ dataRoot, node, deployment, appId });
    if (node !== 'pc' || process.env.DSH_HA_EPOCH || pm.exclusive || (pm.present && !pm.valid) || readArbiterPolicy(dataRoot).required)
      throw new HAError('HA_SEND_DENIED','缺少有效业务权状态');
    return {ok:true,reason:'HA_NOT_INITIALIZED'};
  }
  const state = loadHaState(dataRoot);
  if (deployment) assertIdentity(state, { deployment });
  const pm = pairMarkerStatus({ dataRoot, node, deployment, appId });
  if ((node===state.primary && (pm.exclusive || (pm.present && !pm.valid))) ||
      (process.env.DSH_HA_EPOCH && (Number(process.env.DSH_HA_EPOCH)!==state.epoch || node!==state.node ||
       process.env.DSH_HA_DEPLOYMENT!==state.deployment || !state.appId || String(state.appId)!==String(appId))))
    throw new HAError('HA_SEND_DENIED','独占标记或业务身份不匹配');
  if (appId && state.appId && String(state.appId) !== String(appId))
    throw new HAError('APP_MISMATCH', '账号与主副机状态不匹配');
  const verdict = isSendAllowed(state, node, now);
  if (!verdict.ok) {
    throw new HAError('HA_SEND_DENIED',
      `发信被主副机授权拒绝：node=${node} owner=${state.owner} state=${state.state} epoch=${state.epoch} reason=${verdict.reason}`);
  }
  assertArbiterGrant({ dataRoot, node, state, now });
  return verdict;
}

/**
 * 纯函数状态转移。任何交接都必须带单调递增 epoch 和明确释放凭证；
 * 缺少独立仲裁时 autoTakeover 必须保持 false，不允许仅凭心跳超时抢发。
 */
/** 按渠道读取业务权状态。老 ha-state 没有 channels 时默认归固定主机，不受 QQ 临时接管影响。 */
export function channelStateOf(state, channel = 'wechat') {
  const cs = state?.channels && typeof state.channels === 'object' && state.channels[channel] && typeof state.channels[channel] === 'object'
    ? state.channels[channel] : {};
  return {
    channel,
    owner: typeof cs.owner === 'string' && cs.owner ? cs.owner : (state?.primary || 'pc'),
    // 缺省才视为 ACTIVE；任何未识别的渠道状态（如 HANDOFF_PENDING）原样保留，发信闸门据此拒绝，绝不默认放行。
    state: cs.state === undefined ? 'ACTIVE' : (STATES.includes(cs.state) ? cs.state : (typeof cs.state === 'string' && cs.state ? cs.state : 'INVALID')),
    pause: typeof cs.pause === 'string' && cs.pause ? cs.pause : 'none',
    epoch: Number.isSafeInteger(cs.epoch) ? cs.epoch : (Number.isSafeInteger(state?.epoch) ? state.epoch : 0),
    leaseExpiresAt: Number.isSafeInteger(cs.leaseExpiresAt) ? cs.leaseExpiresAt : 0,
    grantId: typeof cs.grantId === 'string' ? cs.grantId : '',
    issuer: typeof cs.issuer === 'string' ? cs.issuer : '',
    account: typeof cs.account === 'string' ? cs.account : '',
    standbys: channelStandbyList(state, channel),
    updatedAt: typeof cs.updatedAt === 'string' ? cs.updatedAt : '',
  };
}

/** 渠道级发送闸门：只看本渠道 owner/lease 与全局 pause-all，QQ 接管标记/全局 owner 不误伤微信。
 *  非主节点必须是本渠道登记的有序备用节点之一（微信缺省仅原备用手机，平板需显式登记），
 *  并且必须带可验签的来源（issuer）与凭证编号，单靠本地 owner/epoch/未来到期时间不足以放行。 */
export function isChannelSendAllowed(state, node, channel = 'wechat', now = Date.now()) {
  if (state?.pause === 'pause-all') return { ok: false, reason: 'PAUSED:pause-all' };
  const cs = channelStateOf(state, channel);
  if (cs.pause && cs.pause !== 'none') return { ok: false, reason: `CHANNEL_PAUSED:${cs.pause}` };
  if (cs.state === 'FENCED' || cs.state === 'CONFLICT' || cs.state === 'HANDING_BACK' || cs.state === 'RECOVERING')
    return { ok: false, reason: `CHANNEL_${cs.state}` };
  if (cs.state !== 'ACTIVE') return { ok: false, reason: `CHANNEL_${cs.state}` };
  if (cs.owner !== node) return { ok: false, reason: `CHANNEL_NOT_OWNER:${cs.owner}` };
  if (node !== state.primary) {
    if (!cs.standbys.includes(node) || !Number.isSafeInteger(cs.epoch) || cs.epoch < 1 ||
        !Number.isSafeInteger(cs.leaseExpiresAt) || cs.leaseExpiresAt <= 0)
      return { ok: false, reason: 'CHANNEL_INVALID_GRANT' };
    if (!cs.grantId || !cs.issuer || cs.issuer === node)
      return { ok: false, reason: 'CHANNEL_GRANT_PROOF_MISSING' };
  }
  if (cs.leaseExpiresAt > 0 && now >= cs.leaseExpiresAt) return { ok: false, reason: 'LEASE_EXPIRED' };
  return { ok: true, reason: 'AUTHORIZED', channel, owner: cs.owner, epoch: cs.epoch };
}

export function assertChannelCanSend({ dataRoot, node = 'pc', deployment, appId, channel = 'wechat', now = Date.now() }) {
  const initialized = existsSync(haStatePath(dataRoot));
  const state = initialized ? loadHaState(dataRoot) : defaultHaState({ node });
  if (deployment) assertIdentity(state, { deployment });
  if (appId && state.appId && String(state.appId) !== String(appId))
    throw new HAError('APP_MISMATCH', '账号与渠道状态不匹配');
  const verdict = isChannelSendAllowed(state, node, channel, now);
  if (!verdict.ok) {
    throw new HAError('HA_SEND_DENIED',
      `渠道发信被业务权拒绝：channel=${channel} node=${node} owner=${channelStateOf(state, channel).owner} reason=${verdict.reason}`);
  }
  if (node !== state.primary && initialized) {
    const proof = verifyActiveChannelGrant(dataRoot, { node, channel, state, now, account: appId ?? channelStateOf(state, channel).account, deployment });
    if (!proof.ok) {
      throw new HAError('HA_SEND_DENIED',
        `渠道发信缺少合法授权凭证：channel=${channel} node=${node} reason=${proof.reason}`);
    }
  }
  return verdict;
}

export function transition(state, event, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const next = {
    ...state,
    sync: { ...(state.sync || {}) },
    arbiter: { ...(state.arbiter || {}) },
    inFlight: { ...(state.inFlight || {}) },
    evidence: { ...(state.evidence || {}) },
    updatedAt: new Date(now).toISOString(),
  };
  assertIdentity(next, ctx);

  const requireEpoch = (epoch) => {
    if (!Number.isSafeInteger(epoch) || epoch <= next.epoch)
      throw new HAError('STALE_EPOCH', `交接代次必须递增：${epoch} <= ${next.epoch}`);
    next.epoch = epoch;
  };
  const requireRelease = () => {
    if (!ctx.releasedByPrimary && !ctx.arbiterGrant)
      throw new HAError('NO_RELEASE_PROOF', '缺少主机明确释放凭证或仲裁授权，禁止接管');
  };

  if (['FENCED','CONFLICT'].includes(next.state) &&
      ['PRIMARY_RECOVERED','CATCHUP_COMPLETE','PRIMARY_SUSPECT'].includes(event)) return next;
  switch (event) {
    case 'PAUSE_ALL':
      if (['FENCED','CONFLICT'].includes(next.state) && next.pause==='none') break; // 维护者暂停全部业务：两端都不许自行恢复发信
      next.pause = PAUSE_KINDS.includes(ctx.pause) ? ctx.pause : 'pause-all';
      next.state = 'FENCED';
      next.autoTakeover = false;
      next.note = ctx.reason || '维护者暂停全部业务';
      break;
    case 'RESUME':
      if (next.pause === 'none' || next.state === 'CONFLICT') break;
      next.pause = 'none';
      // 恢复暂停不能绕过主机新 grant 的恢复核对门：仍需追平/确认后才能 ACTIVE。
      next.state = next.owner === next.primary
        ? (next.recoveryGate && next.recoveryGate.active === true ? 'RECOVERING' : 'ACTIVE')
        : 'STANDBY';
      next.note = ctx.reason || '维护者恢复业务';
      break;
    case 'PRIMARY_SUSPECT':
      if (next.pause !== 'none' || ['FENCED','CONFLICT'].includes(next.state)) break;
      if (next.owner === next.primary) next.state = 'SUSPECT';
      break;
    case 'PRIMARY_CONFIRMED_DOWN':
      if (next.pause !== 'none') return next;
      if (next.state !== 'SUSPECT') throw new HAError('BAD_TRANSITION', '未经过 SUSPECT 不能直接确认故障');
      next.state = 'DEGRADED';
      next.autoTakeover = false; // 只有仲裁或明确释放凭证才允许进一步接管
      break;
    case 'TAKEOVER_GRANTED': {
      if (next.pause !== 'none') throw new HAError('PAUSED', '维护者已暂停业务，禁止接管');
      if (['FENCED','CONFLICT'].includes(next.state) || next.owner!==next.primary)
        throw new HAError('HA_SEND_DENIED','当前状态禁止授予新接管');
      requireRelease();
      requireEpoch(ctx.epoch);
      next.owner = next.standby;
      next.state = 'ACTIVE';
      if(!Number.isSafeInteger(ctx.leaseExpiresAt) || ctx.leaseExpiresAt<=now) throw new HAError('INVALID_LEASE','接管必须有有效期限');
      next.leaseExpiresAt=ctx.leaseExpiresAt;
      next.autoTakeover = !!ctx.arbiterGrant;
      next.note = ctx.reason || '主机故障临时接管（不改变主副机身份）';
      break;
    }
    case 'PRIMARY_RECOVERED':
      if (next.owner !== next.primary) next.state = 'RECOVERING';
      break;
    case 'CATCHUP_COMPLETE':
      if (next.owner === next.primary) next.state = 'ACTIVE';
      else if (next.state === 'RECOVERING' || next.state === 'HANDING_BACK') next.state = 'HANDING_BACK';
      break;
    case 'HANDBACK_COMPLETE': {
      requireEpoch(ctx.epoch);
      if (next.state !== 'HANDING_BACK')
        throw new HAError('BAD_TRANSITION', '必须先追平数据并进入交还阶段');
      if (Number(next.sync?.pending || 0) > 0 || Number(next.inFlight?.count || 0) > 0)
        throw new HAError('SYNC_PENDING', '仍有待同步消息或在途任务，禁止交还');
      next.owner = next.primary;
      next.state = 'ACTIVE';
      next.leaseExpiresAt = 0;
      next.autoTakeover = false;
      next.recoveryDetectedAt = '';
      next.note = ctx.reason || '主机数据追平，自动交还业务';
      break;
    }
    case 'FENCE':
      next.state = 'FENCED';
      next.note = ctx.reason || '已隔离发信权';
      break;
    case 'CONFLICT':
      next.state = 'CONFLICT';
      next.autoTakeover = false;
      next.note = ctx.reason || '授权或数据冲突，进入受控降级';
      break;
    case 'ARBITER_UPDATE':
      next.arbiter = { ...next.arbiter, ...(ctx.arbiter || {}) };
      next.autoTakeover = !!(next.arbiter.configured && next.arbiter.reachable && next.autoTakeover);
      break;
    case 'HEARTBEAT':
      next.lastHeartbeatAt = new Date(now).toISOString();
      next.sync = { ...next.sync, ...(ctx.sync || {}) };
      if (ctx.inFlight) next.inFlight = { ...next.inFlight, ...ctx.inFlight };
      if (ctx.evidence) next.evidence = { ...next.evidence, ...ctx.evidence };
      break;
    default:
      throw new HAError('UNKNOWN_EVENT', `未知状态事件 ${event}`);
  }
  return next;
}

/** 设置页/管理入口使用的统一状态描述，禁止把各类状态笼统显示成「未知」。 */
export function describeStatus(state, extra = {}) {
  const stateLabel = {
    ACTIVE: '承担正式业务', STANDBY: '热备用', SUSPECT: '疑似主机故障',
    TAKING_OVER: '正在获取接管权限', RECOVERING: '主机恢复并追平数据',
    HANDING_BACK: '正在交还业务', FENCED: '禁止业务发信',
    DEGRADED: '部分服务不可用', CONFLICT: '权限或数据冲突',
  }[state.state] || state.state;
  const pauseLabel = {
    none: '', maintenance: '计划维护', 'pause-all': '维护者已暂停全部业务',
    'graceful-shutdown': '计划关机并主动交接', unexpected: '异常停机',
  }[state.pause] || '';
  return {
    ...state,
    ...extra,
    labels: {
      primary: state.primary === 'pc' ? '电脑' : state.primary,
      standby: state.standby === 'x21a' ? 'X21A' : state.standby,
      auxiliary: state.auxiliary === 'tb132fu' ? 'TB132FU' : state.auxiliary,
      active: state.owner === state.primary
        ? (state.primary === 'pc' ? '电脑' : state.primary)
        : (state.owner === state.standby && state.standby === 'x21a' ? 'X21A' : state.owner),
      state: stateLabel,
      pause: pauseLabel,
      autoTakeover: state.autoTakeover ? '已启用' : '未启用（缺少独立仲裁或释放凭证）',
      autoHandback: state.autoHandback ? '已启用' : '未启用',
    },
  };
}

// The SDK routes middleware, streaming retries and media through this same client.
// Re-check after token retrieval and on each request, including a late stream flush.
export function guardQqClient(bot,identity) {
  const client=bot.apiClient;
  if(typeof client?.request!=='function'){
    if(process.env.DSH_HA_EPOCH || existsSync(haStatePath(identity.dataRoot)) ||
       existsSync(join(identity.dataRoot,'.dsh-pair-required'))) throw new HAError('SDK_UNSUPPORTED','QQ SDK 缺少可校验的请求入口');
    return false;
  }
  const request=client.request;
  client.request=async function(token,method,...args){
    if(!['GET','HEAD','OPTIONS'].includes(String(method).toUpperCase()))assertCanSend(identity);
    return request.call(this,token,method,...args);
  };
  return true;
}
