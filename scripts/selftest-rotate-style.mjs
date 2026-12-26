#!/usr/bin/env node
/**
 * selftest-rotate-style.mjs — 离线自测（纯 node，不联网、不起进程）
 *
 * 覆盖三块本次改动：
 *   A 场景判定 + 换档时机：造「任务型 / 闲聊型」两份假会话，验证打分、阈值、真实 maybeRotate 的
 *     「够轮数才换 / 不够不换 / 不空闲不换 / 强制模式」四个时机；顺便验证任务型摘要带锚点。
 *   B 摘要器纯函数：协议判定/端点拼接/按参数挑最大模型/输出清洗（不联网）。
 *   C 风格层：八股腔削除、代码块保护、违禁词 strip/flag、梗检索与注入、默认词表落盘。
 *
 * 跑法：node scripts/selftest-rotate-style.mjs
 * 退出码 0 = 全过；1 = 有失败（会打印 FAIL 行）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyScenario, explainScenario, collectSessionSignals } from '../dist/features/scenario-detect.js';
import { maybeRotate, bumpTurns, summarizeInto, turnsPathOf, turnsDirOf } from '../dist/features/session-rotate.js';
import { endpointOf, pickSummaryModel, protocolOf, cleanSummary } from '../dist/features/rotate-summarizer.js';
import { buildStylePrompt, findMemes, loadStyleTables, softenText, styleDirOf } from '../dist/features/style-layer.js';

let pass = 0;
const fails = [];
function ok(cond, name, detail = '') {
    if (cond) {
        pass += 1;
        console.log('  ✓ ' + name + (detail ? '  ' + detail : ''));
    }
    else {
        fails.push(name);
        console.log('  ✗ FAIL ' + name + (detail ? '  ' + detail : ''));
    }
}
function section(t) {
    console.log('\n── ' + t + ' ' + '─'.repeat(Math.max(0, 58 - t.length)));
}
function clip(s, n) {
    const t = String(s ?? '').replace(/\s+/g, ' ');
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/** 造一个假 agent：消息 + 可选工具事件，形状对齐 flattenSession 需要的 surface/eventAt */
function agentOf(messages, toolCalls = 0) {
    const nodes = [0];
    const events = new Map();
    let seq = 1;
    for (const m of messages) {
        nodes.push(seq);
        events.set(seq, {
            type: m.role === 'assistant' ? 'assistant/message' : 'user/message',
            content: [{ type: 'text', text: m.text }],
        });
        seq += 1;
    }
    for (let i = 0; i < toolCalls; i += 1) {
        nodes.push(seq);
        events.set(seq, { type: 'tool/call', data: { name: 'read_file' } });
        seq += 1;
    }
    return { session: { surface: { nodes }, eventAt: (s) => events.get(s) } };
}

const TASK_MSGS = [
    { role: 'user', text: '帮我把 F:\\qqbot\\dist\\features\\session-rotate.js 里的换档阈值改成按场景自适应，任务型 150 轮、闲聊型 600 轮' },
    { role: 'assistant', text: '先看下现在的实现：\n```js\nconst maxTurns = config.maxTurnsPerSession ?? 60;\n```\n这个位置要改。' },
    { role: 'user', text: '嗯，那个换档阈值别忘了 token 兜底也要分场景，报错是这样的：TypeError: Cannot read properties of undefined (reading "scenario")' },
    { role: 'assistant', text: '报错在 maybeRotate 里取 state.scenario 的地方，我加一下默认值。' },
    { role: 'user', text: '还有那个换档阈值的离线自测要跑出数字，任务型/闲聊型两份假会话都要覆盖' },
    { role: 'assistant', text: '好，自测脚本我写到 scripts/selftest-rotate-style.mjs，跑完把数字贴给你。' },
    { role: 'user', text: '对了 sessionRotateMode 要能强制 task/chat，别只靠自动判定' },
    { role: 'assistant', text: '收到，auto/task/chat 三个值都支持。' },
    { role: 'user', text: '那个换档阈值再确认一下：任务型是 150 轮对吧？' },
    { role: 'assistant', text: '对，150 轮 / 30000 tokens；闲聊型 600 轮 / 45000 tokens。' },
    { role: 'user', text: '行，改完 node --check 一遍，别重启进程' },
    { role: 'assistant', text: '明白，改完逐个 node --check。' },
];

