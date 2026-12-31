/**
 * identity-migration.mjs — 旧版「小天才 c2c:<xtcId>」scope 的隔离迁移（2026-12-30）
 *
 * 背景：0.1.39 前 memScopeOf('xtc') / person-link.scopeFor 会把小天才独立联系人
 * 写成裸 `c2c:<xtcId>`，与 QQ 同数字联系人共用一个 scope。修复后新写入统一走
 * `xtc:c2c:<xtcId>`；本模块负责把旧库拆干净，且不丢历史、不误归属：
 *
 *   · chat 表带 src：src LIKE 'xtc%' 的行明确属于小天才 → 从 c2c:<id> 移到新 scope；
 *     QQ/微信来源的行原样留在原 scope。
 *   · 无 src 的表（mem / persona / mem_tok / mem_entity / mem_tag / mem_edge / mem_fts）：
 *       - 旧 scope 没有任何非 XTC 台账证据（且不在 QQ 名单/QQ 昵称索引/QQ 链接表里）
 *         → 整组迁到新 scope（或显式绑定后的共享规范 scope）；
 *       - 存在 QQ 证据（同 scope 有非 XTC chat、或 QQ 名单/昵称/链接引用）
 *         → 无法逐行确认归属：整组移到 `ambiguous:c2c:<id>` 隔离保留，展示为未归属，
 *           绝不静默删除，也不让任何一方的通用记忆读路径命中；
 *       - 人工覆盖层显式把 xtc 与 qq 绑到同一人且规范 scope 就是原 scope → 保留不动
 *         （显式同人关联是合法共享，不属于串号）。
 *   · chat_person 是派生索引：清掉旧 scope 映射，下一次 openDb 会按新 scope 重建。
 *
 * 迁移前自动备份 memory.db；默认 dry-run，只有 --apply 才写。重复执行幂等。
 */
import { existsSync, readFileSync, copyFileSync, mkdirSync, appendFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { repoRootOf, loadPeople, scopeFor, legacyXtcScopeOf, platformOfScope } from './person-link.mjs'
import { nickIndexOf } from './group-tiers.mjs'

const require = createRequire(import.meta.url)
function sqliteClass(opts){ return opts?.DatabaseSync || require('node:sqlite').DatabaseSync }
const XTC_SRC = "coalesce(src,'') like 'xtc%'"

function readJson(p, fallback = null) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return fallback }
}

function collectXtcIds(dataRoot, db, peers) {
  const ids = new Set()
  const add = (v) => { const s = String(v ?? '').trim(); if (/^\d{4,}$/.test(s)) ids.add(s) }
  for (const k of Object.keys(peers || {})) add(k)
  const repo = repoRootOf(dataRoot)
  const xtcPeople = readJson(join(repo, 'xtc-bridge', 'people.json'), null)
  const list = Array.isArray(xtcPeople) ? xtcPeople : (xtcPeople?.people || [])
  for (const it of list) {
    add(it?.xtcId || it?.id)
    for (const w of (Array.isArray(it?.watchIds) ? it.watchIds : [])) add(w)
  }
  const ov = readJson(join(String(dataRoot || '.'), '.qqbot', 'persons.json'), null)
  for (const it of (Array.isArray(ov) ? ov : (ov?.persons || []))) {
    for (const a of (it?.aliases?.xtc || [])) add(a)
  }
  // 旧台账里明确 src=xtc* 的行也证明该数字属于小天才（含新 scope 已迁移的）
  try {
    const rows = db.prepare(`SELECT DISTINCT scope, sender_id FROM chat WHERE ${XTC_SRC} AND (scope LIKE 'xtc:c2c:%' OR scope LIKE 'c2c:%')`).all()
    for (const r of rows) {
      const sc = String(r.scope || '')
      if (sc.startsWith('xtc:c2c:')) add(sc.slice('xtc:c2c:'.length))
      else {
        // 旧 c2c:<scope> 可能被显式绑定成 c2c:<qqId>：优先用消息自己的 sender_id 认 XTC id；
        // 只有当它缺失/是 bot 时才退回 scope 尾部的裸数字，绝不把 QQ 数字尾当成 XTC id。
        const tail = sc.slice(4), sid = String(r.sender_id || '')
        if (/^\d{4,}$/.test(sid)) add(sid)
        else if ((!sid || sid === 'bot') && /^\d{4,}$/.test(tail)) add(tail)
      }
    }
  } catch { /* 表不存在时只靠登记表 */ }
  return ids
}

