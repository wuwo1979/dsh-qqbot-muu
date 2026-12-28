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
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { traceContextless } from './contextless-store.js';
import { normalizeTurnLimit, normalizeStrictTurns } from './rotate-config.js';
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
// v21（2026-12-26）：维护者要求的轮数范围 —— 任务型 600-800（默认 700）、闲聊型 1000-1200（默认 1100）。
// 注意：默认策略下轮数只是安全样本门槛/提醒，不单独触发换档；只有显式 sessionRotateStrictTurns=true 才按此硬上限换档。
export const DEFAULT_MAX_TURNS_TASK = 700;
export const DEFAULT_MAX_TURNS_CHAT = 1100;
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

/** ── 2026-12-26 v20：窗口/占用以 DSH 会话投影（contextPressure）为准 ──
 *
 *  线上事故：会话8（群聊）22 轮、DSH 界面显示上下文 7% 就被换新会话。
 *  原因是 resolveContextWindow 只认 agent.contextWindow 等字段（DSH agent 上并无此字段），
 *  取不到就回退成 32768；再用 estimateAgentTokens≈28191 去算占用比 = 93.5% 越线。
 *  DSH 会话投影里本来就有真实值：contextWindow=1048576、pressureTokens=78472（约 7.5%）。
 *  这里补上「活会话投影 → DSH 会话投影缓存 → fallback」三级来源，并区分
 *  "窗口是否可信"：无窗口证据时不再拿假 32k 窗口算占用比，只用旧绝对值兜底。
 */
function normalizePressure(raw, source) {
    if (!raw || typeof raw !== 'object')
        return null;
    const win = Number(raw.contextWindow);
    if (!Number.isFinite(win) || win < 4096)
        return null;
    // v21：区分「有效零 / 缺失 / 非法」；缺失或非法不得悄悄当 0，也不得盖掉更完整的候选。
    const stateOf = (v) => {
        if (v === undefined || v === null)
            return { state: 'missing', n: null };
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1e9)
            return { state: 'invalid', n: null };
        return { state: n === 0 ? 'zero' : 'value', n: Math.round(n) };
    };
    const p = stateOf(raw.pressureTokens);
    const s = stateOf(raw.surfaceTokens);
    return {
        contextWindow: Math.round(win),
        pressureTokens: p.n,
        pressureState: p.state,
        surfaceTokens: s.n,
        surfaceState: s.state,
        source,
    };
}

export function liveContextPressure(agent) {
    const cands = [
        agent?.contextPressure,
        agent?.session?.contextPressure,
        agent?.projections?.values?.contextPressure,
        agent?.session?.projections?.values?.contextPressure,
    ];
    try {
        const p = agent?.session?.projections?.get?.('contextPressure');
        cands.push(p?.value ?? p);
    }
    catch { /* ignore */ }
    try {
        cands.push(agent?.session?.snapshot?.()?.projections?.values?.contextPressure);
    }
    catch { /* ignore */ }
    // 不再「第一个有 contextWindow 就返回」（残缺候选会截断后面带 pressureTokens 的完整候选）：
    // 优先选带有效占用的候选，其次任意有效窗口候选。
    let best = null;
    for (const c of cands) {
        const n = normalizePressure(c, 'session');
        if (!n)
            continue;
        if (n.pressureState === 'value' || n.pressureState === 'zero')
            return n;
        if (!best)
            best = n;
    }
    return best;
}

function dshHomeDirs() {
    const out = [];
    const add = (p) => { const s = String(p || '').trim(); if (s && !out.includes(s)) out.push(s); };
    add(process.env.DSH_HOME);
    if (process.env.APPDATA)
        add(join(process.env.APPDATA, 'dsh-desktop', 'harness'));
    const up = process.env.USERPROFILE || process.env.HOME;
    if (up) {
        add(join(up, 'AppData', 'Roaming', 'dsh-desktop', 'harness'));
        add(join(up, '.dsh'));
    }
    return out;
}

// 投影缓存短缓存：按路径 + mtime/size 失效，避免每条消息同步解析整份大 JSON。
const PRESSURE_CACHE = new Map();
export function _clearContextPressureCache() { PRESSURE_CACHE.clear(); }

