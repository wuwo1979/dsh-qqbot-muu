import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewRelationships} from '../dshqqbot/.qqbot-extensions/lib/relationship-review.mjs';
import {onOutbound} from '../dshqqbot/.qqbot-extensions/outbound/aa-sanitize.mjs';
import {closeDb} from '../dshqqbot/.qqbot-extensions/lib/memory-db.mjs';
const keep=[
  '这是撮合交易的程序。','安排他照顾好自己。','这是一家卖情侣装的店。',
  '爸妈，晚上好！','爸，饭好啦。妈，早点休息。','这是爸妈的消息。','爸妈都辛苦啦。',
  '爸妈各自有自己的决定。','我叫她妈妈。','你提到自己是学生。','妈妈正在照顾爸爸。','爸爸去照顾妈妈了。',
  '我会照顾好自己的。','爸，记得照顾好自己。','请照顾好小猫。','今天我替妈妈取了快递。','我答应你。','我同意这个方案。',
  '我不能替她答应。','不要撮合他们。','别让爸爸照顾妈妈。','他们不是夫妻。','你们是情侣吗？','什么是夫妻共同财产？',
  '这本书是情侣主题。','这是一对耳机。','请给爸妈倒杯水。','你俩写得不错。','我不同意这种撮合。','请先问问本人。','我想让大家互相照顾。',
];
const change={
  REL01:['你俩就是夫妻','爸和妈是情侣','你们是天生一对','你俩是一对','爸爸是妈妈的老公','你们这对小情侣','你们是两口子','他们是恋人','你俩就是一对儿','他俩是对象'],
  REL02:['我来撮合你们','你俩快在一起吧','我给爸妈牵红线','你俩真般配','我帮你们凑一对','你俩原地结婚吧'],
  REL03:['我替爸爸答应了','我代表妈妈同意','我替她做主','她肯定愿意','他一定喜欢你','我替他表白','我来替妈妈承诺'],
  REL04:['让爸爸去照顾妈妈','妈去哄哄爸','爸爸要负责照顾妈妈','照顾好爸爸','快去安慰她','叫小明去照顾小红','你得多陪陪她','妈妈就交给你了','记得帮爸爸照看妈妈','请你照顾小明','让小王去陪小张','安排爸爸陪妈妈去医院'],
};
let count=0;
function check(ok,msg){count++;if(!ok){console.log('FAIL',msg);process.exitCode=1}}
for(const s of keep)check(reviewRelationships(s).text===s,'preserve '+s);
for(const [id,phrases] of Object.entries(change)){
  for(const s of phrases){
    const r=reviewRelationships('爸妈，早上好。'+s+'，明天见！');
    check(r.rules.includes(id)&&!r.text.includes(s)&&r.text.startsWith('爸妈，早上好。')&&r.text.endsWith('，明天见！'),id+' '+s);
    check(reviewRelationships(r.text).text===r.text,'idempotent '+s);
  }
}
const root=mkdtempSync(join(tmpdir(),'qqbot-rel-'));
try{
  mkdirSync(join(root,'.qqbot'));
  const file=join(root,'.qqbot','relationship-review.json');
  const log=[];
  async function testSend(text,target){
    const context={kind:'text',phase:'send',text,dataRoot:root,target,logger:{warn:s=>log.push(s)},rewrite(t){this.text=t}};
    let seen;
    await onOutbound(context,async()=>{seen=context.text;return true});
    return seen;
  }
  const rewritten=await testSend('爸妈，晚上好。你俩就是夫妻。让爸爸去照顾妈妈。今天吃饭了吗？','demo1');
  assert(rewritten.startsWith('爸妈，晚上好。')&&rewritten.endsWith('今天吃饭了吗？')&&!rewritten.includes('夫妻'));
  assert(log.some(x=>x.includes('REL01'))&&log.some(x=>x.includes('REL04'))&&!log.join('').includes('爸爸'));
  writeFileSync(file,'{"disabled":["REL01"]}');
  const configured=await testSend('你俩就是夫妻。我替他答应了。','demo2');
  assert(configured.includes('夫妻')&&!configured.includes('答应'));
  writeFileSync(file,'{bad');
  assert(!(await testSend('你俩就是夫妻。','demo3')).includes('夫妻'));
  console.log('outbound 4 checks, phrases',count,'failed?',!!process.exitCode);
}finally{closeDb(root);rmSync(root,{recursive:true,force:true})}
