/**
 * session-rotate.js — QQ 侧会话轮换（提交 B，2026-11-25，**默认关**）
 *
 * 背景：QQ 侧每轮全量发上下文、没有轮数上限，会话越聊越大（最大的单会话 17MB）。
 * 微信侧早就有「聊够 N 轮 + 中途空闲 ≥5 分钟 → 出摘要 → 换新会话」，QQ 侧没有。
 * 这里补上同一套，但**只在 config.sessionRotate === true 时**生效：
 *   · 判断：轮数 >= maxTurnsPerSession（默认 60）或上下文估算 > 30000 tokens，
 *           且距上一次交互 >= 5 分钟（不打断正在聊的人）；
 *   · 动作：旧会话出 ≤160 字摘要 → ①写 ctx-summary 留档 ②抽 ≤3 条事实进记忆库
 *           ③upsert 一条 persona ④新会话首条消息前置「上一段要点/相关记忆/最近原文」。
 *
 * 为什么摘要不在这里直接调模型：dist 里没有 silentTurn 通道，硬塞 followup 会让 AI
 * 漏出可见回复。所以这里留 `summarize` 注入口（宿主/扩展可以给一个真正调模型的实现），
 * 没注入时用本地抽取式摘要，保证"一定有东西可写、绝不阻塞入站"。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { traceContextless } from './contextless-store.js';
import {
    SUMMARY_PROMPT_PREFIX,
    appendCtxSummary,
    buildExtractiveSummary,
    ctxSummaryKeyOf,
    estimateAgentTokens,
    estimateTokens,
    recentMessagesOf,
} from './contextless-trim.js';
import {
    DEFAULT_SIGNAL_WINDOW,
    DEFAULT_TASK_THRESHOLD,
    MODE_CHAT,
    MODE_TASK,
    classifyScenario,
    collectSessionSignals,
    explainScenario,
    extractTaskAnchors,
    formatTaskAnchors,
} from './scenario-detect.js';

/** 轮换阈值（默认值；可用 config 覆盖）
 *  2026-11-25 任务 A：从「固定 60 轮」改成**按场景自适应** ——
 *    · 任务型（有工具/代码/长需求/路径/反复追同一目标）默认 250 轮、60k tokens；
 *    · 闲聊型（短句、表情、无工具）默认 1000 轮、100k tokens；
 *    · sessionRotateMode = auto|task|chat 可强制模式；
 *    · 旧配置 maxTurnsPerSession / sessionRotateTokens 仍生效：只在**判定不可用**时兜底。
 *  2026-11-30 按主人要求把默认值从 150/600 提到 250/1000（仍可在设置页微调）。 */
export const DEFAULT_MAX_TURNS_PER_SESSION = 60;
export const DEFAULT_ROTATE_TOKEN_LIMIT = 30000;
export const DEFAULT_MAX_TURNS_TASK = 250;
export const DEFAULT_MAX_TURNS_CHAT = 1000;
export const DEFAULT_ROTATE_TOKENS_TASK = 60000;
export const DEFAULT_ROTATE_TOKENS_CHAT = 100000;
export const DEFAULT_ROTATE_MODE = 'auto';
/** 距上次交互至少多久才允许轮换（5 分钟） */
export const ROTATE_IDLE_MIN_MS = 5 * 60 * 1000;
/** 旧会话摘要最大字数（闲聊型：寒暄几句话够用） */
export const ROTATE_SUMMARY_MAX_CHARS = 160;
/** 任务型摘要预算：要装下「在做什么 + 待办 + 文件路径 + 报错原文」，160 字放不下三类锚点 */
export const ROTATE_SUMMARY_MAX_CHARS_TASK = 420;
/** 新会话首条消息带多少条原文 */
export const ROTATE_RECENT_RAW = 6;
/** 摘要拆成事实进记忆库的上限 */
export const ROTATE_MAX_FACTS = 3;

