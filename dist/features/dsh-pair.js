import { createRecoveryIndex, mergeOutcome, collectOutcomes, reconcileOutcomes } from './pair-recovery.js'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, realpathSync, existsSync } from 'node:fs'
import { dirname, join, resolve, isAbsolute } from 'node:path'
import { X509Certificate, createHash } from 'node:crypto'

function requirePair(ok, message = 'pair identity mismatch') {
  if (!ok) throw Error(message)
}
export function configOf(path) {
  const dir = dirname(realpathSync(path))
  const c = JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
  for (const k of ['deployment','node','peer','generation','peerGeneration','appId'])
    requirePair(typeof c[k] === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(c[k]), 'invalid '+k)
  requirePair(c.peer !== c.node && [c.node,c.peer].includes(c.primary) && isAbsolute(c.dataRoot))
  requirePair(Number.isInteger(c.port) && c.port > 1023 && c.port <= 65535)
  const cert = readFileSync(join(dir,'node.pem'))
  const ca = readFileSync(join(dir,'peer.pem'))
  const fingerprint = b => new X509Certificate(b).fingerprint256
  requirePair(fingerprint(cert) !== fingerprint(ca))
  return {...c,dir,cert,ca,pin:fingerprint(ca),local:fingerprint(cert)}
}

export function openPair(c, init = false) {
  const path = join(c.dir,'pair.sqlite')
  requirePair(init !== existsSync(path), init ? 'already initialized' : 'missing journal, recover before starting')
  const db = new DatabaseSync(path)
  const {deployment,node,peer,primary,generation,peerGeneration,appId,local,pin,dataRoot} = c
  const binding = JSON.stringify({deployment,node,peer,primary,generation,peerGeneration,appId,local,pin,dataRoot})
  db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  if (init) {
    db.exec('CREATE TABLE state(binding TEXT, owner TEXT, epoch INTEGER, ack INTEGER, paired INTEGER); CREATE TABLE events(src TEXT, seq INTEGER, kind TEXT, body TEXT, PRIMARY KEY(src,seq))')
    db.prepare('INSERT INTO state VALUES(?,?,0,0,0)').run(binding,primary)
  }
  const state = () => db.prepare('SELECT * FROM state').get()
  try { requirePair(state()?.binding === binding) } catch(e) { db.close(); throw e }
  createRecoveryIndex(db)
  const head = src => db.prepare('SELECT coalesce(max(seq),0) n FROM events WHERE src=?').get(src).n
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch(e) { db.exec('ROLLBACK'); throw e }
  }
  function insert(src,seq,kind,body) {
    requirePair(Number.isSafeInteger(seq) && seq > 0 && typeof body === 'string' && Buffer.byteLength(body) <= 8192, 'invalid event')
    const n = head(src)
    if (seq <= n) {
      const row = db.prepare('SELECT * FROM events WHERE src=? AND seq=?').get(src,seq)
      requirePair(row?.kind === kind && row.body === body,'conflicting duplicate')
      return
    }
    requirePair(seq === n+1,'sequence gap')
    if (kind === 'qq-outcome') {
      requirePair(state().owner===src,'standby cannot issue QQ outcomes')
      mergeOutcome(db,body)
    } else if (kind === 'handoff') {
      const s = state()
      requirePair(s.owner === src && body === String(s.epoch+1),'unauthorized handoff')
      db.prepare('UPDATE state SET owner=?,epoch=epoch+1').run(src === node ? peer : node)
    } else {
      requirePair(['note','receipt','progress'].includes(kind) && body.trim() && !/cookie|sessionid=|bearer |private key|appsecret/i.test(body),'unsupported payload')
    }
    db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(src,seq,kind,body)
  }
  const info = () => {
    const {owner,epoch,ack,paired} = state()
    return {deployment,node,peer,owner,epoch,paired:!!paired,local:head(node),received:head(peer),ack}
  }
  function lock() {
    const guard = new DatabaseSync(join(c.dir,'runtime.sqlite'))
    try { guard.exec('BEGIN IMMEDIATE'); return guard }
    catch { guard.close(); throw Error('gateway still running') }
  }
  const collect=()=>transaction(()=>{
    requirePair(state().owner===node,'standby')
    return collectOutcomes(c,db,body=>insert(node,head(node)+1,'qq-outcome',body))
  })
  return {
    review(){return reconcileOutcomes(c,db)},
    prepare(){
      const guard=lock()
      try{return collect()}finally{guard.close()}
    },
    info, close:()=>db.close(),
    activate() {
      const guard = lock()
      const s = state()
      if (s.owner !== node || !s.paired) { guard.close(); throw Error('unpaired or standby') }
      try { reconcileOutcomes(c,db,true); return guard }
      catch(e){ guard.close(); throw e }
    },
    handoff() {
      const guard = lock()
      try {
        collect()
        transaction(() => {
          const s = info()
          requirePair(s.paired && s.ack === s.local,'sync pending')
          insert(node,s.local+1,'handoff',String(s.epoch+1))
        })
      } finally { guard.close() }
    },
    append(kind,body) {
      requirePair(kind !== 'handoff' && kind !== 'qq-outcome')
      transaction(()=>insert(node,head(node)+1,kind,body))
    },
    read(src,after=0) {
      requirePair([node,peer].includes(src) && Number.isSafeInteger(after) && after >= 0)
      return db.prepare('SELECT seq,kind,body FROM events WHERE src=? AND seq>? ORDER BY seq LIMIT 16').all(src,after)
    },
    frame(after) {
      return {v:1,deployment,node,peer,primary,generation,peerGeneration,appId,ack:head(peer),events:this.read(node,after)}
    },
    receive(m) {
      requirePair(m.v===1 && m.deployment===deployment && m.node===peer && m.peer===node && m.primary===primary &&
        m.generation===peerGeneration && m.peerGeneration===generation && m.appId===appId)
      requirePair(Array.isArray(m.events) && m.events.length<=16)
      transaction(()=>{
        requirePair(Number.isSafeInteger(m.ack) && m.ack>=state().ack && m.ack<=head(node),'peer rollback or invalid ack')
        for (const e of m.events) insert(peer,e.seq,e.kind,e.body)
        if (!state().paired || state().ack!==m.ack) db.prepare('UPDATE state SET ack=?,paired=1').run(m.ack)
      })
    }
  }
}

