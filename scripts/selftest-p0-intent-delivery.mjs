#!/usr/bin/env node
/**
 * selftest-p0-intent-delivery.mjs — P0-A 逐条意图交付验收
 *
 * 正例：debounceLayer -> handleInbound -> queued-followup/turn 提交 -> outbound/假发件回执，
 * 每条输入独立 traceId/预期结果；检查合并边界、归属、互斥归类，模型结束不算送达，未知写结果不重发。
 * 负例：--negative 让假模型“保留两个编号只回答第二个”，测试必须失败并准确报告漏掉的第一条意图；
 * 产品台账同时把无法归属的批次留在待核对，不写成平台确认。
 *
 *   node scripts/selftest-p0-intent-delivery.mjs            # 全量（含负例子进程校验）
 *   node scripts/selftest-p0-intent-delivery.mjs --negative # 直接看负例失败退出码 2
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const url = s => 'data:text/javascript,' + encodeURIComponent(s);
const stub = url('export const createUserMessage=x=>x');
register(url("export async function resolve(n,c,next){return n==='@deepseek-ai/dsh-llm'?{shortCircuit:true,url:" + JSON.stringify(stub) + "}:next(n,c)}"));

const logger = { info() {}, debug() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const v = await fn();
    if (v) return v;
    await sleep(20);
  }
  throw new Error('timeout waiting for ' + label);
}
const mod = await import('../dist/features/resource-budget.js');
const { handleInbound } = await import('../dist/transport/inbound.js');
const { createOutboundHandler } = await import('../dist/transport/outbound.js');
const { debounceLayer, resetDebounceDispatchedForTest } = await import('../dist/gateway/debounce.js');
const { queueFollowup, flushQueuedFollowup, pendingQueueSize, resetQueuedFollowups } = await import('../dist/features/queued-followup.js');
const { registerIntent, recordIntentState, listIntents, intentSummary } = await import('../dist/features/intent-delivery.js');
const { mergedMessages, originalMessage } = await import('../dist/features/catchup.js');

// ── 负例：故意让假模型保留两个编号只回答第二个 ──────────────────────────────
if (process.argv.includes('--negative')) {
  const root = mkdtempSync(join(tmpdir(), 'p0-neg-'));
  process.env.DSH_HOME = root;
  try {
    const appId = 'neg-account';
    const config = {
      appId, dataRoot: root, cwd: root, sessionRotate: false, catchup: { enabled: false },
      outboundMode: 'passive', textChunkLimit: 2000,
      styleLayerOn: false, stylePostProcessOn: false, styleRefineOn: false,
    };
    const target = {
      scope: 'group', targetId: 'g-neg', msgId: 'neg-m1', appId, traceId: 'TRACE-NEG-2',
      originals: [
        { msgId: 'neg-m1', scope: 'group', targetId: 'g-neg', requester: 'userA', traceId: 'TRACE-NEG-1', role: 'current' },
        { msgId: 'neg-m2', scope: 'group', targetId: 'g-neg', requester: 'userB', traceId: 'TRACE-NEG-2', role: 'current' },
      ],
      [mergedMessages]: ['neg-m1', 'neg-m2'],
    };
    for (const o of target.originals) {
      registerIntent({ dataRoot: root, appId, scope: 'group', peerId: 'g-neg', msgId: o.msgId, traceId: o.traceId, requester: o.requester });
      recordIntentState({ dataRoot: root, appId, scope: 'group', peerId: 'g-neg', ids: [o.msgId], state: 'submitted', reason: 'host_accepted' });
    }
    const outbox = [];
    const bot = { sendMarkdown: async (t, text) => { outbox.push({ target: { scope: t.scope, targetId: t.targetId, msgId: t.msgId }, text }); return { id: 'neg-out-' + outbox.length }; } };
    const record = {
      sessionKey: 'qqbot:neg-account:group:g-neg', sessionId: 'sid-neg', scope: 'group', peerId: 'g-neg',
      replyTarget: target, turnActive: true, turnStartedAt: Date.now(), agent: { cancel() {} },
    };
    const manager = { sessions: new Map([[record.sessionKey, record]]), findBySessionId: id => id === record.sessionId ? record : undefined };
    const handler = createOutboundHandler(manager, bot, config, logger);
    try {
      // 假模型故意只保留/回答第二个编号，第一条意图丢失。
      const reply = '已处理 编号2 结果=OK-NEG-2';
      handler({ header: { id: record.sessionId } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } });
      await waitFor(() => outbox.length >= 1, 'negative outbox');
      await sleep(30);
      handler({ header: { id: record.sessionId } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      await sleep(30);
    } finally { handler.dispose(); }
    const expected = [
      { traceId: 'TRACE-NEG-1', intent: '编号1', token: '结果=OK-NEG-1' },
      { traceId: 'TRACE-NEG-2', intent: '编号2', token: '结果=OK-NEG-2' },
    ];
    const allText = outbox.map(o => o.text).join('\n');
    const missing = expected.filter(e => !allText.includes(e.token));
    const rows = listIntents({ dataRoot: root, appId });
    const byTrace = Object.fromEntries(rows.map(r => [r.traceId, r]));
    // 产品侧不得把无法归属到单一请求者/任务的批次写成平台确认或成功。
    for (const e of expected) {
      const row = byTrace[e.traceId];
      assert(row, 'missing ledger row ' + e.traceId);
      assert.notEqual(row.category, 'platform_confirmed', 'ambiguous batch must not be confirmed: ' + e.traceId);
    }
    assert.equal(missing.length, 1, '负例应恰好漏掉第一条意图，实际 missing=' + JSON.stringify(missing));
    assert.equal(missing[0].traceId, 'TRACE-NEG-1');
    for (const m of missing) {
      console.log(`MISSED traceId=${m.traceId} intent=${m.intent} expected=${m.token}`);
    }
    console.log('NEGATIVE_REPORT ' + JSON.stringify({
      negative: true, missing,
      ledger: expected.map(e => ({ traceId: e.traceId, state: byTrace[e.traceId].state, category: byTrace[e.traceId].category })),
    }));
    process.exitCode = 2; // 故意失败：测试必须非零退出并准确报告遗漏的第一条意图
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
} else {
  let passed = 0;
  function ok(name, cond, detail = '') {
    if (!cond) { console.error('✗ ' + name + (detail ? ' — ' + detail : '')); process.exitCode = 1; throw new Error(name); }
    passed++; console.log('✓ ' + name);
  }

  mod.setResourceGuardEnabled(true, 1);
  resetDebounceDispatchedForTest();

  function makeHarness({ appId, root, debounce = {}, modelDelay = 100, botReply = '收到', rejectNumber = '5', silentNumber = '4', mode = 'answer-each' } = {}) {
    const config = {
      appId, dataRoot: root, cwd: root, sessionRotate: false, catchup: { enabled: false },
      outboundMode: 'passive', textChunkLimit: 2000,
      styleLayerOn: false, stylePostProcessOn: false, styleRefineOn: false,
      localModel: { enabled: false, valueGate: 'off' },
      behavior: { debounce: { enabled: true, silenceSec: 0.02, maxMsgs: 5, mentionDelayed: true, busySendMode: 'queue', ...debounce }, freeIntervalSec: 0 },
    };
    const h = { config, outbox: [], prompts: [], followupCalls: new Map(), activeModel: 0, maxModel: 0, records: new Map() };
    const emit = (record, raw) => h.handler({ header: { id: record.sessionId } }, raw);
    const manager = {
      sessions: h.records,
      findBySessionId: id => [...h.records.values()].find(r => r.sessionId === id),
      findByPeer: (scope, peerId) => h.records.get(appId + ':' + scope + ':' + peerId),
      async ensureChannelTools() {}, async ensureChannelContext() {}, async ensureGroupRules() {},
      async getOrCreate(scope, peerId, senderId, replyTarget) {
        const key = appId + ':' + scope + ':' + peerId;
        let record = h.records.get(key);
        if (!record) {
          record = { sessionKey: 'qqbot:' + appId + ':' + scope + ':' + peerId, sessionId: 'sid-' + appId + '-' + scope + '-' + peerId, scope, peerId, senderId, replyTarget, turnActive: false };
          record.agent = {
            cancel() {},
            followup(message) {
              const text = String(message?.content?.[0]?.text ?? '');
              const target = { ...record.replyTarget };
              const nums = [...new Set([...text.matchAll(/编号\s*(\d+)/g)].map(m => m[1]))];
              const n = nums[0] || '0';
              h.followupCalls.set(n, (h.followupCalls.get(n) || 0) + 1);
              h.prompts.push({ n, nums, traceId: target.traceId, msgId: target.msgId, text });
              if (rejectNumber && n === rejectNumber) throw Error('injected write failure');
              h.activeModel++;
              h.maxModel = Math.max(h.maxModel, h.activeModel);
              setTimeout(async () => {
                try {
                  if (silentNumber && n === silentNumber) {
                    await sleep(5);
                    emit(record, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
                    return;
                  }
                  let reply;
                  if (nums.length) {
                    const replyNums = mode === 'last-only' && nums.length > 1 ? [nums[nums.length - 1]] : nums;
                    reply = '已处理 ' + replyNums.map(x => '编号' + x + ' 结果=OK-' + x).join('；');
                  } else reply = botReply;
                  // 正常任务带一次工具回执，避免被测工作目标逻辑再触发纠正轮。
                  const callId = 'call-' + appId + '-' + n + '-' + Date.now();
                  emit(record, { type: 'tool/call', data: { callId, name: 'fixture_search', arguments: '{}' } });
                  emit(record, { type: 'tool/result', data: { message: { source: { callId }, content: [{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }] }] } } });
                  emit(record, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } });
                  await sleep(12);
                  emit(record, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
                } finally { h.activeModel--; }
              }, modelDelay);
              return undefined;
            },
          };
          h.records.set(key, record);
        }
        if (!record.turnActive && !record.queuedFollowupPending) record.replyTarget = replyTarget;
        return record;
      },
    };
    const bot = {
      sendMarkdown: async (target, text) => {
        h.outbox.push({ target: { scope: target.scope, targetId: target.targetId, msgId: target.msgId }, text, at: Date.now() });
        try { target[Symbol.for('catchup.receipt')]?.('out-' + h.outbox.length); } catch { /* ignore */ }
        return { id: 'out-' + h.outbox.length };
      },
    };
    h.manager = manager;
    h.handler = createOutboundHandler(manager, bot, config, logger);
    h.cooldownAt = new Map();
    h.debounce = debounceLayer(config, manager, logger, h.cooldownAt);
    h.ingest = async (msg, state = {}) => {
      const ctx = { message: msg, state: { mention: { wasMentioned: true }, ...state }, stop() {} };
      await h.debounce(ctx, async () => { await handleInbound(msg, manager, config, logger, ctx.state); });
      return ctx;
    };
    return h;
  }

  // ══ 场景 A：完整入口逐条实测（独立请求不合并 / 同一人独立任务分开 / 归属 / 回执 / 互斥归类）══
  {
    const root = mkdtempSync(join(tmpdir(), 'p0-intent-a-'));
    process.env.DSH_HOME = root;
    const h = makeHarness({ appId: 'acct-A', root });
    const inputs = [
      { traceId: 'TRACE-A-1', messageId: 'm-a1', senderId: 'userA', content: '帮我查一下编号1：明天的天气', expect: '编号1 结果=OK-1', outcome: 'platform_confirmed' },
      { traceId: 'TRACE-A-2', messageId: 'm-a2', senderId: 'userB', content: '帮我查一下编号2：库存数量', expect: '编号2 结果=OK-2', outcome: 'platform_confirmed' },
      { traceId: 'TRACE-A-3', messageId: 'm-a3', senderId: 'userA', content: '帮我查一下编号3：实时汇率', expect: '编号3 结果=OK-3', outcome: 'platform_confirmed' },
      { traceId: 'TRACE-A-5', messageId: 'm-a5', senderId: 'userA', content: '帮我查一下编号5：外部写入', expect: null, outcome: 'pending_review' },
      { traceId: 'TRACE-A-6', messageId: 'm-a6', senderId: 'userB', content: '帮我查一下编号6：后续任务', expect: '编号6 结果=OK-6', outcome: 'platform_confirmed' },
    ];
    try {
      for (const inp of inputs) {
        const msg = { kind: 'group', groupOpenid: 'g-main', groupName: '测试群', senderId: inp.senderId, senderName: inp.senderId, content: inp.content, messageId: inp.messageId, timestamp: new Date().toISOString(), traceId: inp.traceId };
        await h.ingest(msg);
      }
      // T1 正在跑，其余独立请求必须进入待发队列而不是被塞进同一批。
      const queuedNow = Object.fromEntries(listIntents({ dataRoot: root, appId: 'acct-A' }).map(r => [r.traceId, r.state]));
      ok('A1 首条执行中，其余独立请求显式排队', inputs.slice(1).every(i => queuedNow[i.traceId] === 'queued'), JSON.stringify(queuedNow));
      await waitFor(() => inputs.every(i => {
        const row = listIntents({ dataRoot: root, appId: 'acct-A' }).find(r => r.traceId === i.traceId);
        return row && !['received', 'queued', 'submitted', 'model_completed'].includes(row.state);
      }), 'all intents settle');
      ok('A2 实际峰值并发为 1', h.maxModel === 1, 'maxModel=' + h.maxModel);
      // 每个被执行的正常请求各自一个模型输入，绝不能把不同请求者/不同独立任务合并。
      const executedPrompts = h.prompts.filter(p => ['1', '2', '3', '6'].includes(p.n));
      ok('A3 每个模型输入只含一个编号（不同请求者/独立任务分别执行）', executedPrompts.length === 4 && executedPrompts.every(p => p.nums.length === 1), JSON.stringify(executedPrompts.map(p => ({ n: p.n, nums: p.nums }))));
      ok('A4 模型输入与原消息 ID 一一对应（不是都归到最后一人）', executedPrompts.every(p => inputs.some(i => i.messageId === p.msgId && i.traceId === p.traceId)), JSON.stringify(executedPrompts.map(p => ({ n: p.n, msgId: p.msgId, trace: p.traceId }))));
      // 假发件回执逐条核对：目标、msgId、预期答案。
      for (const inp of inputs.filter(i => i.expect)) {
        const sent = h.outbox.find(o => o.target.msgId === inp.messageId);
        ok('A5 ' + inp.traceId + ' 平台回执目标/引用/答案匹配', !!sent && sent.target.scope === 'group' && sent.target.targetId === 'g-main' && sent.text.includes(inp.expect), JSON.stringify(h.outbox));
      }
      ok('A6 提交失败的消息没有假发件回执', !h.outbox.some(o => o.target.msgId === 'm-a5'));
      ok('A7 写入失败只提交一次，不自动重发', h.followupCalls.get('5') === 1, 'calls=' + h.followupCalls.get('5'));
      const rows = listIntents({ dataRoot: root, appId: 'acct-A' });
      const byTrace = Object.fromEntries(rows.map(r => [r.traceId, r]));
      for (const inp of inputs) {
        const row = byTrace[inp.traceId];
        ok('A8 ' + inp.traceId + ' 归类唯一且符合预期', row && row.category === inp.outcome, JSON.stringify(row));
      }
      ok('A10 未知写入结果保留待核对、未计入成功', byTrace['TRACE-A-5'].category === 'pending_review' && !byTrace['TRACE-A-5'].state.includes('confirmed'));
      const summary = intentSummary({ dataRoot: root, appId: 'acct-A' });
      ok('A11 输入数 = 互斥类别之和', summary.total === inputs.length && Object.values(summary.counts).reduce((a, b) => a + b, 0) === inputs.length, JSON.stringify(summary.counts));
      console.log('  提示：A 组逐条 trace 结果 = ' + inputs.map(i => i.traceId + ':' + byTrace[i.traceId].category).join(', '));
    } finally {
      h.handler.dispose();
      resetQueuedFollowups();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ══ 场景 A2：模型正常结束但没有任何出站回复 → 只记 incomplete，不算平台送达 ══
  {
    resetQueuedFollowups();
    const root = mkdtempSync(join(tmpdir(), 'p0-intent-quiet-'));
    process.env.DSH_HOME = root;
    const h = makeHarness({ appId: 'acct-quiet', root, silentNumber: '0', modelDelay: 10 });
    try {
      await h.ingest({ kind: 'c2c', senderId: 'quiet-user', senderName: 'quiet', content: '只是看看', messageId: 'm-quiet', timestamp: new Date().toISOString(), traceId: 'TRACE-QUIET' });
      await waitFor(() => listIntents({ dataRoot: root, appId: 'acct-quiet' }).some(r => r.state === 'model_completed'), 'quiet model end');
      const rows = listIntents({ dataRoot: root, appId: 'acct-quiet' });
      ok('A12 模型 turn/end 但无平台回执：状态 model_completed / 类别 incomplete，不是送达', rows.length === 1 && rows[0].state === 'model_completed' && rows[0].category === 'incomplete' && h.outbox.length === 0, JSON.stringify({ rows, outbox: h.outbox }));
    } finally {
      h.handler.dispose();
      resetQueuedFollowups();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ══ 场景 B：同请求者连续补充可合但保留全部原始 target；不同请求者切开 ══
  {
    resetQueuedFollowups();
    const { actorKey } = await import('../dist/features/work-goals.js');
    const root = mkdtempSync(join(tmpdir(), 'p0-intent-b-'));
    process.env.DSH_HOME = root;
    try {
      const sent = [];
      const agent = { followup: m => { sent.push(m); return undefined; } };
      const record = { sessionKey: 'qqbot:acct-merge:c2c:peer', sessionId: 'sid-merge', turnActive: false };
      const mk = (mid, user, text) => ({
        scope: 'c2c', targetId: 'peer', msgId: mid, appId: 'acct-merge', traceId: 'TR-' + mid,
        [actorKey]: user,
        originals: [{ msgId: mid, scope: 'c2c', targetId: 'peer', requester: user, traceId: 'TR-' + mid, role: 'current' }],
      });
      const opts = (mid, user, text) => ({ agent, record, key: 'sid-merge', text, taskId: 'goal-merge-1', replyTarget: mk(mid, user, text), appId: 'acct-merge', dataRoot: root, makeMessage: x => x, windowMs: 60_000 });
      queueFollowup(opts('m-b1', 'userA', '补充一：查天气'));
      queueFollowup(opts('m-b2', 'userA', '更正：地点改为杭州'));
      queueFollowup(opts('m-b3', 'userB', '我是另一位成员：查库存'));
      await flushQueuedFollowup('sid-merge');
      ok('B1 同请求者连续补充合并为一批，另一请求者未混入', sent.length === 1 && sent[0].content[0].text.includes('补充一') && sent[0].content[0].text.includes('更正') && !sent[0].content[0].text.includes('另一位成员'), sent.map(m => m.content[0].text));
      ok('B2 合并批次保留全部原始消息归属', JSON.stringify(record.replyTarget[mergedMessages]) === JSON.stringify(['m-b1', 'm-b2']) && record.replyTarget.originals?.length === 2 && record.replyTarget.originals.every(o => o.requester === 'userA'), JSON.stringify(record.replyTarget.originals));
      ok('B3 不同请求者留在队列里单独执行', pendingQueueSize('sid-merge') === 1);
      record.turnActive = false;
      await flushQueuedFollowup('sid-merge');
      ok('B4 另一位请求者独立提交且归属不变', sent.length === 2 && JSON.stringify(record.replyTarget[mergedMessages]) === JSON.stringify(['m-b3']) && record.replyTarget.originals?.[0]?.requester === 'userB', JSON.stringify(record.replyTarget));
    } finally {
      resetQueuedFollowups();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ══ 场景 C：debounce 窗口满 100 不静默丢；被拒每条有显式过载结果，整批逐条互斥归类 ══
  {
    resetQueuedFollowups();
    const root = mkdtempSync(join(tmpdir(), 'p0-intent-c-'));
    process.env.DSH_HOME = root;
    const h = makeHarness({ appId: 'acct-overflow', root, debounce: { silenceSec: 0.5, maxMsgs: 500 }, modelDelay: 30, botReply: '收到' });
    try {
      const total = 105;
      const accepted = [];
      let lastCtx;
      for (let i = 1; i <= total; i++) {
        const msg = { kind: 'group', groupOpenid: 'g-overflow', senderId: 'memberA', senderName: 'memberA', content: (i === 1 ? '' : '补充：') + '群聊消息' + i, messageId: 'ov-' + i, timestamp: new Date(Date.now() + i).toISOString(), traceId: 'TRACE-OV-' + i };
        const p = h.ingest(msg, { mention: { wasMentioned: false } });
        if (i <= 100) accepted.push(msg); else lastCtx = await p;
      }
      await sleep(5);
      const outcomes = h.debounce.getOutcomes().filter(o => o.status === 'overloaded');
      ok('C1 窗口满时不再 splice 旧消息，窗口保留 100 条', Object.values(h.debounce.getWindowSizes()).some(n => n === 100), JSON.stringify(h.debounce.getWindowSizes()));
      ok('C2 第 101-105 条各有显式过载结果与 traceId', outcomes.length === 5 && outcomes.map(o => o.messageId).join(',') === 'ov-101,ov-102,ov-103,ov-104,ov-105' && outcomes.every(o => o.reason === 'window-full' && o.traceId?.startsWith('TRACE-OV-')), JSON.stringify(outcomes));
      ok('C3 过载结果同时告知调用方 ctx.state', lastCtx?.state?.qqDebounceOutcome?.status === 'overloaded' && lastCtx.state.qqDebounceOutcome.messageId === 'ov-105');
      await waitFor(() => h.outbox.length >= 1 && listIntents({ dataRoot: root, appId: 'acct-overflow' }).some(r => r.category === 'platform_confirmed'), 'overflow batch delivered', 20000);
      await waitFor(() => {
        const rows = listIntents({ dataRoot: root, appId: 'acct-overflow' });
        return rows.length === total && rows.every(r => !['waiting', 'executing', 'incomplete'].includes(r.category));
      }, 'overflow rows finalize', 10000);
      const rows = listIntents({ dataRoot: root, appId: 'acct-overflow' });
      const sum = intentSummary({ dataRoot: root, appId: 'acct-overflow' });
      ok('C4 105 条输入全部有账（无静默丢失）', rows.length === total && new Set(rows.map(r => r.msgId)).size === total);
      ok('C5 整批逐条互斥归类：1 平台确认 + 99 合并上下文无需单独回复 + 5 过载拒绝', sum.counts.platform_confirmed === 1 && sum.counts.no_reply === 99 && sum.counts.overloaded === 5 && Object.values(sum.counts).reduce((a, b) => a + b, 0) === total, JSON.stringify(sum.counts));
      ok('C6 过载消息未被写成平台确认或待重试成功', rows.filter(r => r.category === 'overloaded').every(r => r.state === 'overloaded'));
    } finally {
      h.handler.dispose();
      resetQueuedFollowups();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ══ 场景 D：两个账号复用同一 messageId 不互相误去重；同账号同会话同 ID 仍防重 ══
  {
    resetQueuedFollowups();
    const root = mkdtempSync(join(tmpdir(), 'p0-intent-d-'));
    process.env.DSH_HOME = root;
    const a = makeHarness({ appId: 'acct-ns-A', root, debounce: { silenceSec: 0.02, maxMsgs: 5 }, modelDelay: 20, botReply: 'A收到' });
    const b = makeHarness({ appId: 'acct-ns-B', root, debounce: { silenceSec: 0.02, maxMsgs: 5 }, modelDelay: 20, botReply: 'B收到' });
    try {
      const mk = (traceId, text) => ({ kind: 'c2c', senderId: 'peer-same', senderName: '同一人', content: text, messageId: 'reuse-msg-1', timestamp: new Date().toISOString(), traceId });
      await Promise.all([a.ingest(mk('TRACE-NACC-A', '你好A账号')), b.ingest(mk('TRACE-NACC-B', '你好B账号'))]);
      // 同账号同会话同 messageId 的重复帧在窗口内被识别为 duplicate，不重复开回合。
      const dupCtx = await a.ingest(mk('TRACE-NACC-A-DUP', '你好A账号重复帧'));
      ok('D3 窗口内同账号同消息 ID 重复帧有显式 duplicate 结果', dupCtx.state.qqDebounceOutcome?.status === 'duplicate' && dupCtx.state.qqDebounceOutcome?.messageId === 'reuse-msg-1');
      await waitFor(() => a.outbox.length >= 1 && b.outbox.length >= 1, 'both accounts send');
      await sleep(50);
      const rowsA = listIntents({ dataRoot: root, appId: 'acct-ns-A' });
      const rowsB = listIntents({ dataRoot: root, appId: 'acct-ns-B' });
      ok('D1 两账号复用同一 messageId 各自派发并确认', rowsA[0]?.category === 'platform_confirmed' && rowsB[0]?.category === 'platform_confirmed' && rowsA[0]?.traceId === 'TRACE-NACC-A' && rowsB[0]?.traceId === 'TRACE-NACC-B', JSON.stringify({ rowsA, rowsB }));
      ok('D2 两个账号各自收到自己的回复', a.outbox.length === 1 && b.outbox.length === 1 && a.outbox[0].target.targetId === 'peer-same' && b.outbox[0].target.targetId === 'peer-same');
      ok('D4 重复帧没有产生第二条回复', a.outbox.length === 1 && b.outbox.length === 1);
    } finally {
      a.handler.dispose(); b.handler.dispose();
      resetQueuedFollowups();
      try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ══ 场景 E：负例控制 —— 假模型保留两个编号只答第二个，测试必须失败并准确报告第一条被漏 ══
  {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--negative'], { encoding: 'utf8', timeout: 30000 });
    const output = String(child.stdout || '') + String(child.stderr || '');
    ok('E1 假模型漏答第一条时测试确实失败（非零退出码 2）', child.status === 2, 'status=' + child.status + '\n' + output);
    ok('E2 失败报告准确指出遗漏的 traceId 与第一条意图', /MISSED traceId=TRACE-NEG-1 intent=编号1 expected=结果=OK-NEG-1/.test(output), output);
    const line = output.split(/\r?\n/).find(l => l.startsWith('NEGATIVE_REPORT '));
    ok('E3 负例中产品台账未把缺答/歧义批次写成平台确认', !!line && (() => {
      const rep = JSON.parse(line.slice('NEGATIVE_REPORT '.length));
      return rep.ledger.every(x => x.category !== 'platform_confirmed') && rep.missing.length === 1;
    })(), line || output);
    console.log('  负例控制输出：' + output.split(/\r?\n/).filter(l => l.startsWith('MISSED') || l.startsWith('NEGATIVE_REPORT')).join(' | '));
  }

  console.log(`\nPASS P0-A intent delivery: ${passed} checks (逐条 trace/归属/回执/互斥归类 + 缺答负例失败检测)`);
}
