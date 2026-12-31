// 设备端（手机 X21A / 平板 TB132FU）微信授权接收：只认带签发者签名、绑定本机节点与部署的凭证；
// 覆盖禁止自授、旧式无签名凭证、部署缺失/不匹配、身份缺失、续租与主动交接签发。纯隔离：临时目录 + 假账号。
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const repo = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { signChannelGrant, channelGrantBody, verifyChannelGrant } = await import(pathToFileURL(join(repo, 'dist/features/ha-channel-grant.js')).href)
const keys = {}
for (const n of ['pc', 'x21a', 'tb132fu', 'arbiter']) keys[n] = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })

const root = mkdtempSync(join(tmpdir(), 'wx-device-grant-'))
const old = process.cwd()
const savedEnv = { ...process.env }
try {
  mkdirSync(join(root, 'standby'), { recursive: true })
  const appId = 'wxid_fixture_account'
  const account = createHash('sha256').update(appId).digest('hex')
  writeFileSync(join(root, 'standby/settings.json'), JSON.stringify({ appId }))
  writeFileSync(join(root, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }))
  writeFileSync(join(root, 'standby/ha-control.json'), JSON.stringify({ schema: 1, pause: 'none' }))
  process.chdir(root)
  delete process.env.DSH_HA_NODE; delete process.env.DSH_HA_DEPLOYMENT; delete process.env.DSH_WX_NODE
  process.env.DSH_WX_ACCOUNT = account
  process.env.DSH_WX_TRUST_FILE = join(root, 'standby/trusted-issuers.json')
  process.env.DSH_WX_CONTROL_FILE = join(root, 'standby/ha-control.json')
  process.env.DSH_WX_GRANT_FILE = join(root, 'standby/wx-owner.json')
  process.env.QQBOT_REPO_ROOT = repo
  const live = await import(pathToFileURL(join(repo, 'scripts/x21a-live.mjs')).href + '?t=' + Date.now())
  const outbound = await import(pathToFileURL(join(repo, 'dshqqbot/.qqbot-extensions/lib/ha-outbound.mjs')).href)
  const { requireOutbound } = outbound

  const lease = (ms = 20 * 60_000) => Date.now() + ms
  const mk = (from, to, epoch, extra = {}) => signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account, deployment: 'muu', issuer: from, target: to, epoch, leaseExpiresAt: lease(), issuedAt: Date.now(), ...extra }), keys[from].privateKey)
  const asNode = (node, dep = 'muu') => { process.env.DSH_HA_NODE = node; process.env.DSH_WX_NODE = node; if (dep === null) delete process.env.DSH_HA_DEPLOYMENT; else process.env.DSH_HA_DEPLOYMENT = dep }

  // 0) 身份缺失不得默认借手机身份；部署缺失/不匹配一律拒绝
  assert.equal(live.nodeId(), '')
  assert.equal(live.deploymentId(), '')
  assert.throws(() => live.enableWx(mk('pc', 'x21a', 1)), /node identity missing/)
  asNode('tb132fu', null)
  assert.equal(live.nodeId(), 'tb132fu'); assert.equal(live.deploymentId(), '')
  assert.throws(() => live.enableWx(mk('pc', 'tb132fu', 1)), /deployment identity missing/)
  asNode('tb132fu', 'muu')
  assert.throws(() => live.enableWx(mk('pc', 'tb132fu', 1, { deployment: 'stars' })), /deployment mismatch|DEPLOYMENT_MISMATCH/)
  assert.equal(verifyChannelGrant(mk('pc', 'tb132fu', 1), { target: 'tb132fu', channel: 'wechat', account, deployment: 'muu', now: Date.now(), publicKeyPem: keys.pc.publicKey }).ok, true)
  assert.equal(verifyChannelGrant({ ...mk('pc', 'tb132fu', 1), deployment: '' }, { target: 'tb132fu', channel: 'wechat', account, deployment: 'muu', now: Date.now(), publicKeyPem: keys.pc.publicKey }).reason, 'DEPLOYMENT_MISSING')

  // 1) 旧式无签名平铺凭证被拒绝
  assert.throws(() => live.enableWx({ schema: 1, channel: 'wechat', node: 'tb132fu', account, id: randomBytes(16).toString('hex'), epoch: 1, leaseExpiresAt: lease() }), /invalid wechat grant/)
  // 2) 禁止自授权
  assert.throws(() => mk('tb132fu', 'tb132fu', 1), /禁止自授权/)
  // 3) 冒充主机签发（用自己私钥签名）验签失败
  const forgedBody = channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account, deployment: 'muu', issuer: 'pc', target: 'tb132fu', epoch: 1, leaseExpiresAt: lease(), issuedAt: Date.now() })
  const forged = { ...forgedBody, sig: signChannelGrant(forgedBody, keys.tb132fu.privateKey).sig }
  assert.throws(() => live.enableWx(forged), /not verified: BAD_SIGNATURE/)
  // 4) 签给手机的凭证不能在平板上用
  assert.throws(() => live.enableWx(mk('pc', 'x21a', 1)), /invalid wechat grant/)
  // 5) 合法凭证：主机签发给平板，落盘带签名、签发者与部署；出站闸门放行
  const g1 = mk('pc', 'tb132fu', 1)
  const rec = live.enableWx(g1)
  assert.equal(rec.node, 'tb132fu'); assert.equal(rec.issuer, 'pc'); assert.equal(rec.signed, true); assert.equal(rec.grantId, g1.grantId); assert.equal(rec.deployment, 'muu')
  requireOutbound(root, { channel: 'wechat' })
  // 6) 同代次或更低代次再次下发：拒绝
  assert.throws(() => live.enableWx(mk('pc', 'tb132fu', 1)), /stale wechat grant/)
  // 7) 过期租约：拒绝
  assert.throws(() => live.enableWx(signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account, deployment: 'muu', issuer: 'pc', target: 'tb132fu', epoch: 2, leaseExpiresAt: Date.now() - 1, issuedAt: Date.now() - 10 }), keys.pc.privateKey)), /invalid wechat lease/)
  // 8) 签发者未登记公钥：拒绝
  writeFileSync(join(root, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey }))
  const g2 = mk('x21a', 'tb132fu', 2)
  assert.throws(() => live.enableWx(g2), /not verified: NO_ISSUER_KEY/)
  // 9) 登记手机公钥后，手机→平板交接成功
  writeFileSync(join(root, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }))
  const rec2 = live.enableWx(g2)
  assert.equal(rec2.issuer, 'x21a'); assert.equal(rec2.epoch, 2)
  assert.equal(rec2.id, g2.grantId)
  requireOutbound(root, { channel: 'wechat' })

  // 10) 续租：同签发者、同代次、renewal=true、更长租约；重放/非续租同代次/换签发者/未延长一律拒绝
  const renew = (extra = {}) => mk('x21a', 'tb132fu', 2, { renewal: true, ...extra })
  const badRenew = renew(); badRenew.leaseExpiresAt = rec2.leaseExpiresAt - 1000 // 未延长（签名会失效）
  assert.throws(() => live.renewWx(badRenew), /not verified: BAD_SIGNATURE|invalid wechat renewal lease/)
  assert.throws(() => live.renewWx(mk('x21a', 'tb132fu', 2)), /invalid wechat renewal/) // 未标记 renewal
  assert.throws(() => live.renewWx(signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account, deployment: 'muu', issuer: 'pc', target: 'tb132fu', epoch: 2, leaseExpiresAt: lease(25 * 60_000), issuedAt: Date.now(), renewal: true }), keys.pc.privateKey)), /invalid wechat renewal/) // 换签发者
  const r1 = renew({ leaseExpiresAt: lease(25 * 60_000) })
  const renewed = live.renewWx(r1)
  assert.equal(renewed.leaseExpiresAt, r1.leaseExpiresAt); assert.equal(renewed.epoch, 2); assert.equal(renewed.grantId, r1.grantId)
  // 同一 grantId 同租约重试（确认丢失）幂等返回，不改变状态；之后被更新的续租超越，再重放 r1 必须拒绝
  const r1again = live.renewWx(r1); assert.equal(r1again.grantId, r1.grantId); assert.equal(r1again.leaseExpiresAt, r1.leaseExpiresAt)
  const r2 = renew({ leaseExpiresAt: lease(26 * 60_000) })
  const renewed2 = live.renewWx(r2); assert.equal(renewed2.grantId, r2.grantId); assert.equal(renewed2.leaseExpiresAt, r2.leaseExpiresAt)
  assert.throws(() => live.renewWx(r1), /renewal replay/)
  requireOutbound(root, { channel: 'wechat' })

  // 11) 当前持权端（平板）主动交接给手机：签发新代次凭证、本机原子停发；签发者公钥可独立验签
  const { grant: handoff, issuerPublicKey } = live.releaseWxForHandoff({ target: 'x21a', leaseExpiresAt: lease(29 * 60_000) })
  assert.equal(handoff.issuer, 'tb132fu'); assert.equal(handoff.target, 'x21a'); assert.equal(handoff.epoch, 3); assert.equal(handoff.deployment, 'muu')
  assert.equal(live.wxOwner().enabled, false)
  assert.throws(() => requireOutbound(root, { channel: 'wechat' }), /微信业务权未生效/)
  assert.throws(() => live.releaseWxForHandoff({ target: 'x21a', leaseExpiresAt: lease() }), /本机未持有有效微信业务权/)
  assert.equal(verifyChannelGrant(handoff, { target: 'x21a', channel: 'wechat', account, deployment: 'muu', epoch: 3, now: Date.now(), publicKeyPem: issuerPublicKey }).ok, true)
  // 签发给自己的目标被拒绝
  live.enableWx(mk('pc', 'tb132fu', 4))
  assert.throws(() => live.releaseWxForHandoff({ target: 'tb132fu', leaseExpiresAt: lease() }), /禁止自授|交接目标无效/)

  // 12) 释放：错误 epoch 拒绝；正确凭证释放后闸门立即拒绝
  const cur = live.wxOwner()
  assert.throws(() => live.disableWx({ ...cur.grant, epoch: 1 }), /stale wechat release/)
  const off = live.disableWx(cur.grant)
  assert.equal(off.enabled, false)
  assert.throws(() => requireOutbound(root, { channel: 'wechat' }), /微信业务权未生效/)
  // 13) 仲裁授权路径同样绑定本机节点（平板不再是 x21a 硬编码）与部署账号
  const arb = live.applyArbiterWechat({ grantId: 'a'.repeat(32), node: 'tb132fu', account, epoch: 5, leaseExpiresAt: lease() })
  assert.equal(arb.node, 'tb132fu'); assert.equal(arb.source, 'arbiter')
  console.log('PASS device grant: identity/deployment required, legacy flat rejected, self-grant rejected, forged signature rejected, cross-node rejected, signed pc→tablet accepted, stale/expired/untrusted rejected, signed phone→tablet accepted, renewal ok/replay denied, holder handoff issued + local stop, release revokes outbound, arbiter path node-bound')
} finally {
  process.chdir(old)
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  rmSync(root, { recursive: true, force: true })
}
