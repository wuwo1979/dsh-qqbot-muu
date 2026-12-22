/**
 * selftest-relay-queue.mjs — U3：线B 异步 relay 队列的 ns|scope|peerId 归属
 *
 * 为什么要有这一份：
 *   v4 第 54 行要求「改 A、切 B、旧请求后到」都不能串账。线B（用户代发 / 后台通知 →
 *   插入上下文）是**唯一一条先入队、稍后异步落盘**的写入路径：
 *     入队时捕获 ns|scope|peerId → 回合结束后 drain → append 进那个会话。
 *   如果哪个环节改成「异步回调里再读一次全局 ns」，多账号下就会把 A 账号的消息
 *   写进 B 账号的会话，而且**不报错**（用户只看到上下文里多了一句莫名其妙的话）。
 *
 * 做法（不是正则搜源码）：
 *   把 settings-host.js 里的 relayQueueKey / enqueueRelayWrite / drainRelayQueue /
 *   appendOneRelayItem 抽进 Function 沙盒（依赖全部注入假实现），然后断言**实际
 *   调用 append 时拿到的 ns/scope/peerId**。
 *
 *   所有「读源码找字面量」的断言都标【弱证据】；真证据是沙盒里的行为断言。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const REPO = join(__here, '..');
const HOST = join(REPO, 'settings-host.js');
const raw = readFileSync(HOST, 'utf8');
const src = raw.split('\r\n').join('\n');

let pass = 0, fail = 0;
const rows = [];
function ok(name, fn) {
  try { fn(); pass++; rows.push(`  ✓ ${name}`); }
  catch (e) { fail++; rows.push(`  ✗ ${name}\n      ${(e && e.message) || e}`); }
}
const pending = [];
function okAsync(name, fn) { pending.push({ name, fn }); }
function eq(a, b, msg) { assert.deepEqual(a, b, `${msg}  ← 实际 ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`); }

/** 用花括号配对抽函数体（不要用 indexOf 找结尾 —— 会在嵌套处截断）
 *  ★ 2026-12-20 修：参数列表里可能有解构 `({ ns, scope })`，里面的 `}` 会把深度提前减到 0，
 *    导致只抽到函数头。所以**先跳过参数列表**，从真正的函数体 `{` 开始配对。 */
function extractFn(source, header) {
  const i = source.indexOf(header);
  if (i < 0) throw new Error(`找不到函数头: ${header}`);
  const open = source.indexOf('(', i);
  if (open < 0) throw new Error(`函数头后没有 ( : ${header}`);
  // 配对参数列表，找到它对应的 ')'
  let pd = 0, p = open;
  while (p < source.length) {
    const ch = source[p];
    if (ch === '(') pd++;
    else if (ch === ')') { pd--; if (pd === 0) break; }
    else if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch; p++;
      while (p < source.length && source[p] !== q) { if (source[p] === '\\') p++; p++; }
    }
    p++;
  }
  if (pd !== 0) throw new Error(`参数列表没配平: ${header}`);
  const j = source.indexOf('{', p);
  if (j < 0) throw new Error(`参数列表后没有函数体 { : ${header}`);
  let depth = 0, k = j;
  while (k < source.length) {
    const ch = source[k];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) break; }
    else if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch; k++;
      while (k < source.length && source[k] !== q) { if (source[k] === '\\') k++; k++; }
    }
    k++;
  }
  if (depth !== 0) throw new Error(`花括号没配平: ${header}`);
  return source.slice(i, k + 1);
}

// ★ 抽出来的是 `function f(...) {...}` / `async function f(...) {...}`，整体当一个表达式用。
//   千万别拼成 `${body}; return f` —— `{...}` 会被解析成块语句，`;` 直接 SyntaxError。
function wrap(body, ret) {
  return `return (${body});`;
}

console.log('U3 线B relay 队列归属自检\n');

