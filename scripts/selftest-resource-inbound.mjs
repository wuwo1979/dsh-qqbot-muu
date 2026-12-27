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
Object.defineProperty(process,'constrainedMemory',{value:()=>2**31})
const {handleInbound}=await import('../dist/transport/inbound.js')
const {createOutboundHandler}=await import('../dist/transport/outbound.js')
const {prepareInbound,loadState,budget}=await import('../dist/features/resource-budget.js')
assert.deepEqual(budget,{small:true,turns:1,prep:1,backlog:32})
const logger={info(){},debug(){},warn(){},error(){}}
const started=[]
const records=new Map()
const manager={
 sessions:records,findBySessionId:id=>records.get(id),
 async getOrCreate(scope,peerId,user,replyTarget){
 const record={sessionId:peerId,sessionKey:scope+':'+peerId,scope,peerId,replyTarget,
 agent:{followup(){started.push(peerId)}}}
 records.set(peerId,record)
 return record
 },async ensureChannelTools(){},async ensureChannelContext(){},async ensureGroupRules(){}
}
const config={appId:'test',sessionRotate:false,dataRoot,cwd:dataRoot}
const handle=createOutboundHandler(manager,{},config,logger)
try{
 const jobs=Array.from({length:8},(_,i)=>handleInbound({kind:'c2c',senderId:'p'+i,content:'test'+i,messageId:'m'+i},manager,config,logger))
 const done=Promise.all(jobs)
 for(let i=0;i<8;i++){
   for(let j=0;j<20 && started.length<=i;j++) await tick()
   assert.equal(started.length,i+1)
   assert.equal(loadState().active,1)
   await handle({header:{id:started[i]}},{type:'turn/end',data:{reason:{kind:'completed'}}})
 }
 await done
 assert.equal(loadState().active,0)
 // Occupy preprocessing without creating a model turn. Direct overload must retain eligible text.
 let unblock
 const blocker=new Promise(resolve=>{unblock=resolve})
 const blocks=Array.from({length:33},(_,i)=>prepareInbound('block'+i,()=>blocker))
 try {
  await assert.rejects(handleInbound({kind:'c2c',senderId:'overflow',content:'还记得吗',messageId:'overflow1'},manager,config,logger),{code:'QQBOT_BUSY'})
  await assert.rejects(handleInbound({kind:'c2c',senderId:'overflow',content:'/stop',messageId:'overflow2'},manager,config,logger),{code:'QQBOT_BUSY'})
  const folder=join(dataRoot,'.qqbot')
  const db=new DatabaseSync(join(folder,readdirSync(folder).find(x=>/^catchup-.*sqlite$/.test(x))))
  try {assert.equal(db.prepare("SELECT count(*) AS n FROM pending WHERE peer='overflow' AND state='waiting'").get().n,1)}
  finally{db.close()}
 }finally{unblock();await Promise.all(blocks)}
 console.log('PASS real handleInbound to turn/end x 8, overload text recovery, command excluded')
}finally{handle.dispose();rmSync(dataRoot,{recursive:true,force:true})}
