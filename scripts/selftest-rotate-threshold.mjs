/**
 * selftest-rotate-threshold.mjs — R2 轮换阈值必须跟随「模型实际上下文」
 *
 * 背景（2026-12-24 实测）：
 *   GET http://127.0.0.1:8180/v1/models → context_length=32768，但同一个模型在
 *   2026-12-24T06:59 的 wake-proxy 日志里被标成 context=131072。
 *   也就是说「声明值」和「实际值」会不一致，轮换阈值若用写死的绝对数
 *   （30000/60000/100000）就会在两种窗口下都判断错：
 *     · 131072 窗口：est=80000 已占 61%，但没到 100000 → 不换档，继续堆到截断
 *     · 32768  窗口：est=33000 已超窗口，但没到 60000 → 不换档，请求被引擎拒
 *
 * 本用例只碰纯函数与假的 manager/agent，不连真实会话、不写真实数据目录。
 *
 * 期望（R2 验收口径）：
 *   1) 阈值必须以「压缩后实际占用 / 实际上下文」为基准，而不是固定数字
 *   2) 轮数、空闲、累计 Token、分享链接 —— 任何一个都不能单独触发换档
 *   3) 131072 与 32768 两个窗口下，同样的占用必须得出不同的判定
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = join(fileURLToPath(new URL('..', import.meta.url)), 'dist', 'features');

let checks = 0;
let failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  const ok = !!cond;
  if (!ok) failed += 1;
  seen.push((ok ? '  \u2713 ' : '  \u2717 ') + title + (detail ? '  ' + detail : ''));
}

const mod = await import('file:///' + BASE + '/session-rotate.js');
const { maybeRotate } = mod;

const root = mkdtempSync(join(tmpdir(), 'rot-th-'));

function makeAgent(nodeCount, tokensPerNode) {
  const nodes = [];
  let seq = 0;
  const events = new Map();
  nodes.push(seq);
  events.set(seq, { type: 'session/meta' });
  // estimateTokens: 纯 ascii 按 4 字符/token，所以 chars = tokens * 4
  for (let i = 0; i < nodeCount; i++) {
    seq += 1;
    nodes.push(seq);
    const text = 'x'.repeat(tokensPerNode * 4);
    events.set(seq, { type: i % 2 ? 'assistant/message' : 'user/message', text });
  }
  return {
    session: {
      surface: { nodes },
      eventAt: (s) => events.get(s),
    },
  };
}

function makeManager(sid, agent) {
  return {
    sessions: new Map([['k1', { sessionId: sid, agent }]]),
    forceRotate: async () => ({ sessionId: 'new-' + sid }),
  };
}

async function run({ estApprox, config, turns, idleMs, sid = 's1' }) {
  const perNode = 100;
  const nodeCount = Math.max(1, Math.round(estApprox / perNode));
  const agent = makeAgent(nodeCount, perNode);
  const manager = makeManager(sid, agent);
  const state = await import('file:///' + BASE + '/session-rotate.js');
  const s = state.loadTurns(root, 'k1');
  s.turns = turns;
  s.at = Date.now() - idleMs;
  s.sid = sid;
  state.saveTurns(root, 'k1', s);
  const r = await maybeRotate({
    manager,
    key: 'k1',
    scope: 'c2c',
    peerId: 'p1',
    config,
    logger: null,
    dataRoot: root,
    now: Date.now(),
    summarize: async () => 'summary',
  });
  return r;
}

try {
  // ── 用例 1：131072 窗口、chat 场景、占用越过 75% 线 → 必须换档 ──
  //   可用 = 131072 * (1 - 0.08) = 120586；chat 线 = 75% => 90440
  const bigCtx = 131072;
  const bigUsable = Math.round(bigCtx * 0.92);
  const r1 = await run({
    estApprox: Math.round(bigUsable * 0.8),
    config: {
      sessionRotate: true,
      sessionRotateMode: 'chat',
      sessionContextWindow: bigCtx,
      sessionRotateChatTurns: 1000,
      sessionRotateChatTokens: 100000,
    },
    turns: 20,
    idleMs: 10 * 60 * 1000,
  });
  check(
    '131072 窗口下占用越过 75% 且轮数达线必须换档',
    r1.rotated === true,
    'rotated=' + r1.rotated + ' reason=' + r1.reason + ' est=' + r1.estTokens
  );

  // ── 用例 1b：同一窗口、占用只到 50% → 不得换档（阈值不能过严）──
  const r1b = await run({
    estApprox: Math.round(bigUsable * 0.5),
    config: {
      sessionRotate: true,
      sessionRotateMode: 'chat',
      sessionContextWindow: bigCtx,
      sessionRotateChatTokens: 100000,
    },
    turns: 3,
    idleMs: 10 * 60 * 1000,
  });
  check(
    '131072 窗口下占用只到 50% 不得换档',
    r1b.rotated === false,
    'rotated=' + r1b.rotated + ' reason=' + r1b.reason + ' est=' + r1b.estTokens
  );

  // ── 用例 2：32768 窗口、占用 100%、task 场景 → 必须换档（否则请求被引擎拒）──
  const smallCtx = 32768;
  const r2 = await run({
    estApprox: smallCtx,
    config: {
      sessionRotate: true,
      sessionRotateMode: 'task',
      sessionContextWindow: smallCtx,
      sessionRotateTaskTurns: 600,
      sessionRotateTaskTokens: 60000,
    },
    turns: 20,
    idleMs: 10 * 60 * 1000,
  });
  check(
    '32768 窗口下占用已满且轮数达线必须换档（不能等到固定 60000）',
    r2.rotated === true,
    'rotated=' + r2.rotated + ' reason=' + r2.reason + ' est=' + r2.estTokens
  );

  // ── 用例 2b（2026-12-25 回归）：真实线上故障——4 轮、76% 占用就换新对话 ──
  //   实际日志：scenario=task turns=4/250 est=23088 win=32768 used=76.6%/60%
  //   旧判据单凭 overRatio 就换档，导致刚聊几句就开新会话。轮数远未达线时必须不换。
  const r2b = await run({
    estApprox: 23088,
    config: {
      sessionRotate: true,
      sessionRotateMode: 'task',
      sessionContextWindow: 32768,
      sessionRotateTaskTurns: 250,
      sessionRotateTaskTokens: 60000,
    },
    turns: 4,
    idleMs: 10 * 60 * 1000,
  });
  check(
    '4 轮 / 76% 占用但轮数未达 250 不得开新会话',
    r2b.rotated === false,
    'rotated=' + r2b.rotated + ' reason=' + r2b.reason + ' est=' + r2b.estTokens
  );

  // ── 用例 3：同样 est，两个窗口判定必须不同 ──
  const sameEst = 33000;
  const rBig = await run({
    estApprox: sameEst,
    config: { sessionRotate: true, sessionRotateMode: 'chat', sessionContextWindow: 131072, sessionRotateChatTurns: 200, sessionRotateChatTokens: 100000 },
    turns: 30,
    idleMs: 10 * 60 * 1000,
  });
  const rSmall = await run({
    estApprox: sameEst,
    config: { sessionRotate: true, sessionRotateMode: 'chat', sessionContextWindow: 32768, sessionRotateChatTurns: 200, sessionRotateChatTokens: 100000 },
    turns: 30,
    idleMs: 10 * 60 * 1000,
  });
  check(
    '同一个占用在 131072 与 32768 下判定必须不同',
    rBig.rotated !== rSmall.rotated,
    'big=' + rBig.rotated + ' small=' + rSmall.rotated
  );

  // ── 用例 4：只有轮数达标，Token 很低、也不空闲 → 不得换档 ──
  const r4 = await run({
    estApprox: 1000,
    config: { sessionRotate: true, sessionRotateMode: 'chat', sessionContextWindow: 131072, sessionRotateChatTurns: 5, sessionRotateChatTokens: 100000 },
    turns: 99,
    idleMs: 0,
  });
  check(
    '轮数单独达标不得换档',
    r4.rotated === false,
    'rotated=' + r4.rotated + ' reason=' + r4.reason
  );

  // ── 用例 5：只有空闲够久，其余都低 → 不得换档 ──
  const r5 = await run({
    estApprox: 1000,
    config: { sessionRotate: true, sessionRotateMode: 'chat', sessionContextWindow: 131072, sessionRotateChatTokens: 100000 },
    turns: 1,
    idleMs: 72 * 60 * 60 * 1000,
  });
  check(
    '空闲单独够久不得换档',
    r5.rotated === false,
    'rotated=' + r5.rotated + ' reason=' + r5.reason
  );

  // ── 用例 6：超过了但没空闲 → 也不得立刻换（要等回合结束）──
  const r6 = await run({
    estApprox: 120000,
    config: { sessionRotate: true, sessionRotateMode: 'chat', sessionContextWindow: 131072, sessionRotateChatTurns: 4, sessionRotateChatTokens: 100000 },
    turns: 4,
    idleMs: 0,
  });
  check(
    '超阈值但未空闲不得换档',
    r6.rotated === false,
    'rotated=' + r6.rotated + ' reason=' + r6.reason
  );
} catch (e) {
  check('夹具异常：' + (e && e.message ? e.message : String(e)), false);
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(seen.join('\n'));
console.log('\n\u901a\u8fc7 ' + (checks - failed) + ' \u9879\uff0c\u5931\u8d25 ' + failed + ' \u9879');
process.exitCode = failed ? 1 : 0;
