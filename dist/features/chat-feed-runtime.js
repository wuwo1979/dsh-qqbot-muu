// 聊天投喂运行时：设置、冷却、发送前原子占位/持久发送意图、回执核对、权限与发送。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { feedReply } from './chat-feed.js'
import { checkOutboundBoundary } from './message-boundary.js'
import { assertCanSend } from './ha-authority.js'
import { recordFeedContext, invalidateFeedContext } from './chat-feed-context.js'

export const CHAT_FEED_SCHEMA = 1
export const DEFAULT_FEED_COOLDOWN_MS = 10_000
export function chatFeedSettingsPath(dataRoot) { return join(String(dataRoot || ''), '.qqbot', 'chat-feed.json') }
export function chatFeedDeliveriesPath(dataRoot) { return join(String(dataRoot || ''), '.qqbot', 'chat-feed-deliveries.sqlite') }

/** 每账号独立开关；缺省关闭（既有部署升级不改变原行为），冷却默认 10 秒。文件损坏时保守关闭。 */
export function loadChatFeedSettings(dataRoot, account) {
  const p = chatFeedSettingsPath(dataRoot)
  if (!existsSync(p)) return { exists: false, ok: true, enabled: false, cooldownMs: DEFAULT_FEED_COOLDOWN_MS, error: '', version: 0 }
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== CHAT_FEED_SCHEMA) throw Error('invalid chat-feed settings')
    const a = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts[String(account || '')] : null
    const enabled = a && typeof a.enabled === 'boolean' ? a.enabled : false
    const c = Number(a?.cooldownMs)
    const cooldownMs = a && Number.isFinite(c) && c >= 0 && c <= 120_000 ? Math.floor(c) : DEFAULT_FEED_COOLDOWN_MS
    return { exists: true, ok: true, enabled, cooldownMs, error: '', version: Number(raw.version) || 0 }
  } catch (e) {
    return { exists: true, ok: false, enabled: false, cooldownMs: DEFAULT_FEED_COOLDOWN_MS, error: String(e?.message || 'chat-feed-settings-invalid'), version: 0 }
  }
}

/** 保存单账号设置，保留其他账号配置；原子替换。 */
export function saveChatFeedSettings(dataRoot, account, { enabled, cooldownMs }) {
  const acct = String(account || '')
  if (!acct) throw Error('account required')
  if (typeof enabled !== 'boolean') throw Error('enabled must be boolean')
  const c = Number(cooldownMs)
  if (!Number.isFinite(c) || c < 0 || c > 120_000) throw Error('cooldownMs out of range')
  const p = chatFeedSettingsPath(dataRoot)
  let raw = { schema: CHAT_FEED_SCHEMA, version: 1, accounts: {} }
  if (existsSync(p)) {
    const parsed = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
    if (!parsed || parsed.schema !== CHAT_FEED_SCHEMA || typeof parsed.accounts !== 'object') throw Error('existing chat-feed settings invalid; refusing overwrite')
    raw = parsed
  }
  raw.accounts = { ...(raw.accounts || {}), [acct]: { enabled, cooldownMs: Math.floor(c), updatedAt: new Date().toISOString() } }
  raw.version = (Number(raw.version) || 0) + 1
  mkdirSync(join(String(dataRoot), '.qqbot'), { recursive: true })
  const tmp = p + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, p)
  return loadChatFeedSettings(dataRoot, account)
}