const CHAT_MSGS = [
    { role: 'user', text: '早啊' },
    { role: 'assistant', text: '早咕噜' },
    { role: 'user', text: '吃了吗' },
    { role: 'assistant', text: '吃了吃了' },
    { role: 'user', text: '哈哈哈哈这个图好好笑' },
    { role: 'assistant', text: '笑死' },
    { role: 'user', text: '困了' },
    { role: 'assistant', text: '那睡会儿' },
    { role: 'user', text: '嗯嗯' },
    { role: 'assistant', text: '晚安' },
    { role: 'user', text: '好' },
    { role: 'assistant', text: '咕噜' },
];

const CFG = {
    sessionRotateMode: 'auto',
    sessionRotateWindow: 12,
    sessionRotateTaskScore: 3,
    sessionRotateTaskTurns: 700,
    sessionRotateChatTurns: 1100,
    sessionRotateTaskTokens: 60000,
    sessionRotateChatTokens: 100000,
    maxTurnsPerSession: 60,
    sessionRotateTokens: 30000,
};

const silentLogger = { debug() { }, info() { }, warn() { }, error() { } };

/* ═══════════════════════════ A1 场景判定 ═══════════════════════════ */
section('A1 场景判定（最近 12 条信号打分）');
{
    const taskAgent = agentOf(TASK_MSGS, 6);
    const chatAgent = agentOf(CHAT_MSGS, 0);
    const sigT = collectSessionSignals(taskAgent, { msgLimit: 12 });
    const sigC = collectSessionSignals(chatAgent, { msgLimit: 12 });
    const vT = classifyScenario({ messages: sigT.messages, toolCalls: sigT.toolCalls, threshold: 3 });
    const vC = classifyScenario({ messages: sigC.messages, toolCalls: sigC.toolCalls, threshold: 3 });
    console.log('  任务型: ' + explainScenario(vT));
    console.log('  闲聊型: ' + explainScenario(vC));
    console.log('  阈值=' + CFG.sessionRotateTaskScore + '  任务型轮数=' + CFG.sessionRotateTaskTurns + '  闲聊型轮数=' + CFG.sessionRotateChatTurns);
    ok(vT.mode === 'task', '任务型会话判成 task', 'score=' + vT.score);
    ok(vC.mode === 'chat', '闲聊型会话判成 chat', 'score=' + vC.score);
    ok(vT.score >= 3 && vC.score < 3, '分数可解释且分开', 'task=' + vT.score + ' chat=' + vC.score);
    const why = (v) => (Array.isArray(v.reasons) ? v.reasons : []).map((r) => (r && typeof r === 'object' ? r.key + '+' + r.weight : String(r))).join('; ');
    ok(vT.reasons.length > 0, '给出判定理由', why(vT).slice(0, 80));
}

/* ═══════════════════════════ A2 换档时机（真调 maybeRotate） ═══════════════════════════ */
section('A2 换档时机（真调 maybeRotate，看什么时候才换）');
const rootA = mkdtempSync(join(tmpdir(), 'qqbot-rotate-'));
mkdirSync(turnsDirOf(rootA), { recursive: true });

function seedTurns(key, { turns, at, sid = 'sess-A' }) {
    writeFileSync(turnsPathOf(rootA, key), JSON.stringify({
        v: 1, sid, turns, rotating: false, summary: '', rotatedFrom: '', at, estTokens: 0, pendingIntro: '',
        scenario: '', scenarioScore: 0, scenarioWhy: '',
    }), 'utf8');
}

function fakeManager(key, agent, sid = 'sess-A') {
    return {
        sessions: new Map([[key, { sessionId: sid, agent }]]),
        forceRotate: async () => ({ sessionId: 'sess-B' }),
    };
}

