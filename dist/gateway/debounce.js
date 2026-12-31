import { workIntent } from '../features/work-intent.js';
import { stripInjectedBlocks as plainWorkText } from '../features/msg-history.js';
import {budget,prepFull,releaseTurn,cancelActiveTurn} from '../features/resource-budget.js';
import { isChangeOfMind, isRecallCue, shouldRestrainGroupReply } from '../features/conversation-control.js';
import { invalidateFeedContext } from '../features/chat-feed-context.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { dataRootOf } from './data-root.js';
import { handleInbound, compactQueuedMessage } from '../transport/inbound.js';
import { formatSenderName } from '../shared/sender-label.js';
import { getHistoryStore, historyGroupKey, clearGroupHistory } from '../features/history-store.js';
import { lookupImagePath } from '../features/image-path-cache.js';
import { analyzeBatch, buildBatchHint } from '../features/meme-signals.js';
import { pendingQueueSize } from '../features/queued-followup.js';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerIntent, recordIntentState, traceIdFor } from '../features/intent-delivery.js';
import { recordProcessing } from '../features/ha-inbox.js';
const DEFAULTS = {
    enabled: true,
    silenceSec: 3,
    maxMsgs: 10,
    mentionDelayed: true,
    busySendMode: 'queue',
};
/**
 * 「回合忙」最多等多久（ms）—— 超时强制放行。
 *
 * 3 分钟：正常回合（哪怕连着调十几个工具、跑长命令）都够；超过基本可以认定是异常卡死。
 * ⚠️ 这条兜底的意义不在"性能"，而在**可用性**：宁可偶尔让两条消息挤进同一个回合，
 *    也不能让一个卡住的回合把整个会话的消息通道永久堵住。
 */
// ★ P2(2026-10-22): 原来写死 3 分钟。turnActive 只在 turn/end 复位（outbound.js:312），
//   回合异常结束时可能永不复位 ⇒ 该会话消息被堵到超时才放行（"她明明闲着却不回，
//   几分钟后一次性回一大堆"）。压到 45 秒；超时只是"再试一次"，真在跑的长回合会重新计时。
//   可用环境变量 QQBOT_BUSY_MAX_WAIT_MS 临时覆盖（毫秒）。
const BUSY_MAX_WAIT_MS = (() => {
    const raw = Number(process.env.QQBOT_BUSY_MAX_WAIT_MS);
    if (Number.isFinite(raw) && raw >= 5_000 && raw <= 600_000)
        return Math.floor(raw);
    return 45_000;
})();
/**
 * 探测 agent 是否真的空闲：true=空闲 / false=还在跑 / null=没有 whenIdle 能力（无法判断）。
 * 用于「turnActive 卡住」的自愈，避免把消息硬塞进一个其实已结束的回合（→ 双回复）。
 */
function probeAgentIdle(agent, waitMs) {
    if (typeof agent?.whenIdle !== 'function')
        return Promise.resolve(null);
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(1, waitMs));
        timer.unref?.();
    });
    const idle = Promise.resolve()
        .then(() => agent.whenIdle())
        .then(result => result !== false)
        .catch(() => false);
    return Promise.race([idle, timeout]).finally(() => {
        if (timer)
            clearTimeout(timer);
    });
}
/**
 * 批次派发台账（2026-12-13）：窗口里的 messageId 派发过就记住，TTL 10 分钟。
 *
 * 解决的是「同一条消息从别的路径又进了一次窗口」：inbound-dedupe 只在链最早处按 id/指纹拦，
 * 但重启后落盘窗口过期、或扩展改写过的帧，仍可能再进来一次。这里按 id 在**派发前**认领，
 * 重复 id 直接从窗口剔掉；一个窗口里全是旧消息时就不会再开一个回合。
 */
const DISPATCHED_ID_TTL_MS = 10 * 60 * 1000;
const dispatchedIds = new Map();
/**
 * 派发去重键必须带账号/会话/通道命名空间：不同 Bot 账号复用同一 messageId 不能互相吞掉；
 * 同账号、同会话、同 messageId 仍然按 TTL 防重。
 */
export function debounceDispatchKey(appId, scope, peerId, id) {
    const mid = String(id ?? '').trim();
    if (!mid) return '';
    return JSON.stringify([String(appId ?? ''), String(scope ?? ''), String(peerId ?? ''), mid]);
}
function isDispatchedKey(key) {
    if (!key) return false;
    const ts = dispatchedIds.get(key);
    if (typeof ts !== 'number')
        return false;
    if (Date.now() - ts >= DISPATCHED_ID_TTL_MS) {
        dispatchedIds.delete(key);
        return false;
    }
    return true;
}
function claimDispatchedKeys(keys) {
    const now = Date.now();
    for (const key of keys) {
        if (key)
            dispatchedIds.set(String(key), now);
    }
    if (dispatchedIds.size > 5000) {
        for (const [k, ts] of dispatchedIds) {
            if (now - ts >= DISPATCHED_ID_TTL_MS)
                dispatchedIds.delete(k);
            if (dispatchedIds.size <= 4000)
                break;
        }
    }
}
function releaseDispatchedKeys(keys) {
    for (const key of keys) {
        if (key)
            dispatchedIds.delete(String(key));
    }
}
/** 测试隔离用：清空模块级派发去重表。 */
export function resetDebounceDispatchedForTest() {
    dispatchedIds.clear();
}
/** 解析消息服务器时间戳(ISO 字符串或 ms 数字; 解析失败回落"到达时刻"兜底) */
function msgTs(msg) {
    const raw = msg.timestamp;
    const n = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    return Number.isFinite(n) ? n : Date.now();
}
function num(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
}
/**
 * 把「store 群历史」与「当前窗口条目」合并去重、按服务器时间序排好。
 *
 * ⚠️ 这里是"到底算不算被 @ 了"的**最终裁定点**（2026-10-12 为此单独抽成可单测的纯函数）：
 *   · store 条目上的 `mentioned` 是链上**第 4 步**（media-history，在 mentionGate **之前**）
 *     按**平台原始信号**写进去的；
 *   · 窗口条目上的 `wasMentioned` 是**晚于 mentionGate**（可能已被用户入站扩展改写）的判定。
 * 后者才是最终判定 ⇒ 命中同一条时**以窗口条目为准**。
 *
 * 反面教训（原实现 `if (e.wasMentioned) hit.wasMentioned = true;`，**只升不降**）：
 *   入站扩展把 `ctx.state.mention.wasMentioned` 压成 false 也没用 —— 会被 store 的
 *   `mentioned:true` 顶回来 ⇒ 静默 X 秒后照样强制唤醒；该条还会带着 mentioned 进历史行，
 *   被 inbound 的聚合加权聚成 `aggMentioned=true`。即"看起来拦住了，其实是假动作"。
 * 真 @ 时两个来源同源同值（都是平台信号）⇒ 改成"以窗口为准"没有任何回归。
 */
