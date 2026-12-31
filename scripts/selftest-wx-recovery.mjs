import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=mkdtempSync(join(tmpdir(),'wx-recovery-'))
process.env.QQBOT_REPO_ROOT=fileURLToPath(new URL('..',import.meta.url))
process.env.DSH_HOME=process.env.QQBOT_MEMORY_DATA_ROOT=root
mkdirSync(join(root,'.qqbot'))
globalThis.fetch=async()=>{throw Error('network disabled')}
const {WechatChannel}=await import('../dsh-wechat-muu/index.mjs')
let written=0,sends=0,account='synthetic',page,fail=true
const c=Object.assign(Object.create(WechatChannel.prototype),{
  status:{replied:0},stateDir:root,cfg:{maxChunk:500},cursor:{lastSeq:7},
  accountInfo:()=>({id:account}),pushLog(){},async recordOutbound(){written++},
  parseOutgoing:text=>[{type:'text',text}],async sendTextWithRetry(){sends++;return !fail},
  async refreshWatch(){},async saveDirectorySnapshot(){},async http(){return page}
})
const send=()=>c.sendTo('test','测试同一段待核对的正文')
assert.equal(await send(),false)
assert.equal(await send(),false,'未确认不得伪造成功')
assert.equal(written,0)
assert.equal(sends,1)
fail=false
account='different'
assert.equal(await send(),true)
assert.equal(sends,2)
page={ok:false,status:503}
await assert.rejects(c.pollOnce())
page={ok:true,json:[{seq:8},{seq:9},{seq:10}]}
const seen=[]
c.handleEvent=async e=>{if(e.seq===9)throw Error('busy');seen.push(e.seq)}
await assert.rejects(c.pollOnce())
assert.deepEqual(seen,[8])
assert.equal(c.cursor.lastSeq,8)
writeFileSync(join(root,'.dsh-pair-required'),'{}')
assert.equal(c.canSendNow(),true,'QQ 接管标记不应阻断微信渠道')
// 微信自己的渠道业务权交给副机时，电脑侧必须被拦住（与 QQ 标记无关）。
writeFileSync(join(root,'.qqbot','ha-state.json'),JSON.stringify({schema:1,deployment:'muu',primary:'pc',standby:'x21a',node:'pc',owner:'pc',state:'ACTIVE',pause:'none',epoch:7,leaseExpiresAt:0,channels:{wechat:{owner:'x21a',state:'ACTIVE',epoch:8,leaseExpiresAt:Date.now()+60000,grantId:'wx-grant'}}}))
assert.equal(await c.sendTo('other','无权测试'),false)
assert.equal(sends,2)
console.log('PASS wx recovery')
const {pollAnchor}=await import('../wechat-bridge/util.mjs')
const anchors=new Map()
const snapshot=['one','two','three','four'].map(content=>({sender:'peer',content,type:'text'}))
const anchor=rows=>pollAnchor('test','room',rows,anchors)
const first=anchor(snapshot)
anchors.set(first.key,first.head)
const later=[{sender:'peer',content:'new'},...snapshot]
assert.equal(anchor(later).count,1)
assert.equal(anchor([...later,...snapshot]).count,0)
assert.equal(pollAnchor('other','room',later,anchors).count,0)
assert.equal(anchor([{msgId:'3'}]).gap,true)
assert.equal(anchor(snapshot).count,0)
for(const dir of ['out-pending','out-unknown','out']){
 c.http=async path=>({ok:true,json:path.startsWith('/wx/messages')?{messages:[{t:Date.now(),text:'hello',dir}]}:{raw:[]}})
 assert.equal(await c.hasLandedText('test','hello'),dir==='out')
}
delete c.handleEvent
Object.assign(c,{people:{people:[{}]},personFor:()=>null,isPriority:()=>true,resolveMention:t=>({hit:true,stripped:t}),batches:new Map()})
const events=['test','room@chatroom'].map((convId,i)=>({convId,fromWxid:'test',seq:9+i,channel:'wechat',at:Date.now(),text:'@机器人 测试'+i}))
c.http=async()=>({ok:true,json:events})
await c.pollOnce()
assert.equal(c.batches.size,0)
assert.equal(c.cursor.lastSeq,10)
const {DatabaseSync}=await import('node:sqlite')
const db=new DatabaseSync(join(root,'.qqbot','memory.db'))
const count=()=>db.prepare("SELECT count(*) n FROM chat WHERE dir='in' AND src='wechat'").get().n
assert.equal(count(),2)
c.cursor.lastSeq=8
await c.pollOnce()
assert.equal(count(),2)
const lib=await c.chatStore()
c.chatStore=async()=>({...lib,cs:{recordChat:async()=>false}})
c.http=async()=>({ok:true,json:[{...events[0],seq:11}]})
await assert.rejects(c.pollOnce(),/写入未确认/)
assert.equal(c.cursor.lastSeq,10)
db.close()
console.log('PASS restart anchors, pending receipt, fenced private/group persistence, cursor on failed write')
const queued=[]
const active=Object.assign(Object.create(WechatChannel.prototype),{
  status:{},cfg:{requireMentionInGroup:true,batchWindowMs:5000},stateDir:root,
  people:{people:[{}]},accountInfo:c.accountInfo,personFor:()=>null,isPriority:()=>true,
  canSendNow:()=>true,pushLog(){},speaker:()=>'',_isPriorityWechatPerson:()=>false,
  resolveMention:t=>({hit:t.startsWith('@机器人 '),stripped:t.replace('@机器人 ','')}),
  batches:new Map(),queues:new Map(),noteDropped(){},
  processInbound:async(peer,text,group)=>queued.push([peer,text,group]),
})
for(const [seq,convId,text] of [[21,'friend','私聊需求'],[22,'room@chatroom','群闲聊'],[23,'room@chatroom','@机器人 独立群需求']]){
 const evt={seq,at:Date.now(),channel:'wechat',convId,fromWxid:'friend',msgId:'mock-'+seq,text}
 await active.handleEvent(evt)
 await active.handleEvent(evt)
}
for(const peer of [...active.batches.keys()])await active.flushBatch(peer)
await Promise.all(active.queues.values())
assert.deepEqual(queued,[['friend','私聊需求',false],['room@chatroom','独立群需求',true]])
console.log('PASS private/group routing through batch and queue, mention and duplicate filtering')
// 推送和轮询用不同消息号描述同一条消息：只入库/处理一次，不能双回复。
{
 const dupText='跨来源同内容去重-1230-' + Date.now()
 const base={channel:'wechat',convId:'friend',fromWxid:'friend',msgType:'text',text:dupText,at:Date.now()}
 await active.handleEvent({...base,seq:24,svrid:'901',via:'push'})
 await active.handleEvent({...base,seq:25,msgId:'77',via:'poll'})
 for(const peer of [...active.batches.keys()])await active.flushBatch(peer)
 await Promise.all(active.queues.values())
 assert.equal(queued.filter(x=>String(x[1]).includes(dupText)).length,1)
 const {DatabaseSync:DbDup}=await import('node:sqlite')
 const d=new DbDup(join(root,'.qqbot','memory.db'))
 assert.equal(d.prepare("SELECT count(*) n FROM chat WHERE dir='in' AND text=?").get(dupText).n,1)
 d.close()
}
console.log('PASS cross-source duplicate ingress filtered before persistence')
// 副机独立授权：主机签名的私有凭证文件允许发送；无签名旧格式/缺失/过期/账号或部署不符/身份缺失/全局暂停全部拒绝。
const {generateKeyPairSync,randomBytes}=await import('node:crypto')
const {channelGrantBody,signChannelGrant}=await import('../dist/features/ha-channel-grant.js')
const pcKey=generateKeyPairSync('ed25519',{privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}})
const trustFile=join(root,'trusted-issuers.json')
writeFileSync(trustFile,JSON.stringify({pc:pcKey.publicKey}))
process.env.DSH_WX_GRANT_FILE=join(root,'wx-owner.json')
process.env.DSH_WX_ACCOUNT='acct-1'
process.env.DSH_WX_CONTROL_FILE=join(root,'ha-control.json')
process.env.DSH_WX_TRUST_FILE=trustFile
process.env.DSH_WX_NODE='x21a'
process.env.DSH_HA_DEPLOYMENT='muu'
const signedRecord=(over={})=>{
 const body={...channelGrantBody({grantId:randomBytes(16).toString('hex'),channel:'wechat',account:'acct-1',deployment:'muu',issuer:'pc',target:'x21a',epoch:3,leaseExpiresAt:Date.now()+60000,issuedAt:Date.now()})}
 const grant=signChannelGrant(body,pcKey.privateKey)
 return {schema:1,channel:'wechat',node:'x21a',enabled:true,epoch:3,leaseExpiresAt:grant.leaseExpiresAt,account:'acct-1',issuer:'pc',grantId:grant.grantId,deployment:'muu',signed:true,grant,...over}
}
assert.equal(c.canSendNow(),false,'授权文件缺失必须拒绝')
// 旧式无签名平铺授权文件不再接受（可被任意本地文件伪造）
writeFileSync(join(root,'wx-owner.json'),JSON.stringify({schema:1,channel:'wechat',node:'x21a',enabled:true,epoch:3,leaseExpiresAt:Date.now()+60000,account:'acct-1'}))
assert.equal(c.canSendNow(),false,'无签名旧式授权必须拒绝')
writeFileSync(join(root,'wx-owner.json'),JSON.stringify(signedRecord()))
assert.equal(c.canSendNow(),true,'有效主机签名副机微信授权应放行')
// 过期：签名有效但租约已过
writeFileSync(join(root,'wx-owner.json'),JSON.stringify(signedRecord({leaseExpiresAt:Date.now()-1})))
assert.equal(c.canSendNow(),false,'过期授权必须拒绝')
// 账号不符
writeFileSync(join(root,'wx-owner.json'),JSON.stringify(signedRecord({account:'other'})))
assert.equal(c.canSendNow(),false,'账号不符必须拒绝')
// 部署不符
writeFileSync(join(root,'wx-owner.json'),JSON.stringify(signedRecord({deployment:'stars'})))
assert.equal(c.canSendNow(),false,'部署不符必须拒绝')
// 缺少本机节点身份：不得默认借用手机身份
delete process.env.DSH_WX_NODE
writeFileSync(join(root,'wx-owner.json'),JSON.stringify(signedRecord()))
assert.equal(c.canSendNow(),false,'缺少节点身份必须拒绝')
process.env.DSH_WX_NODE='x21a'
// 凭证被篡改（租约改长）：验签失败
{ const ok=signedRecord(); writeFileSync(join(root,'wx-owner.json'),JSON.stringify({...ok,leaseExpiresAt:ok.leaseExpiresAt+3600000})); assert.equal(c.canSendNow(),false,'篡改租约必须拒绝') }
// 全局暂停
writeFileSync(join(root,'wx-owner.json'),JSON.stringify(signedRecord()))
writeFileSync(join(root,'ha-control.json'),JSON.stringify({schema:1,pause:'pause-all'}))
assert.equal(c.canSendNow(),false,'全局暂停时微信也不得外发')
delete process.env.DSH_WX_GRANT_FILE;delete process.env.DSH_WX_ACCOUNT;delete process.env.DSH_WX_CONTROL_FILE;delete process.env.DSH_WX_TRUST_FILE;delete process.env.DSH_WX_NODE;delete process.env.DSH_HA_DEPLOYMENT
console.log('PASS phone channel grant validation (signed only, expiry, account/deployment/node bindings, tamper, global pause)')
