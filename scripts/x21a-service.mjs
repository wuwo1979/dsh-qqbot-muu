// Termux private service. The older ADB staging tree remains a mock-only test route.
import {createServer} from 'node:https'
import {createServer as createHttpServer} from 'node:http'
import {renameSync,unlinkSync,createReadStream,readFileSync,writeFileSync,mkdirSync,readdirSync,statSync,existsSync} from 'node:fs'
import {randomBytes,createHash} from 'node:crypto'
import {resolve,join,basename} from 'node:path'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'
import {configOf} from '../dist/features/dsh-pair.js'

import {applyControl,configure,account,owner,enable,disable,gateway,leaseValid,renew,handlePhoneControl,handleHandbackRequest,observePeerHeartbeat,cachedAck,controlPaused,readControl,applyArbiterGrant,applyArbiterRenewal,fenceArbiterGrant,fingerprint,phoneWorkState,archiveReleasedHandback,freezeAdmission,clearAdmissionFreeze,wxOwner,wxLeaseValid,enableWx,disableWx,releaseArbiterWechat,nodeId,nodePublicKeyPem,releaseWxForHandoff,renewWx,submitWxDelegation,signDelegatedRenewal} from './x21a-live.mjs'
import {createArbiterClient} from './ha-arbiter-client.mjs'
import {phoneBuildId} from './ha-module.mjs'
const root=process.cwd()
let startupDigest=null
try{startupDigest=phoneBuildId(f=>readFileSync(f),createHash('sha256'))}catch{}
process.umask(0o077)
let switching=false
let diagnostic=[]
function note(buf){
  if(!leaseValid(owner())||phase==='ready')return
  for(const l of String(buf).split('\n')){
    const text=l.replace(/\x1b\[[0-9;]*m/g,'').trim()
    if(!text||/secret|cookie|token|passw|api.key|^at |https?:|^\s*[\[{]/i.test(text))continue
    if(!/dsh:|error|failed|cannot|not found|plugin|profile|missing|unknown|bundle|invalid|cannot|patch|module|无法|失败|缺少|错误/i.test(text))continue
    diagnostic.push(/Cannot find (package|module)/i.test(text)?'dependency-missing':/profile|plugin|patch/i.test(text)?'configuration-error':'startup-error')
    diagnostic=diagnostic.slice(-10)
  }
}
const c=configOf('phone/pair.json')
if(process.platform!=='android' || !['x21a','tb132fu'].includes(c.node) || c.appId!=='mock') throw Error('unexpected installation')
const system=promisify(execFile)
const sysEnv={PATH:'/system/bin:/system/xbin',ANDROID_ROOT:'/system',ANDROID_DATA:'/data'}
const native=(bin,...args)=>system('/system/bin/'+bin,args,{env:sysEnv,timeout:12000})
const shell=cmd=>system('/system/bin/sh',['-c',cmd],{env:sysEnv,timeout:12000,maxBuffer:4*1024*1024}).then(r=>r.stdout).catch(()=>'')
const CAMERA_DIR=['/storage/emulated/0/DCIM/Camera','/sdcard/DCIM/Camera'].find(p=>{try{readdirSync(p);return true}catch{return false}})
// adb shell 身份 uid=2000 可以注入按键（input/am）；Termux 应用身份不具备 INJECT_EVENTS，拍照改走 termux-api 客户端。
const appMode=!(process.getuid && process.getuid()===2000)
const PHOTO_DIR=appMode?resolve(root,'camera'):CAMERA_DIR

let child,launchUrl='',phase='idle',lastError='',started=0,failures=0,retry,wanted=false,serviceStarted=Date.now()
let lastPhoto=null,cameraBusy=false
let handbackFrozen=false,lastChildInfo=null,lastWorkSnapshot=null
const workSnapshotFile=resolve('standby/phone-work-final.json')
const standby=resolve('standby')
// ---------- 副机独立微信桥/消费者（与 QQ 业务权分离） ----------
let wxChild=null,wxRetry=null,wxFailures=0,wxStarted=0,wxLastError='',wxTokenCache=''
const wxBridgeDir=resolve('probe/qq/wechat-bridge')
const wxServer=join(wxBridgeDir,'server.mjs')
const wxConfig=join(wxBridgeDir,'config.phone.json')
const wxPortFile=join(wxBridgeDir,'.port')
const wxPidFile=join(wxBridgeDir,'.service.pid')
const wxWorkFile=resolve('standby/dsh-wechat-muu/work.json')
function wxToken(){
  try{
    const f=join(standby,'wcx-token.txt')
    if((statSync(standby).mode&0o077)||(statSync(f).mode&0o077))return ''
    const v=readFileSync(f,'utf8').trim()
    return v.length>=8?v:''
  }catch{return ''}
}
function readWxWork(){
  try{const w=JSON.parse(readFileSync(wxWorkFile,'utf8'));return w&&typeof w==='object'?w:null}catch{return null}
}
function wxSafeOwner(){try{return wxOwner()}catch{return null}}
function wxStateInfo(){
  const grant=wxSafeOwner(),work=readWxWork()
  const authorized=wxLeaseValid(grant)
  const fresh=!!work&&Date.now()-Number(work.at||0)<30000
  const inFlight=fresh?Math.max(0,Number(work.inFlight)||0):0
  const queued=fresh?Math.max(0,Number(work.queued)||0):0
  return {
    enabled:!!grant?.enabled,
    authorized,
    epoch:Number.isSafeInteger(grant?.epoch)?grant.epoch:0,
    leaseExpiresAt:Number.isSafeInteger(grant?.leaseExpiresAt)?grant.leaseExpiresAt:0,
    grantId:grant?.grantId||grant?.id||'',
    grant:grant?.grant||null,
    handoff:grant?.enabled===false&&grant?.handoff?grant.handoff:null,
    account:grant?.account||fingerprint(account().appId),
    bridgeRunning:!!wxChild,
    bridgePid:wxChild?.pid||0,
    bridgeReachable:fresh&&work?.bridgeReachable===true,
    lastPollAt:fresh?Number(work.lastPollAt||0):0,
    workFresh:fresh,
    inFlight,
    queued,
    work:work||null,
    error:wxLastError||'',
    nodePublicKey:nodePublicKeyPem()
  }
}
function wxPort(){
  try{const p=Number(readFileSync(wxPortFile,'utf8').trim());return p>0&&p<65536?p:4711}catch{return 4711}
}
function startWxBridge(){
  if(wxChild)return
  if(!existsSync(wxServer)||!existsSync(wxConfig)||!wxToken())return
  wxTokenCache=wxToken()
  try{mkdirSync(wxBridgeDir,{recursive:true})}catch{}
  wxStarted=Date.now()
  const env={...process.env,WCX_TOKEN:wxTokenCache,WECHAT_PHONE_MODE:'1',WECHAT_CONFIG:wxConfig,QQBOT_REPO_ROOT:resolve('probe/qq'),QQBOT_MEMORY_DATA_ROOT:resolve('standby/dshqqbot'),DSH_WX_NODE:nodeId(),DSH_HA_NODE:nodeId(),DSH_WX_TRUST_FILE:resolve('standby/trusted-issuers.json'),DSH_WX_ACCOUNT:fingerprint(account().appId),DSH_WX_GRANT_FILE:resolve('standby/wx-owner.json'),DSH_WX_CONTROL_FILE:resolve('standby/ha-control.json')}
  const proc=wxChild=spawn(process.execPath,['--max-old-space-size=96',wxServer],{cwd:wxBridgeDir,env,stdio:['ignore','pipe','pipe']})
  try{writeFileSync(wxPidFile,String(proc.pid),{mode:0o600})}catch{}
  let tail=''
  const keep=buf=>{tail=(tail+buf).slice(-4096);for(const m of String(buf).matchAll(/ERR_[A-Z_]+|EADDRINUSE|ECONNREFUSED|401|403|failed/gi))wxLastError=m[0]}
  proc.stdout.on('data',buf=>{keep(buf);note(buf)})
  proc.stderr.on('data',buf=>{keep(buf);note(buf)})
  proc.on('error',()=>{wxLastError='wx bridge launch failed'})
  proc.once('close',(code,signal)=>{
    if(wxChild===proc)wxChild=null
    try{if(readFileSync(wxPidFile,'utf8').trim()===String(proc.pid))unlinkSync(wxPidFile)}catch{}
    if(Date.now()-wxStarted>120000)wxFailures=0
    wxFailures++
    wxLastError='wx bridge exited '+(code??signal??'')
    const delay=Math.min(60000,2000*2**Math.min(5,wxFailures-1))
    clearTimeout(wxRetry)
    wxRetry=setTimeout(()=>{if(!wxChild)startWxBridge()},delay);wxRetry.unref?.()
  })
}
function stopWxBridge(){
  clearTimeout(wxRetry)
  if(!wxChild)return
  const proc=wxChild
  try{proc.kill('SIGTERM')}catch{}
  setTimeout(()=>{try{if(wxChild===proc)proc.kill('SIGKILL')}catch{}},5000).unref?.()
}
function wxWorkIdle(){
  const w=readWxWork()
  if(!w)return true
  if(Date.now()-Number(w.at||0)>30000)return true
  if(w.stopped===true)return true
  return (Number(w.inFlight)||0)===0 && (Number(w.queued)||0)===0
}
setInterval(()=>{try{if(!wxChild&&existsSync(wxServer)&&wxToken())startWxBridge()}catch{}},5000).unref?.()
process.on('exit',()=>{try{wxChild?.kill('SIGTERM')}catch{}})
process.on('SIGTERM',()=>{try{wxChild?.kill('SIGTERM')}catch{};try{child?.kill('SIGTERM')}catch{};process.exit(0)})
process.on('SIGINT',()=>{try{wxChild?.kill('SIGTERM')}catch{};try{child?.kill('SIGTERM')}catch{};process.exit(0)})
function flashKey(){
  if(!appMode || root!=='/data/data/com.termux/files/home/muu')return ''
  try{
    const key=join(standby,'deepseek.key')
    if((statSync(standby).mode&0o077) || (statSync(key).mode&0o077))return ''
    const value=readFileSync(key,'utf8').trim()
    return /^sk-[\w-]{16,}$/.test(value)?value:''
  }catch{return ''}
}
const cwd=resolve('workspace')
mkdirSync(cwd,{recursive:true})

// 持久双工控制/事件日志（序号、确认、重传、去重、断点续传；与电脑侧共用内核）。
import { openDuplexJournal, exchangeDuplex } from './dsh-duplex-core.mjs'
import {monitorAssist} from './ha-assist-client.mjs'
const assist=monitorAssist(c,()=>!owner()?.enabled)
setInterval(assist.tick,5000).unref()
let duplexDb=null,lastContactAt=''
let duplexChain=Promise.resolve()
let arbClient=null,stopArbiter=null
function maybeArchiveAndResumeArbiter(){
  try{
    const c=readControl(),h=c.handback
    if(h && h.phase==='released' && h.request){
      const primary=h.request.primary||c.peer?.owner
      // 只有验证主机以更高代次稳定接回后才归档旧交还；未稳定前继续禁发、不重启仲裁监听。
      if(h.request && c.peer && c.peer.epoch>Number(h.request.epoch||0) && c.peer.owner===primary){
        const archived=archiveReleasedHandback(c.peer,primary)
        if(archived)lastError=''
      }
    }
    if(arbClient && !stopArbiter && (!readControl().handback || readControl().handback.phase==='draining')){
      stopArbiter=arbClient.start((r)=>{
        try{
          const ctl=readControl(),hb=ctl.handback
          const draining=!!hb&&hb.phase==='draining'
          if(ctl.pause==='pause-all')return
          if(hb&&!draining)return
          if(r.granted&&r.grant){
            const existing=owner()
            if(existing?.source==='arbiter'&&existing.enabled&&existing.id===r.grant.grantId&&existing.epoch===r.grant.epoch){
              if(r.grant.leaseExpiresAt>existing.leaseExpiresAt)applyArbiterRenewal(r.grant)
            }else if(!draining||Number(r.grant.epoch)>Number(hb?.request?.epoch||0)){
              applyArbiterGrant(r.grant)
              // 备用 Web 进程可能已在运行（无业务权）；拿到有效授权后必须切换为正式网关，而不是因为 child 存在就跳过。
              if(!controlPaused())start()
            }
          }else if(r.fenced){
            releaseArbiterWechat('arbiter-fenced:'+String(r.reason||'fenced'))
            if(!draining&&!hb&&fenceArbiterGrant(r.reason||'fenced')&&child)stop()
          }else if(!draining&&(r.status==='unreachable'||r.status==='held'||r.status==='expired'||r.status==='revoked')){
            const g=owner()
            const wg=wxOwner()
            if(wg?.source==='arbiter'&&wg.enabled===true&&Number(wg.leaseExpiresAt||0)<=Date.now())releaseArbiterWechat('arbiter-'+r.status)
            if(r.status==='held'&&wg?.source==='arbiter'&&wg.enabled===true)releaseArbiterWechat('arbiter-owned-by-other')
            if(g?.source==='arbiter'&&g.enabled&&!leaseValid(g)){fenceArbiterGrant('expired');if(child)stop()}
          }
        }catch(e){lastError='arbiter: '+String(e?.message||e).slice(0,80)}
      })
    }
  }catch(e){lastError='arbiter: '+String(e?.message||e).slice(0,80)}
}
function readHeartbeatQueue(){
  try{
    const hb=JSON.parse(readFileSync(resolve(standby,'dshqqbot','.qqbot','gateway-heartbeat.json'),'utf8'))
    const q=hb&&hb.queue&&['active','preparing','pending','waiting'].every(k=>Number.isInteger(Number(hb.queue[k]))&&Number(hb.queue[k])>=0)?Object.fromEntries(['active','preparing','pending','waiting'].map(k=>[k,Number(hb.queue[k])])):null
    return {hb,q}
  }catch{return {hb:null,q:null}}
}
/** 网关之外持久化的排队消息/已提交待结束批次也必须计入未完成工作，不能在停止或交还时当成 0。 */
function persistedQueueWork(){
  let items=0,inflight=0
  try{
    const s=account()
    const dir=join(String(s.dataRoot||resolve(standby,'dshqqbot')),'.qqbot','queued')
    for(const name of readdirSync(dir)){
      if(!name.endsWith('.json'))continue
      try{
        const d=JSON.parse(readFileSync(join(dir,name),'utf8'))
        if(d?.v!==1)continue
        items+=(Array.isArray(d.items)?d.items:[]).length
        inflight+=(Array.isArray(d.inflight?.items)?d.inflight.items:[]).length
      }catch{}
    }
  }catch{}
  return {items,inflight}
}
function hasQueuedWork(snap){
  const q=snap?.queue
  if(q&&['active','preparing','pending','waiting'].some(k=>Number(q[k])>0))return true
  const pq=persistedQueueWork()
  return !!(pq.items||pq.inflight)
}
function writeWorkSnapshot(stopped){
  try{
    const info=lastChildInfo||(child?{pid:child.pid,started,businessEpoch:child.businessEpoch}:null)
    let appId='',epoch=0
    try{const s=account();appId=String(s.appId||'')}catch{}
    try{epoch=Number(owner()?.epoch)||0}catch{}
    const {hb,q}=readHeartbeatQueue()
    const fresh=q&&hb&&info&&Number(hb.pid)===Number(info.pid)
    const prev=readFinalWorkSnapshot()
    // 新子进程尚未写心跳就退出时，不得用空队列覆盖上一份同账号/代次的有效队列快照。
    const queue=fresh?q:(prev?.queue&&String(prev.appId)===String(appId)&&Number(prev.epoch)===Number(epoch)?prev.queue:null)
    const snap={schema:1,pid:info?.pid||0,started:info?.started||0,businessEpoch:info?.businessEpoch||'',appId,epoch,
      at:Date.now(),hbAt:hb?.at||'',fresh:!!fresh,stopped:!!stopped,frozen:handbackFrozen,queue}
    saveSnapshot(snap);lastWorkSnapshot=snap
    return snap
  }catch{return null}
}
function saveSnapshot(snap){try{const f=workSnapshotFile;const t=f+'.tmp';mkdirSync(resolve('standby'),{recursive:true,mode:0o700});writeFileSync(t,JSON.stringify(snap),{mode:0o600});renameSync(t,f)}catch{}}
function readFinalWorkSnapshot(){
  try{const s=JSON.parse(readFileSync(workSnapshotFile,'utf8'));if(!s||s.schema!==1)return null;return s}catch{return null}
}
/** 已确认原始消息全部写入正式 msg-history 的旧队列文件：移入 queued-archive（保留原件，不删除），不计入未完成工作。 */
function archiveVerifiedQueued(){
  const out=[]
  try{
    const base=resolve(standby,'dshqqbot','.qqbot')
    const dir=join(base,'queued')
    const names=readdirSync(dir).filter(n=>n.endsWith('.json'))
    if(!names.length)return out
    const recorded=new Set()
    const walk=(d,depth)=>{
      if(depth<0)return
      for(const e of readdirSync(d,{withFileTypes:true})){
        const p=join(d,e.name)
        if(e.isDirectory()){walk(p,depth-1);continue}
        if(!e.name.endsWith('.jsonl'))continue
        try{for(const m of readFileSync(p,'utf8').matchAll(/"id":"([^"]+)"/g))recorded.add(m[1])}catch{}
      }
    }
    try{walk(join(base,'msg-history'),4)}catch{}
    if(!recorded.size)return out
    const archiveDir=join(base,'queued-archive')
    for(const n of names){
      const p=join(dir,n)
      try{
        if(Date.now()-(statSync(p).mtimeMs||0)<60000)continue
        const d=JSON.parse(readFileSync(p,'utf8'))
        const items=Array.isArray(d?.items)?d.items:[]
        if(!items.length||(Array.isArray(d?.inflight?.items)&&d.inflight.items.length))continue
        const msgIds=items.map(x=>String(x?.target?.msgId||x?.msgId||'')).filter(Boolean)
        if(msgIds.length!==items.length||!msgIds.every(id=>recorded.has(id)))continue
        mkdirSync(archiveDir,{recursive:true,mode:0o700})
        const dest=join(archiveDir,n)
        renameSync(p,dest)
        writeFileSync(dest+'.reason.json',JSON.stringify({archivedAt:new Date().toISOString(),reason:'queued items already persisted in formal msg-history',msgIds,source:n},null,2),{mode:0o600})
        out.push(n)
      }catch{}
    }
  }catch{}
  return out
}
function readPhoneWorkState(){
  archiveVerifiedQueued()
  let queue=null,queueKnown=false,final=false
  try{
    const s=account()
    const readQueue=()=>{
      try{
        const hb=JSON.parse(readFileSync(resolve(standby,'dshqqbot','.qqbot','gateway-heartbeat.json'),'utf8'))
        if(hb&&hb.queue&&['active','preparing','pending','waiting'].every(k=>Number.isInteger(Number(hb.queue[k]))&&Number(hb.queue[k])>=0))
          return {hb,q:Object.fromEntries(['active','preparing','pending','waiting'].map(k=>[k,Number(hb.queue[k])]))}
      }catch{}
      return {hb:null,q:null}
    }
    const {hb,q}=readQueue()
    if(child){
      if(q&&hb&&Number(hb.pid)===Number(child.pid)&&Date.now()-(Date.parse(hb.at)||0)<=15000){
        queue=q;queueKnown=true
        try{if(!lastWorkSnapshot||Date.now()-(lastWorkSnapshot.at||0)>=1000)writeWorkSnapshot(false)}catch{}
      }
    }else{
      // 子进程已退出：只信任与 PID/账号/代次绑定且标记 stopped 的最终快照；缺失即未知，绝不放行。
      let snap=null
      try{
        const f=resolve('standby/phone-work-final.json')
        snap=JSON.parse(readFileSync(f,'utf8'))
      }catch{}
      const info=(typeof lastChildInfo!=='undefined')?lastChildInfo:null
      const snapOk=snap&&snap.schema===1&&snap.stopped===true&&snap.queue&&snap.pid&&
        String(snap.appId)===String(s.appId)&&snap.epoch===(Number(owner()?.epoch)||0)&&Date.now()-(snap.at||0)<=120000
      if(snapOk&&(snap.pid===info?.pid||!info)){queue=snap.queue;queueKnown=true;final=true}
    }
    const w=phoneWorkState({dataRoot:s.dataRoot,appId:s.appId,queue:queueKnown?queue:null})
    if(queueKnown){w.queueKnown=true;w.final=final}
    const pq=persistedQueueWork()
    if(pq.items||pq.inflight){
      w.queueKnown=true
      w.queued+=pq.items
      w.inFlight+=pq.inflight
    }
    return w
  }catch{return {inFlight:0,inFlightIds:[],pendingWrites:0,unresolvedWrites:1,queueKnown:false,queued:0}}
}
function duplexExchange(frame){
  const run=async()=>{
    lastContactAt=new Date().toISOString()
    const reply=exchangeDuplex(duplexDb||(duplexDb=openDuplexJournal(resolve(standby,'duplex.sqlite'))),
      frame,{deployment:c.deployment,node:c.node,peer:c.peer},
      ()=>({state:state(),lease:state().qq,lastContactAt:lastContactAt}))
    // 已通过双工日志校验/去重的本帧事件全部参与幂等处理（重传时即使日志判定 duplicate 也能继续未完成步骤/取回缓存回执）。
    const candidates=Array.isArray(frame?.events)?frame.events:[]
    for(const e of candidates)if(e.kind==='heartbeat')observePeerHeartbeat(e)
    let touched=false
    const acks=[],ackedIds=new Set()
    for(const e of candidates){
      if(e.kind!=='pause'&&e.kind!=='resume')continue
      const r=await handlePhoneControl(e,{
        stopBusiness:async()=>{ if(!child)return; stop(); for(let i=0;i<200&&child;i++)await sleep(50) },
        startBusiness:()=>{ if(controlPaused())return; start() },
        getRunning:()=>!!child,
        getQqOnline:()=>!!state().qq.online,
        stopTimeoutMs:8000,
      })
      const cid=r?.ack?.commandId
      if(r?.ack&&cid&&!ackedIds.has(cid)){ackedIds.add(cid);acks.push(r.ack)}
      touched=true
    }
    const handbackReceipts=[]
    for(const e of candidates){
      if(e.kind!=='handback')continue
      try{
        const r=await handleHandbackRequest(e,{
          freezeAdmission:()=>{handbackFrozen=true;freezeAdmission();if(child)writeWorkSnapshot(false);return readPhoneWorkState()},
          stopBusiness:async()=>{ handbackFrozen=true; freezeAdmission(); if(!child){writeWorkSnapshot(true);return} writeWorkSnapshot(false); stop(); for(let i=0;i<200&&child;i++)await sleep(50); if(!child)writeWorkSnapshot(true) },
          getRunning:()=>!!child,
          getQqOnline:()=>!!state().qq.online,
          getWorkState:readPhoneWorkState,
          stopTimeoutMs:8000,workTimeoutMs:5000,
          stopArbiter:()=>{try{stopArbiter?.()}catch{}stopArbiter=null},
          releaseArbiterGrant:async()=>{
            if(!arbClient)return {ok:false,error:'no-arbiter-client'}
            const rr=await arbClient.release()
            if(rr.ok&&!rr.released&&!rr.alreadyReleased)return {ok:false,error:'NO_ACTIVE_GRANT'}
            return rr
          },
          restartStandby:()=>{if(!child&&!controlPaused())start()},
        })
        if(r?.receipt)handbackReceipts.push(r.receipt)
        if(r?.rejected)lastError='handback: '+String(r.rejected).slice(0,80)
      }catch(e){lastError='handback: '+String(e?.message||e).slice(0,80)}
      touched=true
    }
    reply.acks=acks
    reply.handbacks=handbackReceipts
    maybeArchiveAndResumeArbiter()
    if(touched){reply.state=state();reply.lease=state().qq;reply.lastContactAt=lastContactAt}
    return reply
  }
  const p=duplexChain.then(run,run)
  duplexChain=p.catch(()=>{})
  return p
}

function normalizeProfile(){
  // HMR requires --expose-internals and file watchers; the phone backup boots without live reload.
  const manifest=resolve(root,'test-dsh/profiles/web/package.json')
  try {
    const pkg=JSON.parse(readFileSync(manifest,'utf8'))
    if(pkg?.dsh?.profile?.patchReload==='live') {
      pkg.dsh.profile.patchReload='startup'
      writeFileSync(manifest,JSON.stringify(pkg,null,2)+'\n')
    }
  } catch {}
}
function start(){
  if(switching)return
  wanted=true
  if(child){
    // 备用 Web 进程存在但没有业务权限：等旧进程完全退出后再以正式网关启动，避免端口竞态。
    if(child.businessEpoch || !owner()?.enabled || !leaseValid(owner())) return
    const old=child
    child=null
    phase='idle'
    clearTimeout(retry)
    let waited=0
    const poll=setInterval(()=>{
      let alive=false
      try{process.kill(old.pid,0);alive=true}catch{}
      if(!alive||++waited>40){
        clearInterval(poll)
        if(alive){try{old.kill('SIGKILL')}catch{}}
        setTimeout(()=>{if(wanted&&!child&&!switching&&!controlPaused())start()},alive?300:50).unref?.()
      }
    },100)
    poll.unref?.()
    try{old.kill('SIGTERM')}catch{}
    return
  }
  const controlFile=readControl()
  const draining=controlFile.handback?.phase==='draining'
  if(controlPaused()&&!draining){phase='idle';lastError='paused';return}
  clearTimeout(retry)
  normalizeProfile()
  phase='starting'
  started=Date.now()
  lastError=''
  const api=flashKey()
  if(owner()?.enabled && !leaseValid(owner()) && !draining){
    phase='idle'
    lastError='lease-expired'
    return
  }
  let qqEnv
  try{qqEnv=configure()}catch(err){phase='failed';lastError='QQ profile setup failed';retry=setTimeout(()=>{if(wanted&&!child&&!controlPaused())start()},30000);retry.unref?.();return}
  const proc=child=spawn(process.execPath,['--max-old-space-size=384',resolve('probe/dsh/lib/bin.js'),'web','--host','127.0.0.1','--port','18343','--no-open'],{
    cwd,env:{...process.env,...qqEnv,...(api?{DEEPSEEK_API_KEY:api,DEEPSEEK_BASE_URL:'https://api.deepseek.com'}:{}),HOME:root,DSH_HOME:resolve('test-dsh'),QQBOT_NO_WAKE_PROXY:'1'},stdio:['ignore','pipe','pipe']
  })
  proc.businessEpoch=qqEnv.DSH_HA_EPOCH
  lastChildInfo={pid:proc.pid,started,businessEpoch:proc.businessEpoch}
  if(!draining){handbackFrozen=false;clearAdmissionFreeze()}
  lastWorkSnapshot=null
  let line=''
  proc.stdout.on('data',part=>{
    note(part)
    line=(line+part).slice(-8192)
    const match=line.match(/dsh web: (http:\/\/127\.0\.0\.1:18343\/\?token=[\w.%~-]+)(?:\s|$)/)
    if(match && child===proc) {launchUrl=match[1]; phase='ready';line=''}
  })
  proc.stderr.on('data',buf=>{
    note(buf)
    const reason=String(buf).match(/ERR_[A-Z_]+|ENOENT|EACCES|EADDRINUSE|out of memory|failed to load/)
    if(reason) lastError=reason[0]
  })
  proc.on('error',()=>{lastError='launch failed'})
  proc.once('close',(code,signal)=>{
    diagnostic.push({code,signal});diagnostic=diagnostic.slice(-10)
    if(child!==proc) return
    if(lastChildInfo&&lastChildInfo.pid===proc.pid)writeWorkSnapshot(true)
    child=null
    launchUrl=''
    phase=wanted?'failed':'idle'
    if(Date.now()-started>300000) failures=0
    let retryAllowed=wanted
    try{
      const ctl=readControl()
      const draining=ctl.handback?.phase==='draining'
      if(ctl.pause==='pause-all'||(ctl.handback&&!draining))retryAllowed=false
      else if(draining){
        // 排空阶段只有存在已知未完成队列时才重启；已排空退出后保持停止，等待主机接回。
        retryAllowed=!!(hasQueuedWork(readFinalWorkSnapshot())&&owner()?.enabled&&leaseValid(owner()))
      }
    }catch{retryAllowed=false}
    if(retryAllowed){
      failures++
      const delay=Math.min(60000,3000*2**Math.min(5,Math.max(0,failures-1)))
      clearTimeout(retry)
      retry=setTimeout(()=>{if(wanted&&!child&&!switching)start()},delay)
      retry.unref?.()
    }
  })
}
function stop(){
  wanted=false
  clearTimeout(retry)
  if(!child) {phase='idle';return}
  phase='stopping'
  writeWorkSnapshot(false)
  const proc=child
  proc.kill('SIGTERM')
  setTimeout(()=>{if(child===proc) proc.kill('SIGKILL')},5000).unref()
}
function rss(){
  const read=pid=>{try{return Number(readFileSync('/proc/'+pid+'/status','utf8').match(/VmRSS:\s+(\d+)/)[1])}catch{return 0}}
  return child?read(child.pid):0
}
setInterval(()=>{
  const ctl=readControl()
  const draining=ctl.handback?.phase==='draining'
  if((ctl.pause==='pause-all'||(ctl.handback&&ctl.handback.phase==='releasing'))&&child){lastError='paused';stop();return}
  if(!draining&&owner()?.enabled && !leaseValid(owner())){
    lastError='lease-expired'
    if(child) stop()
    return
  }
  if(draining&&!child&&owner()?.enabled&&leaseValid(owner())){
    if(hasQueuedWork(readFinalWorkSnapshot())){wanted=true;start();return}
  }
  if(!child)return
  if(rss()>650*1024 || (phase==='starting' && Date.now()-started>120000)){
    lastError='resource limit'
    // 内存保护后保留 wanted 与重试，显存/内存恢复后能自动回到业务，而不是永久停在 stopping。
    const proc=child
    child=null;launchUrl='';phase='idle'
    if(proc){try{proc.kill('SIGTERM')}catch{};setTimeout(()=>{try{if(proc.exitCode===null)proc.kill('SIGKILL')}catch{}},5000).unref()}
    clearTimeout(retry)
    retry=setTimeout(()=>{if(wanted&&!child&&(!controlPaused()||readControl().handback?.phase==='draining'))start()},30000);retry.unref?.()
  }
},3000).unref()
async function check(){
  if(phase!=='ready')return false
  try{
    const opt={signal:AbortSignal.timeout(6000),redirect:'manual'}
    const r=await fetch(launchUrl,opt)
    const cookie=r.headers.get('set-cookie')?.split(';')[0]
    await r.body?.cancel()
    if(r.status!==303||!cookie)return false
    const home=await fetch('http://127.0.0.1:18343/',{...opt,headers:{cookie}})
    const html=await home.text()
    const path=html.match(/src=["']\.?(\/assets\/[\w.-]+\.js)["']/)?.[1]
    if(!home.ok || !path)return false
    const asset=await fetch('http://127.0.0.1:18343'+path,{...opt,headers:{cookie}})
    return asset.ok && (await asset.arrayBuffer()).byteLength>0
  }catch{return false}
}

function cameraFiles(){
  try{return readdirSync(CAMERA_DIR).filter(n=>/\.(jpe?g|png)$/i.test(n)).map(n=>{try{const s=statSync(join(CAMERA_DIR,n));return {name:n,mtime:s.mtimeMs,size:s.size}}catch{return null}}).filter(Boolean).sort((a,b)=>b.mtime-a.mtime)}
  catch{return []}
}
function photoFiles(){
  if(!appMode) return cameraFiles()
  try{return readdirSync(PHOTO_DIR).filter(n=>/\.(jpe?g|png)$/i.test(n)).map(n=>{try{const s=statSync(join(PHOTO_DIR,n));return {name:n,mtime:s.mtimeMs,size:s.size}}catch{return null}}).filter(Boolean).sort((a,b)=>b.mtime-a.mtime)}
  catch{return []}
}
async function capture(binary=false){
  if(cameraBusy) throw Error('busy')
  cameraBusy=true
  try{
    if(appMode){
      mkdirSync(PHOTO_DIR,{recursive:true})
      const name='x21a-'+Date.now()+'.jpg', out=join(PHOTO_DIR,name)
      try{ await system('termux-camera-photo',['-c','0',out],{env:process.env,timeout:20000}) }
      catch(e){ throw Error('camera-unavailable-in-termux') }
      let st=null
      for(let i=0;i<12;i++){ if(i)await sleep(300); try{st=statSync(out); if(st.size>1000) break}catch{} }
      if(!st||st.size<=1000) throw Error('camera-empty-output')
      if(binary){
        lastPhoto={name,size:st.size,at:Date.now()}
        return lastPhoto
      }
      const data=readFileSync(out)
      lastPhoto={name,size:data.length,at:Date.now()}
      return {name,size:data.length,b64:data.toString('base64')}
    }
    if(!CAMERA_DIR) throw Error('no-camera-dir')
    await native('input','keyevent','KEYCODE_WAKEUP').catch(()=>{})
    await native('wm','dismiss-keyguard').catch(()=>{})
    await sleep(700)
    const policy=await shell('dumpsys window policy | grep -m1 showing=')
    if(/showing=true/.test(policy)) throw Error('locked')
    const before=new Set(cameraFiles().map(f=>f.name))
    await native('am','start','-a','android.media.action.STILL_IMAGE_CAMERA').catch(()=>{})
    let focused=false
    for(let i=0;i<10;i++){
      await sleep(400)
      const focus=await shell('dumpsys window | grep -m1 mCurrentFocus=')
      if(/camera/i.test(focus)){focused=true;break}
    }
    await sleep(1000)
    await native('input','keyevent','KEYCODE_CAMERA').catch(()=>{})
    let hit=null,prev=0,stable=0
    for(let i=0;i<30;i++){
      await sleep(400)
      const f=cameraFiles().find(x=>!before.has(x.name) && x.size>2000)||null
      if(f && hit && f.name===hit.name && f.size===prev){
        if(++stable>=2){hit=f;break}
      } else stable=0
      prev=f?f.size:0
      hit=f||null
    }
    await sleep(400)
    await native('input','keyevent','KEYCODE_BACK').catch(()=>{})
    if(!hit) throw Error(focused?'no-new-file':'camera-timeout')
    const data=readFileSync(join(CAMERA_DIR,hit.name))
    lastPhoto={name:hit.name,size:data.length,at:Date.now()}
    return {name:hit.name,size:data.length,b64:data.toString('base64')}
  } finally {cameraBusy=false}
}

const state=()=>{
  const g=gateway(child?.pid,started)
  return {phase,startupDigest,authorityVersion:2,assistStatus:assist.status(),moduleVersion:1,lastContactAt,inboxVersion:1,servicePid:process.pid,standbyOnly:!g.enabled,qq:g,wx:wxStateInfo(),flashConfigured:!!flashKey(),verified:undefined,rssKiB:rss(),lastError,webReady:!!launchUrl,lastPhoto,cameraBusy,uptimeSec:Math.round((Date.now()-serviceStarted)/1000)}
}
// 可选独立仲裁：只有 standby/ha-arbiter.json 显式 enabled=true 才启用；默认不自动接管。
try{
  const arbFile=resolve('standby/ha-arbiter.json')
  if(existsSync(arbFile)){
    const arbCfg=JSON.parse(readFileSync(arbFile,'utf8'))
    if(arbCfg?.enabled===true){
      if(arbCfg.deployment!==c.deployment||arbCfg.node!==c.node)throw Error('arbiter identity mismatch')
      const arbDataRoot=resolve('standby/dshqqbot')
      mkdirSync(join(arbDataRoot,'.qqbot'),{recursive:true})
      writeFileSync(join(arbDataRoot,'.qqbot','ha-arbiter.json'),JSON.stringify({required:true,arbiterPublicKeyPem:arbCfg.arbiterPublicKeyPem,account:arbCfg.account,deployment:arbCfg.deployment,node:arbCfg.node}),{mode:0o600})
      arbClient=createArbiterClient({config:{...arbCfg,node:c.node},statePath:resolve('standby/ha-arbiter-record.json'),grantPath:join(arbDataRoot,'.qqbot','ha-arbiter-grant.json')})
      // 启动时若旧交还早已归档（主机新代已稳定接回）则恢复仲裁监听；released 且无新代证据时继续禁发。
      maybeArchiveAndResumeArbiter()
      setInterval(maybeArchiveAndResumeArbiter,5000).unref()
    }
  }
}catch(e){lastError='arbiter: '+String(e?.message||e).slice(0,80)}
const traceFile=resolve('phone/health-events.json')
let history=[],lastHealth=''
try{history=JSON.parse(readFileSync(traceFile,'utf8')).slice(-48)}catch{}
setInterval(()=>{
  try{
    const {enabled,authorized,epoch,online,why,queue,leaseExpiresAt}=gateway(child?.pid,started)
    const sample={phase,enabled,authorized,epoch,online,why,expired:!!leaseExpiresAt && leaseExpiresAt<=Date.now()}
    const key=JSON.stringify(sample)
    if(key===lastHealth && Date.now()-history.at(-1)?.at<60000)return
    const next=[...history,{...sample,at:Date.now(),rssKiB:rss(),queue}].slice(-48)
    writeFileSync(traceFile+'.tmp',JSON.stringify(next),{mode:0o600})
    renameSync(traceFile+'.tmp',traceFile)
    history=next;lastHealth=key
  }catch{/* diagnostics never affect child lifecycle */}
},5000).unref()

async function openOnPhone(url){
  // 唤醒/解除无密码锁屏仅 shell 身份可用；Termux 身份下失败可忽略，am start 打开浏览器本身是允许的。
  await native('input','keyevent','KEYCODE_WAKEUP').catch(()=>{})
  await native('wm','dismiss-keyguard').catch(()=>{})
  await system('am',['start','-a','android.intent.action.VIEW','-d',url,'-p','com.android.chrome'],{env:process.env,timeout:12000})
}

// ---------- 主机经 Tailscale 的 mTLS 接口 ----------
const server=createServer({cert:c.cert,ca:c.ca,key:readFileSync(c.dir+'/node.key'),requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2'},async(req,res)=>{
  if(!req.socket.authorized || req.socket.getPeerCertificate().fingerprint256!==c.pin || req.method!=='POST')return req.socket.destroy()
  try{
    let verified,photo
    switch(req.url){
      case '/takeover':
      case '/return': {
        if(!appMode||switching||!flashKey())return res.writeHead(409).end()
        switching=true
        try{
          let data=''
          for await(const part of req){data+=part;if(data.length>16384)throw Error()}
          const grant=JSON.parse(data)
          if(req.url==='/takeover')enable(grant)
          else {
            const alreadyReleased=owner()?.enabled===false
            disable(grant)
            if(alreadyReleased && !child?.businessEpoch)return json(res,200,state())
          }
          stop()
          for(let i=0;i<80&&child;i++)await sleep(100)
          if(child)throw Error('stop pending')
        }finally{switching=false}
        start()
        break
      }
      case '/wx-takeover': {
        if(!appMode||!flashKey())return res.writeHead(409).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>16384)throw Error()}
        try{
          const saved=enableWx(JSON.parse(data))
          return json(res,200,{ok:true,wx:wxStateInfo(),epoch:saved.epoch})
        }catch(e){return json(res,409,{ok:false,error:'wx-takeover-rejected',detail:String(e?.message||e)})}
      }
      case '/wx-return': {
        if(!appMode||!flashKey())return res.writeHead(409).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>16384)throw Error()}
        try{
          if(!wxWorkIdle())return json(res,409,{ok:false,error:'wx-in-flight',wx:wxStateInfo()})
          const saved=disableWx(JSON.parse(data))
          return json(res,200,{ok:true,wx:wxStateInfo(),released:true,epoch:saved.epoch})
        }catch(e){return json(res,409,{ok:false,error:'wx-return-rejected',detail:String(e?.message||e)})}
      }
      case '/wx-handoff': {
        // 当前持权端主动交接给指定目标：在途任务清空后签发新代次凭证并原子停发本机。
        if(!appMode||!flashKey())return res.writeHead(409).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>16384)throw Error()}
        try{
          if(!wxWorkIdle())return json(res,409,{ok:false,error:'wx-in-flight',wx:wxStateInfo()})
          const body=JSON.parse(data||'{}')
          const {grant,issuerPublicKey}=releaseWxForHandoff({target:body.target,leaseExpiresAt:body.leaseExpiresAt})
          return json(res,200,{ok:true,released:true,grant,issuerPublicKey,epoch:grant.epoch,wx:wxStateInfo()})
        }catch(e){return json(res,409,{ok:false,error:'wx-handoff-rejected',detail:String(e?.message||e)})}
      }
      case '/wx-renew': {
        // 同一签发者、同一代次的续租凭证；签名/部署/账号/租约增长任一不满足即拒绝。
        if(!appMode||!flashKey())return res.writeHead(409).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>16384)throw Error()}
        try{
          const saved=renewWx(JSON.parse(data))
          return json(res,200,{ok:true,wx:wxStateInfo(),epoch:saved.epoch,leaseExpiresAt:saved.leaseExpiresAt})
        }catch(e){return json(res,409,{ok:false,error:'wx-renew-rejected',detail:String(e?.message||e)})}
      }
      case '/wx-delegation': {
        // 原签发者预先签发的离线续租委托书：绑定本机、账号、部署、当前代次与截止时间。
        if(!appMode||!flashKey())return res.writeHead(409).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>16384)throw Error()}
        try{
          const out=submitWxDelegation(JSON.parse(data))
          return json(res,200,{ok:true,...out,wx:wxStateInfo()})
        }catch(e){return json(res,409,{ok:false,error:'wx-delegation-rejected',detail:String(e?.message||e)})}
      }
      case '/wx-renew-offline': {
        // 原签发者离线时按委托书在本机续租：本机设备密钥签名，同代次、租约不超过委托截止时间。
        if(!appMode||!flashKey())return res.writeHead(409).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>4096)throw Error()}
        try{
          const body=JSON.parse(data||'{}')
          const grant=signDelegatedRenewal({leaseExpiresAt:body.leaseExpiresAt})
          const saved=renewWx(grant)
          return json(res,200,{ok:true,wx:wxStateInfo(),epoch:saved.epoch,leaseExpiresAt:saved.leaseExpiresAt,grantId:saved.grantId})
        }catch(e){return json(res,409,{ok:false,error:'wx-renew-offline-rejected',detail:String(e?.message||e)})}
      }
      case '/model-test': {
        if(!appMode || !flashKey())return res.writeHead(403).end()
        const {testHeadless}=await import('./x21a-standby.mjs')
        return json(res,200,await testHeadless(root,flashKey()))
      }
      case '/inbox': {
        if(!appMode)return res.writeHead(403).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>512)return res.writeHead(413).end()}
        const {inboxPage}=await import('../dist/features/ha-inbox.js')
        const cfg=JSON.parse(readFileSync(join(standby,'settings.json'),'utf8'))
        const account=createHash('sha256').update(String(cfg.appId)).digest('hex')
        if(owner()?.account&&account!==owner().account)return res.writeHead(409).end()
        return json(res,200,{account,...inboxPage(join(standby,'dshqqbot'),account,JSON.parse(data))})
      }
      case '/history': {
        if(!appMode)return res.writeHead(403).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>1024)throw Error()}
        const {historyPage}=await import('./x21a-history.mjs')
        const settings=JSON.parse(readFileSync(join(standby,'settings.json'),'utf8'))
        const account=owner()?.account||createHash('sha256').update(String(settings.appId)).digest('hex')
        return json(res,200,{account,...historyPage(join(standby,'dshqqbot'),JSON.parse(data))})
      }
      case '/receipts': {
        if(!appMode)return res.writeHead(403).end()
        const {mobileReceipts}=await import('./x21a-receipts.mjs')
        let cursor=''
        for await(const data of req){
          cursor+=data
          if(cursor.length>20)return res.writeHead(400).end()
        }
        return json(res,200,mobileReceipts(standby,Number(cursor)))
      }
      case '/standby': {
        if(!appMode)return res.writeHead(403).end()
        const {inspectStandby}=await import('./x21a-standby.mjs')
        return json(res,200,{...await inspectStandby(standby,flashKey()),liveGateway:gateway(child?.pid,started).online})
      }
      case '/sync': {
        if(!appMode) return res.writeHead(403).end()
        let size=0
        const chunks=[]
        for await(const part of req){
          size+=part.length
          if(size>1024*1024)return res.writeHead(413).end()
          chunks.push(part)
        }
        try{
          const {exchange}=await import('./x21a-sync.mjs')
          const {openPair}=await import('../dist/features/dsh-pair.js')
          const pair=openPair(c)
          try{return json(res,200,exchange(pair,JSON.parse(Buffer.concat(chunks).toString())))}
          finally{pair.close()}
        }catch{return json(res,409,{error:'pair-sync-rejected'})}
      }
      case '/duplex': {
        let data=''
        for await(const part of req){data+=part;if(data.length>256*1024)return res.writeHead(413).end()}
        try{return json(res,200,await duplexExchange(JSON.parse(data)))}
        catch(e){return json(res,409,{error:'duplex-rejected',detail:String(e?.message||e)})}
      }
      case '/business-delta': {
        if(!appMode)return res.writeHead(403).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>4096)return res.writeHead(413).end()}
        const {exportBusinessDelta}=await import('./dsh-business-merge.mjs')
        const q=data?JSON.parse(data):{}
        return json(res,200,exportBusinessDelta({dataRoot:resolve(standby,'dshqqbot'),cursor:q.cursor||{},limit:q.limit||256}))
      }
      case '/business-apply': {
        if(!appMode)return res.writeHead(403).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>2*1024*1024)return res.writeHead(413).end()}
        try{
          const {applyBusinessDelta}=await import('./dsh-business-merge.mjs')
          const q=JSON.parse(data)
          return json(res,200,applyBusinessDelta({dataRoot:resolve(standby,'dshqqbot'),delta:q.delta,origin:'pc'}))
        }catch(e){return json(res,409,{error:'business-apply-rejected',detail:String(e?.message||e)})}
      }
      case '/renew': {
        if(!appMode)return res.writeHead(403).end()
        let data=''
        for await(const part of req){data+=part;if(data.length>4096)return res.writeHead(413).end()}
        try{
          const q=JSON.parse(data)
          renew(q.grant,q.leaseExpiresAt);return json(res,200,state())
        }catch(e){return json(res,409,{error:'renew-rejected',detail:String(e?.message||e)})}
      }
      case '/start':start();break
      case '/stop':stop();break
      case '/status':return json(res,200,{...state(),work:readPhoneWorkState()})
      case '/diagnosis':{
        return json(res,200,{diagnostic,history})
      }
      case '/check':verified=await check();break
      case '/open':
        ticket=randomBytes(32).toString('hex')
        ticketUntil=Date.now()+60000
        await openOnPhone('http://127.0.0.1:18447/#'+ticket)
        break
      case '/open-web':
        if(!launchUrl || phase!=='ready')return res.writeHead(409).end()
        await openOnPhone(launchUrl)
        break
      case '/camera':
        try{
          const binary=appMode&&req.headers.accept==='image/jpeg',t=Date.now()
          photo=await capture(binary)
          if(binary){
            res.writeHead(200,{'content-type':'image/jpeg','content-length':photo.size,'cache-control':'no-store','x-camera-ms':Date.now()-t})
            createReadStream(join(PHOTO_DIR,photo.name)).on('error',()=>res.destroy()).pipe(res)
            return
          }
        }
        catch(e){return json(res,200,{ok:false,error:String(e?.message||e),...state()})}
        break
      default:return res.writeHead(404).end()
    }
    json(res,200,{...state(),verified,...(photo?{ok:true,photo}:{})})
  }catch{res.writeHead(500).end()}
})
function json(res,code,obj){res.writeHead(code,{'content-type':'application/json;charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(obj))}
server.on('error',()=>process.exit(1))
server.listen(18446,'0.0.0.0',start)

// ---------- 手机屏幕上的本机控制台（仅回环） ----------
let ticket='',ticketUntil=0,session='',sessionUntil=0
const localKey=resolve(standby,'console-ticket')
function consumeLocalTicket(value){
  if(!appMode||!value||!/^[a-f0-9]{64}$/.test(value))return false
  try{
    const st=statSync(localKey)
    if(st.mode&0o077||Date.now()-st.mtimeMs>60000||readFileSync(localKey,'utf8').trim()!==value)return false
    unlinkSync(localKey)
    return true
  }catch{return false}
}
const PAGE=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>X21A 备用主机</title>
<style>
body{margin:0;background:#101418;color:#e8eef3;font:16px/1.5 system-ui,sans-serif;padding:16px 14px 36px}
h1{font-size:20px;margin:4px 0 2px}.sub{color:#8aa0b2;font-size:13px;margin-bottom:14px}
.card{background:#182028;border:1px solid #25313c;border-radius:12px;padding:12px 14px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;gap:10px;padding:4px 0;font-size:15px}.k{color:#8aa0b2}
.ok{color:#4fd08a}.bad{color:#ff7b72}.warn{color:#f2c14e}
.btns{display:grid;grid-template-columns:1fr 1fr;gap:10px}
button,a.btn{appearance:none;display:block;text-align:center;text-decoration:none;border:0;border-radius:10px;padding:13px 10px;font-size:16px;font-weight:600;background:#26384a;color:#e8eef3;width:100%;box-sizing:border-box}
button.primary,a.primary{background:#2f7dd1;color:#fff}button.warn{background:#7a4a2a}button:disabled{opacity:.45}
img{width:100%;border-radius:10px;margin-top:10px;background:#000;display:none}
.tip{color:#8aa0b2;font-size:13px;margin-top:10px}
</style></head><body>
<h1>X21A 备用主机</h1><div class="sub" id="sub">正在读取手机端服务状态…</div>
<div class="card" id="role" aria-live="polite">正在核对副机状态</div>
<div class="card">
 <div class="row"><span class="k">DSH Web 进程</span><span id="phase">-</span></div>
 <div class="row"><span class="k">页面与主脚本自检</span><span id="verify">未检测</span></div>
 <div class="row"><span class="k">DSH Web 内存</span><span id="rss">-</span></div>
 <div class="row"><span class="k">最近错误</span><span id="err">-</span></div>
 <div class="row"><span class="k">服务已运行</span><span id="up">-</span></div>
</div>
<div class="btns">
 <a class="btn primary" id="openweb" href="#">打开备用对话</a>
 <button id="btncheck">重新检测</button>
 <button id="btnstart">启动 DSH Web</button>
 <button id="btnstop" class="warn">停止 DSH Web</button>
 <button id="btncam" class="primary">拍照</button>
 <a class="btn" href="/api/photo" target="_blank">查看最新照片</a>
</div>
<div class="card" id="camcard" style="margin-top:12px"><div class="row"><span class="k">摄像头</span><span id="cammsg">未拍照</span></div><img id="shot" alt=""></div>
<div class="tip">本页只监听手机本机 127.0.0.1:18447；DSH 对话链接含登录 token，请勿外传。主机可通过 Tailscale 调用本服务。</div>
<script>
const $=id=>document.getElementById(id);
async function api(p,opt){const r=await fetch(p,opt||{method:'POST'});return r.json()}
function paint(s){
  $('sub').textContent='手机端服务在线 · 本机控制台 127.0.0.1:18447';
  const age=s.lastContactAt?Math.floor((Date.now()-Date.parse(s.lastContactAt))/1000):null;
  $('role').textContent=(s.qq.enabled?'临时接管授权至 '+new Date(s.qq.leaseExpiresAt).toLocaleTimeString():'备用机 · 无发信权')+
    ' · QQ '+(s.qq.online?'网关在线':s.qq.enabled?'未连接':'未启用')+' · 主机联系 '+(age===null?'尚无记录':age+' 秒前'+(age>15?'（过期）':''))+
    ' · 业务权 '+(s.qq.authorized?'有效':'无')+' · 收信 '+(s.qq.canReceive?'通道就绪':'未确认')+' · 模型 '+(s.flashConfigured?'已配置，未实测':'未配置')+' · 相机'+(s.cameraBusy?'拍摄中':'空闲')+' · 协助恢复 '+(s.assistStatus||'未启用');
  const ph=$('phase');const m={ready:['运行中','ok'],starting:['启动中…','warn'],failed:['启动失败','bad'],stopping:['正在停止','warn'],idle:['已停止','bad']}[s.phase]||[s.phase,'warn'];
  ph.textContent=m[0];ph.className=m[1];
  const v=$('verify');if(s.verified===true){v.textContent='通过';v.className='ok'}else if(s.verified===false){v.textContent='未通过';v.className='bad'}else{v.textContent='未检测';v.className=''}
  $('rss').textContent=s.rssKiB?Math.round(s.rssKiB/1024)+' MiB':'-';
  $('err').textContent=s.lastError||'-';$('err').className=s.lastError?'bad':'';
  $('up').textContent=s.uptimeSec>=60?Math.floor(s.uptimeSec/60)+' 分 '+(s.uptimeSec%60)+' 秒':s.uptimeSec+' 秒';
  const w=$('openweb');if(s.launchUrl){w.href=s.launchUrl}else{w.removeAttribute('href')}
  if(s.lastPhoto){$('cammsg').textContent='最近：'+s.lastPhoto.name+'（'+Math.round(s.lastPhoto.size/1024)+' KB）'}
}
async function refresh(){try{paint(await api('/api/status',{method:'GET'}))}catch(e){$('sub').textContent='服务暂时不可达：'+e}}
async function act(p,label){try{const r=await api(p);paint(r);return r}catch(e){alert(label+'失败：'+e)}}
$('btncheck').onclick=async()=>{const v=$('verify');v.textContent='检测中…';const r=await act('/api/check','检测');if(r&&r.verified===true)v.textContent='通过';};
$('btnstart').onclick=()=>act('/api/start','启动');
$('btnstop').onclick=()=>{if(confirm('停止手机上的 DSH Web？'))act('/api/stop','停止')};
$('btncam').onclick=async()=>{const b=$('btncam');b.disabled=true;b.textContent='拍照中…';try{const r=await act('/api/camera','拍照');if(r&&r.ok){$('cammsg').textContent='已拍：'+r.photo.name+'（'+Math.round(r.photo.size/1024)+' KB）';const img=$('shot');img.style.display='block';img.src='/api/photo?ts='+Date.now()}else if(r){$('cammsg').textContent='拍照失败：'+r.error}}finally{b.disabled=false;b.textContent='拍照'}};
async function connect(){
  const key=location.hash.slice(1);
  if(key){
    history.replaceState(null,'','/');
    await fetch('/api/session',{method:'POST',headers:{'X-Console':key}})
  }
  const r=await fetch('/api/status');
  if(!r.ok){$('role').textContent='请在 Termux 运行 sh ~/muu/scripts/x21a-console.sh 或由配对电脑打开';return}
  paint(await r.json());
  const events=new EventSource('/api/events')
  events.onmessage=e=>paint(JSON.parse(e.data))
  events.onerror=()=>{$('role').textContent='状态已过期，等待重连或重新授权'}
}
connect().catch(()=>{$('role').textContent='控制台暂不可达'});
</script></body></html>`

const ui=createHttpServer((req,res)=>{
  const allowed=['127.0.0.1:18447','localhost:18447']
  if(!allowed.includes(req.headers.host) || (req.headers.origin && req.headers.origin!=='http://'+req.headers.host) ||
     req.headers['sec-fetch-site']==='cross-site')return res.writeHead(403).end()
  const url=(req.url||'/').split('?')[0]
  if(req.method==='GET' && url==='/'){res.writeHead(200,{'content-type':'text/html;charset=utf-8','cache-control':'no-store'});return res.end(PAGE)}
  res.setHeader('Cache-Control','no-store')
  if(req.method==='POST'&&url==='/api/session'&&((ticket&&Date.now()<ticketUntil&&req.headers['x-console']===ticket)||consumeLocalTicket(req.headers['x-console']))){
    ticket=''
    session=randomBytes(32).toString('hex')
    sessionUntil=Date.now()+3600000
    res.setHeader('Set-Cookie','console='+session+'; HttpOnly; SameSite=Strict; Path=/api; Max-Age=3600')
    return json(res,200,{ok:true})
  }
  const authorized=()=>session&&Date.now()<sessionUntil&&(req.headers.cookie||'').split('; ').includes('console='+session)
  if(!authorized())return res.writeHead(403).end()
  if(url==='/api/events'&&req.method==='GET'){
    res.writeHead(200,{'content-type':'text/event-stream'})
    const push=()=>{if(!authorized())return res.end();if(!res.writableNeedDrain)res.write('data: '+JSON.stringify({...state(),launchUrl})+'\n\n')}
    const timer=setInterval(push,5000)
    res.on('close',()=>clearInterval(timer));push();return
  }
  const localOp=async(fn)=>{try{const r=await fn();json(res,200,{...r,launchUrl})}catch(e){json(res,200,{...state(),ok:false,error:String(e?.message||e)})}}
  const local={...state(),launchUrl}
  if(req.method==='GET' && url==='/api/status')return json(res,200,local)
  if(req.method==='POST' && url==='/api/stop' && leaseValid(owner()))return json(res,409,{...local,ok:false,error:'临时接管中，请先完成受控交还'})
  if(req.method==='POST' && url==='/api/start')return localOp(async()=>{start();return {...state(),ok:true}})
  if(req.method==='POST' && url==='/api/stop')return localOp(async()=>{stop();return {...state(),ok:true}})
  if(req.method==='POST' && url==='/api/check')return localOp(async()=>({...state(),verified:await check(),ok:true}))
  if(req.method==='POST' && url==='/api/camera')return localOp(async()=>{try{const p=await capture(appMode);return {...state(),ok:true,photo:{name:p.name,size:p.size}}}catch(e){return {...state(),ok:false,error:String(e?.message||e)}}})
  if(req.method==='GET' && url==='/api/photo'){
    const files=photoFiles()
    const pick=(lastPhoto&&files.find(f=>f.name===lastPhoto.name))||files[0]
    if(!pick){res.writeHead(404);return res.end()}
    try{
      const buf=readFileSync(join(appMode?PHOTO_DIR:CAMERA_DIR,pick.name))
      res.writeHead(200,{'content-type':/\.png$/i.test(pick.name)?'image/png':'image/jpeg','content-length':buf.length,'cache-control':'no-store'})
      return res.end(buf)
    }catch{res.writeHead(404);return res.end()}
  }
  res.writeHead(404);res.end()
})
ui.on('error',()=>{})
ui.listen(18447,'127.0.0.1')

process.on('SIGTERM',()=>{stop();server.close();ui.close()})
