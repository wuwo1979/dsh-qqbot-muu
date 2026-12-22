import { inferMediaKind } from './media-kind.js';
/** 单轮累计注入预算(字符), 防爆上下文 */
const BUDGET_CHARS = 1500;
/** 原写死读图提示(内置兜底规则: 用户未配任何 enabled 的 hasImage 规则时自动追加) */
const LEGACY_IMAGE_RULE = {
    id: 'builtin-image',
    enabled: true,
    conditions: {
        hasImage: true,
        hasLink: false,
        contentRegex: '',
        contentKeywords: [],
        matchScope: 'any',
    },
    // ⚠️ 2026-09-13 改文案: 图片给的是**本地路径**(下载没成功时才回退成 QQ 链接) ——
    //    所以别说死"URL"或"路径", 统一说"地址(本地路径或链接)", 两种都能覆盖。
    // ⚠️ 2026-12-17 再改: 原文让人去调 modlens_read_image / analyze_image，全仓库根本没有这两个工具注册，
    //    模型拿到图等于拿到一串路径 → 只能瞎猜（12/16「围巾红彤彤的」就是这么来的）。
    //    现在真看图由 extensions/inbound/00-vision.mjs 用本机 ollama 做完并塞成 [看见] 块，
    //    这里只负责告诉模型「有图、描述在哪、别复述路径」。
    prompt: '上方消息带图片，图的实际内容已用 [看见]…[/看见] 给出（看不清时那里也会写明）。直接按看到的回话，别复述图片地址、别猜。',
};
/** 消息是否含附件图片。
 *  ⚠️ 2026-09-10 根因修复（主人实测：自定义小提醒配了「消息里带图片」却**永不触发**）：
 *     QQ 群聊里图片附件的 `content_type` 实测是 `'file'`（不是 `image/jpeg`），
 *     原判定要求 content_type 含 'image' 或 URL 带图片扩展名 —— 两条都不成立 → hasImage=false
 *     → 规则不命中；又因"存在启用的 hasImage 规则"而不追加内置兜底 → 读图提示彻底消失。
 *     现统一走 inbound 同款 `inferMediaKind()`（单一真源），不再各写一份判定。 */
function hasImage(msg) {
    return (msg.attachments ?? []).some(a => !!a.url && inferMediaKind(a) === 'image');
}
/** 消息正文是否含 http(s) 链接 */
function hasLink(text) {
    return /https?:\/\/|www\./i.test(text);
}
/** 单条规则命中判定(正则编译失败降级 false) */
function matchRule(rule, text, msg, logger) {
    const c = rule.conditions;
    const parts = [];
    if (c.hasImage)
        parts.push(hasImage(msg));
    if (c.hasLink)
        parts.push(hasLink(text));
    if (c.contentRegex) {
        try {
            parts.push(new RegExp(c.contentRegex, 'i').test(text));
        }
        catch (err) {
            logger?.warn?.(`[inject-rules] 正则编译失败 rule=${rule.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (c.contentKeywords.length > 0) {
        const tl = text.toLowerCase();
        parts.push(c.contentKeywords.some(k => k && tl.includes(k.toLowerCase())));
    }
    if (parts.length === 0)
        return false; // 无条件=永不触发
    return c.matchScope === 'all' ? parts.every(Boolean) : parts.some(Boolean);
}
/**
 * 对组装好的 agentBody 应用全部启用的注入规则, 返回新 body。
 * 规则数组里没有任何 enabled 的 hasImage 规则时, 自动追加内置读图兜底(默认行为与旧版一致)。
 */
export function applyInjectRules(body, msg, rules, logger, imageHintAuto = true) {
    const text = (msg.content ?? '') || '';
    const enabled = (rules ?? []).filter(r => r.enabled);
    const hasUserImageRule = enabled.some(r => r.conditions.hasImage);
    const active = hasUserImageRule || !imageHintAuto ? enabled : [...enabled, LEGACY_IMAGE_RULE];
    let budget = BUDGET_CHARS;
    let out = body;
    for (const rule of active) {
        if (budget <= 0) {
            logger?.warn?.('[inject-rules] 预算耗尽, 停止注入');
            break;
        }
        if (!matchRule(rule, text, msg, logger))
            continue;
        const inj = `[系统提示] ${rule.prompt}`;
        out += `\n\n${inj}`;
        budget -= inj.length;
    }
    return out;
}
//# sourceMappingURL=inject-rules.js.map