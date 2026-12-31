/**
 * 主副机「暂停 / 恢复」远端确认协议（纯 Node，无第三方依赖）。
 *
 * 设计约束（验收任务书 P0 表四、五行；第五节第 6 条）：
 *  - 每条指令绑定 commandId + epoch + owner + 目标节点 + 发出节点 + 过期时间；
 *  - 副机只有在本机实际停止/禁发 QQ 与外部业务并回读持久化状态后才产生 accepted ACK；
 *  - ACK 必须原样回显绑定字段；旧代、旧 commandId、重复但内容冲突、错节点、错命令的 ACK 一律拒绝；
 *  - 恢复业务（RESUME）与交还权限（HANDBACK）是两个独立动作：owner 仍是副机时，RESUME 不改变 owner。
 */
import { randomBytes } from 'node:crypto';

export const COMMAND_VERSION = 1;
export const COMMAND_KINDS = Object.freeze(['pause', 'resume']);

function need(cond, code, message) {
  if (!cond) {
    const err = new Error(message);
    err.code = code;
    throw err;
  }
}

/** 生成一条待发送的暂停/恢复指令。commandId 可由调用方传入以支持幂等重试。 */
export function issueCommand(state, kind, { target, now = Date.now(), ttlMs = 30_000, commandId } = {}) {
  need(COMMAND_KINDS.includes(kind), 'BAD_KIND', `未知指令类型 ${kind}`);
  need(state && state.deployment && state.primary && state.node && state.owner, 'BAD_STATE', '缺少主副机状态');
  need(Number.isSafeInteger(state.epoch) && state.epoch >= 0, 'BAD_STATE', '缺少有效 epoch');
  const to = target || (state.node === state.primary ? state.standby : state.primary);
  need(to && to !== state.node, 'BAD_TARGET', '目标节点不能是发出节点');
  const ttl = Number.isFinite(Number(ttlMs)) ? Math.max(1000, Number(ttlMs)) : 30_000;
  return {
    v: COMMAND_VERSION,
    commandId: commandId || randomBytes(16).toString('hex'),
    kind,
    deployment: state.deployment,
    primary: state.primary,
    issuer: state.node,
    owner: state.owner,
    epoch: state.epoch,
    target: to,
    issuedAt: now,
    expiresAt: now + ttl,
  };
}

/** 在接收端校验指令是否适用于本机当前权威状态。 */
export function validateCommand(cmd, ctx, now = Date.now()) {
  const fail = (reason) => ({ ok: false, reason });
  if (!cmd || cmd.v !== COMMAND_VERSION) return fail('BAD_COMMAND');
  if (!COMMAND_KINDS.includes(cmd.kind)) return fail('BAD_KIND');
  if (typeof cmd.commandId !== 'string' || !/^[a-f0-9]{16,128}$/.test(cmd.commandId)) return fail('BAD_COMMAND_ID');
  if (!ctx || !ctx.deployment || !ctx.node || !ctx.peer) return fail('BAD_CONTEXT');
  if (cmd.deployment !== ctx.deployment || cmd.primary !== ctx.primary) return fail('DEPLOYMENT_MISMATCH');
  if (cmd.target !== ctx.node) return fail('WRONG_TARGET');
  if (cmd.issuer !== ctx.peer) return fail('WRONG_ISSUER');
  if (!Number.isSafeInteger(cmd.epoch) || cmd.epoch < 0) return fail('BAD_EPOCH');
  if (!Number.isFinite(cmd.issuedAt) || !Number.isFinite(cmd.expiresAt) || cmd.expiresAt <= cmd.issuedAt) return fail('BAD_COMMAND');
  if (now > cmd.expiresAt) return fail('COMMAND_EXPIRED');
  if (Number.isFinite(ctx.now) && cmd.issuedAt > ctx.now + 5000) return fail('COMMAND_FROM_FUTURE');
  if (ctx.epoch !== undefined && cmd.epoch !== ctx.epoch) return fail('STALE_OR_FOREIGN_EPOCH');
  if (ctx.owner !== undefined && cmd.owner !== ctx.owner) return fail('WRONG_OWNER');
  return { ok: true, reason: 'OK' };
}

/** 副机回读后构造 ACK。observed 必须来自持久化状态与真实进程/网关探测。 */
export function buildAck(cmd, node, observed, { now = Date.now(), accepted = true, reason = '' } = {}) {
  return {
    v: COMMAND_VERSION,
    type: 'control-ack',
    commandId: cmd.commandId,
    commandKind: cmd.kind,
    deployment: cmd.deployment,
    primary: cmd.primary,
    issuer: cmd.issuer,
    owner: cmd.owner,
    epoch: cmd.epoch,
    target: cmd.target,
    node,
    accepted: accepted === true,
    reason: String(reason || ''),
    observed: {
      pause: String(observed?.pause || 'unknown'),
      state: String(observed?.state || 'unknown'),
      owner: String(observed?.owner || 'unknown'),
      epoch: Number.isSafeInteger(observed?.epoch) ? observed.epoch : -1,
      canSend: observed?.canSend === true,
      qqEnabled: observed?.qqEnabled === true,
      qqOnline: observed?.qqOnline === true,
      qqRunning: observed?.qqRunning === true,
      readbackOk: observed?.readbackOk === true,
      readbackAt: Number.isFinite(observed?.readbackAt) ? observed.readbackAt : now,
    },
    at: now,
  };
}

function ackBindingOk(ack, cmd) {
  return ack && ack.v === COMMAND_VERSION && ack.type === 'control-ack' &&
    ack.commandId === cmd.commandId && ack.commandKind === cmd.kind &&
    ack.deployment === cmd.deployment && ack.primary === cmd.primary &&
    ack.issuer === cmd.issuer && ack.owner === cmd.owner && ack.epoch === cmd.epoch &&
    ack.target === cmd.target && ack.node === cmd.target;
}

