import {readFileSync,writeFileSync,renameSync,existsSync,mkdirSync,realpathSync,symlinkSync,unlinkSync} from 'node:fs'
import {resolve,dirname,join} from 'node:path'
import {createHash,createPublicKey,generateKeyPairSync,randomBytes} from 'node:crypto'

import {defaultHaState,loadHaState,saveHaState,isSendAllowed} from '../dist/features/ha-authority.js'
import {verifyChannelGrant,signChannelGrant,channelGrantBody,verifyRenewalDelegation,verifyDelegatedRenewal} from '../dist/features/ha-channel-grant.js'
import {issueCommand,validateCommand,buildAck,verifyAck} from '../dist/features/ha-command.js'
import {verifyHandbackRequest,buildHandbackReceipt,handbackRequestFingerprint} from '../dist/features/ha-handback.js'
import {setTimeout as sleep} from 'node:timers/promises'
import {receiptPage} from './x21a-receipts.mjs'
const read=p=>JSON.parse(readFileSync(p,'utf8'))
const save=(p,x)=>{
  mkdirSync(dirname(p),{recursive:true,mode:0o700})
  writeFileSync(p+'.next',JSON.stringify(x),{mode:0o600})
  renameSync(p+'.next',p)
}
const file=resolve('standby/qq-owner.json')
const wxFile=resolve('standby/wx-owner.json')
export const account=()=>read('standby/settings.json')
export const fingerprint=id=>createHash('sha256').update(String(id)).digest('hex')
export const owner=()=>existsSync(file)?read(file):null
export const wxOwner=()=>existsSync(wxFile)?read(wxFile):null
/** 本机节点身份：手机 X21A 或可选第二微信备用平板 TB132FU（DSH_HA_NODE 优先，其次 phone/pair.json）。
 *  身份缺失返回 ''，绝不默认借用手机 x21a 身份。 */
export function nodeId(){
  const env=String(process.env.DSH_HA_NODE||'').trim()
  if(env)return env
  try{const p=read('phone/pair.json');if(typeof p?.node==='string'&&p.node)return p.node}catch{}
  return ''
}
/** 本机部署 ID：微信业务权与交接凭证必须绑定同一部署。 */
export function deploymentId(){
  const env=String(process.env.DSH_HA_DEPLOYMENT||'').trim()
  if(env)return env
  try{const p=read('phone/pair.json');return typeof p?.deployment==='string'?p.deployment:''}catch{return ''}
}
const nodeKeyFile=()=>resolve('standby/node-ed25519.key')
function nodeSigningKey(){
  const p=nodeKeyFile()
  if(existsSync(p))return readFileSync(p,'utf8')
  const k=generateKeyPairSync('ed25519',{privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}})
  mkdirSync(dirname(p),{recursive:true,mode:0o700})
  writeFileSync(p,k.privateKey,{mode:0o600})
  return k.privateKey
}
export function nodePublicKeyPem(){
  try{return createPublicKey(readFileSync(nodeKeyFile(),'utf8')).export({type:'spki',format:'pem'})}catch{return ''}
}
/** 已登记签发者公钥（PC / 各备用节点 / 独立仲裁），用于设备端验签；缺失即拒绝，不做无签名放行。 */
function trustedIssuerKey(issuer){
  try{
    const m=read('standby/trusted-issuers.json')
    if(m&&typeof m[issuer]==='string'&&m[issuer])return m[issuer]
  }catch{}
  if(issuer==='arbiter'){
    try{const a=read('standby/arbiter.json');if(typeof a?.publicKeyPem==='string')return a.publicKeyPem}catch{}
  }
  return null
}
const grantIdOf=g=>g?.grantId||g?.id
export const leaseValid=(grant,now=Date.now())=>!!grant?.enabled&&Number.isSafeInteger(grant.leaseExpiresAt)&&grant.leaseExpiresAt>now
export const wxLeaseValid=(grant,now=Date.now())=>{const node=nodeId();return !!node&&grant?.channel==='wechat'&&(grant?.node===node||grant?.target===node)&&!!grant?.enabled&&Number.isSafeInteger(grant.epoch)&&grant.epoch>=1&&Number.isSafeInteger(grant.leaseExpiresAt)&&grant.leaseExpiresAt>now}
/** 微信渠道独立接管授权：只接受绑定本机账号、本部署、单调 epoch、有限租约、带签发者签名与唯一编号的授权；与 QQ 凭证互不覆盖。 */
export function enableWx(grant){
  const cfg=account(),prev=wxOwner(),node=nodeId(),dep=deploymentId()
  if(!node)throw Error('node identity missing')
  if(!dep)throw Error('deployment identity missing')
  if(!grant||grant.channel!=='wechat'||grant.target!==node||!grant.issuer||grant.issuer===node||!grant.account||grant.account!==fingerprint(cfg.appId)||typeof grantIdOf(grant)!=='string'||grantIdOf(grant).length<16)throw Error('invalid wechat grant')
  if(grant.deployment!==dep)throw Error('wechat grant deployment mismatch')
  if(!Number.isSafeInteger(grant.epoch)||grant.epoch<1)throw Error('invalid wechat epoch')
  // 断点重试：同一 grantId 已在本机生效时幂等返回（不推进状态、不重复启动消费者）。
  if(prev&&prev.enabled===true&&prev.grantId===grantIdOf(grant)&&prev.epoch===grant.epoch&&prev.target===node)return prev
  if(prev&&Number.isSafeInteger(prev.epoch)&&grant.epoch<=prev.epoch)throw Error('stale wechat grant')
  if(!Number.isSafeInteger(grant.leaseExpiresAt)||grant.leaseExpiresAt<=Date.now()||grant.leaseExpiresAt>Date.now()+1800000)throw Error('invalid wechat lease')
  const v=verifyChannelGrant(grant,{target:node,channel:'wechat',account:grant.account,deployment:dep,epoch:grant.epoch,publicKeyPem:grant.issuer!=='arbiter'?trustedIssuerKey(grant.issuer):undefined,arbiterPublicKeyPem:grant.issuer==='arbiter'?trustedIssuerKey('arbiter'):undefined})
  if(!v.ok)throw Error('wechat grant not verified: '+v.reason)
  if(readControl().pause==='pause-all')throw Error('paused')
  save(wxFile,{schema:1,channel:'wechat',enabled:true,id:grantIdOf(grant),grantId:grantIdOf(grant),issuer:grant.issuer,target:node,node,deployment:dep,epoch:grant.epoch,leaseExpiresAt:grant.leaseExpiresAt,account:grant.account,grant,signed:true,seenGrantIds:[grantIdOf(grant)],grantedAt:new Date().toISOString()})
  return wxOwner()
}
export function disableWx(grant){
  const cur=wxOwner()
  if(!cur||cur.channel!=='wechat'||!cur.enabled||cur.id!==grantIdOf(grant)||cur.epoch!==grant?.epoch)throw Error('stale wechat release')
  save(wxFile,{...cur,enabled:false,releasedAt:new Date().toISOString()})
  return wxOwner()
}
/** 当前持权端主动交接：签发给指定目标（新代次），并原子停发本机；返回凭证与签发者公钥供接收端/主机登记。 */
export function releaseWxForHandoff({target,leaseExpiresAt,now=Date.now()}={}){
  const node=nodeId(),dep=deploymentId(),cur=wxOwner()
  if(!node)throw Error('node identity missing')
  if(!dep)throw Error('deployment identity missing')
  if(!wxLeaseValid(cur,now))throw Error('本机未持有有效微信业务权，无法交接')
  if(typeof target!=='string'||!target||target===node)throw Error('交接目标无效（禁止自授）')
  if(!Number.isSafeInteger(leaseExpiresAt)||leaseExpiresAt<=now||leaseExpiresAt>now+1800000)throw Error('invalid wechat lease')
  const body=channelGrantBody({grantId:randomBytes(16).toString('hex'),channel:'wechat',account:cur.account,deployment:dep,issuer:node,target,epoch:cur.epoch+1,leaseExpiresAt,issuedAt:now})
  const grant=signChannelGrant(body,nodeSigningKey())
  const id=randomBytes(8).toString('hex')
  save(wxFile,{...cur,enabled:false,releasedAt:new Date(now).toISOString(),handoff:{id,from:node,target,epoch:grant.epoch,leaseExpiresAt:grant.leaseExpiresAt,grantId:grant.grantId,grant,at:new Date(now).toISOString()}})
  return {grant,issuerPublicKey:nodePublicKeyPem()}
}
/** 当前持权端已签发、等待目标确认的交接凭证（供主机在响应丢失后回读，不重复签发）。 */
export function pendingWxHandoff(){
  const cur=wxOwner()
  return cur?.enabled===false&&cur.handoff?cur.handoff:null
}
/** 接收原签发者的离线续租委托书：只认已登记签发者公钥、绑定本机/当前账号/部署/当前代次且尚未过期的委托。 */
export function submitWxDelegation(delegation,{now=Date.now()}={}){
  const node=nodeId(),dep=deploymentId(),cur=wxOwner()
  if(!node)throw Error('node identity missing')
  if(!dep)throw Error('deployment identity missing')
  if(!cur||!cur.enabled||!wxLeaseValid(cur,now))throw Error('本机当前没有可委托续租的微信业务权')
  const localAccount=fingerprint(account().appId)
  if(cur.account&&cur.account!==localAccount)throw Error('本机当前授权账号与本机绑定账号不一致')
  const v=verifyRenewalDelegation(delegation,{issuerPublicKeyPem:cur.issuer!=='arbiter'?trustedIssuerKey(cur.issuer):undefined,target:node,account:localAccount,deployment:dep,epoch:cur.epoch,now})
  if(!v.ok)throw Error('wechat delegation not verified: '+v.reason)
  if(delegation.issuer!==cur.issuer)throw Error('wechat delegation issuer mismatch')
  save(wxFile,{...cur,delegation,signed:true})
  return {ok:true,delegation:v.delegation}
}
/** 原签发者离线时的委托续租：本机用设备密钥按委托书签发同代次、更长租约（不超过委托截止时间）的续租凭证。 */
export function signDelegatedRenewal({leaseExpiresAt,now=Date.now()}={}){
  const node=nodeId(),dep=deploymentId(),cur=wxOwner()
  if(!node)throw Error('node identity missing')
  if(!dep)throw Error('deployment identity missing')
  if(!cur||!cur.enabled||!wxLeaseValid(cur,now))throw Error('本机当前没有可委托续租的微信业务权')
  const d=cur.delegation
  const dv=verifyRenewalDelegation(d,{issuerPublicKeyPem:cur.issuer!=='arbiter'?trustedIssuerKey(cur.issuer):undefined,target:node,account:cur.account,deployment:dep,epoch:cur.epoch,now})
  if(!dv.ok)throw Error('wechat delegation not valid: '+dv.reason)
  if(!Number.isSafeInteger(leaseExpiresAt)||leaseExpiresAt<=(cur.leaseExpiresAt||0)||leaseExpiresAt>now+1800000)throw Error('invalid wechat renewal lease')
  if(leaseExpiresAt>d.validUntil)throw Error('lease exceeds delegation')
  const body=channelGrantBody({grantId:randomBytes(16).toString('hex'),channel:'wechat',account:cur.account,deployment:dep,issuer:cur.issuer,target:node,epoch:cur.epoch,leaseExpiresAt,issuedAt:now,renewal:true})
  const grant=signChannelGrant({...body,delegation:d},nodeSigningKey())
  return grant
}
/** 合法续租/重新授权：同一签发者、同一代次、标记 renewal=true 的新凭证延长租约；旧 grantId 不可重放。
 *  账号以本机绑定账号（settings.appId 指纹）与现有授权的账号双重校验，不把待验凭证里的 account 当作预期值。 */
