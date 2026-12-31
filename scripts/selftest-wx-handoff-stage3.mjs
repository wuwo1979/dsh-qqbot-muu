// 第三阶段隔离回归（真实设备端函数，独立进程/独立目录/测试身份；不触网、不写正式目录）：
// 1) 地址与节点配对不一致立即失败且请求次数为 0（node-rpc 注入计数）
// 2) 主机协调交接：失败/未对账/超页数/目标未登记/身份不符一律不请求释放
// 3) 主机退出视角：手机↔平板直接交接（各自独立进程持有真实授权与签名密钥），主机只凭交接记录恢复识别最新持权者
// 4) 确认丢失与重启恢复：同一 grantId 继续、不重复签发、不提前 ACTIVE
// 5) 主机续租：设备确认后才落账；账本/设备不一致安全核对；错账号拒绝；确认丢失可回读
// 6) 原签发者离线后的有界委托续租：跨两个短租约周期、超委托截止即失效、委托不能自授
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const { defaultHaState, saveHaState, loadHaState, assertChannelCanSend, HAError } = await import(pathToFileURL(join(repo, 'dist/features/ha-authority.js')).href)
const { channelGrantBody, signChannelGrant, consumeChannelGrant, signRenewalDelegation, renewalDelegationBody } = await import(pathToFileURL(join(repo, 'dist/features/ha-channel-grant.js')).href)
const { beginHandoff, resumeHandoff, renewHostLease, issueOfflineDelegation } = await import(pathToFileURL(join(repo, 'scripts/wx-handoff-core.mjs')).href)
const { makeNodeCall, assertNodeTarget } = await import(pathToFileURL(join(repo, 'scripts/x21a-node-rpc.mjs')).href)

const keys = {}
for (const n of ['pc', 'x21a', 'tb132fu', 'arbiter']) keys[n] = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const APP_ID = 'wx_app_stage3_fixture'
const ACCOUNT = createHash('sha256').update(APP_ID).digest('hex')
const DEP = 'muu'
const TMP = []
function tempDir(tag) { const d = mkdtempSync(join(tmpdir(), 'stage3-' + tag + '-')); TMP.push(d); return d }

// ---------- 设备子进程 ----------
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
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m; try { m = JSON.parse(line) } catch { return }
    const w = pending.get(m.id); if (w) { pending.delete(m.id); w(m) }
  })
  let seq = 0
  const raw = (cmd, args = {}) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, res)
    child.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(Error('device ' + node + ' timeout on ' + cmd)) } }, 8000).unref()
  })
  return {
    node, dir,
    async call(cmd, args) { const r = await raw(cmd, args); if (!r.ok) throw Error(r.error); return r.result },
    close() { try { child.stdin.end(); child.kill() } catch {} },
  }
}

// ---------- 主机状态与账本 ----------
let epochSeq = 1
function newWorld({ leaseExpiresAt = Date.now() + 1800_000 } = {}) {
  const root = tempDir('host'); const phone = makeDevice('x21a'); const pad = makeDevice('tb132fu')
  const now = Date.now()
  const g0 = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'x21a', epoch: 1, leaseExpiresAt, issuedAt: now }), keys.pc.privateKey)
  const c0 = consumeChannelGrant(root, g0, { target: 'x21a', account: ACCOUNT, deployment: DEP, channel: 'wechat', publicKeyPem: keys.pc.publicKey, now })
  assert.equal(c0.ok, true, c0.reason)
  const state = { ...defaultHaState({ deployment: DEP, primary: 'pc', standby: 'x21a', auxiliary: 'tb132fu', node: 'pc' }), appId: APP_ID, account: ACCOUNT, nodeKeys: { pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }, wechatStandbys: ['x21a', 'tb132fu'], channels: { wechat: { owner: 'x21a', state: 'ACTIVE', epoch: 1, leaseExpiresAt, grantId: g0.grantId, issuer: 'pc', account: ACCOUNT, grant: g0, updatedAt: new Date(now).toISOString() } } }
  saveHaState(root, state)
  const w = { root, phone, pad, g0, leaseExpiresAt }
  w.load = () => loadHaState(root)
  w.save = (s) => saveHaState(root, s)
  w.callDevice = async (node, cmd, body) => {
    const dev = node === 'x21a' ? phone : node === 'tb132fu' ? pad : null
    if (!dev) throw Error('unknown node ' + node)
    if (cmd === 'status') return dev.call('status')
    if (cmd === 'wx-handoff') return dev.call('handoff', body)
    if (cmd === 'wx-takeover') return dev.call('takeover', { grant: body })
    if (cmd === 'wx-renew') return dev.call('renew', { grant: body })
    if (cmd === 'wx-delegation') return dev.call('delegation', { delegation: body })
    throw Error('unknown cmd ' + cmd + ' for ' + node)
  }
  w.calls = []
  w.deps = (extra = {}) => ({
    load: w.load, save: w.save, root, account: ACCOUNT, deployment: DEP,
    call: async (node, cmd, body) => { w.calls.push(node + ':' + cmd); return w.callDevice(node, cmd, body) },
    syncNode: async () => ({ ok: true, pair: { ok: true }, morePhone: false, morePc: false, receipts: { conflicting: 0, needsReview: 0, phoneOnly: 0, expiredPhoneAck: 0 } }),
    waitReady: async () => true,
    consume: (r, g, o) => consumeChannelGrant(r, g, o),
    ...extra,
  })
  w.close = () => { phone.close(); pad.close() }
  return w
}
const assertGateDenied = (root, node, re) => assert.throws(() => assertChannelCanSend({ dataRoot: root, node, channel: 'wechat', deployment: DEP }), (e) => e instanceof HAError && re.test(e.message))
async function waitUntil(fn, ms = 4000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise(r => setTimeout(r, 40)) } return false }