function convKey(ctx) {
  const m = ctx?.message || {}
  return m.kind === 'group' ? 'g:' + String(m.groupOpenid || '') : 'c:' + String(m.senderId || '')
}
function openDeliveries(dataRoot) {
  const p = chatFeedDeliveriesPath(dataRoot)
  mkdirSync(join(p, '..'), { recursive: true })
  const db = new DatabaseSync(p)
  db.exec(`CREATE TABLE IF NOT EXISTS chat_feed_deliveries(
    key TEXT PRIMARY KEY, account TEXT, conversation TEXT, sender_id TEXT, message_id TEXT,
    status TEXT NOT NULL, receipt TEXT DEFAULT '', error TEXT DEFAULT '', created_at INTEGER, updated_at INTEGER)`)
  return db
}
/** 发送前原子占位：返回 {claim:true} 或 {claim:false,status}。跨并发请求/重启/接管共享同一 SQLite。 */
export function claimFeedDelivery({ dataRoot, account, kind, peer, senderId, messageId, now = Date.now() }) {
  const key = createHash('sha256').update([account, kind, peer, senderId, String(messageId)].join('|')).digest('hex')
  const db = openDeliveries(dataRoot)
  try {
    db.exec('BEGIN IMMEDIATE')
    const row = db.prepare('SELECT status, updated_at FROM chat_feed_deliveries WHERE key=?').get(key)
    const t = Number(now)
    if (row) {
      const stale = t - Number(row.updated_at || 0) > 10 * 60_000
      // 明确失败可重发；unknown 绝不盲目重发（可能平台已送达）；sending 未超时视为并发/进行中；sent 视为已送达
      if (row.status === 'sending' && stale) {
        db.prepare("UPDATE chat_feed_deliveries SET status='unknown',updated_at=? WHERE key=?").run(t,key)
        db.exec('COMMIT')
        return { claim: false, key, status: 'unknown' }
      }
      if (row.status === 'failed') {
        db.prepare("UPDATE chat_feed_deliveries SET status='sending', error='', updated_at=?, created_at=? WHERE key=?").run(t, t, key)
        db.exec('COMMIT')
        return { claim: true, key, retried: true }
      }
      db.exec('COMMIT')
      return { claim: false, key, status: row.status }
    }
    db.prepare("INSERT INTO chat_feed_deliveries(key,account,conversation,sender_id,message_id,status,created_at,updated_at) VALUES(?,?,?,?,?,'sending',?,?)")
      .run(key, String(account), String(kind) + ':' + String(peer), String(senderId || ''), String(messageId), t, t)
    db.exec('COMMIT')
    return { claim: true, key }
  } catch (e) {
    try { db.exec('ROLLBACK') } catch {}
    return { claim: false, key, status: 'error', error: String(e?.message || e) }
  } finally { db.close() }
}
export function finishFeedDelivery({ dataRoot, key, status, receipt = '', error = '', now = Date.now() }) {
  const db = openDeliveries(dataRoot)
  try { db.prepare('UPDATE chat_feed_deliveries SET status=?, receipt=?, error=?, updated_at=? WHERE key=?').run(status, String(receipt).slice(0, 120), String(error).slice(0, 160), Number(now), key) }
  finally { db.close() }
}

/**
 * 挂在消息边界、访问控制、mentionGate、内容清洗与自动撤回之后，debounce/模型派发之前。
 * 命中严格食品短语才本地回复一次并 stop；并发/重启/接管由发送前 SQLite 占位保证不重复。
 */
