/**
 * selftest-ui-contract.mjs — 浮窗数据契约回归（2026-12-14）
 *
 * 之前出过两类“看起来在、实际没有”的问题：
 *   1) 浮窗右上角版本写死成 v1101c4，和包版本无关；
 *   2) llm-status 后端加了 CPU/GPU 温度、功耗，客户端却只渲染显存，白白丢字段。
 * 这里用静态契约测试钉住：版本必须从包读取，硬件字段必须一路传到浮窗。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

console.log('[1] 浮窗右上角版本：不再写死构建号，走 /version');
await ok('settings-host 暴露 /api/qqbot-settings/version，读 package.json', () => {
  const src = read('../settings-host.js');
  assert.match(src, /PLUGIN_VERSION/);
  assert.match(src, /'\/api\/qqbot-settings\/version'/);
  assert.match(src, /package\.json/);
});
await ok('浮窗 header 显示 state.pluginVersion，不再出现 v1101c4', () => {
  const src = read('../client/qqbot-settings.js');
  assert.equal(src.includes('v1101c4'), false, '还残留硬编码版本 v1101c4');
  assert.match(src, /state\.pluginVersion/);
  assert.match(src, /api\('version'\)/);
});
await ok('/bot-help 版本读 PLUGIN_VERSION，不再写 v0.1.0', () => {
  const src = read('../dist/commands/help.js');
  assert.match(src, /PLUGIN_VERSION/);
  assert.equal(src.includes('v0.1.0'), false);
});

console.log('[2] 本地模型硬件状态：后端字段到浮窗一路接通');
await ok('llm-panel 提供 CPU/GPU 温度、GPU 功耗与总功耗', () => {
  const src = read('../dshqqbot/.qqbot-extensions/hooks/llm-panel.mjs');
  assert.match(src, /function cpuInfo\(/);
  assert.match(src, /powerW/);
  assert.match(src, /tempC/);
  assert.match(src, /totalPowerW/);
});
await ok('浮窗渲染 CPU/GPU 温度、GPU 功耗/利用率、整机功耗', () => {
  const src = read('../client/qqbot-settings.js');
  assert.match(src, /_cpu\.tempC/);
  assert.match(src, /_gpu\.tempC/);
  assert.match(src, /_gpu\.powerW/);
  assert.match(src, /_gpu\.utilPct/);
  assert.match(src, /整机功耗/);
});

console.log('[3] 安装副本：同步所有 profile，不只软链指向的那一份');
await ok('sync-plugin-copies 遍历 .pnpm 全部副本且不只按 realpath 返回', () => {
  const src = read('../scripts/sync-plugin-copies.mjs');
  assert.match(src, /for \(const hit of readdirSync\(pnpm\)/);
  assert.match(src, /return \[\.\.\.new Set\(out/);
});

console.log(`\n通过 ${pass} 项`);