// ---------- 1) 地址不匹配立即失败，请求次数为 0 ----------
{
  let requestCount = 0, readKeyCount = 0
  const requestImpl = () => { requestCount++; throw Error('must not be called') }
  const readKey = () => { readKeyCount++; return 'KEY' }
  const call = makeNodeCall({ transport: (node) => ({ host: node === 'tb132fu' ? '100.77.140.41' : '100.91.134.83', pin: 'P', cert: 'C', ca: 'A', nodeKeyPath: '/k' }), requestImpl, readKey })
  await assert.rejects(() => call('100.91.134.83', 'status', undefined, 'tb132fu'), /目标地址与节点配对不一致/)
  assert.equal(requestCount, 0, '地址不匹配时不得构造请求'); assert.equal(readKeyCount, 0)
  await assert.rejects(() => call('', 'status', undefined, 'tb132fu'), /缺少目标地址/)
  assert.equal(requestCount, 0)
  assert.throws(() => assertNodeTarget(null, '1.2.3.4', 'tb132fu'), /未找到备用节点配对/)
  // 配对正确时才进入请求构造
  const okCall = makeNodeCall({ transport: () => ({ host: '100.77.140.41', pin: 'P', cert: 'C', ca: 'A', nodeKeyPath: '/k' }), requestImpl, readKey })
  await assert.rejects(() => okCall('100.77.140.41', 'status', undefined, 'tb132fu'), /must not be called/)
  assert.equal(requestCount, 1); assert.equal(readKeyCount, 1)
  // 平板状态查询：默认 node=x21a 时传入平板地址必须被拒绝，不再静默用错配对
  await assert.rejects(() => call('100.77.140.41', 'status'), /目标地址与节点配对不一致/)
  assert.equal(requestCount, 1)
  console.log('PASS node rpc: mismatched host => 0 requests / 0 key reads; matched host reaches request; tablet status must pass node')
}

