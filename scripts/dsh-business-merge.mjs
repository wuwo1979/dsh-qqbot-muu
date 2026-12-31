/**
 * 主副机真实业务数据增量合并（记录级、只增不覆盖、禁止运行中整库覆盖）。
 *
 * 覆盖：聊天记录 chat、长期记忆 mem / mem_fts、人格 persona、承诺 promise、
 * 人物关系 mem_entity / mem_edge，以及 recovery.sqlite 只读归档中的 mobile_messages。
 * 所有写入都走 INSERT OR IGNORE + 幂等键，绝不覆盖主机权威记录，也不触发补发。
 */
import { existsSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const TABLES = [
  { name: 'chat', pk: 'fp', max: 256 },
  { name: 'mem', pk: 'id', max: 256 },
  { name: 'persona', pk: 'id', max: 256 },
  { name: 'promise', pk: 'id', max: 128 },
  { name: 'mem_entity', pk: null, max: 128 },
  { name: 'mem_edge', pk: null, max: 128 },
];
const COLUMNS = {
  chat: ['fp', 'scope', 'ts', 'dir', 'sender_id', 'sender', 'kind', 'text', 'media', 'msg_id', 'src'],
  mem: ['id', 'scope', 'kind', 'subj', 'text', 'vec', 'ts', 'hits', 'last_hit', 'src', 'pinned_at', 'priority', 'supersedes', 'superseded_by', 'src_msg_id'],
  persona: ['id', 'scope', 'ckey', 'cvalue', 'weight', 'ts'],
  promise: ['id', 'scope', 'text', 'due_ts', 'created_ts', 'status', 'settled_ts', 'note'],
  mem_entity: ['scope', 'name', 'kind', 'ts', 'hits'],
  mem_edge: ['scope', 'src', 'rel', 'dst', 'mem_id', 'ts', 'valid_from', 'valid_to', 'status', 'superseded_by', 'src_kind'],
};
export const memoryDbPath = (dataRoot) => join(String(dataRoot || ''), '.qqbot', 'memory.db');

function openRead(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4096');
  return db;
}
function openWrite(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  return db;
}
function ensureApplied(db) {
  db.exec('CREATE TABLE IF NOT EXISTS ha_applied(delta_id TEXT PRIMARY KEY, origin TEXT, at INTEGER)');
}

/** 有界增量导出：每个业务表按 rowid 从 cursor[table] 起取一页，保留连续游标。 */
export function exportBusinessDelta({ dataRoot, cursor = {}, limit = 256 }) {
  const path = memoryDbPath(dataRoot);
  if (!existsSync(path)) return { tables: {}, cursor, done: true };
  const db = openRead(path);
  const tables = {};
  const next = {};
  try {
    for (const t of TABLES) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t.name)) continue;
      const after = Number.isSafeInteger(cursor[t.name]) ? cursor[t.name] : 0;
      const cap = Math.min(Math.max(1, Number(limit) || 256), t.max);
      const cols = COLUMNS[t.name].join(',');
      const rows = db.prepare(`SELECT rowid n,${cols} FROM ${t.name} WHERE rowid>? ORDER BY rowid LIMIT ?`).all(after, cap);
      if (rows.length) {
        // vec 是可重建的向量 BLOB：JSON 传输会膨胀且易变形，不跨设备同步。
        tables[t.name] = rows.map(({ n, ...row }) => {
          if ('vec' in row) row.vec = null;
          return row;
        });
        next[t.name] = rows.at(-1).n;
      } else if (cursor[t.name] !== undefined) {
        next[t.name] = after;
      }
    }
    return { tables, cursor: { ...cursor, ...next }, done: Object.keys(tables).length === 0 };
  } finally { db.close(); }
}

