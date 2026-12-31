import {recordProcessing} from '../features/ha-inbox.js';
import { queueFollowup as queueCorrection, flushQueuedFollowup, takeQueuedItems, restoreQueuedItems } from '../features/queued-followup.js';
import { workKey, correctEmptyTurn, observeWork, finishWork, interruptWork } from '../features/work-goals.js';
import {releaseTurn,cancelActiveTurn,retryCancelActiveTurn,quarantineStalledTurn,noteTurnProgress} from '../features/resource-budget.js';
import { maybeTrimByBudget, estimateAgentTokens } from '../features/contextless-trim.js';
import { OutboundBuffer, sendRichOutbound } from './outbound-buffer.js';
import { resolveMsgIndex } from './msg-index.js';
import { dataRootOf } from '../gateway/data-root.js';
import { reviewFinalCopy } from '../features/outbound-review.js';
import { mergedMessages, originalMessage, discardInbound, validDelivery, confirmBatch } from '../features/catchup.js';
import { recordSuccess, serviceRefOf } from '../features/model-recovery.js';
import { noteThinking } from '../features/thinking-log.js';
import { noteTurnSignals, extractInnerText, applyTurnAttitude } from '../features/four-source.js';
import { getLastSender } from '../features/attitude.js';
import { formatToolResult } from './tool-presenter.js';
import { disableStreamingWithExt } from '../features/runtime-tuning.js';
import { hasOutboundExtensions } from '../features/firstrun.js';
import { confirmPlatformDelivery, recordModelTurnEnd, recordSendUncertain, recordIntentState } from '../features/intent-delivery.js';
// 2026-11-25 任务 C：出站「去鱼味」后处理（削八股腔/客服腔/AI 腔，保护代码块与媒体标记）
import { softenOutbound } from '../features/style-layer.js';
// 2026-11-25 任务 D：出站精修（同条去重 / 标点收敛 / 会话口癖；默认关）
import { refineOutbound } from '../features/style-refine.js';
/**
 * `reply_gate` 的参数里是不是"判定静默"？
 *
 * 2026-09-14 主人报的现象：她调 `reply_gate{reply:false}` 决定吃瓜，
 *   紧接着又想"顺手把群友的喜好记一笔"（`people_memo`），
 *   但那批工具已经被闸门的 `agent.cancel` 连带中止了 → 聊天里刷出一串
 *   `❌ 工具 people_memo 执行失败 / Error: tool call aborted`。
 *
 * 那些 abort **不是故障，是有意行为**（关闸就是要停），不该当报错展示。
 * 所以这里只看参数、不解析结果 —— 闸门一关就把整个回合的工具展示全部静音。
 */
export function isGateSilence(rawArgs) {
    try {
        const a = JSON.parse(String(rawArgs ?? ''));
        return a?.reply === false;
    }
    catch {
        return false;
    }
}
import { parseEvent, extractTurnError, } from './events.js';
import { feedReasoning, endReasoningTurn } from '../features/reasoning-bus.js';
import { rewriteLocalMarkdownImages } from '../features/md-media-rewrite.js';
import { loadTurns, saveTurns, bumpTurns } from '../features/session-rotate.js';
import { classifyTurnFailure } from '../features/turn-error-kind.js';

// v21：真正上下文溢出的自动恢复预算（同一 dataRoot+会话 10 分钟内只自动换一次，避免单条超大输入循环建 SID）。
const OVERFLOW_ROTATE_BUDGET = new Map();
const OVERFLOW_ROTATE_BUDGET_MS = 10 * 60 * 1000;

// 仅给辅助情感分析保留首尾样本，发送正文和宿主历史不经过这里。
// Buffer 往返让截取的小片段脱离原始长字符串，避免 V8 切片把整个大对象留在内存。
function appendSample(previous, text) {
    if (!text) return previous;
    const half = 16384;
    if (previous.length + text.length + 1 <= 2*half)
        return previous ? previous + '\n' + text : text;
    const head = previous.length>=half ? previous.slice(0,half)
        : (previous + (previous ? '\n' : '') + text.slice(0,half)).slice(0,half);
    const tail = text.length>=half ? text.slice(-half) : (previous.slice(-half)+'\n'+text).slice(-half);
    return Buffer.from(head + tail).toString();
}

/** 不展示给用户的轮次错误码（底层传输/网络错误，对用户无意义，且常被重试兜住） */
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);
/** 适配主动: 同一入站消息(msg_id)最多被动回复条数(QQ 回复同一消息上限 ~4-5 条), 超出自动转主动 */
const ADAPTIVE_MAX_PASSIVE = 5;
/** 适配主动: 「最近收到消息」判据(距上次入站活动 N ms 内才算; 过期旧 msg_id 不再被动引用, 防引用失效丢消息) */
const ADAPTIVE_RECENT_MS = 5 * 60_000;
/**
 * 出站路由器：持有会话级状态，按事件类型分发到处理器
 */
