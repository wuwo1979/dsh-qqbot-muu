import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir,homedir} from 'node:os'
import {Readable} from 'node:stream'
import assert from 'node:assert/strict'
const root=mkdtempSync(join(tmpdir(),'strata-control-'))
process.env.USERPROFILE=process.env.HOME=root
assert.equal(homedir(),root)
const {run}=await import('../dshqqbot/.qqbot-extensions/hooks/llm-panel.mjs')
const {paused}=await import('../dshqqbot/.qqbot-extensions/lib/strata-control.mjs')
const routes={}
await run({ctx:{webServer:{register({path,handler}){routes[path]=handler}}},dataRoot:root})
let live=true,blocked=true,calls=0
global.fetch=async(url,opts)=>{
 if(url.includes(':8180/')){
   if(!live)throw Object.assign(new Error(),{cause:{code:'ECONNREFUSED'}})
   return Response.json({data:[{id:'fixture'}]})
 }
 assert.equal(url,'http://127.0.0.1:8199/api/backend/strata/release')
 assert.equal(JSON.parse(opts.body).force,false)
 calls++
 if(!blocked)live=false
 return Response.json({ok:true})
}
async function click(action,address='127.0.0.1'){
 const req=Object.assign(Readable.from([Buffer.from(JSON.stringify({action}))]),{method:'POST',socket:{remoteAddress:address},headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'}})
 let result
 await routes['/api/qqbot-settings/llm-control'](req,{writeHead(){},end(d){result=JSON.parse(d)}})
 return result
}
try {
 assert.equal((await click('strata-pause','192.0.2.1')).ok,false)
 assert.equal(paused(),false)
 assert.equal((await click('strata-pause')).ok,false)
 assert.equal(paused(),true)
 blocked=false
 assert.equal((await click('strata-pause')).ok,true)
 assert.equal(live,false)
 assert.equal((await click('strata-pause')).ok,true)
 assert.equal(calls,2)
 assert.equal((await click('strata-resume')).ok,true)
 assert.equal(paused(),false)
 assert.equal(live,false)
 console.log('PASS floating panel release, readback, pause and explicit resume')
}finally{rmSync(root,{recursive:true,force:true})}
