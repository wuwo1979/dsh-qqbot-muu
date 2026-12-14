/**
 * selftest-session-continuity.mjs — 「开新会话别换人/别失忆」纯逻辑自测（2026-12-13）
 *
 * 背景：群友反馈「同一个人、同一个群，只是切了个新会话，性格和记忆就像换了个人」。
 * 这里不测模型，只测三件事：
 *   1) 台账能按会话隔离（群/私聊各读各的，绝不串）；
 *   2) 台账返回新→旧，补进历史前反转成旧→新；条数上限 8 生效；
 *   3) 新人格/新历史两条修复还在（源码级兜底：record.agentPreset 优先 + 补历史用台账）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initMsgHistory, appendMsgHistory, readMsgHistory } from '../dist/features/msg-history.js';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}

const root = mkdtempSync(join(tmpdir(), 'qqbot-continuity-'));
initMsgHistory(root);

const G1 = { scope: 'group', peerId: 'groupA' };
const G2 = { scope: 'group', peerId: 'groupB' };
const C1 = { scope: 'c2c', peerId: 'userX' };

console.log('[1] 会话隔离（同一个人换群/换私聊不串）');
await ok('A 群与 B 群各读各的', () => {
  appendMsgHistory(G1.scope, G1.peerId, { id: 'a1', s: 'u1', n: '甲', x: 'A群的秘密' });
  appendMsgHistory(G2.scope, G2.peerId, { id: 'b1', s: 'u2', n: '乙', x: 'B群的秘密' });
  const a = readMsgHistory(G1.scope, G1.peerId);
  const b = readMsgHistory(G2.scope, G2.peerId);
  assert.equal(a.length, 1);
  assert.equal(a[0].x, 'A群的秘密');
  assert.equal(b[0].x, 'B群的秘密');
});
await ok('私聊与群互不污染', () => {
  appendMsgHistory(C1.scope, C1.peerId, { id: 'c1', s: 'u1', n: '甲', x: '私聊的话' });
  const c = readMsgHistory(C1.scope, C1.peerId);
  assert.equal(c.length, 1);
  assert.equal(c[0].x, '私聊的话');
  assert.equal(readMsgHistory(G1.scope, G1.peerId).length, 1);
});

console.log('[2] 补历史：新→旧读、旧→新用、只补最近 8 条');
await ok('读出来是新→旧（最新在第一）', () => {
  const s = { scope: 'group', peerId: 'seq' };
  for (let i = 1; i <= 5; i += 1) appendMsgHistory(s.scope, s.peerId, { id: `m${i}`, s: 'u', n: '甲', x: `第${i}句`, t: Date.now() + i });
  const rows = readMsgHistory(s.scope, s.peerId);
  assert.deepEqual(rows.map((r) => r.id), ['m5', 'm4', 'm3', 'm2', 'm1']);
});
await ok('limit=8 只取最近 8 条，且是最新的那 8 条', () => {
  const s = { scope: 'group', peerId: 'many' };
  for (let i = 1; i <= 20; i += 1) appendMsgHistory(s.scope, s.peerId, { id: `x${i}`, s: 'u', n: '甲', x: `第${i}句`, t: Date.now() + i });
  const rows = readMsgHistory(s.scope, s.peerId, { limit: 8 });
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.map((r) => r.id), ['x20', 'x19', 'x18', 'x17', 'x16', 'x15', 'x14', 'x13']);
});
await ok('reverse 之后是旧→新（历史行的正确顺序）', () => {
  const rows = readMsgHistory('group', 'many', { limit: 3 }).reverse();
  assert.deepEqual(rows.map((r) => r.id), ['x18', 'x19', 'x20']);
});
await ok('空会话返回空数组，不抛错', () => {
  assert.deepEqual(readMsgHistory('group', 'nobody-here'), []);
});
await ok('注入块/工具标记会被剥掉，不进上下文', () => {
  const s = { scope: 'group', peerId: 'dirty' };
  appendMsgHistory(s.scope, s.peerId, {
    id: 'd1', s: 'u', n: '甲',
    x: '真正的话 [信条] 内部提示不要外泄 [/信条] 尾巴',
  });
  const [row] = readMsgHistory(s.scope, s.peerId);
  assert.equal(row.x.includes('信条'), false);
  assert.equal(row.x.includes('真正的话'), true);
});

console.log('[3] 两条修复还在（源码级兜底，防止被别人改回去）');
await ok('新会话沿用人格：优先取 record.agentPreset', () => {
  const src = readFileSync(new URL('../dist/session/session-manager.js', import.meta.url), 'utf8');
  assert.match(src, /record\?\.agentPreset \|\| this\.effectivePreset\(key\)/);
  assert.match(src, /this\.sessions\.get\(key\)\?\.agentPreset \|\| this\.effectivePreset\(key\)/);
});
await ok('新会话补历史：群聊和私聊都从台账补', () => {
  const src = readFileSync(new URL('../dist/transport/inbound.js', import.meta.url), 'utf8');
  assert.match(src, /LEDGER_FILL_MAX = 8/);
  assert.match(src, /history\.length < LEDGER_FILL_MIN/);
  assert.equal(/history\.length === 0 && isGroup/.test(src), false, '旧的「仅群聊且空缓冲」条件应已替换');
});
await ok('新会话补历史：peerId 在函数内声明，使用前不再 ReferenceError', () => {
  const src = readFileSync(new URL('../dist/transport/inbound.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('function assembleAgentBody'));
  assert.ok(fn.length > 0, '找不到 assembleAgentBody');
  const decl = fn.indexOf('const peerId = String(');
  const use = fn.indexOf('if (peerId && history.length < LEDGER_FILL_MIN)');
  assert.ok(decl >= 0, '缺少 assembleAgentBody 内的 peerId 声明（0.1.26 回归就出在这里）');
  assert.ok(use > decl, 'peerId 使用点必须在声明之后');
});

console.log(`\n通过 ${pass} 项`);
rmSync(root, { recursive: true, force: true });
