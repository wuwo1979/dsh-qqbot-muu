// 第三阶段补充回归：主机完全退出视角下，手机↔平板设备的直接交接（不读/不写主机 ha-state），以及主机恢复后的对账。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const { defaultHaState, saveHaState, loadHaState, assertChannelCanSend } = await import(pathToFileURL(join(repo, 'dist/features/ha-authority.js')).href)
const { channelGrantBody, signChannelGrant, consumeChannelGrant } = await import(pathToFileURL(join(repo, 'dist/features/ha-channel-grant.js')).href)
const { directHandoff, directCatchUp, reconcileDevices } = await import(pathToFileURL(join(repo, 'scripts/wx-direct-handoff.mjs')).href)

const keys = {}
for (const n of ['pc', 'x21a', 'tb132fu']) keys[n] = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const APP_ID = 'wx_app_direct_fixture'
const ACCOUNT = createHash('sha256').update(APP_ID).digest('hex')
const DEP = 'muu'
const TMP = []
const tempDir = (tag) => { const d = mkdtempSync(join(tmpdir(), 'direct3-' + tag + '-')); TMP.push(d); return d }
const HARNESS = join(repo, 'scripts/wx-device-harness.mjs')
function makeDevice(node) {
  const dir = tempDir(node)
  mkdirSync(join(dir, 'standby'), { recursive: true })
  mkdirSync(join(dir, 'phone'), { recursive: true })
  writeFileSync(join(dir, 'standby/settings.json'), JSON.stringify({ appId: APP_ID }))
  writeFileSync(join(dir, 'phone/pair.json'), JSON.stringify({ node, deployment: DEP }))
  writeFileSync(join(dir, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }))
  writeFileSync(join(dir, 'standby/ha-control.json'), JSON.stringify({ schema: 1, pause: 'none' }))
  writeFileSync(join(dir, 'standby/node-ed25519.key'), keys[node].privateKey, { mode: 0o600 })
  const child = spawn(process.execPath, [HARNESS], { cwd: dir, env: { ...process.env, DSH_HA_NODE: node, DSH_WX_NODE: node, DSH_HA_DEPLOYMENT: DEP }, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  createInterface({ input: child.stdout }).on('line', (line) => { let m; try { m = JSON.parse(line) } catch { return } const w = pending.get(m.id); if (w) { pending.delete(m.id); w(m) } })
  let seq = 0
  const raw = (cmd, args = {}) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, res)
    child.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(Error('device ' + node + ' timeout on ' + cmd)) } }, 8000).unref()
  })
  return { node, dir, async call(cmd, args) {
    const payload = cmd === 'takeover' || cmd === 'renew' ? { grant: args } : cmd === 'delegation' ? { delegation: args } : cmd === 'handoff' || cmd === 'renewOffline' ? (args || {}) : {}
    const r = await raw(cmd, payload); if (!r.ok) throw Error(r.error); return r.result
  }, close() { try { child.stdin.end(); child.kill() } catch {} } }
}
function world() {
  const root = tempDir('host'); const phone = makeDevice('x21a'); const pad = makeDevice('tb132fu')
  const now = Date.now(), leaseExpiresAt = now + 25 * 60_000
  const g0 = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'x21a', epoch: 1, leaseExpiresAt, issuedAt: now }), keys.pc.privateKey)
  assert.equal(consumeChannelGrant(root, g0, { target: 'x21a', account: ACCOUNT, deployment: DEP, channel: 'wechat', publicKeyPem: keys.pc.publicKey, now }).ok, true)
  saveHaState(root, { ...defaultHaState({ deployment: DEP, primary: 'pc', standby: 'x21a', auxiliary: 'tb132fu', node: 'pc' }), appId: APP_ID, account: ACCOUNT, nodeKeys: { pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }, wechatStandbys: ['x21a', 'tb132fu'], channels: { wechat: { owner: 'x21a', state: 'ACTIVE', epoch: 1, leaseExpiresAt, grantId: g0.grantId, issuer: 'pc', account: ACCOUNT, grant: g0, updatedAt: new Date(now).toISOString() } } })
  return { root, phone, pad, g0 }
}
const trusted = { x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }
const reconciledSync = () => async () => ({ ok: true, reconciled: true })

