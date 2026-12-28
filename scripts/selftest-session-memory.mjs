import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync,rmSync,readdirSync,statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promises as dns } from 'node:dns'
import { setImmediate as tick } from 'node:timers/promises'
import { test, after } from 'node:test'

const dir=mkdtempSync(join(tmpdir(),'qqbot-peak-'))
process.env.DSH_HOME=process.env.QQBOT_DSH_HOME=process.env.USERPROFILE=process.env.HOME=dir
after(()=>rmSync(dir,{recursive:true,force:true}))
const stubs={
  '@deepseek-ai/dsh-tools':'export const defineTool=x=>x',
  '@deepseek-ai/dsh-session':'export const SessionId=s=>s',
  '@deepseek-ai/dsh-llm':'export const createUserMessage=x=>x'
}
const hooks=registerHooks({resolve(s,c,n){
  return Object.hasOwn(stubs,s)?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stubs[s])}:n(s,c)
}})
const {SessionManager}=await import('../dist/session/session-manager.js')
hooks.deregister()
const {createOutboundHandler}=await import('../dist/transport/outbound.js')
const {estimateTokens,recentMessagesOf,estimateAgentTokens}=await import('../dist/features/contextless-trim.js')
const {queueFollowup,pendingQueueSize}=await import('../dist/features/queued-followup.js')
const {download}=await import('../dist/transport/attachment.js')
const logger={info(){},debug(){},warn(){},error(){}}
function fixture(){
  const ids=new Map(),handles=[]
  const m=Object.assign(Object.create(SessionManager.prototype),{
    ctx:{get(){}},sessions:new Map(),evictor:{dispose(){}},logger,
    config:{appId:'fixture',dataRoot:dir,cwd:dir,sessionTitleAuto:false,sessionRotate:false},
    modelResolver:{getSessionPreset(){},getEffectiveRoute(){},getSessionCfg(){},setSessionCfg(){},
      getSessionId:k=>ids.get(k),setSessionId(k,v){ids.set(k,v);return true},getResumeRoute(){}},
    agents:{
      get(){},async resume(){throw Error('session not found')},
      async create(opts){
        const agent={cancel(){},ctx:{id:opts.sessionId}}
        const handle={agent,disposed:0,async dispose(){await tick();this.disposed++}}
        handles.push(handle)
        await tick()
        return handle
      }
    },
    getSessionsService:()=>({fork:()=>({events:[]})})
  })
  return {m,ids,handles,open:()=>m.getOrCreate('c2c','p','p',{scope:'c2c',targetId:'p'})}
}