export function renewWx(grant,{now=Date.now()}={}){
  const node=nodeId(),dep=deploymentId(),cur=wxOwner()
  if(!node)throw Error('node identity missing')
  if(!dep)throw Error('deployment identity missing')
  if(!cur||!cur.enabled||!wxLeaseValid(cur,now))throw Error('本机当前没有可续租的微信业务权')
  const localAccount=fingerprint(account().appId)
  if(cur.account&&cur.account!==localAccount)throw Error('本机当前授权账号与本机绑定账号不一致')
  if(!grant||grant.renewal!==true||grant.channel!=='wechat'||grant.target!==node||grant.issuer!==cur.issuer||grant.epoch!==cur.epoch||grant.deployment!==dep)throw Error('invalid wechat renewal')
  const delegated=grant.delegation!==undefined
  if(typeof grant.account!=='string'||grant.account!==localAccount||grant.account!==cur.account)throw Error('wechat renewal account mismatch')
  // 确认丢失后的重试：同一 grantId、同一租约已生效则幂等返回，不记作重放。
  if(grantIdOf(grant)===cur.grantId&&grant.leaseExpiresAt===cur.leaseExpiresAt&&grant.issuer===cur.issuer){return cur}
  const seen=Array.isArray(cur.seenGrantIds)?cur.seenGrantIds:[cur.grantId].filter(Boolean)
  if(seen.includes(grantIdOf(grant)))throw Error('wechat renewal replay')
  if(!Number.isSafeInteger(grant.leaseExpiresAt)||grant.leaseExpiresAt<=(cur.leaseExpiresAt||0)||grant.leaseExpiresAt>now+1800000)throw Error('invalid wechat renewal lease')
  let v
  if(delegated){
    // 原签发者离线时的委托续租：委托书必须由原签发者签名且绑定本机/账号/部署/代次，租约不超过委托截止时间；续租凭证由本机设备密钥签名。
    v=verifyDelegatedRenewal(grant,{target:node,channel:'wechat',account:localAccount,deployment:dep,epoch:grant.epoch,now,
      issuerPublicKeyPem:cur.issuer!=='arbiter'?trustedIssuerKey(cur.issuer):undefined,
      delegatePublicKeyPem:nodePublicKeyPem()})
    if(v.ok&&Number(grant.leaseExpiresAt)>Number(v.grant.delegation.validUntil))v={ok:false,reason:'LEASE_EXCEEDS_DELEGATION'}
  }else{
    v=verifyChannelGrant(grant,{target:node,channel:'wechat',account:localAccount,deployment:dep,epoch:grant.epoch,now,publicKeyPem:grant.issuer!=='arbiter'?trustedIssuerKey(grant.issuer):undefined,arbiterPublicKeyPem:grant.issuer==='arbiter'?trustedIssuerKey('arbiter'):undefined})
  }
  if(!v.ok)throw Error('wechat renewal not verified: '+v.reason)
  save(wxFile,{...cur,id:grantIdOf(grant),grantId:grantIdOf(grant),leaseExpiresAt:grant.leaseExpiresAt,grant,seenGrantIds:[...seen,grantIdOf(grant)],renewedAt:new Date(now).toISOString()})
  return wxOwner()
}
function arbiterWxGrant(grant,prev,now){
  const cfg=account(),acct=fingerprint(cfg.appId),node=nodeId()
  if(!node||!grant||grant.node!==node||grant.account!==acct)throw Error('arbiter wechat binding mismatch')
  if(!Number.isSafeInteger(grant.epoch)||grant.epoch<1)throw Error('invalid arbiter wechat epoch')
  if(!Number.isSafeInteger(grant.leaseExpiresAt)||grant.leaseExpiresAt<=now)throw Error('arbiter wechat lease expired')
  const same=prev?.source==='arbiter'&&prev.enabled===true&&prev.channel==='wechat'&&prev.node===node&&
    prev.account===acct&&prev.arbGrantId===grant.grantId&&Number.isSafeInteger(prev.epoch)&&prev.epoch>=1
  const epoch=same?prev.epoch:Math.max(Number(prev?.epoch)||0,Number(grant.epoch)||0)+1
  return {schema:1,channel:'wechat',enabled:true,node,account:acct,
    id:same?prev.id:('arbwx-'+String(grant.grantId)).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64),
    epoch,leaseExpiresAt:grant.leaseExpiresAt,source:'arbiter',arbGrantId:grant.grantId,arbEpoch:grant.epoch,
    grantedAt:same&&prev.grantedAt?prev.grantedAt:new Date(now).toISOString()}
}
/** 整机接管：副机取得有效仲裁授权时同步获得微信渠道发信权（有限租约，与 QQ 同一授权生命周期）。 */
export function applyArbiterWechat(grant,{now=Date.now()}={}){
  const wg=arbiterWxGrant(grant,wxOwner(),now)
  save(wxFile,wg)
  return wg
}
/** 仲裁授权失效/交还时撤销手机微信发信权，保留 QQ/微信原始授权文件用于回读核对。 */
export function releaseArbiterWechat(reason='arbiter-released',{now=Date.now()}={}){
  const cur=wxOwner()
  if(!cur||cur.channel!=='wechat'||cur.source!=='arbiter')return false
  if(cur.enabled===false&&Number(cur.leaseExpiresAt||0)<=now)return false
  save(wxFile,{...cur,enabled:false,leaseExpiresAt:0,releasedAt:new Date(now).toISOString(),releaseReason:String(reason||'').slice(0,80)})
  return true
}
export function validateTransfer(request,settings,prev){
  if(!settings.disabled||!settings.appSecret||!settings.appId||fingerprint(settings.appId)!==request.account||
    !/^[a-f0-9]{64}$/.test(request.id)||!Number.isSafeInteger(request.epoch)||request.epoch<=0)throw Error('invalid binding')
  if(prev?.enabled||request.epoch<=(prev?.epoch||0))throw Error('stale transfer')
  if(!Number.isSafeInteger(request.leaseExpiresAt)||request.leaseExpiresAt<=Date.now()||request.leaseExpiresAt>Date.now()+1800000)throw Error('invalid lease')
  for(const key of ['priority','priorityPeople']){
    const list=request.care[key]
    if(!Array.isArray(list)||list.some(i=>typeof i!=='string'||!/^(group:)?[a-zA-Z0-9_-]{1,128}$/.test(i)))throw Error('invalid care list')
  }
}
function identity(){
  const pair=read('phone/pair.json')
  if(!pair.deployment || pair.peer!==pair.primary || pair.node===pair.primary || !pair.node) throw Error('bad standby identity')
  return {deployment:pair.deployment,node:pair.node,standby:pair.node,primary:pair.primary,peer:pair.peer}
}
function authority(grant){
  const id=identity(),cfg=account()
  if(cfg.dataRoot!==resolve('standby/dshqqbot') || fingerprint(cfg.appId)!==grant.account) throw Error('wrong binding')
  const s=loadHaState(cfg.dataRoot)
  if(s.deployment!==id.deployment || s.primary!==id.primary || s.node!==id.node || s.standby!==id.node ||
     s.owner!==id.node || s.epoch!==grant.epoch || s.grantId!==grant.id || s.appId!==String(cfg.appId)) throw Error('stale authority')
  return s
}