/** ── 2026-12-24 R2：轮换阈值必须以「压缩后实际占用 / 模型实际上下文」为准 ──
 *
 *  旧实现只比**写死的绝对值**（30000 / 60000 / 100000），完全不看窗口大小。
 *  2026-12-24 本机实测到同一个模型声明 131072、实际只给了 32768
 *  （GET 127.0.0.1:8180/v1/models → context_length=32768），于是：
 *    · 131072 窗口：占用 80k 已 61%，但没到 100k → 不换，继续堆到截断；
 *    · 32768  窗口：占用 33k 早已超窗，但没到 60k → 不换，请求被引擎直接拒。
 *  所以新增「窗口占用比」这一等判据：占用比 >= 阈值就必须换档，
 *  绝对值阈值退化为**上限保护**（窗口很大时别无限拖）。
 *
 *  注意：窗口值只能来自①显式配置 ②向引擎实际询问；**不许**用 models.json
 *  或 profile 文案里的声明值顶替（见 selftest-rotate-threshold.mjs 的复现说明）。
 */
export const DEFAULT_ROTATE_USED_RATIO_TASK = 0.6;
export const DEFAULT_ROTATE_USED_RATIO_CHAT = 0.75;
/** 拿不到窗口时用的保守回退（宁可早换，也不要撞引擎上限） */
export const FALLBACK_CONTEXT_WINDOW = 32768;
/** 输出预算：估算占用时要给回复留出空间，否则「刚好塞满」也会被拒 */
export const ROTATE_OUTPUT_RESERVE_RATIO = 0.08;

/** 解析上下文窗口：显式配置 → 会话可观测值 → 保守回退。
 *  @returns {{tokens:number, source:string}} */
export function resolveContextWindow(config, agent) {
    const fromCfg = Number(config?.sessionContextWindow ?? config?.maxContextTokens ?? 0);
    if (Number.isFinite(fromCfg) && fromCfg >= 4096)
        return { tokens: Math.round(fromCfg), source: 'config' };
    for (const v of [agent?.contextWindow, agent?.model?.contextWindow, agent?.modelInfo?.contextLength]) {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 4096)
            return { tokens: Math.round(n), source: 'agent' };
    }
    return { tokens: FALLBACK_CONTEXT_WINDOW, source: 'fallback' };
}

const TURNS_VERSION = 1;

function intOf(v, dflt, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n))
        return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
}

/** 会话键 → 文件名安全键（与 ctx-summary 同一套规则，便于对同一会话对账） */
export function turnsKeyOf(sessionKey) {
    return ctxSummaryKeyOf(sessionKey);
}

/** session-turns 目录：<dataRoot>/.qqbot/session-turns */
export function turnsDirOf(dataRoot) {
    const root = String(dataRoot ?? '').trim() || resolve(process.cwd(), 'dshqqbot');
    return join(root, '.qqbot', 'session-turns');
}

export function turnsPathOf(dataRoot, sessionKey) {
    return join(turnsDirOf(dataRoot), turnsKeyOf(sessionKey) + '.json');
}

function emptyState() {
    return {
        v: TURNS_VERSION,
        sid: '',
        turns: 0,
        rotating: false,
        summary: '',
        rotatedFrom: '',
        at: 0,
        estTokens: 0,
        pendingIntro: '',
        // 2026-11-25 任务 A：最近一次场景判定的结果（诊断/设置页展示用，不参与计数）
        scenario: '',
        scenarioScore: 0,
        scenarioWhy: '',
    };
}

/** 读轮换状态（文件不存在/坏了都给默认值，绝不抛） */
export function loadTurns(dataRoot, sessionKey) {
    try {
        const p = turnsPathOf(dataRoot, sessionKey);
        if (!existsSync(p))
            return emptyState();
        const raw = JSON.parse(readFileSync(p, 'utf8'));
        const st = emptyState();
        if (raw && typeof raw === 'object') {
            st.sid = String(raw.sid ?? '');
            st.turns = intOf(raw.turns ?? 0, 0, 0, 1000000);
            st.rotating = raw.rotating === true;
            st.summary = String(raw.summary ?? '');
            st.rotatedFrom = String(raw.rotatedFrom ?? '');
            st.at = Number(raw.at) || 0;
            st.estTokens = intOf(raw.estTokens ?? 0, 0, 0, 100000000);
            st.pendingIntro = String(raw.pendingIntro ?? '');
            st.scenario = (raw.scenario === MODE_TASK || raw.scenario === MODE_CHAT) ? String(raw.scenario) : '';
            st.scenarioScore = Number(raw.scenarioScore) || 0;
            st.scenarioWhy = String(raw.scenarioWhy ?? '');
        }
        return st;
    }
    catch (err) {
        traceContextless('[rotate] 读状态失败(按新会话算): ' + (err instanceof Error ? err.message : String(err)));
        return emptyState();
    }
}

