/**
 * style-layer.js — 「去鱼味 / 去 AI 味 / 违禁词 / 梗指南」风格层（2026-11-25 任务 C）
 *
 * 三件事：
 *   1) 出站后处理：把「首先/其次/综上所述/希望对你有帮助/很高兴为你/话不多说/值得一提的是/总的来说/这个嘛」
 *      这类八股腔、客服腔、AI 腔**削掉**（只削腔调，不按语义改写；代码块/链接/媒体标记不动）。
 *   2) 违禁词：默认表 + 用户表，落 `{dataRoot}/.qqbot/style/banned.json`、`filler.json`，按 mtime 热加载；
 *      命中 `replace` 就替换、`strip` 就抹掉、`flag` 只记账（交给提示词侧避免，不硬改正文）。
 *   3) 梗指南：`{dataRoot}/.qqbot/style/memes.json`（梗/出处/适用场景/慎用），
 *      `findMemes` 按当前情境打分检索，`buildStylePrompt` 只注入 1~2 条候选，不全量灌。
 *
 * 设计原则：
 *   · 后处理**非破坏性**：保护 ```代码块```、`行内代码`、markdown 图、[MEDIA:]/[STICKER:]/[rf:]/[RECALL]、URL，
 *     一个都不碰；只动自然语言散文段。
 *   · 没命中词表时原样返回（不产生空改动，免得日志噪音）。
 *   · 全部离线、纯 node、无外部依赖 —— 可以直接在自测脚本里 import。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeContext, sharePromptLines } from './meme-signals.js';

/** 风格数据目录（相对数据根） */
export const STYLE_SUBDIR = join('.qqbot', 'style');
export const STYLE_FILES = ['banned.json', 'filler.json', 'memes.json'];

/** 默认「八股/客服/AI 腔」软化表（只在后处理里删/换，不改语义） */
export const DEFAULT_FILLERS = [
    // 逻辑连接词（结构性词，人设里已禁）
    { p: '首先，', to: '', note: '去掉「首先」' },
    { p: '首先', to: '' },
    { p: '其次，', to: '' },
    { p: '其次', to: '' },
    { p: '再者，', to: '还有，' },
    { p: '综上所述，', to: '' },
    { p: '综上所述', to: '' },
    { p: '总的来说，', to: '' },
    { p: '总的来说', to: '' },
    { p: '总而言之，', to: '反正' },
    { p: '值得一提的是，', to: '' },
    { p: '值得一提的是', to: '' },
    { p: '需要注意的是，', to: '' },
    { p: '需要注意的是', to: '' },
    { p: '话不多说，', to: '' },
    { p: '话不多说', to: '' },
    { p: '具体来说，', to: '' },
    { p: '简单来说，', to: '就是说，' },
    { p: '与此同时，', to: '' },
    { p: '另外，', to: '还有，' },
    { p: '最后，', to: '' },
    { p: '最后', to: '' },
    // 客服腔
    { p: '希望对你有帮助', to: '' },
    { p: '希望对你有所帮助', to: '' },
    { p: '很高兴为你服务', to: '' },
    { p: '很高兴为您服务', to: '' },
    { p: '很高兴为你解答', to: '' },
    { p: '很高兴为您解答', to: '' },
    { p: '很高兴为你', to: '' },
    { p: '很高兴为您', to: '' },
    { p: '有什么可以帮你', to: '咋了' },
    { p: '有什么可以帮您', to: '咋了' },
    { p: '有什么可以帮你吗', to: '咋了' },
    { p: '有什么可以帮您吗', to: '咋了' },
    { p: '还需要什么帮助吗', to: '' },
    { p: '请问还有什么', to: '' },
    { p: '这个嘛', to: '唔' },
    { p: '这个嘛，', to: '唔，' },
    { p: '需要注意的是', to: '' },
    { p: '希望能帮到你', to: '' },
    { p: '如果你需要的话，我可以', to: '要我' },
    { p: '如果你有任何问题', to: '有啥问题' },
    { p: '请随时告诉我', to: '跟我说' },
    { p: '如有任何疑问', to: '有啥不懂的' },
    // AI 腔
    { p: '作为一个AI', to: '' },
    { p: '作为一个 AI', to: '' },
    { p: '作为AI', to: '' },
    { p: '作为 AI', to: '' },
    { p: '我理解你的感受', to: '啊这' },
    { p: '让我们一起来', to: '' },
    { p: '不妨我们', to: '' },
];