/** 从 DSH 会话投影缓存读 contextPressure（只读；文件缺失/损坏/换 SID 返回 null）。 */
export function readSessionContextPressure(sessionId, homes) {
    const sid = String(sessionId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(sid))
        return null;
    for (const home of (homes || dshHomeDirs())) {
        try {
            const p = join(home, 'storages', 'session_projcache', 'sessions', sid + '.json');
            if (!existsSync(p))
                continue;
            const st = statSync(p);
            const hit = PRESSURE_CACHE.get(p);
            if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.sid === sid)
                return hit.value ? { ...hit.value } : null;
            let value = null;
            try {
                const j = JSON.parse(readFileSync(p, 'utf8'));
                const rows = j?.record?.rows;
                const fileSid = String(j?.record?.sessionId || j?.sessionId || rows?.sessionMeta?.val?.sessionId || rows?.sessionMeta?.val?.id || '');
                let n = normalizePressure(rows?.contextPressure?.val || rows?.contextTimeline?.val, 'session');
                // SID 必须一致：同名缓存/换会话后的旧文件不能拿来除新窗口。
                if (n && fileSid && fileSid !== sid)
                    n = null;
                if (n) {
                    n.seq = Number(rows?.contextPressure?.seq) || 0;
                    n.file = p;
                }
                value = n;
            }
            catch { value = null; }
            if (PRESSURE_CACHE.size>=256 && !hit) PRESSURE_CACHE.delete(PRESSURE_CACHE.keys().next().value);
            PRESSURE_CACHE.set(p, { mtimeMs: st.mtimeMs, size: st.size, sid, value });
            if (value)
                return { ...value };
        }
        catch { /* 换下一个候选目录 */ }
    }
    return null;
}

/** 解析上下文窗口：显式配置 → 会话投影/可观测值 → 保守回退。
 *  @returns {{tokens:number, source:string, pressureTokens?:number, surfaceTokens?:number}} */