/**
 * 在指令发出端校验 ACK。ctx.node 是目标节点（cmd.target）。
 * 拒绝：旧代（epoch 不等于当前指令/权威状态）、旧 commandId、重复但内容冲突、错节点、错命令、超时、不实观测。
 */
export function verifyAck(ack, cmd, ctx, now = Date.now()) {
  const fail = (reason) => ({ ok: false, reason });
  if (!ack || typeof ack !== 'object') return fail('NO_ACK');
  if (!ackBindingOk(ack, cmd)) {
    if (ack.commandId !== cmd.commandId) return fail('WRONG_COMMAND_ID');
    if (ack.commandKind !== cmd.kind) return fail('WRONG_KIND');
    if (ack.node !== cmd.target || ack.target !== cmd.target) return fail('WRONG_NODE');
    if (ack.epoch !== cmd.epoch) return fail('STALE_EPOCH');
    if (ack.owner !== cmd.owner) return fail('WRONG_OWNER');
    return fail('BAD_ACK_BINDING');
  }
  if (now > cmd.expiresAt) return fail('ACK_AFTER_TIMEOUT');
  if (ctx && ctx.epoch !== undefined && cmd.epoch !== ctx.epoch) return fail('STALE_EPOCH');
  if (ctx && ctx.owner !== undefined && cmd.owner !== ctx.owner) return fail('WRONG_OWNER');
  if (ctx && ctx.node && ack.node !== ctx.node) return fail('WRONG_NODE');
  const o = ack.observed;
  if (!o || typeof o !== 'object' || o.readbackOk !== true) return fail('NO_READBACK');
  if (o.epoch !== cmd.epoch) return fail('ACK_OBSERVED_STALE_EPOCH');
  if (o.owner !== cmd.owner) return fail('ACK_OBSERVED_WRONG_OWNER');
  if (ack.accepted !== true) return fail(ack.reason || 'REMOTE_REJECTED');
  if (cmd.kind === 'pause') {
    if (o.pause !== 'pause-all') return fail('REMOTE_NOT_PAUSED');
    if (o.canSend !== false) return fail('REMOTE_STILL_CAN_SEND');
    if (o.qqEnabled !== false || o.qqRunning !== false) return fail('REMOTE_QQ_NOT_STOPPED');
  } else {
    if (o.pause !== 'none') return fail('REMOTE_NOT_RESUMED');
    if (cmd.owner === cmd.target) {
      // 副机是当前 owner：恢复业务后它仍须是 ACTIVE 且可发；但 owner 不变，电脑不得据此认为自己已持权。
      if (o.state !== 'ACTIVE' || o.canSend !== true) return fail('REMOTE_OWNER_NOT_RESUMED');
    } else {
      // 电脑是 owner：副机恢复后仍不得有发信权。
      if (o.canSend !== false) return fail('REMOTE_STANDBY_CAN_SEND');
      if (o.state === 'ACTIVE') return fail('REMOTE_CLAIMS_ACTIVE');
    }
  }
  return { ok: true, reason: 'OK', ack };
}

/**
 * 汇总指令结果。只有 ackCheck.ok 才允许宣称全局成功。
 * 返回的 ok/confirmed/global 供 settings-host 与客户端如实展示。
 */
export function describeCommandOutcome(cmd, { ack, ackCheck, local = {} } = {}) {
  if (ackCheck?.ok) {
    if (cmd.kind === 'pause') {
      return {
        ok: true, confirmed: true, global: true, commandId: cmd.commandId, action: 'pause',
        epoch: cmd.epoch, owner: cmd.owner, state: local.state || 'FENCED', pause: 'pause-all',
        local: { ...local, paused: true }, remote: { confirmed: true, node: cmd.target, ack },
        note: '已全部暂停：本机与副机均已确认停止发信',
      };
    }
    const phoneOwns = cmd.owner === cmd.target;
    return {
      ok: true, confirmed: true, global: true, commandId: cmd.commandId, action: 'resume',
      epoch: cmd.epoch, owner: cmd.owner, state: local.state || (phoneOwns ? 'STANDBY' : 'ACTIVE'), pause: 'none',
      local: { ...local, paused: false }, remote: { confirmed: true, node: cmd.target, ack },
      ownerIsStandby: phoneOwns, pcOwnsBusiness: !phoneOwns,
      note: phoneOwns
        ? '已恢复业务：副机仍持有发信权，电脑未接管；交还权限需单独执行'
        : '已恢复业务：副机已确认解除暂停，电脑继续持有发信权',
    };
  }
  const why = ackCheck?.reason || 'NO_ACK';
  if (cmd.kind === 'pause') {
    return {
      ok: false, confirmed: false, global: false, commandId: cmd.commandId, action: 'pause',
      epoch: cmd.epoch, owner: cmd.owner, state: local.state || 'FENCED', pause: 'pause-all',
      local: { ...local, paused: true },
      remote: { confirmed: false, node: cmd.target, reason: why },
      reason: why,
      note: '本机已暂停，副机未确认，不承诺全部已停',
    };
  }
  return {
    ok: false, confirmed: false, global: false, commandId: cmd.commandId, action: 'resume',
    epoch: cmd.epoch, owner: cmd.owner, state: local.state || 'FENCED', pause: local.pause || 'pause-all',
    local: { ...local, paused: true },
    remote: { confirmed: false, node: cmd.target, reason: why },
    reason: why,
    note: '副机未确认恢复，本机仍保持暂停，不宣称已恢复持权',
  };
}
