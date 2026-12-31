import {readdirSync,openSync,closeSync,readSync,constants,existsSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
const valid=/^(group|c2c)_([A-Za-z0-9_-]{1,150})\/\d{4}-\d\d-\d\d\.jsonl$/
export function historyPage(root,cursor={}){
  const base=join(root,'.qqbot/msg-history')
  const files=[]
  if(existsSync(base))for(const dir of readdirSync(base,{withFileTypes:true})){
    if(!dir.isDirectory()||!/^(group|c2c)_[A-Za-z0-9_-]+$/.test(dir.name))continue
    for(const name of readdirSync(join(base,dir.name))){
      const path=dir.name+'/'+name
      if(valid.test(path))files.push(path)
    }
  }
  const file=files.sort().find(p=>p>=(cursor.file||''))
  if(!file)return {done:true}
  const offset=file===cursor.file?cursor.offset:0
  if(!Number.isSafeInteger(offset)||offset<0)throw Error('bad cursor')
  const fd=openSync(join(base,file),constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const b=Buffer.alloc(128*1024)
    const n=readSync(fd,b,0,b.length,offset)
    const end=b.lastIndexOf(10,n-1)+1
    if(n===b.length&&!end)throw Error('oversized history record')
    const rows=end?b.toString('utf8',0,end).trimEnd().split('\n').map(s=>JSON.parse(s)):[]
    return {file,rows,next:n===b.length?{file,offset:offset+end}:{file:file+'~',offset:0}}
  }finally{closeSync(fd)}
}
function mergeRecord(oldObj, newObj) {
  const out = { ...oldObj };
  for (const [k, v] of Object.entries(newObj || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (k === 'attachments') {
      if (Array.isArray(v) && v.length && !(Array.isArray(out.attachments) && out.attachments.length)) out.attachments = v;
    } else if (k === 'm') {
      if (v === true) out.m = true;
    } else if (k === 'n') {
      if (!out.n || String(v).length > String(out.n).length) out.n = v;
    } else if (k === 'x') {
      if (!out.x || String(out.x).trim().length < String(v).trim().length) out.x = v;
    } else if (out[k] === undefined || out[k] === null || out[k] === '') out[k] = v;
  }
  return out;
}

export async function pullHistory(path,account,fetch){
  const db=new DatabaseSync(path)
  let added=0,cursor={}
  try{
    db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS mobile_messages(account TEXT,scope TEXT,peer TEXT,id TEXT,outgoing INTEGER,ts INTEGER,record TEXT,PRIMARY KEY(account,scope,peer,id,outgoing))')
    const get=db.prepare('SELECT record FROM mobile_messages WHERE account=? AND scope=? AND peer=? AND id=? AND outgoing=?')
    const add=db.prepare('INSERT OR IGNORE INTO mobile_messages VALUES(?,?,?,?,?,?,?)')
    const upd=db.prepare('UPDATE mobile_messages SET record=? WHERE account=? AND scope=? AND peer=? AND id=? AND outgoing=?')
    const save=(account,scope,peer,r,outgoing,ts,record)=>{
      const old=get.get(account,scope,peer,r.id,outgoing)
      if(!old){add.run(account,scope,peer,r.id,outgoing,ts,record);return 1}
      let merged
      try{merged=mergeRecord(JSON.parse(old.record),r)}catch{merged=r}
      const json=JSON.stringify(merged)
      if(json!==old.record){upd.run(json,account,scope,peer,r.id,outgoing);return 1}
      return 0
    }
    for(;;){
      const p=await fetch(cursor)
      if(p.account!==account)throw Error('history account mismatch')
      if(p.done)return {added}
      const match=valid.exec(p.file)
      if(!match||!Array.isArray(p.rows)||!(p.next.file>(cursor.file||'')||p.next.file===cursor.file&&p.next.offset>cursor.offset))throw Error('invalid history page')
      db.exec('BEGIN IMMEDIATE')
      try{
        for(const r of p.rows){
          if(!r.id||typeof r.id!=='string'||!Number.isSafeInteger(r.t))throw Error('invalid history row')
          added+=save(account,match[1],match[2],r,r.me?1:0,r.t,JSON.stringify(r))
        }
        db.exec('COMMIT')
      }catch(e){db.exec('ROLLBACK');throw e}
      cursor=p.next
    }
  }finally{db.close()}
}

export async function pullInbox(path,account,fetch){
  const db=new DatabaseSync(path)
  let added=0
  try{
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS mobile_messages(account TEXT,scope TEXT,peer TEXT,id TEXT,outgoing INTEGER,ts INTEGER,record TEXT,PRIMARY KEY(account,scope,peer,id,outgoing)); CREATE TABLE IF NOT EXISTS inbox_cursor(account TEXT PRIMARY KEY,generation TEXT,seq INTEGER)')
    const get=db.prepare('SELECT record FROM mobile_messages WHERE account=? AND scope=? AND peer=? AND id=? AND outgoing=0')
    const add=db.prepare('INSERT OR IGNORE INTO mobile_messages VALUES(?,?,?,?,0,?,?)')
    const upd=db.prepare('UPDATE mobile_messages SET record=? WHERE account=? AND scope=? AND peer=? AND id=? AND outgoing=0')
    const save=(account,scope,peer,r,ts,record)=>{
      const old=get.get(account,scope,peer,r.id)
      if(!old){add.run(account,scope,peer,r.id,ts,record);return 1}
      let merged
      try{merged=mergeRecord(JSON.parse(old.record),r)}catch{merged=r}
      const json=JSON.stringify(merged)
      if(json!==old.record){upd.run(json,account,scope,peer,r.id);return 1}
      return 0
    }
    for(;;){
      const last=db.prepare('SELECT generation,seq AS after FROM inbox_cursor WHERE account=?').get(account)||{}
      const page=await fetch(last)
      if(page.account!==account)throw Error('unexpected account')
      if(page.done&&!page.generation&&!last.generation)return added
      if(!page.generation||!Array.isArray(page.rows)||page.rows.length>32||(!page.done&&!page.rows.length))throw Error('invalid inbox')
      let seq=last.generation===page.generation?last.after:0
      db.exec('BEGIN IMMEDIATE')
      try{
        for(const row of page.rows){
          const r=JSON.parse(row.record)
          if(!Number.isSafeInteger(row.seq)||row.seq<=seq||!['c2c','group'].includes(row.scope)||!row.peer||!r.id||!Number.isSafeInteger(r.t))throw Error('bad inbound row')
          added+=save(account,row.scope,row.peer,r,r.t,row.record)
          seq=row.seq
        }
        db.prepare('INSERT OR REPLACE INTO inbox_cursor VALUES(?,?,?)').run(account,page.generation,seq)
        db.exec('COMMIT')
      }catch(e){db.exec('ROLLBACK');throw e}
      if(page.done)return added
    }
  }finally{db.close()}
}
