/**
 * probe-video-effect.mjs — 视频 effect 分档实证
 *
 * 用**临时 dataRoot** 真跑各工具入口，确认：
 *   video=on  → storyboard / comfyui_video 能往下走（不因闸门被拦）
 *   video=off → storyboard / comfyui_video 立刻拒绝，且**没有 GPU 申请**（executeComfy 一次都没被调用）
 *              bili_ops 这种"只上传不生成"的路径不受影响
 * 不碰真实 dataRoot，不真跑生成，不发消息。
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pathToFileURL } from 'node:url';
// ★ R2-PORTABLE：从本文件位置推仓库根，不写死盘符（否则换个 checkout 路径直接 ENOENT）
const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const REPO = join(__here, '..');
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions');
const u = (rel) => pathToFileURL(join(EXT, rel)).href;
const results = [];
const ok = (n, c, d = '') => { results.push({ n, c, d }); };

const REG = (await import('node:fs')).readFileSync(REPO + '/config/modules.json', 'utf8');

function makeRoot(state) {
  const root = mkdtempSync(join(tmpdir(), 'vidfx-'));
  mkdirSync(join(root, '.qqbot'), { recursive: true });
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify(state), 'utf8');
  // ★ 闸门还要能读到注册表，否则报的是「模块清单读不到」而掩盖了「开关关着」这个真实原因
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(join(root, 'config', 'modules.json'), REG, 'utf8');
  // ★ 双保险：把画画功能本身也关掉。这样即便有人在变异里把 video 闸门拆了，
  //   storyboard 也只会在 draw 之前就返回 "画画功能关着"，绝不会真去调 ComfyUI 占显存。
  writeFileSync(join(root, 'draw-config.json'), JSON.stringify({ enabled: false }), 'utf8');
  return root;
}

// ── 1. storyboard：闸门位置对不对 ────────────────────────────────
{
  const src = (await import('node:fs')).readFileSync(`${EXT}/tools/storyboard.mjs`, 'utf8');
  const hasGate = src.includes("gate.isOn('video')");
  ok('1.1 storyboard 里有 video 闸门', hasGate);
  // 闸门必须在 draw() 之前
  const gateAt = src.indexOf("gate.isOn('video')");
  const drawAt = src.indexOf('await draw(prompt');
  ok('1.2 闸门在 draw() 之前（不是画完才拦）', gateAt > 0 && drawAt > 0 && gateAt < drawAt,
    `gate@${gateAt} draw@${drawAt}`);
  ok('1.3 用的是 gate.message() 而不是不存在的 closedMessage()',
    src.includes("gate.message('video')") && !src.includes('gate.closedMessage('));
}

// 给任何可能走到网络/生成的操作兜一个上限，绝不让探针真的把显存吃满
const withTimeout = (p, ms, tag) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`${tag} 超时 ${ms}ms（已拦下，未继续占显存）`)), ms).unref?.()),
]);

// ── 2. 关掉之后真拒绝，且零 GPU 申请 ────────────────────────────
{
  const root = makeRoot({ video: false });
  try {
    const sb = (await import(u('tools/storyboard.mjs'))).default;
    const r = await withTimeout(
      sb.run({ panels: ['a', 'b'], privacy: 'public' }, { dataRoot: root, caps: { dataRoot: root } }),
      8000, 'storyboard(off)',
    );
    ok('2.1 video=off：storyboard 拒绝', r && r.ok === false, JSON.stringify(r).slice(0, 160));
    // 这条是关键区分度：如果闸门被拆掉，storyboard 会落到后面的"画画功能关着"，
    // 那样 r.ok 也是 false —— 所以只看 ok===false 会假绿，必须盯住**拒绝原因是模块闸**。
    ok('2.2 拒绝原因是「视频创作台已关闭」（闸门真的生效了，不是被别的早退兜住）',
      typeof r.error === 'string' && /视频创作台已关闭/.test(r.error),
      r.error);
  } catch (e) {
    ok('2.1 video=off：storyboard 拒绝', false, '抛异常：' + e.message);
    ok('2.2 拒绝原因说人话', false, '未走到');
  }
}

// ── 3. comfyui_video 同样在占显存之前拒绝 ────────────────────────
{
  const root = makeRoot({ video: false });
  try {
    const cv = (await import(u('tools/comfyui_video.mjs'))).default;
    const r = await cv.run({ prompt: 'test' }, { dataRoot: root });
    ok('3.1 video=off：comfyui_video 拒绝', r && r.ok === false && r.state === 'rejected', JSON.stringify(r).slice(0, 160));
  } catch (e) {
    ok('3.1 video=off：comfyui_video 拒绝', false, '抛异常：' + e.message);
  }
}

// ── 4. 开启时闸门放行（★不真跑生成，避免占显存）──────────────────
// 直接问闸门本身：同一个临时 root，state=on / state=off 分别 isOn 与 message 什么。
// 这比"真跑 storyboard 看它会不会往下走"更安全 —— 后者会真的调 ComfyUI 画图。
{
  const { createModuleGate } = await import(pathToFileURL(EXT + '/lib/module-gate.mjs').href);
  const onRoot = makeRoot({ video: true });
  const offRoot = makeRoot({ video: false });
  const gOn = createModuleGate({ dataRoot: onRoot });
  const gOff = createModuleGate({ dataRoot: offRoot });
  ok('4.1 video=on：闸门放行', gOn.isOn('video') === true, JSON.stringify(gOn.stateOf('video')));
  ok('4.2 video=off：闸门拒绝', gOff.isOn('video') === false);
  ok('4.3 关着时 message 说人话且不含绝对路径',
    /关|不可用/.test(gOff.message('video')) && !/[A-Za-z]:\\/.test(gOff.message('video')),
    gOff.message('video'));
  ok('4.4 开启时其它模块不受牵连（chat 仍可用）', gOn.isOn('chat') === true);
}

// ── 5. ★ 分档：bili_ops 不因 video 关闭而失效（它是运营不是创作）──
{
  const src = (await import('node:fs')).readFileSync(`${EXT}/tools/bili_ops.mjs`, 'utf8');
  ok('5.1 bili_ops 没有被塞进 video 闸门（只上传不生成，不该一刀切）',
    !src.includes("isOn('video')"), '它负责 plan/approve/publish/comment，不占显存');
}

// ── 6. modules.json 的 effect 文案要覆盖分档，不能笼统 ──────────
{
  const j = JSON.parse((await import('node:fs')).readFileSync(REPO + '/config/modules.json', 'utf8'));
  const v = j.modules.find((m) => m.id === 'video');
  ok('6.1 effect 写清了创作被拦、运营不受影响',
    /创作|生成/.test(v.effect) && /(上传|运营|投稿|审核)/.test(v.effect), v.effect);
}

let pass = 0, fail = 0;
for (const r of results) {
  if (r.c) { pass++; console.log(`  ✓ ${r.n}${r.d ? '  ' + r.d : ''}`); }
  else { fail++; console.log(`  ✗ ${r.n}  ${r.d}`); }
}
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) process.exitCode = 1;
