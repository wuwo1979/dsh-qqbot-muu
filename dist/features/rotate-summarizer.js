/**
 * rotate-summarizer.js — 真调模型写「会话换档/预算压缩摘要」（2026-11-25 重写，任务 B）
 *
 * 两种协议都支持：
 *   · ollama 原生：POST {base}/api/generate
 *   · OpenAI 兼容：POST {base}/v1/chat/completions（本地 Strata / vLLM / llama.cpp / 云端都对）
 * 协议判定：rotateSummaryProtocol = auto|ollama|openai；auto 时按 URL 猜
 *   （含 /v1 或 /chat/completions → openai；含 /api → ollama；127.0.0.1/localhost → ollama；其余 → openai）。
 *
 * 降级链（任务要求：云端 → 本地大模型 → 抽取式）：
 *   ① 主端点（rotateSummaryUrl，云端/任意兼容端点，带 rotateSummaryApiKey）
 *   ② 本地 ollama（rotateSummaryLocalUrl，默认 127.0.0.1:11434），模型按**可用最大**自动挑
 *   ③ 返回 null → 调用方（session-rotate / contextless-trim）退回抽取式
 * 每次尝试都打日志（logger.debug + traceContextless），成功时 info 一行 `[summarize] path=cloud model=… ms=… 字数=…`，
 * 出问题能直接看出走了哪条路、卡在哪。
 *
 * 模型默认值：**不写死小模型名**。rotateSummaryModel 留空时，读 /api/tags（或 /v1/models），
 * 按参数规模从大到小挑第一个能用的（跳过 embedding 模型）；本地显存不够 ollama 会自己报错，再降级。
 */
import { traceContextless } from './contextless-store.js';

export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_SUMMARY_TIMEOUT_MS = 20000;
/** 本地兜底那次调用的最小预算（云端超时通常配得很短，本地 8B 冷启动就要好几秒） */
export const LOCAL_FALLBACK_TIMEOUT_MS = 90000;
/** 协议：auto 按 URL 猜 */
export const PROTOCOLS = ['auto', 'ollama', 'openai'];
/** 送进模型的原文上限（字），太长的会话只看最近这一段 */
const TRANSCRIPT_MAX_CHARS = 5000;
const PER_MSG_MAX_CHARS = 300;
/** 不该被选成摘要模型的（向量/重排模型不能生成） */
const NON_CHAT_RE = /(embed|embedding|bge-|gte-|e5-|rerank|clip|whisper|tts|stable-diffusion|sdxl)/i;

export const SUMMARY_SYSTEM_PROMPT = [
    '你是一个聊天记录整理员。读下面这段聊天，写一段给对方（不是给模型）看的接续摘要。',
    '必须包含三件事，能确定的才写，不确定的不许编：',
    '1) 在聊什么：这几轮的具体话题/事件（带具体对象、时间、数字）；',
    '2) 用户稳定偏好：称呼、口味、作息、雷点这类会长期有效的；',
    '3) 未完成的事：答应了要做但还没做的、约好但还没到的、对方还在等问题。',
    '要求：一段话，不要标题、不要分点、不要「总结：」开头、不要复述整段对话；简洁、口语、可执行。',
].join('\n');

/**
 * 任务型会话专用（2026-11-25 任务 A.3）：换档不能把「正在做的事」弄丢。
 * 明确点名四类硬信息必须**原样**保留 —— 待办、文件路径、命令、报错原文。
 */
export const SUMMARY_SYSTEM_PROMPT_TASK = [
    '你是一个工程任务的交接记录员。这段聊天是「正在做的事」，下一段会话要接着干，不能失忆。',
    '按下面的顺序写，能确定的才写，不确定的不许编：',
    '1) 目标：这几轮到底要达成什么（一句话，别写成流程）；',
    '2) 待办：谁要做什么、做到哪一步、还差什么 —— 逐条列，用「·」开头；',
    '3) 文件与命令：涉及的文件路径、函数/配置名、跑过的命令，**原样抄**，不要改写或概括；',
    '4) 报错原文：报错/异常/失败的关键行**逐字保留**（可以只留最关键的 1~2 行），别翻译成「有个错误」；',
    '5) 未答复的问题 / 已答应但没做的事。',
    '要求：宁可条目化，不要写成一段泛泛的总结；不要「总结：」开头；不要复述无关闲聊。',
].join('\n');

