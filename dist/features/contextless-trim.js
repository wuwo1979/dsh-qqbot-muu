/**
 * contextless-trim.ts — 「无上下文模式」真正干活的部分（2026-09-27 重写 · 完整四事件版）
 *
 * 需求（主人）：开启后该会话**每轮丢掉更早的对话历史**，只留系统规则 + 最近 N 条；
 *              web 记录照旧保留（只多一行「上下文已压缩」）；**不调 LLM**。
 *
 * ── 走过的两条错路（都记在这里，别再踩）────────────────────────────
 * 错路①：在 `agent/pre-step` 里裁 `decision.messages`。
 *   dsh-agent 的 runtime-types 写得很清楚：
 *     `@param payload.messages - messages removed from the inbox for this step`
 *     `PreStepDecision = { kind:'enter'; messages: UserMessage[] }`
 *   即：pre-step 的 messages 是"本步从收件箱取出的**新消息**"，不是"发给模型的完整上下文"。
 *   在那儿裁剪 = 把用户刚发的话删掉（实测：模型只收到 system-reminder → 空转 → abort）。
 * 错路②：只 append 一条带 `surfaceOp: replace` 的 user/message。
 *   模型视野确实变小了，但 token-meter 的计费契约要求有一条**紧邻的**计费事件，
 *   否则压力账本记 0 delta（占用不降、自动压缩反复触发）。
 *
 * ── 正解：照 dsh 自己的 compaction 协议写**四事件** ────────────────
 *   ① compaction/start   { compactionId, turn }
 *   ② compaction/summary { compactionId, summary, shadowedRange, shadowedSeqs, shadowedTokenCount, provider, model }
 *        ▲ 必须**紧邻**在下一步之前（中间不能插任何事件）
 *   ③ user/message       + surfaceOp{op:'replace',startSeq,endSeq} + sourceEventSeqs（含 start/summary/全部被影子节点）
 *   ④ compaction/end     { compactionId, turn }
 *
 * ── 证据（源码/实测）─────────────────────────────────────────────
 *  · dsh-session `types.d.ts:445-462`：replace 是"The node's sourceEventSeqs must include every
 *    shadowed surface node"，且 "Used by compaction; **any surface-replacing producer may use it**"
 *    → 第三方插件用 replace 是官方允许的。
 *  · dsh-compaction-basic `:888-902`：官方留了"模板/远端摘要器"的定制钩子
 *    → **非 LLM 摘要被明确支持**（类型 `llmStreamCall?: never`）。
 *  · dsh-token-meter `surface-projection.js:37-66` 的计费契约：
 *      ① summary 必须紧邻 replace；② shadowedRange 必须与 {startSeq,endSeq} 完全一致；
 *      ③ shadowedTokenCount 必须是**固定启发式价**之和（用错价会让压力账本永久漂移）。
 *  · dsh-session `surface.js:236-269`：sourceEventSeqs 非空、无重复、必须全部更早、
 *    且必须覆盖全部被 shadow 的 surface 节点。
 *  · `surface.js:388-397`：node0 若是 system/message，只能被"恰好 1 个 system/message"替换
 *    → 故范围一律**从第一个非 system 节点开始**，绝不碰 node0。
 *  · `session.append` 会对 data 做 JSON 快照，**任何 `undefined` 属性都会抛错**
 *    → provider/model 给空串；可选字段用条件展开。
 *
 * ── web 端行为（主人关心的）───────────────────────────────────
 *  surface 是"模型视野"，不是人类 transcript（surface.js:39-46 原文注释）。
 *  被 shadow 的原消息**仍留在会话日志**，web 上照样能翻；只多出一行可折叠的
 *  「上下文已压缩 · 约 N tokens」标记。**不存在"把历史从记录里删掉"的机制。**
 *
 * ── 2026-11-25 追加（提交 A：上下文预算 + 摘要压缩）──────────────────
 *  · 新增 `trimHistoryWithSummary(agent, opts)`：与下面同一个四事件内核，
 *    只把常量替身文本换成调用方给的 `summaryText`；node0 保护 / seq 记账原样保留。
 *  · 新增 `maybeTrimByBudget(...)`：按 `ctxBudgetTokens` 估算上下文，
 *    超了才压、压到 `ctxKeepRecent` 条以内；由 `ctxBudgetOn`（默认 false）门控。
 *  · 摘要落盘 `.qqbot/ctx-summary/<safeKey>-<sha1前8>.jsonl`，每会话留 3 条，
 *    更早的进 `.arch.jsonl`（不删）。
 *  · 默认行为零变化：`trimHistoryForContextless` 仍然走 FIXED_SUMMARY_TEXT、默认关。
 */