// ── 沙盒：注入假 session-registry / 假 llm / 假 waitTurnIdle ──────────────
function makeSandbox(opts = {}) {
  const calls = [];              // append 实际收到的 (ns, scope, peerId, kind, text)
  const audits = [];
  const recs = new Map();        // key → 假 record
  const state = {
    appendDelayMs: opts.appendDelayMs ?? 0,
    turnIdle: opts.turnIdle ?? (() => true),
    appendThrows: opts.appendThrows ?? false,
    noGetOrCreate: opts.noGetOrCreate ?? false,
  };

  const kOf = (ns, scope, peerId) => `${ns}|${scope}|${peerId}`;

  function mkRec(ns, scope, peerId) {
    return {
      agent: {
        session: {
          append: (type, payload, meta) => {
            calls.push({ ns, scope, peerId, type, payload, meta });
            if (state.appendThrows) throw new Error('boom');
          },
        },
      },
    };
  }

  const findRecordByPeerWeb = (ns, scope, peerId) => recs.get(kOf(ns, scope, peerId));
  const getOrCreateByPeerWeb = async (ns, scope, peerId) => {
    if (state.noGetOrCreate) return undefined;
    const k = kOf(ns, scope, peerId);
    if (!recs.has(k)) recs.set(k, mkRec(ns, scope, peerId));
    return recs.get(k);
  };

  // ★ appendOneRelayItem 内部用 `await import(...)` 自己取依赖，注入形参没用。
  //   做法：把这两行动态 import 换成**注入的形参**，其余一字不动；[0] 会断言"除这两行外完全一致"。
  const IMP_REG = "const reg = await import('./dist/features/session-registry.js');";
  const IMP_LLM = "const llm = await import('@deepseek-ai/dsh-llm');";
  function liftImports(body) {
    if (!body.includes(IMP_REG)) throw new Error('appendOneRelayItem 里没找到 reg 的动态 import（实现变了，请复查本测试）');
    if (!body.includes(IMP_LLM)) throw new Error('appendOneRelayItem 里没找到 llm 的动态 import（实现变了，请复查本测试）');
    return body.split(IMP_REG).join('const reg = __inject_reg;').split(IMP_LLM).join('const llm = __inject_llm;');
  }
  const rawAppendBody = extractFn(src, 'async function appendOneRelayItem(');
  state.rawAppendBody = rawAppendBody;
  state.liftedAppendBody = liftImports(rawAppendBody);

  const relayQueueKey = new Function(wrap(extractFn(src, 'function relayQueueKey(')))();

  const relayQueues = new Map();
  const relayDraining = new Set();

  const waitTurnIdle = async () => {
    if (state.appendDelayMs) await new Promise((r) => setTimeout(r, state.appendDelayMs));
    return state.turnIdle();
  };
  const audit = (cwd, e) => audits.push(e);

  const appendOneRelayItem = new Function(
    'waitTurnIdle', '__inject_reg', '__inject_llm', 'audit',
    wrap(state.liftedAppendBody),
  )(
    waitTurnIdle,
    { findRecordByPeerWeb, getOrCreateByPeerWeb },
    { createUserMessage: ({ content, source }) => ({ role: 'user', content, source }) },
    audit,
  );

  const drainRelayQueue = new Function(
    'relayDraining', 'relayQueues', 'appendOneRelayItem', 'parsePatch', 'audit',
    wrap(extractFn(src, 'async function drainRelayQueue(')),
  )(relayDraining, relayQueues, appendOneRelayItem, () => ({ bots: [] }), audit);

  const enqueue = new Function('relayQueueKey', 'relayQueues', 'RELAY_QUEUE_MAX', 'drainRelayQueue',
    wrap(extractFn(src, 'function enqueueRelayWrite(')))(
    relayQueueKey, relayQueues, 200, drainRelayQueue);

  return { enqueue, drainRelayQueue, calls, audits, recs, relayQueues, relayDraining, state, mkRec, kOf, appendOneRelayItem };
}

// ── [0] 沙盒完整性：只换了动态 import 两行，其余一字未动 ──────────────────
ok('[0] 沙盒只替换了两行动态 import，被测函数体其余部分与原文件逐字一致', () => {
  const sb = makeSandbox();
  const rawB = sb.state.rawAppendBody;
  const liftB = sb.state.liftedAppendBody;
  // 把替换反向还原，必须与原体完全相等
  const back = liftB
    .split('const reg = __inject_reg;').join("const reg = await import('./dist/features/session-registry.js');")
    .split('const llm = __inject_llm;').join("const llm = await import('@deepseek-ai/dsh-llm');");
  eq(back, rawB, '还原后必须与原函数体逐字相同（否则沙盒测的不是生产代码）');
  assert.ok(rawB.includes('waitTurnIdle') && rawB.includes("appendFn('user/message'"),
    '抽到的确实是 appendOneRelayItem 的完整体');
  // 反向确认：如果实现里改成从这里读全局 NS，这里会立刻红
  assert.ok(!/globalThis\.__ns|__qqNsOf|process\.env\.QQ_NS/.test(rawB),
    'appendOneRelayItem 不许从全局/环境变量再取一次 ns（那会串账）');
});