function clip(text, max) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!t)
        return '';
    return t.length > max ? t.slice(0, Math.max(1, max - 1)) + '…' : t;
}

function intOf(v, dflt, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n))
        return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function trimSlash(u) {
    return String(u ?? '').trim().replace(/\/+$/, '');
}

/** URL 里有没有「这条是本地」的特征 */
export function isLocalUrl(url) {
    const u = String(url ?? '').toLowerCase();
    return /(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u);
}

/** 判协议：显式配置优先，否则按 URL 猜（猜错也能靠降级链兜住） */
export function protocolOf(url, forced = 'auto') {
    const f = String(forced ?? 'auto').trim().toLowerCase();
    if (f === 'ollama' || f === 'openai')
        return f;
    const u = String(url ?? '').toLowerCase();
    if (/\/chat\/completions/.test(u))
        return 'openai';
    if (/\/v1(\/|$)/.test(u))
        return 'openai';
    if (/\/api\//.test(u))
        return 'ollama';
    if (isLocalUrl(u))
        return 'ollama';
    return 'openai';
}

/** 拼真实请求地址（允许用户直接把完整路径填进 rotateSummaryUrl） */
export function endpointOf(url, protocol) {
    const base = trimSlash(url);
    if (protocol === 'openai') {
        if (/\/chat\/completions$/.test(base))
            return base;
        if (/\/v1$/.test(base))
            return base + '/chat/completions';
        return base + '/v1/chat/completions';
    }
    if (/\/api\/generate$/.test(base))
        return base;
    return base + '/api/generate';
}

/** 从模型名/参数字段里读参数规模（单位 B）；读不到给 0 */
export function paramSizeOf(name, parameterSize) {
    const d = String(parameterSize ?? '').trim();
    const m0 = d.match(/(\d+(?:\.\d+)?)\s*[bB]/);
    if (m0)
        return Number(m0[1]);
    const s = String(name ?? '');
    const m = s.match(/(?:^|[:_\-.])(\d+(?:\.\d+)?)\s*[bB](?![a-zA-Z])/);
    if (m)
        return Number(m[1]);
    if (/(^|[:_\-.])(tiny|small|mini)(?![a-z])/i.test(s))
        return 1;
    return 0;
}

/**
 * 挑「能用的最大模型」。
 * @param {Array<string|{name:string, params?:number, size?:number}>} models
 * @returns {string} 模型名（没有可用返回空串）
 */
export function pickSummaryModel(models) {
    const list = (Array.isArray(models) ? models : []).map((m) => {
        if (typeof m === 'string')
            return { name: m.trim(), params: paramSizeOf(m), size: 0 };
        return {
            name: String(m?.name ?? '').trim(),
            params: Number.isFinite(Number(m?.params)) && Number(m?.params) > 0 ? Number(m.params) : paramSizeOf(m?.name),
            size: Number(m?.size) || 0,
        };
    }).filter((m) => m.name && !NON_CHAT_RE.test(m.name));
    if (list.length === 0)
        return '';
    list.sort((a, b) => (b.params - a.params) || (b.size - a.size) || a.name.localeCompare(b.name));
    return list[0].name;
}

/** 老接口保留：探 ollama 装了哪些模型名（带 30s 缓存） */
let _tagsCache = { at: 0, host: '', models: [] };
export async function listModelsDetailed(host = DEFAULT_OLLAMA_HOST, timeoutMs = 2000) {
    const h = trimSlash(host || DEFAULT_OLLAMA_HOST);
    const now = Date.now();
    if (_tagsCache.host === h && now - _tagsCache.at < 30000)
        return _tagsCache.models;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res = await fetch(h + '/api/tags', { signal: ac.signal });
        if (!res.ok)
            throw new Error('HTTP ' + res.status);
        const j = await res.json();
        const models = (Array.isArray(j?.models) ? j.models : [])
            .map((m) => ({
                name: String(m?.name ?? '').trim(),
                params: paramSizeOf(m?.name, m?.details?.parameter_size),
                size: Number(m?.size) || 0,
            }))
            .filter((m) => m.name);
        _tagsCache = { at: now, host: h, models };
        return models;
    }
    catch (err) {
        _tagsCache = { at: now, host: h, models: [] };
        traceContextless('[summarize] ollama /api/tags 失败: ' + (err instanceof Error ? err.message : String(err)));
        return [];
    }
    finally {
        clearTimeout(timer);
    }
}

