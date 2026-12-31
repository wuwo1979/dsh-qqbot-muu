/**
 * 主副机持久全双工事件日志内核（序号、确认、重传、去重、背压、敏感内容拒绝）。
 * 电脑与手机两端共用同一套校验语义；不含业务正文之外的凭据。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DUPLEX_KINDS = new Set(['note', 'receipt', 'progress', 'heartbeat', 'pause', 'resume', 'lease-renew', 'command', 'handback']);
export const SECRET_PATTERN = /cookie|sessionid=|bearer |private key|appsecret|密码|密钥/i;
export const MAX_EVENTS = 16;
export const MAX_BODY = 8192;

export function openDuplexJournal(dbPath) {
  try { mkdirSync(dirname(dbPath), { recursive: true }); } catch { /* ignore */ }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS events(src TEXT,seq INTEGER,kind TEXT,body TEXT,PRIMARY KEY(src,seq))');
  return db;
}
export function outgoingPage(db,node,peer){
  db.exec('CREATE TABLE IF NOT EXISTS peer_ack(peer TEXT PRIMARY KEY,seq INTEGER)')
  const ack=db.prepare('SELECT seq FROM peer_ack WHERE peer=?').get(peer)?.seq||0
  return db.prepare('SELECT seq,kind,body FROM events WHERE src=? AND seq>? ORDER BY seq LIMIT 16').all(node,ack)
}
export function confirmPage(db,node,peer,ack){
  if(!Number.isSafeInteger(ack)||ack<0||ack>headOf(db,node))throw Error('invalid peer ack')
  db.prepare('INSERT INTO peer_ack VALUES(?,?) ON CONFLICT(peer) DO UPDATE SET seq=max(seq,excluded.seq)').run(peer,ack)
}
export function headOf(db, src) {
  return db.prepare('SELECT coalesce(max(seq),0) n FROM events WHERE src=?').get(src).n;
}
export function appendEvent(db, src, seq, kind, body) {
  if (!DUPLEX_KINDS.has(kind) || typeof body !== 'string' || !body.trim() ||
      Buffer.byteLength(body) > MAX_BODY || SECRET_PATTERN.test(body))
    throw Error('invalid event');
  const n = headOf(db, src);
  if (seq <= n) {
    const row = db.prepare('SELECT kind,body FROM events WHERE src=? AND seq=?').get(src, seq);
    if (row?.kind === kind && row.body === body) return false;
    throw Error('conflicting duplicate');
  }
  if (seq !== n + 1) throw Error('sequence gap');
  db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(src, seq, kind, body);
  return true;
}
export function exchangeDuplex(db, frame, identity, extra = () => ({}), accept = () => {}) {
  const { deployment, node, peer } = identity;
  if (!frame || frame.v !== 1 || frame.deployment !== deployment || frame.node !== peer || frame.peer !== node)
    throw Error('duplex identity mismatch');
  if (!Number.isSafeInteger(frame.ack) || frame.ack < 0 || !Array.isArray(frame.events) || frame.events.length > MAX_EVENTS)
    throw Error('invalid duplex frame');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const e of frame.events) if(appendEvent(db, peer, e.seq, e.kind, e.body)) accept(e);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const cap = Math.min(Math.max(1, Number(frame.maxEvents) || MAX_EVENTS), MAX_EVENTS);
  const from = Number.isSafeInteger(frame.ack) ? frame.ack : 0;
  return {
    v: 1, deployment, node, peer,
    ack: headOf(db, peer),
    events: db.prepare('SELECT seq,kind,body FROM events WHERE src=? AND seq>? ORDER BY seq LIMIT ?').all(node, from, cap),
    ...extra(),
  };
}