// ── [0b] ★ appendOneRelayItem 解构出的 ns 不许被二次覆盖 ───────────────
ok('[0b] ★ appendOneRelayItem 的 ns/scope/peerId 解构后不再被重新赋值【弱证据·结构】', () => {
  const sb = makeSandbox();
  const body = sb.state.rawAppendBody;
  // 解构形参之后，函数体内不允许再出现对这三个名字的赋值
  const hits = [];
  for (const name of ['ns', 'scope', 'peerId']) {
    // 匹配 `ns = ` / `ns =`（赋值），但要排除 ===、==、=>、!== 以及 `const ns =`（那是新声明，也应禁止）
    const re = new RegExp(`(^|[^\\w.$])${name}\\s*=(?![=>])`, 'g');
    const decl = new RegExp(`\\b(const|let|var)\\s+${name}\\s*=`, 'g');
    let m;
    while ((m = re.exec(body)) !== null) hits.push(`${name}: ...${body.slice(Math.max(0, m.index - 24), m.index + 20).replace(/\n/g, ' ')}...`);
    if (decl.test(body)) hits.push(`${name}: 被重新声明`);
  }
  eq(hits, [], `解构出来的 ns/scope/peerId 被二次赋值 → 入队快照失效：\n      ${hits.join('\n      ')}`);
  // 行为补强：即使被覆盖成 undefined，也只应影响本 key，不影响其它 key 的记录
  const live = makeSandbox();
  live.recs.set(live.kOf('A', 'group', 'P'), live.mkRec('A', 'group', 'P'));
  live.recs.set(live.kOf('B', 'group', 'P'), live.mkRec('B', 'group', 'P'));
  live.relayQueues.set('A|group|P', [{ ns: 'A', scope: 'group', peerId: 'P', kind: 'relay', text: 'a' }]);
  live.relayQueues.set('B|group|P', [{ ns: 'B', scope: 'group', peerId: 'P', kind: 'relay', text: 'b' }]);
  return Promise.all([live.drainRelayQueue('A|group|P'), live.drainRelayQueue('B|group|P')]).then(() => {
    eq(live.calls.length, 2, '两条都写');
    eq(live.calls.map((c) => c.ns).sort(), ['A', 'B'], '各自写进自己的账号');
  });
});

// ── [1] 三要素 key 编码（行为）────────────────────────────────────────
ok('[1] relayQueueKey 把 ns|scope|peerId 三者都编进 key', () => {
  const f = new Function(wrap(extractFn(src, 'function relayQueueKey(')))();
  eq(f('im-qqbot', 'group', 'G1'), 'im-qqbot|group|G1', '主账号群');
  eq(f('im-qqbot-2', 'c2c', 'U1'), 'im-qqbot-2|c2c|U1', '二账号私聊');
  const keys = new Set([
    f('im-qqbot', 'group', 'X'),
    f('im-qqbot-2', 'group', 'X'),
    f('im-qqbot', 'c2c', 'X'),
    f('im-qqbot', 'group', 'Y'),
  ]);
  eq(keys.size, 4, '任一维度不同都应得到不同 key');
});

// ── [2] ★ 主反例：入队后 ns 变化，写入仍用入队时的值 ────────────────────
okAsync('[2] ★ 入队后全局 ns 被切走，落盘仍写进入队时的账号（不串账）', async () => {
  const sb = makeSandbox({ appendDelayMs: 5 });
  let GLOBAL_NS = 'im-qqbot-2';
  const queuedNs = GLOBAL_NS;              // 入队瞬间的快照
  sb.enqueue(queuedNs, 'group', 'G42', 'relay', '给二账号的群代发这句');
  GLOBAL_NS = 'im-qqbot';                  // 切走
  await new Promise((r) => setTimeout(r, 120));
  eq(sb.calls.length, 1, '应恰好 append 一次');
  eq(sb.calls[0].ns, 'im-qqbot-2', '必须写进入队时的账号，不是切换后的 NS');
  eq(sb.calls[0].scope, 'group', 'scope 不许串');
  eq(sb.calls[0].peerId, 'G42', 'peerId 不许串');
  eq(GLOBAL_NS, 'im-qqbot', '（前提：全局确实已经切走）');
});