class OutboundRouter {
    manager;
    bot;
    config;
    logger;
    toolsRegistry;
    buffers = new Map();
    /** agentId(sessionId) → 当前正在流的 attemptId（LLM 重试会换 attempt） */
    streamAttempt = new Map();
    /** 本回合是否产出过正文增量（turn/end 判断"有没有正文"用） */
    streamSawText = new Set();
    /**
     * 消费 `agent/assistant-stream` 的瞬态帧（2026-10-20 对齐上游 c8b9158）。
     * · attempt-start：新 attempt → 丢掉上一 attempt 已流出的内容（重试不该出第二条）
     * · text-delta：增量交给该会话的出站缓冲，走 StreamingWriter
     */
    routeStreamFrame(agentId, delta) {
        if (delta.kind === 'reasoning-delta') {
            feedReasoning(agentId, delta.text);
            const rec = this.manager?.findBySessionId?.(agentId);
            if (rec && delta.text)
                this.touchTurn(rec);
            return;
        }
        const buffer = this.buffers.get(agentId);
        if (!buffer)
            return; // 不是 QQ 会话 / 本回合还没建缓冲
        const cur = this.streamAttempt.get(agentId);
        if (delta.kind === 'attempt-start') {
            if (cur === delta.attemptId)
                return;
            this.streamAttempt.set(agentId, delta.attemptId);
            const maybeAbort = buffer.abort;
            if (typeof maybeAbort === 'function')
                maybeAbort.call(buffer);
            return;
        }
        if (cur !== undefined && cur !== delta.attemptId)
            return; // 旧 attempt 的尾帧丢弃
        const rec = this.manager?.findBySessionId?.(agentId);
        if (rec && delta.text)
            this.touchTurn(rec);
        this.streamSawText.add(agentId);
        if (delta.text)
            buffer.append(delta.text);
    }
    toolCalls = new Map();
    /** 适配主动状态: sessionKey → 当前入站 msg_id 及已被动回复条数 */
    adaptiveState = new Map();
    /** passive 收尾(2026-09-10 主人定 A 方案): **同一个 msg_id 下**已发出的正文块计数 + 最后一块文本。
     *  ⚠️ 必须按 msgId 分组: QQ 的被动回复 5 条上限是**按 msg_id 计**的, 群友中途发言会让
     *  record.replyTarget 换成新 msgId、配额随之重置 —— 那时后面的块本来就送得到, 不该再补发。 */
    turnBlocks = new Map();
    /** 详细主动(detail, 2026-09-11 主人加): sessionKey → 聚合中的工具调用提示 */
    toolNotices = new Map();
    /** 详细主动: 工具调用提示的聚合窗口(ms) —— 一个回合连着调 10 个工具也只推一条, 防刷屏 */
    static TOOL_NOTICE_WINDOW_MS = 1200;
    /** 详细主动: 单条工具提示最多列几个工具(其余折叠成"等 N 个") */
    static TOOL_NOTICE_MAX = 8;
    /**
     * 本回合工具调用参数里的**中文内心话**（sessionKey → 有界文本样本）。
     *
     * 2026-09-14 主人口径："**工具里的判断也是思考里的判断，没有给群友看到的都算是内心活动**"。
     * 用途：并入四源标量的"内心倾向"判定（有些实例没有 reasoning 块，但它 `reply_gate` 的
     * reason 里写着真实判断，白丢可惜）。assistant/message 用完即清，turn/end 兜底清。
     */
    innerToolText = new Map();
    /**
     * 本回合已被回复闸门静默的会话（sessionKey）。
     *   闸门一关 → `agent.cancel` 会连带中止本回合剩余的工具调用，
     *   那些 "aborted" 是**有意行为**，一律不展示（否则聊天里刷一串假报错）。
     */
    gateSilenced = new Set();
    /**
     * 回合级累积 —— 好感度**按回合结算**（2026-09-14 修）。
     *
     * 为什么不能在 `assistant/message` 里逐条算：
     *   · 一个回合常有两三步（step1 思考+调工具 → step2 思考+出正文），
     *     按步算会把同一份内心**重复加减**（实测 45 分钟里一个人就攒到 83 次"事件"）；
     *   · 中间步`replyText`是空的 → `replyChars = 0` 落进"又烦又冷(重罚)"分支，
     *     明明还没说话就先扣一笔。
     * 所以这里只**攒**（思考 / 工具中文 / 正文 / 这一轮在跟谁说话），
     * 到 `turn/end` 一次性交给 `applyTurnAttitude` 结算。
     */
    turnAcc = new Map();
    /**
     * 回合看门狗进度（sessionKey → 最后一次有进展的毫秒时间）。
     * 只在“没有进展”时判卡死：总时长再长，只要还在出字、出工具结果，或还有工具在跑，
     * 都属于正常长任务（例如出图/渲染视频），不能因为墙钟超过阈值就取消。
     */
    turnProgressAt = new Map();
    /** 正在运行的工具调用（sessionKey → Set<callId>）。工具在跑 ≠ 回合卡死。 */
    turnPendingTools = new Map();
    constructor(manager, bot, config, logger, toolsRegistry) {
        this.manager = manager;
        this.bot = bot;
        this.config = config;
        this.logger = logger;
        this.toolsRegistry = toolsRegistry;
        // 0.1.14：回合看门狗。旧逻辑用「回合开始至今」的墙钟判卡死，15 分钟一到，
        // 即使工具正在正常跑（出图、渲染视频、长命令）也会被 cancel。
        // 现在只看「连续无进展」：有工具在跑就不判；每次文字/思考/工具事件都刷新进度。
        const _timeoutMs = Number(process.env.QQBOT_TURN_TIMEOUT_MS || 15 * 60_000);
        const _stuckMs = Number.isFinite(_timeoutMs) && _timeoutMs > 0 ? _timeoutMs : 15 * 60_000;
        const _sweepMsRaw = Number(process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS || 60_000);
        const _sweepMs = Number.isFinite(_sweepMsRaw) && _sweepMsRaw >= 10 ? _sweepMsRaw : 60_000;
        const _cancelRaw = Number(process.env.QQBOT_CANCEL_BUDGET_MS);
        this.cancelBudgetMs = Number.isFinite(_cancelRaw) && _cancelRaw > 0 ? _cancelRaw
            : (_stuckMs <= 1000 ? Math.max(1000, _stuckMs * 5) : 30_000);
        const _toolRaw = Number(process.env.QQBOT_TOOL_BUDGET_MS);
        this.toolBudgetMs = Number.isFinite(_toolRaw) && _toolRaw > 0 ? _toolRaw
            : Math.max(1000, Math.min(_stuckMs * 5, 30 * 60_000));
        this.stuckMs = _stuckMs;
        this.stuckWatchdog = setInterval(() => {
            try {
                const recs = this.manager?.sessions;
                if (!recs || typeof recs.values !== 'function')
                    return;
                const now = Date.now();
                // 清理已不活跃但残留的隔离项由 releaseTurn 处理。
                for (const rec of recs.values()) {
                    if (!rec?.turnActive || !rec.turnStartedAt)
                        continue;
                    const key = rec.sessionKey;
                    const lease = rec.activeLease;
                    const pending = this.turnPendingTools.get(key);
                    const base = this.turnProgressAt.get(key) || 0;
                    const lastProgress = Math.max(rec.turnStartedAt, base, lease?.lastProgressAt || 0, lease?.cancelRequestedAt || 0);
                    const idle = now - lastProgress;
                    if (lease?.cancelRequested) {
                        // 取消请求发出后若宿主仍忙且超过预算，升级为隔离+受控恢复；绝不直接释放许可。
                        const cancelAge = now - (lease.cancelRequestedAt || 0);
                        const hasTool = !!(pending && pending.size > 0);
                        if (cancelAge >= this.cancelBudgetMs / 2 && retryCancelActiveTurn(rec, this.logger))
                            continue; // 给异步空闲确认一次机会，避免同时触发宿主重启。
                        if (cancelAge >= this.cancelBudgetMs && cancelAge >= (hasTool ? this.toolBudgetMs : 0)) {
                            const reason = lease.cancelFailed ? 'cancel-rejected' : hasTool ? 'tool-no-result-after-cancel' : 'cancel-unresolved';
                            quarantineStalledTurn(rec, reason, this.logger, {
                                dataRoot: dataRootOf(this.config), noProgressMs: idle, toolPending: pending?.size || 0,
                            });
                            this.detach(rec);
                        }
                        continue;
                    }
                    // 工具在跑：正常长任务不砍；但超过工具预算仍无任何进展时也不能无限豁免。
                    if (pending && pending.size > 0 && idle < this.toolBudgetMs)
                        continue;
                    if (idle < _stuckMs)
                        continue;
                    const reason = pending && pending.size > 0 ? 'tool-no-result' : 'no-progress';
                    this.logger.warn?.(`im-qqbot: 回合已 ${Math.round((now - rec.turnStartedAt) / 60000)} 分钟，连续 ${Math.round(idle / 60000)} 分钟无进展（${reason}），判定卡住并取消 key=${key}（可用 QQBOT_TURN_TIMEOUT_MS 调整阈值）`);
                    const managed=cancelActiveTurn(rec,this.logger);
                    if (!managed) {
                        if (lease) {
                            // 有许可但宿主未能接管取消：隔离并等待受控恢复，绝不无证释放。
                            quarantineStalledTurn(rec, reason, this.logger, { dataRoot: dataRootOf(this.config), noProgressMs: idle, toolPending: pending?.size || 0 });
                        } else {
                            try {
                                Promise.resolve(rec.agent?.cancel?.({ kind: 'user' })).catch(() =>
                                    this.logger.warn?.('im-qqbot: 无活动许可的旧回合异步取消失败'));
                            } catch { this.logger.warn?.('im-qqbot: 无活动许可的旧回合取消失败'); }
                            rec.turnActive = false;
                            releaseTurn(rec);
                            rec.turnStartedAt = undefined;
                        }
                    }
                    // Managed cancellation keeps the budget slot and turn flag until the host
                    // confirms idle or emits its real turn/end (cancel() returning is not proof).
                    this.detach(rec);
                }
            }
            catch { /* 看门狗自身异常不影响出站 */ }
        }, Math.min(_sweepMs, Math.max(10, Math.floor(this.cancelBudgetMs / 2))));
        this.stuckWatchdog.unref?.();
    }
    clearPendingTools(key) {
        this.toolCalls.delete(key);
        this.turnPendingTools.delete(key);
    }
    // sessionKey 会跨档复用。被替换的会话可能永远等不到 turn/end。
    detach(record) {
        if (record[workKey]) {
            try { interruptWork(record[workKey]); } catch {}
            delete record[workKey];
        }
        const {sessionKey:key,sessionId:sid}=record;
        clearTimeout(this.toolNotices.get(key)?.timer);
        this.clearPendingTools(key);
        for (const map of [this.toolNotices,this.turnAcc,this.innerToolText,this.gateSilenced,
            this.turnProgressAt,this.turnBlocks,this.adaptiveState]) map.delete(key);
        try { this.buffers.get(sid)?.cancel(); } catch {}
        this.buffers.delete(sid);
        this.streamSawText.delete(sid);
        this.streamAttempt.delete(sid);
    }
    /** 释放看门狗等常驻资源（网关重建/插件卸载时必须调用，否则每次重载都会多一个 interval） */
    dispose() {
        if (this.stuckWatchdog) {
            clearInterval(this.stuckWatchdog);
            this.stuckWatchdog = undefined;
        }
        try {
            for (const item of this.toolNotices.values()) clearTimeout(item.timer);
            for (const buffer of this.buffers.values()) { try {buffer.cancel();} catch {} }
            this.buffers?.clear?.();
            this.turnAcc?.clear?.();
            this.toolNotices?.clear?.();
            this.toolCalls?.clear?.();
            this.streamAttempt?.clear?.();
            this.streamSawText?.clear?.();
            this.turnBlocks?.clear?.();
            this.innerToolText?.clear?.();
            this.adaptiveState?.clear?.();
            this.gateSilenced?.clear?.();
            this.turnProgressAt?.clear?.();
            this.turnPendingTools?.clear?.();
        }
        catch { /* 清理失败不影响卸载 */ }
    }
    /** 记录本回合“有进展”（文本、思考或工具事件）。 */
    touchTurn(record) {
        const now = Date.now();
        // 回合是否活跃由真实提交/结束事件决定；这里只刷新已开始回合的进度，
        // 避免 fixture/迟到事件把已结束会话误标成活跃而阻塞轮换。
        if (record.turnActive) record.turnProgress = (Number(record.turnProgress) || 0) + 1;
        if (record.turnActive) record.turnStartedAt = record.turnStartedAt ?? now;
        // 会话闲置计时看的是活动，不是“本轮第一次入站的时间”；长任务有进展就该续期。
        record.lastActivity = now;
        this.turnProgressAt.set(record.sessionKey, now);
        try { noteTurnProgress(record); } catch {}
    }
    /** 出站目标(每次实际发送前逐条调用, [RECALL] 除外):
     *  passive → 一律带 msg_id 回复(其余行为不变; 唯一例外: 回合主回复正文块>5 时
     *   第 6 块起转主动, 见 chunkTargetFn——2026-09-10 主人定);
     *  adaptive(默认)/active → 智能: 最近 5 分钟内收到过消息
     *  (lastActivity 新鲜)且同一条入站消息(msg_id)回复未超过 ADAPTIVE_MAX_PASSIVE 条 → 带 msg_id
     *  被动回复(有引用感); 超出/无近期入站(定时推送等) → 自动去 msg_id 转主动(防 QQ 吞/引用失效)。
     *  新入站消息(msg_id 变化)自动重置被动配额。 */
    resolveTarget(record) {
        const rt = record.replyTarget;
        const mode = this.config.outboundMode || 'adaptive';
        if (mode === 'passive')
            return rt;
        if (!rt.msgId)
            return { scope: rt.scope, targetId: rt.targetId };
        // 仅真实入站(QQ 收到消息)后 5 分钟内算「最近收到消息」; 定时注入不刷新 lastInboundAt → 直接主动
        const recent = Date.now() - (record.lastInboundAt || 0) <= ADAPTIVE_RECENT_MS;
        if (!recent)
            return { scope: rt.scope, targetId: rt.targetId, [originalMessage]: rt.msgId, [mergedMessages]:rt[mergedMessages] };
        const key = record.sessionKey;
        let st = this.adaptiveState.get(key);
        if (!st || st.msgId !== rt.msgId) {
            // 新入站消息(msg_id 变化)→ 重置被动配额
            st = { msgId: rt.msgId, passiveCount: 0 };
            this.adaptiveState.set(key, st);
        }
        if (st.passiveCount < ADAPTIVE_MAX_PASSIVE) {
            st.passiveCount += 1;
            return rt;
        }
        // 已连续被动 5 条 → 本条起转主动(去掉 msg_id, 不再被 QQ 回复上限吞)
        return { scope: rt.scope, targetId: rt.targetId };
    }
    /** 主动目标(去 msg_id 独立发送): 回合主回复正文块>5 时的收尾块用 */
    activeTarget(record) {
        const rt = record.replyTarget;
        return { scope: rt.scope, targetId: rt.targetId };
    }
    /**
     * 引用短号查表(2026-09-13 主人定): 正文里 [rf:短号] → 完整 msg_id。
     * 台账按 peer 存({dataRoot}/.qqbot/msg-index/{peer}/refs.json, 见 transport/msg-index.ts)。
     */
    refLookupFor(record) {
        const rt = record.replyTarget;
        const root = dataRootOf(this.config);
        return (index) => resolveMsgIndex(root, rt.scope, rt.targetId, index);
    }
    /**
     * 回合主回复的「块级目标」: passive 模式正文块>5 时仅最后一块(总结)转主动发送,
     * 中途不改模式(前 total-1 块全被动带引用) —— 2026-09-10 主人最终语义:
     * 回合结束判断最后一个正文块>5 → 获取其内容单独主动发到 QQ。
     * 返回 undefined = 不启用(adaptive 走自身 resolveTarget 计数, 无需此处干预)。
     */
    chunkTargetFn(record) {
        if ((this.config.outboundMode || 'adaptive') !== 'passive')
            return undefined;
        return (i, total) => (total > 5 && i === total - 1) ? this.activeTarget(record) : this.resolveTarget(record);
    }
    /** 记账(**生成侧**, 2026-09-10 修正): 每产生一块正文就登记, **与发送成败解耦**。
     *  ⚠️ 原实现挂在「发送成功之后」(sendRichOutbound 的 onBlockSent), 一旦 QQ 吞消息
     *  (在这里表现为 sendMarkdown 抛错), await 就炸 → 记账中断(实测 count 停在第 4 条, 补发永不触发)。
     *  按 msgId 分组: 同一 msgId 才算同一批被动回复配额, msgId 变化(群友中途发言)即重新计数。 */
    noteGenerated(sessionKey, msgId, text) {
        const cur = this.turnBlocks.get(sessionKey);
        if (!cur || cur.msgId !== msgId) {
            this.turnBlocks.set(sessionKey, { msgId, count: 1, last: text });
            return;
        }
        cur.count += 1;
        cur.last = text;
    }
    /**
     * passive 回合收尾(2026-09-10 主人定 **A 方案**):
     *   **同一个 msg_id 下**发出的正文块 > 5 时, 把**最后一块的文本复制一份**, 用主动目标(去掉
     *   msg_id)单独再发一次 —— QQ 对同一条入站消息的被动回复上限约 5 条, 前 5 块之后的可能被吞,
     *   而最后一块通常是结论/总结, 值得保住。
     *   ⚠️ 计数按 msgId 分组: 群友中途发言 → msgId 变 → 5 条配额重置 → 后面的块送得到 → **不补发**
     *   (2026-09-10 主人指出原按"回合总块数"判定会白白重复推一条)。
     *   注: adaptive 模式本身「第 6 条起自动转主动」= 主人说的 B 方案, 已内建, 故此处只处理 passive。
     */
    maybeResendLastBlock(sessionKey, record) {
        const st = this.turnBlocks.get(sessionKey);
        this.turnBlocks.delete(sessionKey);
        if (!st)
            return;
        // ══ ★★ 2026-10-16 主人定：**回合结束钩子**（出站扩展的配图挂这里）★★ ══
        //   为什么是这里：`turn/end` + `buffer.flush()` 之后 = **回合真正结束**；
        //   而 `st.last` 由 `noteGenerated` 逐块更新 ⇒ **是这一回合权威的最后一块正文**。
        //   ⚠️ 之前挂在 `sendRichOutbound` 入口是**错的**：一段回复可能有"正文→工具调用→正文"
        //      多段，每段都走一次入口 ⇒ 第一段就被当成本回合正文拿去判定了（主人实测抓到）。
        //   丢后台跑（不 await）：正文早就发完了，配图慢一点无所谓，而且绝不能反过来卡住任何发送。
        void (async () => {
            try {
                const { runOutboundTurnEnd } = await import('../features/ext-outbound.js');
                await runOutboundTurnEnd(st.last, {
                    target: this.resolveTarget(record),
                    sender: this.bot,
                    logger: this.logger,
                    turnId: sessionKey,
                });
            }
            catch (err) {
                this.logger.warn(`im-qqbot: 回合结束钩子失败(不影响任何发送): ${err instanceof Error ? err.message : String(err)}`);
            }
        })();
        if ((this.config.outboundMode || 'adaptive') !== 'passive')
            return;
        if (st.count <= 5 || !st.last.trim())
            return;
        void this.bot.sendMarkdown(this.activeTarget(record), st.last).then(() => this.logger.info(`im-qqbot: [passive 收尾] 回合正文 ${st.count} 块 > 5, 已把最后一块单独补发(主动)`), (err) => this.logger.warn(`im-qqbot: [passive 收尾] 最后一块补发失败: ${err instanceof Error ? err.message : String(err)}`));
    }
    /** 事件分发入口 */
    route(session, raw, confirmed = false) {
        const event = parseEvent(raw);
        if (event === undefined)
            return;
        const record = this.manager.findBySessionId(session.header.id);
        if (record === undefined)
            return;
        // ── 内部状态留档(观察期, 2026-09-13) ──
        // 与发送行为**完全无关**: 只写本地数据文件, 不进群、不进面板、不参与任何判定(设计稿 §9/§11 红线)。
        // 位置刻意放在下面 silent/nothink 的早退**之前** —— "照常思考"本就包括潜水模式。
        if (event.type === 'assistant/message') {
            const root = dataRootOf(this.config);
            const replyText = event.content
                .filter((b) => b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '')
                .map((b) => b.text)
                .join('\n');
            // 本回合**工具调用参数里的中文**（未给群友看 → 按主人口径也算内心活动）
            const toolText = this.innerToolText.get(record.sessionKey) ?? '';
            this.innerToolText.delete(record.sessionKey);
            // 好感度：这一轮在跟**谁**说话（入站时记下，见 inbound 的 noteLastSender）
            // 键与入站侧保持一致：`<scope>:<targetId>`（群 openid / 私聊 openid）
            const sender = getLastSender(`${record.replyTarget.scope}:${record.replyTarget.targetId}`);
            if (event.reasoning !== undefined) {
                // 2026-10-21: 块级思考全文（每步一条 = 步结束）也喂给 reasoning 总线；宿主不推 delta 时这是唯一可靠来源
                try {
                    feedReasoning(String(record.sessionKey || record.replyTarget.targetId), event.reasoning, {
                        scope: String(record.replyTarget.scope),
                        peerId: String(record.replyTarget.targetId),
                    });
                }
                catch { /* ignore */ }
                // ① 思考**原文**留档(隐私: 只落本地; 与标量分开存, 便于单独删)
                noteThinking(root, {
                    scope: record.replyTarget.scope,
                    peerId: record.replyTarget.targetId,
                    turn: event.turn,
                    step: event.step,
                    tokens: event.reasoningTokens,
                    text: event.reasoning,
                });
            }
            // ② 四源标量(内心倾向 + 正文情绪 + 长度; **只存标量不存原文**) —— 要跑本地小模型, 异步
            //    ⚠️ 这里只**记录观察数据**（按 step 一行）；好感度不在这里结算，见下面的 turnAcc。
            void noteTurnSignals(root, {
                scope: record.replyTarget.scope,
                peerId: record.replyTarget.targetId,
                turn: event.turn,
                step: event.step,
                thinkChars: event.reasoning?.length,
                thinkTokens: event.reasoningTokens,
                toolChars: toolText.length,
                replyChars: replyText.length,
                attitudeKey: sender ? `person:${sender.id}` : undefined,
                attitudeName: sender?.name,
                userEmo: sender?.emo,
            }, {
                think: appendSample('',event.reasoning),
                tool: toolText,
                reply: appendSample('',replyText),
                modelDir: this.config.localModel?.modelDir,
                logger: this.logger,
            });
            // ③ 回合级累积（好感度按回合结算用）—— 只在**本回合第一次**取一次"在跟谁说话"，
            //    后面即使群里又有人说话把 lastSender 覆盖了，这一轮的对象也不再变。
            {
                let acc = this.turnAcc.get(record.sessionKey);
                if (acc === undefined) {
                    const who = getLastSender(`${record.replyTarget.scope}:${record.replyTarget.targetId}`);
                    acc = {
                        scope: record.replyTarget.scope,
                        targetId: record.replyTarget.targetId,
                        think: '', tool: '', reply: '',
                        senderId: who?.id,
                        senderName: who?.name,
                        userEmo: who?.emo,
                    };
                    this.turnAcc.set(record.sessionKey, acc);
                }
                acc.think = appendSample(acc.think,event.reasoning);
                acc.tool = appendSample(acc.tool,toolText);
                acc.reply = appendSample(acc.reply,replyText);
            }
        }
        // ── 回合活跃标记(消息聚合用, 2026-09-07 主人定) ──
        // LLM 回合进行中(turnActive=true): debounce 见忙就把该会话新消息全攒着;
        // turn/end 复位 false → 攒的消息才批量入站。assistant/tool 事件=回合活跃。
        if (event.type === 'turn/end') {
            // P0-A3：把结束事件绑定到当前在途许可/回合。旧进程或重复帧的 turn/end 不得释放新许可。
            // 无本进程登记的回合（热重载中途/Web 会话）不释放许可，但仍继续做收尾/缓冲/轮转等处理。
            const _lease = record.activeLease;
            const _turnNo = typeof event.turn === 'number' && Number.isFinite(event.turn) ? event.turn : undefined;
            if (event.turn !== undefined) {
                const settled = record.settledTurns instanceof Map ? record.settledTurns : null;
                const prior = settled?.get(event.turn);
                const sameTurn = prior && prior.sid === record.sessionId && event.turn === record.turnId;
                // 已结算过的回合号（跨工具层迟到/重放/热重载）在未成为当前回合时一律拦截。
                if (prior && prior.sid === record.sessionId && !(_lease && sameTurn)) {
                    const currentTurn = record.turnId;
                    const isCurrent = sameTurn || (currentTurn !== undefined && event.turn === currentTurn);
                    if (!isCurrent) {
                        this.logger.warn?.(`im-qqbot: 忽略已结算/迟到的旧回合结束事件 key=${record.sessionKey} turn=${event.turn}`);
                        return;
                    }
                }
                if (typeof event.turn === 'number' && typeof record.turnId === 'number' && event.turn < record.turnId && _lease) {
                    this.logger.warn?.(`im-qqbot: 忽略更老的乱序 turn/end key=${record.sessionKey} turn=${event.turn} current=${record.turnId}`);
                    return;
                }
                // 已滚动出 64 条窗口的更老回合：没有任何当前回合证据时同样拦截。
                if (_lease && _turnNo !== undefined && Number.isFinite(record.maxSettledTurn) &&
                    _turnNo <= record.maxSettledTurn && record.turnId !== _turnNo && !((Number(record.turnProgress) || 0) > 0)) {
                    this.logger.warn?.(`im-qqbot: 忽略超出窗口的旧回合 turn/end key=${record.sessionKey} turn=${event.turn} max=${record.maxSettledTurn}`);
                    return;
                }
            }
            // A delayed duplicate can follow a text delta (no turn id yet), or itself be an error.
            const ended = record.lastSettledTurn;
            if (_lease && event.turn !== undefined && ended?.agent === record.agent &&
                ended?.sid === record.sessionId && ended?.turn === event.turn && record.turnId === undefined) {
                this.logger.warn?.('im-qqbot: 忽略已结算的重复回合结束事件');
                return;
            }
            const _tracked = record.turnActive === true || !!_lease;
            if (_tracked && confirmed !== true) {
                const _reasonKind = String(event.reason?.kind ?? 'completed');
                const _completed = _reasonKind === 'completed' || _reasonKind === 'success' || _reasonKind === 'stop';
                const _progressed = (Number(record.turnProgress) || 0) > 0;
                const _turnKnown = event.turn !== undefined && record.turnId !== undefined;
                if (_turnKnown && event.turn !== record.turnId) {
                    this.logger.warn?.(`im-qqbot: 忽略旧回合 turn/end key=${record.sessionKey} turn=${event.turn} current=${record.turnId}`);
                    return;
                }
                // 错误结束（timeout/tool error/溢出等）可能在没有任何正文或工具事件前到达，必须正常释放；
                // 仅正常完成且当前回合无进展/无回合号时，才需要用宿主空闲确认来分辨重复帧或空回合。
                if (_completed && !_progressed && !_turnKnown) {
                    const ag = _lease?.agent || record.agent;
                    if (typeof ag?.whenIdle === 'function') {
                        let idle;
                        try { idle = ag.whenIdle(); } catch { idle = false; }
                        if (idle === false) {
                            this.logger.warn?.(`im-qqbot: 忽略重复/迟到 turn/end(当前回合无进展，宿主仍忙) key=${record.sessionKey}`);
                            return;
                        }
                        if (idle && typeof idle.then === 'function') {
                            const progAt = Number(record.turnProgress) || 0;
                            const leaseAt = _lease || null;
                            Promise.resolve(idle).then((ok) => {
                                if (ok === false || record.turnActive !== true) return;
                                if ((record.activeLease || null) !== leaseAt) return;
                                if ((Number(record.turnProgress) || 0) !== progAt) return;
                                this.route(session, raw, true);
                            }, () => {});
                            return;
                        }
                    }
                    // 无 whenIdle 的旧式宿主保留真实 turn/end 释放兼容（旧进程重复帧仅在宿主声明 whenIdle 时才能可靠分辨）。
                }
            }
            const target=record.replyTarget;
            try {
                if (event.turn !== undefined) {
                    record.lastSettledTurn = {sid:record.sessionId, agent:record.agent, turn:event.turn};
                    if (typeof event.turn === 'number' && Number.isFinite(event.turn))
                        record.maxSettledTurn = Math.max(Number(record.maxSettledTurn) || -Infinity, event.turn);
                    if (!(record.settledTurns instanceof Map)) record.settledTurns = new Map();
                    record.settledTurns.delete(event.turn);
                    record.settledTurns.set(event.turn, {sid:record.sessionId, agent:record.agent, at:Date.now()});
                    while (record.settledTurns.size > 64) record.settledTurns.delete(record.settledTurns.keys().next().value);
                }
                recordModelTurnEnd({dataRoot:dataRootOf(this.config),appId:this.config.appId,target,reasonKind:event.reason?.kind});
            } catch { /* 逐条交付台账失败不影响出站 */ }
            if(process.env.QQBOT_HA_INBOX==='1' && target?.msgId)
                recordProcessing(dataRootOf(this.config),this.config.appId,target,target[mergedMessages] || [target.msgId],
                    event.reason?.kind==='completed'?'model_completed':'model_interrupted',this.logger);
            record.turnActive = false;
            releaseTurn(record);
            record.turnStartedAt = undefined;
            record.turnProgress = 0;
            record.turnId = undefined;
            record.lastActivity = Date.now();
            // 回合结束后立即推进该会话的待发队列，避免逐条 1.2s 重试造成长期积压。
            const _qk = record.queuedFollowupKey || record.sessionId || record.sessionKey;
            if (_qk) {
                const _qt = setTimeout(() => { try { void flushQueuedFollowup(_qk).catch(() => { /* 队列自身会重试 */ }); } catch { /* ignore */ } }, 0);
                _qt.unref?.();
            }
            this.turnProgressAt.delete(record.sessionKey);
            this.clearPendingTools(record.sessionKey);
            this.streamAttempt.delete(session.header.id);
            // 插话计数随回合结束清零（2026-10-09）→ 下一回合的第一次插话又用完整提示
            record.interjectSeq = 0;
            // 好感度结算：整个回合算**一次**（放在 silent/nothink 早退之前 —— "照常思考"也包括潜水）
            const acc = this.turnAcc.get(record.sessionKey);
            if (acc !== undefined) {
                this.turnAcc.delete(record.sessionKey);
                const thinkAll = acc.think;
                const replyAll = acc.reply;
                // ⚠️ 2026-09-14 修：原来**没把整回合的工具文本传过去** → 结算口径比按步记录少一截
                const toolAll = acc.tool;
                void applyTurnAttitude(dataRootOf(this.config), {
                    scope: acc.scope,
                    peerId: acc.targetId,
                    thinkChars: thinkAll.length,
                    replyChars: replyAll.length,
                    attitudeKey: acc.senderId ? `person:${acc.senderId}` : undefined,
                    attitudeName: acc.senderName,
                    userEmo: acc.userEmo,
                }, { think: thinkAll, reply: replyAll, tool: toolAll, modelDir: this.config.localModel?.modelDir, logger: this.logger });
            }
        }
        else if (event.type === 'assistant/chunk' || event.type === 'assistant/message'
            || event.type === 'tool/call' || event.type === 'tool/result') {
            this.touchTurn(record);
            if (event.type === 'assistant/message' && event.turn !== undefined) record.turnId = event.turn;
            if (event.type === 'tool/call') {
                let pending = this.turnPendingTools.get(record.sessionKey);
                if (!pending) {
                    pending = new Set();
                    this.turnPendingTools.set(record.sessionKey, pending);
                }
                pending.add(event.callId);
            }
            else if (event.type === 'tool/result') {
                const pending = this.turnPendingTools.get(record.sessionKey);
                pending?.delete(event.callId);
                if (!pending?.size) this.turnPendingTools.delete(record.sessionKey);
            }
        }
        // 完全不出站(silent)= 照常思考但所有回复不向 QQ 发(静默潜水; dock/web 仍可见思考流);
        // 完全不思考(nothink)= QQ 入站根本不唤醒 LLM(见 inbound), 这里防御性兜底同样吞。
        const mode = this.config.outboundMode || 'adaptive';
        if (mode === 'silent' || mode === 'nothink') {
            // 丢弃累积的文本缓冲(不留残渣), 后续事件全部静默
            if (event.type==='turn/end') this.detach(record);
            const silentBuf = this.buffers.get(session.header.id);
            if (silentBuf !== undefined) {
                silentBuf.cancel();
                this.buffers.delete(session.header.id);
            }
            return;
        }
        const work=record[workKey];
        if (work) {
            // Buffer this turn only. Tool announcements are not proof of completion.
            if(event.type!=='turn/end') {
                try { observeWork(work,event); } catch { work.failed=true; }
                return;
            }
            delete record[workKey];
            delete record.replyTarget[workKey];
            let answer, deliverable = true;
            try {
                const retry=correctEmptyTurn(work,event.reason,(next,text)=>queueCorrection({
                    record,agent:record.agent,key:record.sessionId,replyTarget:{...record.replyTarget,[workKey]:next},
                    text,dedupeMs:0,makeMessage:work.makeMessage,logger:this.logger
                }));
                if(!retry) {
                    answer=finishWork(work,event.reason);
                    // 只有真正产出结果（完成/提醒正文）才按答复确认平台送达；失败/等待摘要只是状态通知。
                    deliverable=!!work.lastOutput;
                }
            }
            catch { answer='执行状态未能核实，请先核对目标 #'+work.id+'，不要重复操作。'; deliverable=false; }
            if(answer) {
                this.noteGenerated(record.sessionKey,record.replyTarget.msgId ?? '',answer);
                void this.send(record,answer,deliverable?'sendMarkdown':'sendWorkStatus');
            }
        }
        switch (event.type) {
            case 'assistant/chunk':
                this.onChunk(session.header.id, record, event);
                break;
            case 'assistant/message':
                this.onMessage(session.header.id, record, event);
                break;
            case 'tool/call':
                this.onToolCall(record, event);
                break;
            case 'tool/result':
                this.onToolResult(record, event);
                break;
            case 'turn/end':
                return this.onTurnEnd(session.header.id, record, event);
        }
    }
    /** 流式文本增量：累积到会话 buffer */
    onChunk(sessionId, record, event) {
        let buffer = this.buffers.get(sessionId);
        if (buffer === undefined) {
            // 带上本轮确认范围，异步分片期间下一回合可能已更新原记录。
            record = {...record,replyTarget:{...record.replyTarget}};
            buffer = new OutboundBuffer(record, this.bot, this.config.textChunkLimit, this.logger, this.shouldStream(record), this.config.cwd, () => this.resolveTarget(record), this.chunkTargetFn(record), undefined, this.refLookupFor(record), this.config);
            this.buffers.set(sessionId, buffer);
        }
        buffer.append(event.text);
    }
    /** 是否启用流式：配置开启 + c2c + 有 msgId（群聊不支持流式） */
    shouldStream(record) {
        // 0.1.6：装了出站扩展就别流式 —— 流式是"边生成边发"，扩展拿不到完整正文，
        //   分句/卡片/转发/净化全会失效（而且流式失败回落时容易把同一段发两遍）。
        if (disableStreamingWithExt() && hasOutboundExtensions(dataRootOf(this.config)))
            return false;
        // 2026-11-25 任务 C：开了「去鱼味」后处理就别流式 —— 流式是边生成边发，
        //   后处理只能看到碎片，削腔会漏；而正文能完整过一遍 send() 才削得干净。
        //   真想要流式的老用户可配 styleKeepStreaming: true 覆盖（代价是流式正文不削腔）。
        if (this.config.styleLayerOn !== false && this.config.stylePostProcessOn !== false
            && this.config.styleKeepStreaming !== true)
            return false;
        return this.config.streaming
            && record.replyTarget.scope === 'c2c'
            && !!record.replyTarget.msgId;
    }
    /** 完整 assistant 消息：有流式 buffer 则 flush，否则直接发送文本块 */
    onMessage(sessionId, record, event) {
        const buffer = this.buffers.get(sessionId);
        if (buffer !== undefined && buffer.text.trim()) {
            // 记账放**生成侧**(不看发送成败): 这块正文已经产生了, 就该入账
            this.noteGenerated(record.sessionKey, record.replyTarget.msgId ?? '', buffer.text);
            void buffer.flush();
            this.buffers.delete(sessionId);
            return;
        }
        const textParts = [];
        for (const block of event.content) {
            if (block.type === 'text' && block.text)
                textParts.push(block.text);
        }
        const fullText = textParts.join('\n');
        if (!fullText.trim())
            return;
        this.noteGenerated(record.sessionKey, record.replyTarget.msgId ?? '', fullText);
        void this.send(record, fullText, 'sendMarkdown');
        this.buffers.delete(sessionId);
    }
    /** 详细主动(detail, 2026-09-11 主人加): 发送行为与 adaptive 完全一致, 额外推送工具调用/结果 */
    isDetail() {
        return (this.config.outboundMode || 'adaptive') === 'detail';
    }
    /** 工具结果是否推送: 显式开关(showToolResults) 或 详细主动 */
    shouldShowToolResults() {
        return this.config.showToolResults === true || this.isDetail();
    }
    /** 详细主动: 记一条工具调用到聚合窗口(窗口结束统一推一条, 防一个回合刷几十条) */
    queueToolCallNotice(record, event) {
        const key = record.sessionKey;
        const line = `🔧 \`${event.name}\`${summarizeArgs(event.arguments)}`;
        const cur = this.toolNotices.get(key);
        if (cur !== undefined) {
            cur.count++;
            if (cur.lines.length < OutboundRouter.TOOL_NOTICE_MAX) cur.lines.push(line);
            cur.record = record; // 以最新 record 为准(中途可能换了回复目标)
            return;
        }
        const timer = setTimeout(() => { this.flushToolNotices(key); }, OutboundRouter.TOOL_NOTICE_WINDOW_MS);
        try {
            timer.unref?.();
        }
        catch { /* 非 Node 定时器忽略 */ }
        this.toolNotices.set(key, { record, lines: [line], count:1, timer });
    }
    /** 详细主动: 把聚合中的工具调用提示发出去(多个工具合成一条消息) */
    flushToolNotices(key) {
        const cur = this.toolNotices.get(key);
        if (cur === undefined)
            return;
        this.toolNotices.delete(key);
        clearTimeout(cur.timer);
        const max = OutboundRouter.TOOL_NOTICE_MAX;
        const shown = cur.lines.slice(0, max);
        const more = cur.count > max ? `\n…等 ${cur.count} 个工具` : '';
        void this.send(cur.record, `**🔧 工具调用**\n${shown.join('\n')}${more}`, 'sendToolCallNotice');
    }
    /** 工具调用：默认仅记录(避免刷屏, 等结果)；详细主动(detail)下额外推一条轻量提示 */
    onToolCall(record, event) {
        const calls = this.toolCalls.get(record.sessionKey) ?? new Map();
        calls.set(event.callId, { name: event.name, args: event.arguments });
        this.toolCalls.set(record.sessionKey,calls);
        // 2026-09-14: 工具参数里的中文也算"内心活动"（主人口径），攒着等 assistant/message 一起判
        try {
            // 超大工具参数不参与辅助情感分析，避免把整个文档再 JSON.parse 一次。
            const inner = event.arguments?.length > 65536 ? '' : extractInnerText(event.arguments);
            if (inner) {
                const prev = this.innerToolText.get(record.sessionKey) ?? '';
                this.innerToolText.set(record.sessionKey,appendSample(prev,inner));
            }
        }
        catch { /* 抽取失败不影响主链 */ }
        if (this.isDetail() && !this.gateSilenced.has(record.sessionKey))
            this.queueToolCallNotice(record, event);
    }
    /** 工具结果：错误始终发送；成功结果按开关，详细主动(detail)下强制发送 */
    onToolResult(record, event) {
        const calls = this.toolCalls.get(record.sessionKey);
        const call = calls?.get(event.callId);
        calls?.delete(event.callId);
        if (!calls?.size) this.toolCalls.delete(record.sessionKey);
        if (call === undefined)
            return;
        // 回复闸门判定静默 → 本回合从这一刻起**所有工具结果都不发**
        //   （模型常在闸门后还想顺手记点东西，那些调用会被连带 abort；
        //    主人 2026-09-14："改成直接停止 llm 的回合，而不是报错"）
        if (call.name === 'reply_gate' && isGateSilence(call.args)) {
            this.gateSilenced.add(record.sessionKey);
            this.logger.debug(`im-qqbot: 回复闸门判定静默 → 本回合工具展示全部静音 (${record.sessionKey})`);
            return;
        }
        if (this.gateSilenced.has(record.sessionKey))
            return;
        if (event.error === undefined && !this.shouldShowToolResults())
            return;
        const text = formatToolResult(call.name, call.args, event.raw, this.toolsRegistry, record.agent);
        if (!text)
            return;
        void this.send(record, text, 'sendToolResult');
    }
    /** 轮次结束：清理 buffer，异常结束时告知用户 */
    async onTurnEnd(sessionId, _record, event) {
        const retryCatchup = _record.retryCatchup;
        _record.retryCatchup = undefined;
        const sawOutput = this.streamSawText.has(sessionId) || !!this.buffers.get(sessionId)?.text?.trim();
        // 2026-10-20：把"本回合有没有正文"告诉 reasoning 总线（扩展据此决定要不要转发 [汇报]）
        try {
            endReasoningTurn(sessionId, this.streamSawText.has(sessionId));
            this.streamSawText.delete(sessionId);
        }
        catch { /* 扩展抛错不影响出站 */ }
        // 闸门静默标记只在**本回合内**有效，清在最后（下面还要用它判断"这个回合本就不该出声"）
        const silenced = this.gateSilenced.has(_record.sessionKey);
        // 详细主动: 回合结束前把聚合中的工具调用提示发出去 —— 但静默回合不发
        if (!silenced)
            this.flushToolNotices(_record.sessionKey);
        // 兜底: 回合结束清掉未消费的"工具内心话"（正常在 assistant/message 就用掉了）
        this.innerToolText.delete(_record.sessionKey);
        const buffer = this.buffers.get(sessionId);
        // 先让残留 buffer flush 完(记账在 flush 里发生), 再判断 passive 收尾补发
        const finish = () => {
            if (_record.sessionId===sessionId && this.manager.findBySessionId(sessionId)===_record)
                this.maybeResendLastBlock(_record.sessionKey, _record);
        };
        if (buffer !== undefined) {
            if (buffer.text.trim()) {
                void buffer.flush().then(finish, finish);
            }
            else {
                buffer.cancel();
                finish();
            }
            this.buffers.delete(sessionId);
        }
        else {
            finish();
        }
        const failure = extractTurnError(event.reason);
        // 2026-12-25：路由类失败（NO_ADAPTER/模型不存在）立刻修会话模型并拉黑坏路由，
        // 下一条消息自动走可用模型；别让每个新会话都撞同一个不存在的 provider。
        const _routeFail = failure !== undefined
            && /no_adapter|model_not_found|no adapter|unknown model|provider .*not found/i.test(String(failure.code ?? '') + ' ' + String(failure.message ?? ''));
        if (_routeFail) {
            try {
                void Promise.resolve(this.manager?.reportModelFailure?.(_record.scope, _record.peerId ?? _record.targetId, failure))
                    .catch(() => { /* 修复失败不影响主流程 */ });
            }
            catch { /* ignore */ }
        }
        if (silenced && !retryCatchup && _record.replyTarget?.msgId && this.config.catchup?.enabled !== false) {
            discardInbound({dataRoot:dataRootOf(this.config),appId:this.config.appId,scope:_record.replyTarget.scope,
                peerId:_record.replyTarget.targetId,id:_record.replyTarget.msgId,logger:this.logger});
        }
        // 执行书 v14 P0-B：中英文故障统一分类；鉴权/配额/配置错误不空转重排，
        // 临时传输故障由 catchup 的持久化预算与同服务冷却限制，避免宿主已重试 5/5 后插件再循环。
        if (retryCatchup && !silenced) {
            const {provider,model,credentialRef} = _record.agent?.options ?? {};
            const route = { provider,model,credentialRef };
            try {
                if (failure && !sawOutput) retryCatchup(failure,route);
                else if (!failure && sawOutput) recordSuccess({dataRoot:dataRootOf(this.config),
                    serviceRef:serviceRefOf({...route,appId:this.config.appId})});
            } catch { this.logger.warn('[catchup] 恢复状态写入失败'); }
        }
        // 0.1.14（用户反馈：上下文过长后开不了新会话）：
        //   ① 本回合报"上下文超长/token 超限" → 立刻换新档（旧档保留），下一轮从干净上下文开始；
        //   ② 回合数超过阈值（默认 60，可用 QQBOT_SESSION_MAX_TURNS 调）→ 同样换新档，避免无限堆积。
        //   人设与记忆不在会话档里（每轮由 persona / recall 重新注入），换档不丢性格和长期记忆。
        // ── 2026-11-25 统一计数（任务 3）──────────────────────────────────────────
        //   `record.turns`（内存计数）**停用**：重启归零、换档不带摘要，是两套账打架的根源。
        //   现在轮数只认 `.qqbot/session-turns/<key>.json`（session-rotate 的 bumpTurns 是唯一写入点）。
        //   向后兼容：老进程内存里若已有 record.turns 而文件还是 0，把它搬进文件一次（迁移），随后清零。
        const _turnsRoot = (() => {
            try {
                return dataRootOf(this.config);
            }
            catch {
                return undefined;
            }
        })();
        let _turnsNow = 0;
        try {
            const _st0 = loadTurns(_turnsRoot, _record.sessionKey);
            if ((Number(_record.turns) || 0) > 0 && (Number(_st0.turns) || 0) === 0) {
                _st0.turns = Number(_record.turns) || 0;
                saveTurns(_turnsRoot, _record.sessionKey, _st0);
                this.logger.info?.(`im-qqbot: 轮数迁移(旧内存值→session-turns) key=${_record.sessionKey} turns=${_st0.turns}`);
            }
            const _bumped = bumpTurns({ dataRoot: _turnsRoot, sessionKey: _record.sessionKey, sid: sessionId });
            _turnsNow = _bumped.turns;
        }
        catch (turnErr) {
            this.logger.debug?.(`im-qqbot: 轮数记账失败(忽略): ${turnErr instanceof Error ? turnErr.message : String(turnErr)}`);
        }
        _record.turns = 0; // 旧通道停用：只留迁移用途，永不再自增（读轮数请用 loadTurns）
        // ── v21（2026-12-26）：出站只做两件事 ──
        //   ① 关闭自动轮换（sessionRotate !== true）时，关闭**所有**常规轮换：
        //      不再走 QQBOT_SESSION_MAX_TURNS / sessionRotateByTurns / turn-limit 旧兜底；
        //   ② 开启自动轮换时，出站不再按轮数换档（交给 maybeRotate 的占用比决策），
        //      只提交「已证实的上下文长度溢出」这一明确错误证据，并限制一次性恢复预算。
        // 错误归类必须结构化（v21）：取消/重试耗尽/限流/413 附件/鉴权/网络超时都不能算上下文溢出。
        const _overflowInfo = failure === undefined ? { overflow: false, matched: 'none', code: '', status: 0, detail: '' } : classifyTurnFailure(event.reason);
        const _overflow = _overflowInfo.overflow === true;
        if (_overflow && this.config.sessionRotate === true && typeof this.manager?.forceRotate === 'function') {
            const _budgetKey = String(_turnsRoot || '') + '|' + String(_record.sessionKey || '');
            const _nowMs = Date.now();
            const _last = OVERFLOW_ROTATE_BUDGET.get(_budgetKey);
            const fresh = !_last || _nowMs - _last.at > OVERFLOW_ROTATE_BUDGET_MS;
            const afterTrim = !fresh && _last.sid === sessionId && _last.phase === 'trimmed';
            if (fresh || afterTrim) {
                const ticket = {at: fresh ? _nowMs : _last.at, sid: sessionId, phase:'busy'};
                OVERFLOW_ROTATE_BUDGET.set(_budgetKey,ticket);
                const key = _record.sessionKey, agent = _record.agent;
                const current = () => OVERFLOW_ROTATE_BUDGET.get(_budgetKey) === ticket &&
                    !_record.turnActive && _record.sessionId === sessionId &&
                    this.manager.findBySessionId(sessionId) === _record && _record.agent === agent &&
                    loadTurns(_turnsRoot,key).turns === _turnsNow;
                try {
                    // 已结束的回合只追加宿主支持的独立压缩事件，原始消息留在会话日志。
                    // 补答沿用现有 retryCatchup，绝不重发含工具调用的原始输入。
                    let reduced = false;
                    if (fresh && typeof agent?.session?.append === 'function' && current()) {
                        const before = estimateAgentTokens(agent);
                        const result = await maybeTrimByBudget({agent,key,dataRoot:_turnsRoot,logger:this.logger,
                            config:{...this.config,ctxKeepRecent:12,ctxBudgetTokens:Math.max(500,Math.floor(before*0.65))},
                            stillCurrent:current});
                        if (!current()) return;
                        const after = estimateAgentTokens(agent);
                        reduced = result.trimmed && after > 0 && after < before;
                    }
                    if (!current()) return;
                    ticket.phase = reduced ? 'trimmed' : 'rotating';
                    if (reduced) this.logger.info?.('[rotate] 上下文已压缩，保留原会话等待补答');
                    else {
                        // P0-A4：换档前取出未提交的排队消息，换档成功后转交新会话（恰好执行一次），失败则恢复原队列。
                        let _pendingOverflow = [];
                        try { _pendingOverflow = takeQueuedItems(_record); } catch { _pendingOverflow = []; }
                        const result = await this.manager.forceRotate(_record.scope, _record.peerId ?? _record.targetId, 'context-overflow');
                        ticket.phase = result?.rotated || result?.committed ? 'rotated' : 'failed';
                        if (result?.rotated || result?.committed) {
                            if (_pendingOverflow.length) {
                                let restored = 0;
                                try {
                                    const nr = await this.manager.getOrCreate?.(_record.scope, _record.peerId ?? _record.targetId, _record.replyTarget?.requester, _record.replyTarget);
                                    if (nr) restored = restoreQueuedItems(nr, _pendingOverflow, { logger: this.logger });
                                } catch { restored = 0; }
                                if (restored < _pendingOverflow.length) {
                                    for (const item of _pendingOverflow.slice(restored)) {
                                        const ids = (item.meta?.originals || []).map(o => o.msgId).filter(Boolean);
                                        if (ids.length) {
                                            try {
                                                recordIntentState({ dataRoot: dataRootOf(this.config), appId: this.config.appId, scope: _record.scope, peerId: _record.peerId ?? _record.targetId, ids, state: 'pending_review', reason: 'overflow-rotate-transfer-failed' });
                                            } catch { /* ignore */ }
                                        }
                                    }
                                }
                            }
                        } else if (_pendingOverflow.length) {
                            try { restoreQueuedItems(_record, _pendingOverflow, { logger: this.logger }); } catch { /* ignore */ }
                        }
                        this.logger.warn?.('[rotate] context-overflow '+ticket.phase);
                    }
                } catch (err) {
                    ticket.phase='failed';
                    this.logger.warn?.('[rotate] 上下文恢复失败，保留会话等待复核');
                }
            }
            else {
                this.logger.warn?.(`im-qqbot: 上下文溢出但 10 分钟内已自动恢复过一次，本次不重复换档 key=${_record.sessionKey}`);
            }
        }
        else if (_overflow) {
            this.logger.debug?.(`im-qqbot: 检测到上下文溢出但不自动换档（sessionRotate=${this.config.sessionRotate === true}）key=${_record.sessionKey} turns=${_turnsNow}`);
        }
        else if (_overflowInfo.matched !== 'none') {
            this.logger.debug?.(`im-qqbot: 非上下文溢出，不换档 key=${_record.sessionKey} turns=${_turnsNow} matched=${_overflowInfo.matched} code=${_overflowInfo.nonOverflowCode || _overflowInfo.code || '-'} detail=${_overflowInfo.detail}`);
        }
        // 闸门静默导致的"取消"不是故障 —— 这个回合本来就不该出声（2026-09-14 主人要求）
        if (failure !== undefined && !retryCatchup && !SILENT_TURN_ERROR_CODES.has(failure.code) && !silenced) {
            // Avoid exposing provider details or promising a switch before it succeeds.
            const _msg = _routeFail ? '⚠️ 当前模型暂时不可用，请检查模型配置。' : '⚠️ 本轮异常结束，暂时未能完成回复。';
            void this.send(_record, _msg, 'sendTurnEndError');
        }
        this.gateSilenced.delete(_record.sessionKey);
        this.logger.debug(`im-qqbot: turn/end sessionId=${sessionId}${silenced ? ' (闸门静默回合)' : ''}`);
    }
    /** 统一发送：逐条自适应目标(适配主动) + 富媒体感知分块；媒体指令([MEDIA:..]/[RECALL])被剔除，失败降级记录 */
    async send(_record, text, tag) {
        _record = {..._record, replyTarget:{..._record.replyTarget}};
        const ticket = tag==='sendMarkdown' && _record.retryCatchup?.delivery;
        const delivery = ticket ? {...ticket,accepted:0,missing:false} : undefined;
        if(delivery && !validDelivery(delivery)) return;
        try {
            // 2026-10-21: 正文里的本地图 markdown 自动传 QQ、转 qqbot-media 引用（失败保留原样）
            // 2026-10-21 修：不再依赖全局 factory（managersOf() 拿不到 groupAdmin），
            //   直接用本 router 自己的 manager —— 它一定就是这个会话实例的那个。
            let mdTarget;
            try {
                const ga = this.manager.groupAdmin;
                if (ga)
                    mdTarget = { apiCall: ga.apiCall.bind(ga) };
            }
            catch { /* ignore */ }
            // 2026-11-25 任务 C：「去鱼味」出站后处理（只削腔调；没命中词表时原样返回）
            let body = text;
            if (this.config.styleLayerOn !== false && this.config.stylePostProcessOn !== false) {
                try {
                    body = softenOutbound(text, {
                        dataRoot: dataRootOf(this.config),
                        config: this.config,
                        logger: this.logger,
                    }).text;
                }
                catch (err) {
                    this.logger.debug?.('im-qqbot: style 后处理失败(用原文): ' + (err instanceof Error ? err.message : String(err)));
                }
            }
            // 2026-11-25 任务 D：出站精修（去重/标点/口癖；默认关，异常只记 debug 不抛）
            if (this.config.styleRefineOn === true) {
                try {
                    body = refineOutbound(body, {
                        sessionKey: _record?.sessionKey || 'default',
                        config: this.config,
                        logger: this.logger,
                        now: Date.now(),
                        rng: Math.random,
                    }).text;
                }
                catch (err) {
                    this.logger.debug?.('im-qqbot: style 精修失败(用原文): ' + (err instanceof Error ? err.message : String(err)));
                }
            }
            const outText = reviewFinalCopy(await rewriteLocalMarkdownImages(body, mdTarget),
                {channel:'qq',logger:this.logger,dataRoot:dataRootOf(this.config)}).text;
            if (delivery && !validDelivery(delivery)) return;
            // 2026-10-21: 改写后含 qqbot-media 图片引用 → 必须走 markdown 通道(msg_type=2)，普通文本不渲染图片
            if (tag==='sendMarkdown' && !delivery && outText.indexOf('qqbot-media://') >= 0) {
                try {
                    await this.bot.sendMarkdown(this.activeTarget(_record), outText);
                    if (tag === 'sendMarkdown') {
                        try { confirmPlatformDelivery({ dataRoot: dataRootOf(this.config), appId: this.config.appId, target: _record.replyTarget }); } catch { /* ignore */ }
                    }
                    return;
                }
                catch (err) {
                    this.logger.error('im-qqbot: markdown(含图) 失败，回落普通文本: ' + (err instanceof Error ? err.message : String(err)));
                }
            }
            // 0.1.6：同样要把 target/sender/phase 传下去（0.1.5 只传到 refLookup ⇒ 扩展的补发落在 null sender 上）
            const delivered = await sendRichOutbound(this.bot, _record.replyTarget, outText, this.config.textChunkLimit, this.config.cwd, (m) => this.logger.error(m), () => this.resolveTarget(_record), this.chunkTargetFn(_record), undefined, this.refLookupFor(_record), { target: _record.replyTarget, sender: this.bot, logger: this.logger, turnId: _record.sessionKey, phase: 'send', delivery, nonReply:tag!=='sendMarkdown', dataRoot:dataRootOf(this.config) });
            if (delivery?.accepted) confirmBatch({...delivery,uncertain:delivery.missing});
            if (tag === 'sendMarkdown' && delivered > 0) {
                try { confirmPlatformDelivery({ dataRoot: dataRootOf(this.config), appId: this.config.appId, target: _record.replyTarget }); } catch { /* 台账失败不影响已发出的回复 */ }
            }
        }
        catch (err) {
            this.logger.error(`im-qqbot: ${tag} failed: ${err instanceof Error ? err.message : String(err)}`);
            if (tag === 'sendMarkdown') {
                try { recordSendUncertain({ dataRoot: dataRootOf(this.config), appId: this.config.appId, target: _record.replyTarget, reason: 'send_failed_unknown' }); } catch { /* ignore */ }
            }
        }
    }
}
/** 工具参数摘要(详细主动推送用): 压成一行并截断 */
function summarizeArgs(rawArgs) {
    const s = String(rawArgs ?? '').slice(0,1024).trim();
    if (s === '' || s === '{}')
        return '';
    const one = s.replace(/\s+/g, ' ');
    return `(${one.length > 60 ? `${one.slice(0, 60)}…` : one})`;
}
/**
 * 创建出站事件处理器
 *
 * 返回一个 handler 函数，应注册到 ctx.on('session/event', handler)。
 * toolsRegistry 用于工具结果的结构化展示（参考 dsh-TUI 的 presentResult）。
 */
/**
 * 返回一个 handler 函数，应注册到 ctx.on('session/event', handler)。
 * toolsRegistry 用于工具结果的结构化展示（参考 dsh-TUI 的 presentResult）。
 *
 * 额外带 `routeStreamFrame`：把宿主瞬态流式帧（agent/assistant-stream）喂给同一套出站缓冲。
 */
export function createOutboundHandler(manager, bot, config, logger, toolsRegistry) {
    const router = new OutboundRouter(manager, bot, config, logger, toolsRegistry);
    const handler = ((session, event) => router.route(session, event));
    handler.routeStreamFrame = (agentId, delta) => router.routeStreamFrame(agentId, delta);
    const detach = record => router.detach(record);
    manager.onSessionDetached = detach;
    const replyWork=(target,text)=>bot.sendMarkdown(target,text);
    manager.replyWork=replyWork;
    handler.dispose = () => {
        if (manager.onSessionDetached===detach) delete manager.onSessionDetached;
        if (manager.replyWork===replyWork) delete manager.replyWork;
        router.dispose();
    };
    return handler;
}
//# sourceMappingURL=outbound.js.map
