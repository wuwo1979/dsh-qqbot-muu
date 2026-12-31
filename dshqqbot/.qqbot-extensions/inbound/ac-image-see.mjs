/**
 * ac-image-see.mjs — 进来一张图，先替她看一眼。
 *
 * 她跑的是纯文本模型：宿主把图片放进 ctx.message.attachments 之后，模型侧只看到字面量 `[图片]`。
 * 这个 hook 在送模型之前补一句人话描述（本机 ollama qwen2.5vl:3b，约 10s/张，按图 sha1 缓存 30 天）。
 *
 * 开关（memory-config.json，可选，缺省即启用）：
 *   "vision": { "enabled": true, "model": "qwen2.5vl:3b", "maxPerMin": 3, "timeoutMs": 90000 }
 * 关闭：enabled 写 false。
 *
 * 为什么限流：视觉推理是 10s 级的重活，群里连发九张图会把队列堵住；
 *   所以每 scope 每分钟最多 maxPerMin 张，超出的这一轮就当没看见（不报错、不排队）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { dataRootOf } from '../lib/local-llm.mjs';
// 同 00-vision：静态 import 的 lib 不会跟着 ?v= 换代，按 mtime 拼版本号才能改完就生效（2026-12-17）
const VISION_MTIME = (() => {
  try { return String(Math.round(statSync(fileURLToPath(new URL('../lib/vision.mjs', import.meta.url))).mtimeMs)); }
  catch { return '0'; }
})();
const { describeImage, imageRefsOf } = await import(`../lib/vision.mjs?v=${VISION_MTIME}`);

export const name = 'ac-image-see';

const FALLBACK = { enabled: true, model: 'qwen3-vl:8b', maxPerMin: 3, timeoutMs: 90000, endpoint: 'http://127.0.0.1:11434' };
// 只有“图片”占位才提示没看清；表情包由入站归一成一句人话，不需要看图
const IMG_PLACEHOLDER_RE = /(对方发来一张图片|\[图片\]|\[image\])/i;

function readCfg(root) {
  try {
    const p = join(String(root || '.'), '.qqbot-extensions', 'memory-config.json');
    if (!existsSync(p)) return FALLBACK;
    const j = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const v = j?.vision || {};
    return {
      enabled: v.enabled !== false,
      model: String(v.model || FALLBACK.model),
      maxPerMin: Math.max(1, Math.min(6, Number(v.maxPerMin) || FALLBACK.maxPerMin)),
      // 2026-12-17：00-vision 会带 endpoint，这里原来只传 model 不传 endpoint，
      // 配了自定义端点时两个钩子会跑到**不同地址**上。统一口径：env > memory-config > 默认。
      endpoint: String(process.env.QQBOT_VISION_URL || v.endpoint || FALLBACK.endpoint),
      timeoutMs: Math.max(10000, Number(v.timeoutMs) || FALLBACK.timeoutMs),
    };
  } catch { return FALLBACK; }
}

/** scope → 最近一分钟内的推理时间戳（进程内足够：限流只为挡突发，不必持久化） */
const _usage = new Map();
const USAGE_MAX_SCOPES = 256;

function allowScope(scope, maxPerMin, now = Date.now()) {
  // 长期运行会见过很多群/私聊：定期清掉整分钟没有新图的 scope，并给 Map 一个硬上限。
  if (_usage.size >= USAGE_MAX_SCOPES) {
    for (const [k, arr] of _usage) {
      const last = Array.isArray(arr) && arr.length ? arr[arr.length - 1] : 0;
      if (now - last >= 60000) _usage.delete(k);
    }
    while (_usage.size >= USAGE_MAX_SCOPES * 2) {
      const k = _usage.keys().next().value;
      if (k === undefined) break;
      _usage.delete(k);
    }
  }
  const arr = (_usage.get(scope) || []).filter((t) => now - t < 60000);
  if (arr.length >= maxPerMin) { _usage.set(scope, arr); return false; }
  arr.push(now);
  _usage.set(scope, arr);
  return true;
}

/** 与 aa-memory-recall 完全一致的 scope 口径 */
function scopeOf(ctx) {
  const m = ctx?.message || {};
  if (m.groupOpenid) return 'group:' + m.groupOpenid;
  if (m.senderId) return 'c2c:' + m.senderId;
  return 'default';
}

export async function onInbound(ctx, next) {
  try {
    // 00-vision 已经用统一视觉链路看过并写回描述 → 绝不重复识别（之前一张图跑两次本地模型）
    if (ctx?.state?.visionSeen === true) return next();
    const root = dataRootOf(ctx?.config || ctx?.cfg || {});
    const cfg = readCfg(root);
    if (!cfg.enabled) return next();

    const refs = imageRefsOf(ctx?.message, 2);
    if (refs.length === 0) {
      // 只有占位、没有实体（微信无 svrid / 宿主没给附件）：明确告诉她“没看清”，别编内容
      if (IMG_PLACEHOLDER_RE.test(String(ctx?.text || '')) && typeof ctx.rewrite === 'function') {
        ctx.rewrite({ text: String(ctx.text || '') + '\n[看见]图片没取到，别编内容，直接说没看清。[/看见]' });
      }
      return next();
    }

    // 逐张去重：00-vision 已经处理过的图（成功或失败）不再重复调用；多图消息里只补它没处理过的图。
    const handled = new Set(Array.isArray(ctx?.state?.visionHandled) ? ctx.state.visionHandled : []);
    const pendingRefs = refs.filter((ref) => !handled.has(ref));
    if (pendingRefs.length === 0) return next();

    const scope = scopeOf(ctx);
    if (!allowScope(scope, cfg.maxPerMin)) {
      ctx?.logger?.debug?.('[vision] 本轮图片超过限流，跳过');
      return next();
    }

    const seen = [];
    for (const ref of pendingRefs) {
      const r = await describeImage(root, ref, { model: cfg.model, endpoint: cfg.endpoint, timeoutMs: cfg.timeoutMs });
      if (r.ok && r.text) {
        seen.push(r.text);
        ctx?.logger?.info?.(`[vision] 看懂了（${r.cached ? '缓存' : r.ms + 'ms'}）：${r.text.slice(0, 40)}…`);
      } else {
        ctx?.logger?.debug?.(`[vision] 没看成：${r.error}`);
      }
    }
    if (typeof ctx.rewrite === 'function') {
      if (seen.length > 0) {
        const body = seen.length > 1 ? seen.map((t, i) => `${i + 1}. ${t}`).join(' ') : seen[0];
        ctx.rewrite({ text: String(ctx.text || '') + `\n[看见]${body}[/看见]` });
      } else {
        // 有图但一张都没看成（模型忙/超时）：禁止瞎猜
        ctx.rewrite({ text: String(ctx.text || '') + '\n[看见]图没看清，别编内容。[/看见]' });
      }
    }
  } catch (e) {
    ctx?.logger?.debug?.(`[vision] 失败(已忽略): ${e?.message || e}`);
  }
  return next();
}
