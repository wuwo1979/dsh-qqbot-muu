import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repoRoot } from './repo-root.mjs'

// A detached extensions folder may be used on single-node installations.
const authority=await import(pathToFileURL(join(repoRoot(),'dist/features/ha-authority.js')).href).catch(()=>null)
const channelGrant=await import(pathToFileURL(join(repoRoot(),'dist/features/ha-channel-grant.js')).href).catch(()=>null)

function pairField(name){
  try { return String(JSON.parse(readFileSync(join(process.cwd(),'phone','pair.json'),'utf8'))?.[name]||'') } catch { return '' }
}
// 节点身份不再默认借用手机 x21a：只认显式环境变量或本机配对文件。
function wxNode(){ return String(process.env.DSH_WX_NODE || process.env.DSH_HA_NODE || pairField('node') || '') }
function wxDeployment(){ return String(process.env.DSH_HA_DEPLOYMENT || pairField('deployment') || '') }

/** 副机微信渠道授权：只认本机私有文件里的有效租约；缺失/过期/暂停/无签发者签名一律拒绝。 */
function assertPhoneWechatGrant(file) {
  if (!existsSync(file)) throw Error('微信业务权未授予本机')
  let g
  try { g = JSON.parse(readFileSync(file, 'utf8')) } catch { throw Error('微信业务权文件不可读') }
  const node = wxNode()
  if (!node) throw Error('微信业务权缺少本机节点身份')
  const target = g?.target || g?.node
  if (!g || g.channel !== 'wechat' || target !== node || g.enabled !== true) throw Error('微信业务权未生效')
  if (g.deployment !== undefined && String(g.deployment || '') !== wxDeployment()) throw Error('微信业务权部署不匹配')
  if (process.env.DSH_WX_ACCOUNT && String(g.account || '') !== String(process.env.DSH_WX_ACCOUNT)) throw Error('微信业务权账号不匹配')
  if (!Number.isSafeInteger(g.leaseExpiresAt) || g.leaseExpiresAt <= Date.now()) throw Error('微信业务权租约已过期')
  if (!Number.isSafeInteger(g.epoch) || g.epoch < 1) throw Error('微信业务权代次无效')
  if (!g.issuer || g.issuer === node || !(g.grantId || g.id)) throw Error('微信业务权缺少合法签发来源')
  if (g.grant && !g.signed) throw Error('微信业务权凭证未签名')
  if (g.grant) {
    if (!channelGrant) throw Error('微信业务权验签模块不可用')
    let key
    try {
      const trust = JSON.parse(readFileSync(String(process.env.DSH_WX_TRUST_FILE || ''), 'utf8'))
      key = trust?.[g.issuer]
    } catch { key = undefined }
    if (!key) throw Error('微信业务权签发者公钥未登记')
    if (g.grant && (g.grant.leaseExpiresAt !== g.leaseExpiresAt || g.grant.epoch !== g.epoch || g.grant.target !== node || g.grant.account !== g.account || (g.grant.grantId !== g.grantId && g.grantId !== g.id))) throw Error('微信业务权凭证与记录不一致')
    const v = channelGrant.verifyChannelGrant(g.grant, { target: node, channel: 'wechat', account: g.account, epoch: g.epoch, deployment: wxDeployment() || undefined, publicKeyPem: g.issuer !== 'arbiter' ? key : undefined, arbiterPublicKeyPem: g.issuer === 'arbiter' ? key : undefined })
    if (!v.ok) throw Error('微信业务权验签失败：' + v.reason)
  }
  const cf = process.env.DSH_WX_CONTROL_FILE
  if (cf && existsSync(cf)) {
    let c
    try { c = JSON.parse(readFileSync(cf, 'utf8')) } catch { throw Error('微信控制状态不可读') }
    if (c?.pause === 'pause-all') throw Error('全局暂停')
  }
}

export function requireOutbound(root, opts = {}) {
  try {
    const channel = opts && opts.channel
    if (channel === 'wechat') {
      // 副机独立运行：微信授权文件与 QQ 接管文件隔离，QQ 接管不阻断微信。
      const gf = process.env.DSH_WX_GRANT_FILE
      if (gf) { assertPhoneWechatGrant(gf); return }
      if (!authority) throw Error('HA authority unavailable')
      authority.assertChannelCanSend({ dataRoot: root, node: process.env.DSH_HA_NODE || 'pc', deployment: process.env.DSH_HA_DEPLOYMENT, channel: 'wechat' })
      return
    }
    if(!authority) {
      if(process.env.DSH_HA_EPOCH || existsSync(join(root,'.qqbot','ha-state.json')) || existsSync(join(root,'.dsh-pair-required')))
        throw Error('HA authority unavailable')
      return
    }
    // Delegation of QQ never delegates a second platform's account.
    if(process.env.DSH_HA_EPOCH) throw Error('QQ-only standby')
    authority.assertCanSend({dataRoot:root,node:process.env.DSH_HA_NODE||'pc'})
  } catch (e) {
    // 给闸门拒绝打上标记：调用方据此知道请求在真正出网前就被拦下（写请求没有发出），
    // 不能记成 result_unknown / wroteRequest:true。
    const err = e instanceof Error ? e : Error(String(e))
    err.outboundDenied = true
    throw err
  }
}
export function isOutboundDenied(e) {
  return !!(e && e.outboundDenied === true)
}