export function mergeWindowWithStore(storeHist, entries) {
    const merged = storeHist.map(h => ({
        messageId: h.messageId,
        ts: h.timestamp || 0,
        content: h.content,
        senderId: h.senderId,
        senderName: h.senderName,
        ...(h.bot ? { bot: true } : {}),
        // 2026-09-15 修: store 条目上的[@过bot]标记要接过来(media-history 写入的 mentioned),
        //   否则只有[当前还在窗口里]的那条能靠 entries 循环补上, store 来源的会丢。
        wasMentioned: h.mentioned === true,
    }));
    for (const e of entries) {
        const id = String(e.msg.messageId ?? '');
        // ⚠️ 空 messageId(合成消息, 如 /资源 求助)不参与去重 —— 否则同一窗口里的第二条会被当"重复"吞掉
        const hit = id ? merged.find(m => m.messageId === id) : undefined;
        if (hit) {
            // ★ 2026-10-12 修（入站扩展点配套的真 bug）：**以窗口条目为准**，不能只升不降。
            //   窗口条目 = 链上实时判定（mentionGate 之后、可能已被 .qqbot-extensions/inbound/*.mjs 改写）；
            //   store 条目 = 链第 4 步的原始平台信号。分歧只可能出现在"被入站扩展压掉 @ 判定"的那种。
            if (e.msg.senderId && hit.senderId !== e.msg.senderId) {
                hit.senderId = e.msg.senderId;
                hit.senderName = e.msg.senderName;
                hit.content = e.msg.content;
                hit.bot = false;
            } else if (e.msg.senderName) hit.senderName = e.msg.senderName;
            hit.wasMentioned = e.wasMentioned === true;
            // 2026-12-23: 其它机器人的标记以窗口里的实时消息为准；为真时一直带着。
            hit.bot = e.msg?.senderIsBot === true || hit.bot === true;
            // ⚠️ 2026-09-10 去重(主人实测: "图片链接重复两次, 那不是又回原来的长上下文咯?"):
            //   store 条目只带 foldMedia 折叠文本(`[图片: url]` / `[语音: url]`), **窗口条目才带
            //   原始 content + attachments**。命中时若不给 hit 补 msg, current 就会取 store 版本,
            //   于是附件 URL 在上下文里出现两次: 折叠文本一次 + Layer4 的 `- Image: 名 → url` 一次。
            //   补上后: current 走 cur.msg(原始 content, 附件交给 Layer4 描述), history 仍用折叠文本。
            if (!hit.msg)
                hit.msg = e.msg;
        }
        else {
            merged.push({
                messageId: id, ts: e.ts, msg: e.msg, wasMentioned: e.wasMentioned,
                // 从 msg 提上来: 合成消息(如 /资源 求助)的 senderName 只在 msg 里, 不带上历史行会渲染成 []
                senderId: String(e.msg.senderId ?? ''), senderName: String(e.msg.senderName ?? ''),
                bot: e.msg.senderIsBot === true,
            });
        }
    }
    merged.sort((a, b) => a.ts - b.ts);
    return merged;
}
/** 现读设置(live 热更): 回合中消息策略。缺省/未知值一律当 queue(排队=现状, 最安全) */
function busySendModeOf(config) {
    const raw = config.behavior?.debounce?.busySendMode;
    return raw === 'interject' ? 'interject' : 'queue';
}
/**
 * 插话提示 —— ★ 2026-10-10 主人定：**不再显示任何提示**（插话只注入群友消息本身）。
 *
 * 演变史（供以后想改回时参考）：
 *   · 2026-10-07 主人定"每句都提示"（原话："还是每句都提示(插话, 不要轻易改变当前任务)"）；实为
 *     `'[插话] 你思考/输出期间群友新发的消息(非对你的回应): 先做完当前任务, 再按需回应。'`；
 *   · 2026-10-09 追加"同回合第二次以后继续缩短省 token"（三级递减）；
 *   · 2026-10-10 主人定**全部去掉** —— 这些提示本身也要进上下文、白占 token，而"先做完当前任务"
 *     这层语义模型本来就知道（配合 `reply_gate` 一起用更没必要）。
 *
 * ⚠️ 结构保留：想恢复提示，只要把对应的句子填回 INTERJECT_NOTES 即可（空数组 = 不带任何前缀）。
 */
const INTERJECT_NOTES = [
    '[插话] 你思考/输出期间群友新发的消息(非对你的回应): 先做完当前任务, 再按需回应。',
    '[插话] 又有群友新消息(非对你的回应): 先做完当前任务。',
    '[插话] 又有新消息(非对你的回应)。',
];
/**
 * 「本回合是被意外中止的」标记（2026-10-10 主人定）。
 *
 * 背景：插话前缀（"[插话]…先做完当前任务"）只在**回合确实还在跑**时才有意义。
 * 但"停止生成"、闸门 self-cancel、崩溃恢复这些路径收尾后，宿主那边这一步是 aborted/interrupted，
 * 而会话记录的 `turnActive` 未必立刻翻掉 ⇒ 之后插进来的消息会被**误标**成"[插话]"，
 * 面板上就冒出一串"[插话] 又有群友新消息…"（主人实测）。
 * ⇒ 由 session-manager 在收到 aborted/interrupted 决策时打点；TTL 内这类消息**不带任何前缀**。
 *   （正常跑着的回合：照旧带前缀，行为不变。）
 */