okAsync('[2b] 同一时刻两个账号各有队列，drain 互不干扰', async () => {
  const sb = makeSandbox({ appendDelayMs: 3 });
  sb.recs.set(sb.kOf('im-qqbot', 'group', 'GA'), sb.mkRec('im-qqbot', 'group', 'GA'));
  sb.recs.set(sb.kOf('im-qqbot-2', 'group', 'GB'), sb.mkRec('im-qqbot-2', 'group', 'GB'));
  sb.enqueue('im-qqbot', 'group', 'GA', 'relay', 'A 的话');
  sb.enqueue('im-qqbot-2', 'group', 'GB', 'relay', 'B 的话');
  await new Promise((r) => setTimeout(r, 200));
  eq(sb.calls.length, 2, '两条都落盘');
  const byNs = Object.fromEntries(sb.calls.map((c) => [c.ns, c]));
  assert.ok(byNs['im-qqbot'], 'im-qqbot 有记录');
  assert.ok(byNs['im-qqbot-2'], 'im-qqbot-2 有记录');
  eq(byNs['im-qqbot'].peerId, 'GA', 'A 账号写 A 的 peer');
  eq(byNs['im-qqbot-2'].peerId, 'GB', 'B 账号写 B 的 peer');
  const textA = byNs['im-qqbot'].payload.content[0].text;
  const textB = byNs['im-qqbot-2'].payload.content[0].text;
  assert.ok(textA.includes('A 的话'), 'A 的正文进 A');
  assert.ok(textB.includes('B 的话'), 'B 的正文进 B');
  assert.ok(!textA.includes('B 的话'), 'A 里不许出现 B 的正文');
});

// ── [3] FIFO + 单 peer 上限 ───────────────────────────────────────────
okAsync('[3] 同一 peer 多条按入队顺序落盘（FIFO）', async () => {
  const sb = makeSandbox();
  sb.recs.set(sb.kOf('im-qqbot', 'c2c', 'U9'), sb.mkRec('im-qqbot', 'c2c', 'U9'));
  const key = 'im-qqbot|c2c|U9';
  sb.relayQueues.set(key, []);
  for (const t of ['一', '二', '三']) {
    sb.relayQueues.get(key).push({ ns: 'im-qqbot', scope: 'c2c', peerId: 'U9', kind: 'relay', text: t });
  }
  await sb.drainRelayQueue(key);
  eq(sb.calls.length, 3, '三条都落盘');
  const texts = sb.calls.map((c) => c.payload.content[0].text);
  assert.ok(texts[0].includes('一') && texts[1].includes('二') && texts[2].includes('三'),
    `顺序错：${JSON.stringify(texts)}`);
});

ok('[3b] 队列超过 RELAY_QUEUE_MAX 丢最老，不无限膨胀', () => {
  assert.ok(src.includes('const RELAY_QUEUE_MAX = 200;'), 'RELAY_QUEUE_MAX 应为 200'); //【弱证据】
  const relayQueues = new Map();
  const relayQueueKey = new Function(wrap(extractFn(src, 'function relayQueueKey(')))();
  let drained = 0;
  const enq = new Function('relayQueueKey', 'relayQueues', 'RELAY_QUEUE_MAX', 'drainRelayQueue',
    wrap(extractFn(src, 'function enqueueRelayWrite(')))(
    relayQueueKey, relayQueues, 3, () => { drained++; });
  for (const t of ['a', 'b', 'c', 'd', 'e']) enq('ns', 'group', 'P', 'relay', t);
  const q = relayQueues.get('ns|group|P');
  eq(q.length, 3, '上限 3 → 队列长度封顶');
  eq(q.map((x) => x.text), ['c', 'd', 'e'], '丢的必须是最老的（a/b）');
  eq(drained, 5, '每次入队都应触发一次 drain 机会');
});

