import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {historyPage,pullHistory} from './x21a-history.mjs'
import {fingerprint,validateTransfer} from './x21a-live.mjs'
const root=mkdtempSync(join(tmpdir(),'x21a-live-'))
const marker={account:fingerprint('mock'),id:'a'.repeat(64),epoch:2,leaseExpiresAt:Date.now()+30000,care:{priority:[],priorityPeople:['person']}}
const settings={appId:'mock',appSecret:true,disabled:true}
try{
  assert.throws(()=>validateTransfer({...marker,leaseExpiresAt:undefined},settings))
  validateTransfer(marker,settings,{enabled:false,epoch:1})
  assert.throws(()=>validateTransfer(marker,settings,{enabled:false,epoch:2}))
  assert.throws(()=>validateTransfer(marker,settings,{enabled:true,epoch:1}))
  assert.throws(()=>validateTransfer(marker,{...settings,appId:'other'}))
  assert.throws(()=>validateTransfer({...marker,care:{priority:['*'],priorityPeople:[]}},settings))
  const dir=join(root,'.qqbot/msg-history/c2c_person')
  mkdirSync(dir,{recursive:true})
  const rows=Array.from({length:450},(_,i)=>JSON.stringify({id:String(i>>1),t:Date.now(),x:'模拟'.repeat(100),me:i%2===1}))
  writeFileSync(join(dir,'2026-12-29.jsonl'),rows.join('\n')+'\n{"partial":')
  const pull=()=>pullHistory(join(root,'test.db'),marker.account,c=>({account:marker.account,...historyPage(root,c)}))
  assert.equal((await pull()).added,450)
  assert.equal((await pull()).added,0)
  await assert.rejects(pullHistory(join(root,'test.db'),marker.account,()=>({done:true,account:'other'})))
  console.log('PASS exclusive ownership, care scope, account match, paged history, partial tail and dedupe')
}finally{rmSync(root,{recursive:true,force:true})}
