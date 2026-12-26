/**
 * selftest-rotate-reality.mjs — 轮换判据必须用「会话真实窗口 + 真实占用」
 *
 * 线上事故（2026-12-26 12:08 会话8 群聊）：
 *   轮换日志 scenario=task turns=22/250 est=28191，窗口却取成了 fallback 32768，
 *   于是 28191/30146=93.5% 越过 60% 线提前换新会话；
 *   而 DSH 会话投影里真实情况是 contextWindow=1048576、pressureTokens=78472，
 *   界面显示上下文仅 7%，22 轮、1.5M 累计 token。
 * 本用例用隔离 DSH_HOME 投影缓存夹具复现，不读真实会话内容。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(fileURLToPath(new URL('..', import.meta.url)), 'dist', 'features');
const { maybeRotate, loadTurns, saveTurns } = await import('file:///' + BASE + '/session-rotate.js');

let checks = 0, failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  const ok = !!cond;
  if (!ok) failed += 1;
  seen.push((ok ? '  ✓ ' : '  ✗ ') + title + (detail ? '  ' + detail : ''));
}

const root = mkdtempSync(join(tmpdir(), 'rot-real-'));
const home = mkdtempSync(join(tmpdir(), 'rot-home-'));
process.env.DSH_HOME = home;

function writeProjCache(sid, cp) {
  const dir = join(home, 'storages', 'session_projcache', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, sid + '.json'), JSON.stringify({ version: 7, record: { rows: { contextPressure: { ver: 6, seq: 9, val: cp } } } }), 'utf8');
}

function makeAgent(estApprox) {
  const perNode = 100;
  const nodeCount = Math.max(1, Math.round(estApprox / perNode));
  const nodes = [0];
  const events = new Map([[0, { type: 'session/meta' }]]);
  let seq = 0;
  for (let i = 0; i < nodeCount; i++) {
    seq += 1;
    nodes.push(seq);
    events.set(seq, { type: i % 2 ? 'assistant/message' : 'user/message', text: 'x'.repeat(perNode * 4) });
  }
  return { session: { surface: { nodes }, eventAt: (s) => events.get(s) } };
}

async function run({ key, sid, estApprox, config, turns = 22, idleMs = 10 * 60 * 1000, agent }) {
  const ag = agent || makeAgent(estApprox);
  const manager = {
    sessions: new Map([[key, { sessionId: sid, agent: ag }]]),
    forceRotate: async () => ({ sessionId: 'new-' + sid }),
  };
  const st = loadTurns(root, key);
  st.turns = turns;
  st.at = Date.now() - idleMs;
  st.sid = sid;
  saveTurns(root, key, st);
  return maybeRotate({
    manager, key, scope: 'group', peerId: 'g1', config, logger: null, dataRoot: root,
    now: Date.now(), summarize: async () => 'summary',
  });
}

try {
  const S8 = '11111111-2222-3333-4444-555555555555';
  writeProjCache(S8, { surfaceTokens: 25952, contextWindow: 1048576, pressureTokens: 78472, sampledSurfaceTokens: 25870 });

  // 1) 实例复现：会话8 22 轮、真实 1M 窗口、真实占用 7.5% → 不得换档
  const r1 = await run({ key: 'g:s8', sid: S8, estApprox: 28191, turns: 22, config: { sessionRotate: true, sessionRotateMode: 'task' } });
  check('会话8复现：1M 窗口真实占用 7.5% 时 22 轮不得换档', r1.rotated === false, JSON.stringify({ rotated: r1.rotated, reason: r1.reason, win: r1.contextWindow, src: r1.contextWindowSource, used: r1.usedRatio && +(r1.usedRatio * 100).toFixed(1), usageSrc: r1.usageSource }));
  check('会话8复现：窗口来自会话投影而非 fallback 32768', r1.contextWindow === 1048576 && r1.contextWindowSource === 'session', 'win=' + r1.contextWindow + '(' + r1.contextWindowSource + ')');

  // 2) 同一会话真实占用越过 task 60% 线（usable=964690，pressure=590000 → 61.2%）→ 必须换
  const S9 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  writeProjCache(S9, { surfaceTokens: 25952, contextWindow: 1048576, pressureTokens: 590000 });
  const r2 = await run({ key: 'g:s9', sid: S9, estApprox: 28191, turns: 30, config: { sessionRotate: true, sessionRotateMode: 'task' } });
  check('真实占用 61% 且轮数达线必须换档', r2.rotated === true && r2.usageSource === 'pressure', 'rotated=' + r2.rotated + ' used=' + (r2.usedRatio * 100).toFixed(1) + '%');

  // 3) 空闲不足 → 仍不得换
  const r3 = await run({ key: 'g:s9b', sid: S9, estApprox: 28191, turns: 30, idleMs: 1000, config: { sessionRotate: true, sessionRotateMode: 'task' } });
  check('占用超线但未空闲不得换档', r3.rotated === false && r3.reason === 'not-idle', 'reason=' + r3.reason);

  // 4) 无任何投影/窗口信息时回退：est=28191 < 60000 的旧绝对值，不得因为「假 32k 窗口 93%」提前换
  const S10 = 'bbbbbbbb-2222-3333-4444-555555555555';
  const r4 = await run({ key: 'g:s10', sid: S10, estApprox: 28191, turns: 22, config: { sessionRotate: true, sessionRotateMode: 'task' } });
  check('无窗口证据时不拿假 32k 窗口算占用比', r4.rotated === false && r4.contextWindowSource === 'fallback', JSON.stringify({ rotated: r4.rotated, reason: r4.reason, win: r4.contextWindow, src: r4.contextWindowSource }));

  // 5) 无窗口证据但旧绝对值兜底超线（est=70000 > 60000 task）且轮数达线 → 换（小窗口安全）
  const r5 = await run({ key: 'g:s11', sid: S10, estApprox: 70000, turns: 22, config: { sessionRotate: true, sessionRotateMode: 'task' } });
  check('无窗口证据时旧绝对值兜底仍生效', r5.rotated === true, 'rotated=' + r5.rotated + ' est=' + r5.estTokens);

  // 6) 活会话对象自带 projections.contextPressure（不依赖磁盘）→ 优先读活对象
  const S12 = 'cccccccc-2222-3333-4444-555555555555';
  const liveAgent = makeAgent(28191);
  liveAgent.session.projections = { values: { contextPressure: { contextWindow: 1048576, pressureTokens: 800000, surfaceTokens: 20000 } } };
  const r6 = await run({ key: 'g:s12', sid: S12, turns: 30, config: { sessionRotate: true, sessionRotateMode: 'task' }, agent: liveAgent });
  check('活会话 projections.contextPressure 可直接判定换档', r6.rotated === true && r6.contextWindow === 1048576 && r6.contextWindowSource === 'session', JSON.stringify({ rotated: r6.rotated, win: r6.contextWindow, src: r6.contextWindowSource }));

  // 7) chat 75% 线：1M 窗口，pressure=500000（51.8%）不换，pressure=760000（78.8%）换
  const SC = 'dddddddd-2222-3333-4444-555555555555';
  writeProjCache(SC, { surfaceTokens: 20000, contextWindow: 1048576, pressureTokens: 500000 });
  const r7a = await run({ key: 'g:chat1', sid: SC, estApprox: 20000, turns: 30, config: { sessionRotate: true, sessionRotateMode: 'chat' } });
  writeProjCache(SC, { surfaceTokens: 20000, contextWindow: 1048576, pressureTokens: 760000 });
  const r7b = await run({ key: 'g:chat2', sid: SC, estApprox: 20000, turns: 30, config: { sessionRotate: true, sessionRotateMode: 'chat' } });
  check('闲聊型 1M 窗口：52% 不换、79% 才换', r7a.rotated === false && r7b.rotated === true, 'a=' + r7a.rotated + ' b=' + r7b.rotated);

  // 8) 投影文件损坏/字段非法 → 退回 fallback，不抛错
  writeProjCache(SC, { surfaceTokens: 1, contextWindow: 12, pressureTokens: 5 });
  const r8 = await run({ key: 'g:bad', sid: SC, estApprox: 1000, turns: 3, config: { sessionRotate: true, sessionRotateMode: 'chat' } });
  check('投影窗口字段非法时安全退回且不抛错', r8.rotated === false && r8.contextWindowSource === 'fallback', 'src=' + r8.contextWindowSource);

  // 9) 沿用显式配置窗口（回归）：配置优先于投影
  const r9 = await run({ key: 'g:cfg', sid: S8, estApprox: 28191, turns: 30, config: { sessionRotate: true, sessionRotateMode: 'task', sessionContextWindow: 32768 } });
  check('显式配置窗口仍优先（32768 下会按占用比换）', r9.contextWindowSource === 'config' && r9.rotated === true, 'src=' + r9.contextWindowSource + ' rotated=' + r9.rotated);
} catch (e) {
  check('夹具异常：' + (e && e.message ? e.message : String(e)), false);
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.DSH_HOME;
}

console.log(seen.join('\n'));
console.log('\n通过 ' + (checks - failed) + ' 项，失败 ' + failed + ' 项');
process.exitCode = failed ? 1 : 0;