// 1) 主机退出：手机→平板直接交接，设备各自独立进程/独立目录；主机状态不被触碰；恢复后对账采纳平板
{
  const w = world()
  try {
    await w.phone.call('takeover', w.g0)
    const hostBefore = readFileSync(join(w.root, '.qqbot', 'ha-state.json'), 'utf8')
    const out = await directHandoff({ callFrom: async (c, b) => w.phone.call(c, b), callTo: async (c, b) => w.pad.call(c, b), fromNode: 'x21a', toNode: 'tb132fu', account: ACCOUNT, deployment: DEP, trustedFromKey: trusted.x21a, trustedToKey: trusted.tb132fu, syncNode: reconciledSync() })
    assert.equal(out.ok, true); assert.equal(out.from, 'x21a'); assert.equal(out.to, 'tb132fu'); assert.equal(out.epoch, 2); assert.equal(out.issuer, 'x21a')
    assert.equal(readFileSync(join(w.root, '.qqbot', 'ha-state.json'), 'utf8'), hostBefore, '直接交接不依赖也不修改主机状态')
    const ps = await w.phone.call('status'); const ts = await w.pad.call('status')
    assert.equal(ps.wx.enabled, false); assert.equal(ps.wx.authorized, false); assert.equal(ps.wx.handoff.target, 'tb132fu')
    assert.equal(ts.wx.enabled, true); assert.equal(ts.wx.authorized, true); assert.equal(ts.wx.epoch, 2); assert.equal(ts.wx.grant.issuer, 'x21a')
    // 主机恢复：按设备实际状态采纳最新持权者（epoch 2 平板），发信闸门只放行平板
    const rec = await reconcileDevices({ root: w.root, load: () => loadHaState(w.root), save: (s) => saveHaState(w.root, s), account: ACCOUNT, deployment: DEP, call: (node, cmd) => (node === 'x21a' ? w.phone : w.pad).call(cmd), standbys: ['x21a', 'tb132fu'] })
    assert.equal(rec.action, 'adopted-holder'); assert.equal(rec.owner, 'tb132fu'); assert.equal(rec.epoch, 2)
    assert.equal(loadHaState(w.root).channels.wechat.owner, 'tb132fu')
    assert.equal(assertChannelCanSend({ dataRoot: w.root, channel: 'wechat', node: 'tb132fu' }).ok, true)
    assert.throws(() => assertChannelCanSend({ dataRoot: w.root, channel: 'wechat', node: 'x21a' }), /CHANNEL_NOT_OWNER|HA_SEND_DENIED/)
    // 2) 平板→手机直接交接（主机仍不在线），epoch 3；主机对账采纳手机
    const out2 = await directHandoff({ callFrom: async (c, b) => w.pad.call(c, b), callTo: async (c, b) => w.phone.call(c, b), fromNode: 'tb132fu', toNode: 'x21a', account: ACCOUNT, deployment: DEP, trustedFromKey: trusted.tb132fu, trustedToKey: trusted.x21a, syncNode: reconciledSync() })
    assert.equal(out2.ok, true); assert.equal(out2.epoch, 3); assert.equal(out2.issuer, 'tb132fu')
    assert.equal((await w.pad.call('status')).wx.enabled, false)
    const ps2 = await w.phone.call('status'); assert.equal(ps2.wx.enabled, true); assert.equal(ps2.wx.epoch, 3)
    const rec2 = await reconcileDevices({ root: w.root, load: () => loadHaState(w.root), save: (s) => saveHaState(w.root, s), account: ACCOUNT, deployment: DEP, call: (node, cmd) => (node === 'x21a' ? w.phone : w.pad).call(cmd), standbys: ['x21a', 'tb132fu'] })
    assert.equal(rec2.owner, 'x21a'); assert.equal(rec2.epoch, 3)
    console.log('PASS device-local direct handoff x21a→tb132fu→x21a without host state; host reconcile adopts latest epoch holder')
  } finally { w.phone.close(); w.pad.close() }
}