// ── [4] busy / fail 语义 ──────────────────────────────────────────────
okAsync('[4] 回合忙（busy）→ 保留队列不丢，也不无限重试', async () => {
  const sb = makeSandbox({ turnIdle: () => false });
  sb.recs.set(sb.kOf('im-qqbot', 'group', 'GB1'), sb.mkRec('im-qqbot', 'group', 'GB1'));
  sb.enqueue('im-qqbot', 'group', 'GB1', 'relay', '忙时的话');
  await new Promise((r) => setTimeout(r, 100));
  eq(sb.calls.length, 0, '忙的时候一条都不许写');
  const q = sb.relayQueues.get('im-qqbot|group|GB1');
  assert.ok(q && q.length === 1, '队列必须保留那条消息（不许静默丢）');
  eq(q[0].text, '忙时的话', '保留的是原消息');
});

okAsync('[4b] 写失败（fail）→ 丢弃该条、继续下一条，不卡住队列', async () => {
  const sb = makeSandbox({ noGetOrCreate: true });
  sb.recs.set(sb.kOf('n', 'group', 'GOOD'), sb.mkRec('n', 'group', 'GOOD'));
  const key = 'n|group|BAD';
  sb.relayQueues.set(key, []);
  sb.relayQueues.get(key).push({ ns: 'n', scope: 'group', peerId: 'BAD', kind: 'relay', text: '会失败' });
  sb.relayQueues.get(key).push({ ns: 'n', scope: 'group', peerId: 'GOOD', kind: 'relay', text: '能成功' });
  await sb.drainRelayQueue(key);
  const q = sb.relayQueues.get(key);
  const left = q ? q.map((x) => x.peerId) : [];
  assert.ok(!left.includes('BAD'), `失败那条应被丢弃，残留：${JSON.stringify(left)}`);
  eq(sb.calls.length, 1, '成功的第二条照样落盘');
  eq(sb.calls[0].peerId, 'GOOD', '落盘的是好的那条');
});

okAsync('[4c] append 抛异常 → 记 fail，队列继续推进，不整条卡死', async () => {
  const sb = makeSandbox({ appendThrows: true });
  sb.recs.set(sb.kOf('x', 'c2c', 'P1'), sb.mkRec('x', 'c2c', 'P1'));
  const key = 'x|c2c|P1';
  sb.relayQueues.set(key, []);
  sb.relayQueues.get(key).push({ ns: 'x', scope: 'c2c', peerId: 'P1', kind: 'relay', text: '会抛' });
  await sb.drainRelayQueue(key);
  const q = sb.relayQueues.get(key);
  assert.ok(!q || q.length === 0, `抛异常那条应被丢弃，残留 ${q && q.length}`);
});

// ── [5] kind 语义：relay 带前缀、notice 不带 ───────────────────────────
okAsync('[5] kind=relay 的正文以「用户代你发送: 」开头', async () => {
  const sb = makeSandbox();
  sb.recs.set(sb.kOf('n', 'group', 'P'), sb.mkRec('n', 'group', 'P'));
  sb.relayQueues.set('n|group|P', [{ ns: 'n', scope: 'group', peerId: 'P', kind: 'relay', text: '原话' }]);
  await sb.drainRelayQueue('n|group|P');
  eq(sb.calls.length, 1, '写了一条');
  const t = sb.calls[0].payload.content[0].text;
  assert.ok(t.startsWith('用户代你发送: '), `缺前缀：${t}`);
  assert.ok(t.endsWith('原话'), '正文要在');
});

okAsync('[5b] kind=notice（后台任务结果）按原文写入，不加代发前缀', async () => {
  const sb = makeSandbox();
  sb.recs.set(sb.kOf('n', 'group', 'P'), sb.mkRec('n', 'group', 'P'));
  sb.relayQueues.set('n|group|P', [{ ns: 'n', scope: 'group', peerId: 'P', kind: 'notice', text: '[系统] 后台任务 #3 完成' }]);
  await sb.drainRelayQueue('n|group|P');
  eq(sb.calls.length, 1, '写了一条');
  const t = sb.calls[0].payload.content[0].text;
  eq(t, '[系统] 后台任务 #3 完成', 'notice 不许被改写成代发语气');
  assert.ok(!t.includes('用户代你发送'), 'notice 不能带代发前缀');
});

