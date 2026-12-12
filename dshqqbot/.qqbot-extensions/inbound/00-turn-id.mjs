/**
 * 00-turn-id.mjs — 给每个用户 Turn 打上可追溯的身份（阶段 0.1）
 *
 * 为什么需要：一个 Turn 里可能发生"云端回答 + 本地被唤醒 + 旁路摘要"三件事，
 * 没有统一 id 时只能靠时间猜。这里在钩子链最前面生成一次，后续所有
 * 本地调用（local_llm_execute / 旁路摘要 / 出图）都拿这一份 id 写 trace，
 * 于是「这次本地推理是谁让我跑的」永远查得到。
 *
 * 纪律：只写 ctx 和 trace 文件，任何异常都吞掉（不能因为打标失败挡住消息）。
 */
import { newId, trace } from '../lib/local-exec.mjs';

export const name = 'turn-id';

function scopeOf(ctx) {
  try {
    const m = ctx?.message;
    const gid = String(m?.groupOpenid ?? '');
    if (gid) return 'group:' + gid;
    const sid = String(m?.senderId ?? '');
    if (sid) return 'c2c:' + sid;
  } catch { /* ignore */ }
  try {
    const s = String(ctx?.scope ?? '');
    const peer = String(ctx?.peerId || ctx?.targetId || '');
    if (s && peer) return `${s}:${peer}`;
    return s;
  } catch {
    return '';
  }
}

export async function onInbound(ctx, next) {
  try {
    const conversationId = scopeOf(ctx) || 'unknown';
    const turnId = newId('turn');
    const requestId = newId('req');
    const meta = {
      turn_id: turnId,
      request_id: requestId,
      conversation_id: conversationId,
      task_source: 'qq-inbound',
      started_at: Date.now(),
    };
    try { ctx.turnTrace = meta; } catch { /* ctx 不可写就只写 trace */ }
    trace({ event: 'turn_start', ...meta, text_chars: String(ctx?.text || '').length });
  } catch { /* 打标失败不影响消息 */ }
  return next();
}

export default { name, onInbound };
