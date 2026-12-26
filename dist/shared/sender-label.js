/**
 * sender-label.js — 给上下文里的发送者显示名加“来源”标注。
 *
 * 群里有多个机器人时，平台会给出 senderIsBot=true。别的机器人的发言不是群友、也不是本实例
 * 自己，必须让模型能看出来；否则上下文里一个叫“小蓝”的机器人很容易被当成自己。
 */
export const OTHER_BOT_PREFIX = '其他机器人:';

export function formatSenderName(name, senderIsBot = false) {
  const s = String(name ?? '');
  if (!senderIsBot) return s;
  return s.startsWith(OTHER_BOT_PREFIX) ? s : `${OTHER_BOT_PREFIX}${s}`;
}

/**
 * 历史行用的发送者标签：比 formatSenderName 多两件事：
 *   1. 本实例自己发的消息用「你」，不再和别的机器人共用「机器人」；
 *   2. 别的机器人带上 senderId 短码，同名机器人也能分开。
 * 当前消息/插话仍走 formatSenderName，避免无谓增加 token。
 */
export function formatHistorySenderName(name, senderId, senderIsBot = false) {
  if (String(senderId ?? '') === 'self') return '你';
  const base = formatSenderName(name, senderIsBot);
  if (!senderIsBot) return base;
  const id = shortSenderId(name, senderId);
  return id ? `${base}#${id}` : base;
}

// ── 短码长度：默认 8 位，撞了才加长 ─────────────────────────────────────────
// 2026-12-23：以前一律取前 8 位，两个 openid 前八位相同时（同一批注册的机器人
//   前缀往往一样）历史里两条发言会渲染成完全相同的标签，模型分不清是谁说的。
// 现在：先出 8 位；同一个名字下已经有别的同长前缀占用，就逐字加长到能分开为止；
//   源 id 本身不够长时用完整 id（此时已无法再加长，只能靠整串区分）。
//   仍保持"默认 8 位"不变，不额外增加正常情况的 token。
//
// 登记表是**进程内、有上限、可容忍误判**的启发式：
//   · 只在真的发生 8 位前缀碰撞时才让后者加长 —— 前者已是历史输出，不改写（历史每轮
//     重新渲染，若反过来给"先出现的那条"加长，就会让已写入上下文的那条标签每轮都变名）；
//   · 用完即弃（上限 2000 条，超出整体清空），最坏情况是退回"8 位可能重复"，
//     不会影响消息内容本身，也不会泄漏任何东西；
//   · 判断只看名字 + id 前缀，不落盘、不出进程。
const SHORT_CODE_LEN = 8;
const SHORT_CODE_MAX_ENTRIES = 2000;
/** key: 名字 → Map<前缀, 完整 id>（只记已经占用的长度，长前缀互相覆盖不影响正确性） */
const shortCodeSeen = new Map();
function idChars(senderId) {
  return String(senderId ?? '').replace(/[^0-9A-Za-z]/g, '');
}
/**
 * 给 senderId 生成"同名字下不撞车"的短码，默认 8 位。
 * @param {string} name 已经带上「其他机器人:」的显示名（用它做命名空间）
 * @param {string|number} senderId 平台给的 id
 * @returns {string} 空串表示 id 里没有可用字符
 */
function shortSenderId(name, senderId) {
  const chars = idChars(senderId);
  if (!chars) return '';
  const ns = String(name ?? '');
  let seen = shortCodeSeen.get(ns);
  if (!seen) {
    if (shortCodeSeen.size >= SHORT_CODE_MAX_ENTRIES) shortCodeSeen.clear();
    seen = new Map();
    shortCodeSeen.set(ns, seen);
  }
  let len = Math.min(SHORT_CODE_LEN, chars.length);
  // 从 8 位起步，撞了就加长；涨到整串长度还撞，说明本来就是同一个 id（或前缀相同到无法区分）
  while (len < chars.length) {
    const prefix = chars.slice(0, len);
    const owner = seen.get(prefix);
    if (owner === undefined || owner === chars) break;
    len++;
  }
  const code = chars.slice(0, len);
  seen.set(code, chars);
  return code;
}