/** 默认违禁词（AI 自曝 + 客服模板；默认仅这两类，别误伤正常聊天） */
export const DEFAULT_BANNED = [
    { w: '作为一个AI', to: '', mode: 'strip', note: 'AI 自曝' },
    { w: '作为一个 AI', to: '', mode: 'strip' },
    { w: '作为AI', to: '', mode: 'strip' },
    { w: '作为 AI', to: '', mode: 'strip' },
    { w: '我是AI', to: '', mode: 'strip' },
    { w: '我是 AI', to: '', mode: 'strip' },
    { w: '人工智能', to: '', mode: 'strip', note: '容易显得不是人' },
    { w: '语言模型', to: '', mode: 'strip' },
    { w: '大语言模型', to: '', mode: 'strip' },
    { w: 'AI助手', to: '', mode: 'strip' },
    { w: 'AI 助手', to: '', mode: 'strip' },
    { w: '智能助手', to: '', mode: 'strip' },
    { w: '聊天机器人', to: '', mode: 'strip' },
    { w: '虚拟助手', to: '', mode: 'strip' },
    { w: '系统提示词', to: '', mode: 'strip' },
    { w: '系统提示', to: '', mode: 'strip', note: '内部词' },
    { w: '提示词', to: '', mode: 'flag', note: '技术话题里可能是正常词 → 只记账' },
    { w: '上下文窗口', to: '', mode: 'flag' },
    { w: '作为一个语言模型', to: '我', mode: 'replace' },
    { w: '别难过，会好起来的', to: '', mode: 'flag', note: '空话，交给提示词侧' },
];

/** 起步梗库（中文互联网常用、不冒犯；risk=low 可放心用，mid 要看人） */
export const DEFAULT_MEMES = [
    {
        id: 'pofang', meme: '破防了', origin: '直播间/电竞圈，指心理防线被击穿、绷不住',
        when: ['被戳中', '绷不住', '难受', '破防'], risk: 'low', tags: ['情绪'],
    },
    {
        id: 'nanbeng', meme: '难绷', origin: '抽象话，忍不住笑 / 实在看不下去',
        when: ['离谱', '好笑', '无语', '绷不住'], risk: 'low', tags: ['反应'],
    },
    {
        id: 'bengbu', meme: '蚌埠住了', origin: '谐音「绷不住了」，贴吧热梗',
        when: ['好笑', '绷不住', '离谱'], risk: 'low', tags: ['反应'],
    },
    {
        id: 'azhe', meme: '啊这', origin: '万能无语反应，接不住话时的台阶',
        when: ['无语', '尴尬', '接不住', '沉默'], risk: 'low', tags: ['反应'],
    },
    {
        id: 'zhengbuhui', meme: '整不会了', origin: '东北话，「把我整懵了」',
        when: ['懵', '搞不懂', '意外', '迷惑'], risk: 'low', tags: ['反应'],
    },
    {
        id: 'taidian', meme: '太典了', origin: '贴吧「典」，形容典型到离谱；带一点阴阳',
        when: ['套路', '双标', '典型'], risk: 'mid', tags: ['阴阳'],
    },
];

const RISK_ORDER = { low: 0, mid: 1, high: 2 };

/** {dataRoot}/.qqbot/style */
export function styleDirOf(dataRoot) {
    return join(String(dataRoot ?? '.'), STYLE_SUBDIR);
}

function readJson(path, fallback) {
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    }
    catch {
        return fallback;
    }
}

