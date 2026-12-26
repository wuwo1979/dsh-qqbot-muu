/**
 * selftest-ui-contract.mjs — 浮窗数据契约回归（2026-12-14）
 *
 * 之前出过两类“看起来在、实际没有”的问题：
 *   1) 浮窗右上角版本写死成 v1101c4，和包版本无关；
 *   2) llm-status 后端加了 CPU/GPU 温度、功耗，客户端却只渲染显存，白白丢字段。
 * 这里用静态契约测试钉住：版本必须从包读取，硬件字段必须一路传到浮窗。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

console.log('[1] 浮窗右上角版本：不再写死构建号，走 /version');
await ok('settings-host 暴露 /api/qqbot-settings/version，读 package.json', () => {
  const src = read('../settings-host.js');
  assert.match(src, /readPluginVersion/);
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
await ok('sync-plugin-copies 用 installedRoots 发现副本，且不写死发行版目录', () => {
  const src = read('../scripts/sync-plugin-copies.mjs');
  // 语义：副本清单来自 selfupdate-lib.installedRoots()（跨 profile、跨 DSH 家目录、realpath 去重）
  assert.match(src, /installedRoots/);
  // 语义：--check 与写同步同源，不许各维护一份（原来就是两处各自遍历才漂移的）
  assert.match(src, /targetRoots\(PAIRS\)/);
  // 语义：没人指向的残留副本不参与落后判定
  assert.match(src, /linked !== false/);
  // 反向：不许再写死 Desktop 发行版目录名（换 DSH_HOME / ~/.dsh 会直接找不到副本）
  assert.doesNotMatch(src, /['"]dsh-desktop['"]/);
});

console.log('[4] 浮窗聊天页回归');
await ok('图片兜底传的是 URL 字符串，不是 media 对象', () => {
  const src = read('../client/qqbot-settings.js');
  assert.match(src, /var sf = chatStickerFallback\(u\)/);
  assert.equal(/chatStickerFallback\(m,\s*u\)/.test(src), false, '还在把对象传给只接受字符串的兜底函数');
});
await ok('私聊气泡的「群友」/openid 发送者会回落到对端昵称', () => {
  const src = read('../client/qqbot-settings.js');
  assert.match(src, /rawWho === '群友'/);
  assert.match(src, /c2cSelName\(\)/);
});
await ok('回收站「清空」不再是 404 死路由', () => {
  const src = read('../settings-host.js');
  assert.match(src, /'\/api\/qqbot-settings\/stickers\/trash-purge'/);
  assert.match(src, /cleanupTrash\(0\)/);
  assert.equal(existsSync(new URL('../dshqqbot/.qqbot-extensions/hooks/sticker-trash.mjs', import.meta.url)), false, '旧 hook 会抢注同一路由');
});
await ok('私聊消息号 / 群尾部时间头 / #短号昵称 都会被清掉', () => {
  const src = read('../settings-host.js');
  assert.match(src, /RE_MSGNO_HEAD/);
  assert.match(src, /RE_TIME_TAIL/);
  assert.match(src, /function cleanSenderName\(/);
  assert.match(src, /group-members|readGroupMembers/);
});
await ok('聊天页：切目标防旧响应、上滑游标不用 seq=0', () => {
  const src = read('../client/qqbot-settings.js');
  assert.match(src, /state\._chatReq/);
  assert.match(src, /var _firstSeq = 0/);
  assert.match(src, /renderChatList\(mode === 'more' \? keep : null\)/);
  // 2026-12-20 U2-UI：发送链改成"批次"后不再有 onDone 回调（这正是修跨目标误发的关键），
  // 换成等价契约：媒体+文字由一个批次统一执行，且每一步只认批次里的目标。
  assert.match(src, /function chatRunBatch\(/, '发送链必须按批次执行');
  assert.match(src, /function makeChatBatch\(/, '提交时必须冻结批次');
});

console.log(`\n通过 ${pass} 项`);