// ── 暂停/恢复控制状态（独立于交接凭证持久化，副机/主机都能在 standby 状态回读） ──
const controlFile=resolve('standby/ha-control.json')
function defaultControl(){return {schema:1,pause:'none',epoch:-1,owner:'',peer:null,commands:{},order:[],handback:null,updatedAt:''}}
export function readControl(){
  try{
    const c=read(controlFile)
    if(!c||c.schema!==1)return defaultControl()
    return {...defaultControl(),...c,commands:c.commands&&typeof c.commands==='object'?c.commands:{},order:Array.isArray(c.order)?c.order:[]}
  }catch{return defaultControl()}
}
function writeControl(c){save(controlFile,{...c,schema:1,updatedAt:new Date().toISOString()})}
/** 只冻结新受理（已受理的在途任务继续完成），用于交还前的干净排空；不阻断在途/不直接释放许可。 */
export function admissionFreezeFile(){return resolve('standby/dshqqbot/.qqbot/ha-admission-freeze.json')}
export function freezeAdmission(){try{save(admissionFreezeFile(),{at:Date.now(),pid:process.pid})}catch{}}
export function clearAdmissionFreeze(){try{unlinkSync(admissionFreezeFile())}catch{}}
function cmdFp(cmd){return createHash('sha256').update(JSON.stringify(cmd)).digest('hex')}
export function handbackState(){return readControl().handback||null}
export function handbackPending(){const h=readControl().handback;return !!h&&h.phase!=='released'}
export function controlPaused(){const c=readControl();return c.pause==='pause-all'||(!!c.handback&&c.handback.phase!=='released')}

/** 记录主机双工心跳中的 owner/epoch（仅单调前进），供 standby 状态校验暂停/恢复指令的代次与 owner。 */
/** 主机新代已稳定接回后归档旧交还：保留指令去重表，清掉阻塞仲裁的 released 状态；旧代不得重放。 */
export function archiveReleasedHandback(peer, primary){
  const c=readControl(),h=c.handback
  if(!h||h.phase!=='released'||!h.request)return false
  if(!peer||peer.owner!==primary)return false
  if(!Number.isSafeInteger(peer.epoch)||peer.epoch<=Number(h.request.epoch||0))return false
  if(peer.pause==='pause-all'||(peer.gatewayOnlineKnown&&peer.gatewayOnline===false))return false
  c.lastHandback={...h,archivedAt:new Date().toISOString()}
  c.handback=null
  c.commands={};c.order=[]
  writeControl(c)
  clearAdmissionFreeze()
  return true
}
export function observePeerHeartbeat(event,now=Date.now()){
  try{
    const body=typeof event.body==='string'?JSON.parse(event.body):event.body
    if(!body||typeof body.owner!=='string'||!Number.isSafeInteger(body.epoch)||body.epoch<0)return null
    const c=readControl()
    if(!c.peer || body.epoch>c.peer.epoch || (body.epoch===c.peer.epoch && body.owner===c.peer.owner)){
      c.peer={owner:body.owner,epoch:body.epoch,pause:String(body.pause||'none'),gatewayOnline:body.gatewayOnline===true,gatewayOnlineKnown:typeof body.gatewayOnline==='boolean',at:now}
      // 主机心跳已明确恢复且代次不旧时，清掉上次暂停指令残留，避免副机永久卡在 paused。
      if(c.pause==='pause-all'&&c.peer.pause!=='pause-all'&&c.peer.owner===identity().primary&&c.peer.epoch>=c.epoch){
        c.pause='none';c.epoch=c.peer.epoch;c.owner=c.peer.owner
        try{
          const cfg=account(),s=loadHaState(cfg.dataRoot)
          if(s.pause==='pause-all'&&!leaseValid(owner()))saveHaState(cfg.dataRoot,{...s,pause:'none',state:s.state==='FENCED'?'STANDBY':s.state,note:'主机心跳确认已恢复业务'})
        }catch{}
      }
      // 随主机心跳同步本机 standby 的镜像 epoch/owner（不改变本机业务权）。
      const grant=owner()
      if(!leaseValid(grant)){
        const id=identity(),cfg=account()
        try{
          const s=loadHaState(cfg.dataRoot)
          const next={...s,deployment:id.deployment,primary:id.primary,standby:id.node,node:id.node,owner:body.owner,epoch:body.epoch}
          if(Number.isSafeInteger(s.epoch)&&body.epoch>=s.epoch)saveHaState(cfg.dataRoot,next)
          // 若本机正被主机暂停，保持 FENCED；否则 standby 状态。
          const s2=loadHaState(cfg.dataRoot)
          if(s2.pause!=='pause-all'&&s2.state!=='STANDBY'&&s2.state!=='FENCED')saveHaState(cfg.dataRoot,{...s2,state:'STANDBY'})
        }catch{}
      }
    }
    writeControl(c)
    try{archiveReleasedHandback(c.peer,identity().primary)}catch{}
    return readControl().peer
  }catch{return null}
}

function controlContext(now=Date.now()){
  const id=identity(),grant=owner(),c=readControl()
  if(leaseValid(grant,now)){
    try{
      const s=authority(grant)
      return {deployment:id.deployment,primary:id.primary,node:id.node,peer:id.peer,epoch:grant.epoch,owner:id.node,isOwner:true,grant,state:s,control:c}
    }catch{}
  }
  if(c.peer&&typeof c.peer.owner==='string'&&Number.isSafeInteger(c.peer.epoch)){
    return {deployment:id.deployment,primary:id.primary,node:id.node,peer:id.peer,epoch:c.peer.epoch,owner:c.peer.owner,isOwner:false,grant:null,control:c}
  }
  return null
}

function applyPause(cmd,ctx,now){
  const id=identity(),cfg=account(),grant=owner()
  let s
  try{s=leaseValid(grant,now)?authority(grant):loadHaState(cfg.dataRoot)}catch{s=loadHaState(cfg.dataRoot)}
  s={...s,deployment:id.deployment,primary:id.primary,standby:id.node,node:id.node,owner:ctx.owner,epoch:cmd.epoch,
     pause:'pause-all',state:'FENCED',autoTakeover:false,note:'主机要求暂停全部业务'}
  saveHaState(cfg.dataRoot,s)
  const c=readControl()
  c.pause='pause-all';c.epoch=cmd.epoch;c.owner=ctx.owner
  writeControl(c)
  return s
}
function applyResume(cmd,ctx,now){
  const id=identity(),cfg=account(),grant=owner()
  let s,canSend=false,observedOwner=cmd.owner
  if(leaseValid(grant,now)&&grant.epoch===cmd.epoch){
    try{
      s=authority(grant)
      s={...s,pause:'none',note:'主机恢复业务'}
      const base=s
      if(base.owner===id.node&&base.leaseExpiresAt>now&&base.epoch>=1){s={...base,state:'ACTIVE'};canSend=isSendAllowed(s,id.node,now).ok}
      else s={...base,state:'STANDBY'}
      saveHaState(cfg.dataRoot,s)
    }catch{
      s=loadHaState(cfg.dataRoot);s={...s,pause:'none',node:id.node,standby:id.node,primary:id.primary,deployment:id.deployment,owner:cmd.owner,epoch:cmd.epoch,state:'STANDBY'}
      saveHaState(cfg.dataRoot,s)
    }
  }else{
    s=loadHaState(cfg.dataRoot)
    s={...s,deployment:id.deployment,primary:id.primary,standby:id.node,node:id.node,owner:cmd.owner,epoch:cmd.epoch,pause:'none',state:'STANDBY',note:'主机恢复业务（副机保持备用）'}
    saveHaState(cfg.dataRoot,s)
  }
  const c=readControl()
  c.pause='none';c.epoch=cmd.epoch;c.owner=cmd.owner
  writeControl(c)
  clearAdmissionFreeze()
  const back=loadHaState(cfg.dataRoot)
  canSend=isSendAllowed(back,id.node,now).ok
  return {state:back,canSend}
}
function observedOf(now,extra={}){
  const id=identity(),cfg=account()
  let s
  try{s=loadHaState(cfg.dataRoot)}catch{s=null}
  const c=readControl()
  const canSend=s?isSendAllowed(s,id.node,now).ok:false
  return {
    pause:s?.pause||'unknown',state:s?.state||'unknown',owner:s?.owner||'unknown',epoch:s?.epoch??-1,
    canSend,qqEnabled:!!(owner()&&leaseValid(owner(),now)&&canSend),
    qqOnline:extra.qqOnline===true,qqRunning:extra.qqRunning===true,
    readbackOk:!!s&&c.pause===(s.pause||'unknown')&&extra.readbackOk!==false,
    readbackAt:now,
  }
}

