// 微信业务权：手机优先、平板可选第二备用；凭证绑定/防重放/禁自授；QQ 不被牵连。
// 纯隔离模拟：不触网、不写正式目录，全部在临时目录内。
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  defaultHaState, saveHaState, loadHaState, assertChannelCanSend, isChannelSendAllowed,
  assertCanSend, isSendAllowed, channelStateOf, HAError,
} from '../dist/features/ha-authority.js'
import {
  channelStandbyList, signChannelGrant, channelGrantBody, consumeChannelGrant,
  verifyChannelGrant, grantLedgerPath, readGrantLedger,
} from '../dist/features/ha-channel-grant.js'

const keys = {}
for (const n of ['pc', 'x21a', 'tb132fu', 'arbiter']) {
  keys[n] = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
}
const nodeKeys = { pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }
const ACCOUNT = 'acc-wechat-1'
const T0 = 1_800_000_000_000
const LEASE = T0 + 30 * 60_000

function newRoot() { return mkdtempSync(join(tmpdir(), 'ha-wechat-tablet-')) }
function baseState(extra = {}) {
  return { ...defaultHaState({ node: 'pc' }), appId: 'fixture', account: ACCOUNT, nodeKeys, ...extra }
}
function issue(from, to, epoch, { leaseExpiresAt = LEASE, account = ACCOUNT, issuedAt = T0, channel = 'wechat', deployment = 'muu', renewal = false } = {}) {
  const body = channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel, account, deployment, issuer: from, target: to, epoch, leaseExpiresAt, issuedAt, renewal })
  return signChannelGrant(body, keys[from].privateKey)
}
function assertDenied(fn, re) { assert.throws(fn, (e) => e instanceof HAError && re.test(e.message)) }

