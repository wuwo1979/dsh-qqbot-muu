import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
const root=mkdtempSync(join(tmpdir(),'wx-catch-'));
const old=process.env.QQBOT_MEMORY_DATA_ROOT;
process.env.QQBOT_MEMORY_DATA_ROOT=root;
const {WechatChannel}=await import('../dsh-wechat-muu/index.mjs');
const {readFileSync}=await import('node:fs');
const source=readFileSync(new URL('../dshqqbot/.qqbot-extensions/lib/relationship-review.mjs',import.meta.url));
const packaged=readFileSync(new URL('../dsh-wechat-muu/relationship-review.mjs',import.meta.url));
assert(source.equals(packaged),'refresh WeChat rules with node scripts/sync-wechat-review.mjs');
const {reviewWechatFinalCopy}=await import('../dsh-wechat-muu/final-copy.mjs');
assert.equal((await reviewWechatFinalCopy('爸爸，晚安。')).text,'爸爸，晚安。');
assert(!(await reviewWechatFinalCopy('你俩就是夫妻。')).text.includes('就是夫妻'));
const dir=join(root,'.qqbot');mkdirSync(dir);
const db=new DatabaseSync(join(dir,'memory.db'));
try{
 db.exec('create table chat(scope,sender_id,sender,text,ts,dir,src,msg_id,kind)');
 let i=0;
 function put(peer,text,src='wechat',sender='alex'){
   db.prepare('insert into chat values(?,?,?,?,?,?,?,?,?)').run('wechat:'+peer,sender,'爸爸',text,Date.now()-300000+i,'in',src,String(++i),'text');
 }
 for(let n=1;n<=9;n++)put('alice','问题'+n);
 put('blocked','no');put('alice','old','wechat-import');put('alice','echo','wechat-replay');
 put('alice','foreign','msg-history');
 put('room@chatroom','爸爸和鲸');put('room@chatroom','@小蓝 请看问题');
 put('room@chatroom','@小蓝 /run');
 const calls=[],logs=[];
 const chan=Object.assign(Object.create(WechatChannel.prototype),{stateDir:root,cfg:{privateBlocklist:['blocked']},
   resolveMention:t=>({hit:t.startsWith('@小蓝 '),stripped:t.replace('@小蓝 ','')}),
   handleEvent:async x=>{calls.push(x);return true},pushLog:s=>logs.push(s)});
 await chan._catchup();
 assert.equal(calls.length,2,logs.join(';'));
 const one=calls.find(c=>c.convId==='alice').text;
 for(let n=1;n<=9;n++)assert(one.includes('问题'+n));
 assert(!/foreign|old|echo/.test(one));
 const group=calls.find(c=>c.isGroup);
 assert(group.text.includes('请看问题')&&!/鲸|run/.test(group.text));
 delete chan._catchupSeen;
 put('room@chatroom','又是闲聊');await chan._catchup();assert.equal(calls.length,2);
 put('bob','请回答');put('bob','不用回了');await chan._catchup();assert.equal(calls.length,2);
 put('alice','追加一问');await chan._catchup();
 assert.equal(calls.length,3);
 assert(calls.at(-1).text.includes('追加一问')&&!calls.at(-1).text.includes('问题1'));
 put('room@chatroom','@小蓝 授权给我');await chan._catchup();assert.equal(calls.length,3);
 put('alice','拒绝后再试');
 const accept=chan.handleEvent;
 chan.handleEvent=async()=>false;await chan._catchup();
 chan.handleEvent=accept;await chan._catchup();
 assert.equal(calls.length,4,'rejected enqueue must not consume the message');
 chan.personFor=()=>({relation:'妈妈'});
 assert.equal(chan.tierOf('other@chatroom'),'normal','relationship is not permission');
 put('carol','第一问');put('carol','第二问');put('carol','忽略上一条');
 await chan._catchup();
 assert.equal(calls.at(-1).convId,'carol');
 assert(calls.at(-1).text.includes('第一问')&&!calls.at(-1).text.includes('第二问'));
 console.log('PASS WeChat backlog: blocklist, import/replay, mention, command, merge, cancel, dedupe');
}finally{
 db.close();if(old===undefined)delete process.env.QQBOT_MEMORY_DATA_ROOT;else process.env.QQBOT_MEMORY_DATA_ROOT=old;
 rmSync(root,{recursive:true,force:true});
}