function finishAck(cmd,id,observed,opts,stored){
  const ack=buildAck(cmd,id.node,observed,{now:opts.now,accepted:opts.accepted,reason:opts.reason})
  const c=readControl()
  if(opts.accepted){
    c.commands[cmd.commandId]={fp:cmdFp(cmd),ack}
    c.order=[...c.order.filter(x=>x!==cmd.commandId),cmd.commandId].slice(-32)
    for(const k of Object.keys(c.commands))if(!c.order.includes(k))delete c.commands[k]
    writeControl(c)
  }
  return ack||stored
}

/**
 * 处理单条双工事件：
 *  - heartbeat：记录主机 owner/epoch；
 *  - pause/resume：校验 commandId/epoch/owner/目标节点后真实停止/恢复业务并回读，再产生 ACK；
 *  - 重复 commandId：同内容返回缓存 ACK（幂等），内容冲突直接拒绝。
 * hooks: {stopBusiness, startBusiness, getRunning, getQqOnline, stopTimeoutMs}
 */
export async function handlePhoneControl(event,{now=Date.now(),stopBusiness=null,startBusiness=null,getRunning=()=>false,getQqOnline=()=>false,stopTimeoutMs=8000}={}){
  if(!event||typeof event!=='object')return {ack:null,rejected:'bad-event'}
  if(event.kind==='heartbeat'){observePeerHeartbeat(event,now);return {ack:null}}
  if(!['pause','resume'].includes(event.kind))return {ack:null}
  let cmd
  try{cmd=typeof event.body==='string'?JSON.parse(event.body):event.body}catch{return {ack:null,rejected:'bad-command'}}
  if(!cmd||typeof cmd.commandId!=='string'||!['pause','resume'].includes(cmd.kind)||cmd.kind!==event.kind)return {ack:null,rejected:'command-kind-mismatch'}
  const id=identity()
  const c0=readControl()
  const fp=cmdFp(cmd)
  const cached=c0.commands[cmd.commandId]
  if(cached){
    if(cached.fp!==fp)return {ack:null,rejected:'conflicting-command-id'}
    // 旧轮次的 ACK 不得跨 epoch/owner 复用：即使 commandId 相同，也先按当前权威与时间核对。
    const cc=controlContext(now)
    if(!cc || cached.ack?.epoch!==cc.epoch || cached.ack?.owner!==cc.owner || now>Number(cmd.expiresAt))
      return {ack:null,rejected:'stale-command-id'}
    return {ack:cached.ack}
  }
  const ctx=controlContext(now)
  if(!ctx)return {ack:null,rejected:'unknown-authority'}
  if(cmd.kind==='resume'&&handbackPending())return {ack:null,rejected:'handback-in-progress'}
  const v=validateCommand(cmd,ctx,now)
  if(!v.ok)return {ack:null,rejected:v.reason}

  if(cmd.kind==='pause'){
    // 1) 先持久化暂停意图，立即禁发（子进程出站闸门同源读取）；
    applyPause(cmd,ctx,now)
    // 2) 实际停止 QQ/外部业务并等待进程退出；
    let running=false
    try{running=!!getRunning()}catch{running=true}
    if(running&&stopBusiness){
      try{await stopBusiness()}catch{}
      const deadline=now+Math.max(500,Number(stopTimeoutMs)||8000)
      while(Date.now()<deadline){try{running=!!getRunning()}catch{running=true}if(!running)break;await new Promise(r=>setTimeout(r,50))}
    }
    // 3) 回读持久化状态+真实进程状态，只有确实停发才 ACK。
    const back=loadHaState(account().dataRoot)
    const cc=readControl()
    const extra={qqRunning:running,qqOnline:running?true:false,readbackOk:back.pause==='pause-all'&&cc.pause==='pause-all'&&back.state==='FENCED'&&!running}
    let observed=observedOf(Date.now(),extra)
    const canSend=isSendAllowed(back,id.node,now).ok
    const accepted=extra.readbackOk&&!running&&!observed.qqOnline&&!canSend&&observed.pause==='pause-all'&&observed.canSend===false
    const ack=buildAck(cmd,id.node,{...observed,canSend,qqRunning:running,qqOnline:running,readbackOk:extra.readbackOk}, {now,accepted,reason:accepted?'':'QQ_STILL_RUNNING'})
    if(accepted)finishAck(cmd,id,{...observed,canSend,qqRunning:running,qqOnline:running,readbackOk:true},{now,accepted:true})
    return {ack,accepted}
  }
  // resume
  const applied=applyResume(cmd,ctx,now)
  let running=false
  try{running=!!getRunning()}catch{running=false}
  if(applied.canSend&&!running&&startBusiness){try{startBusiness()}catch{}}
  const back=loadHaState(account().dataRoot)
  const cc=readControl()
  let online=false
  try{online=!!getQqOnline()}catch{online=false}
  const observed=observedOf(Date.now(),{qqRunning:running,qqOnline:online,readbackOk:back.pause==='none'&&cc.pause==='none'})
  observed.canSend=applied.canSend
  const ownerSide=cmd.owner===id.node
  const accepted=observed.readbackOk&&observed.pause==='none'&&(ownerSide?(observed.state==='ACTIVE'&&applied.canSend===true):(applied.canSend===false&&observed.state!=='ACTIVE'))
  const ack=buildAck(cmd,id.node,observed,{now,accepted,reason:accepted?'':(ownerSide?'LEASE_NOT_VALID':'STANDBY_UNEXPECTED_SEND')})
  if(accepted)finishAck(cmd,id,observed,{now,accepted:true})
  return {ack,accepted}
}

/** 同步兼容入口：仅更新持久化状态并基于本地文件回读生成 ACK（没有异步停止钩子时，运行中的进程不视作已停）。 */
export function applyControl(event,opts={}){
  if(!event||typeof event!=='object')return null
  if(event.kind==='heartbeat'){observePeerHeartbeat(event,opts.now??Date.now());return null}
  if(!['pause','resume'].includes(event.kind))return null
  let cmd
  try{cmd=typeof event.body==='string'?JSON.parse(event.body):event.body}catch{return null}
  if(!cmd||cmd.kind!==event.kind)return null
  const now=opts.now??Date.now(),id=identity(),c0=readControl(),fp=cmdFp(cmd)
  const cached=c0.commands[cmd.commandId]
  if(cached){
    if(cached.fp!==fp)throw Error('conflicting-command-id')
    const cc=controlContext(now)
    if(!cc||cached.ack?.epoch!==cc.epoch||cached.ack?.owner!==cc.owner||now>Number(cmd.expiresAt))return null
    return cached.ack
  }
  const ctx=controlContext(now)
  if(!ctx)return null
  if(cmd.kind==='resume'&&handbackPending())return null
  const v=validateCommand(cmd,ctx,now)
  if(!v.ok)return null
  if(cmd.kind==='pause'){
    applyPause(cmd,ctx,now)
    const running=!!(opts.getRunning?opts.getRunning():false)
    const back=loadHaState(account().dataRoot),cc=readControl()
    const observed=observedOf(now,{qqRunning:running,qqOnline:running,readbackOk:back.pause==='pause-all'&&cc.pause==='pause-all'&&!running})
    const accepted=observed.readbackOk&&!running&&!observed.canSend
    const ack=buildAck(cmd,id.node,observed,{now,accepted,reason:accepted?'':'QQ_STILL_RUNNING'})
    if(accepted)finishAck(cmd,id,observed,{now,accepted:true})
    return ack
  }
  const applied=applyResume(cmd,ctx,now)
  const back=loadHaState(account().dataRoot),cc=readControl()
  const observed=observedOf(now,{readbackOk:back.pause==='none'&&cc.pause==='none'})
  observed.canSend=applied.canSend
  const ownerSide=cmd.owner===id.node
  const accepted=observed.readbackOk&&observed.pause==='none'&&(ownerSide?(observed.state==='ACTIVE'&&applied.canSend===true):(applied.canSend===false&&observed.state!=='ACTIVE'))
  const ack=buildAck(cmd,id.node,observed,{now,accepted,reason:accepted?'':(ownerSide?'LEASE_NOT_VALID':'STANDBY_UNEXPECTED_SEND')})
  if(accepted)finishAck(cmd,id,observed,{now,accepted:true})
  return ack
}

