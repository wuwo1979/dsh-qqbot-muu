/**
 * selftest-chat-parse.mjs — 浮窗聊天解析回归（2026-12-19）
 *
 * 直接从 settings-host.js 抽真实函数来跑：群历史编号行、#短号 nitag、
 * （群友近况…）说明行、尾部时间头、私聊 [消息号: …] 前缀。
 * 不连 QQ、不读真实聊天数据。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}

const src = readFileSync(new URL('../settings-host.js', import.meta.url), 'utf8');
function sliceLines(aMarker, bMarker) {
  const a = src.indexOf(aMarker);
  const b = src.indexOf(bMarker, a);
  if (a < 0 || b < 0) throw new Error('marker not found: ' + aMarker);
  return src.slice(a, b);
}
function grabFn(name) {
  const a = src.indexOf('  function ' + name + '(');
  if (a < 0) throw new Error('function not found: ' + name);
  // 2026-12-19 修：原来写死 '\n  }\n' 查找函数结尾，但 settings-host.js 是 CRLF（\r\n），
  // b 恒为 -1 → slice 出空串 → 三个函数全抓不到 → 自测假失败。用正则锚点，自动兼容两种换行。
  const m = src.slice(a).match(/\r?\n {2}\}/);
  if (!m) throw new Error('function end not found: ' + name);
  return src.slice(a, a + m.index + m[0].length);
}
const consts = sliceLines('  const RE_TIME_HEAD =', '  function chatPeelTimeHead');
const api = new Function(`
${consts}
${grabFn('cleanSenderName')}
${grabFn('chatPeelTimeHead')}
${grabFn('chatSplitHistoryBlock')}
return { chatSplitHistoryBlock, chatPeelTimeHead, cleanSenderName };
`)();

ok('发送者标签：去掉 #短号 和 (openid)', () => {
  assert.equal(api.cleanSenderName('小明 #a1b2c'), '小明');
  assert.equal(api.cleanSenderName('小红 (0123456789ABCDEF0123456789ABCDEF) #c3d4e'), '小红');
  assert.equal(api.cleanSenderName('老格式 (0123456789ABCDEF0123456789ABCDEF)'), '老格式');
});

ok('历史打包：编号行 + 群友近况说明 + 当前消息各归各的气泡', () => {
  const body = [
    '[历史]',
    '（群友近况 2 条，逐条独立）',
    '1. [小明 #a1b2c] 在吗',
    '2. [小红 (0123456789ABCDEF0123456789ABCDEF) #c3d4e] 在',
    '[/历史]',
    '[当前]',
    '[小明 #a1b2c] 帮我看下',
    '[2026-12-19 周六 07:37]',
  ].join('\n');
  const parts = api.chatSplitHistoryBlock(body);
  assert.deepEqual(parts.map((p) => p.sender), ['小明', '小红', '小明']);
  assert.deepEqual(parts.map((p) => p.text), ['在吗', '在', '帮我看下']);
});

ok('老格式历史（无编号）仍然能拆', () => {
  const parts = api.chatSplitHistoryBlock('[历史]\n[甲] 旧一\n[乙] 旧二\n[/历史]\n[当前]\n[丙] 新');
  assert.deepEqual(parts.map((p) => p.sender), ['甲', '乙', '丙']);
});

ok('私聊 [消息号] / 群尾部时间头会被剥掉', () => {
  assert.equal(api.chatPeelTimeHead('[消息号: 0913a]\n你好'), '你好');
  assert.equal(api.chatPeelTimeHead('[引]被引用[/引][消息号: 0913a]\n你好'), '[引]被引用[/引]\n你好');
  assert.equal(api.chatPeelTimeHead('你好\n[2026-12-19 周六 07:37]'), '你好');
});

console.log(`\n通过 ${pass} 项`);
