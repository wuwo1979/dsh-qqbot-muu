import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {compareReceipts,receiptPage} from './x21a-receipts.mjs'
import {openPair} from '../dist/features/dsh-pair.js'
import {syncPair,exchange} from './x21a-sync.mjs'
import {trackInbound,confirmReply,discardInbound,listPendingReview} from '../dist/features/catchup.js'

const root=mkdtempSync(join(tmpdir(),'qq-return-'))
const config=(node,peer)=>{
  const dir=join(root,node)
  mkdirSync(dir)
  return {node,peer,dir,dataRoot:dir,deployment:'isolated',appId:'mock',primary:'pc',generation:node,peerGeneration:peer,local:node,pin:peer}
}
const a=config('pc','phone'),b=config('phone','pc')
const pc=openPair(a,true),phone=openPair(b,true)
const sync=()=>syncPair(pc,f=>exchange(phone,f))
const msg=(c,id,peerId='test-peer')=>({appId:'mock',dataRoot:c.dir,id:String(id),scope:'c2c',peerId,text:'private message '+id})
const read=c=>{
  const dir=join(c.dir,'.qqbot')
  const db=new DatabaseSync(join(dir,readdirSync(dir).find(f=>f.endsWith('.sqlite'))),{readOnly:true})
  try{return db.prepare('SELECT state,count(*) n FROM pending GROUP BY state ORDER BY state').all().map(r=>[r.state,r.n])}
  finally{db.close()}
}
try{
  await sync()
  pc.handoff()
  await sync()
  assert.throws(()=>pc.activate())
  assert.throws(()=>pc.prepare())
  for(let i=1;i<=40;i++){
    trackInbound(msg(a,i))
    trackInbound(msg(b,i))
    if(i<=35)confirmReply(msg(b,i))
    if(i===36)confirmReply({...msg(b,i),uncertain:true})
    if(i===37)discardInbound(msg(b,i))
  }
  trackInbound(msg(a,1,'another-peer'))
  trackInbound(msg(b,41))
  confirmReply(msg(b,41))
  const audit=()=>compareReceipts(a.dir,a.appId,join(root,'audit.sqlite'),cursor=>receiptPage(b.dir,b.appId,cursor))
  assert.deepEqual(await audit(),{agreed:3,phoneOnly:1,expiredPhoneAck:0,pcOnly:1,conflicting:37,needsReview:4})
  const aged=await compareReceipts(a.dir,a.appId,join(root,'audit.sqlite'),cursor=>{
    const page=receiptPage(b.dir,b.appId,cursor)
    for(const row of page.rows)row[2]=Date.now()-86401000
    return page
  })
  assert.equal(aged.expiredPhoneAck,1)
  assert.equal(aged.phoneOnly,1)
  await assert.rejects(compareReceipts(a.dir,a.appId,join(root,'audit.sqlite'),()=>({account:'other'})))
  const active=phone.activate()
  assert.throws(()=>phone.prepare())
  active.close()
  assert.equal(phone.prepare(),41)
  assert.equal(phone.prepare(),0)
  assert.throws(()=>phone.handoff(),/sync pending/)
  assert.doesNotMatch(JSON.stringify(phone.frame(0)),/test-peer|private message/)
  await assert.rejects(syncPair(pc,f=>{exchange(phone,f);throw Error('offline')}))
  const result=await sync()
  assert.equal(result.ok,true)
  assert.equal(result.recovery.closed,36)
  assert.equal(result.recovery.review,1)
  assert.deepEqual(read(a),[['waiting',41]])
  phone.handoff()
  await sync()
  assert.throws(()=>phone.activate())
  pc.activate().close()
  assert.deepEqual(read(a),[['ack',35],['silent',1],['uncertain',1],['waiting',4]])
  assert.equal(listPendingReview({dataRoot:a.dir,appId:a.appId}).length,1)
  pc.activate().close()
  assert.deepEqual(read(a),[['ack',35],['silent',1],['uncertain',1],['waiting',4]])
  assert.throws(()=>pc.append('qq-outcome','forged'))
  console.log('PASS 41 outcomes, disconnect/retry, scoped receipts, uncertain review, no replay sends')
}finally{
  pc.close();phone.close()
  rmSync(root,{recursive:true,force:true})
}
