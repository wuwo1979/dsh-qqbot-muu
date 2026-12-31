// Operate the isolated USB installation. No production login or host startup.
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {configOf,openPair} from '../dist/features/dsh-pair.js'
import {serve} from './dsh-pair.mjs'

const cmd=process.argv[2] || 'status'
const here=dirname(fileURLToPath(import.meta.url))
const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8',windowsHide:true,timeout:15000}).trim()
const env='cd /data/local/tmp/muu-pair-v1 && export HOME=$PWD TMPDIR=$PWD LD_LIBRARY_PATH=$PWD/arm64 PATH=$PWD/arm64:$PATH OPENSSL_CONF=/dev/null && '
const REVERSE='tcp:18443 tcp:18443'

// 连接或重插手机前先确保：vivo X21A 的自动播放设为不执行操作（两处都写），
// 否则 Windows 每次重新枚举手机都会弹出资源管理器窗口。失败不影响主流程。
function guardAutoplay(){
  if(process.platform!=='win32') return
  try{ spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(here,'x21a-autoplay-guard.ps1')],{windowsHide:true,stdio:'ignore',timeout:20000}) }catch{}
}

function findX21a(){
  let listed
  try{ listed=adb('devices','-l').split(/\r?\n/).filter(l=>l.trim() && !/^List of devices/.test(l)) }
  catch(e){ return {error:'adb 无法执行：'+String(e?.message||e).split('\n')[0]} }
  const ready=listed.filter(l=>/^[\w-]+\s+device\s+.*\bmodel:vivo_X21A(?:\s|$)/.test(l))
  if(ready.length===1) return {serial:ready[0].split(/\s/)[0]}
  if(ready.length>1) return {error:'检测到多台 vivo X21A，请只保留一台'}
  const x21=listed.find(l=>/\bmodel:vivo_X21A(?:\s|$)/.test(l))
  if(x21) {
    const state=x21.split(/\s+/)[1]
    if(state==='unauthorized') return {error:'X21A 未授权 USB 调试：请在手机上允许调试并勾选始终允许'}
    if(state==='offline') return {error:'X21A 处于 offline：重新插拔数据线，必要时在开发者选项里重新打开 USB 调试'}
    return {error:'X21A 连接状态异常（'+state+'）：请重新插拔数据线后再试'}
  }
  return {error:'需要一台已授权的 USB vivo X21A（当前未检测到：检查数据线、USB 调试开关与 USB 模式）'}
}

function reverseReady(serial){
  try{ return adb('-s',serial,'reverse','--list').split(/\r?\n/).some(x=>x.endsWith(' '+REVERSE)) }catch{ return false }
}
function ensureReverse(serial){
  if(reverseReady(serial)) return
  adb('-s',serial,'reverse','--no-rebind','tcp:18443','tcp:18443')
  if(!reverseReady(serial)) throw Error('adb reverse tcp:18443 建立失败')
}

function foreground(serial,command) {
  return new Promise(resolve=>{
    const child=spawn('adb',['-s',serial,'shell',env+command],{stdio:'inherit',windowsHide:true})
    const stop=()=>child.kill()
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
    child.once('exit',(code)=>{ process.off('SIGINT',stop); process.off('SIGTERM',stop); resolve(code||0) })
    child.once('error',()=>resolve(1))
  })
}

// 长期同步：USB 断开、adb server 重建或手机端同步进程退出后自动重建反向转发并重新拉起手机端进程，
// 不再像以前那样一次掉线就整体退出、必须手动重跑。
async function serveX21a(pair,c){
  const svc=serve(c,pair)
  let stopped=false, child=null
  const stop=()=>{ if(stopped) return; stopped=true; try{child?.kill()}catch{}; try{svc.stop()}catch{} }
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try{ await once(svc.server,'listening') }
  catch(e){
    svc.stop()
    throw Error(e?.code==='EADDRINUSE' ? '本机 18443 端口已被占用：可能已有一个 serve 在运行，请先结束它' : '同步服务启动失败：'+(e?.message||e))
  }
  console.log('MuU USB · 模拟账号 · USB 掉线后自动恢复，Ctrl+C 结束')
  let last=''
  const note=m=>{ if(m!==last){ last=m; console.log(new Date().toLocaleTimeString('zh-CN',{hour12:false})+' '+m) } }
  while(!stopped){
    const dev=findX21a()
    if(!dev.serial){ note('等待手机：'+dev.error); await sleep(3000); continue }
    try{ ensureReverse(dev.serial) }
    catch(e){ note('USB 反向转发未就绪（'+e.message+'），3 秒后重试'); await sleep(3000); continue }
    note('USB 已连接 '+dev.serial+'，反向转发就绪，启动手机端同步进程')
    const code=await new Promise(resolve=>{
      const proc=child=spawn('adb',['-s',dev.serial,'shell',env+'exec node scripts/dsh-pair.mjs serve phone/pair.json'],{stdio:'inherit',windowsHide:true})
      proc.once('error',()=>resolve(-1))
      proc.once('exit',(code)=>resolve(code))
    })
    child=null
    if(stopped) break
    note('手机端同步进程已退出（code '+code+'），3 秒后检查 USB 并自动恢复')
    await sleep(3000)
  }
  svc.stop()
  console.log('同步服务已停止')
}

guardAutoplay()
const c=configOf('secrets/muu-pc/pair.json')
if(c.appId!=='mock'||c.node!=='pc'||c.deployment!=='muu'||c.port!==18443||c.bind) throw Error('仅用于 MuU USB 隔离环境')
const pair=openPair(c)
try {
  if(cmd==='serve') await serveX21a(pair,c)
  else {
    const dev=findX21a()
    if(dev.error) throw Error(dev.error)
    const serial=dev.serial
    const run=(...args)=>adb('-s',serial,...args)
    if(!/^vivo[ _]X21A$/i.test(run('shell','getprop','ro.product.model'))) throw Error('型号不符')
    if(cmd==='status') console.log({pc:pair.info(),x21a:JSON.parse(run('shell',env+'node scripts/dsh-pair.mjs status phone/pair.json')),reverse:reverseReady(serial)})
    else if(cmd==='probe') await foreground(serial,'node x21a-probe.mjs')
    else if(cmd==='web-optimize' || cmd==='web-restore') {
      run('push','scripts/x21a-web-optimize.mjs','/data/local/tmp/muu-pair-v1/')
      await foreground(serial,'node x21a-web-optimize.mjs'+(cmd==='web-restore'?' --restore':''))
    }
    else if(cmd==='web-check') {
      run('push','scripts/x21a-web-check.mjs','/data/local/tmp/muu-pair-v1/')
      await foreground(serial,'node x21a-web-check.mjs')
    }
    else throw Error('status | serve | probe | web-check | web-optimize | web-restore')
  }
} finally {pair.close()}
