// Read-only account comparison. The recovery database is separate from the live delivery queue.
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'

const hash=value=>createHash('sha256').update(value).digest('hex')
const states=new Set(['ack','cancelled','silent','waiting','review'])
const key=appId=>hash(String(appId)).slice(0,24)

export function receiptPage(root,appId,cursor=0){
  if(!Number.isSafeInteger(cursor)||cursor<0||!appId)throw Error('bad account or cursor')
  const account=key(appId)
  const db=new DatabaseSync(join(root,'.qqbot','catchup-'+account+'.sqlite'),{readOnly:true})
  try{
    const page=db.prepare('SELECT rowid n,scope,peer,id,state,ts FROM pending WHERE rowid>? ORDER BY rowid LIMIT 128').all(cursor)
    return {account,after:page.at(-1)?.n??cursor,more:page.length===128,rows:page.map(row=>[
      hash(JSON.stringify([account,row.scope,row.peer,row.id])),states.has(row.state)?row.state:'review',row.ts
    ])}
  }finally{db.close()}
}
export function mobileReceipts(dir,cursor){
  const settings=JSON.parse(readFileSync(join(dir,'settings.json'),'utf8'))
  if(settings.dataRoot!==join(dir,'dshqqbot'))throw Error('standby root mismatch')
  return receiptPage(settings.dataRoot,settings.appId,cursor)
}
export async function compareReceipts(root,appId,path,fetchPage){
  const account=key(appId)
  const db=new DatabaseSync(path)
  try{
    db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS history(account TEXT, k TEXT, result TEXT, seen INTEGER, PRIMARY KEY(account,k)); CREATE TEMP TABLE current(k TEXT PRIMARY KEY,result TEXT); CREATE TEMP TABLE remote(k TEXT PRIMARY KEY,result TEXT,ts INTEGER)')
    for(const side of ['current','remote']){
      const put=db.prepare('INSERT INTO '+side+(side==='remote'?' VALUES(?,?,?)':' VALUES(?,?)'))
      let cursor=0
      for(;;){
        const p=side==='current'?receiptPage(root,appId,cursor):await fetchPage(cursor)
        if(p.account!==account || !Array.isArray(p.rows) || p.rows.length>128 || !Number.isSafeInteger(p.after) || p.after<cursor || (p.more && p.after<=cursor))throw Error('receipt account or page mismatch')
        for(const [k,state,ts] of p.rows){
          if(!/^[0-9a-f]{64}$/.test(k)||!states.has(state))throw Error('invalid receipt')
          if(side==='remote')put.run(k,state,Number.isSafeInteger(ts)&&ts>0?ts:null)
          else put.run(k,state)
        }
        if(!p.more)break
        cursor=p.after
      }
    }
    db.exec('BEGIN IMMEDIATE')
    const now=Date.now()
    db.prepare("INSERT INTO history SELECT ?,k,result,? FROM remote WHERE 1 ON CONFLICT(account,k) DO UPDATE SET seen=excluded.seen,result=CASE WHEN history.result='ack' THEN 'ack' ELSE excluded.result END").run(account,now)
    const count=sql=>db.prepare('SELECT count(*) n FROM '+sql).get().n
    const result={
      agreed:count('current c JOIN remote r ON c.k=r.k AND c.result=r.result'),
      phoneOnly:count('remote r LEFT JOIN current c USING(k) WHERE c.k IS NULL'),
      expiredPhoneAck:db.prepare("SELECT count(*) n FROM remote r LEFT JOIN current c USING(k) WHERE c.k IS NULL AND r.result='ack' AND r.ts<?").get(now-86400000).n,
      pcOnly:count('current c LEFT JOIN remote r USING(k) WHERE r.k IS NULL'),
      conflicting:count('remote r JOIN current c USING(k) WHERE r.result<>c.result'),
      needsReview:count("remote WHERE result IN ('review','waiting')")
    }
    db.exec('COMMIT')
    return result
  }finally{db.close()}
}
