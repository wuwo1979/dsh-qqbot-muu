import assert from 'node:assert/strict'
import {queueFollowup,flushQueuedFollowup,pendingQueueSize,resetQueuedFollowups} from '../dist/features/queued-followup.js'
import * as recovery from '../dist/features/catchup.js'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const dataRoot=mkdtempSync(join(tmpdir(),'qq-busy-'))
const sent=[],key='busy',agent={followup(m){sent.push(m.content[0].text)}}
const record={agent,sessionId:key,turnActive:true,replyTarget:{scope:'c2c',targetId:'test',msgId:'active'}}
const base={dataRoot,appId:'test',scope:'c2c',peerId:'test',senderId:'test'}
const now=Date.now
let time=now()
Date.now=()=>time
const enqueue=(i,opts={})=>{
 const text='问题'+i+'X'.repeat(2190)+'结尾'+i
 const id='in'+i
 recovery.trackInbound({...base,id,text})
 queueFollowup({agent,key,record,text,replyTarget:{scope:'c2c',targetId:'test',msgId:id},makeMessage:x=>x,windowMs:5000,...opts})
}
try {
 for(let i=1;i<=4;i++){
   enqueue(i)
   time+=91000
   await flushQueuedFollowup(key)
 }
 assert.equal(sent.length,0,'忙碌期间四次超时不得强塞宿主')
 assert.equal(record.replyTarget.msgId,'active')
 assert.equal(pendingQueueSize(key),4)
 record.turnActive=false
 await flushQueuedFollowup(key)
 assert.equal(sent.length,1)
 for(let i=1;i<=4;i++) assert.ok(sent[0].includes('结尾'+i))
 assert.ok(sent[0].length<=8000)
 const ids=record.replyTarget[recovery.mergedMessages]
 assert.deepEqual(ids,['in1','in2','in3','in4'])
 recovery.confirmReply({...base,id:'in4',mergedIds:ids})
 time+=121000
 const injected=[]
 await recovery.catchupUnrepliedMessages({...base,manager:{injectToPeer(...args){injected.push(args);return true}}})
 assert.equal(injected.length,0,'合并回复确认后不得重复补答')
 record.turnActive=false
 enqueue(5,{makeMessage(m){record.turnActive=true;return m}})
 await flushQueuedFollowup(key)
 assert.equal(sent.length,1)
 assert.equal(pendingQueueSize(key),1)
 record.turnActive=false
 enqueue(6)
 await flushQueuedFollowup(key)
 assert.equal(sent.length,2)
 assert.ok(sent[1].includes('问题5') && sent[1].includes('问题6'))
 console.log('PASS busy deadlines, one host turn, bounded merge, ACK and construction race')
}finally{Date.now=now;resetQueuedFollowups();rmSync(dataRoot,{recursive:true,force:true})}