function qqEvidenceFor(dataRoot, db, id, peers, nick, tiers, personLinks) {
  const legacy = legacyXtcScopeOf(id)
  const reasons = []
  try {
    const otherChat = Number(db.prepare(`SELECT COUNT(*) n FROM chat WHERE scope = ? AND NOT (${XTC_SRC})`).get(legacy)?.n || 0)
    if (otherChat > 0) reasons.push(`chat-non-xtc:${otherChat}`)
  } catch { /* ignore */ }
  if (Object.hasOwn(peers || {}, id) && Object.hasOwn(nick || {}, id)) reasons.push('qq-nick-index')
  if ((tiers.priorityPeople || []).some((x) => String(x).replace(/^c2c:/, '') === id)) reasons.push('qq-priority-list')
  if (qqLinksHas(personLinks, id)) reasons.push('qq-person-links')
  return reasons
}

function readPersonLinksLocal(dataRoot) {
  const p = join(String(dataRoot || '.'), '.qqbot', 'person-links.json')
  const j = readJson(p, [])
  return Array.isArray(j) ? j : (Array.isArray(j?.links) ? j.links : [])
}
function qqLinksHas(links, id) {
  for (const l of links || []) {
    if (String(l?.platform || '') !== 'qq') continue
    const sc = String(l?.scope || '')
    if (sc === `c2c:${id}` || sc === id) return true
  }
  return false
}

function quoteIdent(name) { return '"' + String(name).replace(/"/g, '""') + '"' }

function scopeTablesOf(db) {
  const out = []
  let tables = []
  try { tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)) } catch { return out }
  for (const t of tables) {
    if (t === 'chat' || t === 'chat_person' || t === 'sqlite_sequence' || t.startsWith('sqlite_')) continue
    try {
      const cols = db.prepare(`PRAGMA table_info(${quoteIdent(t)})`).all().map((c) => String(c.name))
      if (cols.includes('scope')) out.push(t)
    } catch { /* skip */ }
  }
  return out
}

/** 只读规划：返回计划与实际行数，不写库 */
export function planIdentityMigration(dataRoot, opts = {}) {
  const root = String(dataRoot || '.').trim()
  const dbFile = opts.dbFile || join(root, '.qqbot', 'memory.db')
  if (!existsSync(dbFile)) return { ok: false, error: 'memory.db 不存在', dbFile, plans: [], totalRows: 0 }
  let Sqlite
  try { Sqlite = sqliteClass(opts) } catch { return { ok: false, error: 'node:sqlite 不可用', dbFile, plans: [], totalRows: 0 } }
  const db = new Sqlite(dbFile, { readOnly: true })
  try {
    const peers = readJson(join(root, '.qqbot', 'xtc-peers.json'), {}) || {}
    const nick = (() => { try { return nickIndexOf(root) || {} } catch { return {} } })()
    const tiers = (() => { try { return JSON.parse(readFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), 'utf8')) || {} } catch { return {} } })()
    const links = readPersonLinksLocal(root)
    const ids = collectXtcIds(root, db, peers)
    const tables = scopeTablesOf(db)
    const plans = []
    for (const id of [...ids].sort()) {
      const legacy = legacyXtcScopeOf(id)
      const target = scopeFor(root, 'xtc', id)
      if (!target || target === legacy) continue // 显式同人绑定到原 scope：合法共享，保留
      const reasons = qqEvidenceFor(root, db, id, peers, nick, tiers, links)
      let chatXtc = 0, chatOther = 0
      try { chatXtc = Number(db.prepare(`SELECT COUNT(*) n FROM chat WHERE scope = ? AND ${XTC_SRC}`).get(legacy)?.n || 0) } catch { /* ignore */ }
      try { chatOther = Number(db.prepare(`SELECT COUNT(*) n FROM chat WHERE scope = ? AND NOT (${XTC_SRC})`).get(legacy)?.n || 0) } catch { /* ignore */ }
      const tableCounts = {}
      let otherRows = 0
      for (const t of tables) {
        let n = 0
        try { n = Number(db.prepare(`SELECT COUNT(*) n FROM ${quoteIdent(t)} WHERE scope = ?`).get(legacy)?.n || 0) } catch { n = 0 }
        if (n > 0) { tableCounts[t] = n; otherRows += n }
      }
      if (!chatXtc && !otherRows) continue
      const ambiguous = reasons.length > 0 || chatOther > 0
      const quarantine = ambiguous ? `ambiguous:c2c:${id}` : ''
      plans.push({
        xtcId: id, legacy, target, ambiguous, reasons, quarantine,
        chatXtc, chatOther, tableCounts, otherRows,
        moveOtherTo: ambiguous ? quarantine : target,
      })
    }
    return {
      ok: true, dbFile, dryRun: !opts.apply,
      plans,
      totalRows: plans.reduce((n, p) => n + p.chatXtc + p.otherRows, 0),
    }
  } finally { try { db.close() } catch { /* ignore */ } }
}

