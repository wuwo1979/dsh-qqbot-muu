/**
 * style-refine.js — 出站「精修三件套」：同条回复去重 / 标点收敛 / 会话口癖
 *
 * 三件事：
 *   1) 去重：折叠相邻同形的 2~12 字片段、连续完全相同的整句只留一句、
 *      连续同句首（2~6 字）只删后句前缀；单条最多删 styleDedupeMaxPerReply 处，
 *      删减超过正文实字数 30% 就整遍放弃（宁可啰嗦，也不能把消息削没）。
 *   2) 标点收敛：连续同种标点压到 stylePunctMaxRun；省略号组压到
 *      stylePunctEllipsisMax（「……」计 1 组，... 和 。。。归一为 ……）；
 *      数字/字母紧邻的 . 和 : 跳过（3.14 / v1.2.3 / 12:30:45 不动）。
 *   3) 口癖：会话级 Map 冷却，冷却未过 / 概率未中 / 正文太短 / 已含「咕噜」都跳过；
 *      命中时在最后一段散文末尾追加「咕噜。」或「咕噜噜。」，单条最多一次，
 *      同会话首次命中后锁定变体。
 *
 * 保护段一律先切开成占位块，只处理散文块，绝不跨块合并：
 *   ```代码块```、`行内代码`、markdown 图片、[MEDIA:]、[STICKER:]、[rf:]、[RECALL]、http(s) URL。
 *
 * 所有函数对外承诺「绝不抛」：任一遍出错该遍回退原文，整体出错返回原文 + 空 hits。
 * 纯 node、无外部依赖，可直接在离线自测里 import。
 */

const CATCHPHRASE_VARIANTS = {
    gulu: '咕噜。',
    gululu: '咕噜噜。',
};

