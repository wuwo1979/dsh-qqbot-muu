/**
 * scenario-detect.js — 「任务型 vs 闲聊型」会话判定（2026-11-25，任务 A）
 *
 * 背景：主人反馈固定 60 轮换档太粗暴 —— 做任务的会话 100 多轮被换掉不行，纯聊天又要能撑几百轮。
 * 这里用**最近 N 条可观测信号**打分，给出可解释的判定（不是随机、不是拍脑袋）：
 *
 *   任务型加分：工具调用 / 代码块 / 长消息(>200字) / 文件名·路径 / 反复追问同一目标 / 指令动词
 *   闲聊型减分：短消息占比高 / 表情包·哈哈 / 连续「嗯哦草」这类单字回合
 *
 * 输出 { mode, score, threshold, reasons[], stats }，reasons 里每条都是 {key,label,weight,hit,detail}，
 * 日志/自测里直接打出来就能解释「为什么算任务型」。
 *
 * 纯函数 + 只读 agent 会话，不写盘、不联网、不调模型。
 */
import { recentMessagesOf } from './contextless-trim.js';

export const MODE_TASK = 'task';
export const MODE_CHAT = 'chat';

/** 参与判定的最近消息条数（主人建议 12） */
export const DEFAULT_SIGNAL_WINDOW = 12;
/** 达到多少分算任务型 */
export const DEFAULT_TASK_THRESHOLD = 3;

/** 扫描 surface 节点时往回看多少个（工具事件不算消息，要单独数） */
const DEFAULT_NODE_SCAN = 80;

const LONG_MSG_CHARS = 200;

