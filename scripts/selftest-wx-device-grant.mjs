// 设备端（手机 X21A / 平板 TB132FU）微信授权接收：只认带签发者签名、绑定本机节点的凭证；禁止自授与旧式无签名凭证。
// 纯隔离：临时目录 + 假账号，不联网、不接触任何真实设备路径。
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const repo = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { signChannelGrant, channelGrantBody } = await import(pathToFileURL(join(repo, 'dist/features/ha-channel-grant.js')).href)
const keys = {}
for (const n of ['pc', 'x21a', 'tb132fu', 'arbiter']) keys[n] = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })

const root = mkdtempSync(join(tmpdir(), 'wx-device-grant-'))
const old = process.cwd()
try {
  mkdirSync(join(root, 'standby'), { recursive: true })
  const appId = 'wxid_fixture_account'
  const account = createHash('sha256').update(appId).digest('hex')
  writeFileSync(join(root, 'standby/settings.json'), JSON.stringify({ appId }))
  writeFileSync(join(root, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey }))
  writeFileSync(join(root, 'standby/ha-control.json'), JSON.stringify({ schema: 1, pause: 'none' }))
  process.chdir(root)
  process.env.DSH_HA_NODE = 'tb132fu'
  process.env.DSH_WX_NODE = 'tb132fu'
  process.env.DSH_WX_ACCOUNT = account
  process.env.DSH_WX_TRUST_FILE = join(root, 'standby/trusted-issuers.json')
  process.env.DSH_WX_CONTROL_FILE = join(root, 'standby/ha-control.json')
  process.env.DSH_WX_GRANT_FILE = join(root, 'standby/wx-owner.json')
  process.env.QQBOT_REPO_ROOT = repo
  const live = await import(pathToFileURL(join(repo, 'scripts/x21a-live.mjs')).href + '?t=' + Date.now())
  const outbound = await import(pathToFileURL(join(repo, 'dshqqbot/.qqbot-extensions/lib/ha-outbound.mjs')).href)
  const { requireOutbound } = outbound

  const lease = () => Date.now() + 20 * 60_000
  const mk = (from, to, epoch, extra = {}) => signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account, deployment: 'muu', issuer: from, target: to, epoch, leaseExpiresAt: lease(), issuedAt: Date.now(), ...extra }), keys[from].privateKey)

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
  // 5) 合法凭证：主机签发给平板，落盘带签名与签发者；出站闸门放行
  const g1 = mk('pc', 'tb132fu', 1)
  const rec = live.enableWx(g1)
  assert.equal(rec.node, 'tb132fu'); assert.equal(rec.issuer, 'pc'); assert.equal(rec.signed, true); assert.equal(rec.grantId, g1.grantId)
  requireOutbound(root, { channel: 'wechat' })
  // 6) 同代次或更低代次再次下发：拒绝
  assert.throws(() => live.enableWx(mk('pc', 'tb132fu', 1)), /stale wechat grant/)
  // 7) 过期租约：拒绝
  assert.throws(() => live.enableWx(signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account, deployment: 'muu', issuer: 'pc', target: 'tb132fu', epoch: 2, leaseExpiresAt: Date.now() - 1, issuedAt: Date.now() - 10 }), keys.pc.privateKey)), /invalid wechat lease/)
  // 8) 签发者未登记公钥：拒绝
  const g2 = mk('x21a', 'tb132fu', 2)
  assert.throws(() => live.enableWx(g2), /not verified: NO_ISSUER_KEY/)
  // 9) 登记手机公钥后，手机→平板交接成功
  writeFileSync(join(root, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey, x21a: keys.x21a.publicKey }))
  const rec2 = live.enableWx(g2)
  assert.equal(rec2.issuer, 'x21a'); assert.equal(rec2.epoch, 2)
  // 10) 释放：错误 epoch 拒绝；正确凭证释放后闸门立即拒绝
  assert.throws(() => live.disableWx({ ...g2, epoch: 1 }), /stale wechat release/)
  const off = live.disableWx(g2)
  assert.equal(off.enabled, false)
  assert.throws(() => requireOutbound(root, { channel: 'wechat' }), /微信业务权未生效/)
  // 11) 仲裁授权路径同样绑定本机节点（平板不再是 x21a 硬编码）
  const arb = live.applyArbiterWechat({ grantId: 'a'.repeat(32), node: 'tb132fu', account, epoch: 3, leaseExpiresAt: lease() })
  assert.equal(arb.node, 'tb132fu'); assert.equal(arb.source, 'arbiter')
  console.log('PASS device grant: legacy flat rejected, self-grant rejected, forged signature rejected, cross-node rejected, signed pc→tablet accepted, stale/expired/untrusted rejected, signed phone→tablet accepted, release revokes outbound, arbiter path node-bound')
} finally {
  process.chdir(old)
  rmSync(root, { recursive: true, force: true })
}
