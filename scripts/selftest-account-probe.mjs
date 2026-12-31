import assert from 'node:assert/strict'
import { readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as dy from '../dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs'
import { buildVersionInfo } from '../dist/shared/version-info.js'

const root = mkdtempSync(join(tmpdir(), 'dy-probe-'))
try {
  assert.equal(typeof dy.probeFailureCategory, 'function')
  const save = () => assert.ok(dy.saveCookie(root, 'sessionid=' + crypto.randomUUID()).ok)
  save()
  const saved = dy.loadCookie(root)
  assert.ok(dy.saveCookie(root,saved.raw).ok)
  assert.notEqual(dy.loadCookie(root).savedAt,saved.savedAt)
  assert.ok(!readdirSync(root).some(name=>name.includes('.bak-')))
  let calls = 0
  dy._setTransport(async () => {
    calls++
    throw Object.assign(Error('private-detail'), {code:'ENOTFOUND'})
  })
  const probe = () => dy.status(root, {budgetMs:1000})
  const [a,b] = await Promise.all([probe(),probe()])
  assert.equal(calls,1)
  assert.equal(a.category,'dns')
  assert.equal(b.loggedIn,null)
  assert.equal(a.needLogin,false)
  assert.ok(!JSON.stringify(a).includes('private-detail'))
  dy._setTransport(() => new Promise(()=>{}))
  assert.equal((await dy.status(root,{budgetMs:25})).category,'timeout')
  let finish
  dy._setTransport(() => new Promise(resolve => { finish = resolve }))
  const old = probe()
  save()
  dy._setTransport(async () => ({httpStatus:401,text:''}))
  assert.equal((await probe()).needLogin,true)
  finish({httpStatus:200,text:JSON.stringify({user:{uid:'old'}})})
  assert.equal((await old).reason,'superseded')
} finally { dy._setTransport(null); rmSync(root,{recursive:true,force:true}) }
const v = {running:'0.1.39',installed:'0.1.39',runningBuild:'a',installedBuild:'b',sourceCheckout:true}
assert.equal(buildVersionInfo(v).needRestart,false)
assert.equal(buildVersionInfo(v).contentChanged,true)
assert.equal(buildVersionInfo({...v,updateMode:'production'}).needRestart,true)
assert.equal(buildVersionInfo({...v,installed:'0.1.40'}).needRestart,true)
console.log('account probe and developer version OK')