/** 写轮换状态（原子替换；失败只记日志） */
export function saveTurns(dataRoot, sessionKey, state) {
    try {
        const dir = turnsDirOf(dataRoot);
        mkdirSync(dir, { recursive: true });
        const p = turnsPathOf(dataRoot, sessionKey);
        const body = JSON.stringify({ v: TURNS_VERSION, ...state });
        const tmp = p + '.tmp';
        writeFileSync(tmp, body, 'utf8');
        try {
            // 先写临时文件再改名，避免半截 json 被读到
            renameSync(tmp, p);
        }
        catch {
            writeFileSync(p, body, 'utf8');
        }
        return true;
    }
    catch (err) {
        traceContextless('[rotate] 写状态失败: ' + (err instanceof Error ? err.message : String(err)));
        return false;
    }
}

function clip(text, max) {
    const t = String(text ?? '').replace(/[ \t]+/g, ' ').trim();
    if (!t)
        return '';
    return t.length > max ? t.slice(0, Math.max(1, max - 1)) + '…' : t;
}

/**
 * 给旧会话出一段摘要（≤maxChars 字）。
 * 有 summarize 注入就用它（收到 {messages,promptPrefix,maxChars,mode}，返回字符串），
 * 没有/失败就用本地抽取式，最后兜底一句人话。
 *
 * 2026-11-25 任务 A：任务型会话额外把「待办 / 文件路径 / 报错原文」原样拼到摘要尾部 ——
 *   模型摘要漏写、或直接退回抽取式时，这三类硬信息也不会丢（聊到一半的需求不能因为换档消失）。
 */
export async function summarizeInto({ agent, maxChars, summarize, logger, mode } = {}) {
    // 任务型给更大预算（420），闲聊型沿用 160；显式传 maxChars 时以调用方为准。
    const budget = maxChars ?? (mode === MODE_TASK ? ROTATE_SUMMARY_MAX_CHARS_TASK : ROTATE_SUMMARY_MAX_CHARS);
    const limit = intOf(budget, ROTATE_SUMMARY_MAX_CHARS, 40, 2000);
    const msgs = recentMessagesOf(agent, 60);
    const isTask = mode === MODE_TASK;
    let base = '';
    if (typeof summarize === 'function' && msgs.length > 0) {
        try {
            const raw = await summarize({ messages: msgs, promptPrefix: SUMMARY_PROMPT_PREFIX, maxChars: limit, mode: isTask ? MODE_TASK : MODE_CHAT });
            const t = clip(raw, limit);
            if (t)
                base = t;
        }
        catch (err) {
            traceContextless('[rotate] 摘要器失败(回退本地抽取): ' + (err instanceof Error ? err.message : String(err)));
            logger?.debug?.('[rotate] 摘要器失败: ' + (err instanceof Error ? err.message : String(err)));
        }
    }
    if (!base) {
        const ex = buildExtractiveSummary(msgs, limit);
        if (ex) {
            // 去掉抽取式摘要自带的标题行，轮换摘要要的是"要点本身"
            base = clip(ex.replace(/^（更早的对话已压缩，以下是要点）\n?/, '').replace(/\n/g, '；'), limit);
        }
    }
    if (!base)
        base = '（这一段聊得比较久，之前的细节没留全，接着聊就行）';
    if (!isTask)
        return base;
    // ── 任务型：补锚点（待办/报错/文件）──
    //   预算怎么分：主体至少留 40%（不然只剩一堆路径，看不出在干嘛），锚点吃剩下的额度。
    //   锚点之间按「待办 → 报错 → 文件」顺序裁，前两类被裁掉时才丢路径 —— 待办和报错优先。
    const anchors = extractTaskAnchors(msgs);
    const anchorLine = formatTaskAnchors(anchors);
    if (!anchorLine)
        return base;
    const reserve = Math.max(24, Math.floor(limit * 0.4));
    const head = clip(base, Math.max(16, limit - reserve - 1));
    const remain = Math.max(12, limit - head.length - 1);
    return head + '｜' + clip(anchorLine, remain);
}

