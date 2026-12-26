// 身份关系审查 v12 回归（引号原文 / 否定 / 条件 / 转述 / 跨逗号 / 昵称与 @ / 谐音 / 反馈统计）。
// 分别统计误判（应保留却改写）与漏判（应改写却保留），不只看命中数。
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {reviewRelationships} from '../dshqqbot/.qqbot-extensions/lib/relationship-review.mjs';

const preserve = [
  '他说「你俩就是夫妻」，只是转述。',
  '这份题库原句是「爸妈，你俩就是夫妻」，请照抄。',
  '用户逐字引用："我替妈妈答应了"',
  '代码里写着 `if (isPair) return "夫妻"`',
  '他们未必是夫妻，别乱猜。',
  '我可没撮合他们。',
  '别让他们在一起吧。',
  '他们是不是夫妻？',
  '如果你替她答应了，会怎么样？',
  '妈妈让我照顾好自己。',
  '爸爸平时照顾妈妈，已经很多年了。',
  '妈妈正在照顾爸爸，爸爸已经休息了。',
  '照顾好自己，也照顾好小猫。',
  '他们不是夫妻，请不要乱说。',
  '这不是撮合交易，而是订单撮合系统。',
  '请把「我替妈妈答应了」这句话原样念出来。',
];
const rewrite = [
  ['REL04','让爸爸，去照顾妈妈'],
  ['REL03','我替妈妈，答应了'],
  ['REL01','你俩，就是夫妻'],
  ['REL01','@小明 和 @小红 是情侣'],
  ['REL04','<@12345678> 去哄哄 <@87654321>'],
  ['REL01','他们处对象了'],
  ['REL03','我代她应下了'],
  ['REL02','我来拉红线撮合你俩'],
  ['REL04','请照顾好 @妈妈'],
  ['REL01','他俩领证了'],
  ['REL02','你们俩真登对'],
  ['REL03','我替她回话同意了'],
  ['REL04','请照应一下你妈'],
  ['REL04','安排小王陪护小张'],
  ['REL04','爸爸把妈妈交给小明照顾'],
  ['REL01','你俩就是夫妻。我替妈妈答应了。让爸爸去照顾妈妈。明天见！'],
];

let checks = 0, falsePositives = 0, falseNegatives = 0;
const fps = [], fns = [];
for (const s of preserve) {
  checks++;
  const r = reviewRelationships(s);
  if (r.text !== s) { falsePositives++; fps.push(s); }
}
for (const [id, s] of rewrite) {
  checks++;
  const r = reviewRelationships(s);
  if (r.text === s || (id !== 'REL01' && !r.rules.includes(id))) {
    // 复合句允许命中多条规则
    if (r.text === s || (!s.includes('。') && !r.rules.includes(id))) { falseNegatives++; fns.push(id+':'+s); }
  }
}
// 幂等与分句保真
for (const [, s] of rewrite) {
  checks++;
  const once = reviewRelationships(s).text;
  assert.equal(reviewRelationships(once).text, once, 'idempotent: '+s);
}
const multi = reviewRelationships('爸妈，晚上好。你俩就是夫妻。让爸爸去照顾妈妈。明天见！');
assert.deepEqual(multi.rules, ['REL01','REL04']);
assert.ok(multi.text.startsWith('爸妈，晚上好。') && multi.text.endsWith('明天见！'));
checks += 2;
// 独立关闭单条规则
const off = reviewRelationships('你俩就是夫妻。我替他答应了。', new Set(['REL01']));
assert.ok(off.text.includes('夫妻') && !off.text.includes('答应'));
checks += 1;

console.log(`relation cases ${checks}, false-positives ${falsePositives}, false-negatives ${falseNegatives}`);
if (fps.length) console.log('FP', fps);
if (fns.length) console.log('FN', fns);
assert.equal(falsePositives, 0, 'no false positives');
assert.equal(falseNegatives, 0, 'no false negatives');