function writeJsonIfAbsent(path, value, created) {
    try {
        statSync(path);
        return false;
    }
    catch { /* 不存在才写 */ }
    try {
        // 原子写：设置页可能同时在读这份文件，直接覆盖会读到半个 JSON
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), ...value }, null, 2) + '\n', 'utf8');
        renameSync(tmp, path);
        created.push(path);
        return true;
    }
    catch {
        return false;
    }
}

/** 首次使用把默认表落盘（已存在绝不覆盖 —— 用户改过的东西不能被默认值盖掉） */
export function ensureStyleFiles(dataRoot) {
    const dir = styleDirOf(dataRoot);
    const created = [];
    try {
        mkdirSync(dir, { recursive: true });
    }
    catch (err) {
        return { dir, created, error: err instanceof Error ? err.message : String(err) };
    }
    writeJsonIfAbsent(join(dir, 'filler.json'), { softeners: DEFAULT_FILLERS.map((x) => ({ p: x.p, to: x.to })) }, created);
    writeJsonIfAbsent(join(dir, 'banned.json'), { banned: DEFAULT_BANNED.map((x) => ({ w: x.w, to: x.to, mode: x.mode })) }, created);
    writeJsonIfAbsent(join(dir, 'memes.json'), { memes: DEFAULT_MEMES }, created);
    return { dir, created };
}

/** 归一化三张表：容忍用户只写了数组 / 少字段 */
function normalizeTables(fillerRaw, bannedRaw, memesRaw) {
    const fillerList = Array.isArray(fillerRaw?.softeners) ? fillerRaw.softeners
        : Array.isArray(fillerRaw) ? fillerRaw : [];
    const bannedList = Array.isArray(bannedRaw?.banned) ? bannedRaw.banned
        : Array.isArray(bannedRaw) ? bannedRaw : [];
    const memesList = Array.isArray(memesRaw?.memes) ? memesRaw.memes
        : Array.isArray(memesRaw) ? memesRaw : [];
    const softeners = fillerList
        .map((x) => ({ p: String(x?.p ?? x?.w ?? '').trim(), to: String(x?.to ?? '') }))
        .filter((x) => x.p);
    const banned = bannedList
        .map((x) => ({
            w: String(x?.w ?? x?.p ?? '').trim(),
            to: String(x?.to ?? ''),
            mode: ['replace', 'strip', 'flag'].includes(String(x?.mode)) ? String(x.mode) : 'strip',
        }))
        .filter((x) => x.w);
    const memes = memesList
        .map((x) => ({
            id: String(x?.id ?? x?.meme ?? '').trim(),
            meme: String(x?.meme ?? x?.name ?? '').trim(),
            origin: String(x?.origin ?? ''),
            when: Array.isArray(x?.when) ? x.when.map((s) => String(s)) : String(x?.when ?? '').split(/[,，|]/).map((s) => s.trim()).filter(Boolean),
            risk: ['low', 'mid', 'high'].includes(String(x?.risk)) ? String(x.risk) : 'low',
            tags: Array.isArray(x?.tags) ? x.tags.map((s) => String(s)) : [],
        }))
        .filter((x) => x.id && x.meme);
    return { softeners, banned, memes };
}

/**
 * 把群梗库（`{dataRoot}/.qqbot-extensions/worldbook.json` 里的 `kb:memes:*`）并进梗候选。
 *
 * 为什么（2026-12-13）：梗指南原来只看 `memes.json` 的 6 条内置条目，
 * 而用户真正在用的梗都在 worldbook 里（破防 / yyds / 摆烂 / 吃瓜 …）。
 * 不合并的话，「捕捉分享欲、针对性玩梗」只能玩到那 6 条，等于没接上自己的词库。
 *
 * 只收 `kb:memes:*`：`joke` / `meme` / `gag*` 是**行为规则**（讲冷笑话、爆笑时接梗），
 * 不是「某个梗怎么用」，混进来会让提示词变成说明书。
 */
