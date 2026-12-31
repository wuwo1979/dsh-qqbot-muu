// Isolated hardware drill only. Refuse any live account.
import {configOf,openPair} from '../dist/features/dsh-pair.js'
import {serve} from './dsh-pair.mjs'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const phone=process.argv[2]==='phone'
const dir='/data/local/tmp/muu-pair-v1'
const config=configOf(phone?'phone/pair.json':'secrets/muu-pc/pair.json')
assert.equal(config.appId,'mock')
assert.equal(config.deployment,'muu')
assert.equal(config.node,phone?'x21a':'pc')
const pair=openPair(config)
const initial=pair.info()
let svc
async function wait(fn) {
  for(let i=0;i<200;i++) { if(fn(pair.info())) return; await sleep(100) }
  throw Error('drill timeout '+JSON.stringify(pair.info()))
}
function add(count) {
  for(let i=0;i<count;i++) pair.append('note','synthetic-'+config.node+'-'+(initial.local+i+1))
}
try {
  if (phone) {
    const n=Number(process.argv[3])
    assert.equal(initial.local,Number(process.argv[4]))
    svc=serve(config,pair)
    await wait(s=>s.paired)
    add(20)
    await wait(s=>s.ack===initial.local+20 && s.received>=n+20)
    console.log('X21A synced',pair.info())
    svc.stop()
    await sleep(500)
    add(1)
    assert.throws(()=>pair.activate())
    await sleep(1800)
    svc=serve(config,pair)
    await wait(s=>s.owner==='x21a' && s.received===n+22 && s.ack===initial.local+21)
    pair.activate().close()
    pair.handoff()
    await wait(s=>s.owner==='pc' && s.ack===initial.local+22)
    console.log('X21A returned',pair.info(),'rssMiB',Math.round(process.memoryUsage().rss/1048576))
  } else {
    const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8',windowsHide:true,timeout:12000}).trim()
    const lines=adb('devices','-l').split(/\r?\n/).filter(l=>/^[\w-]+\s+device\s+.*\bmodel:vivo_X21A\s/.test(l))
    assert.equal(lines.length,1)
    const serial=lines[0].split(/\s/)[0]
    const run=(...args)=>adb('-s',serial,...args)
    if(!run('reverse','--list').split(/\r?\n/).some(x=>x.endsWith(' tcp:18443 tcp:18443')))
      run('reverse','--no-rebind','tcp:18443','tcp:18443')
    const env='cd '+dir+' && export HOME=$PWD TMPDIR=$PWD LD_LIBRARY_PATH=$PWD/arm64 PATH=$PWD/arm64:$PATH OPENSSL_CONF=/dev/null && '
    const remote=JSON.parse(run('shell',env+'node scripts/dsh-pair.mjs status phone/pair.json'))
    assert.equal(remote.owner,'pc')
    assert.equal(initial.owner,'pc')
    run('push',fileURLToPath(import.meta.url),dir+'/scripts/x21a-drill.mjs')
    svc=serve(config,pair)
    await once(svc.server,'listening')
    const started=Date.now()
    const {spawn}=await import('node:child_process')
    const child=spawn('adb',['-s',serial,'shell',env+'node scripts/x21a-drill.mjs phone '+initial.local+' '+remote.local],{stdio:'inherit',windowsHide:true})
    const exit=once(child,'exit')
    add(20)
    await wait(s=>s.received===remote.local+20 && s.ack===initial.local+20)
    console.log('PC synced',pair.info())
    await sleep(900)
    add(1)
    await wait(s=>s.ack===initial.local+21 && s.received===remote.local+21)
    const guard=pair.activate()
    assert.throws(()=>pair.handoff(),/still running/)
    guard.close()
    pair.handoff()
    assert.throws(()=>pair.activate())
    await wait(s=>s.owner==='pc' && s.epoch===initial.epoch+2)
    assert.equal((await exit)[0],0)
    console.log('PC returned',pair.info(),'elapsedMs',Date.now()-started)
  }
} finally {
  svc?.stop()
  await sleep(100)
  pair.close()
}