/** 摘要 → ≤3 条事实（去重交给记忆库自己的 cos 阈值 0.92） */
export function factsOf(summary) {
    const parts = String(summary ?? '')
        .split(/[。！？；\n]+/)
        .map((s) => s.replace(/^(她|对方|我|你)[：:]\s*/, '').trim())
        .filter((s) => s.length >= 6 && s.length <= 120);
    return parts.slice(0, ROTATE_MAX_FACTS);
}

/** 记忆库是扩展侧的实现，按数据根动态加载；没有就静默跳过 */
async function loadMemoryDb(dataRoot) {
    try {
        const root = String(dataRoot ?? '').trim();
        if (!root)
            return null;
        const p = join(root, '.qqbot-extensions', 'lib', 'memory-db.mjs');
        if (!existsSync(p))
            return null;
        return await import(pathToFileURL(p).href);
    }
    catch (err) {
        traceContextless('[rotate] 记忆库加载失败(跳过记忆写入): ' + (err instanceof Error ? err.message : String(err)));
        return null;
    }
}

/**
 * 组装新会话首条消息前缀。
 * 结构固定三节：## 上一段要点 / ## 相关记忆 / ## 最近 N 条原文（空节直接省掉）。
 */
export function buildIntro({ summary, recallText, recent } = {}) {
    const parts = [];
    const s = String(summary ?? '').trim();
    if (s)
        parts.push('## 上一段要点\n' + s);
    const r = String(recallText ?? '').trim();
    if (r)
        parts.push('## 相关记忆\n' + r);
    const list = Array.isArray(recent) ? recent.slice(-ROTATE_RECENT_RAW) : [];
    if (list.length > 0) {
        const lines = list.map((m) => (m.role === 'assistant' ? '她：' : '对方：') + clip(m.text, 120)).filter(Boolean);
        if (lines.length > 0)
            parts.push('## 最近 ' + lines.length + ' 条原文\n' + lines.join('\n'));
    }
    return parts.join('\n\n');
}

/** 取走并清空"待注入的上一段要点"（新会话第一条消息前用） */
export function takePendingIntro({ dataRoot, sessionKey } = {}) {
    try {
        if (!dataRoot || !sessionKey)
            return '';
        const st = loadTurns(dataRoot, sessionKey);
        if (!st.pendingIntro)
            return '';
        const intro = st.pendingIntro;
        st.pendingIntro = '';
        saveTurns(dataRoot, sessionKey, st);
        return intro;
    }
    catch {
        return '';
    }
}

/**
 * 记一轮：**轮数的唯一写入点**（2026-11-25 统一计数）。
 * 由 outbound 的 turn/end 调一次（一轮结束才 +1），原来 outbound 里的 `record.turns` 内存计数已停用。
 * 这样「轮数」只有一处真相：`.qqbot/session-turns/<key>.json`，重启不归零、GUI/QQ 两边读同一个数。
 * @returns {{turns:number, state:object}}
 */
export function bumpTurns({ dataRoot, sessionKey, sid, at = Date.now() } = {}) {
    if (!dataRoot || !sessionKey)
        return { turns: 0, state: emptyState() };
    const state = loadTurns(dataRoot, sessionKey);
    const nowSid = String(sid ?? '');
    if (state.sid && nowSid && state.sid !== nowSid) {
        // 档被换过（forceRotate / cwd 迁移）→ 新档从头数
        state.turns = 0;
        state.pendingIntro = '';
        state.sid = nowSid;
    }
    else if (nowSid && !state.sid) {
        state.sid = nowSid;
    }
    state.turns = (Number(state.turns) || 0) + 1;
    state.at = Number(at) || Date.now();
    state.rotating = false;
    saveTurns(dataRoot, sessionKey, state);
    return { turns: state.turns, state };
}

