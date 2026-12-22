// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * outbox.mjs —— 语音发件箱兜底投递（出站扩展）
 *
 * 背景（2026-10-23 真机）：第一版只挂 `phase === 'turnEnd'`，结果线上队列里
 * 2 条语音永远没人取 —— **turnEnd 这一跳不可靠**（回合异常结束、会话复用报
 * `ERROR creating session: … already exists` 时根本跑不到 turnEnd）。
 *
 * 现在双保险：
 *   ① `phase === 'send'` 且是本回合最后一块 ⇒ 先 next() 把正文放出去，再补语音；
 *   ② `phase === 'turnEnd'` ⇒ 同样处理（哪跳先跑到哪跳发，drain 是原子的，不会重发）。
 *
 * 正常情况下 `tools/voice.mjs` 已经用 `env.caps.voice()` 当场直发了，
 * 队列里只有"直发失败"的残留 —— 所以这里只做兜底，日志用 warn 级。
 */

import { claim, ack, release, scopeOf } from '../lib/voice-queue.mjs';

import { repoRoot } from '../lib/repo-root.mjs'

export const name = 'outbox';

function dataRootOf(ctx) {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  if (ctx && typeof ctx.dataRoot === 'string' && ctx.dataRoot) return ctx.dataRoot;
  return __repoRoot() + "/dshqqbot";
}

/** 这一跳该不该投递 */
function shouldFlush(ctx) {
  const phase = String(ctx?.phase || '');
  if (phase === 'turnEnd') return true;
  if (phase === 'send') return ctx?.isLastChunk !== false;
  return false;
}

export async function onOutbound(ctx, next) {
  if (!ctx || !shouldFlush(ctx)) return next();

  // ★ 只取**本会话**的待发。拿不到会话身份就一条都不发 ——
  //   宁可漏发（下回合/10 分钟内还有机会），也不能把别处的语音发到当前会话。
  // ★ 2026-12-20 U2-VOICE：改成 claim/ack/release 三段式。
  //   旧版在 `await next()` **之前**就 drain（取出即删），于是：
  //     · next() 抛错 → 正文没发出去，语音也已经被删 → 0 次发送、pending 归零（丢件）
  //     · sendMedia 返回 false 或抛错 → 异常被 catch 吞掉，条目同样早就没了
  //   现在：先打领取标记（不删）→ 正文发出去了再发语音 → 发成功才 ack 删除。
  const scope = scopeOf(ctx);
  let items = [];
  if (scope) {
    try {
      const got = claim(dataRootOf(ctx), scope);
      if (!got.ok) {
        ctx?.logger?.warn?.(`[outbox] 领取失败，本条不补发（避免与队列状态不一致）: ${got.msg || ''}`);
        return next();
      }
      items = got.items;
    } catch (e) {
      ctx?.logger?.warn?.(`[outbox] 领取异常，本条不补发: ${e instanceof Error ? e.message : String(e)}`);
      return next();
    }
  } else {
    ctx?.logger?.warn?.('[outbox] 拿不到会话标识，跳过补发（避免串台）');
  }
  if (!items.length) return next();

  const root = dataRootOf(ctx);
  try {
    await next();
  } catch (e) {
    // ★ 正文这一步就失败了：语音**一条都没发**（确定未发）⇒ 放回队列，下回合还能补
    try { release(root, items); } catch { /* noop */ }
    ctx?.logger?.warn?.(`[outbox] 正文发送失败，${items.length} 条语音放回队列: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  }

  const done = [];
  const failedSafe = [];   // 确定没发出去（sendMedia 返回 false）⇒ 可以放回
  // 抛异常的不进任何列表 ⇒ claim 标记留着 → 到期前别人不会再领 → 不会双发
  for (const it of items) {
    let ok1 = false;
    try {
      const sent = await ctx.sendMedia({ path: it.path, kind: 'voice' });
      if (sent === false) {
        ctx?.logger?.warn?.(`[outbox] 语音补发失败(phase=${ctx?.phase})`);
        failedSafe.push(it);
      } else {
        ok1 = true;
        ctx?.logger?.warn?.(`[outbox] 语音补发 ${it.bytes || 0}B (phase=${ctx?.phase}): ${String(it.text || '').slice(0, 20)}`);
      }
    } catch (e) {
      // ★ 抛异常 ≠ 没发出去。可能已经发到对端、只是回执没回来。
      //   这种情况**不能 release**（会双发），留在队列里等 TTL 到期。
      ctx?.logger?.warn?.(`[outbox] 语音补发异常，状态未知（不重发、留队列等过期）: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (ok1) done.push(it);
    // 多条之间隔一下，别糊成一坨
    if (items.length > 1) await new Promise((r) => setTimeout(r, 500));
  }

  // 只删**确实发成功**的；失败/状态未知的留着（claim 标记到期后自动可再领）
  if (done.length) {
    const r = ack(root, done);
    if (!r.ok) {
      ctx?.logger?.warn?.(`[outbox] 已发送但队列清理失败（下轮可能重发，不丢件）: ${r.msg || ''}`);
    }
  }
  // 明确失败（sendMedia 返回 false，确定没发出去）的放回去
  if (failedSafe.length) {
    try { release(root, failedSafe); } catch { /* noop */ }
  }
}
