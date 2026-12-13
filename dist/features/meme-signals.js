/**
 * meme-signals.js — 梗/分享/情绪的本地信号（2026-12-13）
 *
 * 目的：在**不花模型 token** 的前提下，先把「这一窗消息在笑什么 / 在分享什么 / 有没有人难受」
 * 判断出来，只给一句很短的提示（或干脆不给）。两条使用路径：
 *   1) debounce 聚合层：一窗消息攒好后算一次批量信号 → 随入站 state 带下去，拼进当前消息；
 *   2) session-manager 的风格层：每轮看最近几条消息，决定要不要加「接梗/别扫兴」的软提示。
 *
 * 设计纪律：
 *   · 宁可不给，也不乱给 —— 没有明显信号时全部返回空串；
 *   · 有人难受时**绝不玩梗**（comfort 优先级最高）；
 *   · 只做规则判断，纯函数、无 IO，自测脚本可以直接 import。
 */
/** 笑声/起哄（至少两个哈才算笑，单个「哈」太容易误伤） */
const LAUGH_RE = /(哈{2,}|笑死|笑不活|绷不住|难绷|蚌埠住了?|乐死|太草|草了|笑哭|lol|hhh|233+)/gi;
/** 纯复读/纯情绪（整句只有这些，没有实际内容） */
const ECHO_ONLY_RE = /^(?:[\s!！?？~～。，,、]*(?:哈+|草+|乐+|6+|233+|awsl|yyds|难绷|绷不住了?|笑死|笑死我了|啊这|好家伙|离谱|绝了|典|好好好|确实|是我)[\s!！?？~～。，,、]*)+$/iu;
/** 玩梗/接梗相关词 */
const MEME_RE = /(梗|接梗|玩梗|复读|起哄|名场面|抽象|难绷|绷不住|破防|离谱|逆天|好活|典中典|乐子|笑死|哈哈哈)/i;
/** 明确的「给你看/分享」信号 */
const SHARE_INVITE_RE = /(你看|看看这个|快看|看这个|给你看|这个视频|这个图|这张图|分享|安利|快看我|笑死我了)/;
/** 难受/求安慰（出现就不玩梗、不发表情包） */
const COMFORT_RE = /(难受|崩溃|委屈|想哭|哭了|烦死|好累|太累|心累|失眠|压力大|撑不住|被骂|挨骂|生病|发烧|疼|焦虑|emo)/i;
/** 分享卡片 / 视频卡片 / 小程序卡片 */
const CARD_RE = /(\[卡片消息\]|source_logo\s*:|preview\s*:|小程序|b23\.tv|哔哩哔哩|bilibili|qq\.ugcimg\.cn)/i;