test('concurrent cold opens retain exactly one owned handle',async()=>{
  const {m,handles,open}=fixture()
  const records=await Promise.all(Array.from({length:8},open))
  assert.equal(handles.length,1)
  assert.equal(new Set(records).size,1)
  await m.disposeAll()
  assert.ok(handles.every(h=>h.disposed===1))
})
test('fork detaches old context and finishes disposal before returning',async()=>{
  const {m,handles,open}=fixture()
  const r=await open()
  const old=r.agentCtx=r.agent.ctx
  await m.forkCurrentSession(r.sessionKey,r,null,false)
  assert.notEqual(r.agentCtx,old)
  assert.equal(r.agentCtx,r.agent.ctx)
  assert.equal(handles[0].disposed,1)
  await m.disposeAll()
})
test('failed fork commit retains old session and closes only the candidate',async()=>{
  const {m,handles,open}=fixture()
  const r=await open(),old=r.agent
  m.modelResolver.setSessionId=()=>false
  await assert.rejects(m.forkCurrentSession(r.sessionKey,r,null,false))
  assert.equal(r.agent,old)
  assert.deepEqual(handles.map(x=>x.disposed),[0,1])
  await m.disposeAll()
})
test('managed rotation never creates placeholder agents; stale setup cannot revive after disposal',async()=>{
  const {m,handles,open}=fixture()
  for(let i=0;i<50;i++){
    await open()
    const result=await m.forceRotate('c2c','p')
    assert.ok(result.rotated)
    assert.equal(m.size,0)
    assert.equal(m.opening.size,0)
  }
  assert.equal(handles.length,50)
  assert.ok(handles.every(x=>x.disposed===1))
  const pending=open()
  await tick()
  await m.disposeAll()
  await assert.rejects(pending)
  assert.equal(m.size,0)
  assert.ok(handles.every(x=>x.disposed===1))
})
test('an unfinished tool from the previous session cannot disable watchdog on the next',async()=>{
  process.env.QQBOT_TURN_TIMEOUT_MS='10'
  process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS='10'
  const {m,open}=fixture()
  const handler=createOutboundHandler(m,{},m.config,logger)
  try{
    const rec=await open()
    handler({header:{id:rec.sessionId}},{type:'tool/call',data:{callId:'stale',name:'fixture',arguments:'{}'}})
    await m.forkCurrentSession(rec.sessionKey,rec,null,false)
    rec.turnActive=true
    rec.turnStartedAt=Date.now()-10000
    await new Promise(resolve=>setTimeout(resolve,75))
    assert.equal(rec.turnActive,false)
  }finally{
    handler.dispose()
    await m.disposeAll()
    delete process.env.QQBOT_TURN_TIMEOUT_MS
    delete process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS
  }
})
test('recent messages do not traverse 10000 old nodes or materialize tool results',()=>{
  let reads=0,toolReads=0
  const agent={session:{surface:{nodes:Array.from({length:10001},(_,i)=>i)},eventAt(i){
    reads++
    return i%2 ? {type:'user/message',text:'问题'+i} : {type:'tool/result',toJSON(){toolReads++;return 'payload'}}
  }}}
  assert.deepEqual(recentMessagesOf(agent,2).map(m=>m.text),['问题9997','问题9999'])
  assert.equal(toolReads,0)
  assert.ok(reads<=6)
  assert.ok(estimateAgentTokens(agent)>0)
  assert.equal(estimateTokens('中文ＡＢabcd'),3)
})
test('failed creation publishes no empty record or new SID, and retries are bounded',async()=>{
  const {m,ids,open}=fixture()
  let attempts=0
  m.agents.create=async()=>{if(++attempts>3) throw Error('retry overflow');throw Error('already exists')}
  await assert.rejects(open(),/already exists/)
  assert.equal(attempts,2)
  assert.equal(ids.size,0)
  assert.equal(m.size,0)
  assert.equal(m.opening.size,0)
})
test('pending messages block a manual fork; unload detaches the waiting queue',async()=>{
  const {m,open}=fixture()
  const rec=await open()
  rec.agent.followup=()=>assert.fail('retired agent was called')
  const key=rec.sessionId
  queueFollowup({agent:rec.agent,record:rec,key,text:'pending',windowMs:60000})
  await assert.rejects(m.forkCurrentSession(rec.sessionKey,rec,null,false),/待发/)
  assert.equal(pendingQueueSize(key),1)
  await m.disposeAll()
  assert.equal(pendingQueueSize(key),0)
})
test('single 20 MiB attachment starts writing before end of stream',async()=>{
  const original=dns.resolve4,fetch=globalThis.fetch
  let n=0,streamed=false
  const one=1024*1024,chunk=new Uint8Array(one).fill(7)
  const base=process.memoryUsage().arrayBuffers
  try {
    dns.resolve4=async()=>['192.0.2.1']
    globalThis.fetch=async()=>new Response(new ReadableStream({pull(controller){
      if(n===10) streamed=readdirSync(dir).some(name=>name.includes('.part-')&&statSync(join(dir,name)).size>0)
      if(n++===20) controller.close()
      else controller.enqueue(chunk)
    }}))
    assert.equal(await download('https://fixture.invalid/test',join(dir,'file.bin')),20*one)
    assert.equal(statSync(join(dir,'file.bin')).size,20*one)
    console.log('20 MiB fixture, arrayBuffers delta MiB:',((process.memoryUsage().arrayBuffers-base)/one).toFixed(2))
    assert.ok(streamed,'file still entirely buffered at halfway point')
  } finally {dns.resolve4=original;globalThis.fetch=fetch}
})
