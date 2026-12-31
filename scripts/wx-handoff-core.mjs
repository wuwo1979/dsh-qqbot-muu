// 主机侧微信渠道交接编排（可注入依赖，便于隔离测试）：
// - 只有明确 reconciled 的追平结果才允许继续；
// - 释放前先落 HANDOFF_PENDING（发信闸门拒绝），任何阶段失败都不会回到「可发」；
// - 来源端公钥只认主机预登记的 nodeKeys，不信任响应里自带的公钥；
// - 目标端确认（或按同一 grantId 的状态回读证实）之后才写 ACTIVE；
// - 中断可恢复：同一 handoffId / grantId 继续，不重复签发。
import { randomUUID } from 'node:crypto'
import { channelStandbyList, verifyChannelGrant, readGrantLedger, renewalDelegationBody, signRenewalDelegation, channelGrantBody } from '../dist/features/ha-channel-grant.js'
function rawChannel(state) { return (state && state.channels && state.channels.wechat) || {} }

export async function catchUpNode({ node, syncNode, maxPages = 32 }) {
  let last = null
  for (let page = 0; page < maxPages; page++) {
    const r = await syncNode(node, { full: true, duplex: false })
    last = r
    if (!r || !r.ok) throw Error('交接前数据追平失败（' + node + '）：' + String(r?.error || r?.historyError || r?.pairError || r?.phoneToPcError || r?.pcToPhoneError || r?.receiptError || 'sync-not-ok') + '；未请求释放业务权')
    if (reconciledResult(r)) return { pages: page + 1, last: r }
    if (!r.morePhone && !r.morePc) throw Error('交接前数据尚未对账完成（' + node + '）：存在待核对回执或未完成项；未请求释放业务权')
  }
  throw Error('交接前数据追平超过 ' + maxPages + ' 页上限（' + node + '）；未请求释放业务权')
}
function reconciledResult(result) {
  return !!(result?.ok && result.pair?.ok && !result.morePhone && !result.morePc && result.receipts &&
    !result.receipts.conflicting && !result.receipts.needsReview &&
    !(result.receipts.phoneOnly > result.receipts.expiredPhoneAck))
}

function pendingChannel(ch, handoff) {
  return { ...ch, state: 'HANDOFF_PENDING', leaseExpiresAt: 0, handoff }
}
function handoffStamp(handoff, phase, extra = {}) {
  const now = Date.now()
  return { ...handoff, phase, updatedAt: new Date(now).toISOString(), ...extra }
}

/**
 * 主机协调的交接：owner（当前持权设备）→ target（另一台备用设备）。
 * deps: { load, save, root, account, deployment, call(node,cmd,body), syncNode(node,opts), waitReady(target,epoch),
 *         consume(root,grant,opts), now, maxPages, leaseMs }
 */
