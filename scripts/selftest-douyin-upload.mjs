import assert from 'node:assert/strict'
import {listVoices} from '../dshqqbot/.qqbot-extensions/lib/tts-core.mjs'
import * as dy from '../dshqqbot/.qqbot-extensions/lib/publish-douyin.mjs'
import {accountRefOf,sha256File} from '../dshqqbot/.qqbot-extensions/lib/publish-center.mjs'
import {fileURLToPath} from 'node:url'
assert.deepEqual(listVoices().map(x=>x.id),['xiaolan_vox'])
const file=fileURLToPath(import.meta.url)
const task={accountRef:accountRefOf('douyin','fixture'),masterHash:sha256File(file)}
const sent=[]
let uid='fixture',inputs=1
const page={
 async send(cmd,p){
   if(cmd==='DOM.getDocument')return {root:{nodeId:1}}
   if(cmd==='DOM.querySelectorAll')return {nodeIds:Array(inputs).fill(7)}
   if(cmd==='DOM.setFileInputFiles'){sent.push(p);return {}}
   throw Error(cmd)
 },
 async eval(expr){
   if(expr.includes('/pc/user/info/'))return {uid}
   if(expr.startsWith('location.origin==='))return true
   return {origin:'https://creator.douyin.com',pageKind:'publish',hasEditor:true,hasTitle:true,flags:{hasUploadedVideo:true}}
 }
}
const upload=()=>dy.uploadFromBlank(page,{url:'https://creator.douyin.com/creator-micro/content/upload'},task,file)
uid='other'
await assert.rejects(upload,{code:'account_mismatch'})
uid='fixture';inputs=2
await assert.rejects(upload,{code:'video_input_ambiguous'})
inputs=1;const hash=task.masterHash;task.masterHash='stale'
await assert.rejects(upload,{code:'master_hash_mismatch'})
assert.equal(sent.length,0)
task.masterHash=hash
assert.equal((await upload()).pageKind,'publish')
assert.deepEqual(sent,[{nodeId:7,files:[file]}])
console.log('PASS voice list, account binding, ambiguous input, hash drift, single upload and ready editor')
