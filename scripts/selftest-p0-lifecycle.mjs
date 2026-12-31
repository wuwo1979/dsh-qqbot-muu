import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {strict as assert} from 'node:assert'
import * as b from '../dist/features/resource-budget.js'
import {QQBot} from '@tencent-connect/qqbot-nodejs'
import {guardQqClient,assertCanSend,loadHaState,transition,defaultHaState,isSendAllowed} from '../dist/features/ha-authority.js'
const old=process.cwd(), root=mkdtempSync(join(tmpdir(),'p0-candidate-'))
const failures=[]
function check(name,passed){ console.log(passed?'OK':'FAIL',name); if(!passed) failures.push(name) }
try {
 b.setResourceGuardEnabled(true,1)
 const stuck={agent:{followup:()=>new Promise(()=>{})}}
 const active=await b.reserveTurn(stuck,stuck.agent)
 const admission=b.submitTurn(active,{})
 b.releaseTurn(stuck,active)
 check('terminal event unblocks unresolved admission',await Promise.race([admission.then(()=>true),tick().then(()=>false)]))
 for(const mode of ['cancel-ack','busy','failed-cancel','retire']){
   let finish
   const idle=new Promise(r=>{finish=r})
   const r={agent:{followup(){},cancel(){return mode==='failed-cancel'?Promise.reject(Error('fixture')):Promise.resolve()},whenIdle:()=>mode==='busy'?false:idle}}
   const lease=await b.reserveTurn(r,r.agent)
   b.submitTurn(lease,{})
   const next={agent:{}}
   const pending=b.reserveTurn(next,next.agent,true)
   if(mode==='retire') b.retireRecord(r); else b.cancelActiveTurn(r)
   await tick()
   check(mode+' keeps slot',b.loadState().waiting===1)
   finish();b.releaseTurn(r,lease)
   const second=await pending
   check(mode+' advances',!!second); b.releaseTurn(next,second)
 }
 const r={agent:{followup(){},cancel(){}}}
 b.submitTurn(await b.reserveTurn(r,r.agent),{})
 const n={agent:{}}
 const wait=b.reserveTurn(n,n.agent,true)
 b.shedActiveTurns('fixture')
 b.releaseTurn(r)
 const resumed=await wait
 check('direct queue survives pressure',!!resumed); b.releaseTurn(n,resumed)
 process.chdir(root)
 const live=await import('./x21a-live.mjs')
 const dataRoot=join(root,'standby/dshqqbot')
 const dir=join(dataRoot,'.qqbot')
 mkdirSync(dir,{recursive:true})
 const put=(f,v)=>writeFileSync(f,JSON.stringify(v))
 const settings={appId:'test-app',appSecret:'fixture',dataRoot,disabled:true}
 mkdirSync('phone');put('phone/pair.json',{deployment:'sample',node:'x21a',primary:'pc',peer:'pc'})
 put('standby/settings.json',settings)
 const grant={id:'a'.repeat(64),account:live.fingerprint(settings.appId),epoch:2,mode:'x21a-exclusive',leaseExpiresAt:Date.now()+100000,care:{priority:[],priorityPeople:[]}}
 live.enable(grant)
 const node='x21a'
 const allowed=(now)=>{try{return assertCanSend({node,dataRoot,appId:settings.appId,now}).ok}catch{return false}}
 const start=Date.now()-60000
 put(join(dir,'bot-status.json'),{pid:process.pid,at:new Date(start+1),online:true})
 check('stale ready cannot prove QQ online',!live.gateway(process.pid,start).online)
 check('phone grant persisted',loadHaState(dataRoot).owner===node && allowed(Date.now()))
 check('wrong node denied',!isSendAllowed(loadHaState(dataRoot),'pc').ok)
 check('expiry inclusive',!allowed(grant.leaseExpiresAt))
 const sdk=new QQBot({appId:settings.appId,appSecret:'fixture',transport:'websocket'})
 let writes=0
 sdk.apiClient.request=async()=>{writes++;return {}}
 guardQqClient(sdk,{dataRoot,node,appId:settings.appId})
 const request=()=>sdk.apiClient.request('fixture','POST','/fixture',{})
 await request()
 const cmd=(kind,extra={})=>({v:1,commandId:(kind==='pause'?'b':'c').repeat(24),kind,deployment:'sample',primary:'pc',issuer:'pc',owner:'x21a',epoch:2,target:'x21a',issuedAt:Date.now()-1000,expiresAt:Date.now()+60000,...extra})
 const pauseAck=live.applyControl({kind:'pause',body:JSON.stringify(cmd('pause'))})
 check('pause ACK accepted',pauseAck?.accepted===true)
 await assert.rejects(request(),{code:'HA_SEND_DENIED'})
 check('SDK rejects late write',writes===1)
 check('pause stops business',!allowed(Date.now()))
 live.applyControl({kind:'resume',body:JSON.stringify(cmd('resume',{commandId:'d'.repeat(24),epoch:1}))})
 check('stale resume rejected',!allowed(Date.now()))
 const resumeAck=live.applyControl({kind:'resume',body:JSON.stringify(cmd('resume'))})
 check('resume ACK accepted',resumeAck?.accepted===true)
 check('current resume',allowed(Date.now()))
 live.renew(grant,grant.leaseExpiresAt+60000)
 check('renewal',allowed(grant.leaseExpiresAt+100))
 live.disable(grant)
 check('release denies future send',!allowed(Date.now()))
 check('missing state denies standby',!(()=>{try{return assertCanSend({dataRoot:root,node}).ok}catch{return false}})())
 for(const event of ['FENCE','CONFLICT']) {
   const h=transition(defaultHaState(),event)
   assert(!isSendAllowed(h,'pc').ok)
   check(event+' cannot resume',!isSendAllowed(transition(h,'RESUME'),'pc').ok)
   check(event+' cannot grant',!(()=>{try{return transition(h,'TAKEOVER_GRANTED',{releasedByPrimary:true,epoch:5,leaseExpiresAt:Date.now()+6000}).owner==='x21a'}catch{return false}})())
 }
}finally{process.chdir(old);rmSync(root,{recursive:true,force:true})}
assert.deepEqual(failures,[])