export async function beginHandoff({ load, save, root, owner, target, account, deployment, call, syncNode, waitReady, consume, now = Date.now, maxPages = 32, leaseMs = 29 * 60_000 }) {
  const state = load()
  const ch = rawChannel(state)
  if (ch.state !== 'ACTIVE' || ch.owner !== owner || !ch.grant) throw Error('微信渠道当前不由 ' + owner + ' 有效持有（state=' + ch.state + ', owner=' + ch.owner + '），无法发起交接')
  if (owner === state.primary) throw Error('主机自持时无需设备间交接')
  // 1) 目标资格：在有序备用列表内、非当前持权端、已预登记签名身份、账号一致且可达就绪
  const list = channelStandbyList(state, 'wechat')
  if (!list.includes(target)) throw Error('目标节点 ' + target + ' 不在微信备用列表 ' + JSON.stringify(list) + '；先执行 wx-standbys')
  if (target === owner) throw Error('交接目标不能是当前持权端')
  const reg = state.nodeKeys || {}
  const ownerKey = reg[owner], targetKey = reg[target]
  if (!ownerKey) throw Error('当前持权端 ' + owner + ' 的签名公钥未预登记到主机 nodeKeys，拒绝交接')
  if (!targetKey) throw Error('目标节点 ' + target + ' 的签名公钥未预登记到主机 nodeKeys，拒绝交接')
  const st = await call(target, 'status')
  if (st?.wx?.nodePublicKey !== targetKey) throw Error('目标节点 ' + target + ' 的签名身份与主机预登记不一致')
  if (st?.wx?.account && st.wx.account !== account) throw Error('目标节点微信账号绑定与主机不一致')
  if (st?.wx?.enabled && st.wx.authorized) throw Error('目标节点已持有微信授权，需先交还')
  if (!st?.wx?.bridgeRunning || !st?.wx?.bridgeReachable) throw Error('目标节点微信桥未就绪或不可达，未请求释放')
  // 2) 追平：只有明确 reconciled 才允许继续（失败/未对账/超限都在释放之前中止）
  await catchUpNode({ node: owner, syncNode, maxPages })
  // 3) 追平期间渠道状态不得变化
  const cur = load(), cc = rawChannel(cur)
  if (cc.state !== 'ACTIVE' || cc.owner !== owner || cc.grantId !== ch.grantId || cc.epoch !== ch.epoch) throw Error('交接期间渠道状态已变化')
  // 4) 释放前先持久化 HANDOFF_PENDING（闸门拒绝任何一端发信）
  const handoff = { id: randomUUID(), from: owner, to: target, epoch: Math.max(Number(cur.epoch) || 0, Number(cc.epoch) || 0, Number(st?.wx?.epoch) || 0) + 1, phase: 'freezing', startedAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() }
  save({ ...cur, channels: { ...(cur.channels || {}), wechat: pendingChannel(cc, handoff) } })
  const leaseExpiresAt = now() + leaseMs
  // 5) 请当前持权端签名并原子停发；响应丢失时回读其持久化的 handoff 记录，不重复签发
  let res = null, callError = null
  try { res = await call(owner, 'wx-handoff', { target, leaseExpiresAt }) } catch (e) { callError = e }
  let grant = res?.grant || null
  if (!grant) {
    let s = null
    try { s = await call(owner, 'status') } catch {}
    if (s?.wx?.enabled && s.wx.authorized && Number(s.wx.epoch) === Number(ch.epoch)) {
      // 旧端从未接受交接请求：确认其仍持原权，恢复原状
      save({ ...cur })
      throw Error('当前持权端未接受交接（仍持原授权）：' + String(callError?.message || res?.error || 'no-grant'))
    }
    if (s?.wx?.handoff && s.wx.handoff.target === target && s.wx.handoff.grant) {
      grant = s.wx.handoff.grant
      res = { ok: true, released: true, grant }
    } else {
      throw Error('交接中断：当前持权端已不在原授权且未能取回交接凭证（handoff=' + handoff.id + '，保持 HANDOFF_PENDING 禁发）')
    }
  }
  return continueHandoff({ load, save, root, state: load(), handoff, grant, issuerKey: ownerKey, res, account, deployment, call, waitReady, consume, now, targetKey })
}

/** 从 pending / 冻结状态继续同一笔交接；不重新签发凭证。 */
export async function resumeHandoff({ load, save, root, account, deployment, call, waitReady, consume, now = Date.now }) {
  const state = load(), ch = rawChannel(state)
  const h = ch.handoff
  if (ch.state !== 'HANDOFF_PENDING' || !h) throw Error('没有待恢复的微信交接')
  let grant = h.grant || null
  if (!grant) {
    // 冻结阶段中断：向来源端回读其已签发并持久化的 handoff；若来源端仍持原权则安全恢复原状
    let s = null
    try { s = await call(h.from, 'status') } catch (e) { throw Error('交接恢复失败：来源端不可达，保持 HANDOFF_PENDING 禁发（' + e.message + '）') }
    if (s?.wx?.handoff && s.wx.handoff.target === h.to && s.wx.handoff.grant) grant = s.wx.handoff.grant
    else if (s?.wx?.enabled && s.wx.authorized && Number(s.wx.epoch) === Number(ch.epoch)) {
      const restored = { ...ch, state: 'ACTIVE', handoff: undefined }
      save({ ...state, channels: { ...(state.channels || {}), wechat: restored } })
      return { ok: true, phase: 'restored', owner: h.from, epoch: restored.epoch, message: '来源端未接受交接，已恢复原授权记录' }
    } else throw Error('交接恢复失败：来源端状态与交接记录不一致，保持 HANDOFF_PENDING 禁发')
  }
  return continueHandoff({ load, save, root, state, handoff: h, grant, issuerKey: (state.nodeKeys || {})[h.from], res: null, account, deployment, call, waitReady, consume, now, targetKey: (state.nodeKeys || {})[h.to] })
}