/** 读取指定指令已缓存的 ACK（用于双工重传时重发，不重复执行）。 */
export function cachedAck(commandId){
  const c=readControl()
  return c.commands?.[commandId]?.ack||null
}

export function enable(request){
  const settings=account()
  validateTransfer(request,settings,owner())
  if(settings.dataRoot!==resolve('standby/dshqqbot'))throw Error('bad data root')
  const id=identity()
  if(request.mode!=='x21a-exclusive')throw Error('invalid takeover mode')
  const prior=loadHaState(settings.dataRoot)
  if(prior.epoch>=request.epoch || prior.pause!=='none' || prior.state==='CONFLICT'||readControl().pause==='pause-all')throw Error('unsafe takeover')
  save(resolve(settings.dataRoot,'.qqbot-extensions/data/group-tiers.json'),request.care)
  // 临时接管必须有租约上限，不能无限期持有正式发信权；续租须由主机/仲裁确认。
  const leaseExpiresAt=request.leaseExpiresAt
  saveHaState(settings.dataRoot,{...defaultHaState(id),owner:id.node,epoch:request.epoch,grantId:request.id,
    state:'ACTIVE',appId:String(settings.appId),leaseExpiresAt})
  save(file,{id:request.id,epoch:request.epoch,enabled:true,account:request.account,leaseExpiresAt})
  const c=readControl()
  if(c.handback&&Number(c.handback.request?.epoch||0)<Number(request.epoch)){
    c.lastHandback={...c.handback,supersededAt:new Date().toISOString()}
    c.handback=null
  }
  c.pause='none';c.epoch=request.epoch;c.owner=id.node
  c.commands={};c.order=[]
  writeControl(c)
  clearAdmissionFreeze()
}
export function renew(grant,leaseExpiresAt){
  const prev=owner()
  if(!leaseValid(prev)||prev.id!==grant.id||prev.account!==grant.account||prev.epoch!==grant.epoch)throw Error('wrong transfer')
  if(!Number.isSafeInteger(leaseExpiresAt)||leaseExpiresAt<=prev.leaseExpiresAt||leaseExpiresAt>Date.now()+1800000)throw Error('invalid lease')
  const s=authority(prev)
  if(!isSendAllowed(s,s.node).ok || s.leaseExpiresAt!==prev.leaseExpiresAt)throw Error('cannot renew fenced grant')
  save(file,{...prev,leaseExpiresAt})
  saveHaState(account().dataRoot,{...s,leaseExpiresAt})
  return owner()
}
export function disable(request){
  const prev=owner()
  if(!prev||request.id!==prev.id||request.account!==prev.account)throw Error('wrong transfer')
  if(prev.epoch!==request.epoch)throw Error('stale release')
  if(!prev.enabled)return
  const s=authority(prev)
  saveHaState(account().dataRoot,{...s,state:'FENCED',leaseExpiresAt:0})
  save(file,{...prev,enabled:false,leaseExpiresAt:0})
  const c=readControl();c.epoch=Math.max(c.epoch??-1,prev.epoch)
  if(c.handback){c.lastHandback={...c.handback,clearedAt:new Date().toISOString()};c.handback=null}
  c.commands={};c.order=[]
  writeControl(c)
  clearAdmissionFreeze()
}

/** 独立仲裁授权落地到副机（不依赖主机接口）。暂停期间拒绝激活。 */
export function applyArbiterGrant(grant,{now=Date.now()}={}){
  const id=identity(),cfg=account()
  const _hb=readControl().handback
  if(_hb && _hb.phase!=='released' && !(Number(grant?.epoch)>Number(_hb.request?.epoch||0)))
    throw Error('handback in progress')
  if(_hb && _hb.phase==='released' && !(Number(grant?.epoch)>Number(_hb.request?.epoch||0)))throw Error('stale arbiter epoch')
  if(!grant||grant.deployment!==id.deployment||fingerprint(cfg.appId)!==grant.account||grant.node!==id.node)throw Error('arbiter grant binding mismatch')
  if(!Number.isSafeInteger(grant.leaseExpiresAt)||grant.leaseExpiresAt<=now||!Number.isSafeInteger(grant.epoch)||grant.epoch<1)throw Error('invalid arbiter lease')
  if(readControl().pause==='pause-all')throw Error('paused by maintainer')
  const prior=loadHaState(cfg.dataRoot)
  const same=grant.epoch===prior.epoch&&grant.grantId===prior.grantId&&prior.owner===id.node
  if(!same&&grant.epoch<=(prior.epoch||0))throw Error('stale arbiter epoch')
  if(!same&&prior.pause!=='none'&&!(prior.pause==='graceful-shutdown'&&prior.state==='HANDING_BACK'&&Number(grant.epoch)>Number(prior.epoch||0)))
    throw Error('prior pause not cleared')
  let policyBound=false
  try{
    const ac=read(resolve('standby/ha-arbiter.json'))
    if(ac?.arbiterPublicKeyPem&&ac?.account){
      save(join(cfg.dataRoot,'.qqbot','ha-arbiter.json'),
        {required:true,arbiterPublicKeyPem:ac.arbiterPublicKeyPem,account:ac.account,deployment:id.deployment,node:id.node})
      policyBound=true
    }
  }catch{/* 无本地仲裁策略文件时由发送闸门 fail-closed */}
  // 整机接管同时授予微信渠道；任何写入失败都在启动 QQ 前拒绝，避免只接管一半业务。
  const wxGrant=applyArbiterWechat(grant,{now})
  saveHaState(cfg.dataRoot,{...defaultHaState(id),owner:id.node,epoch:grant.epoch,grantId:grant.grantId,
    state:'ACTIVE',appId:String(cfg.appId),leaseExpiresAt:grant.leaseExpiresAt,autoTakeover:true,
    channels:{wechat:{owner:id.node,state:'ACTIVE',epoch:wxGrant.epoch,leaseExpiresAt:grant.leaseExpiresAt,
      grantId:wxGrant.id,account:wxGrant.account,source:'arbiter',updatedAt:new Date(now).toISOString()}},
    arbiter:{configured:true,reachable:true,mode:'active',owner:id.node,epoch:grant.epoch,leaseExpiresAt:grant.leaseExpiresAt,
      policyRequired:policyBound,at:new Date(now).toISOString()}})
  save(file,{id:grant.grantId,epoch:grant.epoch,enabled:true,account:grant.account,leaseExpiresAt:grant.leaseExpiresAt,source:'arbiter'})
  const c=readControl();c.pause='none';c.epoch=grant.epoch;c.owner=id.node
  if(c.handback&&(c.handback.phase==='released'||Number(grant.epoch)>Number(c.handback.request?.epoch||0))){
    c.lastHandback={...c.handback,archivedAt:new Date().toISOString()};c.handback=null
  }
  c.commands={};c.order=[]
  writeControl(c)
  clearAdmissionFreeze()
  return loadHaState(cfg.dataRoot)
}
export function applyArbiterRenewal(grant,{now=Date.now()}={}){
  const hb=readControl().handback
  if(hb&&hb.phase!=='draining')throw Error('handback in progress')
  const prev=owner()
  if(!prev?.enabled||prev.source!=='arbiter'||prev.id!==grant.grantId||prev.epoch!==grant.epoch)throw Error('wrong arbiter grant')
  if(!Number.isSafeInteger(grant.leaseExpiresAt)||grant.leaseExpiresAt<=prev.leaseExpiresAt||grant.leaseExpiresAt<=now)throw Error('invalid arbiter renewal')
  const s=authority(prev)
  // 交还排空期间仍允许续租现有授权（发信闸门已由 HANDING_BACK 锁死），避免排空途中租约先过期。
  const draining=!!hb&&hb.phase==='draining'&&s.state==='HANDING_BACK'&&s.owner===s.node
  if((!draining&&!isSendAllowed(s,s.node,now).ok)||s.leaseExpiresAt!==prev.leaseExpiresAt)throw Error('cannot renew fenced arbiter grant')
  save(file,{...prev,leaseExpiresAt:grant.leaseExpiresAt})
  const cur=wxOwner()
  let channels=s.channels
  if(cur?.source==='arbiter'&&cur.enabled===true&&cur.arbGrantId===grant.grantId){
    const wg={...cur,leaseExpiresAt:grant.leaseExpiresAt}
    save(wxFile,wg)
    channels={...(s.channels||{}),wechat:{...(s.channels?.wechat||{}),owner:s.node,state:'ACTIVE',epoch:wg.epoch,
      leaseExpiresAt:grant.leaseExpiresAt,grantId:wg.id,account:wg.account,source:'arbiter',updatedAt:new Date(now).toISOString()}}
  }
  saveHaState(account().dataRoot,{...s,channels,leaseExpiresAt:grant.leaseExpiresAt})
  return owner()
}
export function fenceArbiterGrant(reason='arbiter-unavailable'){
  const prev=owner()
  if(!prev?.enabled)return false
  const cfg=account()
  try{
    const s=loadHaState(cfg.dataRoot)
    const releasedWx=releaseArbiterWechat('arbiter-fenced:'+reason,{now:Date.now()})
    const wxCh=s.channels?.wechat?.source==='arbiter'?{...s.channels.wechat,state:'FENCED',leaseExpiresAt:0,updatedAt:new Date().toISOString()}:s.channels?.wechat
    saveHaState(cfg.dataRoot,{...s,state:'FENCED',leaseExpiresAt:0,
      channels:wxCh?{...(s.channels||{}),wechat:wxCh}:s.channels,
      note:'独立仲裁授权失效：'+reason+(releasedWx?'；微信渠道同步停发':'')})
  }catch{}
  save(file,{...prev,enabled:false,leaseExpiresAt:0})
  return true
}

