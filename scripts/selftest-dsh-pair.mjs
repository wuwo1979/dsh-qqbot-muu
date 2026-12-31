import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {configOf,openPair} from '../dist/features/dsh-pair.js'
import {serve} from './dsh-pair.mjs'
const root=mkdtempSync(join(tmpdir(),'pair-sim-'))
const services=[],stores=[]
async function wait(fn) {
  for(let i=0;i<100;i++) { if(fn()) return; await sleep(50) }
  throw Error('sync timeout')
}
try {
  const nodes=['pc','x21a']
  const base=resolve(process.argv[2] || '.')
  const setup=(...args)=>execFileSync(process.execPath,[join(base,'scripts','dsh-pair-setup.mjs'),...args],{encoding:'utf8',stdio:'pipe'})
  const phoneServe=(await import(pathToFileURL(join(base,'scripts','dsh-pair.mjs')))).serve
  const prints=nodes.map(node=>setup('identity',join(root,node),node).trim().split(' ')[1])
  const [a,b]=nodes.map((node,i)=>{
    const peer=nodes[1-i],dir=join(root,node)
    const pair=fp=>setup('pair',dir,join(root,peer,'node.pem'),fp,'simulation','pc','mock',dir)
    assert.throws(()=>pair(prints[i]))
    pair(prints[1-i])
    return configOf(join(dir,'pair.json'))
  })
  const x=openPair(a),y=openPair(b)
  stores.push(x,y)
  assert.throws(()=>openPair({...a,deployment:'foreign'}))
  assert.throws(()=>x.activate())
  assert.throws(()=>x.receive({...y.frame(0),generation:'revoked'}))
  assert.throws(()=>x.receive({...y.frame(0),events:[{kind:'handoff',seq:1,body:'1'}]}))
  for(let i=0;i<20;i++) {x.append('note','pc'+i);y.append('progress','phone'+i)}
  const first=y.frame(0)
  assert.throws(()=>x.receive({...first,deployment:'foreign'}))
  assert.throws(()=>x.receive({...first,events:first.events.toReversed()}))
  assert.equal(x.info().received,0)
  x.receive(first); x.receive(first)
  assert.equal(x.info().received,16)
  assert.throws(()=>x.handoff())
  const host=serve({...a,port:0},x)
  services.push(host)
  await once(host.server,'listening')
  const connect=()=>{const client=phoneServe({...b,port:host.server.address().port},y); services.push(client); return client}
  const client=connect()
  await wait(()=>x.info().ack===20 && y.info().ack===20)
  assert.equal(x.info().received,20)
  assert.equal(y.info().received,20)
  console.log('mTLS duplex OK, 40 events per node')
  client.stop()
  await sleep(100)
  x.append('receipt','pc-offline');y.append('note','phone-offline')
  assert.throws(()=>y.activate())
  connect()
  await wait(()=>x.info().ack===21 && y.info().ack===21)
  const guard=x.activate()
  assert.throws(()=>x.handoff(),/still running/)
  assert.throws(()=>x.activate())
  guard.close()
  x.handoff()
  assert.throws(()=>x.activate())
  await wait(()=>y.info().owner===b.node)
  y.activate().close()
  y.handoff()
  await wait(()=>x.info().epoch===2)
  assert.throws(()=>y.activate())
  x.activate().close()
  execFileSync(process.execPath,['--input-type=module','-e',`
    import {guardGateway,journalMessage} from './dist/features/dsh-pair.js'
    import {initMsgHistory,bindHistoryJournal,appendMsgHistory} from './dist/features/msg-history.js'
    const dir=process.argv[1]
    guardGateway(dir+'/pair.json','mock',dir)
    initMsgHistory(dir)
    bindHistoryJournal(journalMessage)
    appendMsgHistory('c2c','private-peer',{id:'mock-id',x:'private-text',me:true})
  `,a.dir])
  await wait(()=>y.info().received===23)
  const [receipt]=y.read('pc',22)
  assert.equal(receipt.kind,'receipt')
  assert.doesNotMatch(receipt.body,/private|mock-id/)
  console.log('gateway receipt synced without raw text or identifiers')
  console.log('offline merge, gateway exclusion, failover and return OK')
} finally {
  for(const svc of services) svc.stop()
  await sleep(100)
  for(const store of stores) store.close()
  rmSync(root,{recursive:true,force:true})
}