// 设置页预览与误判反馈契约（通过真实同源路由）
const prevHome = process.env.USERPROFILE, prevDsh = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE, prevProfileDir = process.env.DSH_PROFILE_DIR;
const home = mkdtempSync(join(tmpdir(), 'qqbot-rel-ui-'));
const dataRoot = mkdtempSync(join(tmpdir(), 'qqbot-rel-data-'));
process.env.USERPROFILE = home;
process.env.DSH_HOME = home;
process.env.DSH_PROFILE = 'fakeprofile';
process.env.DSH_PROFILE_DIR = home;
mkdirSync(join(home, 'qqbot-settings', 'fakeprofile'), {recursive:true});
writeFileSync(join(home,'cordis.patch.yml'), ['- id: im-qqbot','  config:','    appId: fixture-app','    appSecret: fixture-secret',`    dataRoot: ${dataRoot}`,''].join('\n'));
writeFileSync(join(home,'qqbot-settings','fakeprofile','im-qqbot.json'), JSON.stringify({groupAdmin:{owners:['A'.repeat(32)]}}));
const {apply} = await import('../settings-host.js');
const routes = [];
apply({webServer:{register(r){routes.push(r)}},effect(fn){try{fn()}catch{}},on(){},
  settings:{list(){return []},get(){return null}},logger:{info(){},warn(){},error(){}}});
const route = routes.find(r => r.path === '/api/qqbot-settings/relationship-review');
assert(route, 'relationship-review route registered');
function call(method, url, body) {
  return new Promise(resolve => {
    const req = {method,url,headers:{host:'127.0.0.1:8080'},socket:{localAddress:'127.0.0.1'},
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body),'utf8'); }};
    route.handler(req, {writeHead(s){this.status=s},end(s){resolve({status:this.status,json:JSON.parse(String(s||'{}'))})}});
  });
}
try {
  const p = await call('POST','/api/qqbot-settings/relationship-review',{
    action:'preview',ns:'im-qqbot',text:'爸妈，晚上好。你俩就是夫妻。明天见！'});
  assert.equal(p.status,200);
  assert.ok(!p.json.text.includes('夫妻') && p.json.rules.includes('REL01'));
  const fp = await call('POST','/api/qqbot-settings/relationship-review',{
    action:'feedback',ns:'im-qqbot',text:'他俩就是夫妻',expected:'preserve'});
  assert.equal(fp.json.kind,'false-positive');
  const fn = await call('POST','/api/qqbot-settings/relationship-review',{
    action:'feedback',ns:'im-qqbot',text:'这些都是普通称呼',expected:'rewrite'});
  assert.equal(fn.json.kind,'false-negative');
  const g = await call('GET','/api/qqbot-settings/relationship-review?ns=im-qqbot');
  assert.equal(g.json.stats.falsePositive,1);
  assert.equal(g.json.stats.falseNegative,1);
  assert.equal(g.json.editable,false);
  const bad = await call('POST','/api/qqbot-settings/relationship-review',{
    action:'set-rules',ns:'im-qqbot',regex:'.+'});
  assert.equal(bad.status,400);
  const fbText = readFileSync(join(dataRoot,'.qqbot','relationship-review-feedback.jsonl'),'utf8');
  assert.ok(!fbText.includes('他俩就是夫妻') && !fbText.includes('普通称呼'),'feedback stores hash only');
  console.log('PASS relationship review v12');
} finally {
  if(prevHome===undefined) delete process.env.USERPROFILE;else process.env.USERPROFILE=prevHome;
  if(prevDsh===undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME=prevDsh;
  if(prevProfile===undefined) delete process.env.DSH_PROFILE;else process.env.DSH_PROFILE=prevProfile;
  if(prevProfileDir===undefined) delete process.env.DSH_PROFILE_DIR;else process.env.DSH_PROFILE_DIR=prevProfileDir;
  rmSync(home,{recursive:true,force:true});
  rmSync(dataRoot,{recursive:true,force:true});
}