export function worldbookMemesOf(dataRoot) {
    const out = [];
    try {
        const p = join(String(dataRoot ?? '.'), '.qqbot-extensions', 'worldbook.json');
        if (!existsSync(p))
            return out;
        const j = JSON.parse(readFileSync(p, 'utf8'));
        const list = Array.isArray(j?.entries) ? j.entries : [];
        for (const e of list) {
            const id = String(e?.id ?? '');
            if (!/^kb:memes/.test(id))
                continue;
            const text = String(e?.text ?? '').trim();
            const keys = Array.isArray(e?.keys) ? e.keys.map((k) => String(k).trim()).filter(Boolean) : [];
            if (!text || keys.length === 0)
                continue;
            let meme = '';
            let origin = '';
            const m = text.match(/^(.{1,24}?)[=＝:：]\s*([\s\S]+)$/);
            if (m) {
                meme = m[1].trim();
                origin = m[2].trim();
            }
            else {
                const seg = (text.split(/[。；;]/)[0] || text).trim();
                meme = seg.slice(0, 16).trim();
                origin = text.slice(seg.length).replace(/^[。；;\s]+/, '').trim();
            }
            meme = meme.replace(/^[「『"']+|[」』"']+$/g, '').trim();
            if (!meme)
                continue;
            out.push({
                id: 'wb:' + id,
                meme,
                origin: origin.slice(0, 120),
                when: keys,
                risk: 'low',
                tags: ['群梗库'],
            });
        }
    }
    catch { /* 词库坏了不影响内置梗 */ }
    return out;
}

/** 热加载缓存：按三个文件的 mtime 判失效 */
const _cache = new Map(); // dir -> {stamp, tables}
function stampOf(dir, dataRoot) {
    const out = [];
    for (const f of STYLE_FILES) {
        try {
            const st = statSync(join(dir, f));
            out.push(f + ':' + st.mtimeMs + ':' + st.size);
        }
        catch {
            out.push(f + ':-');
        }
    }
    // 群梗库也参与失效判定：改了 worldbook 里的梗，下一轮就生效（不用重启）
    try {
        const wb = join(String(dataRoot ?? '.'), '.qqbot-extensions', 'worldbook.json');
        const st = statSync(wb);
        out.push('worldbook:' + st.mtimeMs + ':' + st.size);
    }
    catch {
        out.push('worldbook:-');
    }
    return out.join('|');
}

/**
 * 读三张表（带 mtime 热加载；文件缺失自动补默认，不覆盖已存在文件）。
 * @returns {{dir:string, softeners:Array, banned:Array, memes:Array, reloaded:boolean, created:string[]}}
 */
export function loadStyleTables(dataRoot) {
    const dir = styleDirOf(dataRoot);
    const stamp = stampOf(dir, dataRoot);
    const hit = _cache.get(dir);
    if (hit && hit.stamp === stamp)
        return { ...hit.tables, dir, reloaded: false, created: [] };
    const { created } = ensureStyleFiles(dataRoot);
    const fillerRaw = readJson(join(dir, 'filler.json'), { softeners: DEFAULT_FILLERS });
    const bannedRaw = readJson(join(dir, 'banned.json'), { banned: DEFAULT_BANNED });
    const memesRaw = readJson(join(dir, 'memes.json'), { memes: DEFAULT_MEMES });
    const t = normalizeTables(fillerRaw, bannedRaw, memesRaw);
    // 内置/用户 memes.json + 群梗库（按梗名去重，用户写的优先）
    const wb = worldbookMemesOf(dataRoot);
    const seenMeme = new Set(t.memes.map((m) => m.meme));
    const memesMerged = t.memes.concat(wb.filter((m) => !seenMeme.has(m.meme)));
    const tables = {
        softeners: t.softeners.length > 0 ? t.softeners : DEFAULT_FILLERS.map((x) => ({ p: x.p, to: x.to })),
        banned: t.banned.length > 0 ? t.banned : DEFAULT_BANNED.map((x) => ({ w: x.w, to: x.to, mode: x.mode })),
        memes: memesMerged.length > 0 ? memesMerged : DEFAULT_MEMES,
    };
    // 用户在内联配置里补的词表（bannedWordsExtra）也并进来（不落盘，热生效）
    _cache.set(dir, { stamp, tables });
    return { ...tables, dir, reloaded: !!hit, created };
}

/** 把配置里内联的额外违禁词并进表（每次调用现算，避免写盘） */
function withExtraBanned(tables, config) {
    const extra = Array.isArray(config?.bannedWordsExtra) ? config.bannedWordsExtra : [];
    if (extra.length === 0)
        return tables;
    const seen = new Set(tables.banned.map((b) => b.w));
    const add = [];
    for (const w of extra) {
        const word = String(w ?? '').trim();
        if (!word || seen.has(word))
            continue;
        seen.add(word);
        add.push({ w: word, to: '', mode: 'strip', note: 'config.bannedWordsExtra' });
    }
    return { ...tables, banned: tables.banned.concat(add) };
}

/* ───────────── 保护段：代码块/行内码/图/媒体标记/URL 一律不动 ───────────── */
const PROTECT_RES = [
    /```[\s\S]*?```/g,
    /`[^`\n]+`/g,
    /!\[[^\]]*\]\([^)\s]+\)/g,
    /\[MEDIA:[^\]]*\]/gi,
    /\[STICKER:[^\]]*\]/gi,
    /\[rf:[^\]]*\]/gi,
    /\[RECALL\]/g,
    /https?:\/\/[^\s)）]+/g,
];

function protect(text) {
    const saved = [];
    let out = text;
    for (const re of PROTECT_RES) {
        out = out.replace(re, (m) => {
            saved.push(m);
            return '\u0000' + (saved.length - 1) + '\u0000';
        });
    }
    return { out, saved };
}

function restore(text, saved) {
    return text.replace(/\u0000(\d+)\u0000/g, (_m, i) => saved[Number(i)] ?? '');
}

function countOccurrences(hay, needle) {
    if (!needle)
        return 0;
    let n = 0;
    let i = 0;
    for (;;) {
        const j = hay.indexOf(needle, i);
        if (j < 0)
            return n;
        n += 1;
        i = j + needle.length;
    }
}

/** 削完腔调后的清场：去空标点、去多余空白、去行首逗号 */
function tidy(s) {
    let t = s;
    t = t.replace(/[ \t]+([，。；：！？、）】」』”’])/g, '$1');
    t = t.replace(/([（【「『“‘])[ \t]+/g, '$1');
    // 删词留下的空壳标点：逗号/顿号/分号贴着句末标点时只留句末那个（「是缓存问题，！」→「是缓存问题！」）
    t = t.replace(/[，,、；;：:]+\s*([！？!?。])/g, '$1');
    t = t.replace(/[，,]{2,}/g, '，');
    t = t.replace(/(^|\n)[，、；：]+/g, '$1');
    t = t.replace(/(^|\n)[ \t]+/g, '$1');
    t = t.replace(/[ \t]{2,}/g, ' ');
    t = t.replace(/\n{3,}/g, '\n\n');
    return t.trim();
}

/**
 * 核心：软化一段**纯文本**（离线自测直接调这个）。
 * @returns {{text:string, hits:Array<{kind:string, w:string, n:number, to?:string}>}}
 */
export function softenText(text, tables, opts = {}) {
    const src = String(text ?? '');
    const hits = [];
    if (!src.trim())
        return { text: src, hits };
    if (opts.skip === true)
        return { text: src, hits };

    const { out: guarded, saved } = protect(src);
    let out = guarded;

    const softeners = [...(tables?.softeners ?? [])].filter((x) => x?.p).sort((a, b) => b.p.length - a.p.length);
    for (const s of softeners) {
        if (!out.includes(s.p))
            continue;
        const n = countOccurrences(out, s.p);
        out = out.split(s.p).join(s.to ?? '');
        if (n > 0)
            hits.push({ kind: 'filler', w: s.p, n, to: s.to ?? '' });
    }

    const banned = [...(tables?.banned ?? [])].filter((x) => x?.w).sort((a, b) => b.w.length - a.w.length);
    for (const b of banned) {
        if (!out.includes(b.w))
            continue;
        const n = countOccurrences(out, b.w);
        if (b.mode === 'flag') {
            hits.push({ kind: 'banned-flag', w: b.w, n });
            continue;
        }
        out = out.split(b.w).join(b.mode === 'replace' ? (b.to ?? '') : '');
        hits.push({ kind: 'banned', w: b.w, n, to: b.mode === 'replace' ? (b.to ?? '') : '' });
    }

    out = tidy(out);
    out = restore(out, saved);
    // 削完之后读不成句（只剩一两个字 / 掉了七成以上）就保留原文：宁可带腔，也不能把消息吞了。
    // 但**违禁词是硬约束**：短句（如「这是人工智能」）削完只剩两个字时，绝不能把违禁词原样放回去 ——
    // 那正是「禁止词又失效」的根因。违禁词命中后宁可整条换成省略号，也不回退原文。
    // 只看中日韩/字母数字，标点表情不算「留住了内容」。
    const solid = (s) => s.replace(/[\s\p{P}\p{S}]/gu, '').length;
    const kept = solid(out);
    const orig = solid(src);
    const hasHardBanned = hits.some((h) => h.kind === 'banned');
    if (hasHardBanned) {
        if (kept === 0 || kept <= 2)
            out = '……';
    }
    else if (kept === 0 || (orig >= 6 && kept <= 2) || (orig >= 12 && kept <= Math.floor(orig * 0.25)))
        out = src;
    return { text: out, hits };
}

/**
 * 出站后处理入口（带开关与热加载）。config: styleLayerOn / stylePostProcessOn / bannedWordsExtra
 * @returns {{text:string, hits:Array}}
 */
export function softenOutbound(text, { dataRoot, config, logger } = {}) {
    const src = String(text ?? '');
    if (src.trim() === '')
        return { text: src, hits: [] };
    if (config?.styleLayerOn === false || config?.stylePostProcessOn === false)
        return { text: src, hits: [] };
    try {
        const tables = withExtraBanned(loadStyleTables(dataRoot), config);
        const res = softenText(src, tables);
        if (res.hits.length > 0) {
            const line = res.hits.map((h) => `${h.kind}:${h.w}×${h.n}`).join(' ');
            logger?.debug?.('[style] 削腔 ' + line);
        }
        return res;
    }
    catch (err) {
        logger?.debug?.('[style] 后处理失败(已跳过): ' + (err instanceof Error ? err.message : String(err)));
        return { text: src, hits: [] };
    }
}

/** 风险级过滤：maxRisk='mid' 允许 low/mid */
function riskAllowed(risk, maxRisk) {
    const cap = RISK_ORDER[String(maxRisk ?? 'mid')] ?? 1;
    return (RISK_ORDER[risk] ?? 0) <= cap;
}

/**
 * 「分享欲」识别（2026-12-13 主人要：能捕捉情绪和潜在分享欲、针对性接梗）。
 * 只看上下文最后一段（对方最新的话），三种结果：
 *   · 'share'  —— 在分享刚发生的事 / 想被接梗 → 先共鸣，别分析、别问要不要帮忙
 *   · 'ask'    —— 在提问 → 正常答
 *   · 'other'  —— 说不准 → 什么都不注入（宁可不加，不乱猜）
 * 规则刻意保守：必须是「时间词/邀请看 + 情绪词」同时出现，或明确的「你看/快看」。
 */
export function detectShareIntent(context) {
    const raw = String(context ?? '').trim();
    if (!raw)
        return 'other';
    // 只取最后 400 字：context 是最近几条消息拼起来的，旧消息不该参与判断
    const text = raw.slice(-400);
    const lastLine = (text.split('\n').filter((s) => s.trim()).pop() || text).trim();
    if (/[？?]\s*$/.test(lastLine))
        return 'ask';
    const invite = /(?:你看|看看|快看|看这个|给你看|你猜)/.test(text);
    const event = /(?:刚|今天|昨天|刚才|刚刚|刚在|刚看|刚刷)[^。！？\n]{2,}/.test(text);
    const emotion = /(?:哈哈|笑死|绷不住|离谱|逆天|绝了|太爽|好爽|恶心|破防|好吃|好看|好听|好玩|好可爱|好香|想哭|难受|累了|无语|服了|真想)/.test(text);
    if (invite)
        return 'share';
    if (event && emotion)
        return 'share';
    return 'other';
}

/**
 * 判断这轮是不是「被指出错误/被要求道歉」（2026-12-13 主人要：犯错后要记得道歉和弥补）。
 * 只在明显带指责/纠错语气时才返回 true，避免把普通提问也当成挨骂。
 */
export function detectCorrection(context) {
    const text = String(context ?? '').slice(-300);
    if (!text)
        return false;
    return /(?:你错了|你又说错|又错|这是你发的|谁发的|谁干的|你干的|别狡辩|别解释|别转移|没道歉|不道歉|道歉呢|怎么道歉|你解释一下|为什么没|又漏了|怎么漏|逃过|没拦住|怎么搞的|搞什么|不是说好|我说过几次|第几次了)/.test(text);
}

/**
 * 按情境检索梗：命中 when/tags 关键词计分，不命中不返回（宁缺毋滥）。
 * @returns {Array<{id,meme,origin,risk,why}>}
 */
export function findMemes(context, tables, { limit = 2, maxRisk = 'mid' } = {}) {
    const ctx = String(context ?? '');
    const list = Array.isArray(tables?.memes) ? tables.memes : DEFAULT_MEMES;
    if (!ctx.trim())
        return [];
    const scored = [];
    for (const m of list) {
        if (!riskAllowed(m.risk, maxRisk))
            continue;
        const why = [];
        let score = 0;
        for (const k of m.when ?? []) {
            const key = String(k).trim();
            if (!key)
                continue;
            if (ctx.includes(key)) {
                score += 2;
                why.push(key);
            }
        }
        for (const t of m.tags ?? []) {
            const key = String(t).trim();
            if (key && ctx.includes(key)) {
                score += 1;
                why.push(key);
            }
        }
        if (score > 0)
            scored.push({ id: m.id, meme: m.meme, origin: m.origin, risk: m.risk, why, score });
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, Math.max(0, limit)).map(({ score, ...rest }) => ({ ...rest, score }));
}

/**
 * 拼「风格层」提示词（提示词侧去鱼味 + 按情境注入 1~2 条梗候选）。
 * 返回空串表示这轮不注入。config: styleLayerOn / stylePromptOn / memesOn / memesMaxPerTurn / memeRiskMax
 */
export function buildStylePrompt({ dataRoot, config, context } = {}) {
    if (config?.styleLayerOn === false || config?.stylePromptOn === false)
        return '';
    let tables;
    let lines;
    try {
        tables = withExtraBanned(loadStyleTables(dataRoot), config);
        lines = [];
    }
    catch {
        return '';
    }
    // 反例清单取自当前表的前几条（用户改了表，提示词跟着变）
    const examples = tables.softeners.slice(0, 10).map((x) => x.p.replace(/[，,]$/, '')).filter(Boolean);
    const bannedExamples = tables.banned.filter((b) => b.mode !== 'flag').slice(0, 8).map((b) => b.w).filter(Boolean);
    lines.push('【说话腔调（硬约束，违反=不合格）】');
    if (examples.length > 0)
        lines.push('- 这些词/句式一律不许出现：' + examples.join(' / ') + '。');
    if (bannedExamples.length > 0)
        lines.push('- 也不许出现：' + bannedExamples.join(' / ') + '。');
    lines.push('- 反例（✗）：首先看下日志，其次复现，综上所述是缓存问题，希望对你有帮助！');
    lines.push('- 正例（✓）：看了下日志，就是缓存的问题。改那个 key 就行');
    lines.push('- 不总结、不分点、不写「我理解你的感受」「别难过」这种空话；有情绪先一句短反应。');
    lines.push('- 不自称 AI / 模型 / 程序，不提系统、提示词、上下文。');
    // 2026-12-13 实测：群里拿「鞭策/挨打」开玩笑时，模型会把梗升级成「皮厚就多吃两下鞭子」。
    // 只在这种上下文加一条硬线，平时不占 token；护住的是被开玩笑的人，也护住接话的人。
    if (/(鞭|皮厚|挨打|挨抽|抽你|打你|揍你|心疼|替[她他]疼|听着都疼)/.test(String(context ?? ''))) {
        lines.push('- 这是心疼/玩笑的场合：不许羞辱、不许拿挨打/鞭子开玩笑；别人替谁疼，先护住，别补刀。');
    }

    // 分享欲 / 聚众玩梗：只在明确在分享或群里一起笑时加引导，不猜就不加
    try {
        const shareLines = sharePromptLines(context);
        if (shareLines.length > 0)
            lines.push(...shareLines);
        else if (detectShareIntent(context) === 'share')
            lines.push('- 他这句在分享（不是求助/提问）：先接情绪或接梗一句，别问「要不要帮忙」、别分析。');
        // 聚众笑场时给几个「反应词」候选（来自梗表 tags=反应），别让模型自己编一个解释
        const sig = analyzeContext(String(context ?? '').slice(-500));
        if (sig.laughs >= 2) {
            const reactions = tables.memes
                .filter((m) => Array.isArray(m.tags) && m.tags.includes('反应'))
                .slice(0, 3)
                .map((m) => `「${m.meme}」`);
            if (reactions.length > 0)
                lines.push('- 接笑点可以用：' + reactions.join(' / ') + '，一句就够，别解释梗。');
        }
    }
    catch { /* 判断失败不注入 */ }

    // 被指出问题 / 该道歉时：认错要干脆，别用情绪词顶替道歉
    try {
        if (detectCorrection(context)) {
            lines.push('- 被指出错误或问题时：第一句先认（「是我的问题」「这条我说错了」），别解释、别辩护、别转去说别的。');
            lines.push('- 认完紧接着一句具体弥补（改什么、下次先查什么）；没有实际弥补就直说「这次我没补上」。别用「心疼/不心疼」这类情绪话代替道歉。');
        }
    }
    catch { /* 判断失败不注入 */ }

    // 梗指南：默认关（memesOn=false）；开了也只给 1~2 条，且必须情境命中
    if (config?.memesOn === true) {
        const limit = Math.min(3, Math.max(1, Number(config?.memesMaxPerTurn) || 1));
        const picks = findMemes(context, tables, { limit, maxRisk: String(config?.memeRiskMax ?? 'mid') });
        if (picks.length > 0) {
            lines.push(`【梗（最多用 ${limit} 条，不贴切就一条都别用）】`);
            for (const m of picks) {
                const why = m.why.length > 0 ? '：对方话里有「' + m.why.join('」「') + '」' : '';
                const risk = m.risk === 'low' ? '' : '（慎用，看关系）';
                lines.push(`- 「${m.meme}」${m.origin ? '（' + m.origin + '）' : ''} → 现在这个情境${why}${risk}`);
            }
        }
    }
    return lines.join('\n');
}

/** 设置页「测试一下」用：拿一段样例跑软化，返回 {before, after, hits} */
export function previewSoften(sample, { dataRoot, config } = {}) {
    const tables = withExtraBanned(loadStyleTables(dataRoot), config);
    const res = softenText(String(sample ?? ''), tables);
    return { before: String(sample ?? ''), after: res.text, hits: res.hits };
}