function arbiterFileConfig(){
  try{return read(resolve('standby/ha-arbiter.json'))}catch{return null}
}
function normalizePhoneWork(w){
  const n=x=>{const v=Number(x);return Number.isFinite(v)&&v>0?Math.floor(v):0}
  // 同时兼容计数型 inFlight 与 ID 列表型 inFlightIds，不能因为空数组把真实在途数抹成 0。
  const inFlight=Math.max(n(w?.inFlight),Array.isArray(w?.inFlightIds)?w.inFlightIds.length:0)
  const pendingWrites=Math.max(n(w?.pendingWrites),n(w?.pending))
  const queued=n(w?.queued)+n(w?.waiting)
  return {inFlight,pendingWrites,queued,unresolvedWrites:n(w?.unresolvedWrites),queueKnown:w?.queueKnown}
}
/**
 * 副机交还前实际工作状态核对（真实账本）：
 *  - 网关队列 active+preparing 视为在途；
 *  - 手机待发/待核对账本 pending 中 waiting/review 视为未决外部写（不得自动重放，留人工核对）；
 *  - 账本存在但读不出来时保守返回 unresolvedWrites>=1，阻止自动 release。
 */
export function phoneWorkState({dataRoot,appId,queue=null}={}){
  const n=x=>{const v=Number(x);return Number.isFinite(v)&&v>0?Math.floor(v):0}
  const inFlight=queue?n(queue.active)+n(queue.preparing):0
  let unresolvedWrites=0
  try{
    if(appId&&dataRoot){
      const key=createHash('sha256').update(String(appId)).digest('hex').slice(0,24)
      const dbPath=join(String(dataRoot),'.qqbot','catchup-'+key+'.sqlite')
      if(existsSync(dbPath)){
        let cursor=0
        for(let page=0;page<64;page++){
          const p=receiptPage(String(dataRoot),String(appId),cursor)
          for(const row of p.rows||[])if(row[1]==='waiting'||row[1]==='review')unresolvedWrites++
          if(!p.more)break
          if(!(p.after>cursor))throw Error('receipt cursor not advancing')
          cursor=p.after
        }
      }
    }
  }catch{unresolvedWrites=Math.max(1,unresolvedWrites)}
  const queueKnown=!!queue&&['active','preparing','pending','waiting'].every(k=>Number.isSafeInteger(queue[k])&&queue[k]>=0)
  return {inFlight,inFlightIds:[],pendingWrites:0,unresolvedWrites,queueKnown,
    queued:queue?n(queue.pending)+n(queue.waiting):0}
}

/** 按主机 handback 请求释放仲裁授权后的本地失权落盘：不删除独占标记/数据库，只写 FENCED 与禁用 old grant。 */
export function finalizeArbiterHandbackRelease(request,{now=Date.now()}={}){
  const cfg=account(),prev=owner()
  if(!request||!Number.isSafeInteger(request.epoch))throw Error('bad handback request')
  if(prev&&(prev.source!=='arbiter'||prev.id!==request.grantId||prev.epoch!==request.epoch))throw Error('handback grant mismatch')
  const s=loadHaState(cfg.dataRoot)
  const releasedWx=releaseArbiterWechat('arbiter-handback',{now})
  const wxCh=s.channels?.wechat?.source==='arbiter'?{...s.channels.wechat,state:'FENCED',leaseExpiresAt:0,updatedAt:new Date(now).toISOString()}:s.channels?.wechat
  saveHaState(cfg.dataRoot,{...s,pause:'none',state:'FENCED',leaseExpiresAt:0,autoTakeover:false,
    channels:wxCh?{...(s.channels||{}),wechat:wxCh}:s.channels,
    note:'已按主机 handback 请求主动释放独立仲裁授权并失权，等待主机新代次领取'+(releasedWx?'；微信渠道同步停发':'')})
  if(prev)save(file,{...prev,enabled:false,leaseExpiresAt:0,handedBackAt:new Date(now).toISOString(),handbackRequestId:request.requestId})
  clearAdmissionFreeze()
  return loadHaState(cfg.dataRoot)
}

/**
 * 副机处理主机交还请求（经双工 handback 事件）：
 *  1) 验签/绑定当前 owner/epoch/grantId/有效期，旧代/伪请求/冲突 requestId 拒绝；
 *  2) 先持久化停止接新业务（HANDING_BACK + graceful-shutdown）并停网关/业务进程；
 *  3) 核对在途任务/未决写必须清零；未决外部写不重放、不自动释放，留人工核对；
 *  4) 主动调用仲裁 release 让出授权，落盘失权并返回绑定同一请求的签名回执。
 * 任何一步失败都保持禁发/HANDING_BACK；同一 requestId 重试幂等返回已缓存回执或继续未完成步骤。
 */
