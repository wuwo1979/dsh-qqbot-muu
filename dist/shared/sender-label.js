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
  const id = String(senderId ?? '').replace(/[^0-9A-Za-z]/g, '').slice(0, 8);
  return id ? `${base}#${id}` : base;
}
