import { homedir } from 'node:os'
import { join,resolve,dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)
const marker=join(homedir(),'.qqbot-strata-paused')
export const paused=()=>existsSync(marker)
function managerPath(){
  const base=resolve(dirname(fileURLToPath(import.meta.url)),'../../..')
  let root
  try { root=JSON.parse(readFileSync(join(base,'config/repo-root.json'),'utf8')).root } catch {}
  for(const dir of [process.env.QQBOT_ROOT,process.env.QQBOT_REPO_ROOT,root,base].filter(Boolean)){
    const file=join(dir,'services/compute/manager.py')
    if(existsSync(file)&&existsSync(join(dirname(file),'config.json')))return file
  }
}
export async function status(){
  try {
    const r=await fetch('http://127.0.0.1:8180/v1/models',{signal:AbortSignal.timeout(1400),redirect:'error'})
    const data=(await r.json()).data
    return {paused:paused(),live:r.ok&&Array.isArray(data)?true:null}
  }catch(e){return {paused:paused(),live:e.cause?.code==='ECONNREFUSED'?false:null}}
}
let pending
async function release(){
  writeFileSync(marker,'paused\n',{mode:0o600})
  const before=await status()
  if(before.live===null)throw Error('Strata 状态未知，已暂停唤醒，请稍后复查')
  if(before.live){
    let r
    try {
      r=await fetch('http://127.0.0.1:8199/api/backend/strata/release',{method:'POST',headers:{'content-type':'application/json'},body:'{"force":false}',signal:AbortSignal.timeout(30000),redirect:'error'})
    }catch(e){
      const script=managerPath()
      if(e.cause?.code!=='ECONNREFUSED'||!script)throw Error('算力管理器不可用，已暂停唤醒，未确认卸载')
      const result=await run('python',[script,'release','strata'],{windowsHide:true,timeout:30000,env:{...process.env,PYTHONUTF8:'1'}}).catch(()=>null)
      if(!result||!JSON.parse(result.stdout)?.ok)throw Error('本机管理器未确认卸载，请检查在途任务')
    }
    if(r&&(!r.ok||!(await r.json()).ok))throw Error('算力管理器拒绝卸载，请等待在途任务完成')
  }
  const after=await status()
  if(after.live!==false||!after.paused)throw Error('未确认 Strata 已停止，请刷新后重试')
  return {ok:true,...after}
}
export async function control(action){
  if(action==='strata-pause'){
    pending??=release().finally(()=>{pending=null})
    return pending
  }
  if(action!=='strata-resume'||pending)throw Error('操作冲突，请稍后重试')
  rmSync(marker,{force:true})
  return {ok:!paused(),...(await status())}
}
