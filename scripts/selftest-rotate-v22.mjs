/**
 * selftest-rotate-v22.mjs — v22 发布阻断回归（迁移自 docs/会话发布复核-v22.mjs，原脚本保留）
 *
 * 隔离临时根；宿主 SDK 仅替换三个加载所需导出，实际使用项目 SessionManager.forceRotate / PrefsStore / maybeRotate / bumpTurns。
 * 覆盖：
 *   A. 写盘失败不得报告换档成功；内存/磁盘一致；旧会话不取消不释放；无记录分支；故障解除后可再成功一次；其他 key 不丢。
 *   B. 摘要期间同 SID 新回合（strict 700/1100 与默认高压 30 轮）中止旧决定、不重置新轮数；正例仍可换档。
 *   C. 轮数配置范围/迁移（任务 600-800 默认 700、聊天 1000-1200 默认 1100）与严格开关布尔语义。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'qq-v22-'));
process.env.DSH_HOME = root;
process.env.HOME = root;
process.env.USERPROFILE = root;

const stubs = {
  '@deepseek-ai/dsh-tools': 'export const defineTool=x=>x',
  '@deepseek-ai/dsh-session': 'export const SessionId=s=>s',
  '@deepseek-ai/dsh-llm': 'export const createUserMessage=()=>{throw Error("unexpected message")}',
};
const hooks = registerHooks({
  resolve(s, c, n) {
    return Object.hasOwn(stubs, s) ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[s]) } : n(s, c);
  },
});
const { SessionManager } = await import(pathToFileURL(join(REPO, 'dist/session/session-manager.js')).href);
hooks.deregister();
const { PrefsStore } = await import(pathToFileURL(join(REPO, 'dist/model/prefs-store.js')).href);
const { saveTurns, loadTurns, maybeRotate, bumpTurns, loadRotateDiagnostics } = await import(pathToFileURL(join(REPO, 'dist/features/session-rotate.js')).href);
const { normalizeTurnLimit, normalizeStrictTurns, validateRotateSettingsInput, ROTATE_TURN_RANGES } = await import(pathToFileURL(join(REPO, 'dist/features/rotate-config.js')).href);

let failures = 0, total = 0;
function check(label, ok, detail) {
  total++;
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + label + (detail ? ' — ' + detail : ''));
}
const logger = { warn() {}, debug() {}, info() {}, error() {} };
const origWarn = console.warn; // 保持输出干净（logger 已静默）

// ══════════════ A. 写盘失败 / 正常换档（真实 SessionManager.prototype.forceRotate + PrefsStore） ══════════════
for (const fail of [false, true]) {
  const folder = join(root, fail ? 'fail' : 'ok');
  const file = join(folder, 'model-prefs.json');
  mkdirSync(folder);
  writeFileSync(file, '{}');
  const prefs = new PrefsStore(() => {}, folder);
  const sid = randomUUID();
  const key = 'qqbot:fixture:group:p';
  const key2 = 'qqbot:fixture:group:other';
  const sid2 = randomUUID();
  prefs.setSessionId(key, sid);
  prefs.setSessionId(key2, sid2);
  if (prefs.getSessionId(key) !== sid || !readFileSync(file, 'utf8').includes(sid)) throw Error('fixture');
  if (fail) mkdirSync(file + '.tmp'); // 故障注入：与当前写入临时文件路径冲突
  let cancelled = false, disposed = false;
  const rec = { sessionId: sid, agent: { cancel() { cancelled = true; } }, handle: { dispose() { disposed = true; } } };
  const mgr = Object.assign(Object.create(SessionManager.prototype), {
    config: { appId: 'fixture' }, sessions: new Map([[key, rec]]), modelResolver: prefs, logger,
  });
  let result;
  try { result = await mgr.forceRotate('group', 'p', 'rotate-summary'); } catch { result = undefined; }
  const diskPrefs = new PrefsStore(() => {}, folder);
  const disk = diskPrefs.getSessionId(key);
  if (!fail) {
    check('正常换档应报告成功且新 SID 落盘', result?.rotated === true && disk === result.sessionId && disk !== sid);
    check('正常换档后其他 key 的偏好不丢', diskPrefs.getSessionId(key2) === sid2);
  } else {
    if (disk !== sid) throw Error('写盘故障未命中，请在新写入实现重新注入');
    check('写盘失败不得报告成功', !result?.rotated);
    check('内存与重新读取的 SID 一致', prefs.getSessionId(key) === disk);
    check('旧会话未被取消或释放', mgr.sessions.get(key) === rec && !cancelled && !disposed);
    check('写盘失败返回明确原因 persist-failed', result?.reason === 'persist-failed', 'reason=' + result?.reason);
    check('写盘失败时其他 key 的内存与磁盘不变', prefs.getSessionId(key2) === sid2 && diskPrefs.getSessionId(key2) === sid2);
    // 故障解除后同一管理器再试一次：只成功一次、旧会话这次才释放
    rmSync(file + '.tmp', { recursive: true, force: true });
    let r2;
    try { r2 = await mgr.forceRotate('group', 'p', 'rotate-summary'); } catch { r2 = undefined; }
    const disk2 = new PrefsStore(() => {}, folder).getSessionId(key);
    check('故障解除后再试成功一次且落盘一致', r2?.rotated === true && disk2 === r2.sessionId && disk2 !== sid && !mgr.sessions.has(key) && cancelled && disposed);
  }
}

// ══════════════ A2. 无活动记录分支：写盘成功才报成功，失败不报成功 ══════════════
for (const fail of [false, true]) {
  const folder = join(root, fail ? 'norec-fail' : 'norec-ok');
  mkdirSync(folder);
  const file = join(folder, 'model-prefs.json');
  writeFileSync(file, '{}');
  const prefs = new PrefsStore(() => {}, folder);
  const key = 'qqbot:fixture:group:norec';
  if (fail) mkdirSync(file + '.tmp');
  const mgr = Object.assign(Object.create(SessionManager.prototype), {
    config: { appId: 'fixture' }, sessions: new Map(), modelResolver: prefs, logger,
  });
  let r;
  try { r = await mgr.forceRotate('group', 'norec', 'manual'); } catch { r = undefined; }
  if (!fail) check('无活动记录：写盘成功返回成功且磁盘有值', r?.rotated === true && new PrefsStore(() => {}, folder).getSessionId(key) === r.sessionId);
  else check('无活动记录：写盘失败不报成功且磁盘保持空', !r?.rotated && new PrefsStore(() => {}, folder).getSessionId(key) === undefined);
}

// ══════════════ B. 摘要期间同 SID 新回合竞争（原 12 场景） ══════════════
for (const mode of ['task', 'chat']) {
  const n = mode === 'task' ? 700 : 1100;
  for (const [turns, strict, race, pressure = 78472] of [[n, false, false], [n - 1, true, false], [n, true, false], [n, true, true], [30, false, false, 810000], [30, false, true, 810000]]) {
    const sid = randomUUID(), key = 'qqbot:fixture:group:' + sid;
    const agent = {
      contextPressure: { contextWindow: 1048576, pressureTokens: pressure },
      session: { surface: { nodes: [0, 1, 2] }, eventAt: (i) => ({ type: i ? 'user/message' : 'session/meta', text: 'test' }) },
    };
    const record = { sessionId: sid, agent };
    const st = loadTurns(root, key);
    Object.assign(st, { sid, turns, at: Date.now() - 600000, scenario: mode });
    if (!saveTurns(root, key, st)) throw Error('fixture');
    let calls = 0, hit = false;
    const manager = { sessions: new Map([[key, record]]), async forceRotate() { calls++; return { rotated: true, sessionId: randomUUID() }; } };
    let res;
    try {
      res = await maybeRotate({
        manager, key, peerId: sid, scope: 'group', dataRoot: root, logger,
        config: { sessionRotate: true, sessionRotateMode: mode, sessionRotateStrictTurns: strict },
        summarize: async () => {
          if (race) { hit = true; record.turnActive = true; bumpTurns({ dataRoot: root, sessionKey: key, sid }); }
          return 'summary';
        },
      });
    } catch { res = undefined; }
    if (race && !hit) throw Error('未命中摘要');
    const after = loadTurns(root, key);
    const expected = Number(((strict && turns >= n) || pressure === 810000) && !race);
    check(`${mode} ${turns} strict=${strict} pressure=${pressure} 摘要期间同 SID 有新回合=${race}`,
      calls === expected && (!race || (after.turns === turns + 1 && res?.rotated === false && !after.pendingIntro)),
      `calls=${calls} reason=${res?.reason} turnsAfter=${after.turns}`);
  }
}

// ══════════════ B2. 竞争中止后的恢复：新回合结束/空闲后可再试一次；旧摘要不落 pendingIntro ══════════════
{
  const sid = randomUUID(), key = 'qqbot:fixture:group:race-recover';
  const agent = { contextPressure: { contextWindow: 1048576, pressureTokens: 810000 }, session: { surface: { nodes: [0, 1] }, eventAt: (i) => ({ type: i ? 'user/message' : 'session/meta', text: 'x' }) } };
  const record = { sessionId: sid, agent };
  const st = loadTurns(root, key);
  Object.assign(st, { sid, turns: 30, at: Date.now() - 600000, scenario: 'task' });
  saveTurns(root, key, st);
  let calls = 0, first = true;
  const manager = { sessions: new Map([[key, record]]), async forceRotate() { calls++; return { rotated: true, sessionId: randomUUID() }; } };
  const cfg = { sessionRotate: true, sessionRotateMode: 'task' };
  const r1 = await maybeRotate({ manager, key, peerId: sid, scope: 'group', dataRoot: root, logger, config: cfg,
    summarize: async () => { record.turnActive = true; bumpTurns({ dataRoot: root, sessionKey: key, sid }); return 'stale-summary'; } });
  check('竞争中止：第一轮不换档且轮数保留', r1?.rotated === false && calls === 0 && loadTurns(root, key).turns === 31);
  check('竞争中止：旧摘要未写入 pendingIntro', !String(loadTurns(root, key).pendingIntro || '').includes('stale-summary'));
  const diag = loadRotateDiagnostics(root);
  const last = diag[diag.length - 1];
  check('竞争中止写入 stale-turn 诊断', last?.decision === 'keep' && last?.reason === 'stale-turn', JSON.stringify(last && { d: last.decision, r: last.reason }));
  // 新回合结束、再次空闲后重试：只成功一次
  record.turnActive = false;
  const st2 = loadTurns(root, key);
  st2.at = Date.now() - 600000;
  saveTurns(root, key, st2);
  const r2 = await maybeRotate({ manager, key, peerId: sid, scope: 'group', dataRoot: root, logger, config: cfg, summarize: async () => 'fresh-summary' });
  check('竞争解除后下一安全点成功换档一次', r2?.rotated === true && calls === 1);
}

// ══════════════ C. 轮数配置范围、旧值迁移与严格开关 ══════════════
{
  const taskCases = [[599, false], [600, true], [700, true], [800, true], [801, false]];
  for (const [v, ok] of taskCases) {
    const r = normalizeTurnLimit('task', v, { allowLegacy: false });
    check(`任务型保存校验 ${v} → ${ok}`, r.ok === ok && (ok ? r.value === v : /600–800/.test(r.error)));
  }
  const chatCases = [[999, false], [1000, true], [1100, true], [1200, true], [1201, false]];
  for (const [v, ok] of chatCases) {
    const r = normalizeTurnLimit('chat', v, { allowLegacy: false });
    check(`聊天型保存校验 ${v} → ${ok}`, r.ok === ok && (ok ? r.value === v : /1000–1200/.test(r.error)));
  }
  check('默认值：任务 700 / 聊天 1100', normalizeTurnLimit('task', undefined).value === 700 && normalizeTurnLimit('chat', undefined).value === 1100);
  check('空值回退默认', normalizeTurnLimit('task', '').value === 700 && normalizeTurnLimit('chat', null).value === 1100);
  check('小数/非数字拒绝保存（不得静默取整）', normalizeTurnLimit('task', 700.5, { allowLegacy: false }).ok === false && normalizeTurnLimit('chat', '1100', { allowLegacy: false }).ok === false);
  const legacyTask = normalizeTurnLimit('task', 250, { allowLegacy: true });
  check('旧配置越界 250 → 运行时迁移到 700', legacyTask.value === 700 && legacyTask.source === 'migrated-legacy' && /250/.test(legacyTask.warning));
  const legalChat = normalizeTurnLimit('chat', 1000, { allowLegacy: true });
  check('合法下界 1000 保留不覆盖', legalChat.value === 1000 && legalChat.source === 'config' && legalChat.warning === '');
  const legacyChat = normalizeTurnLimit('chat', 600, { allowLegacy: true });
  check('旧聊天默认 600 → 迁移到 1100', legacyChat.value === 1100 && legacyChat.source === 'migrated-legacy');
  check('严格开关只接受布尔 true', normalizeStrictTurns(true).value === true && normalizeStrictTurns('true').value === false && normalizeStrictTurns(1).value === false);
  const v = validateRotateSettingsInput({ taskTurns: 700, chatTurns: 1100, strictTurns: false });
  check('设置页整表单校验通过', v.ok && v.errors.length === 0);
  const bad = validateRotateSettingsInput({ taskTurns: 250, chatTurns: 1100, strictTurns: 'true' });
  check('设置页越界/字符串布尔明确报错', !bad.ok && bad.errors.length === 2);
  check('范围常量与默认一致', ROTATE_TURN_RANGES.task.min === 600 && ROTATE_TURN_RANGES.task.max === 800 && ROTATE_TURN_RANGES.chat.default === 1100);
}

// ══════════════ C2. 运行时实际生效值：旧 250 迁移成 700；严格边界 699/700/701；默认超上界仍保留 ══════════════
async function runRotateTurns(turns, strict, cfgExtra = {}, mode = 'task') {
  const sid = randomUUID(), key = 'qqbot:fixture:group:cfg-' + sid;
  const agent = { contextPressure: { contextWindow: 1048576, pressureTokens: 78472 }, session: { surface: { nodes: [0, 1, 2] }, eventAt: (i) => ({ type: i ? 'user/message' : 'session/meta', text: 'x' }) } };
  const record = { sessionId: sid, agent };
  const st = loadTurns(root, key);
  Object.assign(st, { sid, turns, at: Date.now() - 600000, scenario: mode });
  saveTurns(root, key, st);
  let calls = 0;
  const manager = { sessions: new Map([[key, record]]), async forceRotate() { calls++; return { rotated: true, sessionId: randomUUID() }; } };
  const res = await maybeRotate({ manager, key, peerId: sid, scope: 'group', dataRoot: root, logger,
    config: { sessionRotate: true, sessionRotateMode: mode, sessionRotateStrictTurns: strict, ...cfgExtra }, summarize: async () => 's' });
  return { res, calls };
}
{
  const old = await runRotateTurns(300, true, { sessionRotateTaskTurns: 250 }, 'task');
  check('旧配置 250 运行时迁移：maxTurns=700 且 300 轮严格模式不换', old.res?.maxTurns === 700 && old.res?.maxTurnsSource === 'migrated-legacy' && old.calls === 0, JSON.stringify({ m: old.res?.maxTurns, s: old.res?.maxTurnsSource }));
  const b699 = await runRotateTurns(699, true, { sessionRotateTaskTurns: 700 }, 'task');
  const b700 = await runRotateTurns(700, true, { sessionRotateTaskTurns: 700 }, 'task');
  const b701 = await runRotateTurns(701, true, { sessionRotateTaskTurns: 700 }, 'task');
  check('任务严格边界 699 不换 / 700 换 / 701 换', b699.calls === 0 && b700.calls === 1 && b701.calls === 1);
  const c1099 = await runRotateTurns(1099, true, { sessionRotateChatTurns: 1100 }, 'chat');
  const c1100 = await runRotateTurns(1100, true, { sessionRotateChatTurns: 1100 }, 'chat');
  const c1101 = await runRotateTurns(1101, true, { sessionRotateChatTurns: 1100 }, 'chat');
  check('聊天严格边界 1099 不换 / 1100 换 / 1101 换', c1099.calls === 0 && c1100.calls === 1 && c1101.calls === 1);
  const lowOver = await runRotateTurns(801, false, { sessionRotateTaskTurns: 800 }, 'task');
  const lowChatOver = await runRotateTurns(1201, false, { sessionRotateChatTurns: 1200 }, 'chat');
  check('默认低压超过上界（801/1201）仍保留旧 SID', lowOver.calls === 0 && lowChatOver.calls === 0);
  const strStrict = await runRotateTurns(800, 'true', { sessionRotateTaskTurns: 800 }, 'task');
  check('字符串 "true" 不开启严格硬上限', strStrict.calls === 0);
}

try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\n通过 ${total - failures} 项，失败 ${failures} 项`);
if (origWarn) { /* keep reference */ }
process.exitCode = failures ? 1 : 0;
