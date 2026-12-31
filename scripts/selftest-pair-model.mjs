import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const root=mkdtempSync(join(tmpdir(),'pair-llm-'))
try {
  process.env.QQBOT_TRACE_LOG=join(root,'trace')
  process.env.QQBOT_PAIR_CONFIG=join(root,'pair.json')
  process.env.COMPUTE_PANEL='http://127.0.0.1:8199'
  process.env.STRATA_ENGINE='http://127.0.0.1:8180'
  process.env.STRATA_PROXY='https://foreign.invalid'
  let calls=0,redirect
  globalThis.fetch=async (url,opts)=>{
    calls++
    redirect=opts.redirect
    return Response.json(url.endsWith('/models') ? {data:[{id:'mock'}]} : {choices:[{message:{content:'invalid-json'}}]})
  }
  const run=mod=>mod.executeLocalLlm({dataRoot:root,input:'synthetic',model:'mock',expectedSchema:'json',waitForCompletion:false})
  const module='../dshqqbot/.qqbot-extensions/lib/local-exec.mjs'
  const denied=await run(await import(module+'?foreign'))
  assert.equal(calls,0)
  assert.equal(denied.ok,false)
  process.env.STRATA_PROXY='http://127.0.0.1:8080'
  const invalid=await run(await import(module+'?local'))
  assert.equal(calls,2)
  assert.equal(redirect,'error')
  assert.equal(invalid.ok,false)
  assert.equal(invalid.state,'failed')
  console.log('paired model isolation and invalid JSON OK')
} finally {rmSync(root,{recursive:true,force:true})}