/** 一条消息的可读正文 + 附件类型（大小写归一） */
export function messageSignal(msg) {
    const text = String(msg?.content ?? '');
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    const kinds = atts
        .map((a) => String(a?.content_type ?? a?.contentType ?? a?.type ?? '').toLowerCase())
        .filter(Boolean);
    const has = (re) => kinds.some((k) => re.test(k));
    const image = has(/image/) || /\[图片/.test(text);
    const video = has(/video/) || /\[视频/.test(text);
    const voice = has(/voice|audio|silk|record/) || /\[语音/.test(text);
    const file = has(/file|application|zip|octet/) || /\[文件/.test(text);
    const sticker = /\[表情/.test(text);
    const card = CARD_RE.test(text);
    let shareKind = '';
    if (card)
        shareKind = 'card';
    else if (video)
        shareKind = 'video';
    else if (image)
        shareKind = 'image';
    else if (sticker)
        shareKind = 'sticker';
    else if (voice)
        shareKind = 'voice';
    return { text, kinds, image, video, voice, file, sticker, card, shareKind };
}

/** 笑声次数（一窗里累加） */
export function countLaughs(text) {
    const s = String(text ?? '');
    if (!s)
        return 0;
    const m = s.match(LAUGH_RE);
    return m ? m.length : 0;
}

/** 是不是「纯复读/纯情绪」：整句只有哈哈哈/草/6/难绷，没有实际内容 */
export function isEchoOnly(text) {
    const s = String(text ?? '').trim();
    if (!s || s.length > 24)
        return false;
    return ECHO_ONLY_RE.test(s);
}

/** 这条消息读起来是在分享吗（明确的「你看/快看」或带图/视频/卡片） */
export function looksLikeShare(msg) {
    const sig = messageSignal(msg);
    if (sig.shareKind)
        return sig.shareKind;
    if (SHARE_INVITE_RE.test(sig.text))
        return 'text';
    return '';
}

/**
 * 一批窗口消息的批量画像。
 * @param {Array<{msg:any}>} entries
 * @returns {{n:number, senders:number, laughs:number, media:number, echo:number, shareText:number, comfort:boolean, emoWord:string, mediaKinds:string[]}}
 */
export function analyzeBatch(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const senders = new Set();
    let laughs = 0;
    let media = 0;
    let echo = 0;
    let shareText = 0;
    let comfort = false;
    const mediaKinds = [];
    for (const e of list) {
        const m = e?.msg ?? e;
        if (!m)
            continue;
        const sid = String(m.senderId ?? m.senderName ?? '');
        if (sid)
            senders.add(sid);
        const sig = messageSignal(m);
        const lc = countLaughs(sig.text);
        laughs += lc;
        if (isEchoOnly(sig.text) || lc >= 2)
            echo += 1;
        if (sig.shareKind) {
            media += 1;
            if (!mediaKinds.includes(sig.shareKind))
                mediaKinds.push(sig.shareKind);
        }
        else if (SHARE_INVITE_RE.test(sig.text)) {
            shareText += 1;
        }
        if (COMFORT_RE.test(sig.text)) {
            comfort = true;
        }
    }
    return {
        n: list.length,
        senders: senders.size,
        laughs,
        media,
        echo,
        shareText,
        comfort,
        mediaKinds,
    };
}

/**
 * 批量提示：只在信号足够明显时给一句，否则空串。
 * 返回的是**带配对标签**的注入块（[接梗]…[/接梗]），记忆/日志清洗会把它剥掉。
 */
export function buildBatchHint(sig) {
    if (!sig || typeof sig !== 'object')
        return '';
    // 有人难受：一句玩笑都不开（哪怕是别人在笑）
    if (sig.comfort)
        return '';
    const people = Math.max(1, Number(sig.senders) || 1);
    // 聚众效应：至少两个人在同一窗口里笑/起哄，或一窗里连着甩图
    if (people >= 2 && (sig.laughs >= 3 || (sig.laughs >= 2 && sig.media >= 1))) {
        return `[接梗] 这一窗 ${people} 个人在笑/分享（${sig.laughs} 条笑、${sig.media} 个图/视频）：跟着乐一句就行，别抢话、别一条条点评、别解释梗；别补刀、别升级成羞辱或暴力梗。[/接梗]`;
    }
    if (sig.media >= 2) {
        return `[接梗] 连着来了 ${sig.media} 个图/视频：挑最有梗的接一句，别逐条点评、别复述摘要、别念链接；别补刀。[/接梗]`;
    }
    if ((sig.laughs >= 2 || sig.echo >= 2) && people >= 1) {
        return '[情绪] 群里在笑，跟着乐一句就行，别讲道理、别总结；别拿人开玩笑、别补刀。[/情绪]';
    }
    return '';
}

/** 文本上下文画像（风格层用：最近几条消息拼成的 plain text） */
export function analyzeContext(context) {
    const raw = String(context ?? '').slice(-2000);
    const laughs = countLaughs(raw);
    const media = (raw.match(/\[(图片|视频|表情|卡片消息)/g) || []).length;
    const cards = CARD_RE.test(raw) ? 1 : 0;
    const comfort = COMFORT_RE.test(raw);
    const meme = MEME_RE.test(raw);
    const invite = SHARE_INVITE_RE.test(raw);
    return { laughs, media, cards, comfort, meme, invite, share: invite || cards > 0 || media > 0 };
}

/** 风格层：分享/聚众/玩梗额外提示行（返回 [] 表示不加） */
export function sharePromptLines(context) {
    // 只看最近 500 字：8 条消息的拼串里可能混着上几轮的旧图/旧梗，不该每轮都提示「他在分享」
    const s = analyzeContext(String(context ?? '').slice(-500));
    const out = [];
    if (s.comfort)
        return out;
    if (s.share && (s.invite || s.media > 0 || s.cards > 0)) {
        out.push('- 他在分享图/视频/卡片（不是求助）：先接住笑点或顺内容聊一句；别念链接、别复述摘要、别逐条点评。');
    }
    if (s.laughs >= 3 || (s.laughs >= 2 && s.media >= 1)) {
        out.push('- 群里在集体笑/起哄：跟着玩一句就收；别抢话、别解释梗、别把气氛讲没；别补刀、别升级成羞辱。');
    }
    else if (s.meme && s.laughs >= 1) {
        out.push('- 他抛了个梗：能接就接一句，接不住就笑一下，别硬解释。');
    }
    return out;
}