async function continueHandoff({ load, save, root, state, handoff, grant, issuerKey, res, account, deployment, call, waitReady, consume, now, targetKey }) {
  const ch = rawChannel(state)
  if (!issuerKey) throw Error('来源端签名公钥未预登记，拒绝采用其签发的交接凭证（保持 HANDOFF_PENDING 禁发）')
  if (res?.issuerPublicKey && res.issuerPublicKey !== issuerKey) throw Error('来源端返回的公钥与预登记不一致，拒绝转发（保持 HANDOFF_PENDING 禁发）')
  if (grant.issuer !== handoff.from || grant.target !== handoff.to || grant.deployment !== deployment || grant.account !== account) throw Error('交接凭证绑定与交接记录不符，拒绝转发（保持 HANDOFF_PENDING 禁发）')
  if (Number(grant.epoch) !== Number(handoff.epoch)) throw Error('交接凭证代次与交接记录不符（保持 HANDOFF_PENDING 禁发）')
  const v = verifyChannelGrant(grant, { target: handoff.to, channel: 'wechat', account, deployment, epoch: handoff.epoch, now: now(), publicKeyPem: issuerKey })
  if (!v.ok) throw Error('来源端签发的交接凭证未通过预登记公钥验签：' + v.reason + '（保持 HANDOFF_PENDING 禁发）')
  let h2 = handoffStamp(handoff, 'released', { grant, grantId: grant.grantId, leaseExpiresAt: grant.leaseExpiresAt })
  // 6) 消费入账（同一 grantId 重放属于恢复，不视为错误）
  let consumed = consume(root, grant, { target: handoff.to, account, deployment, channel: 'wechat', now: now(), publicKeyPem: issuerKey })
  if (!consumed.ok && consumed.reason === 'GRANT_REPLAY') {
    const ledger = readGrantLedger(root)
    const active = ledger?.channels?.wechat?.active
    if (active && active.grantId === grant.grantId && active.target === handoff.to && active.epoch === handoff.epoch) consumed = { ok: true, reason: 'ALREADY_CONSUMED' }
  }
  if (!consumed.ok) throw Error('来源端签发的交接凭证未通过主机账本校验：' + consumed.reason + '（保持 HANDOFF_PENDING 禁发）')
  save({ ...load(), channels: { ...(load().channels || {}), wechat: pendingChannel(ch, h2) } })
  // 7) 下发给目标端；失败或确认丢失时先回读目标端状态，按同一 grantId 判定是否已生效
  let accepted = false, takeError = null
  try {
    const tres = await call(handoff.to, 'wx-takeover', grant)
    if (tres?.ok && Number(tres.wx?.epoch) === Number(grant.epoch) && (!tres.wx?.grantId || tres.wx.grantId === grant.grantId)) accepted = true
  } catch (e) { takeError = e }
  if (!accepted) {
    let ts = null
    try { ts = await call(handoff.to, 'status') } catch {}
    if (ts?.wx?.nodePublicKey && targetKey && ts.wx.nodePublicKey !== targetKey) throw Error('目标端签名身份已变化，拒绝激活（保持 HANDOFF_PENDING 禁发）')
    if (ts?.wx?.grantId === grant.grantId && Number(ts.wx?.epoch) === Number(grant.epoch) && ts?.wx?.enabled) accepted = true
  }
  if (!accepted) {
    const h3 = handoffStamp(h2, 'released')
    save({ ...load(), channels: { ...(load().channels || {}), wechat: pendingChannel(ch, h3) } })
    throw Error('目标端未确认接收交接（handoff=' + handoff.id + '，保持 HANDOFF_PENDING 禁发；恢复后执行 wx-handoff-resume）。原因：' + String(takeError?.message || 'not-confirmed'))
  }
  h2 = handoffStamp(h2, 'target-accepted')
  save({ ...load(), channels: { ...(load().channels || {}), wechat: pendingChannel(ch, h2) } })
  // 8) 等目标端消费者就绪，就绪前不写 ACTIVE
  const ready = waitReady ? await waitReady(handoff.to, grant.epoch) : true
  if (!ready) throw Error('目标端已落账授权但消费者未就绪（handoff=' + handoff.id + '，保持 HANDOFF_PENDING 不报告可发；恢复后执行 wx-handoff-resume）')
  const latest = load(), lc = rawChannel(latest)
  if (lc.state !== 'HANDOFF_PENDING' || lc.handoff?.id !== handoff.id) throw Error('交接期间渠道状态已被其他操作改变')
  const nextChannel = { owner: handoff.to, state: 'ACTIVE', epoch: grant.epoch, leaseExpiresAt: grant.leaseExpiresAt, grantId: grant.grantId, issuer: handoff.from, account, grant, updatedAt: new Date(now()).toISOString() }
  delete nextChannel.handoff
  save({ ...latest, channels: { ...(latest.channels || {}), wechat: nextChannel } })
  return { ok: true, phase: 'active', handoffId: handoff.id, channel: 'wechat', owner: handoff.to, issuer: handoff.from, epoch: grant.epoch, leaseExpiresAt: grant.leaseExpiresAt, grantId: grant.grantId }
}

