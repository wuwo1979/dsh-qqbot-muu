import {mkdtempSync,rmSync,copyFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import * as c from '../dist/features/catchup.js';
import {OutboundBuffer} from '../dist/transport/outbound-buffer.js';
import {queueFollowup,flushQueuedFollowup,resetQueuedFollowups} from '../dist/features/queued-followup.js';
import {extractTurnError} from '../dist/transport/events.js';
import {reviewFinalCopy,StreamingReviewBuffer} from '../dshqqbot/.qqbot-extensions/lib/final-copy.mjs';
import {classifyModelFailure} from '../dist/features/model-recovery.js';
if(process.argv[2]==='race-worker' && process.send){
  process.send('ready');
  const [dataRoot]=await once(process,'message');
  const result=await c.catchupUnrepliedMessages({dataRoot,appId:'race',logger:console,
    manager:{injectToPeer:async()=>{process.send('sent');await new Promise(r=>setTimeout(r,80));return true}}});
  process.send(result);process.disconnect();
}else await main();

async function main(){
const root=mkdtempSync(join(tmpdir(),'recover15-'));
const ctx={dataRoot:root,appId:'test'},target={scope:'c2c',peerId:'peer'};
const add=id=>c.trackInbound({...ctx,...target,id,text:'question '+id,ts:Date.now()-300000});
const calls=[];
const scan=()=>c.catchupUnrepliedMessages({...ctx,manager:{injectToPeer:async(...args)=>{calls.push(args);return true}}});
const pending=()=>c.listPendingReview(ctx);
function check(ok,label){console.log(ok?'PASS':'FAIL',label);if(!ok)process.exitCode=1}
try{
 const core=join(root,'core-review.mjs');
 copyFileSync(new URL('../dist/features/outbound-review.js',import.meta.url),core);
 const minimal=await import(pathToFileURL(core).href);
 const warnings=[];
 const blocked=minimal.reviewFinalCopy('do-not-leak',{logger:{warn:m=>warnings.push(m)}});
 check(blocked.degraded&&warnings.length===1&&!blocked.text.includes('do-not-leak'),'core loads safely without bundled extension');
 add('a');add('b');
 c.discardInbound({...ctx,...target,id:'a'},'duplicate-dispatch');
 await scan();
 const first=pending()[0];
 assert.equal(first.count,2);
 check(!c.resolvePendingReview({...ctx,batch:first.batch,action:'retry'}).ok,'reject versionless operator retry');
 c.confirmReply({...ctx,...target,id:'a'});
 check(pending().some(x=>x.batch===first.batch),'one message receipt cannot acknowledge both');
 add('c');await scan();
 const prev=pending().find(x=>x.batch!==first.batch);
 assert(prev);
 c.resolvePendingReview({...ctx,batch:prev.batch,version:prev.version,action:'retry'});
 await scan();
 check(!c.confirmBatch({...ctx,batch:prev.batch}),'late receipt after manual retry rejected');
 check(classifyModelFailure({status:429}).kind==='rate-limit','structured 429');
 check(classifyModelFailure(extractTurnError({kind:'error',error:{response:{status:429}}})).kind==='rate-limit','turn error preserves HTTP status');
 check(classifyModelFailure({code:'ETIMEDOUT'}).retryable,'socket timeout');
 check(classifyModelFailure('transport error, 4012 tokens').retryable,'token count is not status 401');
 const sent=[];
 const b=new OutboundBuffer({replyTarget:{scope:'c2c',targetId:'peer'}},
   {openStream:()=>({update:async text=>sent.push(text),complete:async()=>{}})},2000,console,true);
 b.append('爸爸，晚安。你俩就');b.append('是夫妻。');await b.flush();
 check(sent.at(-1)?.includes('爸爸，晚安')&&sent.every(t=>!t.includes('就是夫妻')),'real streaming adapter reviews split assertion');
 const split=new StreamingReviewBuffer();
 split.append('你俩就是\n');split.append('夫妻。明天开会。');
 const result=split.finish();
 check(result.rules.includes('REL01')&&result.text.endsWith('明天开会。'),'line break cannot split binding');
 check(reviewFinalCopy('她以后就归你照顾了。').rules.includes('REL04'),'reverse care assignment');
 for(const normal of ['她以前一直由我照顾。','她以后归你照顾吗？','爸爸，晚安。','你俩就是\n夫妻吗？','今天轮到你照顾小猫了。'])
   assert.equal(reviewFinalCopy(normal).text,normal);
 const rec={sessionKey:'case',replyTarget:{scope:'c2c',targetId:'peer'}};
 const queued=[];
 const agent={followup:m=>queued.push(m)};
 const queue=(text,retry)=>queueFollowup({agent,record:rec,key:'case',makeMessage:v=>v,
   text,sourceKind:retry?'catchup':'user',retryCatchup:retry,windowMs:60000});
 const retry=calls.at(-1)[4];
 queue('history',retry);queue('live');await flushQueuedFollowup('case');
 check(queued.length===1&&queued[0].content[0].text==='live'&&!rec.retryCatchup,'live message does not inherit historical ticket');
 rec.turnActive=false;
 const manager={injectToPeer:async(s,p,n,k,retry)=>queue(n,retry)==='queued'};
 await c.catchupUnrepliedMessages({...ctx,manager});
 await flushQueuedFollowup('case');
 assert(rec.retryCatchup?.delivery);
 const ticket=rec.retryCatchup.delivery;
 const accepted=[];
 const response=new OutboundBuffer(rec,{sendMarkdown:async(t,body)=>{
   accepted.push(body);t[c.receiptForBatch]('receipt-id');
 }},2000,console,false);
 response.append('爸爸，晚安。你俩就是夫妻。');await response.flush();
 check(accepted.length===1&&!accepted[0].includes('就是夫妻')&&!pending().some(b=>b.batch===ticket.batch),'queue to static sender with exact receipt');
 check(pending().some(b=>b.batch===first.batch),'unrelated batch remains open');
 add('auth');await scan();const auth=calls.at(-1)[4];
 auth({status:401},{provider:'alpha',model:'a'});
 check(pending().some(b=>b.batch===auth.delivery.batch&&b.state==='manual'),'auth failure visible without automatic retry');
 add('rate');await scan();const rate=calls.at(-1)[4];
 rate({status:429},{provider:'beta',model:'b'});
 const before=calls.length;await scan();check(calls.length===before,'cooldown survives reopening database');
 await c.catchupUnrepliedMessages({...ctx,manager:{injectToPeer:async(...args)=>{calls.push(args);return true}},now:()=>Date.now()+61000});
 check(calls.length===before+1,'rate-limited batch resumes after cooldown');
 c.trackInbound({dataRoot:root,appId:'race',...target,id:'shared',text:'only once',ts:Date.now()-300000});
 const workers=[1,2].map(()=>fork(new URL(import.meta.url),['race-worker'],{windowsHide:true}));
 const reported=[];
 try{
   const done=workers.map(w=>once(w,'exit'));
   const ready=await Promise.all(workers.map(w=>once(w,'message',{signal:AbortSignal.timeout(15000)})));
   assert(ready.every(([m])=>m==='ready'));
   for(const w of workers){w.on('message',m=>reported.push(m));w.send(root)}
   const codes=await Promise.all(done);
   assert(codes.every(([code])=>code===0));
   check(reported.filter(m=>m==='sent').length===1 && reported.filter(m=>m.injected===1).length===1
     && reported.filter(m=>m.injected===0).length===1,'two child processes claim exactly one batch');
 }finally{for(const w of workers)if(w.exitCode===null) w.kill()}
}finally{resetQueuedFollowups();rmSync(root,{recursive:true,force:true})}
}
