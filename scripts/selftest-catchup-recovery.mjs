import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import * as c from '../dist/features/catchup.js';
const root=mkdtempSync(join(tmpdir(),'qq-backlog-'));
const now=Date.now(),old=now-300000;
const dir=join(root,'.qqbot');mkdirSync(dir);
const notes=[];
const manager={injectToPeer:async(...a)=>{notes.push(a);return true}};
const opt={manager,dataRoot:root,appId:'botA',legacyPrivate:true};
const run=(extra={})=>c.catchupUnrepliedMessages({...opt,...extra});
try{
 const db=new DatabaseSync(join(dir,'memory.db'));
 db.exec('create table chat(scope,sender_id,sender,text,ts,dir,src,msg_id,kind)');
 const put=(scope,id,txt,t,dir='in',src='msg-history')=>db.prepare('insert into chat values(?,?,?,?,?,?,?,?,?)').run(scope,'peer','fixture',txt,t,dir,src,id,'text');
 put('c2c:peer','done','old-solved',old-3000);
 put('c2c:peer','ack','ok',old-2000,'out');
 for(let i=1;i<=9;i++)put('c2c:peer','q'+i,'question-'+i,old+i);
 put('c2c:peer','wx','wx',old+50,'out','wechat-import');
 put('group:test','g','海里有鲸',old);
 put('c2c:peer2','fresh','fresh',now);
 db.close();
 await run();
 assert.deepEqual(notes.map(x=>x[1]),['peer']);
 const note=notes[0][2];
 for(let i=1;i<=9;i++) assert(note.includes('question-'+i));
 assert(!note.includes('old-solved'));
 await run();assert.equal(notes.length,1);
 const add=(id,txt,scope='c2c',appId='botA',senderId='peer',extra={})=>c.trackInbound({dataRoot:root,appId,scope,peerId:'peer',senderId,id,text:txt,ts:old+100,...extra});
 add('a','new-a');add('a','new-a');add('b','new-b');add('z','foreign','c2c','botB');
 add('bot','echo','c2c','botA','peer',{bot:true});
 await run({enabled:false});await run({allowed:()=>false});assert.equal(notes.length,1);
 await Promise.all([run(),run()]);
 assert.equal(notes.length,2);
 assert(notes[1][2].includes('new-b')&&!/foreign|echo|question-/.test(notes[1][2]));
 assert.equal(notes[1][2].split('new-a').length,2);
 add('answered','skip-acked');
 c.confirmReply({dataRoot:root,appId:'botA',scope:'c2c',peerId:'peer',id:'answered'});
 add('cmd','/grant abc');add('g','normal','group');add('g2','direct','group','botA','p',{mentioned:true});
 add('g3','other','group','botA','q',{mentioned:true});
 await run({manager:{injectToPeer:async()=>false}});
 await run();assert.equal(notes.length,3);
 assert(notes[2][2].includes('direct')&&notes[2][2].includes('other')&&!notes[2][2].includes('normal'));
 add('cancel1','draft');add('cancel2','不用回了');
 await run();assert.equal(notes.length,3);
 await run({appId:'botB',legacyPrivate:false});assert.equal(notes.length,4);
 assert(notes[3][2].includes('foreign')&&!notes[3][2].includes('new-a'));
 for(const mode of ['silent','nothink','passive'])assert.equal(c.catchupEnabled({outboundMode:mode}),false);
 assert.equal(c.catchupEnabled({catchup:{enabled:false}}),false);
 add('recover','[记忆]sensitive[/记忆]需要恢复');
 await run();assert(!notes.at(-1)[2].includes('sensitive'));
 const n=notes.length;
 for(let i=0;i<3;i++){
   notes.at(-1)[4]();
   await run();assert.equal(notes.length,n+i,'respect persisted cooldown');
   await run({now:()=>Date.now()+61000});
 }
 assert.equal(notes.length,n+2,'transport failure retries are bounded');
 add('race','竞态');
 await run({manager:{injectToPeer:async()=>false,getOrCreate:async()=>{
   c.confirmReply({dataRoot:root,appId:'botA',scope:'c2c',peerId:'peer',id:'race'});return {};
 }}});
 await run();assert.equal(notes.length,n+2,'ACK during restore prevents dispatch');
 const {StreamingWriter}=await import('../dist/transport/streaming-writer.js');
 for(const failure of ['none','update','complete']){
   const stream=new StreamingWriter({throttleMs:10000,logger:{warn(){},error(){},debug(){}},
     bot:{openStream:()=>({
       async update(s){if(failure==='update'&&s==='ab')throw Error('partial')},
       async complete(){if(failure==='complete')throw Error('close')}
     })}});
   stream.append('a');await stream.pushUpdate();stream.append('b');
   assert.equal(Boolean(await stream.finish()),failure==='none');
   assert.equal(stream.shouldFallback,false);
 }
 console.log('PASS backlog: legacy range, scopes, live grace, merge, claims, retry, ACK, group, bot isolation, cancellation, stream');
}finally{rmSync(root,{recursive:true,force:true})}
