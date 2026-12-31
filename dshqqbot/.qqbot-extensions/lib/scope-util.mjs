/**
 * scope-util.mjs — 会话作用域的唯一口径（写入端 / 召回端 / 扩展工具共用）
 *
 * 为什么单独抽出来：
 *   记忆是按 scope 分桶的。以前三个地方各写一份判断：
 *     · inbound/aa-memory-recall.mjs  scopeOf(ctx.message)
 *     · outbound/memory-agent.mjs     scopeOfTarget(ctx.target)
 *     · tools/memory.mjs              拿不到 scope，只能写公共收件箱
 *   口径一旦漂移（例如宿主把私聊的 scope 字段从 'c2c' 改成 'friend'，或者
 *   出站只给了 targetId 没给 groupId），同一个人的记忆就会被写到两个桶里，
 *   读的时候又只读一个桶 —— 表现就是"记忆没记住 / 记到别人名下"。
 *   这里只保留一份实现，三个入口都调它。
 *
 * 约定（与 person-link / chatlog 的 scope 形状一致）：
 *   群   group:<群 openid>
 *   私聊 c2c:<对方 openid / wxid>
 */

const GROUP_KINDS = new Set(['group', 'gchat', 'group_chat', 'channel', 'guild', '群聊', '群'])
const C2C_KINDS = new Set(['c2c', 'user', 'private', 'friend', 'direct', 'dm', 'p2p', 'private_chat', '好友', '私聊'])

/** 32 位 openid / wxid / QQ 号这类"长得像 id"的串，不能当人名用 */
export function looksLikeOpenid(s) {
  const t = String(s || '').trim()
  if (!t) return false
  if (/^wxid_[0-9a-zA-Z]+$/.test(t)) return true
  if (/^[0-9A-Fa-f]{16,}$/.test(t)) return true
  return t.length >= 16 && !/[\u4e00-\u9fa5]/.test(t) && /^[A-Za-z0-9_-]+$/.test(t)
}

function firstId(...vals) {
  for (const v of vals) {
    // 宿主有时把 group 字段给成对象（群资料）——只认字符串/数字，
    // 否则 String({}) 会拼出 "group:[object Object]" 这种假 scope。
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/**
 * 入站消息 → scope。
 * 群的判据是"带群标识字段"，而不是只看 groupOpenid 一个字段名：
 * 不同宿主版本会叫 groupOpenid / groupId / group_id / group。
 */
export function scopeOfMessage(m) {
  if (!m || typeof m !== 'object') return ''
  const gid = firstId(m.groupOpenid, m.groupId, m.group_id, m.group)
  const kind = String(m.scopeKind ?? m.chatType ?? m.chat_type ?? '').trim().toLowerCase()
  if (gid || GROUP_KINDS.has(kind)) return gid ? 'group:' + gid : ''
  if (C2C_KINDS.has(kind) || !kind) {
    const sid = firstId(m.senderId, m.sender_id, m.openid, m.userId, m.user_id)
    return sid ? 'c2c:' + sid : ''
  }
  const sid = firstId(m.senderId, m.sender_id, m.openid, m.userId, m.user_id)
  return sid ? 'c2c:' + sid : ''
}

/**
 * 出站 target → scope。
 * ★ 旧实现没认出来的 kind 一律当群（'group:' + peer）：宿主新增一个
 *   'friend'/'dm' 之类的值时，私聊会被整段写成群记忆，这是最隐蔽的串号源。
 *   现在反过来：没有明确群标识就当私聊。
 */
export function scopeOfTarget(t) {
  if (!t || typeof t !== 'object') return ''
  const kindRaw = String(t.scope ?? t.scopeKind ?? t.chatType ?? '').trim()
  // 已带平台命名空间的完整 scope（c2c:<id> / group:<id> / wechat-acct:... / xtc:c2c:<id>）原样保留，
  // 不能被下面的 c2c:<peer> 回落抹掉平台前缀（否则小天才/多微信账号工具会写回 QQ 同数字 scope）。
  if (/^(?:c2c|group|wechat|wechat-acct|xtc):/.test(kindRaw)) return kindRaw
  const peer = firstId(t.peerId, t.targetId, t.target_id, t.openid, t.id)
  if (!peer) return ''
  const kind = kindRaw.toLowerCase()
  if (GROUP_KINDS.has(kind)) return 'group:' + peer
  if (C2C_KINDS.has(kind)) return 'c2c:' + peer
  // kind 缺失/不认识：有群字段才是群，否则按私聊（宁可少一个群，不把私聊写串）
  const gid = firstId(t.groupOpenid, t.groupId, t.group_id)
  return gid ? 'group:' + peer : 'c2c:' + peer
}

/** 消息里的"说话人名字"；拿不到真名就返回空串，绝不能把 openid 写进 subj */
export function subjOfMessage(m) {
  const name = String(m?.senderName ?? m?.sender_name ?? m?.nickname ?? '').trim()
  if (!name || looksLikeOpenid(name) || name === '机器人') return ''
  return name
}

export default { scopeOfMessage, scopeOfTarget, subjOfMessage, looksLikeOpenid }