import { randomUUID, createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { traceContextless, describeStorePath } from './contextless-store.js';
import { dataRootOf } from '../gateway/data-root.js';
/** 参与"保留最近 N 条"计数的消息型事件（与 dsh 的 SurfaceEventType 对齐） */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message']);
/** 替身文本（摘要器输出；web 的「上下文已压缩」折叠块显示它） */
const FIXED_SUMMARY_TEXT = '（更早的对话已按「无上下文模式」省略，仅保留最近若干条）';
/** 摘要提示词固定前缀（主人 2026-11-25 定）：给 LLM 摘要器用，本地摘录也会带上这句口径 */
export const SUMMARY_PROMPT_PREFIX = '保留对人设/关系/承诺/称呼的判断；保留未完成事项';
/** 预算压缩时至少保留多少条消息（再压下去连"刚说的话"都没了） */
export const CTX_SUMMARY_MIN_KEEP = 4;
/** 每个会话在 ctx-summary/*.jsonl 里保留几条，更早的转 .arch.jsonl */
const CTX_SUMMARY_KEEP = 3;
/**
 * 幂等标记（2026-09-27 修）：记住每个 session **已压到哪个 seq**。
 *
 * ⚠️ 原实现用 replaceGeneration，被群聊 AI 抓到是 bug：
 *    replaceGeneration 在"压过一次"后就不变，于是"跳过: 同一 replaceGeneration 已压缩过"
 *    会在之后每一轮都命中 → **新攒的历史被永久跳过**（实测 22:44:32 起全部跳过）。
 * 改为按 seq 记账：只要本次要压的区间末尾 seq 比"上次压到的"更靠后，就允许再压。
 */
const lastTrimmedEndSeq = new WeakMap();
/** 双保险：记住每个 session 上一次压缩的 turn，同一 turn 内不再重复压（step 缺失时兜底） */
const lastTrimmedTurn = new WeakMap();
function newId() {
    try {
        return randomUUID();
    }
    catch { /* fallthrough */ }
    return 'ctxless-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);
}
/** 拿不到宿主 tokenMeter 时的粗估：≈ 字符数 / 4 */
function roughTokens(value) {
    try {
        if (value === null || value === undefined)
            return 0;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return Math.max(1, Math.ceil((text?.length ?? 0) / 4));
    }
    catch {
        return 0;
    }
}
/** 中日韩 + 全角标点（这些按字符≈1/3 token 估） */
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/g;
/**
 * A 件的估算函数：中文按 chars/3，其余（ASCII/空白/符号）按 chars/4。
 * 入参可以是字符串、消息对象或它们的数组。
 */
export function estimateTokens(value) {
    try {
        if (value === null || value === undefined)
            return 0;
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        if (!text)
            return 0;
        const cjk = (text.match(CJK_RE) || []).length;
        const other = Math.max(0, text.length - cjk);
        return Math.max(1, Math.ceil(cjk / 3 + other / 4));
    }
    catch {
        return 0;
    }
}
/** 一批消息的估算总和 */
export function estimateMessagesTokens(msgs) {
    if (!Array.isArray(msgs))
        return 0;
    let n = 0;
    for (const m of msgs)
        n += estimateTokens(m);
    return n;
}
/** 数值参数收敛（配置文件可能被手改成字符串/负数） */
function intOf(value, fallback, min, max) {
    const n = Math.trunc(Number(value));
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(max, Math.max(min, n));
}
/** tool 相关事件（回退边界用，避免切断 tool-call/tool-result 配对） */
function isToolish(ev) {
    const t = String(ev?.type ?? '');
    return t === 'tool/result' || t === 'tool/call';
}
/** 从事件里读消息体（用于估价） */
function messageOf(sess, seq) {
    const ev = sess.eventAt?.(seq);
    try {
        if (typeof sess.deriveEventMessage === 'function')
            return sess.deriveEventMessage(ev) ?? ev;
    }
    catch { /* ignore */ }
    return ev;
}
/** 把消息体里的文字部分抽出来（摘要/估价都要） */
function textOfMessage(x) {
    try {
        if (x === null || x === undefined)
            return '';
        if (typeof x === 'string')
            return x;
        const content = x.content;
        if (Array.isArray(content)) {
            const parts = [];
            for (const p of content) {
                if (p && (p.type === 'text' || typeof p.text === 'string'))
                    parts.push(String(p.text ?? ''));
            }
            return parts.join('\n').trim();
        }
        if (typeof x.text === 'string')
            return x.text;
        return '';
    }
    catch {
        return '';
    }
}
/** 某个 surface 节点的可读文本（先 derive 再退回事件本身） */
function eventText(sess, seq) {
    const ev = sess?.eventAt?.(seq);
    if (!ev)
        return '';
    let derived;
    try {
        if (typeof sess.deriveEventMessage === 'function')
            derived = sess.deriveEventMessage(ev);
    }
    catch { /* ignore */ }
    return textOfMessage(derived) || textOfMessage(ev.message) || textOfMessage(ev);
}
/**
 * 本地摘录式摘要（不调模型）：把被丢掉的消息从后往前取，凑到 maxChars。
 * 这是 QQ 侧默认的摘要来源 —— 这里没有微信那样的静默回合通道，
 * 硬在 pre-step 里再唤起同一 agent 会死锁；要接模型就传 `llmSummarize`。
 */
export function buildExtractiveSummary(items, maxChars = 600) {
    const limit = intOf(maxChars, 600, 80, 4000);
    const lines = [];
    for (const it of Array.isArray(items) ? items : []) {
        const t = String(it?.text ?? '').replace(/\s+/g, ' ').trim();
        if (!t)
            continue;
        // 注入块（历史/记忆/系统提示）不是"对话内容"，别进摘要；旧占位文本也算注入块（别把占位当内容反复摘要）
        if (/^\[(历史|记忆|系统|印象|约定|状态)/.test(t))
            continue;
        if (t === FIXED_SUMMARY_TEXT || /^（更早的对话/.test(t))
            continue;
        const tag = it?.role === 'assistant' ? '她' : '对方';
        lines.push(tag + '：' + (t.length > 100 ? t.slice(0, 100) + '…' : t));
    }
    if (lines.length === 0)
        return '';
    const head = '（更早的对话已压缩，以下是要点）\n';
    const room = Math.max(0, limit - head.length);
    const picked = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (used + line.length + 1 > room)
            break;
        picked.unshift(line);
        used += line.length + 1;
    }
    if (picked.length === 0) {
        // 单条就超长：至少留一条截断的
        const one = lines[lines.length - 1].slice(0, room);
        return one ? head + one : '';
    }
    return head + picked.join('\n');
}
/**
 * 生成摘要文本：优先调用方注入的 LLM 摘要器，失败/没给就退回本地摘录；
 * 本地也抽不出东西时回退 FIXED_SUMMARY_TEXT（保证四事件一定写得成）。
 * @returns {{text:string, source:'llm'|'extractive'|'fixed'}}
 */
export async function summarizeDropped(items, opts = {}) {
    const maxChars = intOf(opts.maxChars ?? 600, 600, 80, 4000);
    const llm = opts.llmSummarize;
    if (typeof llm === 'function') {
        try {
            const raw = await llm({
                messages: items,
                maxChars,
                promptPrefix: SUMMARY_PROMPT_PREFIX,
            });
            const text = String(raw ?? '').trim();
            if (text)
                return { text: text.length > maxChars ? text.slice(0, maxChars) : text, source: 'llm' };
        }
        catch (err) {
            traceContextless('摘要器失败，回退: ' + (err instanceof Error ? err.message : String(err)));
        }
        // 2026-11-25 修：模型摘要失败/为空时先退**抽取式**（比 FIXED 那句占位有信息量），
        //   抽取也抽不出东西才回 FIXED（保证四事件一定写得成）。
        const exLlm = buildExtractiveSummary(items, maxChars);
        if (exLlm)
            return { text: exLlm, source: 'extractive' };
        return { text: FIXED_SUMMARY_TEXT, source: 'fixed' };
    }
    const ex = buildExtractiveSummary(items, maxChars);
    if (ex)
        return { text: ex, source: 'extractive' };
    return { text: FIXED_SUMMARY_TEXT, source: 'fixed' };
}
/** 插件数据根：config.dataRoot → 从 contextless-store 反推 → `{cwd}/dshqqbot`
 *  2026-12-01：最后两步统一交给 gateway/data-root.js（它带「空数据根 → 仓库真实数据根」回退），
 *  否则 DSH 换 profile 后 cwd 变了，这里会把 ctx-summary 写到 profiles/desktop/dshqqbot 的幽灵目录。 */
export function resolveDataRoot(config) {
    const direct = String(config?.dataRoot ?? '').trim();
    if (direct)
        return direct;
    try {
        const p = describeStorePath();
        const m = /^(.*)[\\/]\.qqbot[\\/][^\\/]+$/.exec(String(p ?? ''));
        if (m && m[1])
            return m[1];
    }
    catch { /* ignore */ }
    try {
        return dataRootOf({ cwd: config?.cwd });
    }
    catch {
        const cwd = String(config?.cwd ?? '').trim();
        if (cwd)
            return join(cwd, 'dshqqbot');
        try {
            return process.cwd();
        }
        catch {
            return '.';
        }
    }
}
/** 会话 key → 文件名安全串 + sha1 前 8 位（同名不同群不会撞） */
export function ctxSummaryKeyOf(sessionKey) {
    const raw = String(sessionKey || 'unknown');
    const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'session';
    const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8);
    return safe + '-' + hash;
}
/** 只保留最近 CTX_SUMMARY_KEEP 条，更早的追加到 *.arch.jsonl（不丢） */
function rotateSummaryFile(file) {
    try {
        const rows = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');
        if (rows.length <= CTX_SUMMARY_KEEP)
            return;
        const keep = rows.slice(-CTX_SUMMARY_KEEP);
        const older = rows.slice(0, -CTX_SUMMARY_KEEP);
        appendFileSync(file.replace(/\.jsonl$/, '.arch.jsonl'), older.join('\n') + '\n', 'utf8');
        writeFileSync(file, keep.join('\n') + '\n', 'utf8');
    }
    catch { /* 归档失败不影响主流程 */ }
}
/**
 * 摘要落盘：一行一条，`{v:1,at,turnFrom,turnTo,fromSeq,toSeq,text,tokens,dropped}`。
 * 失败一律吞掉 —— 记录摘要是为了排查，不能反过来打断聊天。
 */
