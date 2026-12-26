/**
 * selftest-scenario-share.mjs — 分享网址不能被当成「本地文件路径」
 *
 * 来源：docs/复核样例-v7.mjs 最后两条（C 段）
 *   · 三条分享网址不应被算成本地文件路径  → 实际 ["path",2.4]
 *   · 重复分享域名不代表相同工作目标      → 实际判成 task(4.4)
 *
 * 根因（2026-12-24 定位）：PATH_RE 的盘符分支 `[A-Za-z]:[\\/]` 命中了
 *   `https://` 里的 **`s://`**（s 被当盘符），于是**任何 https 链接**都被
 *   算成本地文件路径，一条 0.8 分，三条 2.4 分，把闲聊推到任务型。
 *
 * 修法：判路径前先剥 URL（分享链接不是本地文件），盘符分支要求独立 token，
 *       文件名分支不再把 .html 当工作文件。
 */
const m = await import(new URL('../dist/features/scenario-detect.js', import.meta.url).href);
const { classifyScenario } = m;

let checks = 0;
let failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  const ok = !!cond;
  if (!ok) failed += 1;
  seen.push((ok ? '  \u2713 ' : '  \u2717 ') + title + (detail ? '  ' + detail : ''));
}

const one = (text) => classifyScenario({ messages: [{ role: 'user', text }] });
const three = (arr) => classifyScenario({ messages: arr.map((text) => ({ role: 'user', text })) });

const SHARES = [
  'https://www.bilibili.com/video/BV1xx411c7mD',
  'https://v.douyin.com/iRNBho6u/',
  'https://b23.tv/abcdefg',
];

// ── C-1 三条分享网址不得算路径 ──
const r1 = three(SHARES);
check('三条分享网址不得被算成本地文件路径', r1.stats.pathMsgs === 0,
  'pathMsgs=' + r1.stats.pathMsgs + ' score=' + r1.score);
check('三条分享网址不得判成任务型', r1.mode !== 'task', 'mode=' + r1.mode + ' score=' + r1.score);

// ── C-2 重复分享同一域名不代表相同工作目标 ──
const r2 = three([
  'https://www.bilibili.com/video/BV1aa',
  'https://www.bilibili.com/video/BV1bb',
  'https://www.bilibili.com/video/BV1cc',
]);
check('重复分享域名不代表相同工作目标', r2.mode !== 'task', 'mode=' + r2.mode + ' score=' + r2.score);

// ── C-3 单条 URL 的各种写法都不得算路径 ──
const urlOnly = [
  'https://www.bilibili.com/video/BV1xx411c7mD?share_source=copy_web',
  'https://example.com/page.html',
  'www.bilibili.com/video/BV1',
  'http://127.0.0.1:8483/dsh-pet-7340/config',
];
for (const u of urlOnly) {
  const r = one(u);
  check('URL 不算路径：' + u.slice(0, 46), r.stats.pathMsgs === 0, 'pathMsgs=' + r.stats.pathMsgs);
}

// ── C-4 真正的本地路径必须照样认出来（不许反向改坏）──
const realPaths = [
  ['Win 绝对路径', 'D:\\qqbot\\dist\\features\\session-rotate.js 报错了'],
  ['相对路径', '看下 dist/features/session-rotate.js 这个文件'],
  ['裸文件名', '改一下 scenario-detect.js'],
  ['盘符前有空格', '打开 D:\\a\\b.txt 看看'],
];
for (const [name, text] of realPaths) {
  const r = one(text);
  check('真路径仍要认出：' + name, r.stats.pathMsgs > 0, 'pathMsgs=' + r.stats.pathMsgs);
}

// ── C-5 路径提取不得把 URL 塞进「文件」清单 ──
const anchors = m.extractTaskAnchors
  ? m.extractTaskAnchors([{ role: 'user', text: 'https://www.bilibili.com/video/BV1xx 这个好看，还有 D:\\qqbot\\a.js 报错' }])
  : null;
if (anchors) {
  const paths = Array.isArray(anchors.paths) ? anchors.paths : [];
  check('锚点里的文件清单不含 URL', !paths.some((p) => /https?:\/\//i.test(String(p))), JSON.stringify(paths));
  check('锚点里的文件清单仍含真路径', paths.some((p) => /a\.js/i.test(String(p))), JSON.stringify(paths));
}

// ── C-6 纯闲聊不得被推成任务型 ──
const r6 = one('今天好累啊，想睡觉');
check('纯闲聊判成 chat', r6.mode === 'chat', 'mode=' + r6.mode + ' score=' + r6.score);

console.log(seen.join('\n'));
console.log('\n\u901a\u8fc7 ' + (checks - failed) + ' \u9879\uff0c\u5931\u8d25 ' + failed + ' \u9879');
process.exitCode = failed ? 1 : 0;