// 0) 缺省列表只含原备用手机；平板未被登记时即使拿到主机签名也不能发微信
{
  const root = newRoot()
  try {
    const s = baseState()
    assert.deepEqual(channelStandbyList(s, 'wechat'), ['x21a'])
    const g = issue('pc', 'tb132fu', 1)
    // 平板未登记：发信闸门拒绝
    const st = { ...s, channels: { wechat: { owner: 'tb132fu', state: 'ACTIVE', epoch: 1, leaseExpiresAt: LEASE, grantId: g.grantId, issuer: 'pc', account: ACCOUNT, grant: g, updatedAt: new Date(T0).toISOString() } } }
    saveHaState(root, st)
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 1000 }), /CHANNEL_INVALID_GRANT/)
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'x21a', channel: 'wechat', deployment: 'muu', now: T0 + 1000 }), /CHANNEL_NOT_OWNER/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 1) 登记平板为第二微信备用后：手机优先顺序保留，平板持主机签发的凭证可发微信
{
  const root = newRoot()
  try {
    const s = baseState({ wechatStandbys: ['x21a', 'tb132fu'] })
    assert.deepEqual(channelStandbyList(s, 'wechat'), ['x21a', 'tb132fu'])
    assert.deepEqual(channelStandbyList(s, 'qq'), ['x21a']) // QQ 备用仍只认原手机
    const g = issue('pc', 'tb132fu', 1)
    const c = consumeChannelGrant(root, g, { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey })
    assert.equal(c.ok, true, c.reason)
    const st = saveHaState(root, { ...s, channels: { wechat: { owner: 'tb132fu', state: 'ACTIVE', epoch: 1, leaseExpiresAt: LEASE, grantId: g.grantId, issuer: 'pc', account: ACCOUNT, grant: g, updatedAt: new Date(T0).toISOString() } } })
    const v = assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 1000 })
    assert.equal(v.ok, true)
    assert.equal(channelStateOf(st, 'wechat').issuer, 'pc')
    // 手机仍是第一备用：未被授时拒绝
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'x21a', channel: 'wechat', deployment: 'muu', now: T0 + 1000 }), /CHANNEL_NOT_OWNER/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 2) 禁止自授权：签发者=目标直接拒绝；伪造 issuer 但用自己私钥签名验签失败
{
  const root = newRoot()
  try {
    const s = baseState({ wechatStandbys: ['x21a', 'tb132fu'] })
    assert.throws(() => issue('tb132fu', 'tb132fu', 1), /禁止自授权/)
    const forgedBody = channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: 'muu', issuer: 'arbiter', target: 'tb132fu', epoch: 1, leaseExpiresAt: LEASE, issuedAt: T0 })
    const forged = { ...forgedBody, sig: signChannelGrant(forgedBody, keys.tb132fu.privateKey).sig }
    const c = consumeChannelGrant(root, forged, { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, arbiterPublicKeyPem: keys.arbiter.publicKey })
    assert.equal(c.ok, false); assert.equal(c.reason, 'BAD_SIGNATURE')
    // 状态里 issuer 写成目标自己：闸门拒绝
    const st = saveHaState(root, { ...s, channels: { wechat: { owner: 'tb132fu', state: 'ACTIVE', epoch: 1, leaseExpiresAt: LEASE, grantId: forged.grantId, issuer: 'tb132fu', account: ACCOUNT, grant: forged } } })
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 1 }), /CHANNEL_GRANT_PROOF_MISSING/)
    void st
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 3) 绑定校验：目标/账号/部署/渠道/有效期不符均拒绝
{
  const root = newRoot()
  try {
    const g = issue('pc', 'tb132fu', 1)
    const opts = { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey }
    const bad = (o) => verifyChannelGrant(g, { ...opts, ...o }).reason
    assert.equal(bad({ target: 'x21a' }), 'TARGET_MISMATCH')
    assert.equal(bad({ account: 'other' }), 'ACCOUNT_MISMATCH')
    assert.equal(bad({ deployment: 'stars' }), 'DEPLOYMENT_MISMATCH')
    assert.equal(bad({ channel: 'qq' }), 'CHANNEL_MISMATCH')
    assert.equal(bad({ subject: 1 }), 'OK')
    assert.equal(verifyChannelGrant({ ...g, target: 'x21a' }, opts).reason, 'TARGET_MISMATCH')
    assert.equal(verifyChannelGrant({ ...g, leaseExpiresAt: LEASE + 1 }, opts).reason, 'BAD_SIGNATURE')
    assert.equal(bad({ now: LEASE }), 'LEASE_EXPIRED')
    assert.equal(bad({ publicKeyPem: keys.x21a.publicKey }), 'BAD_SIGNATURE')
    assert.equal(bad({ publicKeyPem: undefined }), 'NO_ISSUER_KEY')
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 4) 一次性消费与防重放：同凭证二次使用、旧代次回退均拒绝
{
  const root = newRoot()
  try {
    const g1 = issue('pc', 'x21a', 1)
    const g2 = issue('x21a', 'tb132fu', 2)
    assert.equal(consumeChannelGrant(root, g1, { target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey }).ok, true)
    const again = consumeChannelGrant(root, g1, { target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0 + 1, publicKeyPem: keys.pc.publicKey })
    assert.equal(again.reason, 'GRANT_REPLAY')
    assert.equal(consumeChannelGrant(root, g2, { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0 + 2, publicKeyPem: keys.x21a.publicKey }).ok, true)
    const stale = consumeChannelGrant(root, issue('pc', 'tb132fu', 2), { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0 + 3, publicKeyPem: keys.pc.publicKey })
    assert.equal(stale.reason, 'STALE_GRANT')
    const ledger = readGrantLedger(root)
    assert.equal(ledger.channels.wechat.lastEpoch, 2)
    assert.equal(ledger.channels.wechat.active.target, 'tb132fu')
    assert.ok(existsSync(grantLedgerPath(root)))
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 5) 失租即停发：等待模型期间租约过期，同样拒绝
{
  const root = newRoot()
  try {
    const s = baseState({ wechatStandbys: ['x21a', 'tb132fu'] })
    const g = issue('x21a', 'tb132fu', 2, { leaseExpiresAt: T0 + 60_000 })
    consumeChannelGrant(root, g, { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.x21a.publicKey })
    saveHaState(root, { ...s, channels: { wechat: { owner: 'tb132fu', state: 'ACTIVE', epoch: 2, leaseExpiresAt: T0 + 60_000, grantId: g.grantId, issuer: 'x21a', account: ACCOUNT, grant: g } } })
    assert.equal(isChannelSendAllowed(loadHaState(root), 'tb132fu', 'wechat', T0 + 59_999).ok, true)
    assert.equal(isChannelSendAllowed(loadHaState(root), 'tb132fu', 'wechat', T0 + 60_000).reason, 'LEASE_EXPIRED')
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 60_000 }), /LEASE_EXPIRED/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 6) 完整链路：主机 → 手机 → 平板 → 手机 → 主机；QQ 与微信互不牵连，平板不获得 QQ
{
  const root = newRoot()
  try {
    let s = saveHaState(root, baseState({ wechatStandbys: ['x21a', 'tb132fu'] }))
    const steps = [
      ['pc', 'x21a', 1, 'pc'],
      ['x21a', 'tb132fu', 2, 'x21a'],
      ['tb132fu', 'x21a', 3, 'tb132fu'],
    ]
    for (const [from, to, epoch, issuer] of steps) {
      const g = issue(from, to, epoch)
      const c = consumeChannelGrant(root, g, { target: to, account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0 + epoch * 1000, publicKeyPem: keys[from].publicKey })
      assert.equal(c.ok, true, `${from}->${to}:${c.reason}`)
      s = loadHaState(root)
      s = saveHaState(root, { ...s, channels: { wechat: { owner: to, state: 'ACTIVE', epoch, leaseExpiresAt: LEASE, grantId: g.grantId, issuer, account: ACCOUNT, grant: g, updatedAt: new Date(T0 + epoch * 1000).toISOString() } } })
      const v = assertChannelCanSend({ dataRoot: root, node: to, channel: 'wechat', deployment: 'muu', now: T0 + epoch * 1000 + 500 })
      assert.equal(v.ok, true)
      assert.equal(channelStateOf(s, 'wechat').issuer, issuer)
      // 平板持微信权时也拿不到 QQ 发信权
      if (to === 'tb132fu') {
        assert.equal(isSendAllowed({ ...s, owner: 'tb132fu', state: 'ACTIVE', epoch: 9, leaseExpiresAt: LEASE }, 'tb132fu').ok, false)
        assertDenied(() => assertCanSend({ dataRoot: root, node: 'tb132fu', deployment: 'muu', now: T0 + epoch * 1000 + 500 }), /HA_SEND_DENIED/)
        assert.equal(isSendAllowed(s, 'pc').ok, true) // 主机 QQ 业务不受微信交接影响
      }
    }
    // 平板交还主机（计划交还，冻结旧端新任务由上层负责）
    const back = { owner: 'pc', state: 'ACTIVE', epoch: 4, leaseExpiresAt: 0, grantId: '', issuer: '', account: ACCOUNT, updatedAt: new Date(T0 + 10_000).toISOString() }
    s = saveHaState(root, { ...s, channels: { wechat: back } })
    assert.equal(assertChannelCanSend({ dataRoot: root, node: 'pc', channel: 'wechat', deployment: 'muu', now: T0 + 10_000 }).ok, true)
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 10_000 }), /CHANNEL_NOT_OWNER/)
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'x21a', channel: 'wechat', deployment: 'muu', now: T0 + 10_000 }), /CHANNEL_NOT_OWNER/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 7) 突发双离线：只有独立仲裁签名授权平板才可发；无仲裁策略拒绝；平板自带仲裁不能签给自己
{
  const root = newRoot()
  try {
    mkdirSync(join(root, '.qqbot'), { recursive: true })
    writeFileSync(join(root, '.qqbot', 'ha-arbiter.json'), JSON.stringify({ required: true, account: ACCOUNT, arbiterPublicKeyPem: keys.arbiter.publicKey }))
    const arbBody = channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: 'muu', issuer: 'arbiter', target: 'tb132fu', epoch: 5, leaseExpiresAt: LEASE, issuedAt: T0 })
    const arbGrant = signChannelGrant(arbBody, keys.arbiter.privateKey)
    const c = consumeChannelGrant(root, arbGrant, { target: 'tb132fu', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, arbiterPublicKeyPem: keys.arbiter.publicKey })
    assert.equal(c.ok, true, c.reason)
    const s = baseState({ wechatStandbys: ['x21a', 'tb132fu'] })
    saveHaState(root, { ...s, channels: { wechat: { owner: 'tb132fu', state: 'ACTIVE', epoch: 5, leaseExpiresAt: LEASE, grantId: arbGrant.grantId, issuer: 'arbiter', account: ACCOUNT, grant: arbGrant } } })
    assert.equal(assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 1000 }).ok, true)
    // 去掉仲裁策略文件：已声明 arbiter 的凭证失去信任来源，拒绝
    writeFileSync(join(root, '.qqbot', 'ha-arbiter.json'), JSON.stringify({ required: false }))
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 2000 }), /ARBITER_POLICY_REQUIRED/)
    // 平板自带仲裁密钥（把自己写成 arbiter）：公钥不匹配，验签失败
    writeFileSync(join(root, '.qqbot', 'ha-arbiter.json'), JSON.stringify({ required: true, account: ACCOUNT, arbiterPublicKeyPem: keys.tb132fu.publicKey }))
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'tb132fu', channel: 'wechat', deployment: 'muu', now: T0 + 3000 }), /BAD_SIGNATURE/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 8) 无仲裁策略下的普通计划交接不受影响（不需要 ha-arbiter.json）
{
  const root = newRoot()
  try {
    assert.equal(existsSync(join(root, '.qqbot', 'ha-arbiter.json')), false)
    const s = baseState({ wechatStandbys: ['x21a', 'tb132fu'] })
    const g = issue('pc', 'x21a', 1)
    consumeChannelGrant(root, g, { target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey })
    saveHaState(root, { ...s, channels: { wechat: { owner: 'x21a', state: 'ACTIVE', epoch: 1, leaseExpiresAt: LEASE, grantId: g.grantId, issuer: 'pc', account: ACCOUNT, grant: g } } })
    assert.equal(assertChannelCanSend({ dataRoot: root, node: 'x21a', channel: 'wechat', deployment: 'muu', now: T0 + 1 }).ok, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 9) 部署绑定必填：凭证体/校验都不得省略部署；缺少即拒绝
{
  const root = newRoot()
  try {
    assert.throws(() => channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: '', issuer: 'pc', target: 'x21a', epoch: 1, leaseExpiresAt: LEASE, issuedAt: T0 }), /deployment/)
    const g = issue('pc', 'x21a', 1)
    assert.equal(verifyChannelGrant({ ...g, deployment: '' }, { target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey }).reason, 'DEPLOYMENT_MISSING')
    assert.equal(consumeChannelGrant(root, { ...g, deployment: '' }, { target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey }).reason, 'DEPLOYMENT_MISSING')
    // 主机的持久化闸门同样校验部署
    const s = baseState({ wechatStandbys: ['x21a', 'tb132fu'] })
    const ok = consumeChannelGrant(root, g, { target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now: T0, publicKeyPem: keys.pc.publicKey })
    assert.equal(ok.ok, true)
    saveHaState(root, { ...s, channels: { wechat: { owner: 'x21a', state: 'ACTIVE', epoch: 1, leaseExpiresAt: LEASE, grantId: g.grantId, issuer: 'pc', account: ACCOUNT, grant: g } } })
    assertDenied(() => assertChannelCanSend({ dataRoot: root, node: 'x21a', channel: 'wechat', deployment: 'stars', now: T0 + 1 }), /DEPLOYMENT_MISMATCH|CHANNEL_/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// 10) 续租：同代次 renewal 新编号可延长；重放、未标记续租、换签发者/目标、未延长均拒绝
{
  const root = newRoot()
  try {
    const opts = (now) => ({ target: 'x21a', account: ACCOUNT, deployment: 'muu', channel: 'wechat', now, publicKeyPem: keys.pc.publicKey, maxLeaseMs: 30 * 60_000 })
    const g1 = issue('pc', 'x21a', 1, { leaseExpiresAt: T0 + 10 * 60_000 })
    assert.equal(consumeChannelGrant(root, g1, opts(T0)).ok, true)
    assert.equal(consumeChannelGrant(root, issue('pc', 'x21a', 1, { leaseExpiresAt: T0 + 25 * 60_000, renewal: true }), opts(T0 + 60_000)).ok, true)
    const r2 = issue('pc', 'x21a', 1, { leaseExpiresAt: T0 + 50 * 60_000, renewal: true })
    const v2 = consumeChannelGrant(root, r2, { ...opts(T0 + 60_000), maxLeaseMs: 60 * 60_000 })
    assert.equal(v2.ok, true); assert.equal(v2.ledger.channels.wechat.active.leaseExpiresAt, T0 + 50 * 60_000)
    assert.equal(consumeChannelGrant(root, r2, { ...opts(T0 + 60_000), maxLeaseMs: 60 * 60_000 }).reason, 'GRANT_REPLAY')
    assert.equal(consumeChannelGrant(root, issue('pc', 'x21a', 1, { leaseExpiresAt: T0 + 55 * 60_000 }), { ...opts(T0 + 60_000), maxLeaseMs: 60 * 60_000 }).reason, 'STALE_GRANT')
    assert.equal(consumeChannelGrant(root, issue('pc', 'x21a', 1, { leaseExpiresAt: T0 + 40 * 60_000, renewal: true }), { ...opts(T0 + 60_000), maxLeaseMs: 60 * 60_000 }).reason, 'RENEWAL_NOT_EXTENDED')
    // 换签发者续租（平板为手机续一段主机签发的授权）：拒绝
    assert.equal(consumeChannelGrant(root, issue('tb132fu', 'x21a', 1, { leaseExpiresAt: T0 + 55 * 60_000, renewal: true }), { ...opts(T0 + 60_000), publicKeyPem: keys.tb132fu.publicKey, maxLeaseMs: 60 * 60_000 }).reason, 'RENEWAL_ISSUER_MISMATCH')
  } finally { rmSync(root, { recursive: true, force: true }) }
}

console.log('PASS wechat standby list (phone first, tablet optional), signed grant binding, deployment required, no self-grant, replay/stale denial, renewal extend/replay/issuer rules, lease expiry, pc→phone→tablet→phone→pc chain, QQ isolation, arbiter-signed tablet takeover')