/** 指令动词（用户在派活） */
const INSTRUCTION_RE = /(帮我|帮忙|改一下|改成|写个|写一个|写个脚本|修一下|修复|跑一下|跑跑|部署|实现|加个|加上|删掉|查一下|排查|调试|报错|怎么弄|怎么改|能不能做|做一个|生成|导出|重构|提交|push|commit|install|npm |node )/i;
/** 路径 / 文件名
 *  ⚠️ 2026-12-24 修：原来 `[A-Za-z]:[\\/]` 会命中 `https://` 里的 **`s://`**
 *     （`s` 被当成盘符），于是**任何 https 分享链接都被算成本地文件路径**，
 *     三条分享就 3×0.8=2.4 分，常被误判成任务型。现在：
 *     ① 先剥掉 URL 再判路径（分享链接不是本地文件）；
 *     ② 盘符分支加左边界，要求是独立 token（`D:\` 而不是 `https:` 里的 `s://`）；
 *     ③ 文件名分支负向排除域名后缀，避免 `page.html` 这类被当成工作文件。
 */
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s，。；、！？"'）)】<>]+/gi;
const PATH_RE = /(?:^|(?<=[\s，。；、！？"'（(【\[：:=]))[A-Za-z]:[\\/][^\s，。；、！？"'）)】]+|(?:(?:[\w.-]+[\\/]){2,}[\w-]+[.][A-Za-z0-9]{1,6}\b)|(?:\b[\w.-]+\.(?:js|mjs|cjs|ts|tsx|json|md|py|yml|yaml|toml|txt|sh|ps1|bat|ini|log|css)\b)/;
/** 去掉 URL，只留「像本地路径」的部分 */
function stripUrls(text) {
    return String(text ?? '').replace(URL_RE, ' ');
}
/** 代码块 / 终端痕迹 */
const CODE_RE = /(```|^\s*[$>]\s+\S|^\s*(?:const|let|function|import|export|class|def|return)\s)/m;
/** 闲聊痕迹（表情包、哈哈、单字回合） */
const CHAT_RE = /(\[STICKER:[^\]]+\]|哈哈+|2333|笑死|草|草草|呜呜|awsl|yyds|xswl)/i;
const SHORT_CHAT_RE = /^(嗯+|哦+|啊+|好+|行+|？+|\?+|收到|好的|ok|OK|在吗|早|晚安|睡了)$/;

function intOf(v, dflt, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n))
        return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function clip(text, max) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, Math.max(1, max - 1)) + '…' : t;
}

/** 从事件里抠出纯文本（兼容 content blocks / text 字段） */
function textOfEvent(ev) {
    if (!ev || typeof ev !== 'object')
        return '';
    if (typeof ev.text === 'string')
        return ev.text;
    const blocks = Array.isArray(ev.content) ? ev.content : [];
    const parts = [];
    for (const b of blocks) {
        if (b && b.type === 'text' && typeof b.text === 'string')
            parts.push(b.text);
    }
    return parts.join('\n');
}

/**
 * 只读采集最近会话信号：消息文本 + 工具事件数。
 * agent 读不到就返回空信号（调用方按「不确定」处理，不误判成任务型）。
 * @returns {{messages:Array<{role:string,text:string}>, toolCalls:number, scanned:number}}
 */
export function collectSessionSignals(agent, { msgLimit = DEFAULT_SIGNAL_WINDOW, nodeScan = DEFAULT_NODE_SCAN } = {}) {
    const messages = recentMessagesOf(agent, intOf(msgLimit, DEFAULT_SIGNAL_WINDOW, 1, 60));
    let toolCalls = 0;
    let scanned = 0;
    try {
        const sess = agent?.session;
        const nodes = sess?.surface?.nodes;
        if (Array.isArray(nodes) && nodes.length > 0) {
            const from = Math.max(0, nodes.length - intOf(nodeScan, DEFAULT_NODE_SCAN, 1, 500));
            for (let i = from; i < nodes.length; i++) {
                const ev = sess.eventAt?.(nodes[i]);
                if (!ev)
                    continue;
                scanned++;
                const type = String(ev.type ?? '');
                if (type.startsWith('tool/'))
                    toolCalls++;
            }
        }
    }
    catch { /* 读不到就按 0 算 */ }
    return { messages, toolCalls, scanned };
}

/** 中文二元组（不引分词库；够用的粗粒度「同目标」判据） */
function bigramsOf(text) {
    // 场景分类只抽样长文本首尾，避免超长日志生成数十万个二元组和 Set。
    const raw = String(text ?? '');
    const sample = raw.length>4096 ? raw.slice(0,2048)+raw.slice(-2048) : raw;
    const s = sample.replace(/[\s\p{P}\p{S}]+/gu, '');
    const out = new Set();
    for (let i = 0; i + 2 <= s.length; i++)
        out.add(s.slice(i, i + 2));
    return out;
}

/** 在 ≥2 条**用户**消息里重复出现的二元组 → 说明在反复追同一件事 */
function repeatedGoalStats(messages) {
    const users = (Array.isArray(messages) ? messages : [])
        .filter((m) => String(m?.role ?? '') !== 'assistant')
        .map((m) => String(m?.text ?? ''));
    if (users.length < 2)
        return { repeat: 0, top: '' };
    const seen = new Map();
    for (const text of users) {
        for (const g of bigramsOf(text)) {
            if (!seen.has(g))
                seen.set(g, new Set());
            seen.get(g).add(text);
        }
    }
    let best = { n: 0, gram: '' };
    for (const [gram, set] of seen) {
        if (set.size > best.n) {
            // 停用二元组（的/了/是 这类高频虚词不算「同一目标」）
            if (/^[的了是我你他她它们这那有在就都也还和与把被给对从到很太更最不没吗呢吧啊哦嗯]+$/.test(gram))
                continue;
            best = { n: set.size, gram };
        }
    }
    return { repeat: best.n, top: best.gram };
}

/**
 * 核心判定：喂最近消息 + 工具调用数，返回可解释打分。
 * @param {{messages?:Array<{role:string,text:string}>, toolCalls?:number, threshold?:number}} input
 */
export function classifyScenario({ messages, toolCalls = 0, threshold } = {}) {
    const list = (Array.isArray(messages) ? messages : [])
        .map((m) => ({ role: String(m?.role ?? 'user'), text: String(m?.text ?? '') }))
        .filter((m) => m.text.trim() !== '');
    const users = list.filter((m) => m.role !== 'assistant');
    const th = Number.isFinite(Number(threshold)) ? Number(threshold) : DEFAULT_TASK_THRESHOLD;
    const reasons = [];
    let score = 0;

    // 1) 工具调用（最强信号：只有真在干活才会出工具）
    const tools = Math.max(0, Math.round(Number(toolCalls) || 0));
    const toolHit = Math.min(2.7, tools * 0.9);
    score += toolHit;
    reasons.push({
        key: 'tool', label: '工具调用', weight: Number(toolHit.toFixed(2)), hit: tools > 0,
        detail: tools > 0 ? `最近 ${tools} 次工具调用` : '最近无工具调用',
    });

    // 2) 代码块 / 终端痕迹
    const codeMsgs = list.filter((m) => CODE_RE.test(m.text)).length;
    const codeHit = Math.min(2, codeMsgs * 0.7);
    if (codeMsgs > 0) {
        score += codeHit;
        reasons.push({ key: 'code', label: '代码/命令', weight: Number(codeHit.toFixed(2)), hit: true, detail: `${codeMsgs} 条含代码或命令` });
    }
    else
        reasons.push({ key: 'code', label: '代码/命令', weight: 0, hit: false, detail: '无' });

    // 3) 长消息（>200 字 = 在描述需求/贴报错）
    const longMsgs = users.filter((m) => m.text.length > LONG_MSG_CHARS).length;
    const longHit = Math.min(2.7, longMsgs * 0.9);
    if (longMsgs > 0) {
        score += longHit;
        reasons.push({ key: 'long', label: '长消息(>200字)', weight: Number(longHit.toFixed(2)), hit: true, detail: `${longMsgs} 条` });
    }
    else
        reasons.push({ key: 'long', label: '长消息(>200字)', weight: 0, hit: false, detail: '无' });

    // 4) 文件名 / 路径（先剥 URL：分享链接不是本地文件）
    const pathMsgs = users.filter((m) => PATH_RE.test(stripUrls(m.text))).length;
    const pathHit = Math.min(2.4, pathMsgs * 0.8);
    if (pathMsgs > 0) {
        score += pathHit;
        reasons.push({ key: 'path', label: '文件路径', weight: Number(pathHit.toFixed(2)), hit: true, detail: `${pathMsgs} 条提到路径/文件名` });
    }
    else
        reasons.push({ key: 'path', label: '文件路径', weight: 0, hit: false, detail: '无' });

    // 5) 反复追问同一目标
    const rep = repeatedGoalStats(users);
    const repHit = rep.repeat >= 2 ? Math.min(2, 0.8 + rep.repeat * 0.4) : 0;
    if (repHit > 0) {
        score += repHit;
        reasons.push({ key: 'repeat', label: '反复同一目标', weight: Number(repHit.toFixed(2)), hit: true, detail: `「${rep.top}」出现在 ${rep.repeat} 条消息` });
    }
    else
        reasons.push({ key: 'repeat', label: '反复同一目标', weight: 0, hit: false, detail: '无' });

    // 6) 指令动词
    const instrMsgs = users.filter((m) => INSTRUCTION_RE.test(m.text)).length;
    const instrHit = Math.min(1.8, instrMsgs * 0.6);
    if (instrMsgs > 0) {
        score += instrHit;
        reasons.push({ key: 'instruct', label: '指令动词', weight: Number(instrHit.toFixed(2)), hit: true, detail: `${instrMsgs} 条像在派活` });
    }
    else
        reasons.push({ key: 'instruct', label: '指令动词', weight: 0, hit: false, detail: '无' });

    // 7) 闲聊减分：短消息占比 + 表情/哈哈
    const avgLen = users.length > 0 ? users.reduce((n, m) => n + m.text.length, 0) / users.length : 0;
    const shortRatio = users.length > 0 ? users.filter((m) => m.text.length <= 12).length / users.length : 0;
    const chatMsgs = list.filter((m) => CHAT_RE.test(m.text)).length;
    const pureShort = users.filter((m) => SHORT_CHAT_RE.test(m.text.trim())).length;
    let chatPenalty = 0;
    if (shortRatio >= 0.6 && avgLen <= 14)
        chatPenalty += 1.2;
    if (chatMsgs >= 2)
        chatPenalty += Math.min(1.2, chatMsgs * 0.4);
    if (pureShort >= 2)
        chatPenalty += Math.min(1, pureShort * 0.3);
    chatPenalty = Math.min(2.4, chatPenalty);
    if (chatPenalty > 0) {
        score -= chatPenalty;
        reasons.push({ key: 'chat', label: '闲聊痕迹(减分)', weight: -Number(chatPenalty.toFixed(2)), hit: true, detail: `短句占比 ${(shortRatio * 100).toFixed(0)}%，表情/哈哈 ${chatMsgs} 条` });
    }
    else
        reasons.push({ key: 'chat', label: '闲聊痕迹(减分)', weight: 0, hit: false, detail: '无' });

    const finalScore = Number(score.toFixed(2));
    const mode = finalScore >= th ? MODE_TASK : MODE_CHAT;
    return {
        mode,
        score: finalScore,
        threshold: th,
        reasons,
        stats: {
            messages: list.length,
            userMessages: users.length,
            toolCalls: tools,
            avgUserChars: Math.round(avgLen),
            shortRatio: Number(shortRatio.toFixed(2)),
            codeMsgs,
            longMsgs,
            pathMsgs,
            instrMsgs,
            chatMsgs,
            repeat: rep.repeat,
            repeatGram: rep.top,
        },
    };
}

/** 一行解释（日志 / 自测用）：mode=task score=4.6 | tool+2.70 code+1.40 chat-1.20 */
export function explainScenario(result) {
    if (!result || typeof result !== 'object')
        return 'mode=? score=?';
    const parts = (Array.isArray(result.reasons) ? result.reasons : [])
        .filter((r) => r && Number(r.weight) !== 0)
        .map((r) => `${r.key}${r.weight > 0 ? '+' : ''}${Number(r.weight).toFixed(2)}`);
    return `mode=${result.mode} score=${Number(result.score).toFixed(2)}/${result.threshold}`
        + (parts.length > 0 ? ' | ' + parts.join(' ') : ' | 无信号');
}

/** 任务上下文锚点：待办 / 文件路径 / 报错原文 —— 换档时**必须**留住的东西 */
const ERROR_RE = /(error|Error|ERROR|报错|报错原文|异常|failed|Failed|FAILED|exception|Traceback|ECONN|ETIMEDOUT|HTTP \d{3}|exit code|超时|失败|无法|不能|崩了|炸了)/;
const TODO_RE = /(待办|TODO|todo|还没|尚未|没做完|没完成|下次|回头|记得|要改|需要改|待会|稍后|明天|晚点|接着|继续|别忘了)/;

/**
 * @returns {{todos:string[], paths:string[], errors:string[], any:boolean}}
 */
export function extractTaskAnchors(messages, { maxEach = 4, maxLen = 120 } = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const todos = [];
    const paths = [];
    const errors = [];
    const uniqPush = (arr, v) => {
        const t = clip(v, maxLen);
        if (t && !arr.includes(t))
            arr.push(t);
    };
    for (const m of list) {
        const text = String(m?.text ?? '');
        if (!text)
            continue;
        const lines = text.split(/[\n。；;]+/);
        for (const line of lines) {
            const l = line.trim();
            if (!l)
                continue;
            if (l.length < 4)
                continue;
            if (TODO_RE.test(l))
                uniqPush(todos, l);
            if (ERROR_RE.test(l))
                uniqPush(errors, l);
            if (PATH_RE.test(stripUrls(l))) {
                const m2 = stripUrls(l).match(PATH_RE);
                uniqPush(paths, m2 ? m2[0].trim() : l);
            }
        }
    }
    return {
        todos: todos.slice(-maxEach),
        paths: paths.slice(-maxEach),
        errors: errors.slice(-maxEach),
        any: todos.length + paths.length + errors.length > 0,
    };
}

/** 把锚点拼成摘要末尾的一句「硬信息」，没有就返回空串 */
export function formatTaskAnchors(anchors) {
    const a = anchors || {};
    const seg = [];
    const errors = Array.isArray(a.errors) ? a.errors.filter(Boolean) : [];
    // 同一句话既像待办又像报错时只留报错（报错原文更硬），别把同一句抄两遍占预算
    const todos = (Array.isArray(a.todos) ? a.todos : [])
        .filter(Boolean)
        .filter((t) => !errors.some((e) => String(e).includes(String(t)) || String(t).includes(String(e))));
    if (todos.length > 0)
        seg.push('待办：' + todos.join('；'));
    if (errors.length > 0)
        seg.push('报错/卡点：' + errors.join('；'));
    if (Array.isArray(a.paths) && a.paths.length > 0)
        seg.push('文件：' + a.paths.join('、'));
    return seg.join('｜');
}