/**
 * 原签发者（主机）为当前持权设备签发有界的离线续租委托书：原签发者离线期间设备可在截止时间前自行续租，
 * 超过截止时间立即失效（不能无限延长或自授）；截止时间上限 12 小时。
 */
export async function issueOfflineDelegation({ load, owner, account, deployment, call, now = Date.now, signKey, hours = 12 }) {
  const state = load(), ch = rawChannel(state)
  if (ch.state !== 'ACTIVE' || ch.owner !== owner || ch.owner === state.primary || !ch.grant) throw Error('微信渠道当前不在备用设备 ' + owner + ' 的有效租约中')
  if (ch.issuer !== 'pc') throw Error('只有原签发者（主机）能签发离线续租委托书')
  if (signKey.publicKey !== (state.nodeKeys || {}).pc) throw Error('主机签发密钥与已登记公钥不一致')
  const capped = Math.max(1, Math.min(12, Number(hours) || 12))
  const validUntil = now() + capped * 3600_000
  const body = renewalDelegationBody({ delegationId: randomUUID().replaceAll('-', ''), issuer: 'pc', target: owner, account, deployment, epoch: ch.epoch, validUntil, issuedAt: now() })
  const delegation = signKey.signDelegation ? signKey.signDelegation(body) : signRenewalDelegation(body, signKey.privateKey)
  const res = await call(owner, 'wx-delegation', delegation)
  if (!res?.ok) throw Error('设备未接受离线续租委托书：' + String(res?.detail || res?.error || 'not-confirmed'))
  return { ok: true, channel: 'wechat', owner, issuer: 'pc', epoch: ch.epoch, validUntil, delegationId: delegation.delegationId, hours: capped }
}

/**
 * 主机续租：只续主机签发的当前租约。设备确认后才消费账本并更新主机状态；
 * 若确认丢失，先回读设备状态与凭证，确认同一 grantId 生效再补记，不盲目改账本也不锁死。
 */
export async function renewHostLease({ load, save, root, owner, account, deployment, call, now = Date.now, signKey, consume, leaseMs = 29 * 60_000 }) {
  const state = load(), ch = rawChannel(state)
  if (ch.state !== 'ACTIVE' || ch.owner !== owner || ch.owner === state.primary) throw Error('微信渠道当前不在备用设备 ' + owner + ' 的有效租约中')
  if (!ch.grant) throw Error('主机缺少当前微信渠道凭证')
  const reg = state.nodeKeys || {}
  if (reg.pc && signKey.publicKey !== reg.pc) throw Error('主机签发密钥与已登记公钥不一致')
  if (ch.issuer !== 'pc') throw Error('当前租约由 ' + ch.issuer + ' 签发，主机不能代续；请由签发方或独立仲裁续租')
  const prevLease = Number(ch.leaseExpiresAt) || 0
  const leaseExpiresAt = Math.max(prevLease + 1, now() + leaseMs)
  const grant = signKey.sign(channelGrantBody({ grantId: randomUUID().replaceAll('-', ''), channel: 'wechat', account, deployment, issuer: 'pc', target: owner, epoch: ch.epoch, leaseExpiresAt, issuedAt: now(), renewal: true }))
  let res = null, callError = null
  try { res = await call(owner, 'wx-renew', grant) } catch (e) { callError = e }
  const confirmed = res?.ok && res.leaseExpiresAt === leaseExpiresAt && Number(res.epoch) === Number(ch.epoch)
  if (!confirmed) {
    // 回读设备：确认是否其实已收下同一 grantId
    let s = null
    try { s = await call(owner, 'status') } catch {}
    const dev = s?.wx?.grant
    if (!(dev && dev.grantId === grant.grantId && dev.leaseExpiresAt === leaseExpiresAt)) {
      throw Error('设备未确认续租，未修改账本与主机状态：' + String(callError?.message || res?.detail || res?.error || 'not-confirmed'))
    }
  }
  const consumed = consume(root, grant, { target: owner, account, deployment, channel: 'wechat', now: now(), publicKeyPem: signKey.publicKey })
  if (!consumed.ok) throw Error('续租凭证落账失败：' + consumed.reason)
  const latest = load(), lc = rawChannel(latest)
  save({ ...latest, nodeKeys: { ...(latest.nodeKeys || {}), pc: signKey.publicKey }, channels: { ...(latest.channels || {}), wechat: { ...lc, grantId: grant.grantId, leaseExpiresAt, grant, updatedAt: new Date(now()).toISOString() } } })
  return { ok: true, channel: 'wechat', owner, issuer: 'pc', epoch: ch.epoch, leaseExpiresAt, grantId: grant.grantId, renewal: true }
}
