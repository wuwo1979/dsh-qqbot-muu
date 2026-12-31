// 临时证书 + 回环 HTTPS + 替代命令。不读取真实配对、账号或系统服务。
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {X509Certificate} from 'node:crypto'
import {defaultHaState,saveHaState} from '../dist/features/ha-authority.js'
import {withRecoveryLedger,planRecovery,finishRecovery,setRecoveryEnabled,faultKeyOf,recoveryLedgerPath} from '../dist/features/ha-recovery.js'
import {holdGuardian} from './dsh-ha.mjs'
import {assistCall,monitorAssist} from './ha-assist-client.mjs'
import {startAssistServer} from './dsh-ha-assist.mjs'

const root=mkdtempSync(join(tmpdir(),'assist-'))
const until=new Date(Date.now()+300000).toISOString()
let server
function node(id,peer){
  const dir=join(root,id)
  mkdirSync(dir)
  writeFileSync(join(dir,'test.cnf'),'[req]\ndistinguished_name=dn\n[dn]\n')
  execFileSync('openssl',['req','-config','test.cnf','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+id,'-keyout','node.key','-out','node.pem'],{cwd:dir,stdio:'ignore'})
  return {dir,cert:readFileSync(join(dir,'node.pem')),node:id,primary:'host',peer,deployment:'isolation'}
}
try {
  const first=holdGuardian(root)
  assert.throws(()=>holdGuardian(root))
  first.close()
  holdGuardian(root).close()
  const cfg=node('host','mobile'), mobile=node('mobile','host')
  for(const [a,b] of [[cfg,mobile],[mobile,cfg]]){a.ca=b.cert;a.pin=new X509Certificate(a.ca).fingerprint256}
  cfg.recovery={enabled:true,assist:{enabled:true,until},guardianCommand:'guardian',command:'business',readyTimeoutMs:50}
  const state={...defaultHaState({...cfg,standby:'mobile'}),appId:'test'}
  const dead=Number(execFileSync(process.execPath,['-p','process.pid']))
  state.guardian={pid:dead,at:new Date(Date.now()-60000).toISOString()}
  const save=()=>saveHaState(root,state)
  save()
  const heartbeat=(online,stopping=false)=>writeFileSync(join(root,'.qqbot','gateway-heartbeat.json'),
    JSON.stringify({appId:'test',online,stopping,pid:process.pid,at:new Date().toISOString()}))
  heartbeat(true)
  const runs=[]
  const host='127.0.0.1'
  server=startAssistServer({cfg,host,port:0,dataRoot:root,log:null,commandRunner:async cmd=>{
    runs.push(cmd)
    if(cmd==='guardian'){state.guardian={pid:process.pid,at:new Date().toISOString()};save()}
    else heartbeat(true)
    return {ok:true,code:0}
  }})
  await once(server,'listening')
  const addr={host,port:server.address().port}
  const call=body=>assistCall(mobile,addr,body)
  await assert.rejects(assistCall({...mobile,pin:'wrong'},addr))
  const plan=await call()
  assert.equal(plan.action,'restart-guardian')
  const req={...plan,executor:'mobile',deployment:cfg.deployment,primary:'host',authorization:{assist:true,node:'mobile',expiresAt:plan.expiresAt}}
  await assert.rejects(call({...req,deployment:'other'}))
  await assert.rejects(call({...req,action:'restart-business'}))
  await assert.rejects(call({...req,authorization:{...req.authorization,expiresAt:1}}))
  state.pause='maintenance';save()
  await assert.rejects(call(req))
  state.pause='none';state.epoch++;save()
  await assert.rejects(call(req))
  assert.deepEqual(runs,[])
  const monitor=()=>monitorAssist(mobile,()=>true,(pair,opt,body)=>assistCall(pair,addr,body))
  await monitor().tick()
  assert.deepEqual(runs,[])
  writeFileSync(join(mobile.dir,'assist.json'),JSON.stringify({enabled:true,host:'100.64.0.1',until}))
  const m=monitor()
  await Promise.all([m.tick(),m.tick()])
  assert.match(m.status(),/守护已恢复/)
  assert.deepEqual(runs,['guardian'])
  assert.equal((await call()).reason,'healthy')
  heartbeat(false)
  assert.equal((await call()).reason,'local')
  const faultKey=faultKeyOf({deployment:cfg.deployment,node:cfg.node,scope:state.appId})
  withRecoveryLedger(root,l=>{
    const now=Date.now()-130000
    const p=planRecovery(l,{executor:cfg.node,faultKey,now})
    finishRecovery(l,{opId:p.op.id,fence:p.fence,ok:false,now:now+1000})
  })
  const next=await call()
  assert.equal(next.action,'restart-business')
  const biz={...req,...next,faultKey:'attacker-supplied'}
  const res=await Promise.all([call(biz),call(biz)])
  assert.equal(res.filter(r=>r.ok).length,1)
  assert.deepEqual(runs,['guardian','business'])
  assert.equal(JSON.parse(readFileSync(recoveryLedgerPath(root))).ops.at(-1).faultKey,faultKey)
  heartbeat(false,true)
  assert.equal((await call()).reason,'stopped')
  heartbeat(false)
  setRecoveryEnabled(root,false)
  await assert.rejects(call(biz))
  writeFileSync(recoveryLedgerPath(root),'bad')
  await assert.rejects(call())
  assert.equal(runs.length,2)
  console.log('PASS mTLS: pin, identity, expiry, maintenance, epoch, guardian, gateway, budgets, dedupe, stop, corrupt ledger')
} finally {
  server?.close()
  rmSync(root,{recursive:true,force:true})
}
