#!/usr/bin/env node
/**
 * smoke-interview.mjs — 面试/live 本地冒烟（不连真实直播、不调云、不需要真实浏览器）
 * 只验证题库占位、模式解析、会话创建/恢复、live 配置读取这些「装了就能跑」的骨架。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../dshqqbot/.qqbot-extensions/lib/interview-core.mjs';

const root = mkdtempSync(join(tmpdir(), 'qqbot-interview-smoke-'));
let pass = 0;
// ★ 2026-12-20：这里原来是 `catch { ...; throw e; }` —— 能红，但只要你把 ok() 的 throw 拿掉
//   （哪怕是为了"跑完全部用例再报"），就会变成「打印了 ✗ 却 exit 0」的假绿。
//   变异实测确认过：去掉 throw 后 node 退出码就是 0。所以自己数失败，不信异常。
let failed = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { failed += 1; console.error(`  ✗ ${name}: ${e.message}`); }
}
try {
  await ok('题库/模式：没有正式 secrets 时使用占位题库', () => {
    const bank = core.loadQuestionBank(root);
    assert.ok(Array.isArray(bank.data.categories) && bank.data.categories.length > 0, '题库为空');
    const modes = core.loadModes(root);
    assert.ok(modes.length > 0 && modes[0].id);
  });
  await ok('会话：createSession → getState → loadSession 一致', () => {
    const mode = core.loadModes(root)[0];
    const s = core.createSession(root, { mode: mode.id });
    assert.ok(s && s.sid, 'createSession 没返回 sid');
    const st = core.getState(root, s.sid);
    assert.equal(String(st.sid || st.state?.sid || ''), String(s.sid));
    const loaded = core.loadSession(root, s.sid);
    assert.equal(String(loaded.sid || loaded.id || ''), String(s.sid));
  });
  await ok('清理：temp 会话可清理且不抛错', () => {
    const s = core.createSession(root, { mode: core.loadModes(root)[0].id });
    const r = core.cleanupSessions(root, { force: true });
    assert.ok(r !== undefined);
    // 新会话默认不在 14 天归档窗口内，cleanup 的语义是「不抛错、不误删新会话」
    assert.ok(core.loadSession(root, s.sid), '刚创建的会话不应被清理掉');
  });
  await ok('live：配置模块可加载（默认不自动开播）', async () => {
    const m = await import('../dshqqbot/.qqbot-extensions/live/config.mjs');
    assert.equal(typeof m.loadConfig, 'function');
    const c = m.loadConfig(root);
    assert.ok(c && typeof c === 'object');
  });
  console.log(`\n通过 ${pass} 项${failed ? `，失败 ${failed} 项` : ''}`);
  if (failed) process.exitCode = 1;
}
catch (e) {
  console.error(`\n✗ 冒烟失败：${e && e.message ? e.message : e}`);
  process.exitCode = 1;
}
finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
