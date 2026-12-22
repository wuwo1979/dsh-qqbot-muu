/**
 * selftest-session-title.mjs — 会话标题（群·群名 / 私聊·昵称）回归测试
 *
 * 覆盖 2026-12-19 修的两处：
 *   1) 私聊昵称能从群成员台账（openid 反查）补出来，不再永远显示 …尾号；
 *   2) 已经存在的旧会话（标题 source=user、格式是我们生成的「… 会话N」）
 *      在新消息进来时会被校正；人手动改的标题保持不动。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { peerDisplayName, nameSession } from '../dist/features/session-title.js';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}

const root = mkdtempSync(join(tmpdir(), 'qqbot-title-'));
mkdirSync(join(root, '.qqbot'), { recursive: true });
mkdirSync(join(root, '表情包'), { recursive: true });

const C2C = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
writeFileSync(join(root, '.qqbot', 'groups.json'), JSON.stringify({ G1: { name: '相亲相爱一家人' } }));
writeFileSync(join(root, '.qqbot', 'session-title-seq.json'), JSON.stringify({ v: 1, peers: { ['c2c:' + C2C]: 2, 'group:G1': 1 } }));
writeFileSync(join(root, '表情包', 'known-chats.jsonl'), JSON.stringify({ ts: 1, scope: 'c2c', id: C2C }) + '\n');
writeFileSync(join(root, '表情包', 'group-members.jsonl'), JSON.stringify({ mid: C2C, name: '测试用户' }) + '\n');

console.log('[1] 昵称解析');
ok('私聊昵称从群成员台账反查', () => {
  assert.equal(peerDisplayName(root, 'c2c', C2C), '测试用户');
});
ok('群名从 groups.json 取', () => {
  assert.equal(peerDisplayName(root, 'group', 'G1'), '相亲相爱一家人');
});
ok('查无此人仍回退尾号', () => {
  assert.equal(peerDisplayName(root, 'c2c', 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF'), '…FFFF');
});

console.log('[2] 会话标题校正策略');
function fakeSvc(title, sourceKind) {
  let cur = title;
  let src = sourceKind;
  return {
    get: () => (cur ? { title: cur, source: { kind: src } } : undefined),
    rename: (_s, t) => { cur = t; src = 'user'; },
    value: () => cur,
  };
}
ok('旧标题「私聊·…尾号 会话1」会补成真昵称，并保留原会话号', () => {
  const svc = fakeSvc('私聊·…AAAA 会话1', 'user');
  nameSession({ ctx: { get: () => svc }, session: {}, dataRoot: root, scope: 'c2c', peerId: C2C, fresh: false });
  assert.equal(svc.value(), '私聊·测试用户 会话1');
});
ok('标题已经正确时不重复 rename', () => {
  const svc = fakeSvc('私聊·测试用户 会话1', 'user');
  const r = nameSession({ ctx: { get: () => svc }, session: {}, dataRoot: root, scope: 'c2c', peerId: C2C, fresh: false });
  assert.equal(r, '');
  assert.equal(svc.value(), '私聊·测试用户 会话1');
});
ok('人手动改的标题（source=user，非本插件格式）不动', () => {
  const svc = fakeSvc('老爹的私聊', 'user');
  nameSession({ ctx: { get: () => svc }, session: {}, dataRoot: root, scope: 'c2c', peerId: C2C, fresh: false });
  assert.equal(svc.value(), '老爹的私聊');
});
ok('宿主自动生成的标题（fallback/provider）会被替换', () => {
  const svc = fakeSvc('自动生成的短句', 'provider');
  nameSession({ ctx: { get: () => svc }, session: {}, dataRoot: root, scope: 'group', peerId: 'G1', fresh: false });
  assert.equal(svc.value(), '群·相亲相爱一家人 会话1');
});
ok('新建会话按 peer 递增序号', () => {
  const svc = fakeSvc('', '');
  const r = nameSession({ ctx: { get: () => svc }, session: {}, dataRoot: root, scope: 'c2c', peerId: C2C, fresh: true });
  assert.equal(r, '私聊·测试用户 会话3');
  const seq = JSON.parse(readFileSync(join(root, '.qqbot', 'session-title-seq.json'), 'utf8'));
  assert.equal(seq.peers['c2c:' + C2C], 3);
});
ok('活会话入口（session-manager）会在 existing 分支校正标题', () => {
  const src = readFileSync(new URL('../dist/session/session-manager.js', import.meta.url), 'utf8');
  const start = src.indexOf('if (existing) {');
  const end = src.indexOf('return existing;', start);
  assert.ok(start >= 0 && end > start, '找不到 existing 分支');
  const branch = src.slice(start, end);
  assert.match(branch, /nameSession\(/, 'existing 分支缺少标题校正');
});

console.log(`\n通过 ${pass} 项`);
rmSync(root, { recursive: true, force: true });