export function appendCtxSummary({ dataRoot, sessionKey, at, turnFrom, turnTo, fromSeq, toSeq, text, tokens, dropped } = {}) {
    try {
        const root = String(dataRoot ?? '').trim() || resolveDataRoot(undefined);
        const dir = join(root, '.qqbot', 'ctx-summary');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, ctxSummaryKeyOf(sessionKey) + '.jsonl');
        const row = {
            v: 1,
            at: String(at ?? new Date().toISOString()),
            turnFrom: typeof turnFrom === 'number' ? turnFrom : null,
            turnTo: typeof turnTo === 'number' ? turnTo : null,
            fromSeq: typeof fromSeq === 'number' ? fromSeq : null,
            toSeq: typeof toSeq === 'number' ? toSeq : null,
            text: String(text ?? ''),
            tokens: Number.isFinite(Number(tokens)) ? Number(tokens) : 0,
            dropped: Array.isArray(dropped) ? dropped.filter((s) => typeof s === 'number') : [],
        };
        appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
        rotateSummaryFile(file);
        return true;
    }
    catch (err) {
        traceContextless('写 ctx-summary 失败(已忽略): ' + (err instanceof Error ? err.message : String(err)));
        return false;
    }
}
/**
 * 四事件内核：把「最近 keepRecent 条消息」之前的历史整段替换成 summaryText。
 * @returns {{ok:boolean, reason?:string, fromSeq?:number, toSeq?:number, seqs?:number[], tokens?:number}}
 */
