// 备用设备之间的直接交接与主机恢复后的对账（不依赖主机脚本/文件/代理参与）。
// - 发起端只使用本机 wx-owner 授权与本地预登记的对方设备公钥（standby/wx-peers.json 概念，测试中以参数注入）；
// - 目标端凭自己 pre-registered trusted-issuers.json 验签；两端任一侧都不读取主机 ha-state；
// - 目标确认（或按同一 grantId 回读已生效）前，发起端保持停发，不会回到旧权；
// - 主机恢复后用 reconcileDevices 读取各备用设备的实际状态，采纳最高 epoch 的合法持权者/待定交接。
import { resolve } from 'node:path'
import { verifyChannelGrant, consumeChannelGrant, readGrantLedger } from '../dist/features/ha-channel-grant.js'

function assertPeer(expectedKey, seenKey, who) {
  if (!expectedKey) throw Error(who + ' 未在本地预登记可信公钥，拒绝直接交接')
  if (seenKey !== expectedKey) throw Error(who + ' 公钥与本机预登记不一致，拒绝直接交接')
}

/** 追平设备数据：只有明确 reconciled 的结果才继续，否则不释放本机业务权。 */
export async function directCatchUp({ node, syncNode, maxPages = 32 }) {
  for (let page = 0; page < maxPages; page++) {
    const r = await syncNode(node, { full: true, duplex: false })
    if (!r || !r.ok) throw Error('设备间交接前数据同步失败（' + node + '）：' + String(r?.error || 'sync-not-ok') + '；本机未释放业务权')
    if (r.reconciled === true) return r
  }
  throw Error('设备间交接前数据追平超过 ' + maxPages + ' 页上限（' + node + '）；本机未释放业务权')
}

/**
 * 设备本地发起的直接交接：from 设备当前持权 → to 设备。
 * deps: { callFrom(cmd, body), callTo(cmd, body), fromNode, toNode, account, deployment,
 *         trustedFromKey, trustedToKey, syncNode, now, leaseMs, maxPages }
 * callFrom/callTo 必须由调用方绑定到各自设备的可信通道（mTLS 固定证书/配对端点），不得经过主机脚本。
 */