// ---------- 2) 交接前置校验：失败/未对账/超页/未登记/身份不符都不请求释放 ----------
{
  const w = newWorld()
  try {
    await w.phone.call('takeover', { grant: w.g0 })
    assert.equal((await w.phone.call('status')).authorized, true)
    const failCases = [
      ['sync-not-ok', { syncNode: async () => ({ ok: false, error: 'disk-full' }) }, /追平失败/],
      ['no-reconciled', { syncNode: async () => ({ ok: true, pair: { ok: true }, morePhone: false, morePc: false, receipts: { conflicting: 0, needsReview: 1, phoneOnly: 0, expiredPhoneAck: 0 } }) }, /尚未对账完成/],
      ['too-many-pages', { maxPages: 3, syncNode: async () => ({ ok: true, pair: { ok: true }, morePhone: true, morePc: true, receipts: { conflicting: 0, needsReview: 0, phoneOnly: 0, expiredPhoneAck: 0 } }) }, /超过 3 页上限/],
    ]
    for (const [name, extra, re] of failCases) {
      w.calls.length = 0
      await assert.rejects(() => beginHandoff({ ...w.deps(extra), owner: 'x21a', target: 'tb132fu' }), re)
      assert.equal(w.calls.some(c => c.endsWith(':wx-handoff')), false, name + ' 不得请求释放')
      const ch = w.load().channels.wechat
      assert.equal(ch.state, 'ACTIVE'); assert.equal(ch.owner, 'x21a'); assert.equal(ch.grantId, w.g0.grantId, name + ' 后主机状态必须保持原 ACTIVE')
      assert.equal((await w.phone.call('status')).authorized, true, name + ' 后手机仍可发（未释放）')
    }
    // 目标未登记在有序列表（只有 x21a）：在同步之前就拒绝
    w.calls.length = 0
    const s = w.load(); saveHaState(w.root, { ...s, wechatStandbys: ['x21a'] })
    await assert.rejects(() => beginHandoff({ ...w.deps(), owner: 'x21a', target: 'tb132fu' }), /不在微信备用列表/)
    assert.equal(w.calls.length, 0)
    saveHaState(w.root, { ...s, wechatStandbys: ['x21a', 'tb132fu'] })
    // 目标签名身份与主机预登记不一致：拒绝且不追平、不释放
    w.calls.length = 0
    saveHaState(w.root, { ...w.load(), nodeKeys: { ...w.load().nodeKeys, tb132fu: keys.arbiter.publicKey } })
    await assert.rejects(() => beginHandoff({ ...w.deps(), owner: 'x21a', target: 'tb132fu' }), /签名身份与主机预登记不一致/)
    assert.equal(w.calls.filter(c => c.includes('wx-handoff')).length, 0)
    assert.equal(w.load().channels.wechat.state, 'ACTIVE')
    saveHaState(w.root, { ...w.load(), nodeKeys: { ...w.load().nodeKeys, tb132fu: keys.tb132fu.publicKey } })
    // 目标桥未就绪：拒绝
    const badReady = w.deps({ call: async (node, cmd, body) => { const r = await w.callDevice(node, cmd, body); if (node === 'tb132fu' && cmd === 'status') return { ...r, wx: { ...r.wx, bridgeReachable: false } }; return r } })
    await assert.rejects(() => beginHandoff({ ...badReady, owner: 'x21a', target: 'tb132fu' }), /微信桥未就绪/)
    console.log('PASS handoff preconditions: sync fail / not reconciled / page cap / unlisted target / identity mismatch / target not ready never request release')
  } finally { w.close() }
}

// ---------- 3) 主机协调交接成功 + 主机记录识别最新持权者 + 交还 ----------
{
  const w = newWorld()
  try {
    await w.phone.call('takeover', { grant: w.g0 })
    const out = await beginHandoff({ ...w.deps(), owner: 'x21a', target: 'tb132fu' })
    assert.equal(out.ok, true); assert.equal(out.owner, 'tb132fu'); assert.equal(out.issuer, 'x21a'); assert.equal(out.epoch, 2)
    assert.equal((await w.phone.call('status')).authorized, false, '旧端已停发')
    const ts = await w.pad.call('status'); assert.equal(ts.authorized, true); assert.equal(ts.epoch, 2); assert.equal(ts.grantId, out.grantId)
    const padGrant = w.load().channels.wechat.grant
    assert.equal(assertChannelCanSend({ dataRoot: w.root, node: 'tb132fu', channel: 'wechat', deployment: DEP }).ok, true)
    assertGateDenied(w.root, 'x21a', /CHANNEL_NOT_OWNER|CHANNEL_HANDOFF_PENDING/)
    // 平板 → 手机（反向），主机只做同一套核对
    const back = await beginHandoff({ ...w.deps(), owner: 'tb132fu', target: 'x21a' })
    assert.equal(back.ok, true); assert.equal(back.owner, 'x21a'); assert.equal(back.epoch, 3)
    assert.equal((await w.pad.call('status')).authorized, false)
    assert.equal((await w.phone.call('status')).authorized, true)
    // 旧代次凭证重放：平板已交还后重放旧代次凭证被拒绝
    await assert.rejects(() => w.pad.call('takeover', { grant: padGrant }), /stale wechat grant/)
    // 旧端延迟请求：已交还停发的平板收到旧的交接指令 → 拒绝（未持有效授权）
    await assert.rejects(() => w.pad.call('handoff', { target: 'x21a', leaseExpiresAt: Date.now() + 600000 }), /未持有有效微信业务权/)
    console.log('PASS host-coordinated x21a→tb132fu→x21a with real device processes; host state matches latest holder; old grant replay denied')
  } finally { w.close() }
}

