// 消息与关系边界：按部署/账号/平台/会话类型/稳定 ID 分流 正常 / 隔离审查 / 严格屏蔽。
// 设计约束：
// - 无规则时保持原行为（normal）；
// - 显式断联优先于白名单/@/特别关心；多个限制命中取更严格（block > quarantine）；
// - 群白名单仅匹配稳定发送者 ID；身份缺失不放行；空名单=无人放行；
// - 规则文件存在但损坏/不可读时对相关范围 fail-closed（quarantine）并保留可见错误，不记录原文日志；
// - 严格屏蔽只写不可逆去重哈希+策略版本+计数；隔离正文只进专用受限存储（独立目录、0600），默认 7 天过期。
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync, chmodSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { invalidateAllFeedContexts } from './chat-feed-context.js'
import { isProactiveBlocked } from './user-corrections.js'

export const BOUNDARY_SCHEMA = 1
export const DEFAULT_RETENTION_DAYS = 7
export const RULE_MODES = Object.freeze(['normal', 'quarantine', 'block'])
export const ACTIONS = Object.freeze(['normal', 'quarantine', 'block'])

export function rulesPath(dataRoot) { return join(String(dataRoot || ''), '.qqbot', 'message-boundary.json') }
export function quarantineDir(dataRoot, account) {
  const key = createHash('sha256').update(String(account || 'unknown')).digest('hex').slice(0, 16)
  return join(String(dataRoot || ''), '.qqbot', 'quarantine', key)
}
export function quarantineDbPath(dataRoot, account) { return join(quarantineDir(dataRoot, account), 'quarantine.sqlite') }
export function blockedDbPath(dataRoot, account) { return join(quarantineDir(dataRoot, account), 'blocked.sqlite') }
export function reviewLogPath(dataRoot, account) { return join(quarantineDir(dataRoot, account), 'review-log.json') }

function modeRank(m) { return m === 'block' ? 3 : m === 'quarantine' ? 2 : m === 'normal' ? 1 : 0 }
function strictest(a, b) { return modeRank(a) >= modeRank(b) ? a : b }
function isId(v) { return typeof v === 'string' && v.trim().length > 0 && v.length <= 128 }

/** 读取规则；文件不存在 => {exists:false, ok:true, rules:[]}（保留原行为）；存在但损坏/版本不支持 => ok:false（调用方 fail-closed）。 */
export function loadBoundaryRules(dataRoot) {
  const p = rulesPath(dataRoot)
  if (!existsSync(p)) return { exists: false, ok: true, version: 0, rules: [], error: '' }
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('invalid root')
    if (raw.schema !== BOUNDARY_SCHEMA) throw Error('unsupported schema ' + String(raw.schema))
    if (!Number.isSafeInteger(raw.version) || raw.version < 1) throw Error('invalid version')
    if (!Array.isArray(raw.rules)) throw Error('rules must be array')
    for (const r of raw.rules) {
      if (!r || typeof r !== 'object') throw Error('invalid rule')
      if (typeof r.id !== 'string' || !r.id) throw Error('rule id missing')
      if (!['group', 'c2c', 'account', 'global'].includes(r.scope)) throw Error('invalid scope')
      if (!isId(r.account)) throw Error('rule account missing')
      if (r.mode !== undefined && !RULE_MODES.includes(r.mode)) throw Error('invalid mode')
      if (r.mode === 'normal' && r.scope !== 'group') throw Error('normal only valid for group policy')
      if (r.scope === 'group' && r.kind === 'membership') {
        if (!isId(r.groupOpenid)) throw Error('group policy needs groupOpenid')
        if (!Array.isArray(r.allow)) throw Error('group allow must be array')
        if (!['quarantine', 'block'].includes(r.othersMode)) throw Error('group othersMode invalid')
        if (r.policy !== undefined && !['allow', 'exclude', 'pause'].includes(r.policy)) throw Error('group policy invalid')
      }
      if (r.kind === 'sender' && !isId(r.senderId)) throw Error('sender rule needs senderId')
      if (r.scope === 'c2c' && !isId(r.senderId)) throw Error('c2c rule needs senderId')
      if (r.scope === 'account' && !isId(r.senderId)) throw Error('account rule needs senderId')
    }
    return { exists: true, ok: true, version: raw.version, rules: raw.rules, error: '', retentionDays: Number.isSafeInteger(raw.retentionDays) && raw.retentionDays >= 1 && raw.retentionDays <= 365 ? raw.retentionDays : DEFAULT_RETENTION_DAYS }
  } catch (e) {
    return { exists: true, ok: false, version: 0, rules: [], error: String(e?.message || 'rules-unreadable'), retentionDays: DEFAULT_RETENTION_DAYS }
  }
}

