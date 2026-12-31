import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync,existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {persistAccepted,inboxPage} from '../dist/features/ha-inbox.js'
import {pullInbox} from './x21a-history.mjs'
import {mergeRecoveryArchive,seedRecoveredCatchup} from './dsh-business-merge.mjs'
import {listPendingReview} from '../dist/features/catchup.js'

const root=mkdtempSync(join(tmpdir(),'ha-offline-'))
try{
  const data=join(root,'dshqqbot'); mkdirSync(join(data,'.qqbot-extensions','data'),{recursive:true}); mkdirSync(join(data,'.qqbot'),{recursive:true})
  // 1) 入站先落盘：普通群消息/未@消息/私聊/附件/昵称/正文都必须留存
  const t0=Date.parse('2026-12-30T12:00:00Z')
  persistAccepted(data,1905888395,{messageId:'m1',kind:'group',groupOpenid:'G1',senderId:'U1',senderName:'甲',content:'普通群聊不回复但必须保存',timestamp:new Date(t0).toISOString()})
  persistAccepted(data,1905888395,{messageId:'m2',kind:'group',groupOpenid:'G1',senderId:'U1',senderName:'甲',content:'<@1905888395> 请回答这个问题',timestamp:new Date(t0+1000).toISOString()})
  persistAccepted(data,1905888395,{messageId:'m3',kind:'c2c',senderId:'U2',senderName:'乙',content:'私聊带图',attachments:[{url:'https://example.invalid/a.jpg',content_type:'image/jpeg',filename:'a.jpg',size:123}],timestamp:new Date(t0+2000).toISOString()})
  const account=createHash('sha256').update('1905888395').digest('hex')
  const recPath=join(root,'recovery.sqlite')
  const pull=async()=>pullInbox(recPath,account,async c=>({account,...inboxPage(data,account,c)}))
  assert.equal(await pull(),3)
  const rec=new DatabaseSync(recPath)
  const recRows=rec.prepare('SELECT scope,peer,outgoing,record FROM mobile_messages ORDER BY ts').all()
  assert.equal(recRows.length,3)
  const a=JSON.parse(recRows[0].record)
  assert.equal(a.n,'甲'); assert.equal(a.x,'普通群聊不回复但必须保存')
  const b=JSON.parse(recRows[1].record)
  assert.equal(b.m,true)
  const c=JSON.parse(recRows[2].record)
  assert.equal(c.k,'image'); assert.equal(c.attachments.length,1); assert.equal(c.attachments[0].url,'https://example.invalid/a.jpg')
  // 手机实际发出的有效回复与占位符回复
  rec.prepare('INSERT INTO mobile_messages VALUES(?,?,?,?,?,?,?)').run(account,'group','G1','r1',1,t0+500,JSON.stringify({id:'r1',s:'self',n:'机器人',t:t0+500,k:'text',x:'这是正式回复',me:true}))
  rec.prepare('INSERT INTO mobile_messages VALUES(?,?,?,?,?,?,?)').run(account,'c2c','U2','r2',1,t0+2500,JSON.stringify({id:'r2',s:'self',n:'机器人',t:t0+2500,k:'text',x:'……',me:true}))
  rec.close()

  // 2) 合并到正式 chat + canonical msg-history，旧 ha-recovery 行迁移并去重
  const mem=join(data,'.qqbot','memory.db')
  const mdb=new DatabaseSync(mem)
  mdb.exec('CREATE TABLE chat(fp TEXT PRIMARY KEY,scope TEXT,ts INTEGER,dir TEXT,sender_id TEXT,sender TEXT,kind TEXT,text TEXT,media TEXT,msg_id TEXT,src TEXT)')
  mdb.prepare('INSERT INTO chat VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('id:group:G1:m2','group:G1',t0+1000,'in','U1','','attachment','','', 'm2','ha-recovery')
  mdb.close()
  const m1=mergeRecoveryArchive({dataRoot:data,recoveryPath:recPath,account})
  assert.equal(m1.ok,true)
  const mdb2=new DatabaseSync(mem,{readOnly:true})
  assert.equal(mdb2.prepare("SELECT count(*) n FROM chat WHERE src='ha-recovery'").get().n,0)
  const rows=mdb2.prepare('SELECT fp,scope,dir,sender_id,sender,kind,text,media,msg_id,src FROM chat ORDER BY ts').all()
  assert.equal(rows.length,5)
  assert.equal(rows[0].src,'msg-history'); assert.equal(rows[0].sender,'甲'); assert.equal(rows[0].text,'普通群聊不回复但必须保存')
  assert.ok(rows[0].fp.startsWith('id:group:G1:') && rows[0].fp.length<='id:group:G1:'.length+120)
  assert.equal(rows.find(r=>r.msg_id==='m3').kind,'image')
  assert.equal(rows.find(r=>r.msg_id==='m3').media,JSON.stringify(['image']))
  assert.equal(rows.find(r=>r.msg_id==='r2').text,'……')
  mdb2.close()
  const histDir=join(data,'.qqbot','msg-history','group_G1')
  assert.ok(existsSync(histDir))
  const files=(await import('node:fs')).readdirSync(histDir).filter(f=>f.endsWith('.jsonl'))
  const lines=files.flatMap(f=>readFileSync(join(histDir,f),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse))
  assert.equal(lines.filter(x=>x.id==='m2').length,1,'canonical history deduped')
  assert.equal(lines.find(x=>x.id==='m1').n,'甲')
  assert.equal(lines.find(x=>x.id==='r1').me,true)

  // 3) catchup 导入：有效回复不补答；占位符/未回复的私聊进入现有待答；普通群不强制补答；@群且未答保留
  await seedRecoveredCatchup({dataRoot:data,recoveryPath:recPath,account,appId:'1905888395'})
  const cd=new DatabaseSync(join(data,'.qqbot','catchup-'+createHash('sha256').update('1905888395').digest('hex').slice(0,24)+'.sqlite'),{readOnly:true})
  const pending=cd.prepare('SELECT scope,peer,state,body FROM pending ORDER BY rowid').all()
  cd.close()
  // m1 普通群 -> 不补；m2 @群 未答 -> 补；m3 私聊只有…… -> 补；r1/r2 是 out 不会入
  assert.equal(pending.filter(p=>p.peer==='G1').length,1)
  assert.match(pending.find(p=>p.peer==='G1').body,/请回答这个问题/)
  assert.equal(pending.filter(p=>p.peer==='U2').length,1)
  assert.equal(pending.find(p=>p.peer==='U2').body,'私聊带图')
  // 再导一次不重复、不重新打开已结案
  await seedRecoveredCatchup({dataRoot:data,recoveryPath:recPath,account,appId:'1905888395'})
  const cd2=new DatabaseSync(join(data,'.qqbot','catchup-'+createHash('sha256').update('1905888395').digest('hex').slice(0,24)+'.sqlite'),{readOnly:true})
  assert.equal(cd2.prepare('SELECT count(*) n FROM pending').get().n,2)
  cd2.close()
  console.log('PASS offline inbound persistence, canonical history merge, placeholder not accepted, catchup seeding rules')
}finally{rmSync(root,{recursive:true,force:true})}
