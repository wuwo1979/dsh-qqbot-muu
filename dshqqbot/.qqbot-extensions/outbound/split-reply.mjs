// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * split-reply.mjs —— 把一整段回复拆成 2~3 条短消息连发（「活人感」最有效的一招）
 *
 * 为什么：
 *   真人聊天不是一个白框里说完三句话，而是「欸」「哈哈哈哈」「你认真的吗」连着发。
 *   QQ 群里一次长回复 vs 两三条短句，观感差别极大 —— 这是 Neuro 系腔调的物理来源。
 *
 * 做法（出站扩展，phase='send'）：
 *   1. 只在**最后一块**文本上动作（isLastChunk !== false），避免把流式片段拆碎；
 *   2. 带媒体/图片/引用/注入块的回复一概不拆（拆了会破坏语法）；
 *   3. 按句末标点切，过长再按逗号切，最多 maxBubbles 条；
 *   4. `ctx.rewrite` 把第一条留作正文，`await next()` 发正文，然后隔 gapMs 用 `ctx.send` 补发余下。
 *
 * 安全：任何异常都只记日志，绝不吞消息（最坏情况就是原样一条发出去）。
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { repoRoot } from '../lib/repo-root.mjs'
import { loadExpressionPolicy } from '../../../dist/features/expression-policy.js'

function activePolicy(ctx) {
  try {
    const t = ctx?.target || {};
    const kind = (t.scope === 'group' || t.kind === 'group') ? 'group' : 'c2c';
    const peer = String(t.peerId ?? t.targetId ?? t.groupOpenid ?? t.id ?? '');
    const senderId = kind === 'c2c'
      ? String(t.requester ?? t.senderId ?? t.targetId ?? t.peerId ?? '')
      : String(t.requester ?? t.senderId ?? '');
    const account = String(t.appId ?? ctx?.account ?? ctx?.appId ?? process.env.QQBOT_APP_ID ?? '');
    const channel = String(t.channel ?? ctx?.channel ?? 'qq');
    if (!peer || !senderId || !account) return null;
    return loadExpressionPolicy({ dataRoot: String(ctx?.dataRoot || dataRootOf()), channel, account, kind, peer, senderId });
  } catch { return null; }
}

export const name = 'split-reply';

const DEFAULTS = {
  enabled: true,
  prob: 0.4,          // 每回合有多大概率连发
  maxBubbles: 3,      // 最多几条（含第一条）
  gapMs: 700,         // 条间隔
  minLen: 12,         // 短于此不拆
  maxLen: 80,         // 长于此不拆（长回答拆开像刷屏）
};

function dataRootOf() {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  try {
    const p = join(process.cwd(), 'dshqqbot', 'alive-config.json');
    if (existsSync(p)) return join(process.cwd(), 'dshqqbot');
  } catch { /* 忽略 */ }
  return __repoRoot() + "/dshqqbot";
}