export function resolveContextWindow(config, agent, pressure) {
    const fromCfg = Number(config?.sessionContextWindow ?? config?.maxContextTokens ?? 0);
    if (Number.isFinite(fromCfg) && fromCfg >= 4096)
        return { tokens: Math.round(fromCfg), source: 'config', pressureTokens: pressure?.pressureTokens, surfaceTokens: pressure?.surfaceTokens };
    const p = pressure || liveContextPressure(agent);
    if (p)
        return {
            tokens: p.contextWindow, source: 'session', pressureTokens: p.pressureTokens,
            pressureState: p.pressureState, surfaceTokens: p.surfaceTokens, surfaceState: p.surfaceState,
            seq: p.seq, pressureSource: p.source,
        };
    for (const v of [agent?.contextWindow, agent?.model?.contextWindow, agent?.modelInfo?.contextLength, agent?.session?.contextWindow, agent?.session?.model?.contextWindow]) {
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

/** 轮换诊断（v21）：记录「为什么换档 / 为什么保留」，只存匿名标识与数值，不落聊天原文/账号/密钥。 */
export function rotateDiagPathOf(dataRoot) {
    const root = String(dataRoot ?? '').trim() || resolve(process.cwd(), 'dshqqbot');
    return join(root, '.qqbot', 'session-rotate', 'diagnostics.json');
}

export function loadRotateDiagnostics(dataRoot) {
    try {
        const j = JSON.parse(readFileSync(rotateDiagPathOf(dataRoot), 'utf8'));
        return Array.isArray(j) ? j : (Array.isArray(j?.items) ? j.items : []);
    }
    catch { return []; }
}

function anonHash(value) {
    return createHash('sha1').update(String(value || '')).digest('hex').slice(0, 10);
}

function recordRotateDecision(dataRoot, entry) {
    try {
        const p = rotateDiagPathOf(dataRoot);
        const list = loadRotateDiagnostics(dataRoot);
        const item = {
            at: Date.now(),
            v: 1,
            keyHash: anonHash(entry.key),
            sidHash: anonHash(entry.sid),
            decision: entry.decision, // keep | rotate | would-rotate | already-rotating | failed
            reason: entry.reason || '',
            scope: entry.scope || '',
            scenario: entry.scenario || '',
            turns: entry.turns ?? 0,
            maxTurns: entry.maxTurns ?? 0,
            maxTurnsSource: entry.maxTurnsSource || '',
            maxTurnsWarning: entry.maxTurnsWarning || '',
            strictTurns: entry.strictTurns === true,
            idleMs: entry.idleMs ?? null,
            estTokens: entry.estTokens ?? null,
            usageTokens: entry.usageTokens ?? null,
            usageSource: entry.usageSource || '',
            pressureState: entry.pressureState || '',
            contextWindow: entry.contextWindow ?? null,
            contextWindowSource: entry.contextWindowSource || '',
            projectionSeq: entry.projectionSeq ?? null,
            usedRatio: entry.usedRatio == null ? null : Number(entry.usedRatio.toFixed(4)),
            ratioLimit: entry.ratioLimit ?? null,
            overRatio: entry.overRatio === true,
            overTokens: entry.overTokens === true,
            overTurns: entry.overTurns === true,
        };
        list.push(item);
        const ring = list.slice(-80);
        mkdirSync(join(p, '..'), { recursive: true });
        const tmp = p + '.tmp';
        writeFileSync(tmp, JSON.stringify({ v: 1, updatedAt: Date.now(), items: ring }, null, 2), 'utf8');
        try { renameSync(tmp, p); } catch { writeFileSync(p, JSON.stringify({ v: 1, updatedAt: Date.now(), items: ring }, null, 2), 'utf8'); }
    }
    catch { /* 诊断写失败不影响轮换 */ }
}

function emptyState() {
    return {
        v: TURNS_VERSION,
        sid: '',
        turns: 0,
        rotating: false,
        rotatingAt: 0,
        rotateToken: '',
        // v22：每轮 bumpTurns 递增修订号；maybeRotate 在异步边界后用它识别「同 SID 新回合」竞争
        rev: 0,
        summary: '',
        rotatedFrom: '',
        at: 0,
        estTokens: 0,
        pendingIntro: '',
        // v23：交接代次 + 领取预留（并发两个入站不得同时注入；消费/写盘失败保留）
        introGen: 0,
        introClaim: '',
        introClaimedAt: 0,
        // 2026-11-25 任务 A：最近一次场景判定的结果（诊断/设置页展示用，不参与计数）
        scenario: '',
        scenarioScore: 0,
        scenarioWhy: '',
    };
}

/** v23：交接状态写盘失败时的恢复侧车（位于同目录 .handoff，不与 turnsPath 的 .tmp 注入冲突） */
function handoffPathOf(dataRoot, sessionKey) {
    return turnsPathOf(dataRoot, sessionKey) + '.handoff';
}

function tryRecoverHandoff(dataRoot, sessionKey, st) {
    try {
        const hp = handoffPathOf(dataRoot, sessionKey);
        if (!existsSync(hp))
            return st;
        const h = JSON.parse(readFileSync(hp, 'utf8'));
        if (!h || typeof h !== 'object' || !h.sid)
            return st;
        // 仅当侧车属于当前交接代次（磁盘状态未进入新 SID 或仍是同一新 SID）才应用一次
        if (st.sid && String(st.sid) === String(h.sid) && st.pendingIntro === String(h.intro ?? ''))
            return st;
        const merged = emptyState();
        merged.sid = String(h.sid);
        merged.turns = 0;
        merged.rev = 0;
        merged.summary = String(h.summary ?? '');
        merged.rotatedFrom = String(h.from ?? '');
        merged.at = Number(h.at) || Date.now();
        merged.pendingIntro = String(h.intro ?? '');
        merged.introGen = intOf(h.introGen ?? 1, 1, 1, 1000000);
        merged.scenario = (h.scenario === MODE_TASK || h.scenario === MODE_CHAT) ? String(h.scenario) : '';
        merged.scenarioScore = Number(h.scenarioScore) || 0;
        merged.scenarioWhy = String(h.scenarioWhy ?? '');
        if (saveTurns(dataRoot, sessionKey, merged)) {
            try { unlinkSync(hp); } catch { /* 下次按 sid+intro 幂等跳过 */ }
            return merged;
        }
        // 写盘仍失败：本次内存返回合并态（保证当前进程映射一致），侧车保留供下次恢复一次
        return merged;
    }
    catch { return st; }
}

/** 读轮换状态（文件不存在/坏了都给默认值，绝不抛） */
export function loadTurns(dataRoot, sessionKey) {
    try {
        const p = turnsPathOf(dataRoot, sessionKey);
        if (!existsSync(p))
            return tryRecoverHandoff(dataRoot, sessionKey, emptyState());
        const raw = JSON.parse(readFileSync(p, 'utf8'));
        const st = emptyState();
        if (raw && typeof raw === 'object') {
            st.sid = String(raw.sid ?? '');
            st.turns = intOf(raw.turns ?? 0, 0, 0, 1000000);
            st.rotating = raw.rotating === true;
            st.rotatingAt = Number(raw.rotatingAt) || 0;
            st.rotateToken = String(raw.rotateToken ?? '');
            st.rev = intOf(raw.rev ?? 0, 0, 0, 100000000);
            st.summary = String(raw.summary ?? '');
            st.rotatedFrom = String(raw.rotatedFrom ?? '');
            st.at = Number(raw.at) || 0;
            st.estTokens = intOf(raw.estTokens ?? 0, 0, 0, 100000000);
            st.pendingIntro = String(raw.pendingIntro ?? '');
            st.introGen = intOf(raw.introGen ?? 0, 0, 0, 1000000);
            st.introClaim = String(raw.introClaim ?? '');
            st.introClaimedAt = Number(raw.introClaimedAt) || 0;
            st.scenario = (raw.scenario === MODE_TASK || raw.scenario === MODE_CHAT) ? String(raw.scenario) : '';
            st.scenarioScore = Number(raw.scenarioScore) || 0;
            st.scenarioWhy = String(raw.scenarioWhy ?? '');
        }
        return tryRecoverHandoff(dataRoot, sessionKey, st);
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
        catch (e1) {
            // v23：rename 失败不再直接 writeFileSync 覆盖目标（会破坏原子性）；重试一次，仍失败则清理自己写的 tmp 并报失败。
            try {
                renameSync(tmp, p);
            }
            catch {
                try { if (existsSync(tmp)) renameSync(tmp, tmp + '.failed-' + Date.now()); } catch { /* ignore */ }
                throw e1;
            }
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

/**
 * v23：两阶段领取上一段要点 —— 先 claim（只允许新 SID/当前交接代次，且原子写入领取预留，
 * 并发第二个入站看到未过期预留直接返回 null，不会同时注入），宿主确认接收后再 consume；
 * 领取后未确认（失败/放弃/超时）时预留过期可重领；同文不同代用 introGen 区分。
 */
export const INTRO_CLAIM_TTL_MS = 60 * 1000;

const _introDigest = (text) => createHash('sha1').update(String(text)).digest('hex').slice(0, 12);

export function releasePendingIntroClaim({ dataRoot, sessionKey, sid, claim } = {}) {
    try {
        if (!dataRoot || !sessionKey)
            return false;
        const st = loadTurns(dataRoot, sessionKey);
        if (!st.pendingIntro || !st.introClaim)
            return false;
        if (sid && st.sid && String(st.sid) !== String(sid))
            return false;
        if (claim && st.introClaim !== String(claim))
            return false;
        st.introClaim = '';
        st.introClaimedAt = 0;
        return saveTurns(dataRoot, sessionKey, st);
    }
    catch { return false; }
}

export function claimPendingIntro({ dataRoot, sessionKey, sid } = {}) {
    try {
        if (!dataRoot || !sessionKey)
            return null;
        const st = loadTurns(dataRoot, sessionKey);
        if (!st.pendingIntro)
            return null;
        if (sid && st.sid && String(st.sid) !== String(sid))
            return null;
        const now = Date.now();
        const claim = _introDigest(st.pendingIntro);
        // 未过期的既有领取（且是同代同摘要）→ 视为另一入站正在提交中，不可并发再领取
        if (st.introClaim && now - (Number(st.introClaimedAt) || 0) < INTRO_CLAIM_TTL_MS)
            return null;
        const prev = { introClaim: st.introClaim, introClaimedAt: st.introClaimedAt };
        st.introClaim = claim;
        st.introClaimedAt = now;
        if (!saveTurns(dataRoot, sessionKey, st)) {
            // 领取预留写不下 → 不发放 ticket，避免两个入站都以为自己是持有者
            st.introClaim = prev.introClaim;
            st.introClaimedAt = prev.introClaimedAt;
            return null;
        }
        return {
            intro: st.pendingIntro,
            sid: String(st.sid || sid || ''),
            gen: Number(st.introGen) || 0,
            claim,
            claimedAt: now,
        };
    }
    catch { return null; }
}

export function consumePendingIntro({ dataRoot, sessionKey, sid, claim, gen } = {}) {
    try {
        if (!dataRoot || !sessionKey)
            return false;
        const st = loadTurns(dataRoot, sessionKey);
        if (!st.pendingIntro)
            return false;
        if (sid && st.sid && String(st.sid) !== String(sid))
            return false;
        const digest = _introDigest(st.pendingIntro);
        if (claim && digest !== String(claim))
            return false;
        if (gen !== undefined && gen !== null && (Number(st.introGen) || 0) !== Number(gen))
            return false;
        if (st.introClaim && st.introClaim !== digest)
            return false;
        // 同文但被重新领取过（更新 claimedAt）且旧 ticket 无 token 时，只按摘要+代次校验（兼容旧调用）
        st.pendingIntro = '';
        st.introClaim = '';
        st.introClaimedAt = 0;
        // v23：消费写盘失败不能报告成功；保留旧摘要，下次可恢复
        if (!saveTurns(dataRoot, sessionKey, st))
            return false;
        return true;
    }
    catch { return false; }
}

/** 兼容旧调用：取走并清空"待注入的上一段要点"（新会话第一条消息前用）；写盘失败不返回摘要 */
export function takePendingIntro({ dataRoot, sessionKey } = {}) {
    try {
        if (!dataRoot || !sessionKey)
            return '';
        const st = loadTurns(dataRoot, sessionKey);
        if (!st.pendingIntro)
            return '';
        const intro = st.pendingIntro;
        st.pendingIntro = '';
        st.introClaim = '';
        st.introClaimedAt = 0;
        if (!saveTurns(dataRoot, sessionKey, st))
            return '';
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
    // v22：新回合推进修订号，并作废任何进行中的换档锁（旧任务不能释放/覆盖新状态）
    state.rev = (Number(state.rev) || 0) + 1;
    state.rotating = false;
    state.rotatingAt = 0;
    state.rotateToken = '';
    saveTurns(dataRoot, sessionKey, state);
    return { turns: state.turns, state };
}

/**
 * 每轮入口调用一次：**只读**轮数（不再自增，见 bumpTurns），够阈值 + 够空闲才真轮换。
 * 由 session-manager.getOrCreate 在 `config.sessionRotate === true` 时调用。
 * @returns {Promise<{rotated:boolean, reason?:string, turns?:number, estTokens?:number|null,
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
        // v21：并发/重入时不能直接把 rotating 清零让第二个调用再换一次。
        // 超过 2 分钟的挂起标记才视为进程中断残留并清理；否则本轮保留原 SID。
        const rotAt = Number(state.rotatingAt) || 0;
        if (rotAt > 0 && now - rotAt < 120000) {
            recordRotateDecision(root, { key, scope, peerId, sid: nowSid || state.sid, decision: 'already-rotating', reason: 'already-rotating', turns: Number(state.turns) || 0 });
            return { rotated: false, reason: 'already-rotating', turns: Number(state.turns) || 0 };
        }
        state.rotating = false;
        state.rotatingAt = 0;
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
    // v22：轮数范围/旧默认迁移共用 rotate-config.js 唯一规则（任务 600-800 默认 700；聊天 1000-1200 默认 1100）。
    // 场景无法判定时不拿旧 60 轮当强制上限，回退聊天范围默认值；旧 maxTurnsPerSession 仅留提示。
    const rawTurn = taskMode
        ? (config?.sessionRotateTaskTurns ?? config?.maxTurnsTask)
        : chatMode
            ? (config?.sessionRotateChatTurns ?? config?.maxTurnsChat)
            : undefined;
    const turnCfg = normalizeTurnLimit(taskMode ? 'task' : 'chat', rawTurn, { allowLegacy: true });
    const maxTurns = turnCfg.value;
    const maxTurnsSource = turnCfg.source;
    const maxTurnsWarning = turnCfg.warning || (config?.maxTurnsPerSession !== undefined && !taskMode && !chatMode ? `场景未判定：旧统一轮数 ${config.maxTurnsPerSession} 不再作为强制上限` : '');
    const strictCfg = normalizeStrictTurns(config?.sessionRotateStrictTurns);
    const tokenLimit = taskMode
        ? intOf(config?.sessionRotateTaskTokens ?? config?.sessionRotateTokensTask ?? DEFAULT_ROTATE_TOKENS_TASK, DEFAULT_ROTATE_TOKENS_TASK, 1000, 10000000)
        : chatMode
            ? intOf(config?.sessionRotateChatTokens ?? config?.sessionRotateTokensChat ?? DEFAULT_ROTATE_TOKENS_CHAT, DEFAULT_ROTATE_TOKENS_CHAT, 1000, 10000000)
            : intOf(config?.sessionRotateTokens ?? DEFAULT_ROTATE_TOKEN_LIMIT, DEFAULT_ROTATE_TOKEN_LIMIT, 1000, 10000000);
    // ── 2026-12-26 v20：窗口/占用取会话真实投影；无窗口证据时不用假 32k 算比例 ──
    // ── v21：有效零/缺失/非法分开；活投影残缺不截断完整候选；缓存按 mtime/size 失效 ──
    const pressure = liveContextPressure(live.agent) || readSessionContextPressure(nowSid || state.sid);
    const ctxWin = resolveContextWindow(config, live.agent, pressure);
    const hasMeasured = !!pressure && (pressure.pressureState === 'value' || pressure.pressureState === 'zero');
    const measuredTokens = hasMeasured ? Math.round(pressure.pressureTokens) : 0;
    // 有实测值时不再遍历、序列化整份历史（尤其是长任务的工具输出）。
    const estTokens = hasMeasured ? null : estimateAgentTokens(live.agent);
    const usageTokens = hasMeasured ? measuredTokens : estTokens;
    const usageSource = hasMeasured ? (pressure.pressureState === 'zero' ? 'pressure-zero' : 'pressure') : 'estimate';
    const pressureState = pressure?.pressureState || 'missing';
    const winReliable = ctxWin.source !== 'fallback';
    const usable = Math.max(4096, Math.round(ctxWin.tokens * (1 - ROTATE_OUTPUT_RESERVE_RATIO)));
    const ratioLimit = taskMode
        ? Number(config?.sessionRotateTaskUsedRatio ?? config?.sessionRotateUsedRatioTask ?? DEFAULT_ROTATE_USED_RATIO_TASK)
        : chatMode
            ? Number(config?.sessionRotateChatUsedRatio ?? config?.sessionRotateUsedRatioChat ?? DEFAULT_ROTATE_USED_RATIO_CHAT)
            : Number(config?.sessionRotateUsedRatio ?? DEFAULT_ROTATE_USED_RATIO_CHAT);
    const ratio = Number.isFinite(ratioLimit) && ratioLimit > 0.1 && ratioLimit <= 1
        ? ratioLimit
        : DEFAULT_ROTATE_USED_RATIO_CHAT;
    const usedRatio = winReliable && usable > 0 ? usageTokens / usable : 0;
    // v21 轮数策略：默认 pressure-first —— 轮数是安全样本门槛/提醒，不单独触发换档；
    // 只有用户显式开启 sessionRotateStrictTurns=true 才按 maxTurns 硬上限换档（任务 700 / 闲聊 1100）。
    const strictTurns = strictCfg.value || config?.sessionRotateTurnPolicy === 'strict' || config?.sessionRotateTurnsPolicy === 'strict';
    const overTurns = strictTurns && turns >= maxTurns;
    const idleMs = prevAt > 0 ? now - prevAt : 0;
    logger?.debug?.('[rotate] ' + why + ' key=' + key + ' turns=' + turns + '/' + maxTurns + (strictTurns ? '(strict)' : '(pressure-first)')
        + ' est=' + estTokens + ' usage=' + usageTokens + '(' + usageSource + ':' + pressureState + ')'
        + ' win=' + ctxWin.tokens + '(' + ctxWin.source + ') seq=' + (pressure?.seq ?? '-')
        + ' used=' + (usedRatio * 100).toFixed(1) + '%/' + (ratio * 100) + '% abs=' + tokenLimit);
    // 窗口可信（配置/会话投影/agent 给出）→ 只按占用比判容量；绝对值上限退为诊断信息。
    // 窗口不可信（无任何证据回退 32768）→ 比例无意义，改用旧绝对值兜底（小窗口保护）。
    const overRatio = winReliable && usedRatio >= ratio;
    const overTokens = !winReliable && usageTokens > tokenLimit;
    // 占用比超线时仍需最小样本轮数（min(maxTurns, 20)）：轮数个位数时由上下文压缩兜底；
    // 真正已经撞墙的溢出由出站结构化错误分类走有界恢复。
    const capacityHit = (overRatio || overTokens) && turns >= Math.min(maxTurns, 20);
    const diagBase = {
        key, scope, peerId, sid: nowSid || state.sid, scenario, turns, maxTurns, strictTurns, idleMs,
        estTokens, usageTokens, usageSource, pressureState, contextWindow: ctxWin.tokens,
        contextWindowSource: ctxWin.source, projectionSeq: pressure?.seq ?? null, usedRatio, ratioLimit: ratio,
        overRatio, overTokens, overTurns, maxTurnsSource, maxTurnsWarning,
    };
    if (!overTurns && !capacityHit) {
        if (dirty)
            saveTurns(root, key, state);
        recordRotateDecision(root, { ...diagBase, decision: 'keep', reason: 'below-threshold' });
        return { rotated: false, reason: 'below-threshold', turns, maxTurns, maxTurnsSource, maxTurnsWarning, strictTurns, estTokens, usageTokens, usageSource, pressureState, scenario, tokenLimit, score: verdict?.score ?? 0, contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio };
    }
    if (idleMs < ROTATE_IDLE_MIN_MS) {
        if (dirty)
            saveTurns(root, key, state);
        recordRotateDecision(root, { ...diagBase, decision: 'would-rotate', reason: 'not-idle' });
        return { rotated: false, reason: 'not-idle', turns, maxTurns, maxTurnsSource, maxTurnsWarning, strictTurns, estTokens, usageTokens, usageSource, pressureState, idleMs, contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio, overRatio, overTokens, overTurns };
    }
    // ── 到这里才真动 ──
    // v22 P0-B：换档锁带所有者 token；每个异步边界后校验 SID / 记录身份 / 轮数与修订号 / turnActive。
    // 摘要期间同一 SID 的新回合（bumpTurns 已推进 rev 并清锁）必须中止旧决定，保留新轮数与活动记录。
    const startRev = Number(state.rev) || 0;
    const rotateToken = `${now}-${Math.random().toString(36).slice(2)}`;
    state.rotating = true;
    state.rotatingAt = now;
    state.rotateToken = rotateToken;
    if (!saveTurns(root, key, state)) {
        recordRotateDecision(root, { ...diagBase, decision: 'failed', reason: 'state-write-failed' });
        return { rotated: false, reason: 'rotate-failed', detail: 'state-write-failed', turns, maxTurns, estTokens, usageTokens, usageSource, contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio };
    }
    const oldSid = nowSid || String(state.sid || '');
    const memScope = String(scope ?? '') + ':' + String(peerId ?? '');
    const recent = recentMessagesOf(live.agent, ROTATE_RECENT_RAW);
    // 只释放自己持有的锁；若新回合 bumpTurns 已清锁，绝不覆盖最新轮数/活动时间。
    const releaseLock = () => {
        try {
            const cur = loadTurns(root, key);
            if (cur.rotating && cur.rotateToken === rotateToken) {
                cur.rotating = false;
                cur.rotatingAt = 0;
                cur.rotateToken = '';
                saveTurns(root, key, cur);
            }
        }
        catch { /* ignore */ }
    };
    const staleCheck = () => {
        try {
            const liveNow = manager.sessions?.get?.(key);
            const stNow = loadTurns(root, key);
            if (!liveNow || liveNow !== live) return 'record-changed';
            const sidNow = liveNow.sessionId ? String(liveNow.sessionId) : '';
            if (sidNow !== oldSid) return 'sid-changed';
            if (stNow.sid && String(stNow.sid) !== oldSid) return 'state-sid-changed';
            if (liveNow.turnActive === true || liveNow.queuedFollowupPending || liveNow.switching) return 'turn-active';
            if ((Number(stNow.turns) || 0) !== turns || (Number(stNow.rev) || 0) !== startRev) return 'turns-changed';
            if (String(stNow.sid || '') !== oldSid && oldSid) return 'state-sid-changed';
            return '';
        }
        catch { return 'verify-error'; }
    };
    const abortStale = (why) => {
        releaseLock();
        const stNow = loadTurns(root, key);
        const sidStale = why === 'sid-changed' || why === 'state-sid-changed';
        const sids = String(manager.sessions?.get?.(key)?.sessionId || stNow.sid || '');
        recordRotateDecision(root, { ...diagBase, decision: 'keep', reason: sidStale ? 'stale-sid' : 'stale-turn', sid: sids });
        logger?.debug?.('[rotate] 中止过期换档决定: key=' + key + ' why=' + why + ' turns=' + (Number(stNow.turns) || 0) + '/' + turns);
        return {
            rotated: false, reason: sidStale ? 'stale-sid' : 'stale-turn', detail: why,
            turns: Number(stNow.turns) || turns, maxTurns, maxTurnsSource, maxTurnsWarning, estTokens, usageTokens, usageSource,
            contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio,
        };
    };
    const summary = await summarizeInto({
        agent: live.agent,
        maxChars: scenario === MODE_TASK ? ROTATE_SUMMARY_MAX_CHARS_TASK : ROTATE_SUMMARY_MAX_CHARS,
        summarize,
        logger,
        mode: scenario,
    });
    // v22：在写摘要留档/长期记忆/画像前先确认决定仍有效，过期摘要不得污染记忆。
    const staleAfterSummary = staleCheck();
    if (staleAfterSummary)
        return abortStale(staleAfterSummary);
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
    // 相关记忆：拿旧摘要去记忆库捞 4 条，拼进首条消息。
    // v23：召回/组装放到提交前（只读、无对外副作用）；提交（forceRotate）后同步写承接状态，消灭
    //   「已换 SID 但承接状态尚未落盘」窗口里新回合到达导致旧任务覆盖最新轮数/重复注入。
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
    // ④ 换新会话（旧档文件保留在宿主 sessions 目录里，可回看）
    // v22：异步写记忆/召回后、提交前再次复核；摘要期间出现同 SID 新回合/新消息/换档一律中止。
    const staleBeforeCommit = staleCheck();
    if (staleBeforeCommit)
        return abortStale(staleBeforeCommit);
    let rotated = null;
    try {
        rotated = await manager.forceRotate(scope, peerId, 'rotate-summary');
    }
    catch (err) {
        traceContextless('[rotate] forceRotate 失败: ' + (err instanceof Error ? err.message : String(err)));
        releaseLock();
        recordRotateDecision(root, { ...diagBase, decision: 'failed', reason: 'rotate-failed' });
        return { rotated: false, reason: 'rotate-failed', turns, estTokens };
    }
    const newSid = String(rotated?.sessionId ?? '');
    if (rotated?.rotated === false || !newSid || newSid === oldSid) {
        // 宿主未给出有效新 SID（含写盘失败 persist-failed）：保留原映射，不能把旧会话映射清掉造成丢上下文。
        releaseLock();
        recordRotateDecision(root, { ...diagBase, decision: 'failed', reason: rotated?.reason === 'persist-failed' ? 'persist-failed' : 'force-rotate-no-new-sid' });
        return { rotated: false, reason: rotated?.reason === 'persist-failed' ? 'persist-failed' : 'rotate-failed', turns, estTokens };
    }
    const next = emptyState();
    next.sid = newSid;
    next.turns = 0;
    next.summary = summary;
    next.rotatedFrom = oldSid;
    next.at = now;
    next.pendingIntro = intro;
    next.introGen = (Number(state.introGen) || 0) + 1;
    // 新档继承「本次是按什么场景换的」——诊断页看得到，下一轮起重新判定
    next.scenario = scenario;
    next.scenarioScore = verdict?.score ?? 0;
    next.scenarioWhy = why;
    // v23 P0：新 SID 已提交后，承接状态写盘必须检查结果；写失败不报告完整成功，
    // 先落恢复侧车（.handoff），后续 loadTurns 只恢复一次且不会把已释放旧档冒充活跃。
    const savedNext = saveTurns(root, key, next);
    if (!savedNext) {
        let sidecarOk = false;
        try {
            const hp = handoffPathOf(root, key);
            mkdirSync(join(hp, '..'), { recursive: true });
            writeFileSync(hp, JSON.stringify({
                v: 1, sid: newSid, from: oldSid, intro, summary, at: now,
                introGen: next.introGen, scenario, scenarioScore: next.scenarioScore, scenarioWhy: why, createdAt: Date.now(),
            }), 'utf8');
            sidecarOk = true;
        }
        catch (e) {
            traceContextless('[rotate] 写交接侧车失败: ' + (e instanceof Error ? e.message : String(e)));
        }
        recordRotateDecision(root, { ...diagBase, decision: 'failed', reason: 'handoff-state-write-failed' });
        logger?.warn?.('[rotate] 新 SID 已提交但承接状态写盘失败(待恢复): key=' + key + ' new=' + String(newSid).slice(0, 8) + '… sidecar=' + sidecarOk);
        return {
            rotated: false, committed: true, recoverable: sidecarOk, reason: 'handoff-state-write-failed',
            oldSid, newSessionId: newSid, turns, maxTurns, maxTurnsSource, maxTurnsWarning, estTokens, usageTokens, usageSource,
            contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio,
        };
    }
    logger?.info?.('[rotate] 已轮换会话: key=' + key + ' scenario=' + (scenario || 'fallback') + ' turns=' + turns + '/' + maxTurns
        + ' est=' + estTokens + ' old=' + String(oldSid).slice(0, 8) + '… new=' + String(newSid).slice(0, 8) + '…');
    traceContextless('[rotate] ok key=' + key + ' turns=' + turns + ' est=' + estTokens + ' mode=' + (scenario || 'fallback'));
    recordRotateDecision(root, { ...diagBase, decision: 'rotate', reason: overTurns && !capacityHit ? 'turn-limit-strict' : (overRatio ? 'context-ratio' : 'context-token-fallback') });
    return { rotated: true, reason: 'rotated', turns, maxTurns, maxTurnsSource, maxTurnsWarning, strictTurns, estTokens, usageTokens, usageSource, pressureState, oldSid, newSessionId: newSid, summary, scenario, tokenLimit, contextWindow: ctxWin.tokens, contextWindowSource: ctxWin.source, usedRatio, overRatio, overTokens, overTurns };
}
