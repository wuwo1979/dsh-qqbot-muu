/**
 * selftest-outbound-turnlimit.mjs — R2：outbound 的「轮数兜底」不得单凭轮数换档
 *
 * 背景：
 *   dist/transport/outbound.js 里有**第二条**换档入口（onTurnEnd 的 _turnLimit）。
 *   旧写法 _turnsNow >= _maxTurns 直接换档，绕过了 maybeRotate 的占用比判据 ——
 *   轮数到了但上下文才用一点点，也照样换，白白丢掉上下文。
 *
 * 做法：
 *   从源码里抠出 `let _turnLimit = false;` 到 `if ((_overflow || _turnLimit)` 之间的判定段，
 *   放进 vm，喂假的 config / manager / session-turns 文件，断言它与 maybeRotate 同口径。
 *   不实例化整个 Outbound，不碰真实数据目录。
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SRC = readFileSync(join(REPO, 'dist', 'transport', 'outbound.js'), 'utf8');
const ROT = await import(pathToFileURL(join(REPO, 'dist', 'features', 'session-rotate.js')).href);
const TRIM = await import(pathToFileURL(join(REPO, 'dist', 'features', 'contextless-trim.js')).href);

// 锚点要同时兼容「修好后的 let _turnLimit = false;」「旧版 const _turnLimit = …」两种写法，
// 否则回退验证时用例自己先崩，就测不出旧写法到底错在哪。
const B = SRC.indexOf('if ((_overflow || _turnLimit)');
// 往前找**声明行**（let/const _turnLimit = …）。不能用 lastIndexOf('_turnLimit')：
//   日志字符串里也出现了 _turnLimit，会命中那句。
let declAt = -1;
for (const re of [/\n(\s*)(let|const|var) _turnLimit\b/g]) {
  let m;
  while ((m = re.exec(SRC)) !== null) {
    if (m.index < B) declAt = m.index + 1;
    else break;
  }
}
let A = declAt;
// 判定段可能在 try { 里面（新版，带 catch），必须连着 try 一起截，否则 IIFE 里语法不完整。
if (A >= 0) {
  const before = SRC.lastIndexOf('\n', A - 1);
  const prevLine = before < 0 ? '' : SRC.slice(before + 1, A).trim();
  if (prevLine === 'try {') A = before + 1;
}
if (A < 0 || B < 0) {
  console.log('FAIL 找不到 _turnLimit 判定段（源码结构变了，用例要跟着改）');
  process.exit(1);
}
const SNIPPET_RAW = SRC.slice(A, B);
// vm 里 `let` 是词法声明，不会挂到 context 对象上；包成 IIFE 显式 return，才拿得到结果。
const SNIPPET = '(function(){\nvar __out;\n' + SNIPPET_RAW + '\n__out = _turnLimit;\nreturn __out;\n})()';

let checks = 0;
let failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  if (!cond) failed += 1;
  seen.push((cond ? '  \u2713 ' : '  \u2717 ') + title + (detail ? '  ' + detail : ''));
}

const root = mkdtempSync(join(tmpdir(), 'ob-tl-'));

function makeAgent(tokens) {
  // estimateTokens：纯 ascii 4 字符/token
  const nodes = [0];
  const events = new Map([[0, { type: 'session/meta' }]]);
  const per = 100;
  const n = Math.max(1, Math.round(tokens / per));
  for (let i = 0; i < n; i++) {
    nodes.push(i + 1);
    events.set(i + 1, { type: 'user/message', text: 'x'.repeat(per * 4) });
  }
  return { session: { surface: { nodes }, eventAt: (s) => events.get(s) } };
}

function evalSnippet({ turns, estTokens, scenario, config = {} }) {
  const key = 'k1';
  const st = ROT.loadTurns(root, key);
  st.turns = turns;
  st.scenario = scenario || '';
  ROT.saveTurns(root, key, st);
  const agent = makeAgent(estTokens);
  const ctx = {
    _record: { sessionKey: key },
    _turnsNow: turns,
    _turnsRoot: root,
    _maxTurns: 60,
    config,
    manager: { sessions: new Map([[key, { sessionId: 's1', agent }]]) },
    logger: { debug() {}, warn() {}, info() {} },
    loadTurns: ROT.loadTurns,
    resolveContextWindow: ROT.resolveContextWindow,
    estimateAgentTokens: TRIM.estimateAgentTokens,
    ROTATE_OUTPUT_RESERVE_RATIO: ROT.ROTATE_OUTPUT_RESERVE_RATIO,
    DEFAULT_ROTATE_USED_RATIO_TASK: ROT.DEFAULT_ROTATE_USED_RATIO_TASK,
    DEFAULT_ROTATE_USED_RATIO_CHAT: ROT.DEFAULT_ROTATE_USED_RATIO_CHAT,
    DEFAULT_ROTATE_TOKENS_TASK: ROT.DEFAULT_ROTATE_TOKENS_TASK,
    DEFAULT_ROTATE_TOKENS_CHAT: ROT.DEFAULT_ROTATE_TOKENS_CHAT,
  };
  const v = runInContext(SNIPPET, createContext(ctx));
  return v;
}

try {
  // ── 1) 轮数到 60，但上下文只用了 5% → 不许换 ──
  const low = evalSnippet({ turns: 60, estTokens: 3000, scenario: 'chat', config: { sessionContextWindow: 131072 } });
  check('轮数到 60 但占用很低时不得换档', low === false, 'turnLimit=' + low);

  // ── 2) 轮数到 60，占用越过 chat 75% 线 → 允许换 ──
  //   可用 = 131072 * 0.92 = 120586；75% 线 ≈ 90440
  const high = evalSnippet({ turns: 60, estTokens: 100000, scenario: 'chat', config: { sessionContextWindow: 131072 } });
  check('轮数到 60 且占用超 75% 可以换档', high === true, 'turnLimit=' + high);

  // ── 3) 同一个占用在 32768 窗口下必须换（窗口小，占用比高）──
  const small = evalSnippet({ turns: 60, estTokens: 30000, scenario: 'chat', config: { sessionContextWindow: 32768 } });
  check('32768 窗口下同样占用必须换档', small === true, 'turnLimit=' + small);

  // ── 4) 占用不够但超过绝对值上限 → 允许换（绝对值保护）──
  //   chat 绝对值上线 100000；给宽窗口让占用比很低
  const abs = evalSnippet({ turns: 60, estTokens: 101000, scenario: 'chat', config: { sessionContextWindow: 4_000_000 } });
  check('超过绝对值上限时允许换档（窗口很大也保护）', abs === true, 'turnLimit=' + abs);

  // ── 5) 轮数没到 60 → 一律不换，哪怕上下文很满 ──
  const notYet = evalSnippet({ turns: 10, estTokens: 200000, scenario: 'chat', config: { sessionContextWindow: 131072 } });
  check('轮数没到阈值时兜底通道不介入', notYet === false, 'turnLimit=' + notYet);

  // ── 6) 开关关掉时兜底通道不介入 ──
  const off = evalSnippet({ turns: 999, estTokens: 200000, scenario: 'chat', config: { sessionContextWindow: 131072, sessionRotateByTurns: false } });
  check('sessionRotateByTurns=false 时不介入', off === false, 'turnLimit=' + off);

  // ── 7) 新的 maybeRotate 开着时让位（避免同一回合换两次）──
  const yieldTo = evalSnippet({ turns: 999, estTokens: 200000, scenario: 'chat', config: { sessionContextWindow: 131072, sessionRotate: true } });
  check('sessionRotate=true 时让位给 maybeRotate', yieldTo === false, 'turnLimit=' + yieldTo);

  // ── 8) task 场景用 task 的线（60%），比 chat 更早触发 ──
  //   可用 120586，task 60% ≈ 72352
  const taskHit = evalSnippet({ turns: 60, estTokens: 75000, scenario: 'task', config: { sessionContextWindow: 131072 } });
  const chatAt75000 = evalSnippet({ turns: 60, estTokens: 75000, scenario: 'chat', config: { sessionContextWindow: 131072 } });
  check('task 场景比 chat 更早触发（75000：task 换、chat 不换）', taskHit === true && chatAt75000 === false, 'task=' + taskHit + ' chat=' + chatAt75000);

  // ── 9) 判据算不出来时不换（宁可下轮 maybeRotate 再判）──
  const st2 = ROT.loadTurns(root, 'k1');
  st2.turns = 999;
  ROT.saveTurns(root, 'k1', st2);
  const boomCtx = {
    _record: { sessionKey: 'k1' },
    _turnsNow: 999,
    _turnsRoot: root,
    _maxTurns: 60,
    config: {},
    manager: { sessions: new Map([['k1', { agent: null }]]) },
    logger: { debug() {}, warn() {} },
    loadTurns: () => { throw new Error('boom'); },
    resolveContextWindow: ROT.resolveContextWindow,
    estimateAgentTokens: TRIM.estimateAgentTokens,
    ROTATE_OUTPUT_RESERVE_RATIO: ROT.ROTATE_OUTPUT_RESERVE_RATIO,
    DEFAULT_ROTATE_USED_RATIO_TASK: ROT.DEFAULT_ROTATE_USED_RATIO_TASK,
    DEFAULT_ROTATE_USED_RATIO_CHAT: ROT.DEFAULT_ROTATE_USED_RATIO_CHAT,
    DEFAULT_ROTATE_TOKENS_TASK: ROT.DEFAULT_ROTATE_TOKENS_TASK,
    DEFAULT_ROTATE_TOKENS_CHAT: ROT.DEFAULT_ROTATE_TOKENS_CHAT,
  };
  const bv = runInContext(SNIPPET, createContext(boomCtx));
  check('判据计算抛错时不得换档', bv === false, 'turnLimit=' + bv);
} catch (e) {
  check('夹具异常：' + (e && e.message ? e.message : String(e)), false);
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(seen.join('\n'));
console.log('\n通过 ' + (checks - failed) + ' 项，失败 ' + failed + ' 项');
process.exitCode = failed ? 1 : 0;
