import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'qqbot-restart-'))
const foreign = createServer().listen(0,'127.0.0.1')
await once(foreign, 'listening')
const file = process.env.DSH_GUARD_LOCK = join(dir, 'instance.json')
process.env.DSH_GUARD_PORT = String(foreign.address().port)
const guard = await import('../scripts/dsh-instance-guard.mjs')
try {
  const old = JSON.stringify({pid:0, cookie:'stale', startedAt:1})
  writeFileSync(file, old)
  const busy = await guard.ensureSingleInstance({keepServer:true})
  assert.equal(busy.ok, false)
  assert.equal(readFileSync(file,'utf8') === old, true, '端口被占用时不能写入新 cookie')
  await new Promise(resolve => foreign.close(resolve))
  writeFileSync(file,JSON.stringify({pid:process.ppid,startedAt:Date.now(),cookie:'other'}))
  assert.equal((await guard.ensureSingleInstance()).ok,false,'重启间隔短也不能共用其他进程的锁')
  assert.equal(JSON.parse(readFileSync(file)).pid,process.ppid)
  writeFileSync(file,old)
  const host = join(dir,'.qqbot','bot-host.lock')
  const [current,second] = await Promise.all([1,2].map(()=>guard.ensureSingleInstance({dataRoot:dir})))
  assert.equal(second.cookie,current.cookie)
  assert.equal(JSON.parse(readFileSync(host)).pid,process.pid)
  assert.equal(guard.isDesktopWorker('node.exe',{ELECTRON_RUN_AS_NODE:'1'},2),false)
  assert.equal(guard.isDesktopWorker('DSH Desktop.exe',{},2),false)
  assert.equal(guard.isDesktopWorker('DSH Desktop.exe',{ELECTRON_RUN_AS_NODE:'1'},2),true)
  const script = new URL('./dsh-instance-guard.mjs', import.meta.url)
  const report = execFileSync(process.execPath,[fileURLToPath(script),'--check'],{encoding:'utf8',windowsHide:true})
  assert.ok(!report.includes(current.cookie) && JSON.parse(report).instance==='live')
  current.release()
  current.release()
  assert.ok(existsSync(host))
  assert.ok(current.ok && current.cookie && current.cookie !== 'stale')
  assert.equal(guard.verifyOwnership().ok, true)
  second.release()
  assert.ok(!existsSync(host))
  assert.ok(!existsSync(file) || !JSON.parse(readFileSync(file,'utf8')).cookie, '退出应清除自己的实例 cookie')
  // 用临时子进程模拟异常退出，真实占用端口，验证旧锁接管，不操作运行中的 DSH。
  const fixture = 'const g=await import('+JSON.stringify(script.href)+');' +
    'const r=await g.ensureSingleInstance({dataRoot:process.argv[1]});' +
    'if(!r.ok) process.exit(1);process.send("ready");setInterval(()=>{},1000)'
  const child=spawn(process.execPath,['--input-type=module','-e',fixture,dir],
    {windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],timeout:8000})
  const ended=once(child,'exit')
  try {
    assert.deepEqual(await Promise.race([once(child,'message'),ended]).then(x=>x[0]),'ready')
    assert.equal((await guard.ensureSingleInstance({dataRoot:dir})).ok,false)
    assert.equal(JSON.parse(readFileSync(file)).pid,child.pid)
  } finally {child.kill(); await ended}
  const oldCookie=JSON.parse(readFileSync(file)).cookie
  const staleHost=readFileSync(host,'utf8')
  const staleFile=readFileSync(file,'utf8')
  writeFileSync(host,JSON.stringify({pid:process.ppid,at:Date.now()}))
  assert.equal((await guard.inspectInstances(dir,true)).reason,'LIVE_OR_UNKNOWN')
  assert.equal((await guard.ensureSingleInstance({dataRoot:dir})).ok,false)
  assert.equal(readFileSync(file,'utf8'),staleFile)
  writeFileSync(host,staleHost)
  assert.deepEqual((await guard.inspectInstances(dir,true)).removed,['instance','bot'])
  assert.ok(!existsSync(file) && !existsSync(host))
  writeFileSync(file,staleFile)
  writeFileSync(host,staleHost)
  const next=await guard.ensureSingleInstance({dataRoot:dir})
  assert.ok(next.ok && next.cookie!==oldCookie)
  next.release()
  // 模拟 Desktop IPC 和父进程死亡信号，只在临时 Node 子进程里加速采样。
  const orphanFixture = [
    "Object.defineProperty(process,'execPath',{value:'DSH Desktop.exe'})",
    "process.env.ELECTRON_RUN_AS_NODE='1'",
    "for(const k of ['INVOCATION_ID','pm_id','QQBOT_GUARD_MODE','DSH_GUARD_ORPHAN_EXIT'])delete process.env[k]",
    "const timer=globalThis.setInterval",
    "globalThis.setInterval=(fn,ms)=>timer(fn,ms===15000?30:ms)",
    "const g=await import("+JSON.stringify(script.href)+")",
    "const r=await g.ensureSingleInstance({dataRoot:process.argv[1]})",
    "if(!r.ok) process.exit(1)",
    "process.kill=()=>{throw Object.assign(Error(),{code:'ESRCH'})}",
    "process.disconnect()",
    "setTimeout(()=>process.exit(2),1500)"
  ].join(';')
  const orphan=spawn(process.execPath,['--input-type=module','-e',orphanFixture,dir],
    {windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],timeout:5000})
  assert.equal((await once(orphan,'exit'))[0],0)
  assert.ok(!existsSync(file) && !existsSync(host))
  const final=await guard.ensureSingleInstance({dataRoot:dir})
  assert.ok(final.ok)
  const replacement=JSON.stringify({pid:process.pid,cookie:'replacement'})
  writeFileSync(file,replacement)
  writeFileSync(host,replacement)
  assert.equal(guard.verifyOwnership().ok,false)
  final.release()
  assert.equal(readFileSync(file,'utf8'),replacement)
  assert.equal(readFileSync(host,'utf8'),replacement)
  console.log('PASS: busy port, rapid restart, shared leases, crash recovery, cookie ownership and clean exit')
} finally {
  foreign.close()
  guard.releaseLock()
  rmSync(dir, {recursive:true,force:true})
}