async function trimSurface(agent, keepRecent, summaryText, logger, ctx, turn) {
    const sess = agent?.session;
    const replText = String(summaryText ?? '').trim() || FIXED_SUMMARY_TEXT;
    traceContextless('trim 被调用: keep=' + keepRecent + ' turn=' + String(turn) + ' agent=' + (agent ? 'yes' : 'no') + ' session=' + (sess ? 'yes' : 'no') + ' summaryLen=' + replText.length);
    let started = false; // 是否已 append compaction/start（失败时要补 end）
    let compactionId = '';
    const log = logger ?? ctx?.logger;
    try {
        const nodes = sess?.surface?.nodes;
        if (!Array.isArray(nodes) || nodes.length === 0) {
            log?.debug?.('[contextless] 跳过: 会话无 surface.nodes');
            traceContextless('跳过: 无 surface.nodes');
            return { ok: false, reason: 'no-nodes' };
        }
        if (typeof sess?.eventAt !== 'function' || typeof sess?.append !== 'function') {
            log?.debug?.('[contextless] 跳过: session 缺 eventAt/append');
            traceContextless('跳过: 缺 eventAt/append');
            return { ok: false, reason: 'no-session-api' };
        }
        const keep = Math.max(0, Math.trunc(Number(keepRecent)) || 0);
        // ① node0 若是 system/message 则永不纳入范围（surface.js:388 的保护）
        const headSeq = nodes[0];
        const headEv = headSeq === undefined ? undefined : sess.eventAt(headSeq);
        // ⚠️⚠️ 2026-09-27 死保护：**绝不从 node0 开始**。
        //    dsh 的 surface node0 是"受保护的第一节点"（通常是 system/message）：
        //    surface.js:388 assertSystemHeadRewrite 规定它只能被"恰好一个 system/message"替换。
        //    人家原来写成 `headEv?.type === 'system/message' ? 1 : 0` —— 只要 node0 不是 system
        //    （例如它已经是上一次压缩的 checkpoint），firstIdx 就退化成 0，于是一次 replace 把
        //    受保护 head 换掉 → 会话日志变成
        //      SessionFormatError: system/message requires a protected first surface head
        //    实测把"月饼群"的会话写坏 5 次。现在无条件从 1 起，宁可少压一个节点，也绝不碰 node0。
        const _headIsSystem = headEv?.type === 'system/message';
        const firstIdx = 1;
        if (!_headIsSystem && headSeq !== undefined) {
            log?.debug?.('[contextless] 注意: node0 不是 system/message(而是 ' + String(headEv?.type) + ')，仍从 1 起以保护 head');
        }
        // ② 定位保留段起点（从尾往前数最近 keep 条对话消息）
        let keepIdxInNodes;
        if (keep <= 0) {
            if (nodes.length <= firstIdx + 1) {
                log?.debug?.('[contextless] 跳过: 节点数不足(' + nodes.length + ')');
                traceContextless('跳过: 节点数不足 ' + nodes.length);
                return { ok: false, reason: 'too-few-nodes' };
            }
            keepIdxInNodes = nodes.length; // 全清（只留替身）
        }
        else {
            const msgIdx = [];
            for (let i = firstIdx; i < nodes.length; i++) {
                const seqI = nodes[i];
                if (seqI === undefined)
                    continue;
                const ev = sess.eventAt(seqI);
                if (ev && MESSAGE_TYPES.has(String(ev.type)))
                    msgIdx.push(i);
            }
            if (msgIdx.length <= keep + 1) {
                log?.debug?.('[contextless] 跳过: 消息数 ' + msgIdx.length + ' <= 保留 ' + keep + '+1');
                traceContextless('跳过: 消息数 ' + msgIdx.length + ' <= 保留 ' + keep + '+1');
                return { ok: false, reason: 'too-few-messages' };
            }
            const keepFromRaw = msgIdx[msgIdx.length - keep];
            if (keepFromRaw === undefined)
                return { ok: false, reason: 'no-keep-index' };
            keepIdxInNodes = keepFromRaw;
        }
        // ③ 回退到 tool 配对平衡的边界（surface 层不查，但 provider 会因孤立 tool 调用报错）
        while (keepIdxInNodes > firstIdx + 1) {
            const seqAt = nodes[keepIdxInNodes];
            if (seqAt === undefined || !isToolish(sess.eventAt(seqAt)))
                break;
            keepIdxInNodes -= 1;
        }
        if (keepIdxInNodes <= firstIdx) {
            log?.debug?.('[contextless] 跳过: 保留段起点已到头部');
            traceContextless('跳过: 保留段起点已到头部');
            return { ok: false, reason: 'head-boundary' };
        }
        const startRaw = nodes[firstIdx];
        const endRaw = nodes[keepIdxInNodes - 1];
        if (startRaw === undefined || endRaw === undefined)
            return { ok: false, reason: 'no-range' };
        const start = startRaw;
        const end = endRaw;
        const shadowedSeqs = nodes.slice(firstIdx, keepIdxInNodes);
        if (shadowedSeqs.length === 0)
            return { ok: false, reason: 'empty-shadow' };
        // ③.5 双保险：同一 turn 只压一次
        if (typeof turn === 'number') {
            const prevTurn = lastTrimmedTurn.get(sess);
            if (typeof prevTurn === 'number' && prevTurn === turn) {
                traceContextless('跳过: 同一 turn(' + turn + ') 已压缩过');
                return { ok: false, reason: 'same-turn' };
            }
        }
        // ④ 幂等（按 seq）：本次要压到的 end 不晚于"上次压到的"→ 说明没有新历史 → 跳过。
        //    有新消息时 end 会变大 → 允许再压（这正是原 replaceGeneration 写法漏掉的情况）。
        const trimmedTo = lastTrimmedEndSeq.get(sess);
        if (typeof trimmedTo === 'number' && end <= trimmedTo) {
            traceContextless('跳过: 已压到 seq ' + trimmedTo + '，本次 end=' + end + ' 没有更新的历史');
            return { ok: false, reason: 'idempotent' };
        }
        // ⑤ shadowedTokenCount = 固定启发式价之和（契约要求；用错价会让压力账本漂移）
        // ⚠️ 2026-09-27 修：插件的 ctx 未必 inject 了 tokenMeter，直接访问会抛
        //    "cannot get property \\"tokenMeter\\" without inject"（实测把整轮清理打挂）。
        //    所以整段包 try，拿不到就退回字符估算 —— 宁可价不准，也不能不干活。
        let estimateFn;
        try {
            const tm = ctx?.tokenMeter;
            if (tm && typeof tm.estimateMessage === 'function')
                estimateFn = tm.estimateMessage.bind(tm);
        }
        catch {
            estimateFn = undefined;
        }
        let shadowedTokenCount = 0;
        for (const seq of shadowedSeqs) {
            const msg = messageOf(sess, seq);
            let got = NaN;
            if (estimateFn) {
                try {
                    got = Number(estimateFn(msg));
                }
                catch {
                    got = NaN;
                }
            }
            shadowedTokenCount += Number.isFinite(got) && got > 0 ? Math.round(got) : roughTokens(msg);
        }
        if (!Number.isFinite(shadowedTokenCount) || shadowedTokenCount < 0)
            shadowedTokenCount = 0;
        compactionId = newId();
        // ⑥ ① 开括号（standalone：turn 为 null —— 本函数只在回合空闲后运行）
        const startEvent = sess.append('compaction/start', {
            compactionId,
            turn: typeof turn === 'number' ? turn : null,
        });
        started = true;
        // ⑦ ② 计费事件
        const summaryEvent = sess.append('compaction/summary', {
            compactionId,
            summary: [{ type: 'text', text: replText }],
            shadowedRange: { start, end },
            shadowedSeqs: [...shadowedSeqs],
            shadowedTokenCount,
            provider: '', // 类型必填 string；绝不能是 undefined（append 的 JSON 快照会抛）
            model: '',
        });
        // ⚠️ ⑧ ③ 替换（必须**紧邻** summary，中间不能插任何 append）
        const sources = [startEvent?.seq, summaryEvent?.seq, ...shadowedSeqs]
            .filter((s) => typeof s === 'number' && Number.isFinite(s));
        sess.append('user/message', {
            id: newId(),
            role: 'user',
            content: [{ type: 'text', text: replText }],
            source: { kind: 'compact-checkpoint', compactionId },
        }, {
            surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
            sourceEventSeqs: sources,
        });
        // ⑨ ④ 闭括号
        sess.append('compaction/end', { compactionId, turn: typeof turn === 'number' ? turn : null });
        started = false;
        lastTrimmedEndSeq.set(sess, end); // 记账：已压到这个 seq
        if (typeof turn === 'number')
            lastTrimmedTurn.set(sess, turn);
        traceContextless('✅ 成功: 替换 seq ' + start + '..' + end + '（' + shadowedSeqs.length + ' 节点 / ' + shadowedTokenCount + ' tokens），保留 ' + keep);
        log?.info?.('[contextless] 已省略历史: 替换 seq ' + start + '..' + end
            + '（' + shadowedSeqs.length + ' 个节点 / 约 ' + shadowedTokenCount + ' tokens）→ 保留最近 ' + keep + ' 条消息'
            + '；替身 ' + replText.length + ' 字');
        return { ok: true, fromSeq: start, toSeq: end, seqs: [...shadowedSeqs], tokens: shadowedTokenCount, keep };
    }
    catch (err) {
        // 失败必须补一条 compaction/end（带 error），否则该会话后续压缩会被 compaction-basic 判 busy 挡死
        if (started && compactionId && typeof sess?.append === 'function') {
            try {
                sess.append('compaction/end', { compactionId, turn: typeof turn === 'number' ? turn : null, error: { message: err instanceof Error ? err.message : String(err) } });
            }
            catch { /* ignore */ }
        }
        traceContextless('❌ 失败: ' + (err instanceof Error ? (err.message + '\\n' + (err.stack ?? '')) : String(err)));
        log?.debug?.('[contextless] 省略历史失败(已忽略): ' + (err instanceof Error ? err.message : String(err)));
        return { ok: false, reason: 'exception', error: err instanceof Error ? err.message : String(err) };
    }
}
/**
 * 把「最近 keepRecent 条消息」之前的历史整段替换成一句固定文本（四事件协议）。
 *
 * @param agent      目标 agent（取 agent.session）
 * @param keepRecent 保留最近多少条消息（面板里的"带 @ 前 N 条"；<=0 表示全清只留替身）
 * @param logger     可选日志
 * @param ctx        可选宿主上下文（用于拿 tokenMeter 估价）
 * @param turn       当前打开的轮次号（来自 agent/pre-step 的 payload.turn）。
 *  ⚠️ 绝不能传 undefined/null：我们在 pre-step 里执行，回合是开着的，
 *  而 compaction/start、compaction/end 的 turn 必须与"开着的那个 turn"一致，
 *  否则会话日志会以 SessionFormatError 写坏（实测把两个群的会话都写崩了）。
 * @returns 本次是否真的替换了
 */
