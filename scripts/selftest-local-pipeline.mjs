/**
 * selftest-local-pipeline.mjs — 本地算力链路契约（2026-12-14）
 *
 * 目标：本地代答 / 图片识别 / 表情包打标都要走本地模型，且不能互相打架。
 * 钉住四件事：
 *   1) 00-vision 统一用 lib/vision.mjs、写回 ctx.rewrite，并标记 visionSeen；
 *   2) ac-image-see 看到 visionSeen 就跳过（不重复识别同一张图）；
 *   3) local-answer 把 visionText 拼进本地输入，并允许视觉消息本地接；
 *   4) sticker-tagger 无外部 CLI 时回落到本机 Ollama 视觉；config 默认开自动打标。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

console.log('[1] 看图：统一视觉链路 + 写回 + 去重标记');
await ok('00-vision 用 describeImage/imageRefsOf 且走 ctx.rewrite', () => {
  const src = read('../dshqqbot/.qqbot-extensions/inbound/00-vision.mjs');
  assert.match(src, /describeImage/);
  assert.match(src, /imageRefsOf/);
  assert.match(src, /ctx\.rewrite/);
  assert.match(src, /visionSeen/);
});
await ok('ac-image-see 在 visionSeen 后跳过（不再识别两次）', () => {
  const src = read('../dshqqbot/.qqbot-extensions/inbound/ac-image-see.mjs');
  assert.match(src, /state\?\.visionSeen/);
});
await ok('vision.mjs 用 /api/chat 且兼容 qwen3-vl 的 content/思考', () => {
  const src = read('../dshqqbot/.qqbot-extensions/lib/vision.mjs');
  assert.match(src, /\/api\/chat/);
  assert.match(src, /message\?\.content/);
  assert.match(src, /think: false/);
});

console.log('[2] 本地代答：图片描述进入本地输入');
await ok('local-answer 把 visionText 拼进 raw，并允许视觉消息本地接', () => {
  const src = read('../dshqqbot/.qqbot-extensions/inbound/local-answer.mjs');
  assert.match(src, /const textOnly = plainText/);
  assert.match(src, /\[看见\]\$\{visionText\}/);
  assert.match(src, /const visionTake/);
  assert.match(src, /visionTake/);
});

console.log('[3] 表情包打标：本地视觉回落 + 默认开');
await ok('sticker-tagger 没有外部 CLI 时调用 localVisionTag', () => {
  const src = read('../dist/features/sticker-tagger.js');
  assert.match(src, /async function localVisionTag/);
  assert.match(src, /\/api\/chat/);
  assert.match(src, /format: 'json'/);
  assert.match(src, /localVisionTag\(localPath/);
});
await ok('config sticker.autoTagEnabled 默认 true（本地打标不花云 token）', () => {
  const src = read('../dist/config.js');
  assert.match(src, /autoTagEnabled: Schema\.boolean\(\)\.default\(true\)/);
  assert.match(src, /autoTagEnabled: true/);
});

console.log(`\n通过 ${pass} 项`);
