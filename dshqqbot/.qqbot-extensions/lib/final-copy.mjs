// 统一最终稿审查（执行书 v14 P0-C）。
// 内容审查与身份审查共用一份最终稿：文字、语音、字幕、重试与历史记录都消费这里返回的 text。
// 审查异常走安全降级，不回退为原文直发；日志只记规则号、动作、渠道与脱敏关联标识。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitize, isHurtful, SAFE_HURTFUL_REPLY } from '../outbound/aa-sanitize.mjs';
import { reviewRelationships } from './relationship-review.mjs';
import { loadUserCorrectionState, applyNicknameGuard } from '../../../dist/features/user-corrections.js';

function disabledRulesOf(ctx) {
  if (ctx.disabledRules instanceof Set) return ctx.disabledRules;
  if (ctx.dataRoot) {
    try {
      const j = JSON.parse(readFileSync(join(ctx.dataRoot, '.qqbot', 'relationship-review.json'), 'utf8'));
      if (Array.isArray(j.disabled)) return new Set(j.disabled);
    } catch { /* 损坏回默认全开 */ }
  }
  return new Set();
}

const maskRef = (v) => {
  const s = String(v ?? '');
  if (!s) return '-';
  return s.length >= 8 ? s.slice(0, 4) + '…' + s.slice(-4) : '***';
};
const channelOf = (ctx) => String(ctx?.channel || ctx?.kind || 'unknown').slice(0, 24).replace(/[^a-zA-Z0-9_-]/g, '');

export function reviewFinalCopy(text, ctx = {}) {
  const before = String(text ?? '');
  if (!before) return { text: before, changed: false, rules: [], blocked: false };
  let after, rules = [], hurtful = false;
  try {
    after = sanitize(before);
    if (after) {
      try {
        const t = ctx?.target || {};
        const kind = (t.scope === 'group' || t.kind === 'group') ? 'group' : 'c2c';
        const senderId = kind === 'c2c'
          ? String(t.requester ?? t.senderId ?? t.targetId ?? t.peerId ?? '')
          : String(t.requester ?? t.senderId ?? '');
        const account = String(t.appId ?? ctx?.account ?? ctx?.appId ?? process.env.QQBOT_APP_ID ?? '');
        const channel = String(t.channel ?? ctx?.channel ?? 'qq');
        if (ctx?.dataRoot && senderId && account) {
          const st = loadUserCorrectionState({ dataRoot: ctx.dataRoot, channel, account, senderId });
          const guarded = applyNicknameGuard(after, st);
          if (guarded.changed) { after = guarded.text; rules.push(...guarded.rules); }
        }
      } catch { /* 昵称复核失败不影响其它最终稿审查 */ }
    }
    if (after && isHurtful(after)) {
      hurtful = true;
      after = SAFE_HURTFUL_REPLY;
    }
    const rel = reviewRelationships(after, disabledRulesOf(ctx));
    if (!rel.text || !rel.text.trim())
      return { text: '（暂时无法完成回复，请稍后再试）', changed: true, rules: rel.rules || [], blocked: true, degraded: true };
    after = rel.text;
    rules = [...rules, ...(rel.rules || [])];
  } catch {
    // 审查异常安全降级：不把未审原文放行，也不伪装成「……」正常回复。
    return { text: '（暂时无法完成回复，请稍后再试）', changed: true, rules: [], blocked: true, degraded: true };
  }
  if (after !== before) {
    try {
      const ch = channelOf(ctx), ref = maskRef(ctx.target || ctx.targetId || ctx.peerId);
      if (hurtful) ctx.logger?.warn?.(`[final-copy] content action=neutralize channel=${ch} ref=${ref}`);
      for (const rule of rules)
        ctx.logger?.warn?.(`[final-copy] ${rule} action=neutralize channel=${ch} ref=${ref}`);
    } catch { /* 日志失败不影响发送 */ }
  }
  return { text: after, changed: after !== before, rules, hurtful, blocked: !after.trim() };
}

/**
 * 流式安全边界缓冲：按完整语义边界（句号/叹号/问号/分号/换行，且不在引号内）释放，
 * 释放前先过 reviewFinalCopy；绝不让危险半句先输出再回滚。
 * 语音、字幕与最终文本消费同一份已审输出。
 */
export class StreamingReviewBuffer {
  constructor(ctx = {}, emit) {
    this.ctx = ctx;
    this.emit = emit;
    this.pending = '';
    this.final = '';
    this.rules = new Set();
  }
  append(chunk) {
    this.pending += String(chunk ?? '');
    let cut = -1, quote = false;
    const closeOf = { '「': '」', '『': '』', '“': '”', '‘': '’', '《': '》', '"': '"', "'": "'" };
    for (let i = 0; i < this.pending.length; i++) {
      const c = this.pending[i];
      if (quote) { if (c === this.quoteClose) quote = false; continue; }
      if (closeOf[c]) { quote = true; this.quoteClose = closeOf[c]; continue; }
      if (/[。！？!?；;]/.test(c)) cut = i + 1;
    }
    if (cut < 0) return [];
    const ready = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return this._flush(ready);
  }
  _flush(piece) {
    const r = reviewFinalCopy(piece, this.ctx);
    for (const rule of r.rules) this.rules.add(rule);
    this.final += r.text;
    if (r.text) this.emit?.(r.text);
    return [r.text];
  }
  finish() {
    const out = this.pending ? this._flush(this.pending) : [];
    this.pending = '';
    return { text: this.final, emitted: out, rules: [...this.rules] };
  }
}
