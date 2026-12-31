import assert from 'node:assert/strict'
import {setImmediate as tick} from 'node:timers/promises'
process.env.QQBOT_TURN_CONCURRENCY='1'
const {queueFollowup,flushQueuedFollowup,resetQueuedFollowups}=await import('../dist/features/queued-followup.js')
const {withDownload,limitsFor,releaseTurn,loadState,reserveTurn,submitTurn,retireRecord,prepareInbound,budget}=await import('../dist/features/resource-budget.js')
for(const [cpu,gb,limit] of [[2,2,1],[16,2,1],[2,32,1],[4,8,2],[16,32,6]])
 assert.equal(limitsFor(cpu,gb*2**30).turns,limit)
assert.equal(limitsFor(2,2**31,'999').turns,1)
const records=Array.from({length:12},(_,i)=>({sessionId:'sid'+i,turnActive:false}))
const started=[]
function enqueue(record,text='burst'){
 const agent=record.agent??={followup(m){started.push({id:record.sessionId,text:m.content[0].text})}}
 queueFollowup({agent,record,key:record.sessionId,text,taskId:'goal-'+record.sessionId,makeMessage:x=>x})
}
for (const r of records) enqueue(r)
try {
 const draining=records.map(r=>flushQueuedFollowup(r.sessionId))
 await tick()
 console.log('concurrent model turns:',started.length)
 assert.equal(started.length,1)
 assert.equal(loadState().waiting,11)
 for(let i=0;i<3;i++)enqueue(records[1],'extra'+i)
 for(const [i,r] of records.entries()){
  assert.equal(started.length,i+1)
  assert.equal(started[i].id,r.sessionId)
  assert.equal(loadState().active,1)
  r.turnActive=false
  releaseTurn(r)
  await tick()
 }
 await Promise.all(draining)
 assert.match(started[1].text,/burst[\s\S]*extra2/)
 const r={agent:{followup(){throw Error('injected')}}}
 const lease=await reserveTurn(r,r.agent)
 assert.throws(()=>submitTurn(lease,{}),/injected/)
 assert.equal(loadState().active,0)
 const first=await reserveTurn(r,r.agent)
 const b={agent:{followup(){}}}
 const next=reserveTurn(b,b.agent)
 retireRecord(b)
 assert.equal(await next,null)
 releaseTurn(r,first)
 const second=await reserveTurn(r,r.agent)
 releaseTurn(r,first)
 assert.equal(loadState().active,1)
 releaseTurn(r,second)
 let active=0,peak=0
 const jobs=Array.from({length:500},(_,i)=>prepareInbound(String(i),async()=>{
  active++;peak=Math.max(active,peak);await tick();active--
 }))
 const results=await Promise.allSettled(jobs)
 assert.equal(peak,1)
 assert.equal(results.filter(x=>x.status==='fulfilled').length,budget.backlog+1)
 assert(results.every(x=>x.status==='fulfilled'||x.reason.code==='QQBOT_BUSY'))
 await tick()
 assert.deepEqual(loadState(),{active:0,waiting:0,pending:0,preparing:0})
 let downloading=0,downloadsPeak=0
 await Promise.all(Array.from({length:24},()=>withDownload(async()=>{
   downloading++;downloadsPeak=Math.max(downloadsPeak,downloading);await tick();downloading--
 })))
 assert.equal(downloadsPeak,1)
 const {prefetchQuoteImages}=await import('../dist/transport/quote-images.js')
 const original=globalThis.fetch
 let cancelled=false,reads=0
 globalThis.fetch=async()=>new Response(new ReadableStream({
   pull(c){reads++;c.enqueue(new Uint8Array(1024*1024))},cancel(){cancelled=true}
 }))
 try{
   assert.equal(await prefetchQuoteImages({attachments:[{url:'https://test.invalid/resource-limit.jpg'}]},'.'),0)
   assert(cancelled && reads<=14)
 }finally{globalThis.fetch=original}
 console.log('PASS: 12 sessions, FIFO, merge, exception, disposal, stale release, 500 inbound requests')
}finally{resetQueuedFollowups()}
