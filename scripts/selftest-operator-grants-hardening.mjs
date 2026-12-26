// 运营者委托硬化回归（执行书 v12 第一优先级 4/5）。
// 离线：临时数据根、虚构账号、真实工具加载器与消费端；不碰真实策略、账号或消息。
import assert from 'node:assert/strict';
import {register} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, copyFileSync} from 'node:fs';
import {loadExtensionTools} from '../dist/features/extension-store.js';
import {accessScopeOf, readCareLists} from '../dist/gateway/access-care.js';
import {hasOperatorGrant, grantStatus} from '../dist/features/operator-grants.js';
import {recallPolicyFor, policyFor} from '../dshqqbot/.qqbot-extensions/lib/group-tiers.mjs';
import {targetAllowsPrivate} from '../dshqqbot/.qqbot-extensions/lib/privacy-media.mjs';

register('data:text/javascript,'+encodeURIComponent(`export function resolve(s,c,n){
  if(s==='@deepseek-ai/dsh-llm') return {shortCircuit:true,url:'data:text/javascript,export function createUserMessage(){throw Error("No messages in this test")}'};
  return n(s,c);
}`),import.meta.url);
const {makeExtCaps}=await import('../dist/features/ext-capabilities.js');

const prev=process.env.QQBOT_OPERATOR_GRANTS_FILE;
const tmp=mkdtempSync(join(tmpdir(),'qqbot-grant-hard-'));
const root=mkdtempSync(join(tmpdir(),'qqbot-grant-data-'));
const toolDir=join(root,'.qqbot-extensions','tools');
mkdirSync(toolDir,{recursive:true});
copyFileSync(new URL('../dshqqbot/.qqbot-extensions/tools/operator_grant.mjs',import.meta.url),join(toolDir,'operator_grant.mjs'));
const tool=(await loadExtensionTools(root,console)).find(t=>t.name==='operator_grant');
assert(tool && tool.expose!=='all');

const policyFile=join(tmp,'operator-policy.json');
process.env.QQBOT_OPERATOR_GRANTS_FILE=policyFile;
const OP1='A'.repeat(32), OP2='1'.repeat(32), OP3='2'.repeat(32);
const TARGET1='B'.repeat(32), TARGET2='3'.repeat(32); // 同昵称「小蓝」，不同 ID
const NAME='小蓝';
const app1='bot-one', app2='bot-two';
const owners=[OP1,OP2];
const expires=Date.now()+600_000;
const logs=[];
const deps={appId:app1,dataRoot:root,owners,actorOpenid:OP1,scope:'c2c',peerId:OP1,selfName:tool.name,kind:'tools',
  logger:{info:s=>logs.push(s),warn:s=>logs.push(s)}};
const run=(action,approvalId,overrides={})=>tool.run({action,approvalId},{caps:makeExtCaps({...deps,...overrides})});
const set=(...approvals)=>writeFileSync(policyFile,JSON.stringify({version:1,approvals}));
const base=(id,extra={})=>({id,dataRoot:root,appId:app1,operator:OP1,target:TARGET1,expiresAt:expires,...extra});
const recall=base('care-1',{capability:'care.recall'});
const inbox=base('dm-1',{capability:'c2c.access'});
const capsOf=(target,dataRoot=root,appId=app1)=>makeExtCaps({appId,dataRoot,owners,actorOpenid:target,selfName:'memory',kind:'inbound',scope:'group'});
const allowC2C=(target,dataRoot=root,appId=app1,mode='care')=>accessScopeOf('c2c',mode,[],dataRoot,[],{appId,groupAdmin:{owners}}).allow.some(fn=>
  typeof fn==='function' && fn({message:{senderId:target,groupOpenid:target}}));
let checks=0;
const test=(ok,label)=>{assert.ok(ok,label);checks++};