function validateBoundaryDoc(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('invalid root')
  if (raw.schema !== BOUNDARY_SCHEMA) throw Error('unsupported schema ' + String(raw.schema))
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) throw Error('invalid version')
  if (!Array.isArray(raw.rules)) throw Error('rules must be array')
  for (const r of raw.rules) {
    if (!r || typeof r !== 'object') throw Error('invalid rule')
    if (typeof r.id !== 'string' || !r.id) throw Error('rule id missing')
    if (!['group', 'c2c', 'account', 'global'].includes(r.scope)) throw Error('invalid scope')
    if (!isId(r.account)) throw Error('rule account missing')
    if (r.mode !== undefined && !RULE_MODES.includes(r.mode)) throw Error('invalid mode')
    if (r.mode === 'normal' && r.scope !== 'group') throw Error('normal only valid for group policy')
    if (r.scope === 'group' && r.kind === 'membership') {
      if (!isId(r.groupOpenid)) throw Error('group policy needs groupOpenid')
      if (!Array.isArray(r.allow)) throw Error('group allow must be array')
      if (r.allow.some((x) => !isId(x))) throw Error('group allow entries must be stable ids')
      if (!['quarantine', 'block'].includes(r.othersMode)) throw Error('group othersMode invalid')
    }
    if (r.kind === 'sender' && !isId(r.senderId)) throw Error('sender rule needs senderId')
    if (r.scope === 'c2c' && !isId(r.senderId)) throw Error('c2c rule needs senderId')
    if (r.scope === 'account' && !isId(r.senderId)) throw Error('account rule needs senderId')
  }
  if (raw.retentionDays !== undefined && (!Number.isSafeInteger(raw.retentionDays) || raw.retentionDays < 1 || raw.retentionDays > 365)) throw Error('invalid retentionDays')
  return true
}

/** 由受信本机管理入口保存规则（聊天/model 不得调用）。先完整校验再原子替换；失败不覆盖旧配置。 */
export function saveBoundaryRules(dataRoot, doc) {
  const p = rulesPath(dataRoot)
  const next = { schema: BOUNDARY_SCHEMA, ...doc }
  validateBoundaryDoc(next)
  // 用与 load 相同的校验，但针对新文档（避免只校验写盘后的结果才发现旧配置已被覆盖）
  const checkNext = loadBoundaryRulesFromObject(next)
  if (!checkNext.ok) throw Error('规则校验失败：' + checkNext.error)
  const tmp = p + '.' + randomUUID() + '.tmp'
  mkdirSync(join(String(dataRoot), '.qqbot'), { recursive: true })
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  try {
    const written = loadBoundaryRulesFromFile(tmp)
    if (!written.ok) throw Error('保存前校验失败：' + written.error)
    renameSync(tmp, p)
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
    throw e
  }
  const check = loadBoundaryRules(dataRoot)
  if (!check.ok) throw Error('保存后规则不可读：' + check.error)
  // 规则保存后，此前投喂留下的承接线索立即失效；下一次使用前重新按当前边界检查。
  try { invalidateAllFeedContexts(dataRoot) } catch { /* ignore */ }
  return check
}
function loadBoundaryRulesFromObject(raw) {
  try { validateBoundaryDoc(raw); return { ok: true, version: raw.version, rules: raw.rules, retentionDays: raw.retentionDays } }
  catch (e) { return { ok: false, error: String(e?.message || 'invalid') } }
}
function loadBoundaryRulesFromFile(file) {
  try { const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); return loadBoundaryRulesFromObject(raw) }
  catch (e) { return { ok: false, error: String(e?.message || 'invalid') } }
}

/**
 * 保存单个账号的规则：保留同目录其他账号规则；拒绝基于过期版本覆盖；
 * 对指定群切换策略时可传 groupOpenid，会原子替换该群的 membership 与群级 sender 规则，避免旧排除/屏蔽残留。
 */
