import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root=mkdtempSync(join(tmpdir(),'interview-mobile-'));
process.env.QQBOT_INTERVIEW_REPO_ROOT=root;
const core=await import('../dshqqbot/.qqbot-extensions/lib/interview-core.mjs');
test.after(()=>rmSync(root,{recursive:true,force:true}));
test('USB pairing is single-use and blocks unrelated operations',async()=>{
  const root=mkdtempSync(join(tmpdir(),'usb-quiz-'));
  mkdirSync(join(root,'.qqbot'),{recursive:true});
  const dir=join(root,'secrets/interview');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'question-bank.json'),JSON.stringify({version:1,rules:['复习'],
    categories:[{id:'A',name:'测试',rubricDimension:'A',questions:[{id:'a',text:'一加一',answer:'二',keywords:['二']}]}],
    modes:[{id:'quiz',label:'问答',feedback:'verdict',itemCount:1,categoryIds:['A']}]}));
  writeFileSync(join(root,'.qqbot/modules.state.json'),'{"interview":true}');
  const child=fork(new URL('../dshqqbot/.qqbot-extensions/interview/standalone.mjs',import.meta.url),
    ['--usb-x21','--host','127.0.0.1','--port','0'],{silent:true,env:{...process.env,
      QQBOT_INTERVIEW_REPO_ROOT:root,QQBOT_INTERVIEW_SECRETS_DIR:join(root,'secrets'),
      QQBOT_DATA_ROOT:root,QQBOT_INTERVIEW_SESSIONS_DIR:join(root,'sessions')}});
  const exited=once(child,'exit');
  try {
    const [{pairing,port}]=await once(child,'message',{signal:AbortSignal.timeout(8000)});
    const origin='http://127.0.0.1:'+port, base=origin+'/api/qqbot-settings/interview';
    const pair=()=>fetch(origin+'/pair/'+pairing,{redirect:'manual'});
    assert.equal((await fetch(base)).status,401);
    const redirect=await pair();
    assert.equal(redirect.status,200);
    assert.equal((await pair()).status,401);
    const headers={cookie:redirect.headers.get('set-cookie').split(';')[0]};
    assert.ok((await (await fetch(base,{headers})).text()).includes('checkFront'));
    const status=await (await fetch(base+'/status',{headers})).json();
    assert.ok(status.ok && status.modes.length);
    const post=async(path,body)=>(await fetch(base+'/'+path,{method:'POST',
      headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)})).json();
    const start=await post('start',{mode:'quiz',policy:{keepSession:false,keepVideo:false}});
    assert.ok(start.ok && start.token,start.message);
    const session={sid:start.sid,token:start.token};
    const q=await post('proceed',session);
    assert.ok(q.answerTurn,q.message);
    const body={...session,answerTurn:q.answerTurn,text:'二'};
    const reply=await post('answer',body);
    assert.ok(reply.ok && reply.say,reply.message);
    assert.equal((await post('answer',body)).ok,false);
    for(const path of ['/live/status','/face/recent','/whoami','/review/dm'])
      assert.equal((await fetch(base+path,{headers})).status,403);
    assert.equal((await fetch(base,{headers:{...headers,origin:'https://fixture.invalid'}})).status,403);
  } finally {child.kill();await exited;rmSync(root,{recursive:true,force:true});}
});
test('prefer chat when saturated or queued',()=>{
  const small={small:true,turns:1}, large={small:false,turns:4};
  assert.equal(core.modelSlotAvailable(small,{active:0},0),true);
  assert.equal(core.modelSlotAvailable(small,{active:1},0),false);
  assert.equal(core.modelSlotAvailable(large,{active:0,pending:1},0),false);
  assert.equal(core.modelSlotAvailable(large,{active:0,waiting:1},0),false);
  assert.equal(core.modelSlotAvailable(large,{active:1},1),true);
  assert.equal(core.modelSlotAvailable(large,{active:0},2),false);
});
test('double taps and stale pages cannot change question or duplicate a reply',async()=>{
  const load=globalThis[Symbol.for('qqbot.interview.load.v1')];
  load.models=2;
  try {
    const {sid}=core.createSession(root,{mode:'teacher',policy:{keepSession:false}});
    const {answerTurn}=core.proceed(root,sid);
    assert.ok(answerTurn);
    const send=()=>core.submitAnswer(root,sid,'我先确认问题，再提供解决方案。',{answerTurn});
    const first=send();
    assert.throws(()=>core.proceed(root,sid),/正在处理/);
    assert.throws(()=>core.stepBack(root,sid),/正在处理/);
    assert.throws(()=>core.endSession(root,sid),/正在处理/);
    await assert.rejects(send(),/正在处理/);
    assert.ok((await first).say);
    await assert.rejects(send(),/题目已更新/);
    const s=core.loadSession(root,sid);
    assert.equal(s.answers[0].chunks.length,1);
    assert.ok(s.metrics.templateByLoad);
    assert.equal(load.answers.size,0);
  } finally {load.models=0;}
});
