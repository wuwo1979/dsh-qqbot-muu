// No real profile, QQ, device or model. Only substitute the host-only message constructor.
import assert from 'node:assert/strict';
import {register} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,mkdirSync,copyFileSync} from 'node:fs';
import {loadExtensionTools} from '../dist/features/extension-store.js';
import {accessScopeOf,readCareLists} from '../dist/gateway/access-care.js';
import {hasOperatorGrant} from '../dist/features/operator-grants.js';
import {recallPolicyFor,policyFor} from '../dshqqbot/.qqbot-extensions/lib/group-tiers.mjs';
import {targetAllowsPrivate} from '../dshqqbot/.qqbot-extensions/lib/privacy-media.mjs';
register('data:text/javascript,'+encodeURIComponent(`export function resolve(s,c,n){
  if(s==='@deepseek-ai/dsh-llm') return {shortCircuit:true,url:'data:text/javascript,export function createUserMessage(){throw Error("No messages in this test")}'};
  return n(s,c);
}`),import.meta.url);
const {makeExtCaps}=await import('../dist/features/ext-capabilities.js');
const dataRoot=mkdtempSync(join(tmpdir(),'qqbot-grants-'));
const folder=join(dataRoot,'.qqbot-extensions','tools');
mkdirSync(folder,{recursive:true});
copyFileSync(new URL('../dshqqbot/.qqbot-extensions/tools/operator_grant.mjs',import.meta.url),join(folder,'operator_grant.mjs'));
const tool=(await loadExtensionTools(dataRoot,console)).find(t=>t.name==='operator_grant');
assert(tool && tool.expose!=='all');
const appId='fixture-app', operator='A'.repeat(32), target='B'.repeat(32), other='D'.repeat(32);
const file=join(dataRoot,'fixture-policy.json');
const logs=[];
const deps={appId,dataRoot,owners:[operator,other],actorOpenid:operator,scope:'c2c',peerId:operator,selfName:tool.name,kind:'tools',logger:{info:s=>logs.push(s),warn:s=>logs.push(s)}};
const baseline={appId,dataRoot,operator,target,expiresAt:Date.now()+600000};
const recall={...baseline,id:'care',capability:'care.recall'};
const access={...baseline,id:'inbox',capability:'c2c.access'};
const set=(...approvals)=>writeFileSync(file,JSON.stringify({version:1,approvals}));
const run=(action,approvalId,overrides={},args={})=>tool.run({action,approvalId,...args},{caps:makeExtCaps({...deps,...overrides})});
const cfg={appId,groupAdmin:{owners:[operator]}};
const allowed=(mode='care',kind='c2c')=>accessScopeOf(kind,mode,[],dataRoot,[],cfg).allow.some(fn=>
  typeof fn==='function' && fn({message:{senderId:target,groupOpenid:target}}));
let checks=0;
function test(ok,label){assert(ok,label);checks++}
const prev=process.env.QQBOT_OPERATOR_GRANTS_FILE;
try {
  delete process.env.QQBOT_OPERATOR_GRANTS_FILE;
  test(!(await run('activate','care')).ok,'off by default');
  process.env.QQBOT_OPERATOR_GRANTS_FILE=file;
  set(recall,access);
  const before=readFileSync(file,'utf8');
  for (const mismatch of [{actorOpenid:other,peerId:other},{scope:'group'},{peerId:other},{dataRoot:''},{appId:'different'},{owners:[]},{selfName:'other'},{kind:'inbound'}])
    test(!(await run('activate','care',mismatch)).ok,'reject '+Object.keys(mismatch));
  test(!(await run('activate','care',{}, {target:other})).ok,'cannot replace approved person');
  test(!(await run('activate','missing')).ok,'no implicit grants');
  test(!(await run('list')).msg.includes(target),'no raw identifiers');
  test((await run('activate','care')).ok,'activate');
  const inbound=makeExtCaps({...deps,kind:'inbound',scope:'group',actorOpenid:target,selfName:'memory'});
  test(inbound.hasPriorityRecall(),'priority recall works');
  const policy=recallPolicyFor('normal',{},'group:fixture',inbound);
  assert.deepEqual(policy,{...policyFor('normal'),recall:true}); checks++;
  test(!recallPolicyFor('normal',{},'c2c:other',inbound).recall,'no cross-scope recall');
  test(!recallPolicyFor('normal',{tierPolicy:{normal:{recall:false}}},'group:fixture',inbound).recall,'explicit off wins');
  test(!targetAllowsPrivate(dataRoot,{scope:'c2c',targetId:target}),'no private media');
  test(!allowed(),'no implied c2c');
  test(!readCareLists(dataRoot).people.includes(target),'legacy privileged list unchanged');
  test((await run('activate','inbox')).ok && allowed(),'separate chat grant');
  test(!allowed('care','group')&&!allowed('allowlist'),'other modes unchanged');
  test(!hasOperatorGrant(deps,other,'c2c.access'),'no other user');
  test(!hasOperatorGrant({...deps,appId:'x'},target,'c2c.access'),'no other bot');
  test((await run('revoke','care')).ok && !inbound.hasPriorityRecall() && allowed(),'narrow revoke');
  test((await run('revoke','care')).ok,'idempotent revoke');
  test(before===readFileSync(file,'utf8'),'no policy mutations');
  test(!existsSync(join(dataRoot,'.qqbot-extensions','data','group-tiers.json')),'no tier writes');
  test(!logs.some(x=>x.includes(operator)||x.includes(target)),'redacted');
  test(logs.some(x=>x.includes('denied:')) && logs.some(x=>x.includes('revoke')),'denied and revoke audit');
  cfg.groupAdmin.owners=[];
  test(!allowed(),'operator removed');
  cfg.groupAdmin.owners=[operator];
  set({...access,expiresAt:1});
  test(!allowed(),'expired');
  set(access,access);
  test(!allowed(),'duplicate approval id');
  set({...access,capability:'danger-full-access'});
  test(!(await run('activate','inbox')).ok,'cannot grant host privileges');
  writeFileSync(file,'{broken');
  test(!allowed(),'bad file fail closed');
  console.log('PASS operator grants',checks);
} finally {
  if(prev===undefined) delete process.env.QQBOT_OPERATOR_GRANTS_FILE;else process.env.QQBOT_OPERATOR_GRANTS_FILE=prev;
  rmSync(dataRoot,{recursive:true,force:true});
}