export function saveBoundaryRulesForAccount(dataRoot, account, doc, { groupOpenid = '' } = {}) {
  const acct = String(account || '')
  if (!acct) throw Error('rule account missing')
  const existing = loadBoundaryRules(dataRoot)
  if (existing.exists && !existing.ok) throw Error('现有规则文件损坏，拒绝覆盖（请先人工修复）：' + existing.error)
  if (existing.exists && Number(doc?.version) <= existing.version) throw Error('规则版本过期，拒绝覆盖：当前版本 ' + existing.version)
  const incoming = (Array.isArray(doc?.rules) ? doc.rules : []).map((r) => ({ ...r, account: acct }))
  const others = existing.exists ? existing.rules.filter((r) => r.account !== acct) : []
  const prevMine = existing.exists ? existing.rules.filter((r) => r.account === acct) : []
  let sameAcct = incoming
  if (groupOpenid) {
    const gid = String(groupOpenid)
    // 只替换该群的 membership 群策略；同群独立 sender 断联/屏蔽规则始终保留并优先，除非用户显式删除该规则
    const touchesGroup = (r) => r.scope === 'group' && r.kind === 'membership' && r.groupOpenid === gid
    sameAcct = [...prevMine.filter((r) => !touchesGroup(r)), ...incoming]
  }
  return saveBoundaryRules(dataRoot, { ...doc, version: Math.max(Number(doc?.version) || 0, (existing.version || 0) + 1), rules: [...others, ...sameAcct] })
}

/**
 * 判定一条消息：message 需平台可靠字段 { kind:'c2c'|'group'|'guild', groupOpenid?, senderId?, senderIsBot? }。
 * 仅使用稳定 ID；昵称不参与任何匹配。
 */
export function classifyMessage({ dataRoot, account, platform = 'qq', message, now = Date.now() }) {
  const loaded = loadBoundaryRules(dataRoot)
  if (!loaded.ok) return { action: 'quarantine', reason: 'RULE_FILE_CORRUPT', version: 0, scope: 'restricted', ruleId: null }
  if (!loaded.exists) return { action: 'normal', reason: 'NO_RULES', version: 0, scope: 'open', ruleId: null }
  const kind = message?.kind
  if (platform !== 'qq') return { action: 'normal', reason: 'PLATFORM_UNMANAGED', version: loaded.version, scope: 'open', ruleId: null }
  if (!kind) return { action: 'quarantine', reason: 'MESSAGE_KIND_UNKNOWN', version: loaded.version, scope: 'restricted', ruleId: null }
  const acct = String(account || '')
  const rules = loaded.rules.filter((r) => r.account === acct)
  if (!rules.length) return { action: 'normal', reason: 'NO_RULES_FOR_ACCOUNT', version: loaded.version, scope: 'open', ruleId: null }
  const groupId = isId(message.groupOpenid) ? message.groupOpenid : isId(message.groupId) ? message.groupId : ''
  const senderId = isId(message.senderId) ? message.senderId : ''
  const isGroup = kind === 'group' || kind === 'guild'
  if (isGroup && !groupId) return { action: 'quarantine', reason: 'GROUP_IDENTITY_MISSING', version: loaded.version, scope: 'restricted', ruleId: null }
  if (!senderId) return { action: 'quarantine', reason: 'SENDER_IDENTITY_MISSING', version: loaded.version, scope: 'restricted', ruleId: null }
  if (isGroup && !groupId) return { action: 'quarantine', reason: 'GROUP_IDENTITY_MISSING', version: loaded.version, scope: 'restricted', ruleId: null }

  let mode = 'normal'; let reason = 'DEFAULT_NORMAL'; let ruleId = null; let matched = false
  // 1) 显式断联：账号级（所有会话）与群级（仅该群）按稳定 senderId；c2c scope 只作用私聊
  for (const r of rules) {
    if (r.kind === 'membership') continue
    if (r.kind !== 'sender' && r.kind !== 'block' && r.kind !== 'disconnect') continue
    if (r.mode !== 'quarantine' && r.mode !== 'block') continue
    const sm = r.senderScope || (r.scope === 'group' ? 'group' : r.scope === 'c2c' ? 'c2c' : 'account')
    if (sm === 'account') {
      if (r.scope !== 'account' && r.scope !== 'global') continue
    } else if (sm === 'group') {
      if (r.scope !== 'group' || r.groupOpenid !== groupId || !isGroup) continue
    } else if (sm === 'c2c') {
      if (r.scope !== 'c2c' || isGroup) continue
    }
    if (r.senderId !== senderId) continue
    const next = strictest(mode, r.mode)
    if (modeRank(next) > modeRank(mode)) { mode = next; reason = 'EXPLICIT_' + r.mode.toUpperCase(); ruleId = r.id }
    matched = true
  }
  // 2) 群成员策略：pauseAll / allow 列表 / othersMode
  if (isGroup) {
    const gp = rules.find((r) => r.scope === 'group' && r.kind === 'membership' && r.groupOpenid === groupId)
    if (gp) {
      let gm = 'normal'; let gr = ''; let gid = null
      const list = Array.isArray(gp.allow) ? gp.allow : []
      const policy = gp.policy || (gp.pauseAll === true ? 'pause' : 'allow')
      if (policy === 'pause' || gp.pauseAll === true) { gm = gp.othersMode; gr = 'GROUP_PAUSED'; gid = gp.id }
      else if (policy === 'exclude') {
        if (list.includes(senderId)) { gm = gp.othersMode; gr = 'GROUP_EXCLUDED_MEMBER'; gid = gp.id }
        else { gm = 'normal'; gr = 'GROUP_NOT_EXCLUDED'; gid = gp.id }
      }
      else {
        if (list.includes(senderId)) { gm = 'normal'; gr = 'GROUP_ALLOWLIST_MEMBER'; gid = gp.id }
        else { gm = gp.othersMode; gr = list.length ? 'GROUP_NOT_ALLOWED' : 'GROUP_EMPTY_ALLOWLIST'; gid = gp.id }
      }
      const next = strictest(mode, gm)
      if (modeRank(next) > modeRank(mode)) { mode = next; reason = gr; ruleId = gid }
      matched = true
    }
  }
  if (!matched) return { action: 'normal', reason: 'NO_MATCHING_RULE', version: loaded.version, scope: 'open', ruleId: null }
  return { action: mode, reason, version: loaded.version, scope: 'restricted', ruleId }
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
}
function openDb(path) {
  ensureDir(join(path, '..'))
  const db = new DatabaseSync(path)
  try { chmodSync(path, 0o600) } catch {}
  return db
}
function hashKey(...parts) { return createHash('sha256').update(parts.join('\u0000')).digest('hex') }