// ---------- 4) 确认丢失 / 响应丢失 / 重启恢复：同一 grantId 继续，不重复签发，不提前 ACTIVE ----------
{
  const w = newWorld()
  try {
    await w.phone.call('takeover', { grant: w.g0 })
    // 4a 目标已落账但确认响应丢失：回读目标端同一 grantId 确认，自动完成且不重签
    let handoffCount = 0
    const depsAck = w.deps({
      call: async (node, cmd, body) => {
        if (cmd === 'wx-handoff') handoffCount++
        const r = await w.callDevice(node, cmd, body)
        if (node === 'tb132fu' && cmd === 'wx-takeover') throw Error('simulated ack lost')
        return r
      },
    })
    const outAck = await beginHandoff({ ...depsAck, owner: 'x21a', target: 'tb132fu' })
    assert.equal(outAck.ok, true); assert.equal(outAck.owner, 'tb132fu'); assert.equal(handoffCount, 1)
    assert.equal(w.load().channels.wechat.state, 'ACTIVE')

    // 4a1 目标端确实未收到（不可达/未落账）：保持 HANDOFF_PENDING 禁发；resume 用同一 grantId 下发并激活，期间不重复签发
    const wA = newWorld()
    try {
      await wA.phone.call('takeover', { grant: wA.g0 })
      let hcA = 0, dropOnce = true
      const depsDrop = wA.deps({
        call: async (node, cmd, body) => {
          if (cmd === 'wx-handoff') hcA++
          if (node === 'tb132fu' && cmd === 'wx-takeover' && dropOnce) { dropOnce = false; throw Error('simulated transport down') }
          return wA.callDevice(node, cmd, body)
        },
      })
      await assert.rejects(() => beginHandoff({ ...depsDrop, owner: 'x21a', target: 'tb132fu' }), /目标端未确认接收/)
      const stA = wA.load().channels.wechat
      assert.equal(stA.state, 'HANDOFF_PENDING'); assert.equal(stA.handoff.phase, 'released'); assert.equal(hcA, 1)
      assertGateDenied(wA.root, 'tb132fu', /CHANNEL_HANDOFF_PENDING/)
      assertGateDenied(wA.root, 'x21a', /CHANNEL_HANDOFF_PENDING/)
      assert.equal((await wA.pad.call('status')).authorized, false, '目标端尚未收到授权')
      assert.equal((await wA.phone.call('status')).authorized, false, '旧端已停发，不能靠超时恢复旧权')
      const resumed = await resumeHandoff(wA.deps())
      assert.equal(resumed.ok, true); assert.equal(resumed.owner, 'tb132fu'); assert.equal(resumed.grantId, stA.handoff.grantId)
      assert.equal(hcA, 1, '恢复不得重复签发')
      assert.equal(wA.load().channels.wechat.state, 'ACTIVE')
      assert.equal((await wA.pad.call('status')).authorized, true)
    } finally { wA.close() }
    // 为后续 4b/4c 准备：当前持权端为 tb132fu（来自 4a 的 world）

    // 4b 来源端已签发并停发但响应丢失：通过回读来源端 handoff 记录恢复，不重复签发
    let hc2 = 0
    const deps2 = w.deps({
      call: async (node, cmd, body) => {
        if (cmd === 'wx-handoff') hc2++
        const r = await w.callDevice(node, cmd, body)
        if (cmd === 'wx-handoff') throw Error('simulated response lost')
        return r
      },
    })
    const w2out = await beginHandoff({ ...deps2, owner: 'tb132fu', target: 'x21a' })
    assert.equal(w2out.ok, true); assert.equal(w2out.owner, 'x21a'); assert.equal(hc2, 1, '回读已有 handoff，不重复签发')
    assert.equal((await w.pad.call('status')).authorized, false); assert.equal((await w.phone.call('status')).authorized, true)

    // 4c 目标消费者未就绪：不得提前写 ACTIVE；恢复后继续
    const deps3 = w.deps({ waitReady: async () => false })
    await assert.rejects(() => beginHandoff({ ...deps3, owner: 'x21a', target: 'tb132fu' }), /消费者未就绪/)
    const st = w.load().channels.wechat
    assert.equal(st.state, 'HANDOFF_PENDING'); assert.equal(st.handoff.phase, 'target-accepted')
    assertGateDenied(w.root, 'tb132fu', /CHANNEL_HANDOFF_PENDING/)
    const resumed3 = await resumeHandoff(w.deps())
    assert.equal(resumed3.ok, true); assert.equal(resumed3.owner, 'tb132fu')

    // 4d 来源端返回自负公钥（与预登记不一致）：拒绝转发且保持禁发
    const w3 = newWorld()
    try {
      await w3.phone.call('takeover', { grant: w3.g0 })
      const depsBad = w3.deps({ call: async (node, cmd, body) => { const r = await w3.callDevice(node, cmd, body); if (cmd === 'wx-handoff') return { ...r, issuerPublicKey: keys.arbiter.publicKey }; return r } })
      await assert.rejects(() => beginHandoff({ ...depsBad, owner: 'x21a', target: 'tb132fu' }), /公钥与预登记不一致/)
      assert.equal(w3.load().channels.wechat.state, 'HANDOFF_PENDING')
      assertGateDenied(w3.root, 'x21a', /CHANNEL_HANDOFF_PENDING/)
      // 旧端已停发；即使主机预登记的来源公钥与凭证实际签名不符（模拟身份登记错误/伪造），恢复也必须验签失败并保持禁发
      saveHaState(w3.root, { ...w3.load(), nodeKeys: { ...w3.load().nodeKeys, x21a: keys.arbiter.publicKey } })
      await assert.rejects(() => resumeHandoff(w3.deps()), /未通过预登记公钥验签/)
      assert.equal(w3.load().channels.wechat.state, 'HANDOFF_PENDING')
      assert.equal((await w3.phone.call('status')).authorized, false)
      // 恢复正确预登记公钥后，同一 grantId 续完；旧端不能靠超时恢复原权
      saveHaState(w3.root, { ...w3.load(), nodeKeys: { ...w3.load().nodeKeys, x21a: keys.x21a.publicKey } })
      const rr = await resumeHandoff(w3.deps())
      assert.equal(rr.ok, true); assert.equal(rr.owner, 'tb132fu')
      assert.equal((await w3.phone.call('status')).authorized, false)
    } finally { w3.close() }
    console.log('PASS lost ack / lost handoff response / consumer not ready / spoofed response key / wrong registered key: pending gate denies both sides, resume verifies against pre-registered key and reuses same grantId without reissue')
  } finally { w.close() }
}