async function runCase(name, { key = 'group:p1', agent, turns, idleMs, cfg = CFG }) {
    seedTurns(key, { turns, at: Date.now() - idleMs });
    const manager = fakeManager(key, agent);
    const summarize = async () => '摘要：在改换档阈值，任务型 150 轮、闲聊型 600 轮；待办还有自测没跑。';
    const res = await maybeRotate({
        manager, key, scope: 'group', peerId: 'p1', config: cfg, logger: silentLogger,
        dataRoot: rootA, now: Date.now(), summarize,
    });
    console.log('  ' + name.padEnd(44) + ' rotated=' + res.rotated + ' reason=' + (res.reason ?? '-')
        + (res.scenario ? ' scenario=' + res.scenario : '') + (res.maxTurns ? ' maxTurns=' + res.maxTurns : ''));
    return res;
}
{
    const now = Date.now();
    const r249 = await runCase('任务型 249 轮（差 1 轮）', { agent: agentOf(TASK_MSGS, 6), turns: 249, idleMs: 10 * 60 * 1000 });
    ok(r249.rotated === false && r249.reason === 'below-threshold', '任务型 249 轮不换', 'reason=' + r249.reason);

    // v21：默认 pressure-first —— 低占用时轮数不单独触发换档（旧“到轮数就换”的反例保留如下）
    const r250 = await runCase('任务型 250 轮 + 空闲 10 分钟（默认 pressure-first）', { key: 'group:t250', agent: agentOf(TASK_MSGS, 6), turns: 250, idleMs: 10 * 60 * 1000 });
    ok(r250.rotated === false && r250.reason === 'below-threshold', 'v21 默认低占用 250 轮不换档（轮数只作提醒/样本门槛）', 'reason=' + r250.reason);

    // 显式硬上限模式：sessionRotateStrictTurns=true 时才按 maxTurns 换档
    const strictCfg = { ...CFG, sessionRotateStrictTurns: true };
    const r250s = await runCase('任务型 700 轮 + 空闲（显式硬上限）', { key: 'group:t250s', agent: agentOf(TASK_MSGS, 6), turns: 700, idleMs: 10 * 60 * 1000, cfg: strictCfg });
    ok(r250s.rotated === true && r250s.strictTurns === true, '显式硬上限：任务型 700 轮真换档', 'scenario=' + r250s.scenario);
    const st250 = JSON.parse(readFileSync(turnsPathOf(rootA, 'group:t250s'), 'utf8'));
    ok(st250.turns === 0 && st250.sid === 'sess-B', '换档后计数归零、sid 指新档', 'turns=' + st250.turns + ' sid=' + st250.sid);
    ok(String(st250.pendingIntro ?? '').includes('上一段要点'), '新会话首条带「上一段要点」');
    ok(String(st250.pendingIntro ?? '').includes('session-rotate.js'), '任务型首条带文件路径锚点', clip(st250.pendingIntro, 100));
    ok(String(st250.pendingIntro ?? '').includes('在改换档阈值'), '任务型首条保留摘要主体', clip(st250.pendingIntro, 60));

    const r250hot = await runCase('任务型 700 轮 + 刚说过话(不空闲、显式硬上限)', { key: 'group:t250hot', agent: agentOf(TASK_MSGS, 6), turns: 700, idleMs: 30 * 1000, cfg: strictCfg });
    ok(r250hot.rotated === false && r250hot.reason === 'not-idle', '刚说完话不打断', 'reason=' + r250hot.reason);

    const c999 = await runCase('闲聊型 999 轮（默认）', { agent: agentOf(CHAT_MSGS, 0), turns: 999, idleMs: 10 * 60 * 1000 });
    ok(c999.rotated === false && c999.reason === 'below-threshold', '闲聊型 999 轮还不换', 'maxTurns=' + c999.maxTurns);

    const c1000 = await runCase('闲聊型 1000 轮 + 空闲（默认 pressure-first）', { key: 'group:c1000', agent: agentOf(CHAT_MSGS, 0), turns: 1000, idleMs: 10 * 60 * 1000 });
    ok(c1000.rotated === false && c1000.reason === 'below-threshold', 'v21 默认低占用 1000 轮不换档', 'reason=' + c1000.reason);

    const c1000s = await runCase('闲聊型 1100 轮 + 空闲（显式硬上限）', { key: 'group:c1000s', agent: agentOf(CHAT_MSGS, 0), turns: 1100, idleMs: 10 * 60 * 1000, cfg: strictCfg });
    ok(c1000s.rotated === true && c1000s.strictTurns === true, '显式硬上限：闲聊型 1100 轮才换', 'scenario=' + c1000s.scenario);

    const forcedChat = await runCase('强制 chat：任务会话 300 轮', { agent: agentOf(TASK_MSGS, 6), turns: 300, idleMs: 10 * 60 * 1000, cfg: { ...CFG, sessionRotateMode: 'chat' } });
    ok(forcedChat.rotated === false, '强制 chat 时任务会话 300 轮不换', 'maxTurns=' + forcedChat.maxTurns);

    const forcedTask = await runCase('强制 task：闲聊会话 250 轮（默认）', { agent: agentOf(CHAT_MSGS, 0), turns: 250, idleMs: 10 * 60 * 1000, cfg: { ...CFG, sessionRotateMode: 'task' } });
    ok(forcedTask.rotated === false, 'v21 默认：强制 task 但低占用 250 轮也不换', 'reason=' + forcedTask.reason);

    const forcedTaskStrict = await runCase('强制 task：闲聊会话 700 轮（显式硬上限）', { key: 'group:ft250s', agent: agentOf(CHAT_MSGS, 0), turns: 700, idleMs: 10 * 60 * 1000, cfg: { ...CFG, sessionRotateMode: 'task', sessionRotateStrictTurns: true } });
    ok(forcedTaskStrict.rotated === true, '显式硬上限：强制 task 时闲聊会话 700 轮就换', 'maxTurns=' + forcedTaskStrict.maxTurns);


    // bumpTurns 是轮数唯一写入点
    const b1 = bumpTurns({ dataRoot: rootA, sessionKey: 'group:p2', sid: 'sess-C' });
    const b2 = bumpTurns({ dataRoot: rootA, sessionKey: 'group:p2', sid: 'sess-C' });
    ok(b1.turns === 1 && b2.turns === 2, 'bumpTurns 逐轮 +1', b1.turns + '→' + b2.turns);
    console.log('  （本次自测基准时间 ' + new Date(now).toISOString() + '）');
}

