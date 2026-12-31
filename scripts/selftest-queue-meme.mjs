#!/usr/bin/env node
/**
 * selftest-queue-meme.mjs — 排队合并 / 入站去重 / 梗信号 的自测（2026-12-13）
 *
 *   node scripts/selftest-queue-meme.mjs
 *
 * 覆盖这次改动的四块纯逻辑（不连 QQ、不碰真实数据根）：
 *   1) queued-followup：短窗口合并、重复正文去重、回合忙延后、空闲后一次发出；
 *   2) inbound-dedupe：同 messageId 命中；同内容/同时间戳但换了 messageId 也要命中；
 *      真正的新消息（时间戳不同）不误杀；
 *   3) meme-signals：聚众笑/连发图 → 接梗提示；有人难受 → 绝不玩梗；
 *   4) ab-understand：卡片/图视频/纯笑/分享/难受 的分类，以及卡片噪音行摘除；
 *   5) style-layer：worldbook 的 kb:memes 能并进梗候选，按关键词检索得到。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const { InboundDedupe } = await import('../dist/features/inbound-dedupe.js');
const { releaseTurn } = await import('../dist/features/resource-budget.js');
const {
  queueFollowup, flushQueuedFollowup, pendingQueueSize, resetQueuedFollowups, shouldQueueInbound,
} = await import('../dist/features/queued-followup.js');
const { analyzeBatch, buildBatchHint, isEchoOnly } = await import('../dist/features/meme-signals.js');
const { worldbookMemesOf, loadStyleTables, findMemes, buildStylePrompt, softenText } = await import('../dist/features/style-layer.js');
const { OutboundBuffer } = await import('../dist/transport/outbound-buffer.js');
const { intentOf, stripCardNoise } = await import('../dshqqbot/.qqbot-extensions/inbound/ab-understand.mjs');

let failed = 0;
let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`✓ ${name}`);
}
function bad(name, detail) {
  failed += 1;
  console.error(`✗ ${name}${detail ? `\n    ${detail}` : ''}`);
}
function eq(name, actual, expected) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) ok(name);
  else bad(name, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function truthy(name, v) {
  if (v) ok(name);
  else bad(name, `期望真值，实际 ${JSON.stringify(v)}`);
}
function falsy(name, v) {
  if (!v) ok(name);
  else bad(name, `期望假值，实际 ${JSON.stringify(v)}`);
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// ── 1. queued-followup ───────────────────────────────────────────────────────
{
  resetQueuedFollowups();
  const sent = [];
  const agent = { followup: (m) => sent.push(m), whenIdle: () => true };
  const rec = { sessionKey: 'k1', turnActive: false };
  const makeMessage = (opts) => ({ content: opts.content, source: opts.source });
  eq('排队：第一条入队', queueFollowup({ agent, record: rec, key: 'k1', text: '第一条', windowMs: 15, taskId: 'goal-1', makeMessage }), 'queued');
  eq('排队：第二条入队', queueFollowup({ agent, record: rec, key: 'k1', text: '第二条', windowMs: 15, taskId: 'goal-1', makeMessage }), 'queued');
  eq('排队：窗口内 2 条待发', pendingQueueSize('k1'), 2);
  truthy('排队：待发期间标记 queuedFollowupPending（debounce 会先让路）', rec.queuedFollowupPending === true);
  await flushQueuedFollowup('k1');
  eq('排队：合并成 1 次 followup', sent.length, 1);
  truthy('排队：正文包含两条', typeof sent[0]?.content?.[0]?.text === 'string'
    && sent[0].content[0].text.includes('第一条') && sent[0].content[0].text.includes('第二条'));
  truthy('排队：发出后置回合忙', rec.turnActive === true);
  falsy('排队：发出后清掉待发标记', rec.queuedFollowupPending);
  eq('排队：发送后队列清空', pendingQueueSize('k1'), 0);

  // 回合忙：新消息先压住，不发；回合结束后合并成一条
  queueFollowup({ agent, record: rec, key: 'k1', text: '回合中的消息', windowMs: 5, makeMessage });
  await flushQueuedFollowup('k1');
  eq('排队：回合忙时先不发', sent.length, 1);
  eq('排队：回合忙时留在队列里', pendingQueueSize('k1'), 1);
  releaseTurn(rec); // 模拟真实 turn/end：归还单并发许可后再继续
  rec.turnActive = false;
  await flushQueuedFollowup('k1');
  eq('排队：回合结束后补发 1 条', sent.length, 2);

  // 重复正文去重
  resetQueuedFollowups();
  const sent2 = [];
  const agent2 = { followup: (m) => sent2.push(m), whenIdle: () => true };
  eq('去重：首次入队', queueFollowup({ agent: agent2, key: 'k2', text: '同一句提醒', dedupeMs: 60_000, windowMs: 5, makeMessage }), 'queued');
  eq('去重：30s 内重复被丢弃', queueFollowup({ agent: agent2, key: 'k2', text: '同一句提醒', dedupeMs: 60_000, windowMs: 5, makeMessage }), 'dup');
  await flushQueuedFollowup('k2');
  eq('去重：只发一条', sent2.length, 1);
  resetQueuedFollowups();
  const sent2b = [];
  const agent2b = { followup: (m) => sent2b.push(m), whenIdle: () => true };
  eq('去重：队列内首条', queueFollowup({ agent: agent2b, key: 'k2b', text: '队列里的同一句', dedupeMs: 0, windowMs: 60_000, makeMessage }), 'queued');
  eq('去重：还没发出去的同文不重复入队', queueFollowup({ agent: agent2b, key: 'k2b', text: '队列里的同一句', dedupeMs: 0, windowMs: 60_000, makeMessage }), 'dup');
  eq('去重：队列里仍只有一条', pendingQueueSize('k2b'), 1);
  await flushQueuedFollowup('k2b');
  eq('去重：队列内同文只发一条', sent2b.length, 1);

  // turnActive 刚复位、队列还在等 drain 的间隙：待发队列也必须算“忙”（否则新消息会拆成第二个回合）
  resetQueuedFollowups();
  const sent3 = [];
  const agent3 = { followup: (m) => sent3.push(m), whenIdle: () => true };
  const rec3 = { sessionKey: 'k3q', turnActive: false };
  queueFollowup({ agent: agent3, record: rec3, key: 'k3q', text: '队列里的旧消息', windowMs: 60_000, taskId: 'goal-3q', makeMessage });
  truthy('合并：待发队列未 drain 时也算忙', shouldQueueInbound(rec3, 'k3q'));
  rec3.turnActive = false;
  queueFollowup({ agent: agent3, record: rec3, key: 'k3q', text: '间隙里进来的新消息', windowMs: 60_000, taskId: 'goal-3q', makeMessage });
  eq('合并：新旧消息同一队列', pendingQueueSize('k3q'), 2);
  await flushQueuedFollowup('k3q');
  eq('合并：drain 时合成一条', sent3.length, 1);
  truthy('合并：正文两条都在', sent3[0].content[0].text.includes('旧消息') && sent3[0].content[0].text.includes('新消息'));

  // 不可用 agent 不抛
  eq('排队：无 followup 返回 no-followup', queueFollowup({ key: 'k3', text: 'x' }), 'no-followup');
  resetQueuedFollowups();
}

// ── 2. inbound-dedupe ────────────────────────────────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-dedupe-'));
  try {
    const d = new InboundDedupe({ dataRoot: dir, ttlSec: 120 });
    const m = { messageId: 'A', senderId: 's1', timestamp: '2026-12-13T10:00:00.000Z', content: '在吗' };
    falsy('去重：首次放行', d.hit(m));
    truthy('去重：同 messageId 第二次命中', d.hit({ ...m }));
    truthy('去重：换了 messageId 但同内容同时间戳也命中', d.hit({ ...m, messageId: 'B' }));
    falsy('去重：时间戳不同 = 新消息，不误杀', d.hit({ ...m, messageId: 'C', timestamp: '2026-12-13T10:00:05.000Z' }));
    falsy('去重：没有 messageId 时按指纹兜底（首次）', d.hit({ senderId: 's2', timestamp: '2026-12-13T10:01:00.000Z', content: '哈哈' }));
    truthy('去重：没有 messageId 时按指纹兜底（重复）', d.hit({ senderId: 's2', timestamp: '2026-12-13T10:01:00.000Z', content: '哈哈' }));
    falsy('去重：空消息直接放行', d.hit({}));
  }
  finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── 3. meme-signals ─────────────────────────────────────────────────────────
{
  const batch = [
    { msg: { senderId: 'a', content: '哈哈哈哈' } },
    { msg: { senderId: 'b', content: '笑死' } },
    { msg: { senderId: 'c', content: '草', attachments: [{ content_type: 'image/png' }] } },
  ];
  const sig = analyzeBatch(batch);
  eq('梗信号：识别 3 个发送者', sig.senders, 3);
  eq('梗信号：识别 1 个媒体', sig.media, 1);
  const hint = buildBatchHint(sig);
  truthy('梗信号：聚众笑/发图 → 给接梗提示', hint.includes('接梗') && hint.includes('跟着乐'));
  const sad = analyzeBatch([
    { msg: { senderId: 'a', content: '今天好累啊，崩溃了' } },
    { msg: { senderId: 'b', content: '哈哈哈哈' } },
    { msg: { senderId: 'c', content: '笑死' } },
  ]);
  eq('梗信号：有人难受 → 一个字都不加', buildBatchHint(sad), '');
  const burst = analyzeBatch([
    { msg: { senderId: 'a', content: '', attachments: [{ content_type: 'image/png' }] } },
    { msg: { senderId: 'a', content: '', attachments: [{ content_type: 'video/mp4' }] } },
  ]);
  truthy('梗信号：连发两个图/视频 → 提醒别逐条点评', buildBatchHint(burst).includes('逐条点评'));
  truthy('纯复读识别：哈哈哈', isEchoOnly('哈哈哈哈哈'));
  falsy('纯复读识别：带内容的句子不算', isEchoOnly('哈哈哈哈这个也太离谱了'));
}

// ── 4. ab-understand ────────────────────────────────────────────────────────
{
  const cardText = '摘要: 今天分享古老的补锅方法\nsource: 哔哩哔哩\nsource_logo: https://open.gtimg.cn/open/app_icon.png\npreview: https://qq.ugcimg.cn/preview.jpg';
  eq('听懂：分享卡片', intentOf({ message: { content: cardText, senderId: 'x' } })?.kind, 'cardShare');
  const stripped = stripCardNoise(cardText);
  falsy('听懂：卡片噪音行被摘掉', /source_logo:|preview:/.test(stripped));
  truthy('听懂：卡片正文保留', stripped.includes('摘要') && stripped.includes('source:'));
  eq('听懂：梗图', intentOf({ message: { content: '', senderId: 'x', attachments: [{ content_type: 'image/png' }] } })?.kind, 'mediaShare');
  eq('听懂：视频', intentOf({ message: { content: '', senderId: 'x', attachments: [{ content_type: 'video/mp4' }] } })?.kind, 'mediaShare');
  eq('听懂：带图但要她排错 → 不当分享哄', intentOf({ message: { content: '这个报错怎么解决', senderId: 'x', attachments: [{ content_type: 'image/png' }] } }), null);
  eq('听懂：纯笑/起哄', intentOf({ message: { content: '哈哈哈哈哈哈哈', senderId: 'x' } })?.kind, 'laugh');
  eq('听懂：求安慰优先于笑', intentOf({ message: { content: '好累啊，笑不出来了', senderId: 'x' } })?.kind, 'comfort');
  eq('听懂：普通分享', intentOf({ message: { content: '今天刷到一个超好玩的', senderId: 'x' } })?.kind, 'share');
  eq('听懂：普通提问不加提示', intentOf({ message: { content: '几点开饭', senderId: 'x' } }), null);
}

// ── 5. style-layer（worldbook 梗合并 + 分享提示）──────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-style-'));
  try {
    mkdirSync(join(dir, '.qqbot-extensions'), { recursive: true });
    writeFileSync(join(dir, '.qqbot-extensions', 'worldbook.json'), JSON.stringify({
      entries: [
        { id: 'kb:memes:0', keys: ['破防'], text: '破防 = 被戳中痛处、绷不住了。可回「这就破防了？」' },
        { id: 'kb:memes:1', keys: ['吃瓜'], text: '吃瓜 = 围观八卦。可以回「瓜子分我一把」' },
        { id: 'meme', keys: ['哈哈'], text: '这是行为规则，不是梗候选' },
      ],
    }), 'utf8');
    const wb = worldbookMemesOf(dir);
    eq('梗库：只收 kb:memes（2 条）', wb.length, 2);
    const tables = loadStyleTables(dir);
    truthy('梗库：已并入 tables.memes', tables.memes.some((m) => m.meme === '破防'));
    const picks = findMemes('我破防了', tables, { limit: 2 });
    truthy('梗库：命中「破防」', picks.some((m) => m.meme === '破防'));
    const prompt = buildStylePrompt({ dataRoot: dir, config: {}, context: '[图片] 哈哈哈哈 笑死 草' });
    truthy('风格层：分享/聚众提示已加入', /分享|集体笑|玩梗/.test(prompt));
    // 违禁词硬约束：短句削完只剩一两个字时，绝不能把违禁词原样放回去
    eq('违禁词：短句命中 → 整条省略号（不回退原文）', softenText('这是人工智能', tables).text, '……');
    eq('违禁词：纯违禁词 → 省略号', softenText('人工智能', tables).text, '……');
    eq('违禁词：长句只削词', softenText('我觉得人工智能不错', tables).text, '我觉得不错');
    eq('风格：普通短句原样保留', softenText('短句', tables).text, '短句');
    // 正文主链路（OutboundBuffer.flush）必须真的走到风格层，而不是只有 send() 那条路
    {
      const sent = [];
      const bot = { sendMarkdown: async (_t, text) => { sent.push(text); } };
      const logger = { info() { }, debug() { }, warn() { }, error() { } };
      const rec = { sessionKey: 'style-buf', replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 'm1' } };
      const cfg = { dataRoot: dir, cwd: dir, styleLayerOn: true, stylePostProcessOn: true };
      const buf = new OutboundBuffer(rec, bot, 500, logger, false, dir, undefined, undefined, undefined, undefined, cfg);
      buf.append('这是人工智能');
      await buf.flush();
      eq('出站：正文主链路也拦违禁词', sent, ['……']);
    }
  }
  finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
if (failed > 0)
  process.exitCode = 1;