/** 兼容旧调用：只要名字数组 */
export async function availableModels(host = DEFAULT_OLLAMA_HOST, timeoutMs = 2000) {
    const models = await listModelsDetailed(host, timeoutMs);
    return models.map((m) => m.name);
}

/** OpenAI 兼容端点列模型（有些服务没实现，失败就当没有） */
export async function listOpenAIModels(baseUrl, apiKey, timeoutMs = 2000) {
    const base = trimSlash(baseUrl);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const headers = {};
        if (apiKey)
            headers.authorization = 'Bearer ' + apiKey;
        const res = await fetch((/\/v1$/.test(base) ? base : base + '/v1') + '/models', { headers, signal: ac.signal });
        if (!res.ok)
            return [];
        const j = await res.json();
        const arr = Array.isArray(j?.data) ? j.data : (Array.isArray(j?.models) ? j.models : []);
        return arr.map((m) => String(m?.id ?? m?.name ?? '').trim()).filter(Boolean);
    }
    catch {
        return [];
    }
    finally {
        clearTimeout(timer);
    }
}

/** 把消息数组拼成「对方：… / 她：…」的稿子，只留最近 TRANSCRIPT_MAX_CHARS 字 */
export function transcriptOf(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const lines = [];
    for (const m of list) {
        const text = clip(m?.text ?? m?.content ?? '', PER_MSG_MAX_CHARS);
        if (!text)
            continue;
        const who = String(m?.role ?? '') === 'assistant' ? '她' : '对方';
        lines.push(who + '：' + text);
    }
    let body = lines.join('\n');
    if (body.length > TRANSCRIPT_MAX_CHARS)
        body = '…（更早的省略）\n' + body.slice(body.length - TRANSCRIPT_MAX_CHARS);
    return body;
}

/** 清洗模型输出：去 think 块、去「总结：」前缀、去包裹引号、压成一段 */
export function cleanSummary(raw) {
    let t = String(raw ?? '');
    // qwen3 的思考块（有的版本从 response 里吐，有的从 thinking 字段吐，这里两边都防）
    t = t.replace(/<think[\s\S]*?<\/think>/gi, ' ');
    t = t.replace(/<\/think>/gi, ' ');
    t = t.replace(/^\s*(摘要|总结|要点|outline|summary)\s*[:：]\s*/i, '');
    t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
    t = t.replace(/\r/g, '').replace(/\n+/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
    // 小模型（qwen2.5 系）爱在汉字之间吐空格：「对 方 在 催 促」→「对方在催促」
    t = t.replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1');
    t = t.replace(/([\u4e00-\u9fff])\s+(?=[，。、；：！？）」』”])/g, '$1');
    t = t.replace(/([，。、；：！？（「『“])\s+/g, '$1');
    t = t.replace(/\s+(?=[（「『“])/g, '');
    t = t.replace(/(?<=[）」，。；：”’』])[ \t]+/g, '');
    return t;
}

/** 一次 ollama 原生调用 */
async function callOllama({ base, model, prompt, system, timeoutMs, keepAlive, numPredict }) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res = await fetch(endpointOf(base, 'ollama'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: ac.signal,
            body: JSON.stringify({
                model,
                prompt,
                system,
                stream: false,
                // qwen3 系默认会先吐一大段思考，思考 token 既算时间又可能把 num_predict 吃光 → 关掉
                think: false,
                keep_alive: keepAlive,
                options: {
                    temperature: 0.2,
                    top_p: 0.8,
                    repeat_penalty: 1.05,
                    num_predict: numPredict,
                    num_ctx: 8192,
                },
            }),
        });
        if (!res.ok) {
            const hint = res.status === 404 ? '模型不存在(需要 ollama pull ' + model + ')' : 'HTTP ' + res.status;
            throw new Error(hint);
        }
        const j = await res.json();
        return cleanSummary(j?.response ?? '');
    }
    finally {
        clearTimeout(timer);
    }
}

