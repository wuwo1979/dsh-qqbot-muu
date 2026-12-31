/**
 * 00-vision.mjs — 图片先"看"再答：本地视觉模型把图转成一句话，喂给后面的链路
 *
 * 2026-12-14 收敛：统一走 lib/vision.mjs（缓存 / 引用图 / 表情包 / 最大上下文重试），
 * 不再自己拼一套 Ollama 请求；并且用 ctx.rewrite 把 [看见] 块写回，保证本地代答和
 * 云端都能看到。ac-image-see.mjs 看到 visionSeen 后会跳过，避免同一张图识别两次。
 *
 * 只读、离线：图片只发到本机视觉端点，不写长期缓存（缓存由 vision.mjs 管）。
 * 配置：local-llm-config.json 里 `visionBridge: false` 可整关；`visionModel` /
 *       `visionEndpoint` 可换模型和端点。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { dataRootOf, loadConfig } from '../lib/local-llm.mjs';
// 2026-12-17：入站扩展自身会被宿主加 ?v=<mtime> 重新 import，但它**静态 import 的 lib 不会**，
//   于是改了 lib/vision.mjs 也不生效（这次视觉修复就卡在这）。
//   做法：按 lib 的 mtime 拼 ?v=，lib 一改就是新 URL → 必然拿到新代码，不用手动改版本号。
const VISION_MTIME = (() => {
  try { return String(Math.round(statSync(fileURLToPath(new URL('../lib/vision.mjs', import.meta.url))).mtimeMs)); }
  catch { return '0'; }
})();
const { describeImage, imageRefsOf } = await import(`../lib/vision.mjs?v=${VISION_MTIME}`);

export const name = 'vision-bridge';

const DEFAULT_MODEL = 'qwen3-vl:8b';
const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434';

function readMemoryVision(root) {
  try {
    const p = join(String(root || '.'), '.qqbot-extensions', 'memory-config.json');
    if (!existsSync(p)) return {};
    const j = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    return j?.vision && typeof j.vision === 'object' ? j.vision : {};
  } catch {
    return {};
  }
}

// 按 Bot 根隔离的后台并发闸门与每分钟限额，避免刷图时并发打满视觉模型/拖慢收件与续租。
const visionLanes = new Map();
const visionRates = new Map();
function visionRootOf(ctx) {
  const explicit = ctx?.config?.dataRoot || process.env.QQBOT_ROOT || '';
  if (explicit) return String(explicit);
  const c0 = loadConfig(dataRootOf({}));
  return String(c0?.dataRoot || dataRootOf(c0));
}
function visionRateAllow(root, maxPerMin) {
  const limit = Math.max(1, Number(maxPerMin) || 6);
  const now = Date.now();
  const list = (visionRates.get(root) || []).filter((t) => now - t < 60000);
  if (list.length >= limit) { visionRates.set(root, list); return false; }
  list.push(now);
  visionRates.set(root, list);
  return true;
}
function withVisionLane(root, fn) {
  const prev = visionLanes.get(root) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  visionLanes.set(root, tail);
  tail.then(() => { if (visionLanes.get(root) === tail) visionLanes.delete(root); });
  return run;
}

export async function onInbound(ctx, next) {
  try {
    const root = visionRootOf(ctx);
    // 每次按当前 Bot 根读取开关与端点；关闭侧不读图、不请求、不写状态。
    const cfg = loadConfig(root);
    if (!cfg || cfg?.visionBridge === false) return next();
    const refs = imageRefsOf(ctx?.message, 2);
    if (!refs.length) return next();

    const mv = readMemoryVision(root);
    if (mv.enabled === false) return next();
    const model = String(mv.model || cfg.visionModel || DEFAULT_MODEL);
    const endpoint = String(process.env.QQBOT_VISION_URL || cfg.visionEndpoint || mv.endpoint || DEFAULT_ENDPOINT);
    const timeoutMs = Math.max(10000, Number(mv.timeoutMs || cfg.visionTimeoutMs || 45000));
    if (!visionRateAllow(root, mv.maxPerMin)) return next();
    const desc = [];
    const handled = [];
    const results = {};
    for (const ref of refs) {
      const r = await withVisionLane(root, () => describeImage(root, ref, { model, endpoint, timeoutMs }));
      handled.push(ref);
      if (r.ok && r.text) {
        results[ref] = { ok: true, text: r.text };
        desc.push(r.text);
        ctx?.logger?.info?.(`[vision] 已识图（${r.cached ? '缓存' : r.ms + 'ms'}）：${r.text.slice(0, 40)}…`);
      } else {
        results[ref] = { ok: false, error: String(r.error || '未识别') };
        ctx?.logger?.debug?.(`[vision] 没看成：${r.error}`);
      }
    }
    if (handled.length) {
      try {
        const state = ctx.state || (ctx.state = {});
        const prevHandled = Array.isArray(state.visionHandled) ? state.visionHandled : [];
        state.visionHandled = Array.from(new Set([...prevHandled, ...handled]));
        state.visionResults = { ...(state.visionResults && typeof state.visionResults === 'object' ? state.visionResults : {}), ...results };
        state.visionText = desc.join('；');
        // 逐张记录结果：一条多图消息里一张成功一张失败时，不能把整条标成“都看过了”。
        state.visionSeen = refs.every((ref) => results[ref] && results[ref].ok === true);
      } catch { /* state 只读时忽略 */ }
    }
    if (desc.length) {
      const text = desc.join('；');
      const block = `[看见]${text}[/看见]`;
      try {
        if (typeof ctx.rewrite === 'function') ctx.rewrite({ text: String(ctx.text || '') + '\n' + block });
        else ctx.text = String(ctx.text || '') + '\n' + block;
      } catch { /* 写回失败也不阻断后续 */ }
    } else if (handled.length) {
      // 一张都没看成（模型忙/超时/退避中）：明确“没看清”，别让模型瞎猜；后续由失败退避避免每次重试。
      try {
        if (typeof ctx.rewrite === 'function') ctx.rewrite({ text: String(ctx.text || '') + '\n[看见]图没看清，别编内容。[/看见]' });
        else ctx.text = String(ctx.text || '') + '\n[看见]图没看清，别编内容。[/看见]';
      } catch { /* ignore */ }
    }
  } catch (e) {
    ctx?.logger?.debug?.('[vision] 跳过：' + (e instanceof Error ? e.message : String(e)));
  }
  return next();
}
