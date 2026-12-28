// DSH 实例协调。只管理自己的租约；端口占用、PID、进程名都不是结束别人的授权。
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { randomUUID, createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 2026-12-01：这个文件以前直接调 __repoRoot()，但那是 bootstrap 里的局部函数 —— 独立脚本里没有，
 *  于是启动日志一直刷「单实例守护失败：__repoRoot is not defined」，旧进程没人清（会双回复）。
 *  这里自己解析：环境变量 > 安装副本里的 repo-root 指针 > 脚本所在仓库根。 */
function resolveRepoRoot() {
  const envRoot = String(process.env.QQBOT_REPO_ROOT || process.env.QQBOT_ROOT || '').trim()
  if (envRoot) return envRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  let root = ''
  try { root = dirname(dirname(fileURLToPath(import.meta.url))) } catch { root = process.cwd() }
  try {
    const j = JSON.parse(readFileSync(join(root, 'config', 'repo-root.json'), 'utf8'))
    if (j && j.root) return String(j.root).replace(/\\/g, '/').replace(/\/+$/, '')
  } catch { /* 没有指针就用脚本位置 */ }
  return String(root || process.cwd()).replace(/\\/g, '/').replace(/\/+$/, '')
}

const DATA_ROOT = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim()
  || (resolveRepoRoot() + '/dshqqbot')

export const LOCK_PORT = Number(process.env.DSH_GUARD_PORT || 4789)
export const LOCK_FILE = process.env.DSH_GUARD_LOCK || DATA_ROOT + '/.qqbot/dsh-instance.json'


const slots = globalThis[Symbol.for('qqbot.instance-guard.v2')] ??= new Map()
const startedAt = Math.round(Date.now() - process.uptime()*1000)
const parent = process.ppid

function read(file) {
  try { return JSON.parse(readFileSync(file,'utf8')) }
  catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e }
}

function write(file,data) {
  mkdirSync(dirname(file),{recursive:true})
  const tmp = file+'.'+randomUUID()+'.tmp'
  try {
    writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
    renameSync(tmp,file)
  } finally { try {unlinkSync(tmp)} catch {} }
}

function probe(pid) {
  if (!Number.isSafeInteger(pid) || pid<=0) return 'unknown'
  try { process.kill(pid,0); return 'live' }
  catch (e) { return e.code==='ESRCH' ? 'dead' : 'unknown' }
}
function alive(pid) {
  return probe(pid)!=='dead' // 权限不足不等于进程不存在
}

// 仅识别 Desktop 派生的 Node 工作进程。主窗口、独立服务、普通 Node 永不自退。
export function isDesktopWorker(exe,env,ppid) {
  return ppid>1 && /^DSH Desktop(?:\.exe)?$/i.test(basename(exe)) &&
    env.ELECTRON_RUN_AS_NODE==='1' && !env.INVOCATION_ID && !env.pm_id &&
    env.QQBOT_GUARD_MODE!=='supervised' && env.DSH_GUARD_ORPHAN_EXIT!=='0'
}
// 要有真实的宿主 IPC 关系，避免把从交互终端启动的独立服务当成子工作进程。
const worker = isDesktopWorker(process.execPath,process.env,parent) && process.connected===true && alive(parent)

function location(root) {
  const file = resolve(process.env.DSH_GUARD_LOCK || join(root || DATA_ROOT,'.qqbot','dsh-instance.json'))
  // 独立数据根不能互相占用默认端口。
  const key = process.platform==='win32' ? file.toLowerCase() : file
  const port = (process.env.DSH_GUARD_PORT || file===resolve(LOCK_FILE)) ? LOCK_PORT
    : 20000 + createHash('sha256').update(key).digest().readUInt16BE(0)%20000
  return {file,key,port}
}

function listen(port) {
  return new Promise((resolve,reject)=>{
    if (!Number.isInteger(port) || port<1 || port>65535) return reject(Error('invalid port'))
    const server=createServer(socket=>socket.destroy())
    server.once('error',reject)
    server.listen({port,host:'127.0.0.1',exclusive:true},()=>{
      server.unref()
      resolve(server)
    })
  })
}

function owns(file,cookie) {
  try {
    const lock=read(file)
    return !!cookie && lock?.pid===process.pid && lock.cookie===cookie
  } catch {return false}
}
function removeOwned(file,cookie) {
  if (owns(file,cookie)) try { unlinkSync(file) } catch {}
}

function close(slot) {
  if (slots.get(slot.key)!==slot) return
  slots.delete(slot.key)
  clearInterval(slot.timer)
  process.off('exit',slot.exit)
  for (const file of slot.hosts.keys()) removeOwned(file,slot.cookie)
  removeOwned(slot.file,slot.cookie)
  slot.server?.close()
}