// Keep the process lock even while the plugin is hot-reloading or draining sends.
let runtime
export function guardGateway(path,appId,root) {
  const c = configOf(path)
  requirePair(String(appId)===c.appId && root && realpathSync(resolve(root))===realpathSync(c.dataRoot))
  const marker = JSON.parse(readFileSync(join(c.dataRoot,'.dsh-pair-required'),'utf8'))
  requirePair(marker.deployment===c.deployment && marker.node===c.node && marker.generation===c.generation)
  requirePair(!runtime || (runtime.dir===c.dir && runtime.c.appId===c.appId && runtime.c.dataRoot===c.dataRoot && runtime.c.pin===c.pin && runtime.c.local===c.local))
  if (!runtime) {
    const pair = openPair(c)
    try { runtime = {dir:c.dir,lock:pair.activate(),pair,c} } catch (e) { pair.close(); throw e }
  }
}

export function journalMessage(root,scope,peerId,row) {
  if (!runtime || realpathSync(root)!==realpathSync(runtime.c.dataRoot)) return
  const token = value => createHash('sha256').update(runtime.c.deployment+'|'+value).digest('hex')
  const session = scope+':'+peerId
  const event = {session:token(session),id:token(session+':'+row.id),at:row.t,direction:row.me?'out':'in'}
  const allowed = runtime.c.historySessions
  if (Array.isArray(allowed) && allowed.includes(session) && row.k==='text' &&
      !/https?:|cookie|token|sessionid|bearer|private key|appsecret|密码|密钥|验证码/i.test(row.x))
    event.summary = row.x.slice(0,200)
  runtime.pair.append(row.me?'receipt':'progress',JSON.stringify(event))
}