const ABORTED_TTL_MS = 5 * 60 * 1000;
const abortedAt = new Map();
export function markTurnAborted(sessionId) {
    try {
        const k = String(sessionId || '');
        if (k)
            abortedAt.set(k, Date.now());
    }
    catch { /* ignore */ }
}
function turnAbortedRecently(sessionId) {
    const k = String(sessionId || '');
    if (!k)
        return false;
    const t = abortedAt.get(k);
    if (!t)
        return false;
    if (Date.now() - t > ABORTED_TTL_MS) {
        abortedAt.delete(k);
        return false;
    }
    return true;
}
/** 按"本回合已插话次数"取提示；**该会话刚被中止** ⇒ 返回空串（那批消息不是"插话"） */
function interjectNoteFor(seq, sessionId) {
    if (turnAbortedRecently(sessionId))
        return '';
    const i = Math.min(Math.max(0, Math.floor(Number(seq) || 0)), INTERJECT_NOTES.length - 1);
    return INTERJECT_NOTES[i] ?? INTERJECT_NOTES[0];
}
function shortSender(v) {
    const s = String(v ?? '').trim();
    if (!s)
        return '群友';
    return s.length > 8 ? '…' + s.slice(-6) : s;
}
/** 从中间件处理结果里取语音转写(插话走纯文本通道, 语音必须转成字才看得到) */
function voiceTextOf(processed) {
    if (!Array.isArray(processed))
        return '';
    const parts = [];
    for (const pa of processed) {
        const o = pa;
        if (String(o?.type ?? '') === 'voice' && typeof o.voiceText === 'string' && o.voiceText.trim()) {
            parts.push(o.voiceText.trim());
        }
    }
    return parts.join(' / ');
}
/** 附件摘要: 图片优先给本地路径(收藏中间件已落盘, 省 token 且 AI 能直接读盘) */
function attachmentNote(atts, processed) {
    if (!Array.isArray(atts) || atts.length === 0)
        return '';
    const out = [];
    for (const raw of atts) {
        // ★★ 2026-10-15 修：**真实字段是 `content_type`（snake_case）** ★★
        //   证据：`src/types.ts` 的 `RawAttachment`（注释明写"snake_case 字段，来自 QQ 网关
        //   C2C_MESSAGE_CREATE"）字段为 `content_type` / `filename` / `url` / `asr_refer_text`。
        //   这里原来只读 `a.type` ⇒ 恒为空串 ⇒ 所有分支都进不去 ⇒ 插话正文只剩 "(无文字内容)"，
        //   群里发的图/文件在插话模式下**完全看不到链接**（主人实测踩到）。
        //   三种命名都读（content_type / contentType / type），向后兼容。
        const a = raw;
        const t = String(a?.content_type ?? a?.contentType ?? a?.type ?? '');
        const url = String(a?.url ?? '');
        if (t.includes('image')) {
            const local = url ? lookupImagePath(url) : undefined;
            out.push(`[图片: ${local ?? (url || '（无链接）')}]`);
        }
        else if (t === 'voice' || t.includes('audio')) {
            const vt = voiceTextOf(processed);
            out.push(vt ? `[语音] ${vt}` : '[语音]');
        }
        else if (t.includes('video')) {
            // ★ 原来只有 "[视频]"、丢了链接 ⇒ 补上
            out.push(url ? `[视频: ${url}]` : '[视频]');
        }
        else if (t.includes('file') || t.includes('application') || t.includes('zip') || t.includes('octet')) {
            // ★ 原来只有文件名、丢了链接 ⇒ 补上（群友发压缩包时最关键）
            out.push(`[文件: ${String(a?.filename ?? '') || '未知'}${url ? ' ' + url : ''}]`);
        }
        else if (t) {
            // 兜底：认不出的类型也把原始类型 + 链接带出去，别再静默丢
            out.push(`[附件(${t}): ${String(a?.filename ?? '') || ''}${url ? ' ' + url : ''}]`.replace(/\s+/g, ' '));
        }
    }
    return out.join(' ');
}
/** 把窗口这批消息拼成一条插话文本(带发送者标签; 当时 @ 过她的补 (@you), 与正常派发同款事实标注) */
function buildInterjectText(entries, note) {
    const lines = [];
    for (const e of entries) {
        const m = e.msg;
        const atts = attachmentNote(m.attachments, e.processed);
        const body = [String(m.content ?? '').trim(), atts].filter(Boolean).join(' ') || '(无文字内容)';
        lines.push(`[${formatSenderName(shortSender(m.senderName ?? m.senderId), m.senderIsBot === true)}] ${body}${e.wasMentioned ? ' (@you)' : ''}`);
    }
    if (lines.length === 0)
        return '';
    return `${note}\n${lines.join('\n')}`;
}
/**
 * 插话注入: agent.inject = dsh 底层 `send(msg,'next-step',wakeup:false)`
 * (不唤醒、不拆 tool_calls → 宿主在下个 step 组包时带上, 她本轮就读到了)。
 * @returns true=已插进去(调用方清窗口); false=没有注入能力 / 注入抛错(调用方回落原排队逻辑, 消息不丢)
 */