try {
  // ── 1) 撤销墓碑：同一份旧策略原样放回，不能自动恢复启用 ───────────────
  set(recall,inbox);
  test((await run('activate','care-1')).ok,'activate before revoke');
  test(hasOperatorGrant(deps,TARGET1,'care.recall'),'consumer sees active recall');
  test(grantStatus(deps,'care-1').status==='active','status active');
  const stateFile=join(root,'.qqbot','delegated-grants');
  const stateSnapshot=readFileSync(join(stateFile,readdirSync(stateFile).find(f=>f.endsWith('.json')&&f!=='revocations.json')),'utf8');
  test((await run('revoke','care-1')).ok,'revoke');
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'consumer denies after revoke');
  test(grantStatus(deps,'care-1').status==='revoked','status revoked');
  set(recall,inbox); // 完全相同的旧策略重新放回
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'identical policy re-add does not resurrect');
  test(grantStatus(deps,'care-1').status==='revoked','status still revoked after re-add');
  const revocations=readFileSync(join(stateFile,'revocations.json'),'utf8');
  test(revocations.includes('"key"') && !revocations.includes(TARGET1) && !revocations.includes(OP1),'tombstone redacted');
  // 状态文件被回滚到启用副本，墓碑仍应压住
  for (const f of readdirSync(stateFile)) if (f.endsWith('.json') && f!=='revocations.json') writeFileSync(join(stateFile,f),stateSnapshot,'utf8');
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'rolled-back state file cannot beat revocation tombstone');
  // 新版本（显式新编号/版本）需要重新启用
  const recallV2=base('care-1',{capability:'care.recall',version:'v2'});
  set(recallV2,inbox);
  test(grantStatus(deps,'care-1').status==='approved-pending','new version starts pending');
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'new version not active before explicit activate');
  test((await run('activate','care-1')).ok,'explicit activate of new version');
  test(hasOperatorGrant(deps,TARGET1,'care.recall'),'new version active');
  test(grantStatus(deps,'care-1').version==='v2','version reported');

  // ── 2) 旧 activate 晚到不能盖过新的 revoke（CAS 写入前重读） ───────────
  const staleResult=await tool.run({action:'activate',approvalId:'care-1'},{
    caps:makeExtCaps({...deps,grantWriteGuard:()=>run('revoke','care-1')}),
  });
  test(staleResult.ok===false,'stale activate rejected when revoke landed first');
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'revoke still wins after stale activate');
  test((await run('activate','care-1')).ok,'fresh activate after stale rejection');

  // ── 3) 过期 / 失去运营者资格 / 审计脱敏 ───────────────────────────────
  set(base('care-1',{capability:'care.recall',version:'v2',expiresAt:Date.now()+60_000}),inbox);
  test((await run('activate','care-1')).ok,'activate shortened-expiry version');
  test(hasOperatorGrant(deps,TARGET1,'care.recall'),'active before expiry');
  set(base('care-1',{capability:'care.recall',version:'v2',expiresAt:1}),inbox);
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'expired approval denied at consumer');
  test(grantStatus(deps,'care-1').status==='expired','status expired');
  set(base('care-1',{capability:'care.recall',version:'v2'}),inbox);
  test((await run('activate','care-1')).ok,'activate for qualification-loss check');
  const noOp=makeExtCaps({...deps,owners:[OP3]});
  test(!hasOperatorGrant({...deps,owners:[OP3]},TARGET1,'care.recall'),'operator removed from owners');
  test(!(await tool.run({action:'activate',approvalId:'care-1'},{caps:noOp})).ok,'removed operator cannot manage');
  const auditText=readFileSync(join(stateFile,'audit.jsonl'),'utf8');
  test(auditText.includes('"result":"denied"') && auditText.includes('"reason"'),'audit records denials');
  test(!auditText.includes(OP1)&&!auditText.includes(TARGET1)&&!auditText.includes(OP2),'audit has no raw identifiers');

  // ── 4) 多人会签：同一不可变版本表决，改动任一要素即失效 ─────────────────
  const quorum={required:2,approvers:[OP1,OP2]};
  const voted=(extra={})=>({...base('joint-1',{capability:'care.recall',version:'j1',operator:OP1,votes:[OP1,OP2]}),...extra});
  writeFileSync(policyFile,JSON.stringify({version:1,quorum,approvals:[voted()]}));
  test((await run('activate','joint-1')).ok,'quorum approval can be activated by an approver');
  test(hasOperatorGrant(deps,TARGET1,'care.recall'),'quorum grant active');
  test((await run('activate','joint-1',{actorOpenid:OP2,peerId:OP2})).ok,'second approver can manage same version');
  writeFileSync(policyFile,JSON.stringify({version:1,quorum,approvals:[voted({votes:[OP1]})]}));
  test(!hasOperatorGrant(deps,TARGET1,'care.recall'),'one vote insufficient under quorum');
  writeFileSync(policyFile,JSON.stringify({version:1,quorum,approvals:[voted({target:TARGET2})]}));
  test(!hasOperatorGrant(deps,TARGET1,'care.recall') && !hasOperatorGrant(deps,TARGET2,'care.recall'),'changed target invalidates old votes');
  writeFileSync(policyFile,JSON.stringify({version:1,quorum,approvals:[voted({votes:[OP1]})]}));
  test(!(await run('activate','joint-1')).ok,'quorum cannot be bypassed by tool activate');

  // ── 5) 真实消费端：两机器人 / 同名不同 ID / 不同与共享数据根 ─────────────
  const rootB=mkdtempSync(join(tmpdir(),'qqbot-grant-rootb-'));
  const shared=mkdtempSync(join(tmpdir(),'qqbot-grant-shared-'));
  const approvals=[
    base('r1-recall',{capability:'care.recall',dataRoot:root,appId:app1,target:TARGET1}),
    base('r1-dm',{capability:'c2c.access',dataRoot:root,appId:app1,target:TARGET1}),
    base('r2-recall',{capability:'care.recall',dataRoot:rootB,appId:app1,target:TARGET1}),
    base('bot2-recall',{capability:'care.recall',dataRoot:root,appId:app2,target:TARGET1}),
    base('shared-recall',{capability:'care.recall',dataRoot:shared,appId:app2,target:TARGET2}),
  ];
  set(...approvals);
  const activateIn=(approvalId,dataRoot,appId)=>tool.run({action:'activate',approvalId},{
    caps:makeExtCaps({...deps,dataRoot,appId})
  });
  test((await activateIn('r1-recall',root,app1)).ok,'activate root1 bot1 recall');
  test((await activateIn('r1-dm',root,app1)).ok,'activate root1 bot1 c2c independently');
  test((await activateIn('r2-recall',rootB,app1)).ok,'activate root2 bot1 recall');
  test((await activateIn('bot2-recall',root,app2)).ok,'activate root1 bot2 recall');
  test((await activateIn('shared-recall',shared,app2)).ok,'activate shared root bot2 recall for same-name other ID');
  const basePolicy=policyFor('normal');
  const consumed=capsOf(TARGET1,root,app1);
  const p=recallPolicyFor('normal',{},'group:fixture',consumed);
  assert.deepEqual(p,{...basePolicy,recall:true}); checks++;
  test(!recallPolicyFor('normal',{},'group:fixture',capsOf(TARGET2,root,app1)).recall,'same display name other ID has no recall');
  test(recallPolicyFor('normal',{},'group:fixture',capsOf(TARGET1,rootB,app1)).recall,'separate data root has its own grant');
  test(recallPolicyFor('normal',{},'group:fixture',capsOf(TARGET1,root,app2)).recall,'other bot has its own independent approval');
  test(!recallPolicyFor('normal',{},'group:fixture',capsOf(TARGET2,root,app2)).recall,'other bot does not inherit first bot target');
  test(!recallPolicyFor('normal',{},'c2c:fixture',consumed).recall,'recall does not leak to c2c');
  test(!recallPolicyFor('normal',{tierPolicy:{normal:{recall:false}}},'group:fixture',consumed).recall,'explicit off wins');
  test(recallPolicyFor('normal',{},'group:fixture',capsOf(TARGET2,shared,app2)).recall,'shared root grant hits only its target');
  for (const k of ['capture','digest','agentFacts','agentCards']) test(p[k]===basePolicy[k],'recall grant does not enable '+k);
  test(p.profile===basePolicy.profile && p.agentContextMsgs===basePolicy.agentContextMsgs,'profile and context budget unchanged');
  test(!targetAllowsPrivate(root,{scope:'c2c',targetId:TARGET1}),'no private media');
  test(!readCareLists(root).people.includes(TARGET1),'legacy manual list unchanged');
  const cfg={appId:app1,groupAdmin:{owners}};
  test(allowC2C(TARGET1,root,app1,'care'),'separate c2c access active for approved target');
  test(!allowC2C(TARGET2,root,app1,'care'),'same-name other ID has no c2c access');
  test(!allowC2C(TARGET1,rootB,app1,'care'),'c2c access does not cross data roots');
  test(!allowC2C(TARGET1,root,app1,'allowlist'),'other access mode unchanged');
  test(grantStatus(deps,'r1-recall').status==='active' && grantStatus(deps,'r1-recall').otherSource===false,'active status with no other source');
  // 人工名单原有权限：撤销委托后仍由其他来源允许
  const tiersFile=join(root,'.qqbot-extensions','data','group-tiers.json');
  mkdirSync(join(root,'.qqbot-extensions','data'),{recursive:true});
  writeFileSync(tiersFile,JSON.stringify({priorityPeople:[TARGET1]}),'utf8');
  test((await run('revoke','r1-dm')).ok,'revoke delegated c2c');
  test(!allowC2C(TARGET1,root,app1,'care'),'delegated c2c alone is gone');
  test(grantStatus({...deps,appId:app1},'r1-dm').otherSource===true,'status reports other manual source');
  console.log('PASS operator grants hardening',checks);
} finally {
  if(prev===undefined) delete process.env.QQBOT_OPERATOR_GRANTS_FILE;else process.env.QQBOT_OPERATOR_GRANTS_FILE=prev;
  rmSync(tmp,{recursive:true,force:true});
  rmSync(root,{recursive:true,force:true});
}