// ── [6] 并发 drain 去重 ───────────────────────────────────────────────
okAsync('[6] 同一 key 并发 drain 不会重复消费同一条', async () => {
  const sb = makeSandbox({ appendDelayMs: 10 });
  sb.recs.set(sb.kOf('n', 'c2c', 'P'), sb.mkRec('n', 'c2c', 'P'));
  sb.relayQueues.set('n|c2c|P', [{ ns: 'n', scope: 'c2c', peerId: 'P', kind: 'relay', text: '只该写一次' }]);
  await Promise.all([sb.drainRelayQueue('n|c2c|P'), sb.drainRelayQueue('n|c2c|P'), sb.drainRelayQueue('n|c2c|P')]);
  eq(sb.calls.length, 1, '并发 drain 只消费一次');
});

okAsync('[6b] drain 结束后 relayDraining 清空（不残留导致后续永不消费）', async () => {
  const sb = makeSandbox();
  sb.recs.set(sb.kOf('n', 'c2c', 'P'), sb.mkRec('n', 'c2c', 'P'));
  sb.relayQueues.set('n|c2c|P', [{ ns: 'n', scope: 'c2c', peerId: 'P', kind: 'relay', text: '1' }]);
  await sb.drainRelayQueue('n|c2c|P');
  eq(sb.relayDraining.size, 0, 'draining 集合必须清空');
  sb.relayQueues.set('n|c2c|P', [{ ns: 'n', scope: 'c2c', peerId: 'P', kind: 'relay', text: '2' }]);
  await sb.drainRelayQueue('n|c2c|P');
  eq(sb.calls.length, 2, '第二次仍能消费');
});

// ── [7] ★ 两个 HTTP 入口必须用解析出来的账号，不许自己重建 ns ─────────────
ok('[7] ★ /group/send 与 /chat/send 写上下文时用的是 gc.bot.id，不用 body.ns 重建【弱证据】', () => {
  const lines = src.split('\n');
  const bad = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!/appendUserRelayToPeer\(/.test(l)) continue;
    if (/String\(body\.ns\s*\|\|/.test(l)) bad.push(`${i + 1}: ${l.trim().slice(0, 110)}`);
  }
  eq(bad, [], `这些入口写上下文时自己重建了 ns，应与刚解析出的账号一致：\n      ${bad.join('\n      ')}`);
});

// ── [8] ★ 行为层：入口用 gc.bot.id 与用 body.ns 在「ns 缺省」时必须同结果 ──
ok('[8] ★ nsBot 的兜底规则决定了「空 ns」到底落到哪个账号（前提断言）【弱证据】', () => {
  // 真行为证据是 [2]/[2b]（队列归属）与 [7]（入口取值）。这条只锁住入口改写所依赖的**前提**：
  // 空 ns / 'im-qqbot' 会被归一化成同一账号 'im-qqbot'，其它非空 ns 原样保留。
  assert.ok(src.includes("const id = ns && ns !== 'im-qqbot' ? String(ns) : 'im-qqbot';"),
    'nsBot 的 id 归一化规则变了 → 请复查 /group/send 与 /chat/send 的 ns 取值');
  // 反向：确认 nsBot 真的没有把 parsePatch 依赖拿来当「空 ns → 第一个账号」的兜底
  assert.ok(!/function nsBot\([\s\S]{0,400}bots\[0\]/.test(src),
    'nsBot 不许把空 ns 兜底成 bots[0]（那会让空 ns 落到「第一个配置的账号」，与 im-qqbot 语义分叉）');
});

// ── 输出 ──────────────────────────────────────────────────────────────
for (const c of pending) {
  try { await c.fn(); pass++; rows.push(`  ✓ ${c.name}`); }
  catch (e) { fail++; rows.push(`  ✗ ${c.name}\n      ${(e && e.message) || e}`); }
}
for (const r of rows) console.log(r);
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.log('失败项：');
  for (const r of rows.filter((x) => x.startsWith('  ✗'))) {
    const lines = r.split('\n');
    console.log('  - ' + lines[0].replace(/^\s*✗\s*/, ''));
    for (const extra of lines.slice(1)) console.log('      ' + extra.trim());
  }
  process.exit(1);
}
console.log('线B relay 队列归属自检全部通过');