export async function directHandoff(deps) {
  const { callFrom, callTo, fromNode, toNode, account, deployment, trustedFromKey, trustedToKey, syncNode } = deps
  const now = deps.now || (() => Date.now())
  const leaseMs = deps.leaseMs || 29 * 60_000
  if (!fromNode || !toNode || fromNode === toNode) throw Error('设备间直接交接需要两个不同的已登记设备')
  if (!account || !deployment) throw Error('设备间直接交接缺少账号或部署标识')
  if (typeof syncNode !== 'function') throw Error('缺少设备间数据同步器，拒绝直接交接（未释放本机业务权）')
  const sf = await callFrom('status', {})
  if (!sf.wx || sf.node !== fromNode) throw Error('发起端设备身份不符：' + String(sf.node))
  assertPeer(trustedFromKey, sf.wx.nodePublicKey, '发起端' + fromNode)
  if (!sf.wx.enabled || !sf.wx.authorized || sf.wx.leaseExpiresAt <= now()) throw Error('本机当前未持有有效的微信业务权，不能发起交接')
  if (sf.wx.account !== account) throw Error('本机微信授权账号与绑定账号不一致')
  const st = await callTo('status', {})
  if (!st.wx || st.node !== toNode) throw Error('目标端设备身份不符：' + String(st.node))
  assertPeer(trustedToKey, st.wx.nodePublicKey, '目标端' + toNode)
  if (st.wx.account !== account) throw Error('目标端微信通道账号绑定不一致')
  if (!st.wx.bridgeRunning || !st.wx.bridgeReachable) throw Error('目标端独立微信桥未就绪或不可达')
  if (st.wx.enabled && st.wx.authorized) throw Error('目标端当前已持有微信授权')
  if (st.wx.enabled && st.wx.grantId && st.wx.grantId !== (sf.wx.handoff?.grantId || '')) {
    // 目标端残留别的授权（可能仍在有效租约内）：不得覆盖。
    if (st.wx.leaseExpiresAt > now()) throw Error('目标端持有其他有效微信授权，拒绝覆盖')
  }
  if (typeof syncNode !== 'function') throw Error('缺少设备间数据同步器，拒绝直接交接（未释放本机业务权）')
  await directCatchUp({ node: toNode, syncNode, maxPages: deps.maxPages })
  // 追平期间状态可能变化，重新确认本机仍持权且目标仍未授权
  const sf2 = await callFrom('status', {})
  if (!sf2.wx?.enabled || !sf2.wx?.authorized || sf2.wx.grantId !== sf.wx.grantId) throw Error('追平期间本机授权状态变化，已中止交接')
  const st2 = await callTo('status', {})
  if (!st2.wx || st2.node !== toNode || st2.wx.nodePublicKey !== trustedToKey) throw Error('追平后目标端身份核对失败，已中止交接')
  if (st2.wx.account !== account) throw Error('追平后目标端账号绑定不一致，已中止交接')
  if (st2.wx?.enabled && st2.wx?.authorized) throw Error('追平期间目标端已取得授权，已中止交接')
  if (!st2.wx.bridgeRunning || !st2.wx.bridgeReachable) throw Error('追平后目标端微信桥未就绪或不可达，已中止交接')
  const leaseExpiresAt = now() + leaseMs
  const rel = await callFrom('handoff', { target: toNode, leaseExpiresAt })
  if (!rel || !rel.grant) throw Error('发起端未确认释放并签发交接凭证')
  if (rel.issuerPublicKey !== undefined && rel.issuerPublicKey !== trustedFromKey) throw Error('发起端返回的签发公钥与本机预登记不一致')
  const grant = rel.grant
  if (grant.issuer !== fromNode || grant.target !== toNode || grant.channel !== 'wechat' || grant.account !== account || grant.deployment !== deployment) {
    throw Error('发起端签发的交接凭证绑定字段不符')
  }
  const v = verifyChannelGrant(grant, { target: toNode, channel: 'wechat', account, deployment, now: now(), publicKeyPem: trustedFromKey })
  if (!v.ok) throw Error('设备间交接凭证未通过本地预登记公钥验签：' + v.reason)
  if (grant.leaseExpiresAt <= now()) throw Error('设备间交接凭证租约已过期')
  // 发起端已原子停发；以下任何失败都不能恢复旧权，只能按同一 grantId 重试接收端。
  let accepted = null
  try {
    const r = await callTo('takeover', grant)
    const t = await callTo('status', {})
    if (t.wx?.enabled === true && t.wx?.authorized === true && t.wx?.grantId === grant.grantId && t.wx?.epoch === grant.epoch) accepted = t
    else if (r && r.epoch === grant.epoch && r.enabled === true) accepted = await callTo('status', {})
  } catch (e) {
    const t = await callTo('status', {}).catch(() => null)
    // 接收端可能已落账但响应丢失：只按同一 grantId/epoch 的回读结果认定生效，绝不换新凭证。
    if (t?.wx?.enabled === true && t.wx.grantId === grant.grantId && t.wx.epoch === grant.epoch) accepted = t
    if (!accepted) throw Error('目标端未确认接收交接，发起端保持停发（待定交接 grantId=' + grant.grantId + '）；恢复后按同一凭证重试接收端：' + String(e?.message || e))
  }
  if (accepted.wx.account !== account) throw Error('目标端生效后的授权账号不符')
  if (!(accepted.wx.authorized === true) && accepted.wx.leaseExpiresAt > now()) throw Error('目标端授权尚未生效')
  return {
    ok: true, channel: 'wechat', from: fromNode, to: toNode, issuer: fromNode, epoch: grant.epoch,
    grantId: grant.grantId, leaseExpiresAt: grant.leaseExpiresAt, at: new Date(now()).toISOString(),
  }
}

/**
 * 主机恢复后识别最新持权设备：读取每个备用设备的状态与已签凭证，采纳合法且 epoch 最高的一台。
 * 若没有任何设备持权（例如设备刚签发就断电），保持 HANDOFF_PENDING 禁发而不是退回旧主。
 * deps: { load, save, root, account, deployment, call(node,cmd,body), standbys, trustedKeys, now }
 */
