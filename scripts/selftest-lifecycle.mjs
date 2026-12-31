/**
 * selftest-lifecycle.mjs — 网关生命周期/定时器泄漏回归（2026-12-14）
 *
 * 背景：0.1.26 的后台 timer 只在启动时创建、dispose 时没有清，网关重建
 * （保存连接设置 / 插件重载）会不断叠加 interval；outbound 看门狗和补回巡检
 * 都可能在旧实例里继续跑，重复唤醒、占用内存。
 *
 * 这里不依赖宿主：
 *   1) outbound handler 创建时挂 1 个 interval，dispose 后必须清掉，且可重复调用；
 *   2) bootstrap 里 catchup 的两个 timer 必须存下来，并在 dispose 清掉；
 *   3) 叫醒代理支持 QQBOT_NO_WAKE_PROXY=1 显式关闭（不 spawn、不探测）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); throw e; }
}

console.log('[1] outbound 看门狗随 dispose 释放（不随网关重载叠加）');
await ok('创建挂 1 个 interval，dispose 清掉，重复 dispose 不报错', async () => {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const live = new Set();
  globalThis.setInterval = (fn, ms) => {
    const id = { fn, ms, unref() { return this; } };
    live.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => { live.delete(id); };
  try {
    const { createOutboundHandler } = await import('../dist/transport/outbound.js');
    const handler = createOutboundHandler({ sessions: new Map() }, {}, {}, { warn() {} }, undefined);
    assert.equal(live.size, 1, 'constructor 应该只挂一个看门狗');
    assert.equal(typeof handler.dispose, 'function', 'handler 必须暴露 dispose');
    handler.dispose();
    assert.equal(live.size, 0, 'dispose 后 interval 必须被清掉');
    handler.dispose();
    assert.equal(live.size, 0);
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
});

console.log('[2] bootstrap 补回巡检 timer 纳入 dispose');
await ok('catchup 的 setTimeout/setInterval 被保存并在 dispose 清理', () => {
  const src = readFileSync(new URL('../dist/gateway/bootstrap.js', import.meta.url), 'utf8');
  assert.match(src, /catchupKick = setTimeout\(/, '补回首跑 timer 必须保存');
  assert.match(src, /catchupTimer = hostInterval\(ctx,/, '补回巡检 interval 必须保存');
  assert.match(src, /clearTimeout\(catchupKick\)/, 'dispose 必须清首跑 timer');
  assert.match(src, /stopHostInterval\(catchupTimer\)/, 'dispose 必须清巡检 interval（宿主 timer 或回退 interval）');
  assert.match(src, /outboundHandler\.dispose\?\.\(\)/, 'dispose 必须释放 outbound 看门狗');
});

console.log('[3] turn/end 轮数记账不再 ReferenceError（record/loadTurns）');
await ok('合成 turn/end 能跑完 onTurnEnd，没有 record is not defined', async () => {
  const { createOutboundHandler } = await import('../dist/transport/outbound.js');
  const root = mkdtempSync(join(tmpdir(), 'qqbot-lifecycle-'));
  const logs = [];
  const logger = {
    debug(m) { logs.push(String(m)); },
    info(m) { logs.push(String(m)); },
    warn(m) { logs.push(String(m)); },
  };
  const record = {
    sessionKey: 'group:peer', scope: 'group', peerId: 'peer', turns: 0,
    replyTarget: { scope: 'group', targetId: 'peer' },
    agent: { cancel() {} },
  };
  const manager = {
    sessions: new Map([['s-turn', record]]),
    findBySessionId: () => record,
    forceRotate: async () => true,
  };
  const handler = createOutboundHandler(manager, {}, { dataRoot: root, sessionRotateByTurns: false }, logger, undefined);
  try {
    handler({ header: { id: 's-turn' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await new Promise((r) => setTimeout(r, 30));
    const text = logs.join('\n');
    assert.equal(/record is not defined|ReferenceError/.test(text), false, text);
    assert.equal(/轮数记账失败/.test(text), false, text);
  }
  finally {
    handler.dispose();
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

console.log('[4] 叫醒代理可显式关闭，且不再写死作者机器路径');
await ok('QQBOT_NO_WAKE_PROXY=1 时安静返回 false', async () => {
  const old = process.env.QQBOT_NO_WAKE_PROXY;
  process.env.QQBOT_NO_WAKE_PROXY = '1';
  try {
    const { ensureWakeProxy } = await import('../dist/features/wake-proxy.js');
    assert.equal(await ensureWakeProxy({ info() {} }), false);
  } finally {
    if (old === undefined) delete process.env.QQBOT_NO_WAKE_PROXY;
    else process.env.QQBOT_NO_WAKE_PROXY = old;
  }
});
await ok('wake-proxy / entry / index 不再含 F:\\qqbot 硬编码', () => {
  for (const rel of ['../dist/features/wake-proxy.js', '../entry.js', '../index.js']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/F:\\+qqbot/i.test(src), false, `${rel} 还有作者机器路径`);
  }
});

console.log(`\n通过 ${pass} 项`);
