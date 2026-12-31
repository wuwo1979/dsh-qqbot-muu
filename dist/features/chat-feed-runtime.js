// 聊天投喂运行时：设置、冷却、去重、权限与发送回执；解析/回复文案在 chat-feed.js（纯函数）。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { feedReply } from './chat-feed.js'
import { checkOutboundBoundary } from './message-boundary.js'
import { assertCanSend } from './ha-authority.js'

export const CHAT_FEED_SCHEMA = 1
export const DEFAULT_FEED_COOLDOWN_MS = 10_000
export function chatFeedSettingsPath(dataRoot) { return join(String(dataRoot || ''), '.qqbot', 'chat-feed.json') }

/** 每账号独立开关；缺省开启、冷却 10 秒。文件损坏时保守关闭并返回错误。 */
export function loadChatFeedSettings(dataRoot, account) {
  const p = chatFeedSettingsPath(dataRoot)
  if (!existsSync(p)) return { exists: false, ok: true, enabled: true, cooldownMs: DEFAULT_FEED_COOLDOWN_MS, error: '', version: 0 }
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== CHAT_FEED_SCHEMA) throw Error('invalid chat-feed settings')
    const a = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts[String(account || '')] : null
    const enabled = a && typeof a.enabled === 'boolean' ? a.enabled : true
    const c = Number(a?.cooldownMs)
    const cooldownMs = Number.isFinite(c) && c >= 0 && c <= 120_000 ? Math.floor(c) : DEFAULT_FEED_COOLDOWN_MS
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

/**
 * 挂在消息边界、访问控制、mentionGate、内容清洗与自动撤回之后，debounce/模型派发之前。
 * 命中严格食品短语才本地回复一次并 stop；不命中 next()。发送失败不降级给模型，避免二次回复。
 */
export function createChatFeedMiddleware({ dataRoot, account, config = {}, logger, now = () => Date.now(), cooldown = new Map(), seen = new Map() }) {
  const acct = String(account || config.appId || '')
  return async function chatFeedMiddleware(ctx, next) {
    try {
      const settings = loadChatFeedSettings(dataRoot, acct)
      if (!settings.ok || settings.enabled !== true) return next()
      if (['silent', 'nothink'].includes(config.outboundMode)) return next()
      const m = ctx?.message || {}
      if (!m.messageId || typeof m.content !== 'string' || m.content.length > 48) return next()
      if (m.senderIsBot !== false && m.senderIsBot !== undefined) return next()
      if (m.senderIsBot === undefined) return next()
      if (ctx.state?.quote) return next()
      if (Array.isArray(m.attachments) && m.attachments.length > 0) return next()
      if (/\[引\]|\[转发|\[合并|\[MEDIA:|<forward/i.test(m.content)) return next()
      const mentionedBot = m.kind === 'group' && (ctx.state?.mention?.wasMentioned === true || ctx.platform?.mentioned === true)
      // 群聊必须由平台 @ 判定；私聊无需 @。发送前重新检查最新边界规则（含 noPublicAutoReply/断联/排除名单）。
      const target = m.kind === 'group'
        ? { kind: 'group', groupOpenid: String(m.groupOpenid || ''), senderId: String(m.senderId || ''), proactive: false }
        : { kind: 'c2c', senderId: String(m.senderId || ''), proactive: false }
      const outbound = checkOutboundBoundary({ dataRoot, account: acct, target, now: now() })
      if (!outbound.allowed) { if (looksLikeFeed(m.content)) { ctx.stop('chat-feed:outbound-denied'); return } return next() }
      const r = feedReply({ enabled: true, allowed: true, live: true, original: true, senderIsBot: false, kind: m.kind, messageId: String(m.messageId), text: m.content, mentionedBot, publicReplyAllowed: outbound.allowed })
      if (!r) return next()
      // 持权检查：无授权/暂停/失租时绝不能本地回复；此处 stop 避免主链路再回。
      try { assertCanSend({ dataRoot, node: process.env.DSH_HA_NODE || 'pc', deployment: process.env.DSH_HA_DEPLOYMENT, appId: acct, now: now() }) }
      catch { ctx.stop('chat-feed:no-authority'); return }
      const key = convKey(ctx)
      const mk = acct + '|' + key + '|' + String(m.messageId)
      const t = now()
      const prevSeen = seen.get(mk)
      if (prevSeen && prevSeen > t - 10 * 60_000) { ctx.stop('chat-feed:duplicate'); return }
      const last = cooldown.get(acct + '|' + key) || 0
      if (last > 0 && t - last < settings.cooldownMs) { ctx.stop('chat-feed:cooldown'); return }
      let sent = false
      try {
        const receipt = await ctx.bot.sendText(ctx.replyTarget, r.text)
        sent = receipt !== false
      } catch (e) {
        try { logger?.warn?.('chat-feed: 发送失败，未降级模型重复回复') } catch {}
        ctx.stop('chat-feed:send-failed')
        return
      }
      if (!sent) { ctx.stop('chat-feed:send-failed'); return }
      seen.set(mk, t)
      if (seen.size > 2000) { const cutoff = t - 10 * 60_000; for (const [k, v] of seen) if (v < cutoff) seen.delete(k) }
      cooldown.set(acct + '|' + key, t)
      try { ctx.state.chatFeed = { type: r.type, item: r.item, sent: true, at: t } } catch {}
      ctx.stop('chat-feed')
    } catch (e) {
      // 解析/规则/存储异常不得导致重复回复；异常交给既有链路前仅记录，不输出内容
      try { logger?.warn?.('chat-feed middleware error: ' + String(e?.message || e)) } catch {}
      return next()
    }
  }
}

function looksLikeFeed(text) { return /^(?:[\/／]?投喂(?:你)?|喂你|给你)[ ：:]*/u.test(String(text || '').trim()) }

/** 测试/诊断用：规范化去重键，不包含正文。 */
export function feedDedupeKey(account, kind, peer, messageId) { return createHash('sha256').update([account, kind, peer, messageId].join('|')).digest('hex').slice(0, 32) }