// 3) 直接交接的前置/失败安全：不预登记公钥、未追平、目标未就绪、目标已持权都不得释放本机业务权
{
  const w = world()
  try {
    await w.phone.call('takeover', w.g0)
    const base = { callFrom: async (c, b) => w.phone.call(c, b), callTo: async (c, b) => w.pad.call(c, b), fromNode: 'x21a', toNode: 'tb132fu', account: ACCOUNT, deployment: DEP, trustedFromKey: trusted.x21a, trustedToKey: trusted.tb132fu }
    await assert.rejects(() => directHandoff({ ...base, trustedToKey: keys.pc.publicKey, syncNode: reconciledSync() }), /预登记不一致/)
    await assert.rejects(() => directHandoff({ ...base, syncNode: async () => ({ ok: false, error: 'net-down' }) }), /同步失败/)
    await assert.rejects(() => directHandoff({ ...base, syncNode: async () => ({ ok: true, reconciled: false }) }), /上限/)
    assert.equal((await w.phone.call('status')).wx.enabled, true, '前置失败后本机仍持权')
    // 追平成功但释放前发现目标就绪状态变化：wrap callTo status 第二回返回 bridgeReachable false
    let n = 0
    const flakyTo = async (c, b) => { const r = await w.pad.call(c, b); if (c === 'status' && ++n === 2) return { ...r, wx: { ...r.wx, bridgeReachable: false } }; return r }
    await assert.rejects(() => directHandoff({ ...base, callTo: flakyTo, syncNode: reconciledSync() }), /未就绪|中断/)
    assert.equal((await w.phone.call('status')).wx.enabled, true)
    // 目标实际持权时拒绝覆盖：先由主机把 epoch2 授权给平板，再让手机持 epoch1（模拟异常双持）
    const g2 = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'tb132fu', epoch: 2, leaseExpiresAt: Date.now() + 20 * 60_000, issuedAt: Date.now() }), keys.pc.privateKey)
    await w.pad.call('takeover', g2)
    await assert.rejects(() => directHandoff({ ...base, syncNode: reconciledSync() }), /已持有微信授权/)
    assert.equal((await w.phone.call('status')).wx.enabled, true)
    console.log('PASS direct handoff preconditions: untrusted peer key / sync fail / page cap / target not ready / target already holds grant never release local authority')
  } finally { w.phone.close(); w.pad.close() }
}