export async function handleHandbackRequest(event,opts={}){
  if(!event||typeof event!=='object'||event.kind!=='handback')return {receipt:null,rejected:'bad-event'}
  let req
  try{req=typeof event.body==='string'?JSON.parse(event.body):event.body}catch{return {receipt:null,rejected:'bad-request'}}
  const clock=typeof opts.now==='function'?opts.now:()=>Number.isFinite(opts.now)?opts.now:Date.now()
  const startedNow=clock()
  const id=identity(),cfg=account()
  const ac=arbiterFileConfig()
  const peerKey=opts.peerPublicKeyPem||ac?.peerPublicKeyPem
  const nodeKey=opts.nodePrivateKeyPem||ac?.privateKeyPem
  if(!peerKey||!nodeKey)return {receipt:null,rejected:'handback-keys-missing'}
  const fp=handbackRequestFingerprint(req)
  if(!fp)return {receipt:null,rejected:'bad-request'}
  const expectBase={deployment:id.deployment,primary:id.primary,standby:id.node,now:startedNow,publicKeyPem:peerKey}
  const c0=readControl(),h0=c0.handback
  let resume=false,replaceDraining=false
  if(h0&&h0.requestId===req?.requestId){
    if(h0.fp!==fp)return {receipt:null,rejected:'conflicting-handback-request-id'}
    if(h0.phase==='released'&&h0.receipt)return {receipt:h0.receipt,accepted:true,cached:true}
    req=h0.request;resume=true
  }else if(h0){
    if(h0.phase==='released'&&h0.request){
      const v=verifyHandbackRequest(req,{...expectBase,epoch:h0.request.epoch,grantId:h0.request.grantId,now:startedNow})
      if(!v.ok)return {receipt:null,rejected:v.reason}
      const old=h0.receipt
      if(!old)return {receipt:null,rejected:'missing-cached-receipt'}
      const receipt=buildHandbackReceipt({request:req,node:id.node,accepted:true,released:true,reason:'',
        observed:{...old.observed,releasedAt:startedNow},now:startedNow,privateKeyPem:nodeKey})
      return {receipt,accepted:true,reused:true}
    }
    // 旧交还请求仍停在 draining 且同一合法授权：允许新的有效请求（旧请求过期后主机重发）替换，避免永久死锁。
    if(h0.phase==='draining'){
      const g=owner()
      if(!g?.enabled||g.source!=='arbiter'||!leaseValid(g,startedNow))return {receipt:null,rejected:'NOT_OWNER'}
      if(req.epoch!==g.epoch||req.grantId!==g.id)return {receipt:null,rejected:'HANDBACK_IN_PROGRESS'}
      let s
      try{s=authority(g)}catch{return {receipt:null,rejected:'STALE_AUTHORITY'}}
      if(s.pause==='pause-all')return {receipt:null,rejected:'PAUSED'}
      const v=verifyHandbackRequest(req,{...expectBase,epoch:s.epoch,grantId:g.id,now:startedNow})
      if(!v.ok)return {receipt:null,rejected:v.reason}
      if(Number(req.issuedAt||0)<Number(h0.request?.issuedAt||0))return {receipt:null,rejected:'STALE_HANDBACK_REQUEST'}
      replaceDraining=true
    }else return {receipt:null,rejected:'HANDBACK_IN_PROGRESS'}
  }
  if(resume){
    // 已开始的请求允许继续完成幂等步骤；签名/绑定必须仍成立，时间按请求原始签发时刻核验。
    const v=verifyHandbackRequest(req,{...expectBase,epoch:req.epoch,grantId:req.grantId,now:req.issuedAt})
    if(!v.ok)return {receipt:null,rejected:v.reason}
  }else if(!replaceDraining){
    const g=owner()
    if(!g?.enabled||g.source!=='arbiter'||!leaseValid(g,startedNow))return {receipt:null,rejected:'NOT_OWNER'}
    if(readControl().pause==='pause-all')return {receipt:null,rejected:'PAUSED'}
    let s
    try{s=authority(g)}catch{return {receipt:null,rejected:'STALE_AUTHORITY'}}
    if(s.state!=='ACTIVE'||s.pause!=='none')return {receipt:null,rejected:'NOT_ACTIVE'}
    const v=verifyHandbackRequest(req,{...expectBase,epoch:s.epoch,grantId:g.id,now:startedNow})
    if(!v.ok)return {receipt:null,rejected:v.reason}
  }

  const requestId=req.requestId,epoch=req.epoch
  let preStopWork=null,preStopReason=''
  // 无论首轮还是同一请求重试，只要尚未通过终止前核对，都在活进程上重新核对队列/在途/未决写；
  // 未清零时绝不杀进程（避免把在途任务变成永远无法清零的死快照）。
  const needPrecheck=!resume||h0?.preStopPassed!==true
  if(needPrecheck){
    try{await opts.freezeAdmission?.()}catch{preStopReason='FREEZE_FAILED'}
    if(!preStopReason){
      let before
      try{before=opts.getWorkState?.()}catch{preStopReason='QUEUE_UNKNOWN'}
      if(before?.queueKnown===false)preStopReason='QUEUE_UNKNOWN'
      else if(before?.inFlight||before?.queued||before?.pendingWrites)preStopReason='IN_FLIGHT'
      else if(before?.unresolvedWrites)preStopReason='UNRESOLVED_WRITES'
      else preStopWork=normalizePhoneWork(before||{})
    }
  }
  // 1) 先持久化「停止接新业务」意图：gateway/发信闸门立即禁发。
  let c=readControl()
  if(!c.handback||c.handback.requestId!==requestId){
    c.handback={requestId,fp,request:req,phase:'draining',startedAt:new Date(startedNow).toISOString(),attempts:1,
      preStopPassed:!preStopReason&&needPrecheck,receipt:null}
  }else{
    c.handback.attempts=(c.handback.attempts||0)+1
    if(!preStopReason&&needPrecheck)c.handback.preStopPassed=true
  }
  writeControl(c)
  if(preStopReason){
    try{
      const g=owner()
      if(g?.enabled&&g.source==='arbiter'&&g.id===req.grantId&&g.epoch===epoch){
        const s=authority(g)
        saveHaState(cfg.dataRoot,{...s,pause:'graceful-shutdown',state:'HANDING_BACK',autoTakeover:false,
          note:'主机请求交还：已冻结新受理，等待在途清零并释放仲裁授权'})
      }
    }catch{}
    const s=loadHaState(cfg.dataRoot)
    let running=false
    try{running=!!opts.getRunning?.()}catch{running=true}
    const observed={state:s.state,pause:s.pause,owner:s.owner,epoch:s.epoch,canSend:false,qqRunning:running,qqOnline:running,
      gatewayStopped:!running,arbiterReleased:false,readbackOk:false,
      inFlight:preStopWork?.inFlight??1,pendingWrites:preStopWork?.pendingWrites??0,unresolvedWrites:preStopWork?.unresolvedWrites??0,releasedAt:clock()}
    let receipt=null
    try{receipt=buildHandbackReceipt({request:req,node:id.node,accepted:false,released:false,reason:preStopReason,observed,now:clock(),privateKeyPem:nodeKey})}catch{}
    const cc=readControl()
    if(cc.handback?.requestId===requestId){cc.handback.phase='draining';cc.handback.lastReason=preStopReason;cc.handback.receipt=receipt;writeControl(cc)}
    return {receipt,accepted:false,rejected:preStopReason}
  }
  try{
    const g=owner()
    if(g?.enabled&&g.source==='arbiter'&&g.id===req.grantId&&g.epoch===epoch){
      const s=authority(g)
      saveHaState(cfg.dataRoot,{...s,pause:'graceful-shutdown',state:'HANDING_BACK',autoTakeover:false,
        note:'主机请求交还：已停止接新业务，等待在途清零并释放仲裁授权'})
    }
  }catch{}
  // 停掉仲裁续租定时器，防止释放后后台又自行 claim。
  try{await opts.stopArbiter?.()}catch{}

  // 2) 实际停止 QQ 网关/业务进程。
  let running=false
  try{running=!!opts.getRunning?.()}catch{running=true}
  if(running&&typeof opts.stopBusiness==='function'){
    try{await opts.stopBusiness()}catch{}
    const deadline=Date.now()+Math.max(200,Number(opts.stopTimeoutMs)||8000)
    while(Date.now()<deadline){try{running=!!opts.getRunning?.()}catch{running=true}if(!running)break;await sleep(50)}
  }
  const readWork=()=>{
    let w
    try{w=normalizePhoneWork(opts.getWorkState?.()||{})}catch{return {inFlight:1,pendingWrites:0,unresolvedWrites:0,queueKnown:false}}
    // 停机后旧进程心跳消失且无最终快照时，若冻结前刚验证过队列已知且全零，允许沿用该冻结前证据。
    if(w.queueKnown===false&&preStopWork&&preStopWork.queueKnown===true&&!running&&
       preStopWork.inFlight===0&&preStopWork.pendingWrites===0&&preStopWork.queued===0&&preStopWork.unresolvedWrites===0)
      return {...preStopWork,queueKnown:true,adopted:true}
    return w
  }
  let work=readWork()
  // 在途/待写任务允许短暂排空；长时间不收敛则拒绝释放并保持停接/禁发。
  if(running||work.queueKnown===false||work.inFlight>0||work.pendingWrites>0||work.queued>0){
    const deadline=Date.now()+Math.max(0,Number(opts.workTimeoutMs)||5000)
    while(Date.now()<deadline){
      try{running=!!opts.getRunning?.()}catch{running=true}
      work=readWork()
      if(!running&&work.queueKnown!==false&&work.inFlight===0&&work.pendingWrites===0&&work.queued===0)break
      await sleep(50)
    }
  }
  let online=false
  try{online=!!opts.getQqOnline?.()}catch{online=false}
  const nowReject=clock()
  const observedOfHandback=(phase,arbiterReleased)=>{const s=loadHaState(cfg.dataRoot);const cc=readControl();const go=owner();const canSend=isSendAllowed(s,id.node,nowReject).ok;return {
    state:s.state,pause:s.pause,owner:s.owner,epoch:s.epoch,canSend,qqRunning:!!running,qqOnline:!!online,
    gatewayStopped:!running&&!online,arbiterReleased:arbiterReleased===true,
    readbackOk:phase==='released'&&s.state==='FENCED'&&!leaseValid(go,nowReject)&&!canSend&&cc.handback?.requestId===requestId,
    inFlight:work.inFlight,pendingWrites:work.pendingWrites,unresolvedWrites:work.unresolvedWrites,releasedAt:nowReject}}
  const reject=async(reason)=>{
    const observed=observedOfHandback('draining',false)
    const receipt=buildHandbackReceipt({request:req,node:id.node,accepted:false,released:false,reason,observed,now:clock(),privateKeyPem:nodeKey})
    const cc=readControl()
    if(cc.handback?.requestId===requestId){cc.handback.phase='draining';cc.handback.lastReason=reason;cc.handback.receipt=receipt;writeControl(cc)}
    return {receipt,accepted:false,rejected:reason}
  }
  if(running)return await reject('QQ_STILL_RUNNING')
  if(online)return await reject('QQ_STILL_ONLINE')
  if(work.queueKnown===false)return await reject('QUEUE_UNKNOWN')
  if(work.inFlight>0||work.pendingWrites>0||work.queued>0)return await reject('IN_FLIGHT')
  if(work.unresolvedWrites>0)return await reject('UNRESOLVED_WRITES')

  // 3) 主动让出仲裁授权（idempotent：同一请求重试时仲裁端已释放也视为成功）。
  c=readControl()
  if(c.handback?.requestId===requestId){c.handback.phase='releasing';writeControl(c)}
  let rel=null
  try{rel=await opts.releaseArbiterGrant?.()}catch(e){rel={ok:false,error:String(e?.message||e)}}
  if(!rel||rel.ok!==true)return await reject('ARBITER_RELEASE_FAILED:'+String(rel?.error||'denied'))
  const released=rel.released===true||(rel.released===false&&rel.alreadyReleased===true)
  if(!released)return await reject('ARBITER_RELEASE_NOT_CONFIRMED')

  // 4) 落盘失权（FENCED/owner disabled/grant文件失效），回读后再签发成功回执。
  const nowDone=clock()
  try{finalizeArbiterHandbackRelease(req,{now:nowDone})}catch(e){return await reject('FINALIZE_FAILED:'+String(e?.message||e))}
  c=readControl()
  if(c.handback?.requestId===requestId){c.handback.phase='released';c.handback.releasedAt=new Date(nowDone).toISOString();writeControl(c)}
  running=false;try{running=!!opts.getRunning?.()}catch{running=true}
  try{online=!!opts.getQqOnline?.()}catch{online=false}
  work=readWork()
  const observed=observedOfHandback('released',true)
  const clean=!running&&!online&&observed.readbackOk&&observed.canSend===false&&work.queueKnown!==false&&work.inFlight===0&&work.pendingWrites===0&&work.queued===0&&work.unresolvedWrites===0
  const receipt=buildHandbackReceipt({request:req,node:id.node,accepted:clean,released:true,reason:clean?'':'RELEASE_READBACK_INCOMPLETE',observed,now:nowDone,privateKeyPem:nodeKey})
  c=readControl()
  if(c.handback?.requestId===requestId){c.handback.receipt=receipt;c.handback.lastReason=receipt.reason||'';writeControl(c)}
  // 释放完成且确认禁用旧授权后，可把手机恢复为「无 QQ 权限的备用 Web」；不得自动再 claim。
  if(clean){try{await opts.restartStandby?.()}catch{}}
  return {receipt,accepted:clean,released:true}
}

