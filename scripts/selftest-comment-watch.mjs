import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as cw from '../dshqqbot/.qqbot-extensions/lib/comment-watch.mjs'
import * as dy from '../dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs'
import {cycle} from '../dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs'
const root=mkdtempSync(join(tmpdir(),'comment-watch-'))
try {
  const now=Date.now()
  const works=async()=>({ok:true,mid:'7',rows:[1,2,3,4].map(aid=>({aid,bvid:'BV'+aid}))})
  const generate=async()=>({text:'相同回答'})
  const calls=[]
  const row={oid:1,canReply:true,rootRpid:'100',parentRpid:'101',at:now,replyText:'你好'}
  const api={
    loadCookie:()=>({cookies:{DedeUserID:'7'}}),
    replyFeed:async()=>({ok:true,rows:[row,{...row,oid:8},{...row,fromMe:true,parentRpid:'111'}]}),
    comments:async(_,v)=>({ok:true,replies:v.aid===1?[{text:'老楼',time:1,rpid:'100',replies:2}]:[]}),
    subReplies:async()=>({ok:true,replies:['101','102','103'].map(rpid=>({rpid,text:'你好',time:now/1000,parent:'100',isSelf:rpid==='103'}))}),
    postComment:async(_,v)=>{calls.push(v);return {posted:true,verified:v.parent==='101'}}
  }
  const bili=()=>cw.biliCheck(root,{api,works,generate,auto:true,maxAgeHours:48})
  assert.equal((await bili()).videos,4)
  await bili()
  assert.deepEqual(calls.map(x=>[x.aid,x.root,x.parent]),[[1,'100','101'],[1,'100','102']])
  assert.equal(cw.repliedStore(root)['bili:1:102'].kind,'shadowed')
  const sent=[]
  const feed=['1','2','3','4','5'].map(cid=>({cid,awemeId:'1234567890123456789',text:'同文',at:now}))
  const mock={loadCookie:()=>({raw:'fixture'}),accountIdentityOf:()=>({known:true,key:'fixture-A',tag:'A'}),interactFeed:async()=>({ok:true,rows:[{...feed[0],cid:''},...feed,feed[1]]}),
    publishComment:async(_,r)=>{sent.push(r.replyId);return {ok:true,cid:r.replyId==='2'?'':'cid'}}}
  const load=()=>({enabled:true,douyinPatrol:{enabled:true,auto:true,autoAck:true,maxNew:3}})
  const opt={load,cw:{douyinPatrol:(root,o)=>cw.douyinPatrol(root,{...o,generate,api:mock})}}
  const d=await cycle(root,'douyin',opt)
  assert.equal(d.sent,2);assert.equal(d.state,'partial')
  assert.deepEqual(sent,['1','2','3'])
  assert.equal(dy.replyList(root).replies.find(x=>x.cid==='2').status,'pending')
  await cycle(root,'douyin',opt)
  assert.deepEqual(sent,['1','2','3','4','5'])
  mock.interactFeed=async()=>({ok:true,rows:[{...feed[0],cid:'99'}]})
  mock.publishComment=async()=>({ok:false,needLogin:true})
  assert.equal((await cycle(root,'douyin',opt)).state,'login_required')
  mock.publishComment=async()=>({ok:true,cid:'received'})
  assert.equal((await cycle(root,'douyin',opt)).sent,0,'失效会话不得重发')
  mock.loadCookie=()=>({raw:'fixture-renewed'})
  assert.equal((await cycle(root,'douyin',opt)).sent,1)
  assert.equal((await cycle(root,'douyin',opt)).sent,0)
  assert.equal(dy.replyList(root).replies.find(x=>x.cid==='99').receipt,'received')
  mock.interactFeed=async()=>({ok:false,needLogin:true,error:'用户未登录'})
  assert.equal((await cycle(root,'douyin',opt)).state,'login_required')
  assert.equal(JSON.parse(readFileSync(join(root,'data/comment-watch/douyin.json'))).state,'login_required')
  assert.equal(await cycle(root,'douyin',{...opt,load:()=>({})}),undefined)
  assert.equal((await cycle(root,'bili',{load,cw:{biliCheck:async()=>{throw Error()}}})).state,'failed')
  console.log('PASS comment-watch: author catalog, inbox, subreply, dedup, receipts, quota, login, isolation')
} finally {rmSync(root,{recursive:true,force:true})}
