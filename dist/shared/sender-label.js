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
