// 00-conversation-context.mjs — 自然语言纠正与投喂承接线索（早挂点，早于 local-answer / memory-recall）
// 只改写当前入站上下文；不调用模型、不写长期记忆库。纠正按数据根+渠道+账号+稳定发送者隔离存 .qqbot/user-corrections.json。
import { join } from 'node:path';
import { repoRoot } from '../lib/repo-root.mjs';
import { applyUserCorrections, formatCorrectionBlock } from '../../../dist/features/user-corrections.js';
import { consumeFeedContext, formatFeedContextBlock, invalidateFeedContext } from '../../../dist/features/chat-feed-context.js';
import { isRecallCue, isChangeOfMind } from '../../../dist/features/conversation-control.js';
import { inferExpressionPolicy, saveExpressionPolicy, formatExpressionPolicyBlock } from '../../../dist/features/expression-policy.js';

export const name = 'conversation-context';

function rootOf(ctx) {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  return String(ctx?.dataRoot || (repoRoot() + '/dshqqbot'));
}

export async function onInbound(ctx, next) {
  try {
    const m = ctx?.message || {};
    const text = String(ctx?.text ?? m.content ?? '').trim();
    const senderId = String(m.senderId ?? '').trim();
    const senderIsBot = m.senderIsBot === true;
    const kind = (m.kind === 'group' || m.groupOpenid) ? 'group' : 'c2c';
    const peer = kind === 'group' ? String(m.groupOpenid ?? m.groupId ?? '') : senderId;
    const account = String(ctx?.caps?.appId ?? ctx?.appId ?? m.appId ?? process.env.QQBOT_APP_ID ?? '');
    const channel = String(ctx?.caps?.channel ?? ctx?.channel ?? 'qq');
    const dataRoot = rootOf(ctx);
    if (!senderId || senderIsBot || !text || !dataRoot || !peer) return next();

    if (isRecallCue(text) || isChangeOfMind(text)) {
      invalidateFeedContext({ dataRoot, account, kind, peer, senderId, reason: 'user-recall-change-mind' });
    }

    let block = '';
    const expr = inferExpressionPolicy(text);
    if (Object.keys(expr).length) {
      // 短期策略只在进程内按发送者绑定，不落盘、不合并其他成员策略。
      saveExpressionPolicy({ dataRoot, channel, account, kind, peer, senderId, turnId: String(ctx?.turnTrace?.turn_id || ''), policy: expr, now: Date.now() });
      block += formatExpressionPolicyBlock(expr);
    }
    const r = await applyUserCorrections({ dataRoot, channel, account, senderId, text, now: Date.now() });
    // 只有持久化成功才把它当作长期更正注入；写入失败不在提示词里冒充“已经记住”。
    if (r.persisted === true) block += formatCorrectionBlock(r.state);
    if (!isRecallCue(text)) {
      const feed = consumeFeedContext({ dataRoot, account, kind, peer, senderId, now: Date.now() });
      if (feed) {
        block += formatFeedContextBlock(feed);
        try { ctx.state = ctx.state || {}; ctx.state.chatFeedContext = { type: feed.type, item: feed.item }; } catch { /* ignore */ }
      }
    }
    if (block && typeof ctx.rewrite === 'function') ctx.rewrite({ text: String(ctx.text || '') + block, reason: 'conversation-context' });
    else if (block) ctx.text = String(ctx.text || '') + block;
  } catch { /* 扩展失败不阻塞主链 */ }
  return next();
}