export async function trimHistoryForContextless(agent, keepRecent, logger, ctx, turn) {
    const r = await trimSurface(agent, keepRecent, FIXED_SUMMARY_TEXT, logger, ctx, turn);
    return r.ok === true;
}
/**
 * 【提交 A】同一条四事件内核，但替身文本由调用方给定（摘要压缩用）。
 *
 * opts: { keepRecent, summaryText, turn, logger, ctx, key, dataRoot, config, turnFrom, persist }
 *  · keepRecent 不给时按 ctxKeepRecent（默认 12）
 *  · summaryText 为空时退回 FIXED_SUMMARY_TEXT（默认行为不变）
 *  · persist !== false 时把摘要落盘到 .qqbot/ctx-summary/
 * @returns {{ok:boolean, reason?:string, fromSeq?:number, toSeq?:number, seqs?:number[], tokens?:number}}
 */
export async function trimHistoryWithSummary(agent, opts = {}) {
    const keepRecent = Number.isFinite(Number(opts.keepRecent))
        ? Math.max(0, Math.trunc(Number(opts.keepRecent)))
        : intOf(opts.config?.ctxKeepRecent ?? 12, 12, 0, 500);
    const summaryText = String(opts.summaryText ?? '').trim();
    const r = await trimSurface(agent, keepRecent, summaryText || FIXED_SUMMARY_TEXT, opts.logger, opts.ctx, opts.turn);
    if (r.ok && opts.persist !== false) {
        appendCtxSummary({
            dataRoot: opts.dataRoot ?? resolveDataRoot(opts.config),
            sessionKey: opts.key ?? agent?.session?.id ?? 'unknown',
            turnFrom: typeof opts.turnFrom === 'number' ? opts.turnFrom : opts.turn,
            turnTo: typeof opts.turn === 'number' ? opts.turn : opts.turnTo,
            fromSeq: r.fromSeq,
            toSeq: r.toSeq,
            text: summaryText || FIXED_SUMMARY_TEXT,
            tokens: r.tokens,
            dropped: Array.isArray(opts.droppedSeqs) ? opts.droppedSeqs : r.seqs,
        });
    }
    return r;
}
/**
 * 【提交 A】按预算决定要不要压：估算超 ctxBudgetTokens 才动，压到 ctxKeepRecent 条以内。
 * 由 session-manager 的 pre-step 钩子调用，且**只在该会话没开无上下文模式时**跑
 * （两条路都压会互相踩），外面还有 `ctxBudgetOn` 门控。
 */
