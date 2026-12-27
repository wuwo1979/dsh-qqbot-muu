import assert from 'node:assert/strict'
import voice from '../dshqqbot/.qqbot-extensions/tools/voice.mjs'
import {speakNow} from '../dshqqbot/.qqbot-extensions/outbound/tts-voice.mjs'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const dataRoot=mkdtempSync(join(tmpdir(),'voice-lock-'))
const endpoint='https://voice.invalid/v1/audio/speech'
const legacy={voice:'gentle',model:'index',provider:'edge',endpoint}
const calls=[]
let sent=0,offline=false
const env={caps:{dataRoot,voice:async()=>{sent++;return true}},logger:{info(){},warn(){},error(){}}}
const old=global.fetch,prior=process.env.QQBOT_MEMORY_DATA_ROOT
try{
 process.env.QQBOT_MEMORY_DATA_ROOT=dataRoot
 mkdirSync(join(dataRoot,'.qqbot-extensions'))
 writeFileSync(join(dataRoot,'.qqbot-extensions','voice-config.json'),JSON.stringify(legacy))
 global.fetch=async(url,opts)=>{
   assert.equal(url,endpoint)
   calls.push(JSON.parse(opts.body))
   return offline ? new Response('test service unavailable',{status:503}) : new Response(Buffer.alloc(24000))
 }
 const bad=await voice.run({action:'say',voice:'gentle',text:'测试拒绝换声'},env)
 assert.equal(bad.ok,false)
 assert.equal(calls.length,0)
 const r=await voice.run({action:'say',text:'默认语音测试'},env)
 assert.equal(r.ok,true,JSON.stringify(r))
 assert.equal(sent,1)
 const o=await speakNow('群聊语音测试',{dataRoot,cfg:legacy})
 assert.equal(o.ok,true,JSON.stringify(o))
 offline=true
 const fail=await speakNow('故障模拟',{dataRoot,cfg:legacy})
 assert.equal(fail.ok,false)
 assert.equal(calls.length,3)
 for(const body of calls){
   assert.equal(body.voice,'xiaolan_vox')
   assert.equal(body.model,'voxcpm')
   assert.equal(body.strict_engine,true)
 }
 console.log('PASS group + direct speech: only xiaolan_vox, reject overrides, no alternate voice on error')
}finally{
 global.fetch=old
 if(prior===undefined)delete process.env.QQBOT_MEMORY_DATA_ROOT
 else process.env.QQBOT_MEMORY_DATA_ROOT=prior
 rmSync(dataRoot,{recursive:true,force:true})
}
