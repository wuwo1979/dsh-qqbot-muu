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

export async function onInbound(ctx, next) {
  try {
    let cfg = loadConfig(dataRootOf({}));
    cfg = loadConfig(dataRootOf(cfg));
    if (cfg?.visionBridge === false) return next();
    const root = String(cfg?.dataRoot || dataRootOf(cfg));
    const refs = imageRefsOf(ctx?.message, 2);
    if (!refs.length) return next();

    const mv = readMemoryVision(root);
    const model = String(mv.model || cfg.visionModel || DEFAULT_MODEL);
    const endpoint = String(process.env.QQBOT_VISION_URL || cfg.visionEndpoint || mv.endpoint || DEFAULT_ENDPOINT);
    const timeoutMs = Math.max(10000, Number(mv.timeoutMs || cfg.visionTimeoutMs || 45000));
    const desc = [];
    for (const ref of refs) {
      const r = await describeImage(root, ref, { model, endpoint, timeoutMs });
      if (r.ok && r.text) {
        desc.push(r.text);
        ctx?.logger?.info?.(`[vision] 已识图（${r.cached ? '缓存' : r.ms + 'ms'}）：${r.text.slice(0, 40)}…`);
      } else {
        ctx?.logger?.debug?.(`[vision] 没看成：${r.error}`);
      }
    }
    if (desc.length) {
      const text = desc.join('；');
      const block = `[看见]${text}[/看见]`;
      try {
        const state = ctx.state || (ctx.state = {});
        state.visionText = text;
        state.visionSeen = true;
      } catch { /* state 只读时忽略 */ }
      try {
        if (typeof ctx.rewrite === 'function') ctx.rewrite({ text: String(ctx.text || '') + '\n' + block });
        else ctx.text = String(ctx.text || '') + '\n' + block;
      } catch { /* 写回失败也不阻断后续 */ }
    }
  } catch (e) {
    ctx?.logger?.debug?.('[vision] 跳过：' + (e instanceof Error ? e.message : String(e)));
  }
  return next();
}
