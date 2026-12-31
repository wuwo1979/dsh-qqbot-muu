import {mkdtempSync,rmSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import * as dy from '../dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs'
import {replyDouyinOnce,douyinInteract} from '../dshqqbot/.qqbot-extensions/lib/comment-watch.mjs'
import {defaultHaState,saveHaState} from '../dist/features/ha-authority.js'
import {execFileSync} from 'node:child_process'
import {exclusive} from '../dshqqbot/.qqbot-extensions/lib/douyin-ledger.mjs'
const root=mkdtempSync(join(tmpdir(),'release-audit-'))
const awemeId='1111111111111111111'
let account='fixture-A',calls=0
const api={loadCookie:()=>({raw:'test'}),accountIdentityOf:()=>({known:true,key:account}),replyList:dy.replyList,
 publishComment:async()=>({ok:true,cid:String(++calls)})}
const send=(replyId,child='')=>replyDouyinOnce(root,{api,awemeId,text:'fixture',replyId,replyToReplyId:child})
try {
 const child=()=>execFileSync(process.execPath,['--input-type=module','-e',
  'import {exclusive} from '+JSON.stringify(new URL('../dshqqbot/.qqbot-extensions/lib/douyin-ledger.mjs',import.meta.url).href)+';exclusive(process.argv[1],()=>{})',root],{stdio:'pipe',timeout:5000})
 await exclusive(root,async()=>{await Promise.resolve();assert.throws(child,/台账忙/)})
 child()
 await send('10','11');await send('10','12');await send('10','11')
 assert.equal(calls,2,'different children require distinct reservations')
 await send('11')
 assert.equal(calls,2,'automatic target and nested target are the same')
 account='fixture-B'
 await send('10','11')
 assert.equal(calls,3,'no other account receipt')
 const d=dy.replyDraft(root,{awemeId,cid:'22',accountKey:account,text:'first',source:'auto'})
 const rebind=dy.replyDraft(root,{awemeId,cid:'22',accountKey:account,text:'second',source:'manual-queue'})
 assert(!rebind.ok)
 assert.equal(dy.replyList(root,{all:true}).replies.find(x=>x.id===d.id).text,'first')
 const file=join(root,'data/douyin-ops/replies.jsonl')
 const before=readFileSync(file,'utf8')
 writeFileSync(file,before+'\n'+Array.from({length:1001},(_,n)=>JSON.stringify({id:'test'+n,status:'pending',key:String(n)})).join('\n'))
 await send('10','11');assert.equal(calls,3)
 let pages=0
 const feed=await douyinInteract(root,{api:{...api,interactFeed:async(r,{minTime})=>({ok:true,hasMore:true,minTime:10,rows:[{awemeId,cid:String(++pages)}]})}})
 assert.equal(pages,2);assert.equal(feed.rows.length,2)
 const hidden=await douyinInteract(root,{api:{interactFeed:async()=>({ok:true,rows:[{awemeId,cid:'22'}]})}})
 assert.equal(hidden.rows[0].draftText,'','unknown account cannot read existing drafts')
 saveHaState(root,{...defaultHaState(),state:'FENCED'})
 await send('99').catch(()=>{})
 assert.equal(calls,3,'fenced account cannot publish')
 console.log('PASS nested, account, draft ownership, retention, pagination, fencing')
} finally {rmSync(root,{recursive:true,force:true})}