/* ═══════════════════════════ A3 任务型摘要保留锚点 ═══════════════════════════ */
section('A3 任务型摘要不丢任务上下文（锚点拼在摘要尾部）');
{
    const agent = agentOf(TASK_MSGS, 6);
    const sum = await summarizeInto({
        agent, mode: 'task', logger: silentLogger,
        summarize: async () => '在改换档阈值。',
    });
    console.log('  摘要(任务型默认 420 预算): ' + sum);
    ok(sum.includes('在改换档阈值'), '摘要主体保留');
    ok(/session-rotate[.]js/.test(sum), '保留文件路径');
    ok(/TypeError/.test(sum), '保留报错原文');
    ok(sum.includes('待办'), '保留待办锚点');
    ok(sum.length <= 420, '不超任务型预算', 'len=' + sum.length);
    const tight = await summarizeInto({
        agent, maxChars: 160, mode: 'task', logger: silentLogger,
        summarize: async () => '在改换档阈值。',
    });
    console.log('  摘要(压到 160 预算): ' + tight);
    ok(tight.includes('在改换档阈值'), '预算紧张时主体不会被锚点挤没');
    ok(/待办|报错/.test(tight) && tight.length <= 160, '紧张的预算里至少留住待办/报错', 'len=' + tight.length);
}

/* ═══════════════════════════ B 摘要器纯函数 ═══════════════════════════ */
section('B 摘要器（离线纯函数：协议 / 端点 / 挑模型 / 清洗）');
{
    ok(protocolOf('http://127.0.0.1:11434') === 'ollama', '本地 11434 → ollama');
    ok(protocolOf('http://127.0.0.1:11434/v1') === 'openai', '/v1 → openai');
    ok(protocolOf('https://api.deepseek.com') === 'openai', '云端裸域名 → openai');
    ok(protocolOf('https://x.example.com', 'ollama') === 'ollama', '显式 protocol 优先');
    ok(endpointOf('http://127.0.0.1:11434', 'ollama') === 'http://127.0.0.1:11434/api/generate', 'ollama 端点 /api/generate');
    ok(endpointOf('https://api.x.com/v1', 'openai') === 'https://api.x.com/v1/chat/completions', 'openai 端点 /v1/chat/completions');
    const picked = pickSummaryModel(['qwen2.5:1.5b', 'qwen3:8b', 'nomic-embed-text:latest', 'deepseek-r1:8b']);
    console.log('  从 [qwen2.5:1.5b, qwen3:8b, nomic-embed-text, deepseek-r1:8b] 挑出: ' + picked);
    ok(picked === 'qwen3:8b' || picked === 'deepseek-r1:8b', '跳过 embedding、挑最大可用', picked);
    ok(pickSummaryModel([]) === '', '没有模型时返回空串（交给降级链）');
    const cleaned = cleanSummary('总结：<think>先想想</think>首先， 这 是 缓存 问题。\n');
    console.log('  cleanSummary → ' + JSON.stringify(cleaned));
    ok(!/think|总结/.test(cleaned) && cleaned.includes('缓存问题'), '清洗 think 块/前缀/汉字间空格', JSON.stringify(cleaned));
}