export async function reconcileDevices(deps) {
  const { load, save, account, deployment, call, standbys } = deps
  const now = deps.now || (() => Date.now())
  const state = load()
  const list = standbys && standbys.length ? standbys : []
  if (!list.length) throw Error('没有可核对的微信备用设备')
  const seen = []
  for (const node of list) {
    let st
    try { st = await call(node, 'status', undefined) } catch (e) { seen.push({ node, reachable: false, error: String(e?.message || e) }); continue }
    const wx = st?.wx || {}
    seen.push({ node, reachable: true, enabled: !!wx.enabled, authorized: !!wx.authorized, epoch: Number(wx.epoch) || 0, grantId: wx.grantId || '', grant: wx.grant || null, handoff: wx.handoff || null, leaseExpiresAt: Number(wx.leaseExpiresAt) || 0, account: wx.account || '', nodePublicKey: wx.nodePublicKey || '' })
  }
  const ch = (state.channels && state.channels.wechat) || null
  const candidates = []
  for (const s of seen) {
    if (!s.reachable) continue
    if (!s.enabled || !s.authorized || !s.grant || !s.grantId) continue
    const key = deps.trustedKeys?.[s.grant.issuer] || state.nodeKeys?.[s.grant.issuer]
    if (!key) continue
    const v = verifyChannelGrant(s.grant, { target: s.node, channel: 'wechat', account, deployment, now: now(), publicKeyPem: key })
    if (!v.ok) continue
    if (s.grant.grantId !== s.grantId) continue
    // 设备直连交接由设备自行签发，主机恢复后补记账本：只接受可验签且未被其他凭证占用的 grantId。
    if (!deps.root) continue
    let consumed = consumeChannelGrant(deps.root, s.grant, { target: s.node, channel: 'wechat', account, deployment, now: now(), publicKeyPem: key })
    if (!consumed.ok && consumed.reason === 'GRANT_REPLAY') {
      const ledger = readGrantLedger(deps.root)
      const active = ledger?.channels?.wechat?.active
      if (active && active.grantId === s.grantId && active.target === s.node && active.epoch === s.epoch) consumed = { ok: true, reason: 'ALREADY_CONSUMED' }
    }
    if (!consumed.ok) continue
    candidates.push(s)
  }
  candidates.sort((a, b) => (b.epoch - a.epoch))
  if (candidates.length) {
    const best = candidates[0]
    if (best.epoch < Number(ch?.epoch || 0)) throw Error('设备状态代次低于主机已知代次，拒绝回退')
    const channels = { ...(state.channels || {}), wechat: { owner: best.node, state: 'ACTIVE', epoch: best.epoch, leaseExpiresAt: best.leaseExpiresAt, grantId: best.grantId, issuer: best.grant.issuer, account, grant: best.grant, updatedAt: new Date(now()).toISOString() } }
    save({ ...state, channels })
    return { ok: true, owner: best.node, epoch: best.epoch, grantId: best.grantId, leaseExpiresAt: best.leaseExpiresAt, action: 'adopted-holder', seen }
  }
  // 没有设备持权：找最高的停发交接（handoff 记录）保持禁发待定，等待恢复或重新签发
  let pending = null
  for (const s of seen) {
    if (!s.reachable || s.enabled) continue
    if (!s.handoff || !s.handoff.grant) continue
    if (!pending || Number(s.handoff.epoch) > Number(pending.handoff.epoch)) pending = s
  }
  if (!ch) return { ok: true, owner: state.primary || 'pc', epoch: Number(state.epoch) || 0, action: 'no-change', seen }
  if (pending) {
    const h = pending.handoff
    if (Number(ch.epoch || 0) >= Number(h.epoch || 0) && ch.state === 'HANDOFF_PENDING') return { ok: true, owner: pending.node, pending: true, epoch: h.epoch, action: 'still-pending', seen }
    const channels = { ...(state.channels || {}), wechat: { ...ch, owner: pending.node, state: 'HANDOFF_PENDING', leaseExpiresAt: 0, epoch: Number(h.epoch) || 0, handoff: h, updatedAt: new Date(now()).toISOString() } }
    save({ ...state, channels })
    return { ok: true, owner: pending.node, pending: true, epoch: h.epoch, action: 'mark-pending', seen }
  }
  if (ch.state === 'ACTIVE' && ch.owner !== (state.primary || 'pc') && (!ch.leaseExpiresAt || ch.leaseExpiresAt <= now())) {
    const channels = { ...(state.channels || {}), wechat: { ...ch, state: 'HANDOFF_PENDING', leaseExpiresAt: 0, updatedAt: new Date(now()).toISOString() } }
    save({ ...state, channels })
    return { ok: true, owner: ch.owner, pending: true, epoch: ch.epoch, action: 'expired-pending', seen }
  }
  return { ok: true, owner: ch.owner, epoch: ch.epoch, action: 'no-change', seen }
}