function interjectBatch(rec, entries, logger) {
    const a = rec.agent;
    if (!a || typeof a.inject !== 'function')
        return false;
    // 逐次缩短提示(2026-10-09): 本回合第 n 次插话就用第 n 档; 注入成功后才 +1（失败回落排队，不算插过）
    const seq = Number(rec.interjectSeq) || 0;
    const text = buildInterjectText(entries, interjectNoteFor(seq, rec.sessionId));
    if (!text)
        return false;
    try {
        a.inject(createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
        }));
        rec.interjectSeq = seq + 1;
        return true;
    }
    catch (err) {
        logger.warn?.(`[debounce] 插话注入失败(回落排队): ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}
const INJECTORS = [];
export function injectSynthetic(scope, peerId, text, opts, owner) {
    for (const fn of INJECTORS) {
        try {
            if (fn(scope, peerId, text, opts, owner))
                return true;
        }
        catch { /* 单个实例失败不影响其它 */ }
    }
    return false;
}

/** 同账号/同会话/同一请求者且带明确连续补充（纠正/取消/引用前条）证据才合并；其余独立派发。 */
function partitionMergeGroups(entries, w) {
    const cue = /(?:^|[，,。！!？?s])(?:改成|改为|换成|更正|纠正|我是说|说错了|补充一下|补充|还有一点|取消|算了|不对|不是)/;
    const groups = [];
    for (const e of entries) {
        const last = groups[groups.length - 1];
        let merge = false;
        if (last && last.length) {
            const prev = last[last.length - 1];
            const prevSender = String(prev?.msg?.senderId ?? '');
            const sameSender = prevSender !== '' && prevSender === String(e?.msg?.senderId ?? '');
            if (sameSender) {
                const mid = String(e?.msg?.messageId ?? '');
                const q = mid && w.quoteByMsg ? w.quoteByMsg.get(mid) : undefined;
                const qid = String(q?.msgId ?? q?.messageId ?? q?.id ?? '');
                const quotedEarlier = !!qid && last.some(x => String(x?.msg?.messageId ?? '') === qid);
                merge = quotedEarlier || cue.test(String(e?.msg?.content ?? '').trim());
            }
        }
        if (merge) last.push(e); else groups.push([e]);
    }
    return groups;
}
/** 单并发下等当前会话回合与待发队列清空，再派发下一组，避免把独立请求压进待发队列造成过载或错归属。 */
async function waitSessionIdle(manager, kind, peerId, maxMs) {
    if (!peerId || !manager?.findByPeer) return;
    const deadline = Date.now() + Math.max(0, maxMs);
    for (;;) {
        let rec;
        try { rec = manager.findByPeer(kind === 'group' ? 'group' : 'c2c', peerId); } catch { return; }
        if (!rec) return;
        const key = rec.queuedFollowupKey || rec.sessionId || rec.sessionKey;
        const pending = key ? pendingQueueSize(key) : 0;
        if (rec.turnActive !== true && pending === 0) return;
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => { const t = setTimeout(resolve, 5); t.unref?.(); });
    }
}
export function debounceLayer(config, manager, logger, cooldownAt) {
    const windows = new Map();
    // 本进程内多 Bot（不同 appId/实例）可能收到相同的 messageId；派发台账必须按实例隔离。
    const dispatchScope = String(config?.appId ?? config?.settingsNs ?? '').trim();
    /** 本实例显式结果台账（过载/重复等），供调用方/测试核对；有界，避免诊断本身无限增长。 */
    const outcomes = [];
    const MAX_OUTCOMES = 1000;
    const windowKey = (scope, peerId) => JSON.stringify([String(config.appId ?? ''), String(scope ?? ''), String(peerId ?? '')]);
    function recordOverload(msg, scope, peerId, reason, extra = {}) {
        const messageId = String(msg?.messageId ?? '');
        const dataRoot = (() => { try { return dataRootOf(config); } catch { return undefined; } })();
        const traceId = String(msg?.traceId || extra.traceId || traceIdFor({ appId: config.appId, scope, peerId, msgId: messageId, traceId: extra.traceId }));
        const outcome = {
            status: 'overloaded', reason, at: Date.now(),
            appId: String(config.appId ?? ''), scope: String(scope ?? ''), targetId: String(peerId ?? ''),
            messageId, requester: String(msg?.senderId ?? ''), traceId,
            ...(extra.retained === undefined ? {} : { retained: extra.retained }),
        };
        outcomes.push(outcome);
        if (outcomes.length > MAX_OUTCOMES)
            outcomes.splice(0, outcomes.length - MAX_OUTCOMES);
        try {
            if (typeof config.behavior?.debounce?.onOverload === 'function')
                config.behavior.debounce.onOverload(outcome);
        }
        catch { /* 回调失败不影响过载记录 */ }
        try {
            logger.warn?.(`[debounce] 显式过载 reason=${reason} scope=${scope} peer=${peerId} traceId=${traceId} msgId=${messageId || '(无)'}`);
        }
        catch { /* ignore */ }
        if (messageId && dataRoot) {
            try { recordProcessing(dataRoot, config.appId, { scope, targetId: peerId }, [messageId], 'overloaded', logger); } catch { /* ignore */ }
            try { recordIntentState({ dataRoot, appId: config.appId, scope, peerId, ids: [messageId], state: 'overloaded', reason, traceId }); } catch { /* ignore */ }
        }
        return outcome;
    }
    function recordDuplicate(msg, scope, peerId, reason, traceId) {
        const outcome = {
            status: 'duplicate', reason, at: Date.now(),
            appId: String(config.appId ?? ''), scope: String(scope ?? ''), targetId: String(peerId ?? ''),
            messageId: String(msg?.messageId ?? ''), requester: String(msg?.senderId ?? ''),
            traceId: String(traceId || msg?.traceId || ''),
        };
        outcomes.push(outcome);
        if (outcomes.length > MAX_OUTCOMES)
            outcomes.splice(0, outcomes.length - MAX_OUTCOMES);
        return outcome;
    }
    /** 调序调试日志(排查官方帧序用): 默认**关闭** —— 需要时设环境变量 `DSH_QQBOT_DEBOUNCE_DBG=1` 才写
     *  → {dataRoot}/.qqbot/debounce-dbg.log。(2026-09-12: 该文件曾涨到 3.8MB, 改用开关按需开) */
    const dbgOn = !!process.env.DSH_QQBOT_DEBOUNCE_DBG && process.env.DSH_QQBOT_DEBOUNCE_DBG !== '0';
    const dbgFile = join(dataRootOf(config), '.qqbot', 'debounce-dbg.log');
    function dbg(line) {
        if (!dbgOn)
            return;
        try {
            appendFileSync(dbgFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
        }
        catch { /* ignore */ }
    }
    const cfg = () => {
        const d = config.behavior?.debounce;
        return d ?? DEFAULTS;
    };
    function hasMediaEntry(m) {
    try {
        const c = String(m?.content ?? '').trim();
        // 图片/语音/视频/文件：要么内容是空的（只带附件），要么带 [图片] 之类的占位
        if (!c) return true;
        if (/\[(图片|语音|视频|文件|image|voice|video|file)\]/i.test(c)) return true;
        const a = m?.attachments;
        if (Array.isArray(a) && a.length > 0) return true;
        const t = Number(m?.msgType ?? 0);
        if (t && t !== 0) return true;
    } catch { /* ignore */ }
    return false;
}
function clearTimer(w) {
        if (w.timer) {
            clearTimeout(w.timer);
            w.timer = null;
        }
    }
    /**
     * 单飞闸：同一窗口永远只允许一个 flush 在跑。
     *
     * 真 bug（2026-12-13）：flush 由**两个来源**触发 —— 静默计时器到期、以及 `entries.length >= maxMsgs`
     * 时的 `void flush()`。两边可能在同一个 tick 里都进来（timer 刚到期 + 新消息刚好攒满），
     * 而 flush 在 `windows.delete(key)` 之前没有任何 await ⇒ 两次都读到非空 entries，
     * 各自 `handleInbound` 一次 → **同一批消息回两遍**。
     * 用入口同步置位的 inflight 旗子拦住第二个；defer 路径（回合忙/群冷却）退出时 finally 会复位。
     */
    async function flush(key, w) {
        if (w.inflight)
            return;
        w.inflight = true;
        try {
            await flushInner(key, w);
        }
        finally {
            w.inflight = false;
        }
    }
    /** 尝试派发一批(窗口内全部消息 → AI 一次综合回复)。
     *  群普通(无@)受 60s 冷却约束: 未过冷却 → 窗口保留、重排计时器, 冷却结束再整批按时间序派发。
     *  @ 消息(窗口含@)/私聊: 随时派发。 */
    async function flushInner(key, w) {
        const pre = w.entries;
        if (pre.length === 0) {
            clearTimer(w);
            if (windows.get(key) === w)
                windows.delete(key);
            return;
        }
        const f0 = pre[0];
        if (!f0) {
            clearTimer(w);
            if (windows.get(key) === w)
                windows.delete(key);
            return;
        }
        const fKind = String(f0.msg.kind ?? '');
        const hasMention = pre.some(e => e.wasMentioned);
        // ★ 2026-10-12：窗口里只要有一条被**入站扩展强制入站**（`ctx.forceWake()`），
        //   这一批就按"必须进站"处理 —— 下面是**群冷却等待**（"冷却到没到"那一步）不再拦它。
        //   注意：forceWake **不伪造 @**（不写 wasMentioned），所以 (@you) 标注、聚合加权都不受影响。
        const hasForceWake = pre.some(e => e.forceWake === true);
        // ── LLM 回合中聚合(2026-09-07 主人定, 2026-09-11 主人改): 我正在思考/输出时, 新消息全攒着,
        //    不派发不入站 —— 无时间限制, 必须等 turn/end(record.turnActive=false)后窗口才批量 flush;
        //    只受条数约束(窗口防御上限 + maxMsgs 攒满尝试派发)。──
        {
            const recPeer = fKind === 'group'
                ? String(f0.msg.groupOpenid ?? f0.msg.senderId ?? '')
                : String(f0.msg.senderId ?? '');
            if (recPeer) {
                const busyRec = manager.findByPeer(fKind === 'group' ? 'group' : 'c2c', recPeer);
                // queuedFollowupPending = 定时/群管/扩展的合并队列里还有待发消息：
                // 也算“忙”，先别开新回合（否则会和队列那条挤成两个回合）。
                const queuePending = busyRec?.queuedFollowupPending === true
                    && (busyRec.queuedFollowupKey
                        ? pendingQueueSize(busyRec.queuedFollowupKey) > 0
                        // 老标记没有 key（插件热重载前的状态）：按忙处理一轮，队列自己会把它清掉
                        : true);
                // 用户连续补充中改变主意/撤回：只取消同一请求者的在途旧回合，不误伤群内其他成员的任务。
                // 旧回合结束后窗口里的“等等/算了改成…”再按正常单飞链派发，避免旧任务和新任务都执行。
                if (busyRec?.turnActive && pre.some(e => isChangeOfMind(e.msg?.content) || isRecallCue(e.msg?.content))) {
                    const lastCue = [...pre].reverse().find(e => isChangeOfMind(e.msg?.content) || isRecallCue(e.msg?.content));
                    const cueSender = String(lastCue?.msg?.senderId ?? '');
                    const rt = busyRec.replyTarget || {};
                    const owners = [rt.requester, rt.senderId, ...(Array.isArray(rt.originals) ? rt.originals.map(o => o?.requester ?? o?.senderId) : [])]
                        .map(x => String(x ?? '')).filter(Boolean);
                    if (cueSender && owners.includes(cueSender)) {
                        try {
                            const lease = cancelActiveTurn(busyRec, logger);
                            if (!lease && typeof busyRec.agent?.cancel === 'function') busyRec.agent.cancel({ kind: 'user' }, { keepInbox: true });
                        } catch { /* 取消失败保留原回合，不强制释放许可 */ }
                        try {
                            invalidateFeedContext({
                                dataRoot: dataRootOf(config), account: String(config.appId ?? ''),
                                kind: fKind === 'group' ? 'group' : 'c2c', peer: recPeer,
                                senderId: cueSender, reason: 'user-change-mind',
                            });
                        } catch { /* ignore */ }
                        logger.info(`[debounce] 同请求者改主意/撤回 → 已请求取消在途旧回合 key=${key}`);
                    }
                }
                if (busyRec?.turnActive || queuePending) {
                    // ★★ 插话模式(2026-10-07 主人定, 设置项 behavior.debounce.busySendMode) ——
                    //   排队(默认/现状) vs 插话。插话 = 消息**照样先聚合**(静默秒数/条数上限都不变),
                    //   但不等这轮回合结束 —— 聚合好就经 agent.inject 塞进当前回合的**下一个轮次边界**
                    //   (宿主 send(msg,'next-step',wakeup:false): 不唤醒、不拆 tool_calls), 她本轮就能读到。
                    //   即宿主「繁忙时的发送行为 → 插话发送」的插件版。
                    //   ⚠️ 语义边界: 若她这一步是纯文字收尾(后面没有 step), 注入会留在队列里等下次唤醒才被消费,
                    //      效果等同排队 —— 这是宿主 inject 的固有语义, 不是 bug。
                    //   ⚠️ 插话是"即时补料"不是"派发回复": 不唤醒 ⇒ 不消耗群冷却, 也不在这里走冷却判断。
                    if (busySendModeOf(config) === 'interject') {
                        if (interjectBatch(busyRec, pre, logger)) {
                            clearTimer(w);
                            if (windows.get(key) === w)
                                windows.delete(key);
                            // 与正常派发同款: 清群历史缓存 —— 免得这批消息这轮插过、下轮又被当 [历史] 打包一遍
                            if (fKind === 'group') {
                                try {
                                    clearGroupHistory(config.appId, String(f0.msg.groupOpenid ?? f0.msg.senderId ?? ''));
                                }
                                catch { /* ignore */ }
                            }
                            logger.debug(`[debounce] 插话成功(回合中, 不等 turn/end) key=${key} n=${pre.length}`);
                            dbg(`flush 插话 inject(回合中) key=${key} n=${pre.length}`);
                            return; // 已插进当前回合, 窗口清空
                        }
                        dbg(`flush 插话不可用(无 inject 能力) → 回落排队 key=${key} n=${pre.length}`);
                    }
                    // 长工具任务可以跨越多个窗口，超时只检查空闲状态。
                    const since = w.busySince ?? (w.busySince = Date.now());
                    const waitedMs = Date.now() - since;
                    if (waitedMs < BUSY_MAX_WAIT_MS) {
                        w.turnDeferred = true; // 本次窗口因回合忙被 defer → 派发时带系统时间提示
                        clearTimer(w);
                        w.timer = setTimeout(() => void flush(key, w), 800); // 回合中: 800ms 后重查(等到回合结束或超时)
                        w.timer.unref?.();
                        dbg(`flush 回合忙 defer(等 turn/end, 已等 ${Math.round(waitedMs / 1000)}s) key=${key} n=${pre.length}`);
                        return; // 窗口保留, 不派发
                    }
                    // ★ 2026-12-13：超时先别急着强塞 —— 问一次 agent 是否真的还在跑。
                    //   turn/end 丢失时 turnActive 会一直 true，但 agent 其实早空闲了；
                    //   这时强塞进去只会被宿主再排一个回合 → 同一批消息被回第二遍。
                    const idleNow = await probeAgentIdle(busyRec.agent, 300);
                    if (idleNow === true) {
                        busyRec.turnActive = false;
                        releaseTurn(busyRec);
                        w.busySince = undefined;
                        logger.info(`[debounce] turnActive 卡住但 agent 已空闲（${Math.round(waitedMs / 1000)}s）→ 纠正标记并正常派发 key=${key} n=${pre.length}`);
                    }
                    else {
                        logger.warn(`[debounce] 宿主仍忙，保留窗口继续合并 n=${pre.length}`);
                        w.busySince = Date.now();
                        w.turnDeferred = true;
                        clearTimer(w);
                        w.timer = setTimeout(() => void flush(key, w), 800);
                        w.timer.unref?.();
                        return;
                    }
                    // 不 return —— 落到下面照常走冷却/派发链
                }
                else {
                    w.busySince = undefined; // 回合已结束 → 复位计时
                }
            }
        }
        if (fKind === 'group' && !hasMention && !hasForceWake && pre.every(e => shouldRestrainGroupReply({ text: e.msg?.content, mentioned: false, publicAutoReply: true, senderIsBot: e.msg?.senderIsBot === true }).restrain)) {
            // 群聊未指向机器人且仅为表情/短确认/结束语：不占用模型和群冷却，安静收起窗口。
            clearTimer(w);
            if (windows.get(key) === w) windows.delete(key);
            dbg(`flush 群聊克制收起(纯表情/短确认/结束语) key=${key} n=${pre.length}`);
            return;
        }
        if (fKind === 'group' && !hasMention && !hasForceWake) {
            // 群普通消息: 距上次普通派发不足 freeIntervalSec → 冷却中, 窗口保留继续攒
            // （★ 被入站扩展 forceWake 的批次不走这里：定义就是"跳过冷却到没到"）
            const gid = String(f0.msg.groupOpenid ?? f0.msg.senderId ?? '');
            const freeSec = Math.max(0, num(config.behavior?.freeIntervalSec, 0));
            if (gid && freeSec > 0) {
                const nowMs = Date.now();
                const lastAt = cooldownAt.get(gid) ?? 0;
                const passedMs = nowMs - lastAt;
                if (passedMs < freeSec * 1000) {
                    clearTimer(w);
                    const retryMs = Math.max(500, freeSec * 1000 - passedMs);
                    w.timer = setTimeout(() => void flush(key, w), retryMs);
                    w.timer.unref?.();
                    dbg(`flush 冷却中 defer ${Math.round(retryMs / 1000)}s key=${key} n=${pre.length}`);
                    return; // 窗口保留, 不派发
                }
            }
        }
        if (prepFull()) {
            clearTimer(w);
            w.timer = setTimeout(()=>void flush(key,w),1000);
            w.timer.unref?.();
            return;
        }
        clearTimer(w);
        if (windows.get(key) === w)
            windows.delete(key);
        // QQ 官方推送可能乱序: 派发前统一按服务器时间戳升序排(旧→新)
        let entries = [...w.entries];
        entries.sort((a, b) => a.ts - b.ts);
        const triggerPeer = entries.length
            ? String(entries[entries.length - 1].msg.kind === 'group'
                ? entries[entries.length - 1].msg.groupOpenid ?? entries[entries.length - 1].msg.senderId ?? ''
                : entries[entries.length - 1].msg.senderId ?? '')
            : '';
        // 剔掉本进程里已经派发过的消息（键带账号/会话/通道命名空间；不同账号同 ID 不互相吞）
        const dispatchKeyOfEntry = (e) => debounceDispatchKey(dispatchScope, String(e?.msg?.kind ?? ''), triggerPeer, e?.msg?.messageId);
        entries = entries.filter((e) => {
            const dk = dispatchKeyOfEntry(e);
            return !dk || !isDispatchedKey(dk);
        });
        if (entries.length === 0)
            return;
        // 触发消息形状(仅取 kind/gid 参考; 真正的 current 在群分支按时间序从 merged 里取)
        const trigger = entries[entries.length - 1];
        if (!trigger)
            return;
        const kind = String(trigger.msg.kind ?? '');
        // P0-A1：只合并有同一目标连续补充证据的条目；不同用户/独立请求分别派发，各自保留原消息归属。
        const groups = partitionMergeGroups(entries, w);
        const batchKeysAll = [...new Set(entries.map((e) => dispatchKeyOfEntry(e)).filter(Boolean))];
        claimDispatchedKeys(batchKeysAll);
        const recPeer = kind === 'group' ? String(trigger.msg.groupOpenid ?? trigger.msg.senderId ?? '') : String(trigger.msg.senderId ?? '');
        let storeHistCache;
        for (let gi = 0; gi < groups.length; gi++) {
            const gEntries = groups[gi];
            if (!gEntries.length)
                continue;
            if (gi > 0)
                await waitSessionIdle(manager, kind, recPeer, 15000);
            const gTrigger = gEntries[gEntries.length - 1];
            const gHasMention = gEntries.some(e => e.wasMentioned) || hasMention;
            const gHasForceWake = gEntries.some(e => e.forceWake === true) || hasForceWake;
            const gKeys = [...new Set(gEntries.map((e) => dispatchKeyOfEntry(e)).filter(Boolean))];
            try {
                const gMoodHint = (() => { try { return buildBatchHint(analyzeBatch(gEntries)); } catch { return ''; } })();
                const gOriginals = gEntries.map((e, i) => ({
                    msgId: String(e?.msg?.messageId ?? ''),
                    scope: String(kind === 'group' ? 'group' : 'c2c'),
                    targetId: String(kind === 'group' ? recPeer : String(e?.msg?.senderId ?? '')),
                    requester: String(e?.msg?.senderId ?? ''),
                    senderId: String(e?.msg?.senderId ?? ''),
                    senderName: String(e?.msg?.senderName ?? e?.msg?.senderId ?? ''),
                    wasMentioned: e?.wasMentioned === true,
                    ts: e?.ts,
                    traceId: String(e?.traceId || traceIdFor({ appId: config.appId, scope: kind, peerId: kind === 'group' ? recPeer : String(e?.msg?.senderId ?? ''), msgId: e?.msg?.messageId })),
                    role: i === gEntries.length - 1 ? 'current' : (kind === 'group' ? 'context' : 'merged'),
                })).filter(o => o.msgId);
                const gLastEntry = gEntries[gEntries.length - 1];
                const gLastMid = String(gLastEntry?.msg?.messageId ?? '');
                if (kind === 'group') {
                    const gid = recPeer;
                    if (!gid)
                        continue;
                    let storeHist = [];
                    try {
                        if (!storeHistCache)
                            storeHistCache = await getHistoryStore(config.appId).list(historyGroupKey(config.appId, gid), num(config.historyLimit, 20));
                        storeHist = storeHistCache || [];
                    }
                    catch (err) {
                        logger.warn?.(`[debounce] 拉群历史失败: ${err instanceof Error ? err.message : String(err)}`);
                    }
                    const merged = mergeWindowWithStore(storeHist, gEntries);
                    const cur = (gLastMid ? merged.find((m) => String(m.messageId) === gLastMid) : undefined) ?? merged[merged.length - 1];
                    if (!cur)
                        continue;
                    const hist = merged
                        .filter(m => m !== cur)
                        .map(m => {
                        const baseContent = m.content ?? String(m.msg?.content ?? '');
                        return {
                            senderId: m.senderId ?? '',
                            senderName: m.senderName,
                            content: m.wasMentioned ? `${baseContent} (@you)` : baseContent,
                            timestamp: m.ts,
                            messageId: m.messageId,
                            ...(m.me ? { me: true } : {}),
                            ...(m.bot ? { bot: true } : {}),
                            ...(m.wasMentioned ? { mentioned: true } : {}),
                        };
                    });
                    const curMsg = cur.msg ?? {
                        ...(gLastEntry ?? gTrigger).msg,
                        messageId: cur.messageId,
                        content: cur.content ?? '',
                        senderId: cur.senderId,
                        senderName: cur.senderName,
                        timestamp: new Date(cur.ts).toISOString(),
                    };
                    curMsg.senderIsBot = cur.bot === true || cur.msg?.senderIsBot === true;
                    curMsg.traceId = String(gLastEntry?.traceId || curMsg.traceId || traceIdFor({ appId: config.appId, scope: 'group', peerId: gid, msgId: curMsg.messageId }));
                    const state = { history: hist, aggregated: w.turnDeferred === true, qqOriginals: gOriginals, traceId: curMsg.traceId };
                    if (gMoodHint)
                        state.qqMoodHint = gMoodHint;
                    const curQuote = gLastMid && w.quoteByMsg ? w.quoteByMsg.get(gLastMid) : undefined;
                    if (curQuote)
                        state.quote = curQuote;
                    else if (w.quote)
                        state.quote = w.quote;
                    if (cur.wasMentioned)
                        state.mention = { wasMentioned: true };
                    else
                        state.batchDispatch = true;
                    if (gHasForceWake)
                        state.qqInboundForceWake = true;
                    if (!gHasMention) {
                        const prev = cooldownAt.get(gid);
                        cooldownAt.set(gid, Date.now());
                        state.qqCooldownRollback = {
                            prev,
                            restore: () => { if (prev === undefined)
                                cooldownAt.delete(gid);
                            else
                                cooldownAt.set(gid, prev); },
                        };
                    }
                    logger.debug(`[debounce] flush(group ${gid}) 窗口${gEntries.length}条/store${storeHist.length}条 → handleInbound`);
                    await handleInbound(curMsg, manager, config, logger, { ...state, resourceWindow: true });
                }
                else {
                    const textLines = gEntries
                        .map((e, i) => i ? compactQueuedMessage(String(e.msg.content ?? '')) : String(e.msg.content ?? '').trim())
                        .filter(Boolean);
                    const allAtts = [];
                    for (const e of gEntries) {
                        const a = e.msg.attachments;
                        if (Array.isArray(a) && a.length > 0)
                            allAtts.push(...a);
                    }
                    const base = (gLastEntry ?? gTrigger).msg;
                    const merged = {
                        ...base,
                        content: textLines.join('\n'),
                        attachments: allAtts.length > 0 ? allAtts : undefined,
                    };
                    merged.traceId = String(gLastEntry?.traceId || base.traceId || traceIdFor({ appId: config.appId, scope: 'c2c', peerId: String(base.senderId ?? ''), msgId: merged.messageId }));
                    logger.debug(`[debounce] flush(c2c ${String(base.senderId ?? '').slice(0, 8)}…) ${gEntries.length}条 → handleInbound`);
                    await handleInbound(merged, manager, config, logger, {
                        resourceWindow: true,
                        aggregated: w.turnDeferred === true,
                        qqOriginals: gOriginals,
                        traceId: merged.traceId,
                        ...(w.quote ? { quote: w.quote } : {}),
                        ...(gMoodHint ? { qqMoodHint: gMoodHint } : {}),
                        ...(gHasForceWake ? { qqInboundForceWake: true } : {}),
                    });
                }
            }
            catch (err) {
                releaseDispatchedKeys(gKeys);
                // A group history lookup can yield between the precheck and submission.
                if (err?.code === 'QQBOT_BUSY') {
                    const current = windows.get(key) || { entries: [], timer: null };
                    const combined = [...gEntries, ...(current.entries || [])];
                    const overflow = combined.length > 100 ? combined.slice(0, combined.length - 100) : [];
                    for (const dropped of overflow)
                        recordOverload(dropped.msg, kind, triggerPeer, 'busy-requeue-window-full', { traceId: dropped.traceId });
                    current.entries = combined.slice(-100);
                    current.quoteByMsg = new Map([...(w.quoteByMsg || []), ...(current.quoteByMsg || [])]);
                    const ids = new Set(current.entries.map(e => String(e.msg.messageId)));
                    for (const id of current.quoteByMsg.keys())
                        if (!ids.has(id))
                            current.quoteByMsg.delete(id);
                    windows.set(key, current);
                    clearTimer(current);
                    current.timer = setTimeout(() => void flush(key, current), 1000);
                    current.timer.unref?.();
                    return;
                }
                logger.error(`[debounce] flush 失败: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }
    // 注册"合成消息入窗"能力(2026-09-12): 与真人消息同一窗口, 自动参与聚合/冷却/回合忙 defer
    INJECTORS.push((scope, peerId, text, opts, owner) => {
        // ⚠️ 多实例同进程共享本模块(INJECTORS 是模块级) → **只接自己那实例的请求**,
        //    否则会把 A 实例的群消息塞进 B 实例的窗口 → 会话会建到 B 的**工作区**(2026-09-12 实测踩到)。
        if (owner !== undefined && owner !== manager)
            return false;
        const c = cfg();
        const silenceMs = Math.max(0, num(c.silenceSec, DEFAULTS.silenceSec)) * 1000;
        const key = windowKey(scope, peerId);
        const fake = {
            kind: scope,
            senderId: opts?.senderId || '', // 留空: 历史行渲染成 [资源助手] xxx, 不带难看的 (system)
            senderName: opts?.senderName || '资源助手',
            content: text,
            messageId: '',
            timestamp: new Date().toISOString(),
            groupOpenid: scope === 'group' ? peerId : undefined,
            msgType: 0,
        };
        if (c.enabled && silenceMs > 0) {
            // 聚合启用 → 塞进同一窗口(标 wasMentioned 以绕过"无@冷却"推迟, 保证这批能派发)
            let w = windows.get(key);
            if (!w) {
                if (windows.size>=budget.backlog*4) {
                    recordOverload(fake, scope, peerId, 'window-table-full');
                    return false;
                }
                w = { entries: [], timer: null };
                windows.set(key, w);
            }
            const ts = Date.now();
            if (w.entries.length >= 100) {
                // 显式过载，不静默丢弃窗口里已接收的消息。
                recordOverload(fake, scope, peerId, 'window-full');
                return false;
            }
            w.entries.push({ msg: fake, wasMentioned: opts?.wasMentioned !== false, ts, traceId: traceIdFor({ appId: config.appId, scope, peerId }) });
            clearTimer(w);
            w.timer = setTimeout(() => void flush(key, w), silenceMs);
            w.timer.unref?.();
            dbg(`inject ${key} n=${w.entries.length} text=${JSON.stringify(text.slice(0, 30))}`);
            logger.debug(`[debounce] 合成消息入窗 ${key}(窗口${w.entries.length}条): ${text.slice(0, 40)}`);
            return true;
        }
        // 聚合未启用 → 退化: 立即唤醒一轮(不再聚合)
        if (prepFull()) return false;
        void handleInbound(fake, manager, config, logger, { mention: { wasMentioned: true } })
            .catch(err=>logger.warn?.('[resource] 合成消息派发失败 '+String(err.code||'unknown')));
        logger.debug(`[debounce] 合成消息(聚合未启用) → handleInbound 立即唤醒: ${text.slice(0, 40)}`);
        return true;
    });
    const middleware = async (ctx, next) => {
        // 完全不思考(nothink, 2026-09-07 主人定): QQ 入站不唤醒 LLM, 但消息要照常进入上下文。
        // 这里直接交 handleInbound —— 它的 nothink 分支会把组装好的 user/message append 进会话
        // (不 followup 不唤醒), 下次 web/真人唤醒时 AI 看到完整记录。不走下方群冷却/派发链(防丢)。
        const outMode = config.outboundMode || 'adaptive';
        if (outMode === 'nothink') {
            const nm = ctx.message;
            const kind0 = String(nm.kind ?? '');
            const content0 = String(nm.content ?? '').trim();
            // 斜杠命令(/outmode 等)放行 → 走下方 slash 层(逃生通道: 主人可随时唤醒 nothink)
            if (content0.startsWith('/'))
                return next();
            if (kind0 === 'group' || kind0 === 'c2c') {
                try {
                    await handleInbound(nm, manager, config, logger, ctx.state);
                }
                catch (err) {
                    logger.error(`[nothink] handleInbound(append) 异常: ${err instanceof Error ? err.message : String(err)}`);
                }
                return; // 吞掉本消息(已 append 记录), 不触发任何回合
            }
            return next();
        }
        const c = cfg();
        if (!c.enabled)
            return next();
        const msg = ctx.message;
        const kind = String(msg.kind ?? '');
        if (kind !== 'group' && kind !== 'c2c')
            return next();
        // 斜杠命令不聚合: 保 /approve、/bot-stop、/help 等即时响应
        const content = String(msg.content ?? '').trim();
        if (content.startsWith('/'))
            return next();
        const wasMentioned = ctx.state?.mention?.wasMentioned === true;
        // Keep actionable requests out of multi-sender debounce windows. Downstream gates still apply.
        if ((kind === 'c2c' || wasMentioned) && workIntent(plainWorkText(content))) return next();
        // @ 可配置为不走延迟(秒回)
        if (wasMentioned && c.mentionDelayed === false)
            return next();
        const peerId = kind === 'group'
            ? (msg.groupOpenid ?? msg.senderId)
            : msg.senderId;
        if (!peerId)
            return next();
        const key = windowKey(kind, peerId);
        const silenceMs = Math.max(0, num(c.silenceSec, DEFAULTS.silenceSec)) * 1000;
        const maxMsgs = Math.max(1, Math.floor(num(c.maxMsgs, DEFAULTS.maxMsgs)));
        if (silenceMs <= 0)
            return next(); // 0=不停顿: 保持原链路立即派发
        let w = windows.get(key);
        if (!w) {
            if (windows.size>=budget.backlog*4) {
                logger.warn?.('[resource] 聚合窗口已满，交回 SDK 排队');
                return next();
            }
            w = { entries: [], timer: null };
            windows.set(key, w);
        }
        // 窗口满：显式过载拒绝本条新消息并留可核对结果；不静默丢旧消息，也不无限扩容。
        // （重复帧下面单独识别为 duplicate，不算过载。）
        const _preMid = String(msg.messageId ?? '');
        const _preTrace = String(ctx.state?.traceId || msg.traceId || traceIdFor({ appId: config.appId, scope: kind, peerId: String(peerId), msgId: _preMid }));
        if (_preMid && w.entries.some((e) => String(e.msg?.messageId ?? '') === _preMid)) {
            const dup = recordDuplicate(msg, kind, String(peerId), 'duplicate-in-window', _preTrace);
            if (ctx.state) ctx.state.qqDebounceOutcome = dup;
            dbg(`dup-in-window key=${key} id=${_preMid.slice(0, 14)}（忽略重复帧）`);
            return;
        }
        if (w.entries.length >= 100) {
            const outcome = recordOverload(msg, kind, String(peerId), 'window-full', { traceId: _preTrace });
            if (ctx.state) ctx.state.qqDebounceOutcome = outcome;
            try { ctx.stop?.('debounce-overloaded'); } catch { /* ignore */ }
            return; // 显式过载：不入窗、不调 next；结果记录在 outcomes/台账/HA
        }
        const ts = msgTs(msg);
        const arrivedAt = Date.now();
        // 到达日志: 记录"到达本中间件的时刻"+"服务器时间戳", 用于对比官方帧序与真实发送序
        dbg(`arrive key=${key} at=${arrivedAt} ts=${String(msg.timestamp ?? '')} parsedTs=${ts} id=${String(msg.messageId ?? '').slice(0, 14)} mention=${wasMentioned} content=${JSON.stringify(content.slice(0, 30))}`);
        // 只有"比窗口现有消息更新"的消息才算最近说话者继续开口 → 重置静默计时;
        // 乱序补到的旧消息(服务器时间更早)只入窗口, 不延长等待。
        let maxTs = 0;
        for (let i = 0; i < w.entries.length; i++) {
            const e = w.entries[i];
            if (e && e.ts > maxTs)
                maxTs = e.ts;
        }
        const isNewer = ts >= maxTs;
        // 窗口内同一条消息的重复帧已在上方按 messageId 识别（不再入窗，也不重置计时器）。
        const _mid = _preMid;
        w.entries.push({
            msg: { ...msg }, wasMentioned, ts, traceId: _preTrace,
            // 2026-10-07: 插话只有文本通道 → 把中间件处理结果(语音转写)一起存着, 拼插话文本时用
            processed: ctx.state?.processed,
            // ★ 2026-10-12: 入站扩展的 forceWake 必须**随条目**存下来（flush 时会新建 state，见 hasForceWake）
            forceWake: ctx.state?.qqInboundForceWake === true,
        });
        try {
            const dataRoot = dataRootOf(config);
            registerIntent({ dataRoot, appId: config.appId, scope: kind, peerId: String(peerId), msgId: _preMid, traceId: _preTrace, requester: String(msg.senderId ?? '') });
        }
        catch { /* 台账失败不影响入站 */ }
        // 2026-10-01: 把上游 quoteRef 解析好的引用存到窗口上（flush 时用）
        const _q = ctx.state.quote;
        if (_q) {
            w.quote = _q;
            // 2026-10-01: 同时按本条消息 id 绑一份 —— flush 时只认"当前这条"的引用
            const _mid = String(msg.messageId ?? '');
            if (_mid) {
                if (!w.quoteByMsg)
                    w.quoteByMsg = new Map();
                w.quoteByMsg.set(_mid, _q);
            }
        }
        dbg(`  win=${w.entries.length} new=${isNewer} order=[${w.entries.map(e => JSON.stringify(String(e.msg.content ?? '').slice(0, 16))).join(',')}]`);
        if (isNewer) {
            // 最近说话者(按服务器时间)刚又开口 → 重新等 ta 停口 silenceMs
            // 2026-11-20：窗口里有图片/语音/视频时等更久（默认 8s），避免"先说一句、再发图"被拆成两轮
            clearTimer(w);
            const mediaMs = Math.max(0, num(c.mediaSilenceSec, 8)) * 1000;
            const anyMedia = w.entries.some((e) => hasMediaEntry(e && e.msg));
            const waitMs = anyMedia && mediaMs > silenceMs ? mediaMs : silenceMs;
            w.timer = setTimeout(() => void flush(key, w), waitMs);
            w.timer.unref?.();
        }
        // 攒满上限立即发, 不等对方停
        if (w.entries.length >= maxMsgs) {
            void flush(key, w);
            return;
        }
        // 吞掉本消息(不调 next): 群消息已被链第4步 mediaHistoryBuffer 记录, 延迟到 flush 直连派发
    };
    middleware.getOutcomes = () => outcomes.slice();
    middleware.takeOutcomes = () => outcomes.splice(0);
    middleware.getWindowSizes = () => Object.fromEntries([...windows.entries()].map(([k, w]) => [k, w.entries.length]));
    middleware.getWindowOutcome = (ctx) => ctx?.state?.qqDebounceOutcome;
    return middleware;
}
//# sourceMappingURL=debounce.js.map