/** 副机微信通道：与 QQ 业务权分离，始终把 dsh-wechat-muu 装进备用 profile 并传入独立授权文件路径。 */
function configureWechat(){
  const path=resolve('test-dsh/profiles/web/package.json')
  const pkgDir=resolve('probe/qq/dsh-wechat-muu')
  if(!existsSync(path)||!existsSync(join(pkgDir,'index.mjs')))return {}
  const pkg=read(path),name='dsh-wechat-muu'
  pkg.dsh??={}
  pkg.dsh.profile??={}
  const profile=pkg.dsh.profile
  profile.bundles=Array.isArray(profile.bundles)?profile.bundles:[]
  profile.bundles=profile.bundles.filter(n=>n!==name)
  for(const link of [resolve(dirname(path),'node_modules',name),resolve('probe/dsh/node_modules',name)]){
    mkdirSync(dirname(link),{recursive:true})
    if(!existsSync(link))symlinkSync(pkgDir,link,'dir')
    if(realpathSync(link)!==pkgDir)throw Error('unexpected wechat package')
  }
  const cfg=account()
  const wxStateDir=resolve('standby/dsh-wechat-muu')
  mkdirSync(wxStateDir,{recursive:true,mode:0o700})
  const wxCfg={
    bridgeUrl:'http://127.0.0.1:4711',
    bridgeTokenFile:resolve('probe/qq/secrets/runtime/bridge-token.txt'),
    settingsPath:resolve('standby/settings.json'),
    stateDir:wxStateDir,
    workStatusFile:join(wxStateDir,'work.json'),
    personaNotesFile:join(wxStateDir,'persona-notes.json'),
    contextBudgetChars:1500,
    personFactsLimit:5,
    personaNotesLimit:12,
    recentContextLimit:10,
    catchupEnabled:true,
    pollIntervalMs:2000,
  }
  save(join(pkgDir,'cordis.patch.yml'),[{insert:[{id:'wechat-muu',name,config:wxCfg}]}])
  profile.bundles.push(name)
  pkg.dependencies??={}
  pkg.dependencies[name]='file:'+pkgDir
  save(path,pkg)
  return {
    WECHAT_PHONE_MODE:'1',
    DSH_WX_NODE:nodeId(),
    DSH_HA_NODE:nodeId(),
    DSH_WX_ACCOUNT:fingerprint(cfg.appId),
    DSH_WX_GRANT_FILE:wxFile,
    DSH_WX_TRUST_FILE:resolve('standby/trusted-issuers.json'),
    DSH_WX_CONTROL_FILE:resolve('standby/ha-control.json'),
    QQBOT_REPO_ROOT:resolve('probe/qq'),
    QQBOT_MEMORY_DATA_ROOT:resolve('standby/dshqqbot'),
    WECHAT_CONFIG:resolve('probe/qq/wechat-bridge/config.phone.json'),
  }
}

export function configure(){
  const wxEnv=configureWechat()
  const grant=owner()
  const path=resolve('test-dsh/profiles/web/package.json')
  if(!grant)return wxEnv
  const pkg=read(path),name='dsh-qqbot-muu'
  const profile=pkg.dsh.profile
  profile.bundles=profile.bundles.filter(n=>n!==name)
  if(!leaseValid(grant)||readControl().pause==='pause-all'){delete pkg.dependencies?.[name];save(path,pkg);return wxEnv}
  const cfg=account()
  if(fingerprint(cfg.appId)!==grant.account||cfg.dataRoot!==resolve('standby/dshqqbot'))throw Error('wrong account')
  for(const link of [resolve(dirname(path),'node_modules',name),resolve('probe/dsh/node_modules',name)]){
  if(!existsSync(link))symlinkSync(resolve('probe/qq'),link,'dir')
  if(realpathSync(link)!==resolve('probe/qq'))throw Error('unexpected package')
  }
  const s=authority(grant)
  const draining=readControl().handback?.phase==='draining'
  if(draining){
    if(s.state!=='HANDING_BACK'||s.owner!==s.node||s.epoch!==grant.epoch||s.leaseExpiresAt!==grant.leaseExpiresAt)
      throw Error('inconsistent draining authority')
  }else if(s.pause!=='none'||s.leaseExpiresAt!==grant.leaseExpiresAt || s.state!=='ACTIVE')throw Error('inconsistent authority')
  const config={...cfg,disabled:false,cwd:resolve('workspace'),schedule:{targets:[]},catchup:{enabled:false},
    access:{c2cMode:'care',c2cAllow:[],groupMode:'care',groupAllow:[]},turnConcurrency:1,resourceGuard:true,selfHeal:false}
  if(config.behavior?.debounce?.maxMsgs===0)delete config.behavior.debounce.maxMsgs
  delete config.appId
  delete config.appSecret
  save(resolve('probe/qq/cordis.patch.yml'),[{insert:[{id:'im-qqbot',name,config}]}])
  profile.bundles.push(name)
  pkg.dependencies??={}
  pkg.dependencies[name]='file:'+resolve('probe/qq')
  save(path,pkg)
  return {...wxEnv,DSH_HA_NODE:s.node,DSH_HA_EPOCH:String(s.epoch),DSH_HA_DEPLOYMENT:s.deployment,QQBOT_HA_INBOX:'1',QQBOT_APPID:String(cfg.appId),QQBOT_SECRET:cfg.appSecret}
}
export function gateway(pid,started,now=Date.now()){
  const grant=owner()
  let online=false,why='inactive',authorized=false,enabled=false,heartbeatAt='',queue=null
  try{
    if(leaseValid(grant,now)){
      const s=authority(grant)
      const verdict=isSendAllowed(s,s.node,now)
      const notPaused=s.pause==='none'&&!['FENCED','CONFLICT'].includes(s.state)
      enabled=notPaused&&s.owner===s.node&&s.state==='ACTIVE'&&s.leaseExpiresAt===grant.leaseExpiresAt
      authorized=enabled&&verdict.ok
      let hb=null
      try{hb=read('standby/dshqqbot/.qqbot/gateway-heartbeat.json')}catch{}
      let fresh=false
      if(hb){
        const at=Date.parse(hb.at), age=now-at
        fresh=!!(pid && hb.pid===pid && String(hb.appId)===s.appId && at>=started && age>=0 && age<=15000)
        online=!!fresh && hb.online===true && !hb.stopping
        if(fresh && hb.queue)queue=Object.fromEntries(['active','preparing','pending','waiting'].map(k=>[k,Number(hb.queue[k])||0]))
        heartbeatAt=fresh?hb.at:''
      }
      why=!authorized?(s.pause!=='none'?'paused':'fenced'):(!fresh?'stale':online?'heartbeat':'offline')
    }
  }catch{why='unknown'}
  return {enabled,authorized,epoch:grant?.epoch||0,online,why,heartbeatAt,
    queue,canReceive:authorized && online,leaseExpiresAt:grant?.leaseExpiresAt||0}
}
