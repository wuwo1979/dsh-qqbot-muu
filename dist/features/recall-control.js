// 平台撤回事件（若平台投递）→ 取消未完成的同消息回复、清理引用台账与投喂线索。
// 注意：官方 SDK 目前未声明消息撤回/删除的 GatewayEvent；未收到事件时无法确认平台撤回，绝不编造撤回。
import { cancelActiveTurn } from './resource-budget.js';
import { forgetMsgContent } from '../transport/msg-content-cache.js';
import { invalidateFeedContext } from './chat-feed-context.js';

export function extractRecallEvent(data = {}) {
  const d = data && typeof data === 'object' ? data : {};
  const messageId = String(d.message_id ?? d.messageId ?? d.id ?? d.msg_id ?? '').trim();
  const groupOpenid = String(d.group_openid ?? d.groupOpenid ?? d.group_id ?? '').trim();
  const senderId = String(d.author?.id ?? d.author?.member_openid ?? d.sender_id ?? d.senderId ?? d.user_openid ?? '').trim();
  const kind = groupOpenid ? 'group' : 'c2c';
  return { messageId, groupOpenid, senderId, kind };
}

/**
 * 处理一条平台撤回事件。只取消 replyTarget 明确对应该 messageId 的在途回合；找不到匹配时不碰其他会话。
 */
export function handlePlatformRecall({ data, config = {}, dataRoot = '', logger, manager } = {}) {
  const ev = extractRecallEvent(data);
  if (!ev.messageId) return { handled: false, canceled: false, reason: 'no-message-id' };
  const root = String(dataRoot || config?.dataRoot || '');
  let cleaned = 0;
  try { cleaned = root ? forgetMsgContent(root, { messageId: ev.messageId }) : 0; } catch { /* ignore */ }
  const account = String(config?.appId ?? '');
  let record;
  try {
    if (ev.kind === 'group' && ev.groupOpenid && manager?.findByPeer) record = manager.findByPeer('group', ev.groupOpenid);
    else if (ev.senderId && manager?.findByPeer) record = manager.findByPeer('c2c', ev.senderId);
  } catch { record = undefined; }
  let canceled = false;
  if (record) {
    const rt = record.replyTarget || {};
    const ids = [rt.msgId, ...(Array.isArray(rt.originals) ? rt.originals.map(o => o?.msgId ?? o?.messageId) : [])].map(x => String(x ?? ''));
    if (ids.includes(ev.messageId) && record.turnActive === true) {
      try {
        const lease = cancelActiveTurn(record, logger);
        if (!lease && typeof record.agent?.cancel === 'function') record.agent.cancel({ kind: 'user' }, { keepInbox: true });
        canceled = true;
      } catch { /* 取消失败不强行释放 */ }
    }
    if (rt.requester && ev.kind && (ev.kind === 'group' ? ev.groupOpenid : ev.senderId)) {
      try {
        invalidateFeedContext({ dataRoot: root, account, kind: ev.kind, peer: ev.kind === 'group' ? ev.groupOpenid : ev.senderId, senderId: String(rt.requester), reason: 'platform-recall' });
      } catch { /* ignore */ }
    }
  }
  logger?.info?.(`[recall] 平台撤回事件 message=${ev.messageId.slice(0, 8)}… canceled=${canceled} cleaned=${cleaned}`);
  return { handled: true, canceled, cleaned, ...ev };
}