function ensureDir(p) { try { mkdirSync(p, { recursive: true }) } catch { /* ignore */ } }

/** 执行迁移（幂等）。opts.apply=false 等价 plan。 */
export function migrateIdentityScopes(dataRoot, opts = {}) {
  const root = String(dataRoot || '.').trim()
  const plan = planIdentityMigration(root, opts)
  if (!plan.ok) return plan
  if (!opts.apply) return plan
  if (!plan.plans.length) return { ...plan, applied: false, changed: 0, backup: '' }
  const dbFile = plan.dbFile
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${dbFile}.pre-identity-migrate-${stamp}.bak`
  copyFileSync(dbFile, backup)
  const Sqlite = sqliteClass(opts)
  const db = new Sqlite(dbFile)
  let changed = 0
  const audit = []
  try {
    const tables = scopeTablesOf(db)
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const p of plan.plans) {
        const dest = p.moveOtherTo
        const q = db.prepare(`UPDATE chat SET scope = ? WHERE scope = ? AND ${XTC_SRC}`).run(p.target, p.legacy)
        const movedChat = Number(q.changes) || 0
        changed += movedChat
        const tableAudit = {}
        for (const t of tables) {
          const before = Number(db.prepare(`SELECT COUNT(*) n FROM ${quoteIdent(t)} WHERE scope = ?`).get(p.legacy)?.n || 0)
          if (!before) continue
          let moved = 0
          if (t === 'mem_fts') {
            // FTS5 虚表：优先 UPDATE；若宿主不支持再退回复制后删旧（内容派生可重建）
            try {
              moved = Number(db.prepare(`UPDATE ${quoteIdent(t)} SET scope = ? WHERE scope = ?`).run(dest, p.legacy)?.changes) || 0
            } catch {
              try {
                db.prepare(`INSERT INTO ${quoteIdent(t)}(id, scope, text) SELECT id, ?, text FROM ${quoteIdent(t)} WHERE scope = ?`).run(dest, p.legacy)
                moved = Number(db.prepare(`DELETE FROM ${quoteIdent(t)} WHERE scope = ?`).run(p.legacy)?.changes) || 0
              } catch { moved = 0 }
            }
          } else {
            // 唯一键冲突的行（例如目标 scope 已有同名卡/实体）不覆盖、不删除：移到隔离 scope 保留
            try {
              moved = Number(db.prepare(`UPDATE OR IGNORE ${quoteIdent(t)} SET scope = ? WHERE scope = ?`).run(dest, p.legacy)?.changes) || 0
            } catch { moved = 0 }
            const left = Number(db.prepare(`SELECT COUNT(*) n FROM ${quoteIdent(t)} WHERE scope = ?`).get(p.legacy)?.n || 0)
            if (left > 0) {
              const qscope = `ambiguous:c2c:${p.xtcId}`
              try { moved += Number(db.prepare(`UPDATE OR IGNORE ${quoteIdent(t)} SET scope = ? WHERE scope = ?`).run(qscope, p.legacy)?.changes) || 0 } catch { /* keep */ }
            }
          }
          changed += moved
          tableAudit[t] = { before, moved, left: Number(db.prepare(`SELECT COUNT(*) n FROM ${quoteIdent(t)} WHERE scope = ?`).get(p.legacy)?.n || 0) }
        }
        // 派生索引清理（下一次 openDb/backfillChatPerson 会按新 scope 重建）
        try { db.prepare('DELETE FROM chat_person WHERE scope IN (?, ?)').run(p.legacy, p.target) } catch { /* older db */ }
        audit.push({
          xtcId: p.xtcId, from: p.legacy, to: p.target,
          mode: p.ambiguous ? 'quarantine' : 'move',
          quarantine: p.ambiguous ? p.quarantine : '',
          reasons: p.reasons, movedChat, tables: tableAudit,
        })
      }
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw e
    }
  } finally { try { db.close() } catch { /* ignore */ } }
  // 审计日志只记 id/scope/行数，不记正文
  try {
    const dir = join(root, '.qqbot', 'channel-directory')
    ensureDir(dir)
    appendFileSync(join(dir, 'identity-migration-log.jsonl'), JSON.stringify({ ts: Date.now(), backup: backup.split(/[\\/]/).pop(), changed, plans: audit }) + '\n')
  } catch { /* audit failure does not undo migration */ }
  return { ...plan, applied: true, changed, backup, audit, dryRun: false }
}

export default { planIdentityMigration, migrateIdentityScopes }