function loadCfg(root) {
  const cfg = { ...DEFAULTS };
  // 2026-12-12 修：主人一直在 `.qqbot-extensions/alive-config.json` 里改参数（prob:0 = 关拆包），
  //   但旧实现只读 `<dataRoot>/alive-config.json` —— 那个文件根本不存在，
  //   ⇒ 永远吃 DEFAULTS(prob 0.4) ⇒ 配置里写着"关"，线上仍按 40% 概率切片，
  //   浮窗显示一句、群里收到两三句，前后矛盾。现在两个位置都认，`.qqbot-extensions` 优先。
  const cands = [
    join(root, '.qqbot-extensions', 'alive-config.json'),
    join(root, 'alive-config.json'),
  ];
  try {
    for (const p of cands) {
      if (!existsSync(p)) continue;
      const raw = JSON.parse(readFileSync(p, 'utf8'));
      for (const k of Object.keys(DEFAULTS)) {
        if (raw[k] !== undefined && raw[k] !== null) cfg[k] = raw[k];
      }
      break;
    }
  } catch { /* 配置坏了用默认 */ }
  return cfg;
}

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 不该拆的正文 */
function skipText(t) {
  if (!t) return true;
  if (/\[MEDIA:/.test(t)) return true;
  if (/!\[[^\]]*\]\(/.test(t)) return true;
  if (/\[rf:/.test(t)) return true;
  if (/https?:\/\//.test(t)) return true;
  if (/\[(记忆|设定|别重复)\]/.test(t)) return true;
  return false;
}

const ENDS = '。！？!?…~～';

/** 切成气泡（保留标点） */
export function splitBubbles(text, max = 3) {
  const raw = String(text || '').replace(/\r/g, '').trim();
  if (!raw) return [];
  // 2026-12-01 主人反馈「语句段落划分有问题」：
  //   旧实现一上来就把换行 `/\\s+/` 压成空格，再按句号硬切，最后 `slice(0, max)` ——
  //   ① 多段排版的回复被拍平成一坨；② 超过 max 条的**后半段直接丢掉**（真的会少半句话）。
  //   所以这里先做「该不该拆」的判定：只要模型用了换行/列表/代码块，就说明它有意分段，
  //   一律原样一条发出，绝不按标点肢解。
  if (/\n/.test(raw)) return [raw];
  if (/```|`[^`\n]+`/.test(raw)) return [raw];
  if (/^\s*(?:[-*+]\s|\d+[.)]\s|>\s)/m.test(raw)) return [raw];
  const t = raw.replace(/[ \t]+/g, ' ').trim();
  if (!t) return [];

  const parts = [];
  let cur = '';
  for (const ch of t) {
    cur += ch;
    if (ENDS.includes(ch)) { parts.push(cur.trim()); cur = ''; }
  }
  if (cur.trim()) parts.push(cur.trim());

  const out = [];
  for (const p of parts) {
    if (p.length > 14) {
      const sub = p.split(/[，,]/).map((s) => s.trim()).filter(Boolean);
      if (sub.length > 1) { out.push(...sub); continue; }
    }
    out.push(p);
  }
  // 把过短的并入上一条（"哈！" 单独发很怪）
  const merged = [];
  for (const s of out) {
    const t2 = s.trim();
    if (!t2) continue;
    if (merged.length && t2.length <= 3 && (merged[merged.length - 1].length + t2.length) <= 24) {
      merged[merged.length - 1] += t2;
    } else merged.push(t2);
  }
  const cap = Math.max(1, max);
  if (merged.length <= cap) return merged;
  // 收口：超出上限的**全部并进最后一条**，一个字都不丢（旧版 slice 会静默截断）
  const head = merged.slice(0, cap - 1);
  head.push(merged.slice(cap - 1).join(''));
  return head;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function onOutbound(ctx, next) {
  try {
    if (!ctx || ctx.phase !== 'send') return next();
    if (ctx.kind && ctx.kind !== 'text') return next();
    if (ctx.isLastChunk === false) return next();

    const text = String(ctx.text || '');
    if (skipText(text)) return next();

    const cfg = loadCfg(dataRootOf());
    if (cfg.enabled === false) return next();
    const policy = activePolicy(ctx);
    if (policy && (policy.brief || policy.noBabyTalk || policy.endConversation || policy.noNewTopic)) return next();
    const len = text.trim().length;
    if (len < num(cfg.minLen, 12) || len > num(cfg.maxLen, 80)) return next();
    if (Math.random() >= num(cfg.prob, 0.4)) return next();

    const parts = splitBubbles(text, num(cfg.maxBubbles, 3));
    if (parts.length < 2 || typeof ctx.rewrite !== 'function') return next();

    // 2026-11-03 修（真机：私聊出现「两条尾句 + 一整条合并原文」）：
    //   `await next()` **不等于**"把正文发出去" —— outbound-buffer 是在整条链跑完后，
    //   才用改写结果去发正文。旧写法在链里 await 补发后两条，导致：
    //     ① 顺序反了：尾巴先到、头（parts[0]）最后才到；
    //     ② 补发 + 700ms 间隔把链拖过 3000ms 硬超时 ⇒ 宿主放弃改写、按**原文**整条再发一遍，
    //        于是"睡饱了…？""说吧，什么事。"后面又跟一条完整的合并原文。
    //   现在只把第一条留给正文，其余丢进 ctx.background 在正文发出之后补发：
    //   链毫秒级返回，永不触碰 3s 超时；失败最多丢尾巴，绝不重复正文。
    ctx.rewrite(parts[0]);
    await next();

    const gap = Math.max(200, Math.min(4000, num(cfg.gapMs, 700)));
    const flush = async () => {
      for (let i = 1; i < parts.length; i += 1) {
        await sleep(gap);
        if (typeof ctx.send !== 'function') return;
        await ctx.send(parts[i]);
      }
      ctx?.logger?.debug?.(`[split] 连发 ${parts.length} 条`);
    };
    if (typeof ctx.background === 'function') {
      // 后台补发：先等正文那一跳走完（gap 已 ≥200ms），再逐条发尾巴
      ctx.background(() => flush().catch((e) => {
        ctx?.logger?.debug?.(`[split] 补发失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
      }));
    } else {
      // 老宿主没有 background：**也不能在链内 await**（2026-12-12 修）。
      //   链内补发 + gapMs 间隔会把出站耗时拖过宿主 3000ms 硬超时 ⇒ 宿主放弃改写、
      //   按原文整条再发一遍 ⇒ 用户看到"两拨、内容不一样"（一片段 + 一整条）。
      //   用 setTimeout 脱离整条链：正文立刻返回，尾巴稍后自己发。
      setTimeout(() => {
        flush().catch((e) => {
          ctx?.logger?.debug?.(`[split] 补发失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
        });
      }, 0);
    }
    return;
  } catch (e) {
    ctx?.logger?.debug?.(`[split] 异常(已忽略): ${e instanceof Error ? e.message : String(e)}`);
    return next();
  }
}
