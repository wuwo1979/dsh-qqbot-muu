/**
 * selftest-outbound-turnlimit.mjs — v21 行为版：出站不再按轮数换档，只提交已证实的上下文溢出
 *
 * 旧版从源码抠 _turnLimit 片段丢进 VM，只能证明片段公式；v21 改为真实调用
 * createOutboundHandler + 真实 session-rotate 记账（隔离 dataRoot，无真实机器人/模型）。
 * 覆盖：
 *   1. 关闭自动轮换：59→60 轮（任务 78500 / 闲聊 110000 估算、旧环境变量、sessionRotateByTurns）都不得换档；
 *   2. 开启自动轮换：普通 turn/end 低占用不换档（轮数策略交给 maybeRotate 的占用比）；
 *   3. 真上下文溢出（结构化码/明确诊断）才自动换档，且 10 分钟内只自动恢复一次；
 *   4. 取消 / 重试耗尽 / 413 附件过大 / 429 限流 / 鉴权 / 超时 都不得当成上下文溢出。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyTurnFailure } from '../dist/features/turn-error-kind.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const ROT = await import(pathToFileURL(join(REPO, 'dist', 'features', 'session-rotate.js')).href);
const { createOutboundHandler } = await import(pathToFileURL(join(REPO, 'dist', 'transport', 'outbound.js')).href);

let checks = 0, failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  if (!cond) failed += 1;
  seen.push((cond ? '  ✓ ' : '  ✗ ') + title + (detail ? '  ' + String(detail).slice(0, 160) : ''));
}
const silent = { info() {}, warn() {}, debug() {}, error() {} };
const root = mkdtempSync(join(tmpdir(), 'ob-v21-'));
process.env.DSH_HOME = root;

function fixture({ turns = 59, mode = 'task', used = 78472, estimate = 28200 } = {}) {
  const sessionId = randomUUID();
  const sessionKey = 'group:' + sessionId;
  const nodes = Array.from({ length: 1 + Math.ceil(estimate / 100) }, (_, i) => i);
  const agent = {
    contextPressure: { pressureTokens: used, contextWindow: 1048576 },
    session: { surface: { nodes }, eventAt: (i) => (i ? { type: 'user/message', text: 'x'.repeat(400) } : { type: 'session/meta' }) },
  };
  const record = { sessionKey, sessionId, scope: 'group', peerId: 'fixture', agent, retryCatchup() {} };
  const calls = [];
  const manager = {
    sessions: new Map([[sessionKey, record]]),
    findBySessionId: (id) => (id === sessionId ? record : undefined),
    async forceRotate(scope, peer, why) { calls.push(why); return { rotated: true, sessionId: randomUUID() }; },
  };
  const state = ROT.loadTurns(root, sessionKey);
  Object.assign(state, { sid: sessionId, turns, scenario: mode, at: Date.now() - 600000 });
  if (!ROT.saveTurns(root, sessionKey, state)) throw Error('fixture not saved');
  return { record, manager, calls };
}

async function fire({ mode = 'task', estimate = 28200, used = 78472, rotate = true, reason, turns = 59, configExtra = {} } = {}) {
  const { record, manager, calls } = fixture({ turns, mode, used, estimate });
  const handler = createOutboundHandler(manager, {}, { dataRoot: root, sessionRotate: rotate, appId: 'fixture', ...configExtra }, silent);
  try {
    await handler({ header: { id: record.sessionId } }, { type: 'turn/end', data: { reason } });
  } finally { handler.dispose(); }
  return { calls, key: record.sessionKey, turnsAfter: ROT.loadTurns(root, record.sessionKey).turns };
}

try {
  // 1) 关闭自动轮换：旧阈值/旧环境变量都不再暗中换档
  process.env.QQBOT_SESSION_MAX_TURNS = '60';
  for (const [mode, estimate] of [['task', 78500], ['chat', 110000]]) {
    const r = await fire({ mode, estimate, rotate: false, reason: { kind: 'completed' } });
    check(`关闭自动轮换 ${mode}：59→60 轮不换档`, r.calls.length === 0 && r.turnsAfter === 60, `calls=${JSON.stringify(r.calls)} turns=${r.turnsAfter}`);
  }
  {
    const r = await fire({ mode: 'task', estimate: 78500, rotate: false, reason: { kind: 'completed' }, configExtra: { sessionRotateByTurns: true, sessionRotateStrictTurns: true } });
    check('关闭自动轮换时 sessionRotateByTurns/Strict 也不得触发', r.calls.length === 0, `calls=${JSON.stringify(r.calls)}`);
  }
  delete process.env.QQBOT_SESSION_MAX_TURNS;

  // 2) 开启自动轮换 + 低占用：普通完成回合不换档
  for (const mode of ['task', 'chat']) {
    const r = await fire({ mode, rotate: true, reason: { kind: 'completed' } });
    check(`开启自动轮换低占用 ${mode}：出站不按轮数换档`, r.calls.length === 0 && r.turnsAfter === 60, `calls=${JSON.stringify(r.calls)}`);
  }

  // 3) 非上下文错误：不得误判为溢出
  const negatives = [
    ['context canceled', { code: 'TRANSPORT', message: 'context canceled' }],
    ['maximum retries exceeded', { code: 'TRANSPORT', message: 'maximum retries exceeded' }],
    ['HTTP 413 attachment too large', { code: 'TRANSPORT', message: 'HTTP 413 attachment too large' }],
    ['请求超出速率限制', { code: 'TRANSPORT', message: '请求超出速率限制' }],
    ['HTTP 429 too many requests', { code: 'RATE_LIMIT', status: 429, message: 'Too Many Requests: maximum retries exceeded' }],
    ['401 unauthorized', { code: 'AUTH', status: 401, message: 'invalid api key; prompt too long? no, unauthorized' }],
    ['网络超时 timeout', { code: 'ETIMEDOUT', message: 'request timeout, context canceled' }],
    ['payload too large 413', { code: 'HTTP', status: 413, message: 'payload too large' }],
  ];
  for (const [label, error] of negatives) {
    const r = await fire({ mode: 'task', rotate: true, reason: { kind: 'error', error } });
    check('非溢出错误不换档：' + label, r.calls.length === 0, `calls=${JSON.stringify(r.calls)}`);
  }

  // 4) 真正上下文溢出：结构化错误码/明确诊断 → 自动恢复一次，预算内不重复
  const positives = [
    ['structured code context_length_exceeded', { code: 'context_length_exceeded', status: 400, message: 'x' }],
    ['nested provider code', { code: 'TRANSPORT', error: { error: { code: 'context_length_exceeded', message: 'too many tokens' } } }],
    ['openai 400 max context length', { code: 'BAD_REQUEST', status: 400, message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens." }],
    ['anthropic prompt too long', { code: 'INVALID_REQUEST', status: 400, message: 'prompt is too long: 210000 tokens > 200000 maximum' }],
    ['中文 超出上下文窗口', { code: 'INVALID_REQUEST', status: 400, message: '请求超出模型上下文窗口限制' }],
  ];
  for (const [label, error] of positives) {
    const { record, manager, calls } = fixture({ mode: 'task', turns: 5, used: 1000, estimate: 1000 });
    const handler = createOutboundHandler(manager, {}, { dataRoot: root, sessionRotate: true, appId: 'fixture' }, silent);
    try { await handler({ header: { id: record.sessionId } }, { type: 'turn/end', data: { reason: { kind: 'error', error } } }); }
    finally { handler.dispose(); }
    check('真溢出自动换档：' + label, calls.length === 1 && calls[0] === 'context-overflow', `calls=${JSON.stringify(calls)}`);
  }
  {
    const {record,manager,calls}=fixture({estimate:10000});
    const sess=record.agent.session,events=new Map(),original=sess.eventAt;
    sess.eventAt=i=>events.get(i)||original(i);
    sess.append=(type,payload,opts)=>{
      const seq=1001+events.size;events.set(seq,{type,...payload});
      if(opts?.surfaceOp){
        const a=sess.surface.nodes, start=a.indexOf(opts.surfaceOp.startSeq);
        a.splice(start,a.indexOf(opts.surfaceOp.endSeq)-start+1,seq);
      }
      return {seq};
    };
    const h=createOutboundHandler(manager,{}, {dataRoot:root,sessionRotate:true,appId:'fixture'},silent);
    const end=()=>h({header:{id:record.sessionId}},{type:'turn/end',data:{reason:{kind:'error',error:positives[0][1]}}});
    try{
      await end();
      check('先压缩：缩短投影保留 SID 和最近消息',calls.length===0 && events.size===4 && sess.surface.nodes.length<20 && sess.surface.nodes.at(-1)===100);
      await end();await end();
      check('再次溢出最多换一次',calls.length===1);
    }finally{h.dispose()}
  }
  // 预算：同一会话 10 分钟内第二次溢出不再重复 forceRotate
  {
    const { record, manager, calls } = fixture({ mode: 'task', turns: 5, used: 1000, estimate: 1000 });
    const handler = createOutboundHandler(manager, {}, { dataRoot: root, sessionRotate: true, appId: 'fixture' }, silent);
    const ev = { kind: 'error', error: { code: 'context_length_exceeded', message: 'maximum context length' } };
    try {
      await handler({ header: { id: record.sessionId } }, { type: 'turn/end', data: { reason: ev } });
      await handler({ header: { id: record.sessionId } }, { type: 'turn/end', data: { reason: ev } });
    } finally { handler.dispose(); }
    check('同一会话 10 分钟内真溢出只自动换档一次', calls.length === 1, `calls=${calls.length}`);
  }

  // 5) 分类器细项（结构化/嵌套/大小写/状态码）
  const cls = [
    ['code context_length_exceeded', { code: 'context_length_exceeded' }, true],
    ['嵌套 code uppercase', { error: { cause: { code: 'CONTEXT_LENGTH_EXCEEDED' } } }, true],
    ['429 + 含 maximum context', { status: 429, message: 'maximum context length' }, false],
    ['413 + attachment', { status: 413, message: 'attachment too large' }, false],
    ['generic context canceled', { code: 'TRANSPORT', message: 'context canceled' }, false],
  ];
  for (const [label, obj, expected] of cls) {
    const got = classifyTurnFailure(obj).overflow;
    check('分类器：' + label + ' → ' + expected, got === expected, 'got=' + got);
  }
} catch (e) {
  check('夹具异常：' + (e && e.message ? e.message : String(e)), false);
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.DSH_HOME;
  delete process.env.QQBOT_SESSION_MAX_TURNS;
}

console.log(seen.join('\n'));
console.log('\n通过 ' + (checks - failed) + ' 项，失败 ' + failed + ' 项');
process.exitCode = failed ? 1 : 0;