/** 保护段：顺序有意义（代码块/行内码优先，图片先于其中的 URL） */
const PROTECT_RE = /```[\s\S]*?```|`[^`\n]+`|!\[[^\]]*\]\([^)\s]+\)|\[MEDIA:[^\]]*\]|\[STICKER:[^\]]*\]|\[rf:[^\]]*\]|\[RECALL\]|https?:\/\/[^\s)）<>"'，。！？；、]+/gi;

/** 省略号组：…… / ... / 。。。 */
const ELLIPSIS_RE = /…{1,}|\.{3,}|。{3,}/g;

/** 连续同种标点（省略号单独处理，不在此列） */
const PUNCT_CHARS = '，。！？；：、,.!?;:~～';

/** 句末/换行分隔符（不把小数点当句号，保护 3.14 / v1.2.3） */
const SENTENCE_RE = /([。！？!?；;…\n]+)/;

/** 会话级口癖状态：sessionKey -> { lastAt, variant } */
const catchphraseState = new Map();
const CATCHPHRASE_STATE_MAX = 2000;

function clampInt(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clamp01(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(1, Math.max(0, n));
}

/** 正文实字数：去掉空白、标点、符号后的字符数（按码点算） */
function solidCount(text) {
    return Array.from(String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '')).length;
}

function solidCountOfParts(parts) {
    let n = 0;
    for (const part of parts) {
        if (!part.guard)
            n += solidCount(part.text);
    }
    return n;
}

/** 按保护段切成 [{text, guard}]；guard=true 表示原样保留、绝不处理 */
function splitProtected(text) {
    const out = [];
    let last = 0;
    PROTECT_RE.lastIndex = 0;
    for (;;) {
        const m = PROTECT_RE.exec(text);
        if (!m)
            break;
        if (m.index > last)
            out.push({ text: text.slice(last, m.index), guard: false });
        out.push({ text: m[0], guard: true });
        last = m.index + m[0].length;
        if (m[0].length === 0)
            PROTECT_RE.lastIndex += 1;
    }
    if (last < text.length)
        out.push({ text: text.slice(last), guard: false });
    if (out.length === 0)
        out.push({ text, guard: false });
    return out;
}

function hasWordChar(text) {
    return /[\p{L}\p{N}]/u.test(text);
}

/**
 * 找一处可折叠的相邻同形 n-gram（单元 2~12 字，重复 ≥2 次）。
 * 单字叠词（谢谢/看看/哈哈）不参与，避免误删正常口语。
 */
function foldOnce(text, minLen) {
    const maxUnit = 12;
    for (let i = 0; i < text.length; i += 1) {
        for (let len = maxUnit; len >= minLen; len -= 1) {
            if (i + len * 2 > text.length)
                continue;
            const unit = text.slice(i, i + len);
            if (!hasWordChar(unit) || /\s/.test(unit))
                continue;
            // 同一个字重复（如「呵呵呵呵」）不算 2 字 n-gram 折叠，保留语气
            if (new Set(Array.from(unit)).size <= 1)
                continue;
            if (text.slice(i + len, i + len * 2) !== unit)
                continue;
            let reps = 2;
            while (i + (reps + 1) * len <= text.length
                && text.slice(i + reps * len, i + (reps + 1) * len) === unit) {
                reps += 1;
            }
            return {
                text: text.slice(0, i + len) + text.slice(i + reps * len),
                unit,
                reps,
            };
        }
    }
    return null;
}

function foldAll(text, ctx) {
    let out = text;
    for (;;) {
        if (ctx.remaining <= 0)
            return out;
        const folded = foldOnce(out, ctx.minLen);
        if (!folded)
            return out;
        out = folded.text;
        ctx.remaining -= 1;
        ctx.hits.push({ kind: 'dedupe', type: 'ngram', unit: folded.unit, n: folded.reps });
    }
}

function splitSentences(text) {
    const raw = text.split(SENTENCE_RE);
    const arr = [];
    for (let i = 0; i < raw.length; i += 2)
        arr.push({ body: raw[i] ?? '', end: raw[i + 1] ?? '' });
    return arr;
}

function commonPrefixLen(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i])
        i += 1;
    return i;
}

/**
 * 句级去重：
 *   · 连续完全相同整句只留第一句（连它的句末标点一起丢）
 *   · 连续同句首（2~6 字）只删后句前缀，保留后句剩余与标点
 */
function collapseSentences(text, ctx) {
    const arr = splitSentences(text);
    const out = [];
    let prevOriginal = null;
    for (const item of arr) {
        const body = item.body;
        if (solidCount(body) === 0) {
            out.push(item);
            continue;
        }
        if (prevOriginal !== null && ctx.remaining > 0) {
            const a = prevOriginal.trim();
            const b = body.trim();
            if (a && b && a === b) {
                ctx.remaining -= 1;
                ctx.hits.push({ kind: 'dedupe', type: 'sentence', text: b });
                continue;
            }
            const prefixLen = commonPrefixLen(a, b);
            if (prefixLen >= 2 && prefixLen <= 6 && prefixLen < b.length) {
                const lead = (body.match(/^\s*/) ?? [''])[0];
                const rest = body.slice(lead.length);
                const stripped = rest.slice(prefixLen);
                if (solidCount(stripped) > 0) {
                    ctx.remaining -= 1;
                    ctx.hits.push({ kind: 'dedupe', type: 'prefix', prefix: b.slice(0, prefixLen) });
                    out.push({ body: lead + stripped, end: item.end });
                    prevOriginal = body;
                    continue;
                }
            }
        }
        out.push(item);
        prevOriginal = body;
    }
    return out.map((x) => x.body + x.end).join('');
}

function dedupeChunk(text, ctx) {
    let out = text;
    // 每轮都会缩短文本，最多 64 轮足够到不动点；预算用尽就停
    for (let iter = 0; iter < 64; iter += 1) {
        if (ctx.remaining <= 0)
            break;
        const folded = foldAll(out, ctx);
        const collapsed = collapseSentences(folded, ctx);
        if (collapsed === out)
            break;
        out = collapsed;
    }
    return out;
}

function applyDedupe(parts, config) {
    if (config?.styleDedupeOn === false)
        return { parts, hits: [] };
    const maxPerReply = clampInt(config?.styleDedupeMaxPerReply, 3, 0, 1000);
    if (maxPerReply <= 0)
        return { parts, hits: [] };
    const minLen = clampInt(config?.styleDedupeMinLen, 2, 2, 12);
    const ctx = { remaining: maxPerReply, minLen, hits: [] };
    const next = parts.map((part) => (part.guard
        ? part
        : { text: dedupeChunk(part.text, ctx), guard: false }));
    // 删减保护：超过正文实字数 30% 就整遍放弃，返回去重前原文
    const before = solidCountOfParts(parts);
    const after = solidCountOfParts(next);
    if (before > 0 && before - after > before * 0.3)
        return { parts, hits: [] };
    return { parts: next, hits: ctx.hits };
}

/** 省略号归一 + 按组数收敛；数字/字母紧邻的 ... 跳过 */
function normalizeEllipsis(text, maxGroups, hits) {
    return text.replace(ELLIPSIS_RE, (m, offset, whole) => {
        if (m[0] === '.') {
            const before = whole[offset - 1] ?? '';
            const after = whole[offset + m.length] ?? '';
            if (/[A-Za-z0-9]/.test(before) || /[A-Za-z0-9]/.test(after))
                return m;
        }
        const groups = m[0] === '…' ? Math.ceil(m.length / 2) : Math.floor(m.length / 3);
        const keep = Math.max(1, Math.min(groups, maxGroups));
        const replacement = '……'.repeat(keep);
        if (replacement !== m)
            hits.push({ kind: 'punct', mark: '…', from: groups, to: keep });
        return replacement;
    });
}

/** 连续同种标点压缩；. 和 : 紧邻数字/字母时整段跳过 */
function squeezePunct(text, maxRun, hits) {
    let out = '';
    for (let i = 0; i < text.length;) {
        const ch = text[i];
        if (!PUNCT_CHARS.includes(ch)) {
            out += ch;
            i += 1;
            continue;
        }
        let j = i + 1;
        while (j < text.length && text[j] === ch)
            j += 1;
        const run = j - i;
        if (run > maxRun) {
            if (ch === '.' || ch === ':') {
                const before = text[i - 1] ?? '';
                const after = text[j] ?? '';
                if (/[A-Za-z0-9]/.test(before) || /[A-Za-z0-9]/.test(after)) {
                    out += text.slice(i, j);
                    i = j;
                    continue;
                }
            }
            out += ch.repeat(maxRun);
            hits.push({ kind: 'punct', mark: ch, from: run, to: maxRun });
        }
        else {
            out += text.slice(i, j);
        }
        i = j;
    }
    return out;
}

function applyPunct(parts, config) {
    const maxRun = clampInt(config?.stylePunctMaxRun, 1, 1, 10);
    const maxEllipsis = clampInt(config?.stylePunctEllipsisMax, 1, 1, 10);
    const hits = [];
    const next = parts.map((part) => {
        if (part.guard)
            return part;
        let text = normalizeEllipsis(part.text, maxEllipsis, hits);
        text = squeezePunct(text, maxRun, hits);
        return { text, guard: false };
    });
    return { parts: next, hits };
}

/**
 * 纯文本精修（去重 + 标点；不含口癖，因为口癖需要 sessionKey/rng）。
 * @returns {{text:string, hits:Array}}
 */
export function refineText(text, { config } = {}) {
    const src = String(text ?? '');
    const hits = [];
    if (src.trim() === '')
        return { text: src, hits };
    try {
        const originalParts = splitProtected(src);
        let parts = originalParts;
        if (config?.styleDedupeOn !== false) {
            try {
                const res = applyDedupe(parts, config);
                parts = res.parts;
                hits.push(...res.hits);
            }
            catch {
                parts = originalParts; // 该遍回退原文
            }
        }
        if (config?.stylePunctOn !== false) {
            try {
                const res = applyPunct(parts, config);
                parts = res.parts;
                hits.push(...res.hits);
            }
            catch { /* 该遍回退到上一遍结果 */ }
        }
        return { text: parts.map((part) => part.text).join(''), hits };
    }
    catch {
        return { text: src, hits: [] };
    }
}

/** 在最后一段散文末尾追加口癖（保留尾部空白/后面的保护段） */
function appendToLastProse(parts, suffix) {
    for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i].guard)
            continue;
        const text = parts[i].text;
        if (!/\S/.test(text))
            continue;
        const trail = (text.match(/(\s*)$/) ?? [''])[0];
        const core = text.slice(0, text.length - trail.length);
        if (core === '')
            continue;
        parts[i] = { text: core + suffix + trail, guard: false };
        return true;
    }
    return false;
}

function pickCatchVariant(config, rng, locked) {
    if (locked === 'gulu' || locked === 'gululu')
        return locked;
    const want = String(config?.styleCatchphraseVariant ?? 'random');
    if (want === 'gulu' || want === 'gululu')
        return want;
    let roll = NaN;
    try {
        roll = Number(rng());
    }
    catch {
        roll = NaN;
    }
    if (!Number.isFinite(roll))
        roll = 0.5;
    return roll < 0.5 ? 'gulu' : 'gululu';
}

/**
 * 会话口癖。命中才追加，最多一次；同会话首次命中后锁定变体。
 * @returns {{text:string, hits:Array, injected:boolean}}
 */
export function applyCatchphrase(text, { sessionKey, config, now, rng } = {}) {
    const src = String(text ?? '');
    const no = { text: src, hits: [], injected: false };
    try {
        if (config?.styleCatchphraseOn !== true)
            return no;
        if (src.trim() === '')
            return no;
        if (src.includes('咕噜'))
            return no;
        const key = String(sessionKey || 'default');
        const chance = clamp01(config?.styleCatchphraseChance, 0.15);
        if (chance <= 0)
            return no;
        const minChars = clampInt(config?.styleCatchphraseMinChars, 4, 0, 100000);
        const parts = splitProtected(src);
        if (solidCountOfParts(parts) < minChars)
            return no;
        const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
        const cooldown = clampInt(config?.styleCatchphraseCooldownMs, 1200000, 0, Number.MAX_SAFE_INTEGER);
        const state = catchphraseState.get(key);
        if (state && Number.isFinite(state.lastAt) && nowMs - state.lastAt < cooldown)
            return no;
        let roll = NaN;
        try {
            roll = Number(rng());
        }
        catch {
            roll = NaN;
        }
        if (!Number.isFinite(roll))
            roll = Math.random();
        if (roll >= chance)
            return no;
        const variant = pickCatchVariant(config, rng, state?.variant);
        const suffix = CATCHPHRASE_VARIANTS[variant];
        if (!appendToLastProse(parts, suffix))
            return no;
        catchphraseState.set(key, { lastAt: nowMs, variant });
        if (catchphraseState.size > CATCHPHRASE_STATE_MAX) {
            while (catchphraseState.size > CATCHPHRASE_STATE_MAX) {
                const first = catchphraseState.keys().next();
                if (first.done) break;
                catchphraseState.delete(first.value);
            }
        }
        return {
            text: parts.map((part) => part.text).join(''),
            hits: [{ kind: 'catchphrase', variant, at: nowMs }],
            injected: true,
        };
    }
    catch {
        return no;
    }
}

/** 清空口癖冷却；不传 sessionKey 清全部，传则只清该会话 */
export function resetRefineState(sessionKey) {
    if (sessionKey === undefined || sessionKey === null)
        catchphraseState.clear();
    else
        catchphraseState.delete(String(sessionKey));
}

function debugLog(logger, what, err) {
    try {
        logger?.debug?.(`[style-refine] ${what}失败(已回退): ` + (err instanceof Error ? err.message : String(err)));
    }
    catch { /* 日志本身也不许把出站带崩 */ }
}

/**
 * 出站精修入口：总开关 + 风格层开关都通过才动；每遍独立回退，绝不抛。
 * @returns {{text:string, hits:Array}}
 */
export function refineOutbound(text, { sessionKey, config, logger, now, rng } = {}) {
    const src = String(text ?? '');
    const no = { text: src, hits: [] };
    if (src.trim() === '')
        return no;
    if (config?.styleRefineOn !== true)
        return no;
    if (config?.styleLayerOn === false)
        return no;
    try {
        let out = src;
        const hits = [];
        try {
            const res = refineText(out, { config, now });
            out = res.text;
            hits.push(...res.hits);
        }
        catch (err) {
            debugLog(logger, '去重/标点', err);
        }
        try {
            const res = applyCatchphrase(out, {
                sessionKey: sessionKey || 'default',
                config,
                now,
                rng,
            });
            out = res.text;
            hits.push(...res.hits);
        }
        catch (err) {
            debugLog(logger, '口癖', err);
        }
        return { text: out, hits };
    }
    catch (err) {
        debugLog(logger, '精修', err);
        return { text: src, hits: [] };
    }
}