/** 一次 OpenAI 兼容调用 */
async function callOpenAI({ base, model, prompt, system, timeoutMs, apiKey, numPredict }) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const headers = { 'content-type': 'application/json' };
        if (apiKey)
            headers.authorization = 'Bearer ' + apiKey;
        const res = await fetch(endpointOf(base, 'openai'), {
            method: 'POST',
            headers,
            signal: ac.signal,
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: system },
                    { role: 'user', content: prompt },
                ],
                temperature: 0.2,
                top_p: 0.8,
                max_tokens: numPredict,
                stream: false,
                // 部分推理端点认这个；不认的会忽略（不影响）
                chat_template_kwargs: { enable_thinking: false },
            }),
        });
        if (!res.ok) {
            const hint = res.status === 404 ? '端点/模型不存在(HTTP 404)' : 'HTTP ' + res.status;
            throw new Error(hint);
        }
        const j = await res.json();
        const choice = Array.isArray(j?.choices) ? j.choices[0] : undefined;
        const content = choice?.message?.content;
        const text = Array.isArray(content)
            ? content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('')
            : content;
        return cleanSummary(text ?? j?.response ?? '');
    }
    finally {
        clearTimeout(timer);
    }
}

/**
 * 造一个摘要器：`async ({messages, promptPrefix, maxChars, mode}) => string|null`
 * 成功返回一段（≤maxChars 附近，不强切，调用方自己会 clip）；失败/超时返回 null（调用方退回抽取式）。
 */