async function acquire(slot) {
  const {file,port,cookie}=slot
  slot.server=await listen(port)
  const prev=read(file)
  if (prev?.pid && !prev.releasedAt && prev.pid!==process.pid && alive(prev.pid))
    throw Object.assign(Error('live owner'),{code:'LIVE_OWNER'})
  write(file,{pid:process.pid,cookie,port,startedAt})
  process.once('exit',slot.exit)
  let missing=0
  slot.timer=setInterval(()=>{
    if (!owns(file,cookie)) return
    if (worker && !process.connected && !alive(parent)) {
      // 两次采样都确认启动时的 Desktop 父进程已消失，且仍持有自己这一代的锁。
      if (++missing>=2) {
        console.warn('[instance] Desktop 父进程已退出，清理本工作进程')
        process.exit(0)
      }
    } else missing=0
    for (const host of slot.hosts.keys()) {
      if (owns(host,cookie)) try { heartbeat(slot,host) } catch {}
    }
  },15000)
  slot.timer.unref()
}
function heartbeat(slot,file) {
  write(file,{pid:process.pid,cookie:slot.cookie,at:Date.now(),startedAt})
}

// 同一进程多个账号、热重载、微信桥复用一次监听。最后一个使用者退出才释放。
export async function ensureSingleInstance({dataRoot,keepServer=true}={}) {
  const loc=location(dataRoot)
  const host=dataRoot && resolve(dataRoot,'.qqbot','bot-host.lock')
  if (host) {
    try {
      const existing=read(host)
      if (existing?.at && existing.pid!==process.pid && alive(existing.pid))
        return {ok:false,reason:'LIVE_BOT',killed:[]}
    } catch { return {ok:false,reason:'HOST_LOCK_FAILED',killed:[]} }
  }
  let slot=slots.get(loc.key)
  const reused=!!slot
  if (!slot) {
    slot={...loc,cookie:randomUUID(),refs:0,hosts:new Map(),exit:()=>close(slot)}
    slots.set(loc.key,slot)
    slot.ready=acquire(slot).catch(e=>{close(slot);throw e})
  }
  try { await slot.ready }
  catch (e) {return {ok:false,reason:e.code || 'LOCK_FAILED',port:loc.port,killed:[]}}
  if (!owns(slot.file,slot.cookie)) {
    if (!slot.refs) close(slot)
    return {ok:false,reason:'LOST_LOCK',killed:[]}
  }
  if (host) {
    try {
      const prev=read(host)
      if (prev?.pid!==process.pid && prev?.at && alive(prev.pid))
        throw Object.assign(Error('live bot'),{code:'LIVE_BOT'})
      heartbeat(slot,host)
      slot.hosts.set(host,(slot.hosts.get(host)||0)+1)
    } catch(e) {
      if (!slot.refs) close(slot)
      return {ok:false,reason:e.code || 'HOST_LOCK_FAILED',killed:[]}
    }
  }
  slot.refs++
  let released=false
  const release=()=>{
    if (released) return
    released=true
    if (host) {
      const count=slot.hosts.get(host)-1
      if (count>0) slot.hosts.set(host,count)
      else {slot.hosts.delete(host);removeOwned(host,slot.cookie)}
    }
    if (--slot.refs===0) close(slot)
  }
  if (!keepServer) release()
  return {ok:true,reused,cookie:slot.cookie,port:slot.port,killed:[],release}
}

export function verifyOwnership(dataRoot) {
  const {key,file}=location(dataRoot)
  const slot=slots.get(key)
  return {ok:!!slot?.server?.listening && owns(file,slot.cookie)}
}

export function releaseLock(dataRoot) {
  const slot=slots.get(location(dataRoot).key)
  if (slot) close(slot)
}

// 离线清理只处理已识别的两种锁，任一进程无法确认已退出时保留两份现场。
function inspect(file,host) {
  try {
    const raw=readFileSync(file,'utf8')
    const lock=JSON.parse(raw)
    const valid=host ? Number.isFinite(lock.at) :
      typeof lock.cookie==='string' && Number.isInteger(lock.port) && Number.isFinite(lock.startedAt)
    return {file,raw,pid:lock.pid,state:valid ? probe(lock.pid) : 'unknown'}
  } catch(e) {return {file,state:e.code==='ENOENT' ? 'absent' : 'unknown'}}
}

export async function inspectInstances(root=DATA_ROOT,clean=false) {
  const {file,port}=location(root)
  const host=resolve(root,'.qqbot','bot-host.lock')
  let server
  const removed=[]
  try {
    if (clean) server=await listen(port)
    const [instance,bot]=[inspect(file,false),inspect(host,true)]
    const report={port,pid:instance.pid,instance:instance.state,bot:bot.state,removed}
    if (!clean) return report
    if ([instance,bot].some(x=>!['absent','dead'].includes(x.state)))
      return {...report,reason:'LIVE_OR_UNKNOWN'}
    for (const row of [instance,bot]) {
      if (row.state==='absent') continue
      if (readFileSync(row.file,'utf8')!==row.raw || probe(row.pid)!=='dead')
        return {...report,reason:'CHANGED'}
      unlinkSync(row.file)
      removed.push(row===bot?'bot':'instance')
    }
    return report
  } catch(e) {return {port,removed,reason:e.code || 'CHECK_FAILED'}}
  finally {server?.close()}
}

// 默认只读，不打印实例 cookie。
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const root=process.argv.find(x=>x.startsWith('--data-root='))?.slice(12)
  const result=await inspectInstances(root,process.argv.includes('--clean-stale'))
  console.log(JSON.stringify(result))
  if (result.reason) process.exitCode=1
}
