// 00-conversation-context.mjs — 自然语言纠正与投喂承接线索（早挂点，早于 local-answer / memory-recall）
// 只改写当前入站上下文；不调用模型、不写长期记忆库。纠正按账号+稳定发送者隔离存 .qqbot/user-corrections.json。
import { join } from 'node:path';
import { repoRoot } from '../lib/repo-root.mjs';
import { scopeOfMessage } from '../lib/scope-util.mjs';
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
    const dataRoot = rootOf(ctx);
    if (!senderId || senderIsBot || !text || !dataRoot) return next();

    if (isRecallCue(text) || isChangeOfMind(text)) {
      invalidateFeedContext({ dataRoot, account, kind, peer, senderId, reason: 'user-recall-change-mind' });
    }

    let block = '';
    const expr = inferExpressionPolicy(text);
    if (Object.keys(expr).length) {
      saveExpressionPolicy({ dataRoot, account, kind, peer, policy: expr, now: Date.now() });
      block += formatExpressionPolicyBlock(expr);
    }
    if (!senderIsBot) {
      const r = applyUserCorrections({ dataRoot, account, senderId, text, now: Date.now() });
      block += formatCorrectionBlock(r.state);
    }
    if (!isRecallCue(text)) {
      const feed = consumeFeedContext({ dataRoot, account, kind, peer, senderId, now: Date.now() });
      if (feed) block += formatFeedContextBlock(feed);
      if (feed) {
        try { ctx.state = ctx.state || {}; ctx.state.chatFeedContext = { type: feed.type, item: feed.item }; } catch { /* ignore */ }
      }
    }
    if (block && typeof ctx.rewrite === 'function') ctx.rewrite({ text: String(ctx.text || '') + block, reason: 'conversation-context' });
    else if (block) ctx.text = String(ctx.text || '') + block;
  } catch { /* 扩展失败不阻塞主链 */ }
  return next();
}
