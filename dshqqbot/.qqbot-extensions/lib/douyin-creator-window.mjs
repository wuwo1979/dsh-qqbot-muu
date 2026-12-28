import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
const launch=promisify(execFile)
let starting
let bindingQueue=Promise.resolve()
const pause=ms=>new Promise(r=>setTimeout(r,ms))
async function running(){
  if(!process.env.LOCALAPPDATA)return
  try{
    const file=join(process.env.LOCALAPPDATA,'QQBot','DouyinCreator','DevToolsActivePort')
    const [port,path]=(await readFile(file,'utf8')).trim().split(/\r?\n/)
    if(!/^\d{1,5}$/.test(port)||!/^\/devtools\/browser\/[\w-]+$/.test(path))return
    const url='http://127.0.0.1:'+port
    const res=await fetch(url+'/json/version',{redirect:'error',signal:AbortSignal.timeout(1800)})
    if(res.ok&&new URL((await res.json()).webSocketDebuggerUrl).pathname===path)return url
  }catch{}
}
async function start(){
  const active=await running()
  if(active)return active
  if(process.platform!=='win32')throw new Error('投稿专窗目前仅支持 Windows')
  const script=fileURLToPath(new URL('../../../scripts/douyin-creator-window.py',import.meta.url))
  try {
    await launch('python',['-X','utf8',script,'--publish-center'],{windowsHide:true,timeout:65000})
  } catch (e) {
    const detail=String(e?.stderr||e?.stdout||e?.message||e).replace(/\s+/g,' ').trim().slice(-240)
    const failure=new Error('投稿专窗未能打开：'+detail+'。原登录资料与任务未清除，网络恢复后重试即可，不要重新扫码或另建任务')
    failure.code='creator_window_unavailable'
    throw failure
  }
  for(let i=0;i<12;i++){await pause(500);const url=await running();if(url)return url}
  throw new Error('请关闭旧的非桥接投稿专窗后再打开，不必清除登录')
}
async function obtainBinding({upload=false}={}){
  starting ||= start().finally(()=>{starting=null})
  const cdpUrl=await starting
  const path=upload?'upload':'manage'
  const url='https://creator.douyin.com/creator-micro/content/'+path
  const request=(p,method='GET')=>fetch(cdpUrl+p,{method,redirect:'error',signal:AbortSignal.timeout(5000)})
  // Reuse an existing tab at the exact requested route. A completed draft moves
  // to /content/publish (or another route), so it is never selected as a blank
  // upload tab. Old runs could leave several manage tabs; reusing the first
  // one avoids growing a new tab (and losing the saved binding) on every query.
  const tabs=(await (await request('/json/list')).json()).filter(t=>t.type==='page'&&t.url.split('?')[0]===url)
  if(tabs.length>=1)return {cdpUrl,targetId:tabs[0].id}
  const r=await request('/json/new?'+encodeURIComponent(url),'PUT')
  if(!r.ok)throw Error('专窗未能新建创作者页面')
  const tab=await r.json()
  for(let i=0;i<24;i++){
    await pause(500)
    if((await (await request('/json/list')).json()).some(t=>t.id===tab.id&&t.url.split('?')[0]===url&&t.title.includes('抖音'))){
      await pause(1800)
      return {cdpUrl,targetId:tab.id}
    }
  }
  throw Error('创作者页面尚未就绪，登录状态未知')
}

export function dedicatedBinding(opts={}){
  // Serialize tab discovery/creation. `start` only deduplicates browser launch;
  // without this queue two simultaneous prepares could both observe no tab and
  // each create one. Callers still own the editor lock for write operations.
  const run=()=>obtainBinding(opts)
  const pending=bindingQueue.then(run,run)
  bindingQueue=pending.catch(()=>{})
  return pending
}