export function createChatFeedMiddleware({ dataRoot, account, config = {}, logger, now = () => Date.now(), cooldown = new Map() }) {
  const acct = String(account || config.appId || '')
  return async function chatFeedMiddleware(ctx, next) {
    let handled = false
    try {
      const settings = loadChatFeedSettings(dataRoot, acct)
      if (!settings.ok || settings.enabled !== true) return next()
      if (['silent', 'nothink'].includes(config.outboundMode)) return next()
      const m = ctx?.message || {}
      if (!m.messageId || typeof m.content !== 'string' || m.content.length > 48) return next()
      if (m.senderIsBot !== false) return next()
      if (ctx.state?.quote) return next()
      if (Array.isArray(m.attachments) && m.attachments.length > 0) return next()
      if (/\[引\]|\[转发|\[合并|\[MEDIA:|<forward/i.test(m.content)) return next()
      const mentionedBot = m.kind === 'group' && (ctx.state?.mention?.wasMentioned === true || ctx.platform?.mentioned === true)
      const target = m.kind === 'group'
        ? { kind: 'group', groupOpenid: String(m.groupOpenid || ''), senderId: String(m.senderId || ''), proactive: false }
        : { kind: 'c2c', senderId: String(m.senderId || ''), proactive: false }
      const outbound = checkOutboundBoundary({ dataRoot, account: acct, target, now: now() })
      if (!outbound.allowed) {
        if (looksLikeFeed(m.content)) {
          invalidateFeedContext({ dataRoot, account: acct, kind: m.kind, peer: m.kind === 'group' ? String(m.groupOpenid || '') : String(m.senderId || ''), senderId: String(m.senderId || ''), reason: 'outbound-denied' })
          ctx.stop('chat-feed:outbound-denied'); return
        }
        return next()
      }
      const r = feedReply({ enabled: true, allowed: true, live: true, original: true, senderIsBot: false, kind: m.kind, messageId: String(m.messageId), text: m.content, mentionedBot, publicReplyAllowed: outbound.allowed })
      if (!r) return next()
      try { assertCanSend({ dataRoot, node: process.env.DSH_HA_NODE || 'pc', deployment: process.env.DSH_HA_DEPLOYMENT, appId: acct, now: now() }) }
      catch { ctx.stop('chat-feed:no-authority'); return }
      const peer = m.kind === 'group' ? String(m.groupOpenid || '') : String(m.senderId || '')
      const t = now()
      // 冷却按部署/账号/会话/发送者区分：同群不同成员互不阻塞
      const ck = [acct, m.kind, peer, String(m.senderId || '')].join('|')
      // 发送前原子占位（先于 await）：并发第二帧在 SQLite 唯一键处被挡下；持久记录跨重启/手机接管
      const claim = claimFeedDelivery({ dataRoot, account: acct, kind: m.kind, peer, senderId: m.senderId, messageId: m.messageId, now: t })
      if (!claim.claim) { ctx.stop(claim.status === 'failed' ? 'chat-feed:delivery-error' : claim.status === 'unknown' ? 'chat-feed:receipt-unknown' : 'chat-feed:duplicate'); return }
      const last = cooldown.get(ck) || 0
      if (last > 0 && t - last < settings.cooldownMs) {
        finishFeedDelivery({ dataRoot, key: claim.key, status: 'failed', error: 'cooldown-suppressed', now: t })
        ctx.stop('chat-feed:cooldown'); return
      }
      handled = true
      let receipt
      try { receipt = await ctx.bot.sendText(ctx.replyTarget, r.text) }
      catch {
        // The platform may have accepted the request before a transport error.
        finishFeedDelivery({ dataRoot, key: claim.key, status: 'unknown', error: 'send-unconfirmed', now: now() })
        ctx.stop('chat-feed:receipt-unknown'); return
      }
      if (receipt === false) {
        finishFeedDelivery({ dataRoot, key: claim.key, status: 'failed', error: 'platform-returned-false', now: now() })
        ctx.stop('chat-feed:send-failed'); return
      }
      const receiptId = typeof receipt?.id === 'string' ? receipt.id.trim() : ''
      const confirmed = !!receiptId && receipt.ok !== false
      if (!confirmed) {
        // undefined/null 等无法确认平台是否已送达：记为 unknown，不标成功、不自动重发
        finishFeedDelivery({ dataRoot, key: claim.key, status: 'unknown', error: 'unconfirmed-receipt', now: now() })
        cooldown.set(ck, t)
        ctx.stop('chat-feed:receipt-unknown'); return
      }
      finishFeedDelivery({ dataRoot, key: claim.key, status: 'sent', receipt: receiptId, now: now() })
      cooldown.set(ck, t)
      try { ctx.state.chatFeed = { type: r.type, item: r.item, sent: true, receipt: receiptId, at: t } } catch {}
      // 仅真实回执确认后保存轻量承接线索（同账号/会话/发送者，两轮或 5 分钟失效）
      recordFeedContext({ dataRoot, account: acct, kind: m.kind, peer, senderId: String(m.senderId || ''), type: r.type, item: r.item, now: t })
      ctx.stop('chat-feed')
    } catch (e) {
      try { logger?.warn?.('chat-feed middleware error: ' + String(e?.message || e)) } catch {}
      if (handled) return ctx.stop('chat-feed:receipt-unknown')
      return next()
    }
  }
}

function looksLikeFeed(text) { return /^(?:[\/／]?投喂(?:你)?|喂你|给你)[ ：:]*/u.test(String(text || '').trim()) }
export function feedDedupeKey(account, kind, peer, messageId) { return createHash('sha256').update([account, kind, peer, messageId].join('|')).digest('hex').slice(0, 32) }