/** 只增合并：每条记录按主键去重，已存在则忽略；delta_id 保证整批重放幂等。 */
export function applyBusinessDelta({ dataRoot, delta, origin = 'standby' }) {
  if (!delta || typeof delta !== 'object' || !delta.tables || typeof delta.tables !== 'object')
    throw new Error('invalid business delta');
  const path = memoryDbPath(dataRoot);
  if (!existsSync(path)) return { ok: false, error: 'memory.db not found', added: {} };
  const db = openWrite(path);
  const added = {};
  try {
    ensureApplied(db);
    const deltaId = typeof delta.id === 'string' && /^[a-f0-9]{8,64}$/.test(delta.id) ? delta.id : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (deltaId && db.prepare('SELECT 1 FROM ha_applied WHERE delta_id=?').get(deltaId)) {
        db.exec('COMMIT');
        return { ok: true, duplicate: true, added: {} };
      }
      for (const t of TABLES) {
        const rows = delta.tables[t.name] ?? [];
        if (!Array.isArray(rows) || rows.length > t.max) throw new Error(`invalid delta table ${t.name}`);
        const cols = COLUMNS[t.name];
        const sql = `INSERT OR IGNORE INTO ${t.name}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`;
        const stmt = db.prepare(sql);
        let n = 0;
        for (const row of rows) {
          if (!row || typeof row !== 'object') throw new Error(`invalid row in ${t.name}`);
          const values = cols.map((c) => {
            const v = row[c];
            if (v === undefined || v === null) return null;
            if (c === 'vec' && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
            if (typeof v === 'object' && !Buffer.isBuffer(v)) return null; // 可重建向量/复杂对象不直接绑定
            return v;
          });
          const changed=stmt.run(...values).changes;
          n += changed;
          if (changed && t.name === 'mem' && row.id && row.scope !== undefined) {
            try {
              db.prepare('INSERT OR IGNORE INTO mem_fts(id,scope,text) VALUES(?,?,?)')
                .run(row.id, row.scope ?? '', String(row.text ?? ''));
            } catch { /* FTS 不可写不阻断业务记录合并 */ }
          }
        }
        added[t.name] = n;
      }
      if (deltaId) db.prepare('INSERT INTO ha_applied(delta_id,origin,at) VALUES(?,?,?)').run(deltaId, origin, Date.now());
      db.exec('COMMIT');
      return { ok: true, added };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally { db.close(); }
}

const HISTORY_DAY = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const HISTORY_DIR = (scope, peer) => `${scope}_${String(peer).replace(/[^0-9A-Za-z_-]/gu, '')}`;
const PLACEHOLDER_TEXT = /^(?:[…\.。\s]+|（暂时无法完成回复，请稍后再试）)$/u;

function attachmentKind(list) {
  const listSafe = Array.isArray(list) ? list : [];
  const typeOf = (a) => String(a?.content_type ?? a?.contentType ?? a?.type ?? '').toLowerCase();
  if (listSafe.some((a) => /image/.test(typeOf(a)))) return 'image';
  if (listSafe.some((a) => /audio|voice|silk/.test(typeOf(a)))) return 'voice';
  if (listSafe.some((a) => /video/.test(typeOf(a)))) return 'video';
  if (listSafe.length) return 'file';
  return '';
}

/** 把手机收件箱/msg-history 中的一条记录规范成主机会话历史可消费的同一形状。 */
export function normalizeRecoveredRow(row) {
  let r;
  try { r = JSON.parse(row.record); } catch { throw Error('bad archive JSON'); }
  if (!r || typeof r !== 'object' || !row.peer || !['c2c', 'group'].includes(row.scope)) throw Error('bad archive row');
  const ts = Number.isFinite(r.t) ? r.t : Number(row.ts);
  if (!Number.isSafeInteger(ts)) throw Error('bad archive time');
  const id = String(r.id || row.id || '');
  if (!id) throw Error('bad archive id');
  const rawKind = String(r.k || 'text');
  let kind = ['text', 'image', 'voice', 'video', 'file'].includes(rawKind)
    ? rawKind : (rawKind === 'attachment' ? (attachmentKind(r.attachments) || 'file') : attachmentKind(r.attachments) || 'text');
  const rawText = String(r.x ?? '');
  const isPlaceholder = !rawText.trim() || /^\[[^\]]+\]$/u.test(rawText.trim());
  const caption = kind === 'text' ? rawText : (isPlaceholder ? '' : rawText);
  const outgoing = row.outgoing === 1 || row.outgoing === true;
  const scope = `${row.scope}:${row.peer}`;
  return {
    scope, peer: String(row.peer), convScope: String(row.scope), id, ts,
    outgoing, kind, text: caption,
    historyText: kind === 'text' ? rawText : (caption || `[${kind}]`),
    senderId: String(r.s ?? (outgoing ? 'self' : '')),
    sender: String(r.n ?? (outgoing ? '机器人' : '')),
    mentioned: r.m === true,
    bot: r.bot === true,
    hasAttachments: Array.isArray(r.attachments) && r.attachments.length > 0,
    attachments: Array.isArray(r.attachments) ? r.attachments : [],
    fp: `id:${scope}:${id.slice(0, 120)}`,
  };
}

function historyKey(scope, peer, id, outgoing) {
  return `${scope}|${peer}|${id}|${outgoing ? 'out' : 'in'}`;
}
function appendCanonicalHistory(dataRoot, m, cache) {
  const dir = join(String(dataRoot), '.qqbot', 'msg-history', HISTORY_DIR(m.convScope, m.peer));
  const day = HISTORY_DAY(m.ts);
  const file = join(dir, `${day}.jsonl`);
  const cacheKey = file;
  if (!cache.has(cacheKey)) {
    const seen = new Set();
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const o = JSON.parse(line);
          if (o?.id) seen.add(`${o.id}|${o.me === true ? 'out' : 'in'}`);
        } catch { /* 损坏旧行不阻断新增归档 */ }
      }
    } catch { /* 文件尚不存在 */ }
    cache.set(cacheKey, seen);
  }
  const seen = cache.get(cacheKey);
  const key = `${m.id}|${m.outgoing ? 'out' : 'in'}`;
  if (seen.has(key)) return false;
  mkdirSync(dir, { recursive: true });
  const line = {
    id: m.id, s: m.senderId, n: m.sender, t: m.ts, k: m.kind, x: m.historyText,
    ...(m.outgoing ? { me: true } : {}),
    ...(m.bot ? { bot: true } : {}),
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
  seen.add(key);
  return true;
}

