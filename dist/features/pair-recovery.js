import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {existsSync} from 'node:fs'
import {join} from 'node:path'

const hash=text=>createHash('sha256').update(text).digest('hex')
const terminal=['ack','cancelled','silent']
const rank={waiting:0,review:1,silent:2,cancelled:3,ack:4}
const keyOf=(c,row)=>hash(JSON.stringify([c.deployment,c.appId,row.scope,row.peer,row.id]))
const fileOf=c=>join(c.dataRoot,'.qqbot','catchup-'+hash(c.appId).slice(0,24)+'.sqlite')
const outcome=state=>terminal.includes(state)||state==='waiting'?state:'review'

export function createRecoveryIndex(db){
  db.exec('CREATE TABLE IF NOT EXISTS outcomes(k TEXT PRIMARY KEY, result TEXT NOT NULL)')
}
export function mergeOutcome(db,body){
  const [k,result,...extra]=body.split('/')
  if(!/^[a-f0-9]{64}$/.test(k)||!Object.hasOwn(rank,result)||extra.length)throw Error('invalid QQ outcome')
  const prior=db.prepare('SELECT result FROM outcomes WHERE k=?').get(k)
  if(prior && rank[prior.result]>=rank[result])return false
  db.prepare('INSERT OR REPLACE INTO outcomes VALUES(?,?)').run(k,result)
  return true
}

// Run only with the local gateway stopped. Never copy text, openids or sender names.
export function collectOutcomes(c,index,emit){
  if(!existsSync(fileOf(c)))return 0
  const db=new DatabaseSync(fileOf(c),{readOnly:true})
  let count=0
  try {
    const previous=index.prepare('SELECT result FROM outcomes WHERE k=?')
    for(const row of db.prepare('SELECT scope,peer,id,state FROM pending').iterate()){
      const k=keyOf(c,row),result=outcome(row.state)
      if((rank[previous.get(k)?.result]??-1)>=rank[result])continue
      emit(k+'/'+result)
      count++
    }
    return count
  }finally{db.close()}
}

// Reconcile only exact matches in the receiving account. Do not inject replay events.
export function reconcileOutcomes(c,index,apply=false){
  const summary={indexed:index.prepare('SELECT COUNT(*) n FROM outcomes').get().n,matched:0,closed:0,review:0,applied:apply}
  if(!summary.indexed || !existsSync(fileOf(c)))return summary
  const db=new DatabaseSync(fileOf(c),{readOnly:!apply})
  try {
    db.exec('PRAGMA busy_timeout=2000')
    db.exec(apply?'BEGIN IMMEDIATE':'BEGIN')
    const find=index.prepare('SELECT result FROM outcomes WHERE k=?')
    const batches=new Set()
    const rows=db.prepare('SELECT rowid AS n,scope,peer,id,state,batch FROM pending WHERE rowid>? ORDER BY rowid LIMIT 128')
    let cursor=0
    for(;;){
      const page=rows.all(cursor)
      if(!page.length)break
      for(const row of page){
        cursor=row.n
        const result=find.get(keyOf(c,row))?.result
        if(!result)continue
        summary.matched++
        if(terminal.includes(row.state))continue
        const closed=terminal.includes(result)
        if(!closed && result==='waiting' && row.state==='waiting')continue
        if(closed)summary.closed++
        else summary.review++
        if(!apply)continue
        let batch=row.batch
        if(batch)batches.add(batch)
        if(!closed && !batch){
          batch='pair-'+keyOf(c,row)
          db.prepare("INSERT OR IGNORE INTO batches(batch,appId,scope,peer,ids,state,createdAt,updatedAt,reason) VALUES(?,?,?,?,?,'uncertain',?,?,'pair-review')")
            .run(batch,c.appId,row.scope,row.peer,JSON.stringify([row.id]),Date.now(),Date.now())
        }
        db.prepare("UPDATE pending SET state=?,batch=?,body=CASE WHEN ? THEN '' ELSE body END,reason=? WHERE rowid=?")
          .run(closed?result:'uncertain',batch,Number(closed),closed?'pair-closed':'pair-review',cursor)
      }
    }
    for(const batch of batches){
      const states=db.prepare('SELECT DISTINCT state FROM pending WHERE batch=?').all(batch).map(r=>r.state)
      const state=states.some(s=>!terminal.includes(s))?'uncertain':states.every(s=>s==='ack')?'ack':'cancelled'
      if(state==='uncertain')db.prepare("UPDATE pending SET state='uncertain',reason='pair-review' WHERE batch=? AND state NOT IN ('ack','silent','cancelled')").run(batch)
      db.prepare("UPDATE batches SET state=?,updatedAt=?,version=version+1,reason='pair-reconciled' WHERE batch=? AND appId=? AND state<>?")
        .run(state,Date.now(),batch,c.appId,state)
    }
    db.exec('COMMIT')
    return summary
  }finally{db.close()}
}