/* ═══════════════════════════ C 风格层 ═══════════════════════════ */
section('C1 去鱼味后处理（削腔但保护代码/链接）');
{
    const sample = '首先，我们看下日志；其次复现一下；综上所述，这是缓存问题，希望对你有帮助！'
        + '\n```js\nconst 首先 = 1; // 人工智能 不许动\n```\n'
        + '参考 https://example.com/a?q=首先 这里不动。';
    const tables = loadStyleTables(rootA);
    const res = softenText(sample, tables);
    console.log('  原文: ' + clip(sample, 70));
    console.log('  削后: ' + clip(res.text, 70));
    ok(!/首先，我们看下日志|其次复现|综上所述|希望对你有帮助/.test(res.text), '八股/客服腔被削掉');
    ok(res.text.includes('const 首先 = 1'), '代码块里的「首先」原样保留');
    ok(res.text.includes('https://example.com/a?q=首先'), 'URL 原样保留');
    ok(res.text.includes('缓存问题'), '正文语义没被改写');
    ok(res.hits.length > 0, '命中记账', res.hits.map((h) => h.w).join(','));
    const bannedRes = softenText('我不是人工智能，我是个语言模型。', tables);
    ok(!/人工智能|语言模型/.test(bannedRes.text), '违禁词 strip 生效', JSON.stringify(bannedRes.text));
    const allCut = softenText('首先，综上所述，希望对你有帮助', tables);
    ok(allCut.text.trim() !== '', '全削没了会保留原文（不吞消息）');
    console.log('  全削用例回退: ' + JSON.stringify(allCut.text));
}

section('C2 梗指南（按情境检索 + 只注入 1~2 条）');
{
    const tables = loadStyleTables(rootA);
    const ctx = '哈哈哈哈这个太离谱了，我直接绷不住了';
    const memes = findMemes(ctx, tables, { limit: 2, maxRisk: 'mid' });
    console.log('  情境「' + clip(ctx, 24) + '」→ ' + memes.map((m) => m.meme + '(' + m.why.join('/') + ')').join('、'));
    ok(memes.length >= 1, '情境命中梗', memes.map((m) => m.meme).join('、'));
    ok(memes.length <= 2, '最多 2 条');
    ok(memes.every((m) => m.risk !== 'high'), '默认不返回 high 风险梗');
    const noHit = findMemes('今天几号', tables, { limit: 2 });
    ok(noHit.length === 0, '不贴切就不给梗（宁缺毋滥）');
    const promptOff = buildStylePrompt({ dataRoot: rootA, config: { styleLayerOn: true, stylePromptOn: true, memesOn: false }, context: ctx });
    const promptOn = buildStylePrompt({ dataRoot: rootA, config: { styleLayerOn: true, stylePromptOn: true, memesOn: true }, context: ctx });
    ok(promptOff.includes('首先') && !promptOff.includes('【梗'), '去鱼味提示有反例、梗默认关');
    ok(promptOn.includes('【梗') && /破防了|难绷|蚌埠/.test(promptOn), '开了梗指南才注入候选');
    console.log('  提示词片段: ' + clip(promptOn.split('\n').slice(-2).join(' | '), 90));
}

section('C3 默认词表落盘（首次自动生成，不覆盖已有）');
{
    const dir = styleDirOf(rootA);
    ok(existsSync(join(dir, 'banned.json')) && existsSync(join(dir, 'filler.json')) && existsSync(join(dir, 'memes.json')), '三个 json 已生成');
    const filler = JSON.parse(readFileSync(join(dir, 'filler.json'), 'utf8'));
    const banned = JSON.parse(readFileSync(join(dir, 'banned.json'), 'utf8'));
    const memes = JSON.parse(readFileSync(join(dir, 'memes.json'), 'utf8'));
    console.log('  词表规模: filler=' + filler.softeners.length + ' banned=' + banned.banned.length + ' memes=' + memes.memes.length);
    ok(filler.softeners.length >= 30 && banned.banned.length >= 10 && memes.memes.length >= 5, '表里都有料');
    // 热加载：改文件后下次 load 立即生效
    const before = buildStylePrompt({ dataRoot: rootA, config: { styleLayerOn: true, stylePromptOn: true } });
    const extra = JSON.parse(readFileSync(join(dir, 'filler.json'), 'utf8'));
    extra.softeners.unshift({ p: '这边建议您', to: '' });
    writeFileSync(join(dir, 'filler.json'), JSON.stringify(extra), 'utf8');
    const after = buildStylePrompt({ dataRoot: rootA, config: { styleLayerOn: true, stylePromptOn: true } });
    ok(after !== before, '改词表文件后热加载生效');
    const soft = softenText('这边建议您重启一下', loadStyleTables(rootA));
    ok(soft.text.includes('重启一下') && !soft.text.includes('这边建议您'), '新词立即参与削腔');
}

/* ═══════════════════════════ 收尾 ═══════════════════════════ */
try {
    rmSync(rootA, { recursive: true, force: true });
}
catch { /* 临时目录清理失败不影响结果 */ }

console.log('\n══════════════════════════════════════════════════════');
console.log('通过 ' + pass + ' 项；失败 ' + fails.length + ' 项');
if (fails.length > 0) {
    console.log('失败项：\n  - ' + fails.join('\n  - '));
    process.exitCode = 1;
}
else {
    console.log('A/B/C 全部通过');
}
