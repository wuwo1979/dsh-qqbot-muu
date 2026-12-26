/**
 * selftest-rotate-v21.mjs — 会话轮换 v21 迁移回归（基线来自 docs/会话轮换复核-v21.mjs，已适配脚本环境）
 *
 * 覆盖：
 *   A. 交接脚本 10 个场景：低占用 22/250/1000 轮保留；真高压 61% 换档；关闭轮换后旧阈值不换档；
 *      取消/重试耗尽/413 附件/限流不得当上下文溢出。
 *   B. 轮数策略默认值（任务 700 / 闲聊 1100）与显式硬上限 opt-in。
 *   C. 压力证据：有效零/缺失/非法、活投影残缺候选不截断、SID 不一致拒绝、mtime 失效缓存、显式窗口覆盖。
 *   D. 诊断：保留与换档都写入匿名 keyHash 决策记录。
 *   E. 只换一次：并发重入、摘要期间 SID 已变（stale-sid）、forceRotate 空 SID/抛错保留原映射。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const ROT = await import(pathToFileURL(join(REPO, 'dist', 'features', 'session-rotate.js')).href);
const { loadTurns, saveTurns, maybeRotate, liveContextPressure, readSessionContextPressure, resolveContextWindow,
  _clearContextPressureCache, loadRotateDiagnostics, DEFAULT_MAX_TURNS_TASK, DEFAULT_MAX_TURNS_CHAT } = ROT;
const { createOutboundHandler } = await import(pathToFileURL(join(REPO, 'dist', 'transport', 'outbound.js')).href);

const root = mkdtempSync(join(tmpdir(), 'qq-rotate-v21-'));
process.env.DSH_HOME = root;
const logger = { info() {}, warn() {}, debug() {}, error() {} };

let pass = 0, fail = 0;
const failures = [];
function verify(label, actual, expected) {
  const ok = actual === expected;
  if (ok) pass++; else { fail++; failures.push(label); }
  console.log((ok ? '  ✅ ' : '  ❌ ') + label + ' expected=' + expected + ' actual=' + actual);
}
function ok(label, cond, detail) {
  if (cond) pass++; else { fail++; failures.push(label); }
  console.log((cond ? '  ✅ ' : '  ❌ ') + label + (detail ? ' — ' + detail : ''));
}

function fixture(turns, mode, { used = 78472, estimate = 28200, idleMs = 600000, sid = randomUUID(), key, managerExtra = {}, stateExtra = {} } = {}) {
  const sessionId = sid;
  const sessionKey = key || 'group:' + sessionId;
  const nodes = Array.from({ length: 1 + Math.ceil(estimate / 100) }, (_, i) => i);
  const agent = {
    contextPressure: used === null ? undefined : { pressureTokens: used, contextWindow: 1048576 },
    session: { surface: { nodes }, eventAt: (i) => (i ? { type: 'user/message', text: 'x'.repeat(400) } : { type: 'session/meta' }) },
  };
  const record = { sessionKey, sessionId, scope: 'group', peerId: 'fixture', agent, retryCatchup() {} };
  const calls = [];
  const manager = {
    sessions: new Map([[sessionKey, record]]),
    findBySessionId: (id) => (id === sessionId ? record : undefined),
    async forceRotate(scope, peer, why) { calls.push(why); return { rotated: true, sessionId: randomUUID() }; },
    ...managerExtra,
  };
  const state = loadTurns(root, sessionKey);
  Object.assign(state, { sid: sessionId, turns, scenario: mode, at: Date.now() - idleMs, ...stateExtra });
  if (!saveTurns(root, sessionKey, state)) throw Error('fixture not saved');
  return { record, manager, calls, key: sessionKey, sid: sessionId };
}
const runRotate = (fx, config = {}) => maybeRotate({
  manager: fx.manager, key: fx.key, scope: 'group', peerId: 'fixture',
  config: { sessionRotate: true, ...config }, logger, dataRoot: root, summarize: async () => 'fixture',
});
async function fireOutbound({ turns = 59, mode = 'task', used = 78472, estimate = 28200, rotate = false, reason }) {
  const fx = fixture(turns, mode, { used, estimate, key: 'group:ob-' + randomUUID() });
  const handler = createOutboundHandler(fx.manager, {}, { dataRoot: root, sessionRotate: rotate, appId: 'fixture' }, logger);
  try { await handler({ header: { id: fx.sid } }, { type: 'turn/end', data: { reason } }); }
  finally { handler.dispose(); }
  return { calls: fx.calls, turnsAfter: loadTurns(root, fx.key).turns };
}

try {
  console.log('\n[A] 交接脚本 10 场景（真实 maybeRotate / createOutboundHandler）');
  for (const [mode, n, used, expected] of [['task', 22, 78472, 0], ['task', 250, 78472, 0], ['chat', 1000, 78472, 0], ['task', 30, 590000, 1]]) {
    const fx = fixture(n, mode, { used });
    const res = await runRotate(fx, { sessionRotateMode: mode });
    verify(`in ${mode} turns=${n} pressure=${used} rotated`, fx.calls.length, expected);
    if (n === 30 && used === 590000) {
      ok('高压正例按可用窗口算约 61.16%', Math.abs(res.usedRatio - 590000 / (1048576 * 0.92)) < 0.001, 'usedRatio=' + res.usedRatio.toFixed(4));
      ok('高压正例窗口来源=session', res.contextWindowSource === 'session' && res.contextWindow === 1048576);
    }
  }
  for (const [mode, estimate] of [['task', 78500], ['chat', 110000]]) {
    const r = await fireOutbound({ mode, estimate, rotate: false, reason: { kind: 'completed' } });
    verify('out ' + mode + ' rotation disabled turns=60', r.turnsAfter, 60);
    verify('out ' + mode + ' rotation disabled rotates', r.calls.length, 0);
  }
  for (const message of ['context canceled', 'maximum retries exceeded', 'HTTP 413 attachment too large', '请求超出速率限制']) {
    const r = await fireOutbound({ mode: 'task', estimate: 28200, rotate: true, reason: { kind: 'error', error: { code: 'TRANSPORT', message } } });
    verify('out error "' + message + '" rotates', r.calls.length, 0);
  }

  console.log('\n[B] 轮数默认值与显式硬上限');
  verify('DEFAULT_MAX_TURNS_TASK 在 600-800 内', DEFAULT_MAX_TURNS_TASK >= 600 && DEFAULT_MAX_TURNS_TASK <= 800, true);
  verify('DEFAULT_MAX_TURNS_CHAT 在 1000-1200 内', DEFAULT_MAX_TURNS_CHAT >= 1000 && DEFAULT_MAX_TURNS_CHAT <= 1200, true);
  {
    const fx = fixture(DEFAULT_MAX_TURNS_TASK, 'task', { used: 78472 });
    await runRotate(fx, { sessionRotateMode: 'task' });
    verify('默认 pressure-first：任务 700 轮低占用保留', fx.calls.length, 0);
  }
  for (const [mode, n, expected] of [['task', DEFAULT_MAX_TURNS_TASK - 1, 0], ['task', DEFAULT_MAX_TURNS_TASK, 1], ['chat', DEFAULT_MAX_TURNS_CHAT - 1, 0], ['chat', DEFAULT_MAX_TURNS_CHAT, 1]]) {
    const fx = fixture(n, mode, { used: 78472 });
    await runRotate(fx, { sessionRotateMode: mode, sessionRotateStrictTurns: true });
    verify(`显式硬上限 ${mode} turns=${n} rotated`, fx.calls.length, expected);
  }

  console.log('\n[C] 压力证据与窗口解析');
  {
    const p = { contextWindow: 1048576, pressureTokens: 0 };
    const fx = fixture(30, 'task', { used: 0 });
    fx.record.agent.contextPressure = p;
    const res = await runRotate(fx, { sessionRotateMode: 'task' });
    verify('有效零占用：usageSource=pressure-zero', res.usageSource, 'pressure-zero');
    verify('有效零占用：不换档', fx.calls.length, 0);
  }
  {
    const fx = fixture(30, 'task', { used: null, estimate: 28200 });
    const res = await runRotate(fx, { sessionRotateMode: 'task' });
    verify('缺失占用：回退估算 usageSource=estimate', res.usageSource, 'estimate');
    verify('缺失占用：低估算不换档', fx.calls.length, 0);
  }
  {
    const agent = { contextPressure: { contextWindow: 1048576, pressureTokens: -5 }, session: { contextPressure: { contextWindow: 1048576, pressureTokens: 590000 } } };
    const lp = liveContextPressure(agent);
    verify('残缺/非法候选不截断完整候选', lp && lp.pressureTokens, 590000);
    agent.contextPressure = { contextWindow: 1048576 };
    verify('首个候选只有窗口时仍选带占用的候选', liveContextPressure(agent).pressureTokens, 590000);
  }
  {
    // 缓存 SID 不一致拒绝 + mtime 失效
    _clearContextPressureCache();
    const home = mkdtempSync(join(tmpdir(), 'qq-dsh-home-'));
    const dir = join(home, 'storages', 'session_projcache', 'sessions');
    mkdirSync(dir, { recursive: true });
    const sid = 'SidMatch12345';
    const file = join(dir, sid + '.json');
    writeFileSync(file, JSON.stringify({ record: { sessionId: 'OTHER_SID', rows: { contextPressure: { seq: 3, val: { contextWindow: 1048576, pressureTokens: 500000 } } } } }));
    verify('投影文件 SID 不一致返回 null', readSessionContextPressure(sid, [home]), null);
    writeFileSync(file, JSON.stringify({ record: { sessionId: sid, rows: { contextPressure: { seq: 4, val: { contextWindow: 1048576, pressureTokens: 100 } } } } }));
    verify('SID 一致读取 pressureTokens', readSessionContextPressure(sid, [home]).pressureTokens, 100);
    writeFileSync(file, JSON.stringify({ record: { sessionId: sid, rows: { contextPressure: { seq: 5, val: { contextWindow: 1048576, pressureTokens: 200 } } } } }));
    const t = new Date(Date.now() + 5000);
    utimesSync(file, t, t);
    verify('文件变化后缓存失效读到新值', readSessionContextPressure(sid, [home]).pressureTokens, 200);
    rmSync(home, { recursive: true, force: true });
  }
  {
    const fx = fixture(30, 'task', { used: 32000 });
    const res = await runRotate(fx, { sessionRotateMode: 'task', sessionContextWindow: 32768 });
    verify('显式 config 窗口覆盖生效（source=config）', res.contextWindowSource, 'config');
    verify('显式 32k 窗口下 32k 占用换档', fx.calls.length, 1);
  }

  console.log('\n[D] 轮换诊断（为什么换 / 为什么保留）');
  {
    const keepFx = fixture(22, 'chat', { used: 78472 });
    await runRotate(keepFx, { sessionRotateMode: 'chat' });
    const diag = loadRotateDiagnostics(root);
    const last = diag[diag.length - 1];
    ok('保留也有诊断记录', last && last.decision === 'keep' && last.reason === 'below-threshold', JSON.stringify(last && { decision: last.decision, reason: last.reason, turns: last.turns, usedRatio: last.usedRatio }));
    ok('诊断只存匿名标识', last && last.keyHash && !JSON.stringify(last).includes(keepFx.key) && !JSON.stringify(last).includes(String(keepFx.sid)), 'keyHash=' + (last && last.keyHash));
    ok('诊断含原始/决策占用与窗口来源', last && last.usageTokens === 78472 && last.contextWindow === 1048576 && last.contextWindowSource === 'session', last && `${last.usageTokens}/${last.contextWindow}(${last.contextWindowSource})`);
    const rotFx = fixture(30, 'task', { used: 590000 });
    await runRotate(rotFx, { sessionRotateMode: 'task' });
    const diag2 = loadRotateDiagnostics(root);
    const last2 = diag2[diag2.length - 1];
    ok('换档写入原因与决策', last2 && last2.decision === 'rotate' && last2.reason === 'context-ratio', JSON.stringify(last2 && { decision: last2.decision, reason: last2.reason, usedRatio: last2.usedRatio }));
  }

  console.log('\n[E] 只换一次与失败可回滚');
  {
    // 并发重入：摘要 await 期间第二次调用返回 already-rotating，forceRotate 只调一次
    let release; const gate = new Promise((r) => { release = r; });
    const fx = fixture(30, 'task', { used: 590000 });
    const summarize = async () => { await gate; return '摘要'; };
    const p1 = maybeRotate({ manager: fx.manager, key: fx.key, scope: 'group', peerId: 'fixture', config: { sessionRotate: true, sessionRotateMode: 'task' }, logger, dataRoot: root, summarize });
    await new Promise((r) => setTimeout(r, 20));
    const p2 = maybeRotate({ manager: fx.manager, key: fx.key, scope: 'group', peerId: 'fixture', config: { sessionRotate: true, sessionRotateMode: 'task' }, logger, dataRoot: root, summarize });
    const r2 = await p2;
    verify('并发第二次返回 already-rotating', r2.reason, 'already-rotating');
    release();
    const r1 = await p1;
    verify('并发首次完成换档', r1.rotated, true);
    verify('并发下 forceRotate 只调用一次', fx.calls.length, 1);
  }
  {
    // 摘要 await 期间宿主已换 SID → 旧回调不得覆盖新映射
    const fx = fixture(30, 'task', { used: 590000 });
    const newSid = randomUUID();
    const res = await maybeRotate({
      manager: fx.manager, key: fx.key, scope: 'group', peerId: 'fixture',
      config: { sessionRotate: true, sessionRotateMode: 'task' }, logger, dataRoot: root,
      summarize: async () => { fx.manager.sessions.get(fx.key).sessionId = newSid; return '摘要'; },
    });
    verify('摘要期间 SID 已变 → stale-sid 不换档', res.reason, 'stale-sid');
    verify('stale-sid 不调用 forceRotate', fx.calls.length, 0);
    verify('stale-sid 保留宿主新 SID 映射', fx.manager.sessions.get(fx.key).sessionId, newSid);
  }
  {
    const fx = fixture(30, 'task', { used: 590000, managerExtra: { async forceRotate() { return { rotated: true, sessionId: '' }; } } });
    const res = await runRotate(fx, { sessionRotateMode: 'task' });
    verify('forceRotate 返回空 SID → rotate-failed', res.reason, 'rotate-failed');
    const st = loadTurns(root, fx.key);
    verify('forceRotate 空 SID 保留原 sid', st.sid, fx.sid);
    ok('forceRotate 空 SID 不置空旧映射', st.rotating === false && st.rotatingAt === 0);
  }
  {
    const fx = fixture(30, 'task', { used: 590000, managerExtra: { async forceRotate() { throw new Error('disk busy'); } } });
    const res = await runRotate(fx, { sessionRotateMode: 'task' });
    verify('forceRotate 抛错 → rotate-failed', res.reason, 'rotate-failed');
    const st = loadTurns(root, fx.key);
    verify('forceRotate 抛错保留原 sid', st.sid, fx.sid);
    ok('forceRotate 抛错清 rotating 标记', st.rotating === false);
  }
} catch (e) {
  fail++;
  failures.push('夹具异常');
  console.log('  ❌ 夹具异常: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e)));
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.DSH_HOME;
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项` + (fail ? `：${failures.join('；')}` : ''));
process.exitCode = fail ? 1 : 0;