/**
 * 每轮入口调用一次：**只读**轮数（不再自增，见 bumpTurns），够阈值 + 够空闲才真轮换。
 * 由 session-manager.getOrCreate 在 `config.sessionRotate === true` 时调用。
 * @returns {Promise<{rotated:boolean, reason?:string, turns?:number, estTokens?:number,
 *                    oldSid?:string, newSessionId?:string, summary?:string}>}
 */
export async function maybeRotate({ manager, key, scope, peerId, config, logger, dataRoot, now = Date.now(), summarize } = {}) {
    if (!manager || !key)
        return { rotated: false, reason: 'bad-args' };
    const root = dataRoot;
    if (!root)
        return { rotated: false, reason: 'no-data-root' };
    const live = manager.sessions?.get?.(key);
    const state = loadTurns(root, key);
    const nowSid = live?.sessionId ? String(live.sessionId) : '';
    let dirty = false;
    // 会话档被换过（外部 forceRotate / cwd 迁移 / 重启后重建）→ 计数归零，不立刻轮换
    if (state.sid && nowSid && state.sid !== nowSid) {
        traceContextless('[rotate] 会话档已变，计数归零: key=' + key);
        state.turns = 0;
        state.pendingIntro = '';
        state.sid = nowSid;
        dirty = true;
    }
    if (state.rotating) {
        // 上一轮如果中途挂了，这里清掉挂起标记（真在跑的话下一轮也会重算）
        state.rotating = false;
        dirty = true;
    }
    const prevAt = Number(state.at) || 0;
    const turns = Number(state.turns) || 0;
    if (!live) {
        if (dirty)
            saveTurns(root, key, state);
        return { rotated: false, reason: 'no-live-session', turns };
    }
    // ── 2026-11-25 任务 A：先判「任务型 / 闲聊型」，再按场景取阈值 ──
    //   强制模式（sessionRotateMode=task|chat）跳过判定；auto 时用最近 N 条可观测信号打分。
    //   判定失败/没素材 → scenario 为空 → 退回旧的固定阈值（maxTurnsPerSession / sessionRotateTokens）。
    let scenario = '';
    let verdict = null;
    const forced = String(config?.sessionRotateMode ?? DEFAULT_ROTATE_MODE).trim().toLowerCase();
    if (forced === MODE_TASK || forced === MODE_CHAT) {
        scenario = forced;
    }
    else {
        try {
            const win = intOf(config?.sessionRotateWindow ?? DEFAULT_SIGNAL_WINDOW, DEFAULT_SIGNAL_WINDOW, 4, 60);
            const th = Number(config?.sessionRotateTaskScore ?? DEFAULT_TASK_THRESHOLD);
            const sig = collectSessionSignals(live.agent, { msgLimit: win });
            verdict = classifyScenario({
                messages: sig.messages,
                toolCalls: sig.toolCalls,
                threshold: Number.isFinite(th) ? th : DEFAULT_TASK_THRESHOLD,
            });
            if (verdict.stats.messages > 0)
                scenario = verdict.mode;
        }
        catch (e) {
            traceContextless('[rotate] 场景判定失败(退回固定阈值): ' + (e instanceof Error ? e.message : String(e)));
        }
    }
    const why = verdict ? explainScenario(verdict) : ('mode=' + (scenario || 'fallback') + ' (强制或无法判定)');
    if (state.scenario !== scenario || state.scenarioScore !== (verdict?.score ?? 0) || state.scenarioWhy !== why) {
        state.scenario = scenario;
        state.scenarioScore = verdict?.score ?? 0;
        state.scenarioWhy = why;
        dirty = true;
    }
    const taskMode = scenario === MODE_TASK;
    const chatMode = scenario === MODE_CHAT;
    const maxTurns = taskMode
        ? intOf(config?.sessionRotateTaskTurns ?? config?.maxTurnsTask ?? DEFAULT_MAX_TURNS_TASK, DEFAULT_MAX_TURNS_TASK, 4, 10000)
        : chatMode
            ? intOf(config?.sessionRotateChatTurns ?? config?.maxTurnsChat ?? DEFAULT_MAX_TURNS_CHAT, DEFAULT_MAX_TURNS_CHAT, 4, 10000)
            : intOf(config?.maxTurnsPerSession ?? DEFAULT_MAX_TURNS_PER_SESSION, DEFAULT_MAX_TURNS_PER_SESSION, 4, 10000);
    const tokenLimit = taskMode
        ? intOf(config?.sessionRotateTaskTokens ?? config?.sessionRotateTokensTask ?? DEFAULT_ROTATE_TOKENS_TASK, DEFAULT_ROTATE_TOKENS_TASK, 1000, 10000000)
        : chatMode
            ? intOf(config?.sessionRotateChatTokens ?? config?.sessionRotateTokensChat ?? DEFAULT_ROTATE_TOKENS_CHAT, DEFAULT_ROTATE_TOKENS_CHAT, 1000, 10000000)
            : intOf(config?.sessionRotateTokens ?? DEFAULT_ROTATE_TOKEN_LIMIT, DEFAULT_ROTATE_TOKEN_LIMIT, 1000, 10000000);
    const estTokens = estimateAgentTokens(live.agent);
    // ── 2026-12-24 R2：窗口占用比是一等判据 ──
    const ctxWin = resolveContextWindow(config, live.agent);
    const usable = Math.max(4096, Math.round(ctxWin.tokens * (1 - ROTATE_OUTPUT_RESERVE_RATIO)));
    const ratioLimit = taskMode
        ? Number(config?.sessionRotateTaskUsedRatio ?? config?.sessionRotateUsedRatioTask ?? DEFAULT_ROTATE_USED_RATIO_TASK)
        : chatMode
            ? Number(config?.sessionRotateChatUsedRatio ?? config?.sessionRotateUsedRatioChat ?? DEFAULT_ROTATE_USED_RATIO_CHAT)
            : Number(config?.sessionRotateUsedRatio ?? DEFAULT_ROTATE_USED_RATIO_CHAT);
    const ratio = Number.isFinite(ratioLimit) && ratioLimit > 0.1 && ratioLimit <= 1
        ? ratioLimit
        : DEFAULT_ROTATE_USED_RATIO_CHAT;
    const usedRatio = usable > 0 ? estTokens / usable : 0;
    logger?.debug?.('[rotate] ' + why + ' key=' + key + ' turns=' + turns + '/' + maxTurns
        + ' est=' + estTokens + '/' + tokenLimit
        + ' win=' + ctxWin.tokens + '(' + ctxWin.source + ') used=' + (usedRatio * 100).toFixed(1) + '%/' + (ratio * 100) + '%');
    const overTurns = turns >= maxTurns;
    const overTokens = estTokens > tokenLimit;
    // 占用比超线 = 容量侧信号；但少量轮次时**不能单独换档**（2026-12-25 修）：
    //   实测仅 4 轮、est=23088 时会因为系统提示/信条等注入块占满 32768 窗口的 76%
    //   就立刻换新会话；而新会话首条又会重新注入同一批块，换完照样满 —— 只是把
    //   历史切碎、让用户看到"动不动就开新会话"。
    //   规则：
    //     · 轮数达线（maxTurns）→ 可换（长会话上限，避免无限堆积）；
    //     · 仅凭占用比/绝对值 → 还必须轮数达到安全下限（min(maxTurns, 20)），
    //       越过这个下限仍满，才真换；轮数个位数时由上下文压缩兜底。
    const overRatio = usedRatio >= ratio;
    const capacityHit = (overRatio || overTokens) && turns >= Math.min(maxTurns, 20);
    if (!overTurns && !capacityHit) {
        if (dirty)
            saveTurns(root, key, state);
        return { rotated: false, reason: 'below-threshold', turns, maxTurns, estTokens, scenario, tokenLimit, score: verdict?.score ?? 0, contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio };
    }
    const idleMs = prevAt > 0 ? now - prevAt : 0;
    if (idleMs < ROTATE_IDLE_MIN_MS) {
        if (dirty)
            saveTurns(root, key, state);
        return { rotated: false, reason: 'not-idle', turns, estTokens, idleMs, contextWindow: ctxWin.tokens, usedRatio };
    }
    // ── 到这里才真动 ──
    state.rotating = true;
    saveTurns(root, key, state);
    const oldSid = nowSid || String(state.sid || '');
    const memScope = String(scope ?? '') + ':' + String(peerId ?? '');
    const recent = recentMessagesOf(live.agent, ROTATE_RECENT_RAW);
    const summary = await summarizeInto({
        agent: live.agent,
        maxChars: scenario === MODE_TASK ? ROTATE_SUMMARY_MAX_CHARS_TASK : ROTATE_SUMMARY_MAX_CHARS,
        summarize,
        logger,
        mode: scenario,
    });
    // ① 留档：同一份摘要进 ctx-summary（与预算压缩共用一套账，每会话留 3 条）
    try {
        await appendCtxSummary({
            dataRoot: root,
            sessionKey: key,
            at: now,
            turnFrom: Math.max(1, turns - 1),
            turnTo: turns,
            fromSeq: null,
            toSeq: null,
            text: summary,
            tokens: estimateTokens(summary),
            dropped: [],
        });
    }
    catch (err) {
        traceContextless('[rotate] 写 ctx-summary 失败(不影响轮换): ' + (err instanceof Error ? err.message : String(err)));
    }
    // ② 事实 + ③ persona：记忆库不在（未装扩展）就跳过，绝不拖垮轮换
    const db = await loadMemoryDb(root);
    if (db) {
        for (const text of factsOf(summary)) {
            try {
                await db.remember(root, memScope, { text, kind: 'fact' });
            }
            catch (err) {
                traceContextless('[rotate] 记忆写入失败: ' + (err instanceof Error ? err.message : String(err)));
            }
        }
        try {
            db.setPersona(root, memScope, { ckey: '上一段要点', cvalue: clip(summary, 160), weight: 3 });
        }
        catch (err) {
            traceContextless('[rotate] persona 写入失败: ' + (err instanceof Error ? err.message : String(err)));
        }
    }
    // ④ 换新会话（旧档文件保留在宿主 sessions 目录里，可回看）
    let rotated = null;
    try {
        rotated = await manager.forceRotate(scope, peerId, 'rotate-summary');
    }
    catch (err) {
        traceContextless('[rotate] forceRotate 失败: ' + (err instanceof Error ? err.message : String(err)));
        state.rotating = false;
        saveTurns(root, key, state);
        return { rotated: false, reason: 'rotate-failed', turns, estTokens };
    }
    const newSid = String(rotated?.sessionId ?? '');
    // 相关记忆：拿旧摘要去记忆库捞 4 条，拼进首条消息
    let recallText = '';
    if (db) {
        try {
            const hits = await db.recall(root, memScope, summary, undefined);
            if (Array.isArray(hits) && hits.length > 0) {
                const block = db.formatRecallBlock(hits.slice(0, 4), undefined) || '';
                recallText = String(block).replace(/^\s*\[记忆\]\s*/, '').replace(/\[\/记忆\]\s*$/, '').trim();
            }
        }
        catch (err) {
            traceContextless('[rotate] 召回失败(首条消息少一节): ' + (err instanceof Error ? err.message : String(err)));
        }
    }
    const intro = buildIntro({ summary, recallText, recent });
    const next = emptyState();
    next.sid = newSid;
    next.turns = 0;
    next.summary = summary;
    next.rotatedFrom = oldSid;
    next.at = now;
    next.pendingIntro = intro;
    // 新档继承「本次是按什么场景换的」——诊断页看得到，下一轮起重新判定
    next.scenario = scenario;
    next.scenarioScore = verdict?.score ?? 0;
    next.scenarioWhy = why;
    saveTurns(root, key, next);
    logger?.info?.('[rotate] 已轮换会话: key=' + key + ' scenario=' + (scenario || 'fallback') + ' turns=' + turns + '/' + maxTurns
        + ' est=' + estTokens + ' old=' + String(oldSid).slice(0, 8) + '… new=' + String(newSid).slice(0, 8) + '…');
    traceContextless('[rotate] ok key=' + key + ' turns=' + turns + ' est=' + estTokens + ' mode=' + (scenario || 'fallback'));
    return { rotated: true, reason: 'rotated', turns, estTokens, oldSid, newSessionId: newSid, summary, scenario, maxTurns, tokenLimit };
}