export async function maybeTrimByBudget({ agent, key, config, logger, ctx, turn, dataRoot, llmSummarize, stillCurrent } = {}) {
    const sess = agent?.session;
    const budget = intOf(config?.ctxBudgetTokens ?? 12000, 12000, 500, 10000000);
    const keepWanted = intOf(config?.ctxKeepRecent ?? 12, 12, 0, 500);
    const maxChars = intOf(config?.ctxSummaryMaxChars ?? 600, 600, 80, 4000);
    const nodes = sess?.surface?.nodes;
    if (!Array.isArray(nodes) || nodes.length < 3)
        return { trimmed: false, reason: 'no-nodes' };
    // 收集 surface 上的对话消息（跳过 node0；tool 事件不参与摘要，但仍算进 token 总量）
    const msgs = [];
    let total = 0;
    for (let i = 0; i < nodes.length; i++) {
        const seq = nodes[i];
        const ev = seq === undefined ? undefined : sess.eventAt?.(seq);
        if (!ev)
            continue;
        const isMsg = MESSAGE_TYPES.has(String(ev.type)) && i > 0;
        const text = isMsg ? eventText(sess, seq) : '';
        const tokens = isMsg ? estimateTokens(text) : estimateTokens(messageOf(sess, seq));
        total += tokens;
        if (isMsg)
            msgs.push({ seq, role: String(ev.type).startsWith('assistant') ? 'assistant' : 'user', text, tokens });
    }
    if (total <= budget) {
        traceContextless('[ctxbudget] 未超预算: ' + total + ' <= ' + budget);
        return { trimmed: false, reason: 'under-budget', tokens: total };
    }
    // 保留条数：先按 ctxKeepRecent，仍超预算就一条条减（保底 CTX_SUMMARY_MIN_KEEP）
    let keep = Math.min(keepWanted, Math.max(0, msgs.length - 2));
    const keptTokens = () => {
        let n = 0;
        for (const m of msgs.slice(msgs.length - keep))
            n += m.tokens;
        return n;
    };
    while (keep > CTX_SUMMARY_MIN_KEEP && keptTokens() > budget)
        keep -= 1;
    if (keep >= msgs.length - 1)
        return { trimmed: false, reason: 'keep-too-large', tokens: total };
    const droppedMsgs = msgs.slice(0, msgs.length - keep);
    const summary = await summarizeDropped(droppedMsgs, { maxChars, llmSummarize });
    if (stillCurrent && !stillCurrent()) return {trimmed:false, reason:'stale-turn'};
    const r = await trimHistoryWithSummary(agent, {
        keepRecent: keep,
        summaryText: summary.text,
        turn,
        turnFrom: turn,
        logger,
        ctx,
        key,
        config,
        dataRoot: dataRoot ?? resolveDataRoot(config),
        droppedSeqs: droppedMsgs.map((m) => m.seq),
    });
    if (!r.ok) {
        traceContextless('[ctxbudget] 压缩未生效: ' + String(r.reason));
        return { trimmed: false, reason: r.reason ?? 'trim-failed', tokens: total, summarySource: summary.source };
    }
    logger?.info?.('[ctxbudget] 已按预算压缩: ' + total + ' → 约 ' + keptTokens() + ' tokens'
        + '（丢 ' + droppedMsgs.length + ' 条，摘要来源=' + summary.source + '，保留 ' + keep + ' 条）');
    return {
        trimmed: true,
        reason: 'trimmed',
        tokensBefore: total,
        tokensAfter: keptTokens(),
        keep,
        dropped: droppedMsgs.length,
        summarySource: summary.source,
        kept: r,
    };
}
/**
 * 【提交 B 用】一套骨架：把一个 agent 的 surface 摊平成 [{seq, role, text, tokens}]。
 * 口径与 maybeTrimByBudget 完全一致（跳过 node0；tool 等非消息节点只计 token 不进文本）。
 */
