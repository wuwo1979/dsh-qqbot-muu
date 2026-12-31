import {DatabaseSync} from 'node:sqlite'
import {mkdirSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'

function pathFor(root,account){
  if(!/^[a-f0-9]{64}$/.test(account))throw Error('invalid inbox account')
  return join(root,'.qqbot','inbox-'+account+'.sqlite')
}
function messageKind(msg,attachments){
  const typeOf=a=>String(a?.content_type??a?.contentType??a?.type??'').toLowerCase()
  if(attachments.length){
    if(attachments.some(a=>/image/.test(typeOf(a))))return 'image'
    if(attachments.some(a=>/audio|voice|silk/.test(typeOf(a))))return 'voice'
    if(attachments.some(a=>/video/.test(typeOf(a))))return 'video'
    return 'file'
  }
  const t=String(msg.contentType??msg.messageType??'').toLowerCase()
  if(/image/.test(t))return 'image'
  if(/audio|voice|silk/.test(t))return 'voice'
  if(/video/.test(t))return 'video'
  if(msg.attachments?.length)return 'file'
  return 'text'
}
function attachmentSummary(list){
  return (Array.isArray(list)?list:[]).slice(0,8).map(a=>({
    url:String(a?.url??'').slice(0,1500),
    content_type:String(a?.content_type??a?.contentType??a?.type??'').slice(0,80),
    name:String(a?.filename??a?.name??'').slice(0,160),
    size:Number(a?.size)||0,
  })).filter(a=>a.url||a.name)
}
function detectMention(msg,appId){
  if(msg.wasMentioned===true||msg.rawEventType==='GROUP_AT_MESSAGE_CREATE')return true
  if(Array.isArray(msg.mentions)&&msg.mentions.some(m=>m?.is_you===true))return true
  const c=String(msg.content||''),id=String(appId||'')
  return !!id&&(c.includes(`<@${id}>`)||c.includes(`<@!${id}>`))
}
export function persistAccepted(root,appId,msg){
  if(!appId||!msg.messageId||msg.senderIsBot||!['c2c','group'].includes(msg.kind))return
  const peer=msg.kind==='group'?msg.groupOpenid:msg.senderId
  if(!peer)throw Error('missing peer')
  const account=createHash('sha256').update(String(appId)).digest('hex')
  mkdirSync(join(root,'.qqbot'),{recursive:true,mode:0o700})
  const db=new DatabaseSync(pathFor(root,account))
  try{
    db.exec('PRAGMA busy_timeout=1500; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS inbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT,peer TEXT,id TEXT,record TEXT,UNIQUE(scope,peer,id)); CREATE TABLE IF NOT EXISTS generation(k INTEGER PRIMARY KEY,v TEXT)')
    db.prepare('INSERT OR IGNORE INTO generation VALUES(1,?)').run(randomUUID())
    const attachments=attachmentSummary(msg.attachments)
    const kind=messageKind(msg,attachments)
    const raw=String(msg.content??'')
    const stamp=typeof msg.timestamp==='number'?msg.timestamp:Date.parse(msg.timestamp)
    const row={id:String(msg.messageId),s:String(msg.senderId||''),n:String(msg.senderName||''),
      t:Number.isFinite(stamp)?stamp:Date.now(),k:kind,
      x:kind==='text'?raw:(raw.trim()&&!/^\[[^\]]+\]$/.test(raw.trim())?raw:`[${kind}]`),
      ...(msg.kind==='group'?{m:detectMention(msg,appId)}:{}),
      attachmentCount:attachments.length,attachments}
    db.prepare('INSERT OR IGNORE INTO inbox(scope,peer,id,record) VALUES(?,?,?,?)').run(msg.kind,String(peer),row.id,JSON.stringify(row))
  }finally{db.close()}
}
export function inboxPage(root,account,cursor){
  const path=pathFor(root,account)
  if(!existsSync(path))return {done:true}
  const db=new DatabaseSync(path,{readOnly:true})
  try{
    const generation=db.prepare('SELECT v FROM generation WHERE k=1').get().v
    const after=cursor.generation===generation?cursor.after:0
    if(!Number.isSafeInteger(after)||after<0)throw Error('invalid sequence')
    const rows=db.prepare('SELECT seq,scope,peer,record FROM inbox WHERE seq>? ORDER BY seq LIMIT 32').all(after)
    return {generation,rows,done:rows.length<32}
  }finally{db.close()}
}

// Receipt of an event, model completion and platform delivery are separate facts.
// Keep the local processing outcome keyed by inbox sequence. Never replay from it.
export function recordProcessing(root,appId,target,ids,state,logger){
  if(process.env.QQBOT_HA_INBOX!=='1'||!appId||!target||!ids?.length)return
  let db
  try{
    const account=createHash('sha256').update(String(appId)).digest('hex')
    const path=pathFor(root,account)
    if(!existsSync(path))return
    db=new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout=200;BEGIN IMMEDIATE;CREATE TABLE IF NOT EXISTS processing(seq INTEGER PRIMARY KEY,state TEXT,at INTEGER)')
    const mark=db.prepare("INSERT INTO processing SELECT seq,?,? FROM inbox WHERE scope=? AND peer=? AND id=? ON CONFLICT(seq) DO UPDATE SET state=excluded.state,at=excluded.at WHERE processing.state!='model_completed'")
    for(const id of new Set(ids))if(id)mark.run(state,Date.now(),target.scope,String(target.targetId),String(id))
    db.exec('COMMIT')
  }catch{logger?.warn?.('[HA] 本轮任务状态未写入，需核对收件箱')}
  finally{db?.close()}
}