// ---------- 5) 主机续租：确认后才落账；错账号拒绝；确认丢失回读设备；未确认不改账本 ----------
{
  const w = newWorld({ leaseExpiresAt: Date.now() + 20 * 60_000 })
  try {
    await w.phone.call('takeover', { grant: w.g0 })
    const signKey = { privateKey: keys.pc.privateKey, publicKey: keys.pc.publicKey, sign: (b) => signChannelGrant(b, keys.pc.privateKey) }
    const r1 = await renewHostLease({ ...w.deps(), owner: 'x21a', signKey })
    assert.equal(r1.ok, true); assert.equal(r1.renewal, true)
    const ledgerLease = () => JSON.parse(requireRead(join(w.root, '.qqbot/ha-grant-ledger.json'))).channels.wechat.active.leaseExpiresAt
    const oldLedger = w.load().channels.wechat
    assert.equal((await w.phone.call('status')).leaseExpiresAt, r1.leaseExpiresAt)
    // 未确认（设备拒绝：租约未延长）→ 设备返回 409 → 不改账本/状态
    await assert.rejects(() => renewHostLease({ ...w.deps({ call: async () => ({ ok: false, error: 'wx-renew-rejected', detail: 'invalid wechat renewal lease' }) }), owner: 'x21a', signKey }), /设备未确认续租/)
    assert.equal(w.load().channels.wechat.grantId, r1.grantId); assert.equal(w.load().channels.wechat.leaseExpiresAt, r1.leaseExpiresAt)
    // 确认丢失：设备已收下新租约，但主机收到异常 → 回读设备状态确认同一 grantId 后补记
    let delivered = null
    const r2 = await renewHostLease({ ...w.deps({ call: async (node, cmd, body) => { const r = await w.callDevice(node, cmd, body); if (cmd === 'wx-renew') { delivered = r; throw Error('simulated ack lost') } return r } }), owner: 'x21a', signKey })
    assert.equal(r2.ok, true); assert.equal(r2.leaseExpiresAt, delivered.leaseExpiresAt)
    assert.equal(w.load().channels.wechat.grantId, r2.grantId)
    // 设备端独立账号校验：凭证里的 account 与本机绑定账号不符（即便签名有效）必须拒绝
    const bad = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: 'other-account', deployment: DEP, issuer: 'pc', target: 'x21a', epoch: 1, leaseExpiresAt: r2.leaseExpiresAt + 60000, issuedAt: Date.now(), renewal: true }), keys.pc.privateKey)
    await assert.rejects(() => w.phone.call('renew', { grant: bad }), /account mismatch/)
    // 同代次换目标：拒绝
    const wrongTarget = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'tb132fu', epoch: 1, leaseExpiresAt: r2.leaseExpiresAt + 60000, issuedAt: Date.now(), renewal: true }), keys.pc.privateKey)
    await assert.rejects(() => w.phone.call('renew', { grant: wrongTarget }), /invalid wechat renewal/)
    // 重放旧 grantId：拒绝
    const replay = signChannelGrant(channelGrantBody({ grantId: r1.grantId, channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'x21a', epoch: 1, leaseExpiresAt: r2.leaseExpiresAt + 60000, issuedAt: Date.now(), renewal: true }), keys.pc.privateKey)
    await assert.rejects(() => w.phone.call('renew', { grant: replay }), /replay|invalid wechat renewal lease|not verified/)
    console.log('PASS host renewal: device-confirmed before ledger/state, unconfirmed leaves state unchanged, lost ack recovered via device status, wrong account / wrong target / replay rejected')
  } finally { w.close() }
}

