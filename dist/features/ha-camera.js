import {readFileSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {assertCanSend,loadHaState} from './ha-authority.js'

export function cameraIntent(msg){
  return msg.kind==='c2c' && !msg.senderIsBot && !!msg.senderId && !!msg.messageId &&
    !msg.attachments?.length && /^(?:\/副机拍照|请?(?:用|调用)?(?:副机|X21A)(?:的)?(?:摄像头)?拍(?:一张)?照(?:片)?)[。！!]?$/iu.test(String(msg.content||'').trim())
}
export async function handleCamera(ctx,config,root,logger){
  const m=ctx.message
  if(!cameraIntent(m)||!config.appId)return false
  const base=dirname(root),dir=join(base,'secrets','muu-pc')
  const file=join(dir,'ha.json')
  if(!existsSync(file))return false
  ctx.stop('device-camera')
  const allowed=()=>{
    const grant=JSON.parse(readFileSync(file,'utf8')).camera
    const ha=loadHaState(root)
    if(!ha.appId||ha.primary!==ha.node||ha.state!=='ACTIVE'||existsSync(join(root,'.dsh-pair-required')))throw Error('not active')
    assertCanSend({dataRoot:root,node:ha.node,deployment:ha.deployment,appId:config.appId})
    return grant?.enabled===true && grant.appId===String(config.appId) &&
      Array.isArray(grant.privateSenders) && grant.privateSenders.includes(String(m.senderId))
  }
  let db,key,stage='permission'
  try{
    if(!allowed()){await ctx.bot.sendText(ctx.replyTarget,'副机拍照未授权，请检查本机设备权限设置。');return true}
    db=new DatabaseSync(join(dir,'camera-tasks.sqlite'))
    db.exec('PRAGMA busy_timeout=1500; CREATE TABLE IF NOT EXISTS tasks(k TEXT PRIMARY KEY,at INTEGER,state TEXT)')
    key=createHash('sha256').update(JSON.stringify([config.appId,m.senderId,m.messageId])).digest('hex')
    if(!db.prepare("INSERT OR IGNORE INTO tasks VALUES(?,?,'accepted')").run(key,Date.now()).changes)return true
    const mod=await import(pathToFileURL(join(base,'scripts','dsh-ha.mjs')).href)
    if(String(mod.businessAppId())!==String(config.appId)||!allowed())throw Error('binding changed')
    stage='capture'
    const shot=mod.captureDevicePhoto()
    const ack=Promise.resolve().then(()=>ctx.bot.sendText(ctx.replyTarget,'已受理，正在请求副机拍照。')).catch(()=>{})
    const [result]=await Promise.all([shot,ack])
    if(!allowed())throw Error('authority changed')
    stage='delivery'
    db.prepare("UPDATE tasks SET state='sending' WHERE k=?").run(key)
    const receipt=await ctx.bot.sendImage(ctx.replyTarget,{localPath:result.file})
    db.prepare('UPDATE tasks SET state=? WHERE k=?').run(receipt?.id?'sent':'review',key)
  }catch{
    if(db&&key)db.prepare("UPDATE tasks SET state='review' WHERE k=?").run(key)
    logger.warn('副机拍照需要核对，未自动重试，阶段 '+stage)
    if(stage==='capture')try{if(allowed())await ctx.bot.sendText(ctx.replyTarget,'未确认照片回传，请核对手机记录，未自动重拍。')}catch{}
  }finally{db?.close()}
  return true
}
