import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {registry,snapshot,cameraJob} from './ha-nodes.mjs'
import {inboxPage,persistAccepted} from '../dist/features/ha-inbox.js'
import {pullInbox} from './x21a-history.mjs'
import {openDuplexJournal,outgoingPage,confirmPage,appendEvent} from './dsh-duplex-core.mjs'
import {leaseValid} from './x21a-live.mjs'
import {handleCamera,cameraIntent} from '../dist/features/ha-camera.js'
const msg={kind:'c2c',senderId:'fixture',messageId:'1',content:'请用副机摄像头拍一张照片'}
assert(cameraIntent(msg))
assert(!cameraIntent({...msg,kind:'group'}))
assert(!cameraIntent({...msg,content:'不要用副机拍照'}))
assert(!cameraIntent({...msg,senderIsBot:true}))
const root=mkdtempSync(join(tmpdir(),'ha-test-'))
try{
  const data=join(root,'dshqqbot'),privateDir=join(root,'secrets','muu-pc')
  for(const p of [privateDir,join(root,'scripts'),join(data,'.qqbot')])mkdirSync(p,{recursive:true})
  const {defaultHaState,saveHaState}=await import('../dist/features/ha-authority.js')
  saveHaState(data,{...defaultHaState(),appId:'fixture'})
  writeFileSync(join(privateDir,'ha.json'),JSON.stringify({camera:{enabled:true,appId:'fixture',privateSenders:['fixture']}}))
  writeFileSync(join(root,'scripts','dsh-ha.mjs'),"export const businessAppId=()=> 'fixture'; export async function captureDevicePhoto(){return {file:'fake.jpg'}}")
  const sent=[]
  const ctx={message:msg,stop(){},bot:{sendText:async(t,s)=>sent.push('text'),sendImage:async(t,s)=>{sent.push(s.localPath);return {id:'fixture'}}}}
  for(let i=0;i<2;i++)await handleCamera(ctx,{appId:'fixture'},data,console)
  assert.deepEqual(sent,['text','fake.jpg'])
  await handleCamera({...ctx,message:{...msg,senderId:'other'}},{appId:'fixture'},data,console)
  assert.deepEqual(sent,['text','fake.jpg','text'])
  const cfg={node:'pc',peer:'phone'}
  const spec={id:'second',priority:5,host:'100.64.0.2'}
  assert.throws(()=>registry(cfg,[spec,spec]))
  assert.throws(()=>registry(cfg,[{...spec,host:'127.0.0.1'}]))
  const [n]=registry(cfg,[spec])
  assert.equal(snapshot(n,{webReady:true,qq:{online:true}},'pc').role,'权限冲突')
  assert.equal(snapshot(n,{webReady:true,qq:{enabled:false}},'pc').role,'热备用')
  assert.equal(snapshot(n,null,'pc').observedAt,null)
  assert(!leaseValid({enabled:true}))
  let calls=0
  const shot=()=>{calls++;return {ok:true,out:'fixture'}}
  const a=cameraJob('one',null,shot)
  assert(a.pending)
  assert.equal(cameraJob('one',null,shot).id,a.id)
  assert(!cameraJob('two',a.id).ok)
  await new Promise(setImmediate)
  assert.equal(cameraJob('one',a.id).out,'fixture')
  assert.equal(calls,1)
  const db=openDuplexJournal(join(root,'events.sqlite'))
  for(let i=1;i<=35;i++)appendEvent(db,'pc',i,'heartbeat','{}')
  appendEvent(db,'phone',1,'heartbeat','{}')
  for(const expected of [16,32,35]){
    const page=outgoingPage(db,'pc','phone')
    assert.equal(page.at(-1).seq,expected)
    assert.deepEqual(page,outgoingPage(db,'pc','phone'))
    confirmPage(db,'pc','phone',expected)
  }
  assert.throws(()=>confirmPage(db,'pc','phone',36))
  assert.equal(outgoingPage(db,'pc','phone').length,0)
  db.close()
  const account=createHash('sha256').update('fixture').digest('hex')
  const path=join(root,'recovery.sqlite')
  for(let i=0;i<70;i++)persistAccepted(root,'fixture',{messageId:String(i%67),kind:'c2c',senderId:'peer',content:'no reply'})
  let reads=0
  const pull=()=>pullInbox(path,account,async cursor=>{
    if(++reads===2)throw Error('offline')
    return {account,...inboxPage(root,account,cursor)}
  })
  await assert.rejects(pull(),/offline/)
  assert.equal(await pull(),35)
  assert.equal(await pull(),0)
  const rec=new DatabaseSync(path)
  assert.equal(rec.prepare('SELECT COUNT(*) n FROM mobile_messages').get().n,67)
  rec.close()
  await assert.rejects(pullInbox(path,account,async()=>({account:'foreign',done:true})))
  const src=readFileSync(new URL('./x21a-service.mjs',import.meta.url),'utf8')
  new Function(src.split('<script>')[1].split('</script>')[0])
  console.log('PASS nodes, lease, simulated camera, asymmetric ACK, 67 unanswered messages, offline retry, account isolation, console JS')
}finally{rmSync(root,{recursive:true,force:true})}
