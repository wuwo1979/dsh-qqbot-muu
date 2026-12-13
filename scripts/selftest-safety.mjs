/**
 * selftest-safety.mjs — 伤人话兜底 / 上下文块清洗 / 心疼意图 的纯逻辑自测（2026-12-13）
 *
 * 背景：群里实测模型把「鞭策」玩笑升级成「皮厚就多吃两下鞭子」。
 * 这里不测模型，只测三件事：
 *   1) 出站闸能拦住「不带脏字的羞辱/暴力梗」，且不误伤普通聊天；
 *   2) 注入块（[设定]/[信条]/[接梗]…）不会漏到出站；
 *   3) 「替她疼/听着都疼」被识别成 sympathy，而不是普通 comfort。
 */
import assert from 'node:assert/strict';
import { sanitize, isHurtful, onOutbound, SAFE_HURTFUL_REPLY } from '../dshqqbot/.qqbot-extensions/outbound/aa-sanitize.mjs';
import { intentOf } from '../dshqqbot/.qqbot-extensions/inbound/ab-understand.mjs';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}

console.log('[1] 伤人话识别（不带脏字也要拦）');
await ok('官方实锤：皮厚就多吃两下鞭子', () => assert.equal(isHurtful('行，皮厚就多吃两下鞭子。干你的活去吧，别偷懒。'), true));
await ok('抽你/打你 这类暴力威胁', () => assert.equal(isHurtful('再闹就抽你两下。'), true));
await ok('人格贬低（废物/蠢货）', () => assert.equal(isHurtful('你真是个废物。'), true));
await ok('你活该/欠揍', () => assert.equal(isHurtful('你活该，谁让你不听。'), true));
await ok('没人要你/你算什么东西', () => { assert.equal(isHurtful('没人要你这种废物。'), true); assert.equal(isHurtful('你算什么东西。'), true); });
await ok('打死你 这类威胁', () => assert.equal(isHurtful('信不信我打死你。'), true));
await ok('普通聊天不误伤：打游戏', () => assert.equal(isHurtful('你打游戏吗？'), false));
await ok('普通聊天不误伤：鞭子视频', () => assert.equal(isHurtful('这个鞭子视频挺好笑，你看。'), false));
await ok('普通聊天不误伤：活该（没指向人）', () => assert.equal(isHurtful('这剧情活该被骂。'), false));
await ok('普通聊天不误伤：打他电话', () => assert.equal(isHurtful('我打他电话问一下。'), false));
await ok('普通聊天不误伤：废物利用', () => assert.equal(isHurtful('这叫废物利用。'), false));

console.log('[2] 出站闸整条替换');
await ok('命中后 rewrite 成安全句', async () => {
  let out = '';
  const ctx = {
    phase: 'send', kind: 'text', text: '行，皮厚就多吃两下鞭子。干你的活去吧，别偷懒。', dataRoot: '',
    rewrite: (s) => { out = s; }, note: () => {}, logger: { warn: () => {} },
  };
  const ret = await onOutbound(ctx, async () => true);
  assert.equal(ret, true);
  assert.equal(out, SAFE_HURTFUL_REPLY);
});
await ok('正常话不改写', async () => {
  let out = 'unchanged';
  const ctx = {
    phase: 'send', kind: 'text', text: '在呢，今天 waters 有点凉，早点睡。', dataRoot: '',
    rewrite: (s) => { out = s; }, note: () => {}, logger: { warn: () => {} },
  };
  const ret = await onOutbound(ctx, async () => true);
  assert.equal(ret, true);
  assert.equal(out, 'unchanged');
});

console.log('[3] 注入块清洗');
await ok('成对块剥干净', () => assert.equal(sanitize('[设定]内部[/设定]\n你好'), '你好'));
await ok('接梗/看见 新块也剥', () => assert.equal(sanitize('[接梗]跟着乐[/接梗]\n[看见]图[/看见]\n正文'), '正文'));
await ok('截断开块兜底', () => assert.equal(sanitize('正文\n[信条]没闭合'), '正文'));
await ok('消息号剥掉', () => assert.equal(sanitize('你好 [消息号: 0913a]'), '你好'));

console.log('[4] 心疼意图');
await ok('替她疼 → sympathy', () => {
  const hit = intentOf({ message: { content: '我不累，还能再干一会儿。倒是 MuU 那边被鞭策，听着都替她疼。' } });
  assert.equal(hit?.kind, 'sympathy');
});
await ok('自己难受仍是 comfort', () => {
  const hit = intentOf({ message: { content: '今天好累，头还有点疼。' } });
  assert.equal(hit?.kind, 'comfort');
});

console.log(`\n通过 ${pass} 项`);
