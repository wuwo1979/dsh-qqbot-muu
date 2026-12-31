import {register} from 'node:module'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import assert from 'node:assert/strict'
const url=src=>'data:text/javascript,'+encodeURIComponent(src)
const fixture=url('export const createUserMessage=x=>x')
register(url("export async function resolve(name,ctx,next){return name==='@deepseek-ai/dsh-llm'?{shortCircuit:true,url:"+JSON.stringify(fixture)+"}:next(name,ctx)}"))
const dataRoot=mkdtempSync(join(tmpdir(),'bot-budget-'))
process.env.DSH_HOME=dataRoot
delete process.env.QQBOT_TURN_CONCURRENCY
import {availableParallelism} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {performance} from 'node:perf_hooks'
import {writeFileSync} from 'node:fs'
const {handleInbound}=await import('../dist/transport/inbound.js')
const {createOutboundHandler}=await import('../dist/transport/outbound.js')
const b=await import('../dist/features/resource-budget.js')
b.setResourceGuardEnabled(true,1)
const {pendingQueueSize,resetQueuedFollowups}=await import('../dist/features/queued-followup.js')
const logger={info(){},warn(){},debug(){},error(){}}
const started=performance.now(),cpu=process.cpuUsage(),tasks=new Map(),records=new Map()
let busy=0, peak=0, maxQueue=0, maxRss=0
const config={appId:'isolated',sessionRotate:false,dataRoot,cwd:dataRoot,catchup:{enabled:false}}
import {mkdirSync} from 'node:fs'
import {assertCanSend} from '../dist/features/ha-authority.js'
import {persistAccepted,inboxPage} from '../dist/features/ha-inbox.js'
const standby=process.argv.includes('--standby'),cwd=process.cwd()
let live,grant,beats=0,busyBeats=0,pulse,stored=0
if(standby){
 process.chdir(dataRoot)
 config.dataRoot=join(dataRoot,'standby/dshqqbot')
 mkdirSync('phone');mkdirSync('standby/dshqqbot/.qqbot',{recursive:true})
 const put=(f,v)=>writeFileSync(f,JSON.stringify(v))
 put('phone/pair.json',{deployment:'sample',node:'x21a',primary:'pc',peer:'pc'})
 put('standby/settings.json',{...config,appSecret:'fixture',disabled:true})
 live=await import('./x21a-live.mjs')
 grant={id:'a'.repeat(64),account:live.fingerprint(config.appId),epoch:2,mode:'x21a-exclusive',leaseExpiresAt:Date.now()+60000,care:{priority:[],priorityPeople:[]}}
 live.enable(grant)
 Object.assign(process.env,{QQBOT_HA_INBOX:'1',DSH_HA_NODE:'x21a',DSH_HA_EPOCH:'2',DSH_HA_DEPLOYMENT:'sample'})
 const born=Date.now()
 pulse=setInterval(()=>{
  put('standby/dshqqbot/.qqbot/gateway-heartbeat.json',{at:new Date(),appId:config.appId,pid:process.pid,online:true})
  assert(live.gateway(process.pid,born).canReceive)
  if(++beats%20===0)live.renew(grant,Date.now()+65000)
  if(busy)busyBeats++
 },50)
}
const manager={sessions:records,findBySessionId:id=>records.get(id),
 async ensureChannelTools(){},async ensureChannelContext(){},async ensureGroupRules(){},
 async getOrCreate(scope,peerId,user,replyTarget){
  const sid=scope+':'+peerId
  if(records.has(sid))return records.get(sid)
  const record={sessionId:sid,sessionKey:sid,scope,peerId,replyTarget,agent:{followup(m){
    const ids=[...new Set(JSON.stringify(m).match(/CASE[0-9]+/g))]
    assert(ids.length)
    if(ids.includes('CASE0'))return Promise.reject(Error('injected rejection'))
    const at=performance.now()
    peak=Math.max(peak,++busy)
    for(const id of ids){
      const t=tasks.get(id);assert.equal(t.state,'waiting')
      Object.assign(t,{state:'running',waitMs:Math.round(at-t.at)})
    }
    setTimeout(async()=>{
      const failed=ids.some(id=>Number(id.slice(4))%37===0)
      if(standby)assertCanSend({node:'x21a',dataRoot:config.dataRoot,appId:config.appId})
      busy--
      await end({header:{id:sid}},{type:'turn/end',data:{reason:{kind:failed?'error':'completed'}}})
      for(const id of ids)Object.assign(tasks.get(id),{state:failed?'failed':ids.length>1?'merged':'completed',runMs:Math.round(performance.now()-at)})
    },ids.includes('CASE1')?200:10)
  }}}
  records.set(sid,record);return record
 }}
