/**
 * selftest-outbound-watchdog.mjs — 回合看门狗不能按“总时长”误杀正常长任务
 *
 * 事故（2026-12-26）：出视频时工具在正常跑，回合刚过 15 分钟就被看门狗 cancel，
 * 出图子进程被一起带走。修复后判据是“连续无进展且没有工具在跑”，而不再是墙钟总时长。
 *
 * 覆盖：
 *   1. 真正卡住（无进展、无工具）→ 仍然取消，防止会话永久堵死；
 *   2. 工具在跑（即使总时长远超阈值）→ 不取消；
 *   3. 工具结果回来后进度刷新，再经过完整无进展窗口才取消；
 *   4. 文字进展也会刷新进度，不会因总时长老取消；
 *   5. 正常 turn/end 清掉未完成工具记录，之后不会误取消下一回合。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const { createOutboundHandler } = await import(pathToFileURL(join(REPO, 'dist', 'transport', 'outbound.js')).href);
const silent = { info() {}, warn() {}, debug() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const root = mkdtempSync(join(tmpdir(), 'ob-watchdog-'));
process.env.QQBOT_TURN_TIMEOUT_MS = '150';
process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS = '20';

let checks = 0, failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  if (!cond) failed += 1;
  seen.push((cond ? '  ✓ ' : '  ✗ ') + title + (detail ? '  ' + detail : ''));
}

function fixture(startedAgoMs = 0) {
  const sessionId = randomUUID();
  const sessionKey = 'group:' + sessionId;
  let cancelled = 0;
  const record = {
    sessionKey, sessionId, scope: 'group', peerId: 'fixture',
    replyTarget: { scope: 'group', targetId: 'fixture', msgId: '' },
    turnActive: true,
    turnStartedAt: Date.now() - startedAgoMs,
    lastActivity: Date.now() - 5000,
    agent: { cancel() { cancelled += 1; } },
  };
  return {
    record, sessionId,
    manager: {
      sessions: new Map([[sessionKey, record]]),
      findBySessionId: (id) => (id === sessionId ? record : undefined),
    },
    get cancelled() { return cancelled; },
  };
}

function make(f) {
  return createOutboundHandler(f.manager, {}, { dataRoot: root, appId: 'fixture' }, silent);
}
const session = (f) => ({ header: { id: f.sessionId } });
const toolCall = (id, name = 'pwsh') => ({ type: 'tool/call', data: { callId: id, name, arguments: '{}' } });
const toolResult = (id) => ({ type: 'tool/result', data: { message: { source: { callId: id } } } });

try {
  // 1) 真正卡死：无进展、无工具 → 仍然取消
  {
    const f = fixture(5000);
    const h = make(f);
    try { await sleep(90); } finally { h.dispose(); }
    check('无进展无工具仍会取消', f.cancelled === 1 && f.record.turnActive === false, `cancelled=${f.cancelled}`);
  }

  // 2) 工具在跑：总时长远超阈值也不能取消
  {
    const f = fixture(0);
    const h = make(f);
    try {
      const before = f.record.lastActivity;
      h(session(f), toolCall('call-long-1'));
      check('工具事件会刷新会话活动时间（闲置回收不把活回合当闲置）', f.record.lastActivity > before, `${before} → ${f.record.lastActivity}`);
      await sleep(420);
      check('工具执行中不按总时长取消', f.cancelled === 0 && f.record.turnActive === true, `cancelled=${f.cancelled} active=${f.record.turnActive}`);
      // 3) 工具结果回来 → 刷新进度；未满无进展窗口不取消，满了才取消
      h(session(f), toolResult('call-long-1'));
      await sleep(70);
      check('工具返回后立即续命，不误判卡死', f.cancelled === 0 && f.record.turnActive === true, `cancelled=${f.cancelled}`);
      await sleep(150);
      check('工具结束且超过无进展窗口后，看门狗仍有效', f.cancelled === 1 && f.record.turnActive === false, `cancelled=${f.cancelled}`);
    } finally { h.dispose(); }
  }

  // 4) 文字进展刷新进度：起跑时间很老，但刚出字 → 不取消
  {
    const f = fixture(5000);
    const h = make(f);
    try {
      h(session(f), { type: 'assistant/message', data: { message: { content: [] } } });
      await sleep(80);
      check('刚有文字事件时不按旧起跑时间取消', f.cancelled === 0 && f.record.turnActive === true, `cancelled=${f.cancelled}`);
      await sleep(130);
      check('文字停更超过窗口后仍能识别真正卡死', f.cancelled === 1 && f.record.turnActive === false, `cancelled=${f.cancelled}`);
    } finally { h.dispose(); }
  }

  // 5) 正常 turn/end 清掉未完成工具记录，下一回合不再受旧工具影响
  {
    const f = fixture(0);
    const h = make(f);
    try {
      h(session(f), toolCall('call-orphan'));
      h(session(f), { type: 'turn/end', data: { reason: { kind: 'completed' } } });
      await sleep(60);
      check('turn/end 后旧工具记录已清、不会误取消', f.cancelled === 0 && f.record.turnActive === false, `cancelled=${f.cancelled}`);
      f.record.turnActive = true;
      f.record.turnStartedAt = Date.now() - 5000;
      await sleep(90);
      check('下一回合若真卡住仍会被取消（旧工具不永久豁免）', f.cancelled === 1, `cancelled=${f.cancelled}`);
    } finally { h.dispose(); }
  }
  // 6) 取消不确认时不能释放许可：持久化隔离在途项，只有独立恢复确认旧执行者停止后才继续队列
  {
    const rb = await import(pathToFileURL(join(REPO, 'dist', 'features', 'resource-budget.js')).href);
    rb.setResourceGuardEnabled(true, 1);
    process.env.QQBOT_CANCEL_BUDGET_MS = '80';
    const sym = Symbol.for('qqbot.turn-recovery.v1');
    let stopRecovery;
    let captured;
    globalThis[sym] = (info) => new Promise((resolve) => { stopRecovery = resolve; captured = info; });
    try {
      const f = fixture(5000);
      let cancelled = 0;
      f.record.agent = {
        followup() {},
        cancel() { cancelled += 1; return Promise.reject(new Error('fixture cancel rejected')); },
        whenIdle() { return false; },
      };
      const lease = await rb.reserveTurn(f.record, f.record.agent);
      rb.submitTurn(lease, {});
      const next = { sessionKey: 'group:next-after-stall', agent: { followup() {} } };
      const waiting = rb.reserveTurn(next, next.agent, true);
      const h = make(f);
      try {
        for (let i = 0; i < 40 && !captured; i++) await sleep(25);
        check('取消失败且持续无响应会进入隔离恢复', !!captured && cancelled >= 1 && captured.reason === 'cancel-rejected', `cancelled=${cancelled} reason=${captured && captured.reason}`);
        check('隔离期间保留唯一许可且后续请求仍排队', rb.loadState().active === 1 && rb.loadState().waiting === 1, JSON.stringify(rb.loadState()));
        stopRecovery({ stopped: true });
        const got = await Promise.race([waiting, sleep(250).then(() => null)]);
        check('确认旧执行者停止后才推进后续队列且峰值仍为 1', !!got && rb.loadState().active === 1, JSON.stringify(rb.loadState()));
        if (got) rb.releaseTurn(next, got);
      } finally { delete globalThis[sym]; delete process.env.QQBOT_CANCEL_BUDGET_MS; h.dispose(); }
    } finally {
      if (globalThis[sym] === undefined) { /* already removed */ }
    }
  }
  {
    const f=fixture(5000);
    f.record.agent.cancel=()=>Promise.reject(Error('legacy cancellation rejected'));
    const h=make(f);
    try {
      await sleep(120);
      check('旧回合无许可时异步取消拒绝不导致进程退出', !f.record.turnActive);
    } finally { h.dispose(); }
  }
  // 第一次取消拒绝，第二次结束但宿主不再发 turn/end。不能等 30 秒通用探针。
  {
    const rb = await import('../dist/features/resource-budget.js');
    const f = fixture(5000);
    let attempts = 0, recovery = 0;
    const sym = Symbol.for('qqbot.turn-recovery.v1');
    globalThis[sym] = () => { recovery++; return {queued:false}; };
    process.env.QQBOT_CANCEL_BUDGET_MS = '120';
    f.record.agent = {
      followup() {},
      cancel() { if (++attempts === 1) return Promise.reject(Error('first cancel rejected')); },
      whenIdle() { return attempts === 2; },
    };
    const lease = await rb.reserveTurn(f.record, f.record.agent);
    rb.submitTurn(lease, {});
    const next = {agent:{followup(){}}};
    const waiting = rb.reserveTurn(next,next.agent,true);
    const h = make(f);
    try {
      const got = await Promise.race([waiting, sleep(800).then(()=>null)]);
      check('二次取消确认空闲后继续，不重复取消或重启', !!got && attempts===2 && !recovery && rb.loadState().active===1);
      if (got) rb.releaseTurn(next,got);
    } finally { delete globalThis[sym]; delete process.env.QQBOT_CANCEL_BUDGET_MS; h.dispose(); }
  }
} catch (e) {
  check('夹具异常：' + (e && e.message ? e.message : String(e)), false);
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.QQBOT_TURN_TIMEOUT_MS;
  delete process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS;
}

console.log(seen.join('\n'));
console.log('\n通过 ' + (checks - failed) + ' 项，失败 ' + failed + ' 项');
process.exitCode = failed ? 1 : 0;