// ---------- 6) 原签发者离线后的有界委托续租（短租约模拟多个 30 分钟周期）+ 委托过期即失效 + 主机恢复 ----------
{
  const w = newWorld()
  try {
    await w.phone.call('takeover', { grant: w.g0 })
    const T0 = Date.now()
    const shortLease = T0 + 600
    const ch0 = w.load().channels.wechat
    const gShort = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'x21a', epoch: ch0.epoch + 1, leaseExpiresAt: shortLease, issuedAt: T0 }), keys.pc.privateKey)
    saveHaState(w.root, { ...w.load(), channels: { wechat: { owner: 'x21a', state: 'ACTIVE', epoch: gShort.epoch, leaseExpiresAt: shortLease, grantId: gShort.grantId, issuer: 'pc', account: ACCOUNT, grant: gShort, updatedAt: new Date(T0).toISOString() } } })
    assert.equal(consumeChannelGrant(w.root, gShort, { target: 'x21a', account: ACCOUNT, deployment: DEP, channel: 'wechat', publicKeyPem: keys.pc.publicKey, now: T0 }).ok, true)
    await w.phone.call('takeover', { grant: gShort })
    const epoch = gShort.epoch
    // 主机制定 12 小时上限的委托（仅验证上限，不装入设备）
    const signKey = { privateKey: keys.pc.privateKey, publicKey: keys.pc.publicKey }
    const del = await issueOfflineDelegation({ ...w.deps(), owner: 'x21a', hours: 12, signKey: { ...signKey, signDelegation: (b) => signRenewalDelegation(b, signKey.privateKey) } })
    assert.equal(del.ok, true)
    assert.ok(del.validUntil <= Date.now() + 12 * 3600_000 + 5000 && del.validUntil > Date.now() + 11 * 3600_000, '委托上限不超过 12 小时')
    // 装入一份短截止（T0+5000）的委托，模拟原签发者已离线
    const via = T0 + 5000
    const d1 = signRenewalDelegation(renewalDelegationBody({ delegationId: randomBytes(16).toString('hex'), issuer: 'pc', target: 'x21a', account: ACCOUNT, deployment: DEP, epoch, validUntil: via, issuedAt: T0 }), keys.pc.privateKey)
    await w.phone.call('delegation', { delegation: d1 })
    const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)))
    // 周期 1：原租约到期前续租（T0+900），跨过原租约 T0+600
    await sleep(T0 + 250 - Date.now())
    let cur = await w.phone.call('renewOffline', { leaseExpiresAt: T0 + 900 })
    assert.equal(cur.epoch, epoch); assert.equal(cur.leaseExpiresAt, T0 + 900)
    await sleep(T0 + 800 - Date.now())
    let st = await w.phone.call('status'); assert.equal(st.authorized, true, '跨过原租约后靠委托续租仍有效')
    // 周期 2：再次续租到 T0+1900（跨第二个短租约周期）
    cur = await w.phone.call('renewOffline', { leaseExpiresAt: T0 + 1900 })
    assert.equal(cur.leaseExpiresAt, T0 + 1900)
    await sleep(T0 + 1050 - Date.now())
    st = await w.phone.call('status'); assert.equal(st.authorized, true, '跨过第二个租约仍有效')
    // 租约超过委托截止时间：拒绝
    await assert.rejects(() => w.phone.call('renewOffline', { leaseExpiresAt: T0 + 5600 }), /lease exceeds delegation/)
    // 换发一份短截止（T0+1250）委托：过期后即便当前租约仍有效，也不能再续（最多用到已有 lease）
    const d2 = signRenewalDelegation(renewalDelegationBody({ delegationId: randomBytes(16).toString('hex'), issuer: 'pc', target: 'x21a', account: ACCOUNT, deployment: DEP, epoch, validUntil: T0 + 1250, issuedAt: Date.now() }), keys.pc.privateKey)
    await w.phone.call('delegation', { delegation: d2 })
    await sleep(T0 + 1350 - Date.now())
    st = await w.phone.call('status'); assert.equal(st.authorized, true, '已有租约未到期仍可用')
    await assert.rejects(() => w.phone.call('renewOffline', { leaseExpiresAt: T0 + 2400 }), /DELEGATION_EXPIRED/)
    // 委托不能自授：设备给自己签委托书（issuer=target）在构造阶段即被拒绝
    assert.throws(() => renewalDelegationBody({ delegationId: randomBytes(16).toString('hex'), issuer: 'x21a', target: 'x21a', account: ACCOUNT, deployment: DEP, epoch, validUntil: T0 + 9000, issuedAt: Date.now() }), /禁止自授权/)
    // 到 T0+1900 后租约到期：停发、不能再续租
    await sleep(T0 + 2000 - Date.now())
    st = await w.phone.call('status'); assert.equal(st.authorized, false, '租约到期立即停发')
    await assert.rejects(() => w.phone.call('renewOffline', { leaseExpiresAt: Date.now() + 600 }), /没有可委托续租的微信业务权/)
    assertGateDenied(w.root, 'x21a', /LEASE_EXPIRED/)
    // 主机恢复：重新签发新代次授权，设备恢复持权，旧委托不再适用
    const rec = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'x21a', epoch: epoch + 1, leaseExpiresAt: Date.now() + 600_000, issuedAt: Date.now() }), keys.pc.privateKey)
    saveHaState(w.root, { ...w.load(), channels: { wechat: { owner: 'x21a', state: 'ACTIVE', epoch: rec.epoch, leaseExpiresAt: rec.leaseExpiresAt, grantId: rec.grantId, issuer: 'pc', account: ACCOUNT, grant: rec, updatedAt: new Date().toISOString() } } })
    assert.equal(consumeChannelGrant(w.root, rec, { target: 'x21a', account: ACCOUNT, deployment: DEP, channel: 'wechat', publicKeyPem: keys.pc.publicKey, now: Date.now() }).ok, true)
    await w.phone.call('takeover', { grant: rec })
    st = await w.phone.call('status'); assert.equal(st.authorized, true); assert.equal(st.epoch, epoch + 1); assert.equal(st.delegation, null, '新代次不带旧委托')
    console.log('PASS offline bounded delegation: ≤12h cap, two short-lease renewals across original lease expiry, lease>delegation rejected, expired delegation blocks renewal while current lease lasts, lease expiry stops sending, host regrant recovers')
  } finally { w.close() }
}

for (const d of TMP) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
console.log('ALL STAGE3 ISOLATED TESTS PASSED')