export function makeSummarizer({ config, logger, host, model, timeoutMs, apiKey, protocol, localUrl } = {}) {
    const cfg = config || {};
    const primaryUrl = trimSlash(host ?? cfg.rotateSummaryUrl ?? '') || DEFAULT_OLLAMA_HOST;
    const localHost = trimSlash(localUrl ?? cfg.rotateSummaryLocalUrl ?? '') || DEFAULT_OLLAMA_HOST;
    const pinned = String(model ?? cfg.rotateSummaryModel ?? '').trim();
    const key = String(apiKey ?? cfg.rotateSummaryApiKey ?? '').trim();
    const proto = String(protocol ?? cfg.rotateSummaryProtocol ?? 'auto').trim().toLowerCase();
    const budgetMs = intOf(timeoutMs ?? cfg.rotateSummaryTimeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS, DEFAULT_SUMMARY_TIMEOUT_MS, 1000, 180000);
    const keepAlive = String(cfg.rotateSummaryKeepAlive ?? '10m') || '10m';
    let warned = '';

    function attemptLog(msg) {
        logger?.debug?.('[summarize] ' + msg);
        traceContextless('[summarize] ' + msg);
    }

    /** 跑一条路径：返回 {ok,text,model,ms,path,err} */
    async function tryPath({ path, url, modelName, system, prompt, numPredict, useKey, budgetMs }) {
        const p = protocolOf(url, proto);
        const started = Date.now();
        try {
            let text = '';
            if (p === 'openai') {
                let m = modelName;
                if (!m) {
                    const names = await listOpenAIModels(url, useKey);
                    m = pickSummaryModel(names);
                }
                if (!m)
                    throw new Error('没有可用模型(/v1/models 为空)');
                text = await callOpenAI({ base: url, model: m, prompt, system, timeoutMs: budgetMs, apiKey: useKey, numPredict });
                return finish(path, m, text, started);
            }
            let m = modelName;
            if (!m) {
                const models = await listModelsDetailed(url, 2000);
                m = pickSummaryModel(models);
            }
            if (!m)
                throw new Error('没有可用模型(/api/tags 为空)');
            text = await callOllama({ base: url, model: m, prompt, system, timeoutMs: budgetMs, keepAlive, numPredict });
            return finish(path, m, text, started);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const friendly = /abort/i.test(msg) ? 'timeout(' + budgetMs + 'ms)' : msg;
            return { ok: false, err: friendly, path, model: modelName, ms: Date.now() - started };
        }
    }

    function finish(path, m, text, started) {
        const t = clip(text, 2000);
        if (!t)
            return { ok: false, err: '模型返回空', path, model: m, ms: Date.now() - started };
        return { ok: true, text: t, path, model: m, ms: Date.now() - started };
    }

    return async function summarize({ messages, promptPrefix, maxChars, mode } = {}) {
        const transcript = transcriptOf(messages);
        if (!transcript)
            return null;
        const limit = intOf(maxChars ?? 160, 160, 40, 2000);
        // 180 字的摘要在中文里 ≈ 180~260 token；给到 2 倍 + 余量
        const numPredict = Math.min(1200, Math.max(160, Math.round(limit * 2)));
        const isTask = String(mode ?? '') === 'task';
        const system = isTask ? SUMMARY_SYSTEM_PROMPT_TASK : SUMMARY_SYSTEM_PROMPT;
        const prompt = [
            String(promptPrefix ?? '').trim(),
            '字数上限：' + limit + ' 字。',
            '',
            '【聊天记录】',
            transcript,
            '',
            '【摘要】',
        ].filter((s) => s !== undefined && s !== '').join('\n');

        // ① 主端点（云端/自定义兼容端点）。本地 ollama 也走这里，模型留空=自动挑最大
        const primaryIsLocal = isLocalUrl(primaryUrl);
        const tryOrder = [{ path: primaryIsLocal ? 'local' : 'cloud', url: primaryUrl, modelName: pinned || '' }];
        // ② 本地大模型兜底（主端点不是本地时才有意义）
        if (trimSlash(primaryUrl) !== localHost)
            tryOrder.push({ path: 'local', url: localHost, modelName: String(cfg.rotateSummaryLocalModel ?? '').trim() });

        for (const t of tryOrder) {
            // 本地兜底给独立预算：云端那 20s 的预算套到本地 8B 上经常直接超时
            const isFallbackLocal = t.path === 'local' && trimSlash(t.url) !== trimSlash(primaryUrl);
            const r = await tryPath({ ...t, system, prompt, numPredict, useKey: key, budgetMs: isFallbackLocal ? Math.max(budgetMs, LOCAL_FALLBACK_TIMEOUT_MS) : budgetMs });
            if (r.ok) {
                logger?.info?.('[summarize] path=' + r.path + ' model=' + r.model + ' ' + r.ms + 'ms ' + r.text.length + '字'
                    + (isTask ? ' (task)' : ''));
                traceContextless('[summarize] ok path=' + r.path + ' model=' + r.model + ' ms=' + r.ms + ' chars=' + r.text.length);
                return clip(r.text, limit);
            }
            const line = r.path + ' 失败(' + (r.model || 'auto') + '): ' + r.err;
            if (warned !== line) {
                warned = line;
                attemptLog(line + ' → 继续降级');
                logger?.debug?.('[summarize] ' + line + ' → 继续降级');
            }
        }
        attemptLog('全部路径失败 → 退回抽取式');
        logger?.warn?.('[summarize] 全部路径失败(主端点=' + primaryUrl + ') → 本次改用抽取式摘要');
        return null;
    };
}