/** 隔离审查专用存储：只允许本模块写入/读取；正文仅存于此，不进普通收件箱/记忆/日志/导出。 */
export function recordQuarantine({ dataRoot, account, message, classification, now = Date.now(), retentionDays = DEFAULT_RETENTION_DAYS }) {
  const dir = quarantineDir(dataRoot, account)
  ensureDir(dir)
  const db = openDb(quarantineDbPath(dataRoot, account))
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS quarantine_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, msg_id TEXT, group_openid TEXT, sender_id TEXT,
      kind TEXT, content TEXT, media_json TEXT, received_at INTEGER, expires_at INTEGER,
      review_status TEXT DEFAULT 'pending', risk TEXT DEFAULT '', notified_at INTEGER DEFAULT 0, handled_at INTEGER DEFAULT 0, meta_json TEXT DEFAULT ''
    )`)
    const eventId = hashKey(String(account), String(message.messageId || ''), String(message.senderId || ''), String(message.content || '').slice(0, 200), String(now)).slice(0, 48)
    const groupKey = String(message.groupOpenid || message.groupId || '')
    if (message.messageId) {
      const prev = db.prepare('SELECT event_id, expires_at FROM quarantine_events WHERE msg_id=? AND sender_id=? AND group_openid=?').get(String(message.messageId), String(message.senderId || ''), groupKey)
      if (prev) return { ok: true, duplicate: true, eventId: prev.event_id }
    }
    const expiresAt = now + retentionDays * 86400_000
    const media = Array.isArray(message.attachments) ? message.attachments.map((a) => ({ type: a?.contentType || a?.type || '', urlHash: hashKey(String(a?.url || '')).slice(0, 32), bytes: Number(a?.size) || 0 })) : []
    db.prepare('INSERT INTO quarantine_events(event_id,msg_id,group_openid,sender_id,kind,content,media_json,received_at,expires_at,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(eventId, String(message.messageId || ''), String(message.groupOpenid || message.groupId || ''), String(message.senderId || ''), String(message.kind || ''), String(message.content || ''), JSON.stringify(media), now, expiresAt, JSON.stringify({ version: classification?.version ?? 0, reason: classification?.reason || '' }))
    return { ok: true, duplicate: false, eventId, expiresAt }
  } finally { db.close() }
}
export function purgeExpiredQuarantine({ dataRoot, account, now = Date.now() }) {
  if (!existsSync(quarantineDbPath(dataRoot, account))) return { removed: 0 }
  const db = openDb(quarantineDbPath(dataRoot, account))
  try {
    const r = db.prepare('DELETE FROM quarantine_events WHERE expires_at<=?').run(now)
    return { removed: Number(r.changes) || 0 }
  } finally { db.close() }
}
export function listQuarantineEvents({ dataRoot, account, now = Date.now(), limit = 50 }) {
  const r = readQuarantineEvents({ dataRoot, account, now, limit })
  return r
}
export function readQuarantineEvents({ dataRoot, account, now = Date.now(), limit = 50, senderId, groupOpenid, includeExpired = false }) {
  if (!existsSync(quarantineDbPath(dataRoot, account))) return { ok: true, events: [], error: '' }
  const db = new DatabaseSync(quarantineDbPath(dataRoot, account), { readOnly: true })
  try {
    const rows = includeExpired
      ? db.prepare('SELECT event_id,msg_id,group_openid,sender_id,kind,content,received_at,expires_at,review_status,risk,notified_at,handled_at FROM quarantine_events ORDER BY received_at DESC LIMIT ?').all(limit)
      : db.prepare('SELECT event_id,msg_id,group_openid,sender_id,kind,content,received_at,expires_at,review_status,risk,notified_at,handled_at FROM quarantine_events WHERE expires_at>? ORDER BY received_at DESC LIMIT ?').all(now, limit)
    return { ok: true, events: rows.map((r) => ({ eventId: r.event_id, msgId: r.msg_id, groupOpenid: r.group_openid, senderId: r.sender_id, kind: r.kind, content: r.content, receivedAt: r.received_at, expiresAt: r.expires_at, reviewStatus: r.review_status, risk: r.risk, notifiedAt: r.notified_at, handledAt: r.handled_at })), error: '' }
  } catch (e) { return { ok: false, events: [], error: String(e?.message || 'quarantine-unreadable') } } finally { db.close() }
}
export function updateQuarantineReview({ dataRoot, account, eventId, reviewStatus, risk, notifiedAt, handledAt }) {
  const db = openDb(quarantineDbPath(dataRoot, account))
  try {
    db.prepare('UPDATE quarantine_events SET review_status=COALESCE(?,review_status), risk=COALESCE(?,risk), notified_at=CASE WHEN ? IS NOT NULL THEN ? ELSE notified_at END, handled_at=COALESCE(?,handled_at) WHERE event_id=?')
      .run(reviewStatus ?? null, risk ?? null, notifiedAt ?? null, notifiedAt ?? null, handledAt ?? null, eventId)
    return { ok: true }
  } finally { db.close() }
}

/** 严格屏蔽：不保存正文/附件，仅保存不可逆去重标识、策略版本与计数（按期过期）。 */
export function recordBlocked({ dataRoot, account, message, classification, now = Date.now(), retentionDays = DEFAULT_RETENTION_DAYS }) {
  const dir = quarantineDir(dataRoot, account)
  ensureDir(dir)
  const db = openDb(blockedDbPath(dataRoot, account))
  try {
    db.exec('CREATE TABLE IF NOT EXISTS blocked_markers(dedupe TEXT PRIMARY KEY, policy_version INTEGER, reason TEXT, at INTEGER, expires_at INTEGER)')
    const dedupe = hashKey('blocked', String(account), String(message.messageId || ''), String(message.senderId || ''), String(now).slice(0, 8)).slice(0, 40)
    db.prepare('INSERT OR REPLACE INTO blocked_markers(dedupe,policy_version,reason,at,expires_at) VALUES(?,?,?,?,?)').run(dedupe, Number(classification?.version) || 0, String(classification?.reason || 'BLOCKED'), now, now + retentionDays * 86400_000)
    return { ok: true, dedupe }
  } finally { db.close() }
}

/** 出站/主动触达前置检查：显式断联对象禁止任何主动消息；群内公开回复若目标群被禁止公开自动回复则拒绝。 */
export function checkOutboundBoundary({ dataRoot, account, target, now = Date.now() }) {
  const loaded = loadBoundaryRules(dataRoot)
  const groupOpenid = isId(target?.groupOpenid) ? target.groupOpenid : ''
  const senderId = isId(target?.senderId) ? target.senderId : ''
  const proactive = target?.proactive !== false
  if (proactive && senderId && target?.kind === 'c2c') {
    // 用户自然语言更正“最近别主动找我”直接作用于真实主动出站路径，而不是只写进提示词。
    const pref = isProactiveBlocked({ dataRoot, channel: 'qq', account: String(account || ''), senderId })
    if (pref.blocked) return { allowed: false, reason: 'USER_REDUCED_CONTACT' }
  }
  if (!loaded.ok) return { allowed: false, reason: 'RULE_FILE_CORRUPT' }
  if (!loaded.exists) return { allowed: true, reason: 'NO_RULES' }
  const rules = loaded.rules.filter((r) => r.account === String(account || ''))
  for (const r of rules) {
    if (r.kind !== 'sender' && r.kind !== 'disconnect' && r.kind !== 'block') continue
    if (r.mode !== 'block' && r.mode !== 'quarantine') continue
    if (r.senderId !== senderId) continue
    const sm = r.senderScope || (r.scope === 'group' ? 'group' : r.scope === 'c2c' ? 'c2c' : 'account')
    if (sm === 'account' || (sm === 'c2c' && target.kind === 'c2c') || (sm === 'group' && target.kind === 'group' && r.groupOpenid === groupOpenid)) return { allowed: false, reason: 'TARGET_RESTRICTED', ruleId: r.id }
  }
  if (target?.kind === 'group' && groupOpenid) {
    const gp = rules.find((r) => r.scope === 'group' && r.kind === 'membership' && r.groupOpenid === groupOpenid)
    if (gp?.noPublicAutoReply === true) return { allowed: false, reason: 'GROUP_PUBLIC_AUTO_REPLY_DISABLED', ruleId: gp.id }
  }
  return { allowed: true, reason: 'ALLOWED' }
}

/** 汇总当前账号可用于记忆/上下文召回过滤的限制集合（只读规则，不删除数据库正文）。 */
export function loadMemoryRecallRestrictions({ dataRoot, account, platform = 'qq' } = {}) {
  const loaded = loadBoundaryRules(dataRoot)
  if (!loaded.ok) return { ok: false, restrictedSenders: [], restrictedGroups: [], error: 'RULE_FILE_CORRUPT' }
  const restrictedSenders = []
  const restrictedGroups = []
  for (const r of loaded.rules) {
    if (String(r.account || '') !== String(account || '')) continue
    if ((r.kind === 'sender' || r.kind === 'disconnect' || r.kind === 'block') && (r.mode === 'block' || r.mode === 'quarantine') && isId(r.senderId)) {
      if (r.senderScope === 'account' || r.senderScope === 'c2c' || !r.senderScope) restrictedSenders.push(r.senderId)
      if ((r.senderScope === 'group') && isId(r.groupOpenid)) {
        // 群内独立断联的成员同样不可被召回
        restrictedSenders.push(r.senderId)
      }
    }
    if (r.scope === 'group' && r.kind === 'membership' && isId(r.groupOpenid) && (r.noPublicAutoReply === true || r.mode === 'block' || r.mode === 'quarantine')) {
      if (r.noPublicAutoReply === true) restrictedGroups.push(r.groupOpenid)
    }
  }
  return { ok: true, restrictedSenders: [...new Set(restrictedSenders)], restrictedGroups: [...new Set(restrictedGroups)], error: '' }
}

/** 历史/记忆召回过滤：对含受限来源标记的记录返回不可召回（供检索与摘要层调用）。 */
export function isMemoryRecallable(record, { restrictedSenders = [], restrictedGroups = [] } = {}) {
  if (!record || typeof record !== 'object') return true
  const sid = String(record.senderId || record.sender_id || '')
  const gid = String(record.groupOpenid || record.group_openid || record.scope || '')
  if (sid && restrictedSenders.includes(sid)) return false
  if (gid && restrictedGroups.some((g) => gid === g || gid.endsWith(':' + g))) return false
  if (record.quarantined === true || record.restricted === true) return false
  return true
}
/** 允许成员引用受限成员消息时：只保留允许成员自己的话，引用正文/缩略图/链接一律不进入上下文。 */
export function stripRestrictedQuote({ dataRoot, account, quotedSenderId, quotedContent, quotedKind = 'group', quotedGroupOpenid = '', platform = 'qq' }) {
  const res = classifyMessage({ dataRoot, account, platform, message: { kind: quotedKind, senderId: quotedSenderId, groupOpenid: quotedGroupOpenid } })
  if (res.action !== 'normal') return { stripped: true, content: '', reason: 'QUOTED_SOURCE_RESTRICTED' }
  return { stripped: false, content: quotedContent, reason: 'ALLOWED' }
}
export function newRuleId() { return 'r-' + randomUUID().replaceAll('-', '').slice(0, 16) }
export function fileModeOf(path) { try { return statSync(path).mode & 0o777 } catch { return 0 } }