// 设备本机 CLI：在手机/平板的 Termux 里直接执行，不依赖主机在线。
// 用法：node scripts/wx-direct-handoff.mjs <toNode> <peerUrl> <peerPinSha256>
// 读取本机 standby/wx-peers.json（对端地址与证书固定值）、phone/pair.json 与设备身份，通过 mTLS 直连对端 18446 服务。
// 交接前必须完成与对端的两向业务增量追平（/business-delta 与 /business-apply），缺同步器/同步失败/在途未清一律不释放。
async function cli() {
  const [toNode, peerUrl, peerPin] = process.argv.slice(2)
  if (!toNode || !peerUrl || !peerPin) throw Error('用法：wx-direct-handoff.mjs <toNode> <peerUrl> <peerPinSha256>')
  const { readFileSync, existsSync } = await import('node:fs')
  const { join, resolve } = await import('node:path')
  const { createHash } = await import('node:crypto')
  const testHttp = process.env.QQBOT_WX_CLI_TEST_HTTP === '1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(peerUrl)
  let c, request
  if (testHttp) { request = (await import('node:http')).request; c = { dir: resolve('phone') } }
  else {
    request = (await import('node:https')).request
    const { configOf } = await import('../dist/features/dsh-pair.js')
    c = configOf('phone/pair.json')
  }
  const live = await import('./x21a-live.mjs')
  const peerFile = resolve('standby/wx-peers.json')
  if (!existsSync(peerFile)) throw Error('缺少 standby/wx-peers.json（需预登记对端设备 Tailscale 地址、证书固定值）')
  const peers = JSON.parse(readFileSync(peerFile, 'utf8'))
  const peer = peers?.peers?.[toNode]
  if (!peer || peer.url !== peerUrl || String(peer.pin).replace(/:/g, '').toLowerCase() !== peerPin.replace(/:/g, '').toLowerCase()) throw Error('对端不在本机预登记的可信备用设备列表或证书固定值不符')
  const trusted = JSON.parse(readFileSync(resolve('standby/trusted-issuers.json'), 'utf8'))
  const fromNode = live.nodeId()
  const account = live.fingerprint(live.account().appId)
  const deployment = live.deploymentId()
  const ROUTES = { status: '/status', takeover: '/wx-takeover', 'business-delta': '/business-delta', 'business-apply': '/business-apply' }
  const callTo = (cmd, body) => new Promise((resolveP, rejectP) => {
    const route = ROUTES[cmd]
    if (!route) return rejectP(Error('对端不支持的命令：' + cmd))
    const data = JSON.stringify(body ?? {})
    const u = new URL(route, peerUrl)
    const opts = { hostname: u.hostname, port: u.port || 18446, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }, timeout: 15000 }
    if (!testHttp) {
      opts.cert = c.cert
      opts.key = readFileSync(c.dir + '/node.key')
      opts.ca = readFileSync(join(c.dir, 'ca.crt'))
      opts.rejectUnauthorized = true
      opts.checkServerIdentity = () => undefined
    }
    const req = request(opts, (res) => {
      if (!testHttp) {
        const cert = res.socket.getPeerCertificate?.()
        const fp = String(cert?.fingerprint256 || '').replace(/:/g, '').toLowerCase()
        if (fp !== peerPin.replace(/:/g, '').toLowerCase()) { res.resume(); return rejectP(Error('对端证书固定值不符')) }
      }
      let buf = ''
      res.on('data', (d) => { buf += d })
      res.on('end', () => {
        try {
          const j = JSON.parse(buf || '{}')
          if (!res.statusCode || res.statusCode >= 400) return rejectP(Error(j.error || ('HTTP ' + res.statusCode) + (j.detail ? ':' + j.detail : '')))
          resolveP(j)
        } catch { rejectP(Error('对端响应不是有效 JSON')) }
      })
    })
    req.on('timeout', () => req.destroy(Error('对端请求超时')))
    req.on('error', rejectP)
    req.end(data)
  })
  const workIdle = () => {
    try {
      const w = JSON.parse(readFileSync(resolve('standby/dsh-wechat-muu/work.json'), 'utf8'))
      if (!w || Date.now() - Number(w.at || 0) > 30000) return true
      if (w.stopped === true) return true
      return (Number(w.inFlight) || 0) === 0 && (Number(w.queued) || 0) === 0
    } catch { return true }
  }
  const callFrom = async (cmd, body) => {
    if (cmd === 'status') {
      const cur = live.wxOwner()
      const wx = { enabled: !!cur?.enabled, authorized: live.wxLeaseValid(cur), epoch: cur?.epoch || 0, leaseExpiresAt: cur?.leaseExpiresAt || 0, grantId: cur?.grantId || '', account: cur?.account || live.fingerprint(live.account().appId), nodePublicKey: live.nodePublicKeyPem(), grant: cur?.grant || null, handoff: cur?.handoff || null, delegation: cur?.delegation || null, bridgeRunning: true, bridgeReachable: true }
      return { ...wx, wx, node: fromNode }
    }
    if (cmd === 'handoff') {
      // 与服务入口 /wx-handoff 相同的空闲、暂停与授权检查；CLI 绕过服务也不能跳过。
      let ctl = {}
      try { ctl = JSON.parse(readFileSync(resolve('standby/ha-control.json'), 'utf8')) } catch {}
      if (ctl.pause === 'pause-all') throw Error('全局暂停中，拒绝直接交接')
      const cur = live.wxOwner()
      if (!cur || cur.enabled !== true || !live.wxLeaseValid(cur)) throw Error('本机未持有有效的微信业务权，拒绝直接交接')
      if (!workIdle()) throw Error('微信在途任务未清空，拒绝直接交接')
      const rel = live.releaseWxForHandoff({ target: body.target, leaseExpiresAt: body.leaseExpiresAt })
      return { ok: true, released: true, ...rel }
    }
    throw Error('unsupported local command: ' + cmd)
  }
  // 两向业务增量追平：本地→对端 /business-apply，对端→本地 /business-delta + applyBusinessDelta；游标跨轮保留，稳定无新增才 reconciled。
  const syncNode = async (node) => {
    const { applyBusinessDelta, exportBusinessDelta } = await import('./dsh-business-merge.mjs')
    const dataRoot = resolve('standby/dshqqbot')
    let localCursor = {}, peerCursor = {}, pushed = 0, pulled = 0
    for (let round = 0; round < 32; round++) {
      let pushedAny = false, pulledAny = false
      for (let p = 0; p < 32; p++) {
        const d = exportBusinessDelta({ dataRoot, cursor: localCursor, limit: 256 })
        localCursor = d.cursor || {}
        const hasRows = d?.tables && Object.values(d.tables).some((a) => Array.isArray(a) && a.length > 0)
        if (hasRows) {
          const delta = { ...d, id: createHash('sha256').update('push|' + node + '|' + JSON.stringify(d.tables)).digest('hex').slice(0, 32) }
          const r = await callTo('business-apply', { delta })
          if (!r || r.ok === false) throw Error('向对端推送业务增量失败：' + String(r?.error || 'apply-failed'))
          pushed += Object.values(r.added || {}).reduce((a, b) => a + (Number(b) || 0), 0)
          pushedAny = true
        }
        if (d.done) break
      }
      for (let p = 0; p < 32; p++) {
        const d = await callTo('business-delta', { cursor: peerCursor, limit: 256 })
        peerCursor = d.cursor || {}
        const hasRows = d?.tables && Object.values(d.tables).some((a) => Array.isArray(a) && a.length > 0)
        if (hasRows) {
          const delta = { ...d, id: createHash('sha256').update('pull|' + node + '|' + JSON.stringify(d.tables)).digest('hex').slice(0, 32) }
          const r = applyBusinessDelta({ dataRoot, delta, origin: node })
          if (!r || r.ok === false) throw Error('从对端拉取业务增量失败：' + String(r?.error || 'apply-failed'))
          pulled += Object.values(r.added || {}).reduce((a, b) => a + (Number(b) || 0), 0)
          pulledAny = true
        }
        if (d.done) break
      }
      if (!pushedAny && !pulledAny) return { ok: true, reconciled: true, pushed, pulled, rounds: round + 1 }
    }
    return { ok: false, error: 'sync rounds exceeded' }
  }
  const out = await directHandoff({ callFrom, callTo, fromNode, toNode, account, deployment, trustedFromKey: trusted[fromNode], trustedToKey: trusted[toNode], syncNode, leaseMs: 29 * 60_000 })
  console.log(JSON.stringify(out, null, 2))
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  cli().catch((e) => { console.error('直接交接失败：' + String(e?.message || e)); process.exit(1) })
}
