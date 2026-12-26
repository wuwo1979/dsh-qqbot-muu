// 委托管理产品入口回归（执行书 v12 第一优先级 1）。
// 真实调用 settings-host.apply(ctx) 注册的同源路由 + 客户端源码契约；全离线、虚构身份。
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const prevHome = process.env.USERPROFILE;
const prevDsh = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE;
const prevProfileDir = process.env.DSH_PROFILE_DIR;
const prevPolicy = process.env.QQBOT_OPERATOR_GRANTS_FILE;
const home = mkdtempSync(join(tmpdir(), 'qqbot-grants-ui-'));
const dataRoot = mkdtempSync(join(tmpdir(), 'qqbot-grants-data-'));
process.env.USERPROFILE = home;
process.env.DSH_HOME = home;
process.env.DSH_PROFILE = 'fakeprofile';
process.env.DSH_PROFILE_DIR = home;
mkdirSync(join(home, 'qqbot-settings', 'fakeprofile'), {recursive:true});
mkdirSync(join(dataRoot, '.qqbot-extensions', 'data'), {recursive:true});
writeFileSync(join(home, 'cordis.patch.yml'), [
  '- id: im-qqbot',
  '  config:',
  '    appId: fixture-app',
  '    appSecret: fixture-secret',
  `    dataRoot: ${dataRoot}`,
  '',
].join('\n'));
const OP1 = 'A'.repeat(32), OP2 = '1'.repeat(32), TARGET = 'B'.repeat(32), OTHER = '2'.repeat(32);
const expiresAt = Date.now() + 600_000;
writeFileSync(join(home, 'qqbot-settings', 'fakeprofile', 'im-qqbot.json'), JSON.stringify({
  groupAdmin:{owners:[OP1,OP2]},
}));
writeFileSync(join(dataRoot, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify({
  priorityPeople:[OTHER], priority:['C'.repeat(32)],
}));
const policyFile = join(home, 'operator-policy.json');
process.env.QQBOT_OPERATOR_GRANTS_FILE = policyFile;
writeFileSync(policyFile, JSON.stringify({version:1,approvals:[
  {id:'care-1',dataRoot,appId:'fixture-app',operator:OP1,target:TARGET,capability:'care.recall',expiresAt},
  {id:'dm-1',dataRoot,appId:'fixture-app',operator:OP1,target:OTHER,capability:'c2c.access',expiresAt},
]}));

const {apply} = await import('../settings-host.js');
const {manageOperatorGrant} = await import('../dist/features/operator-grants.js');
const routes = [];
const ctx = {
  webServer:{register(r){routes.push(r)}},
  effect(fn){ try { fn(); } catch {} },
  on(){},
  settings:{list(){return []},get(){return null}},
  logger:{info(){},warn(){},error(){}},
};
apply(ctx);
const route = routes.find(r => r.path === '/api/qqbot-settings/operator-grants');
assert(route, 'operator-grants route registered');

function call(method, url, body) {
  return new Promise(resolve => {
    const req = {
      method, url,
      headers:{host:'127.0.0.1:8080'},
      socket:{localAddress:'127.0.0.1'},
      async *[Symbol.asyncIterator]() {
        if (body) yield Buffer.from(JSON.stringify(body), 'utf8');
      },
    };
    const res = {
      status:0, payload:'',
      writeHead(s){this.status=s},
      end(s){this.payload=String(s||''); resolve({status:this.status,json:JSON.parse(this.payload||'{}')})},
    };
    route.handler(req, res);
  });
}

let checks=0;
const test=(ok,label)=>{assert.ok(ok,label);checks++};
try {
  // 宿主侧真实启用一项，构造 active / approved-pending 两种状态
  const gctx={appId:'fixture-app',dataRoot,owners:[OP1,OP2],actorOpenid:OP1,scope:'c2c',peerId:OP1,logger:{info(){},warn(){}}};
  assert((await manageOperatorGrant(gctx,{action:'activate',approvalId:'care-1'})).ok);

  // GET 展示：分栏、脱敏、不认定网页自报 owner、不给网页批准权
  const r = await call('GET', '/api/qqbot-settings/operator-grants?owner=' + OTHER + '&ns=im-qqbot');
  if (r.status!==200) console.log('GET failure', r.status, r.json);
  test(r.status===200 && r.json.ok===true,'GET 200');
  test(r.json.webCanApprove===false,'web has no approval power');
  test(r.json.ownerVerified===true && r.json.ownerCount===2,'owners come from host config, ignoring ?owner=');
  test(r.json.policyConfigured===true,'host policy detected without exposing path');
  test(!JSON.stringify(r.json).includes(OP1) && !JSON.stringify(r.json).includes(TARGET) && !JSON.stringify(r.json).includes(OTHER),'no raw identifiers in view');
  test(r.json.manual.count===2 && r.json.manual.people[0].includes('…'),'manual list shown redacted');
  const byId = Object.fromEntries(r.json.delegated.map(x=>[x.id,x]));
  test(byId['care-1']?.status==='active' && byId['care-1']?.capability==='care.recall','active delegated shown');
  test(byId['dm-1']?.status==='approved-pending' && byId['dm-1']?.otherSource===true,'pending plus manual other-source shown');
  test(r.json.capabilities.length===2 && r.json.capabilities.every(c=>c.effect && c.notIncluded),'effect and non-included boundaries listed');

  // POST：禁止网页批准/启用/撤销
  for (const action of ['activate','revoke','approve','create','set-owner']) {
    const bad = await call('POST','/api/qqbot-settings/operator-grants',{action,approvalId:'care-1',ns:'im-qqbot'});
    test(bad.status===403 && bad.json.ok===false,'web cannot '+action);
  }
  // POST：申请只形成待批准记录，严格校验完整 ID 与确认
  const ok = await call('POST','/api/qqbot-settings/operator-grants',{
    action:'request',ns:'im-qqbot',capability:'care.recall',target:OTHER,contactConfirmed:true,
  });
  test(ok.status===200 && ok.json.ok===true && ok.json.pending===true,'request creates pending record only');
  const reqText = readFileSync(join(dataRoot,'.qqbot','delegated-grants','requests.json'),'utf8');
  test(!reqText.includes(OTHER) && reqText.includes('…') && reqText.includes('hostApprovalRequired'),'pending record stores masked target only');
  for (const badBody of [
    {action:'request',capability:'care.recall',target:'小蓝',contactConfirmed:true},
    {action:'request',capability:'care.recall',target:OTHER.slice(0,8),contactConfirmed:true},
    {action:'request',capability:'care.recall',target:OTHER,contactConfirmed:false},
    {action:'request',capability:'care.recall',target:OP1,contactConfirmed:true},
    {action:'request',capability:'danger-full',target:OTHER,contactConfirmed:true},
    {action:'request',capability:'care.recall',target:OTHER,contactConfirmed:true,owner:OP1},
  ]) {
    const bad = await call('POST','/api/qqbot-settings/operator-grants',badBody);
    test(bad.status===400 && bad.json.ok===false,'reject request '+JSON.stringify(badBody).slice(0,60));
  }
  // 申请不能改变真实消费端状态
  const {hasOperatorGrant} = await import('../dist/features/operator-grants.js');
  test(!hasOperatorGrant(gctx,OTHER,'care.recall'),'pending request grants nothing at consumer');

  // 客户端契约
  const client = readFileSync(new URL('../client/qqbot-settings.js',import.meta.url),'utf8');
  for (const needle of ['OperatorGrantsPanel','/api/qqbot-settings/operator-grants',"id: 'delegation'",'网页不认定主人','不随之开放']) {
    test(client.includes(needle),'client includes '+needle);
  }
  console.log('PASS operator grants ui',checks);
} finally {
  if(prevHome===undefined) delete process.env.USERPROFILE;else process.env.USERPROFILE=prevHome;
  if(prevDsh===undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME=prevDsh;
  if(prevProfile===undefined) delete process.env.DSH_PROFILE;else process.env.DSH_PROFILE=prevProfile;
  if(prevProfileDir===undefined) delete process.env.DSH_PROFILE_DIR;else process.env.DSH_PROFILE_DIR=prevProfileDir;
  if(prevPolicy===undefined) delete process.env.QQBOT_OPERATOR_GRANTS_FILE;else process.env.QQBOT_OPERATOR_GRANTS_FILE=prevPolicy;
  rmSync(home,{recursive:true,force:true});
  rmSync(dataRoot,{recursive:true,force:true});
}