// 4) 接收端响应丢失与失败恢复：同一 grantId 不重签；发起端保持停发；恢复后按原凭证完成并被主机对账采纳
{
  const w = world()
  try {
    await w.phone.call('takeover', w.g0)
    let issued = 0
    const countingFrom = async (c, b) => { if (c === 'handoff') issued++; return w.phone.call(c, b) }
    const lostAckTo = async (c, b) => { const r = await w.pad.call(c, b); if (c === 'takeover') throw Error('response-lost'); return r }
    const out = await directHandoff({ callFrom: countingFrom, callTo: lostAckTo, fromNode: 'x21a', toNode: 'tb132fu', account: ACCOUNT, deployment: DEP, trustedFromKey: trusted.x21a, trustedToKey: trusted.tb132fu, syncNode: reconciledSync() })
    assert.equal(out.ok, true); assert.equal(issued, 1); assert.equal(out.epoch, 2)
    assert.equal((await w.pad.call('status')).wx.enabled, true)
    assert.equal((await w.phone.call('status')).wx.enabled, false)
    // 丢弃响应且目标未落账：失败后本机停发、目标未生效；用原 handoff 凭证恢复
    const w2 = world()
    try {
      await w2.phone.call('takeover', w2.g0)
      let issued2 = 0
      const cf = async (c, b) => { if (c === 'handoff') issued2++; return w2.phone.call(c, b) }
      const dropTo = async (c, b) => { if (c === 'takeover') throw Error('link-down'); return w2.pad.call(c, b) }
      await assert.rejects(() => directHandoff({ callFrom: cf, callTo: dropTo, fromNode: 'x21a', toNode: 'tb132fu', account: ACCOUNT, deployment: DEP, trustedFromKey: trusted.x21a, trustedToKey: trusted.tb132fu, syncNode: reconciledSync() }), /保持停发/)
      assert.equal(issued2, 1)
      const ps = await w2.phone.call('status'); assert.equal(ps.wx.enabled, false); assert.equal((await w2.pad.call('status')).wx.enabled, false)
      const h = ps.wx.handoff; assert.equal(h.target, 'tb132fu'); assert.equal(h.grant.epoch, 2)
      // 主机不在线：任一方拿到发起端已签发的同一凭证重试接收端即恢复（不重签）
      const applied = await w2.pad.call('takeover', h.grant)
      assert.equal(applied.enabled, true); assert.equal(applied.epoch, 2)
      // 主机恢复对账：无设备持权时曾待定，恢复后采纳平板
      const rec = await reconcileDevices({ root: w2.root, load: () => loadHaState(w2.root), save: (s) => saveHaState(w2.root, s), account: ACCOUNT, deployment: DEP, call: (node, cmd) => (node === 'x21a' ? w2.phone : w2.pad).call(cmd), standbys: ['x21a', 'tb132fu'] })
      assert.equal(rec.action, 'adopted-holder'); assert.equal(rec.owner, 'tb132fu'); assert.equal(rec.epoch, 2)
    } finally { w2.phone.close(); w2.pad.close() }
    // 仅发起端停发、目标未收到且尚无持权者时，主机对账必须保持禁发待定，不能退回旧主
    const w3 = world()
    try {
      await w3.phone.call('takeover', w3.g0)
      const rel = await w3.phone.call('handoff', { target: 'tb132fu', leaseExpiresAt: Date.now() + 20 * 60_000 })
      assert.equal(rel.grant.target, 'tb132fu'); assert.equal(rel.grant.issuer, 'x21a')
      assert.equal((await w3.phone.call('status')).wx.enabled, false)
      // 两设备都不可达：对账不得把主机已知 epoch1(owner x21a) 当成有效持权
      const rec3 = await reconcileDevices({ load: () => loadHaState(w3.root), save: (s) => saveHaState(w3.root, s), account: ACCOUNT, deployment: DEP, call: () => { throw Error('offline') }, standbys: ['x21a', 'tb132fu'] })
      assert.equal(rec3.action, 'no-change')
      // 手机可达且处于已交接停发状态：主机标记 HANDOFF_PENDING 禁发，直到平板确认
      const rec4 = await reconcileDevices({ load: () => loadHaState(w3.root), save: (s) => saveHaState(w3.root, s), account: ACCOUNT, deployment: DEP, call: (node, cmd) => { if (node === 'x21a') return w3.phone.call(cmd); throw Error('offline') }, standbys: ['x21a', 'tb132fu'] })
      assert.equal(rec4.pending, true); assert.equal(rec4.action, 'mark-pending')
      assert.throws(() => assertChannelCanSend({ dataRoot: w3.root, channel: 'wechat', node: 'x21a' }), /CHANNEL_HANDOFF_PENDING|HA_SEND_DENIED/)
    } finally { w3.phone.close(); w3.pad.close() }
    console.log('PASS direct handoff lost ack recovered by same grantId; dropped link keeps initiator stopped; host reconcile adopts holder or stays HANDOFF_PENDING (never falls back to old primary)')
  } finally { w.phone.close(); w.pad.close() }
}
for (const d of TMP) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
console.log('ALL DIRECT-HANDOFF STAGE3 TESTS PASSED')
