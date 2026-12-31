import {randomUUID} from 'node:crypto'
const jobs=new Map()
export function cameraJob(scope,id,run){
  const now=Date.now()
  for(const [key,job] of jobs)if(job.result&&job.expires<now)jobs.delete(key)
  if(id){
    const job=jobs.get(id)
    if(!job||job.scope!==scope)return {ok:false,error:'拍照任务不存在或已过期'}
    return job.result||{ok:true,pending:true,id}
  }
  for(const [key,job] of jobs)if(!job.result){
    if(job.scope===scope)return {ok:true,pending:true,id:key}
    return {ok:false,error:'相机正在使用'}
  }
  if(jobs.size>=64)return {ok:false,error:'请稍后再试'}
  const key=randomUUID(),job={scope,expires:now+300000}
  jobs.set(key,job)
  Promise.resolve().then(run).then(r=>{job.result=r},()=>{job.result={ok:false,error:'未确认照片已保存，请先核对手机记录，未自动重拍'}})
  return {ok:true,pending:true,id:key}
}
export function registry(cfg, entries=[]){
  if(!Array.isArray(entries)||entries.length>8)throw Error('invalid standby list')
  const ids=new Set([cfg.node,cfg.peer])
  return entries.map(({id,label,priority,host,enabled=true})=>{
    if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,48}$/.test(id)||ids.has(id)||typeof enabled!=='boolean'||!Number.isInteger(priority)||priority<1||priority>999)throw Error('invalid standby')
    if(typeof host!=='string'||!/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host)||host.split('.').some(n=>Number(n)>255))throw Error('expected tailnet IP')
    ids.add(id)
    return {id,label:String(label||id).slice(0,48),priority,host,enabled}
  }).sort((a,b)=>a.priority-b.priority||a.id.localeCompare(b.id))
}
export function snapshot(node,status,owner){
  const online=status?.qq?.online===true
  const role=!node.enabled?'已停用':!status?'不可达或未配对':owner===node.id?
    (status.qq?.enabled && status.qq?.authorized===true && online?'临时接管':'接管未就绪'):(online||status.qq?.enabled)?'权限冲突':status.webReady?'热备用':'服务未就绪'
  return {id:node.id,label:node.label,priority:node.priority,role,observedAt:status?new Date().toISOString():null,
    qq:!status?'未核验':online?'网关在线':status.qq?.enabled?'未连接':'未启用',
    authority:status?.qq?.authorized===true,receive:status?.qq?.canReceive===true,
    model:!status?'未知':status.flashConfigured?'已配置，未验证':'未配置',
    webReady:!!status?.webReady,leaseExpiresAt:status?.qq?.leaseExpiresAt||null,
    lastContactAt:status?.lastContactAt||null,camera:status?.cameraBusy?'忙碌':'未核验'}
}