function flattenSession(agent) {
    const sess = agent?.session;
    const nodes = sess?.surface?.nodes;
    const out = [];
    if (!Array.isArray(nodes))
        return out;
    for (let i = 0; i < nodes.length; i++) {
        const seq = nodes[i];
        const ev = seq === undefined ? undefined : sess.eventAt?.(seq);
        if (!ev)
            continue;
        const isMsg = MESSAGE_TYPES.has(String(ev.type)) && i > 0;
        const role = String(ev.type).startsWith('assistant') ? 'assistant' : 'user';
        const text = isMsg ? eventText(sess, seq) : '';
        out.push({
            seq,
            role,
            text,
            tokens: isMsg ? estimateTokens(text) : estimateTokens(messageOf(sess, seq)),
            isMsg,
        });
    }
    return out;
}
/**
 * 【提交 B 用】粗估一个会话的上下文 tokens（中文按 字/3）。会话读不到就返回 0。
 */
export function estimateAgentTokens(agent) {
    try {
        return flattenSession(agent).reduce((n, it) => n + it.tokens, 0);
    }
    catch {
        return 0;
    }
}
/**
 * 【提交 B 用】最近 limit 条真实对话（跳过 node0 与注入块），按时间正序返回。
 * 轮换时拿它做摘要素材 / 「## 最近 N 条原文」。
 */
export function recentMessagesOf(agent, limit = 6) {
    const max = intOf(limit, 6, 1, 60);
    try {
        const msgs = flattenSession(agent).filter((it) => {
            if (!it.isMsg || !it.text)
                return false;
            // 注入块（历史/记忆/系统提示）不是"对话内容"
            if (/^\[(历史|记忆|系统|印象|约定|状态)/.test(it.text))
                return false;
            if (it.text === FIXED_SUMMARY_TEXT || /^（更早的对话/.test(it.text))
                return false;
            return true;
        });
        return msgs.slice(-max);
    }
    catch {
        return [];
    }
}
/**
 * 回合空闲后执行清理（插件硬约束：回合中 append 会坏记录 —— inject.ts 的既有约定）。
 * fire-and-forget，不阻塞调用方。
 */
export function scheduleContextlessTrim(agent, keepRecent, logger, ctx) {
    const wait = typeof agent?.whenIdle === 'function'
        ? agent.whenIdle().catch(() => undefined)
        : Promise.resolve();
    void wait.then(() => trimHistoryForContextless(agent, keepRecent, logger, ctx)).catch(() => undefined);
}
//# sourceMappingURL=contextless-trim.js.map