const end=createOutboundHandler(manager,{},config,logger)
function sample(){
 const state=b.loadState()
 maxQueue=Math.max(maxQueue,state.pending+[...records.values()].reduce((n,r)=>n+pendingQueueSize(r.queuedFollowupKey),0))
 maxRss=Math.max(maxRss,process.memoryUsage.rss())
}
const timer=setInterval(sample,5)
function send(i){
 const id='CASE'+i
 tasks.set(id,{id,at:performance.now(),state:'waiting'})
 const msg={kind:i%2?'c2c':'group',groupOpenid:'g'+(i%6),senderId:'p'+(i%8),content:id,messageId:'mid'+i}
 if(standby)persistAccepted(config.dataRoot,config.appId,msg)
 return handleInbound(msg,manager,config,logger,{mention:{wasMentioned:true}})
}
try {
 await assert.rejects(send(0),/injected rejection/);tasks.get('CASE0').state='rejected'
 for(let round=0;round<12;round++){
   const jobs=Array.from({length:24},(_,i)=>send(1+round*24+i))
   await Promise.all(jobs)
   const until=Date.now()+8000
   while([...tasks.values()].some(t=>['waiting','running'].includes(t.state)) && Date.now()<until)await sleep(10)
   assert.equal(b.loadState().active,0)
   assert.equal(b.loadState().waiting,0)
   assert(![...tasks.values()].some(t=>['waiting','running'].includes(t.state)))
 }
 const rows=[...tasks.values()]
 if(standby){
  let cursor={}
  for(;;){
    const page=inboxPage(config.dataRoot,grant.account,cursor)
    stored+=page.rows.length
    if(page.done)break
    cursor={generation:page.generation,after:page.rows.at(-1).seq}
  }
  assert.equal(stored,rows.length);assert(busyBeats>0 && beats>=20)
  const db=new DatabaseSync(join(config.dataRoot,'.qqbot','inbox-'+grant.account+'.sqlite'),{readOnly:true})
  const outcomes=db.prepare('SELECT id,state FROM processing JOIN inbox USING(seq)').all()
  db.close()
  assert.equal(outcomes.length,stored)
  for(const r of outcomes){
    const expected=tasks.get(r.id.replace('mid','CASE')).state
    assert.equal(r.state,expected==='failed'?'model_interrupted':expected==='rejected'?'rejected':'model_completed')
  }
  live.disable(grant)
  assert.throws(()=>assertCanSend({node:'x21a',dataRoot:config.dataRoot,appId:config.appId}))
 }
 const report={stored,beats,busyBeats,cpu:availableParallelism(),memoryLimit:process.constrainedMemory(),hardware:b.resourceGuardStatus().hardware,
    peak,maxQueue,maxRss,wallMs:Math.round(performance.now()-started),cpuMicros:process.cpuUsage(cpu),
    waitMax:Math.max(...rows.map(t=>t.waitMs||0)),runMax:Math.max(...rows.map(t=>t.runMs||0)),final:b.loadState(),
    counts:Object.fromEntries(Object.entries(Object.groupBy(rows,t=>t.state)).map(([k,v])=>[k,v.length]))}
 console.log(JSON.stringify(report))
 if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify({report,rows},null,2))
 assert.equal(peak,1)
} finally {clearInterval(pulse);process.chdir(cwd);clearInterval(timer);resetQueuedFollowups();end.dispose();rmSync(dataRoot,{recursive:true,force:true})}