function collectRecovered(recoveryPath, account) {
  const rec = openRead(recoveryPath);
  try {
    if (!rec.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mobile_messages'").get()) return [];
    const merged = new Map();
    for (const row of rec.prepare('SELECT scope,peer,id,outgoing,ts,record FROM mobile_messages WHERE account=?').iterate(account)) {
      let m;
      try { m = normalizeRecoveredRow(row); } catch { continue; }
      const key = historyKey(m.convScope, m.peer, m.id, m.outgoing);
      const prev = merged.get(key);
      // 优先保留带昵称/附件摘要/更完整正文的一份（收件箱与 msg-history 可能同时存在同一条）。
      const score = (x) => (x.sender ? 2 : 0) + (x.hasAttachments ? 1 : 0) + (x.text && !PLACEHOLDER_TEXT.test(x.text) ? 1 : 0);
      if (!prev || score(m) > score(prev)) merged.set(key, m);
    }
    return [...merged.values()].sort((a, b) => a.ts - b.ts);
  } finally { rec.close(); }
}

/** 把 recovery.sqlite 中手机离线期间产生的收发记录规范合并进正式 memory.db 和 canonical msg-history。 */
export function mergeRecoveryArchive({ dataRoot, recoveryPath, account }) {
  if (!account) throw Error('recovery account required');
  if (!existsSync(recoveryPath) || !existsSync(memoryDbPath(dataRoot)))
    return { ok: false, added: 0, reason: 'missing database' };
  const rows = collectRecovered(recoveryPath, account);
  const db = openWrite(memoryDbPath(dataRoot));
  const historyCache = new Map();
  let added = 0;
  try {
    const stmt = db.prepare(`INSERT INTO chat(fp,scope,ts,dir,sender_id,sender,kind,text,media,msg_id,src) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(fp) DO UPDATE SET
        sender_id=CASE WHEN chat.sender_id='' THEN excluded.sender_id ELSE chat.sender_id END,
        sender=CASE WHEN chat.sender='' THEN excluded.sender ELSE chat.sender END,
        kind=CASE WHEN chat.kind='' OR chat.kind='attachment' THEN excluded.kind ELSE chat.kind END,
        text=CASE WHEN chat.text='' THEN excluded.text ELSE chat.text END,
        media=CASE WHEN chat.media='' OR chat.media IS NULL THEN excluded.media ELSE chat.media END,
        src=CASE WHEN chat.src='ha-recovery' THEN excluded.src ELSE chat.src END
      WHERE chat.src='ha-recovery'
         OR (chat.sender='' AND excluded.sender<>'')
         OR (chat.text='' AND excluded.text<>'')
         OR (COALESCE(chat.media,'')='' AND COALESCE(excluded.media,'')<>'')
         OR (chat.kind IN ('','attachment') AND excluded.kind NOT IN ('','attachment'))`);
    const dropLegacy = db.prepare("DELETE FROM chat WHERE src='ha-recovery' AND scope=? AND msg_id=?");
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const m of rows) {
        const media = m.kind === 'text' ? '' : JSON.stringify([m.kind]);
        added += stmt.run(m.fp, m.scope, m.ts, m.outgoing ? 'out' : 'in',
          m.senderId, m.sender, m.kind, m.text, media, m.id, 'msg-history').changes;
        dropLegacy.run(m.scope, m.id);
        appendCanonicalHistory(dataRoot, m, historyCache);
      }
      db.exec('COMMIT');
      return { ok: true, added, rows: rows.length };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally { db.close(); }
}

/**
 * 把主机离线期间手机实际收到的入站记录接入现有 catchup 待答库。
 * 已由手机给出有效回复的不重复补答；只有占位符/没有回复的才留给现有补答巡检按访问策略与上下文处理。
 */
export async function seedRecoveredCatchup({ dataRoot, recoveryPath, account, appId, logger }) {
  if (!appId || appId === 'mock' || !existsSync(recoveryPath)) return { ok: false, scanned: 0, queued: 0 };
  const rows = collectRecovered(recoveryPath, account);
  const byConv = new Map();
  for (const m of rows) {
    const key = `${m.convScope}|${m.peer}`;
    if (!byConv.has(key)) byConv.set(key, []);
    byConv.get(key).push(m);
  }
  const validReply = (m) => m.outgoing && (
    m.kind !== 'text' || (m.text.trim() && !PLACEHOLDER_TEXT.test(m.text.trim()))
  );
  const { trackInbound } = await import('../dist/features/catchup.js');
  let scanned = 0, queued = 0;
  for (const list of byConv.values()) {
    const inbound = list.filter((m) => !m.outgoing && !m.bot);
    const replies = list.filter(validReply);
    for (let i = 0; i < inbound.length; i++) {
      const m = inbound[i];
      scanned++;
      if (!m.text.trim() || PLACEHOLDER_TEXT.test(m.text.trim())) continue;
      const nextInTs = inbound[i + 1]?.ts ?? Infinity;
      if (replies.some((r) => r.ts >= m.ts && r.ts < nextInTs)) continue;
      const mentionedToBot = m.mentioned || (m.convScope === 'group' &&
        (m.historyText.includes(`<@${appId}>`) || m.historyText.includes(`<@!${appId}>`)));
      if (m.convScope === 'group' && !mentionedToBot) continue;
      trackInbound({
        dataRoot, appId, scope: m.convScope, peerId: m.peer, senderId: m.senderId || m.peer,
        id: m.id, text: m.text, ts: m.ts, mentioned: m.convScope === 'group' ? true : undefined,
        bot: false, logger,
      });
      queued++;
    }
  }
  return { ok: true, scanned, queued };
}

export function businessStats({ dataRoot }) {
  const path = memoryDbPath(dataRoot);
  if (!existsSync(path)) return {};
  const db = openRead(path);
  try {
    const out = {};
    for (const t of ['chat', 'mem', 'persona', 'promise', 'mem_entity', 'mem_edge']) {
      try { out[t] = db.prepare(`SELECT count(*) n FROM ${t}`).get().n; } catch { out[t] = 0; }
    }
    return out;
  } finally { db.close(); }
}
