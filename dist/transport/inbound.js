import {recordProcessing} from '../features/ha-inbox.js';
import { join as workDir } from 'node:path';
import { getScheduleStore as workStore } from '../features/schedule-store.js';
import { noteWorkSignal } from '../features/schedule-events.js';
import { workIntent } from '../features/work-intent.js';
import { prepareWork, beginWork, interruptWork, workKey, actorKey } from '../features/work-goals.js';
import * as turnBudget from '../features/resource-budget.js';
import {budget, prepareInbound, reserveTurn, submitTurn, releaseTurn} from '../features/resource-budget.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { skipSilentAppend } from '../session/surface-guard.js';
import { clearGroupHistory } from '../features/history-store.js';
import { traceContextless } from '../features/contextless-store.js';
import { applyInjectRules } from './inject-rules.js';
import { inferMediaKind, mediaKindLabel } from './media-kind.js';
import { replaceBotMention, mentionsOthers } from '../shared/mention-clean.js';
import { formatSenderName, formatHistorySenderName } from '../shared/sender-label.js';
import { resolveMentionNames } from '../features/chat-ledger.js';
import { MK, QUOTE_BEGIN_ALL, QUOTE_END_ALL, findFirstMarker, findLastMarker, escapeBlockMarkers, stripBlockMarkers } from './markers.js';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { claimPendingIntro, consumePendingIntro } from '../features/session-rotate.js';
import { registerMsgIndex } from './msg-index.js';
import { createValueScorer, appendScoreLog, OTHER_MENTION_PENALTY } from '../features/value-score.js';
import { getStickerStore, computeDHash } from '../features/sticker-store.js';
import { lookupImagePath, rememberImagePath } from '../features/image-path-cache.js';
import { extractFaceImageUrls, slimQuoteText } from './quote-text.js';
import { lookupMsgContent, rememberMsgContent } from './msg-content-cache.js';
import { appendMsgHistory, readMsgHistory, stripInjectedBlocks as plainWorkText } from '../features/msg-history.js';
import { trackInbound, discardInbound, catchupEnabled } from '../features/catchup.js';
import { recordImageUrl, lookupStickerIdByUrl } from '../features/image-url-ledger.js';
import { pushQuote } from '../features/quote-cache.js';
import { computeRelevance, touchAffinity, classifyEmo, getAffinityEntry, memoryStrength } from '../features/local-signals.js';
import { touchDaily } from '../features/intimacy-ledger.js';
import { noteLastSender, attitudeOf, attitudeRange, attitudeGateFor, ATTITUDE_GATE_ENABLED } from '../features/attitude.js';
import { confidentEmo } from '../features/four-source.js';
import { AGG_SCORE_MODE, weightedAggregate } from '../features/agg-score.js';
import { recallLines, setPendingMemo, countWroteToday } from '../features/people-memo.js';
import { detectSelfDisclosure, selfDisclosureHint, bumpHint } from '../features/self-disclosure.js';
import { createLocalEmbedder } from '../features/local-embed.js';
import { queueFollowup, flushQueuedFollowup, shouldQueueInbound } from '../features/queued-followup.js';
import { registerIntent, recordIntentState, recordModelTurnEnd, traceIdFor } from '../features/intent-delivery.js';
/**
 * 派发幂等闸（2026-12-13）：同一条入站消息**只允许叫醒一次回合**。
 *
 * 上游有 inbound-dedupe（按 messageId + 内容指纹）和 debounce 窗口去重，正常路径走不到这里；
 * 但还有几条旁路会直接调 `handleInbound`（工具注入 / 跨会话 / 补回），一旦同一帧从两条路
 * 进来，就会各 followup 一次 → 同一句话回两遍。这里按「会话 + 消息」做最后一道防线。
 * TTL 10 分钟、条数封顶 5000，纯内存（重启清零，重启后 dedupe 落盘仍会兜第一层）。
 */
const DISPATCH_GUARD_TTL_MS = 10 * 60 * 1000;
const dispatchedKeys = new Map();
function dispatchKeyOf(scope, peerId, msg, appId) {
    scope = JSON.stringify([appId,scope]);
    const id = String(msg?.messageId ?? '').trim();
    if (id)
        return `${scope}:${peerId}:id:${id}`;
    // 合成消息（无 messageId）：正文 + 服务器时间戳 / 到达时刻，避免同一条注入被回两次
    const content = String(msg?.content ?? '').trim();
    if (!content)
        return '';
    const tsRaw = msg?.timestamp;
    const ts = typeof tsRaw === 'number' ? tsRaw : Date.parse(String(tsRaw ?? ''));
    const stamp = Number.isFinite(ts) ? ts : Math.floor(Date.now() / 5000);
    return `${scope}:${peerId}:c:${createHash('sha1').update(`${stamp}|${content.slice(0, 300)}`).digest('hex').slice(0, 16)}`;
}
/** true = 这条已经在别的路径派发过，本次应跳过 */
function alreadyDispatched(key) {
    if (!key)
        return false;
    const now = Date.now();
    const prev = dispatchedKeys.get(key);
    if (typeof prev === 'number' && now - prev < DISPATCH_GUARD_TTL_MS) {
        dispatchedKeys.set(key, now);
        return true;
    }
    dispatchedKeys.set(key, now);
    // 顺带清过期项（表大时一次清一批，避免每次都全量遍历）
    if (dispatchedKeys.size > 5000) {
        for (const [k, ts] of dispatchedKeys) {
            if (now - ts >= DISPATCH_GUARD_TTL_MS)
                dispatchedKeys.delete(k);
            if (dispatchedKeys.size <= 4000)
                break;
        }
    }
    return false;
}
/** 小传注入节流(同一人 24h 内不重复): uid → 上次注入时间 */
const memoInjectAt = new Map();
/** 每会话"上次注入的群时间头"（同分钟不重复注入，省 token） */
const lastGroupTimeHead = new Map();
/**
 * 群消息时间头：同一会话**同一分钟内只注入一次**。
 *
 * 2026-10-01 主人要求（省 token）：「同一分钟的消息或聚合消息不重复显示时间」。
 * 原来每轮入站都无条件在最前面加 `[YYYY-MM-DD 周X HH:MM]` —— 同一分钟里连发几轮 / 聚合一波，
 * 上下文里就堆出好几行一模一样的时间头（每行 ~25 字符，纯浪费）。
 * 现在同分钟内的后续回合不再重复注入：时间信息不变（最近那条时间头就是当前时间），信息量零损失。
 *
 * @param cache 会话 → 上次时间头（进程内缓存，重启自然清空 → 重启后第一条会重新带上）
 * @returns 要注入的时间行（形如 `[2026-10-01 周四 20:47]`），本次不需注入时返回 null
 */
export function groupTimeHead(cache, scope, peerId, now = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
    const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${wd} ${p(now.getHours())}:${p(now.getMinutes())}`;
    const key = `${scope}:${peerId}`;
    if (cache.get(key) === stamp)
        return null;
    cache.set(key, stamp);
    return `[${stamp}]`;
}
// ── 主处理函数 ──
/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 */
export async function handleInbound(rawMsg, manager, config, logger, state) {
    const peer = rawMsg.kind==='group' ? rawMsg.groupOpenid ?? rawMsg.senderId : rawMsg.senderId;
    const key = JSON.stringify([config.appId,rawMsg.kind,peer]);
    try {return await prepareInbound(key,()=>processInbound(rawMsg, manager, config, logger, state));}
    catch (error) {
        if (error?.code==='QQBOT_BUSY') {
            logger.warn?.('[resource] 入站已满，请延后重试');
            // 聚合窗仍有自己的重试，不在这里重复落库。直达的真人文本沿用既有补答准入。
            if (!state?.resourceWindow && !rawMsg.attachments?.length && catchupEnabled(config)
                && rawMsg.messageId && rawMsg.senderId && rawMsg.content) {
                trackInbound({dataRoot:dataRootOf(config),appId:config.appId,scope:rawMsg.kind,peerId:peer,
                    senderId:rawMsg.senderId,id:rawMsg.messageId,text:String(rawMsg.content),bot:rawMsg.senderIsBot,
                    mentioned:state?.mention?.wasMentioned===true,logger});
            }
        }
        throw error;
    }
}

async function processInbound(rawMsg, manager, config, logger, state) {
    const msg = rawMsg;
    const scope = msg.kind === 'group' ? 'group' : 'c2c';
    const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
    const mwState = (state ?? {});
    const intentRoot = (() => { try { return dataRootOf(config); } catch { return undefined; } })();
    const _traceId = String(mwState.traceId || msg.traceId || traceIdFor({ appId: config.appId, scope, peerId, msgId: msg.messageId }));
    const _qqOriginals = (Array.isArray(mwState.qqOriginals) ? mwState.qqOriginals : [])
        .map(o => ({
            msgId: String(o?.msgId ?? o?.messageId ?? ''),
            scope: String(o?.scope ?? scope),
            targetId: String(o?.targetId ?? peerId),
            requester: String(o?.requester ?? o?.senderId ?? ''),
            senderId: String(o?.senderId ?? o?.requester ?? ''),
            senderName: String(o?.senderName ?? ''),
            wasMentioned: o?.wasMentioned === true,
            traceId: String(o?.traceId ?? ''),
            role: String(o?.role ?? 'current'),
        }))
        .filter(o => o.msgId);
    if (!_qqOriginals.length) {
        _qqOriginals.push({
            msgId: String(msg.messageId ?? ''), scope, targetId: String(peerId ?? ''),
            requester: String(msg.senderId ?? ''), senderId: String(msg.senderId ?? ''),
            senderName: String(msg.senderName ?? ''), wasMentioned: mwState.mention?.wasMentioned === true,
            traceId: _traceId, role: 'current',
        });
    }
    const _intentIds = _qqOriginals.map(o => o.msgId).filter(Boolean);
    const _intentState = (stateName, reason, extra = {}) => {
        if (!intentRoot || !config.appId || !_intentIds.length) return;
        try {
            recordIntentState({ dataRoot: intentRoot, appId: config.appId, scope, peerId, ids: _intentIds, state: stateName, reason, traceId: _traceId, ...extra });
        }
        catch { /* 台账失败不影响主流程 */ }
    };
    if (msg.messageId && !msg.senderIsBot && manager.scheduleDataDir) {
        try { noteWorkSignal(workStore(manager.scheduleDataDir),config.appId,scope,peerId,plainWorkText(msg.content),msg.messageId); }
        catch { logger.warn('[schedule] 未能记录目标关键词'); }
    }
    // Index only a real dispatch, never an archive mirror or a suppressed message.
    const trackForRecovery = () => {
        if (_kind !== 'text' || !catchupEnabled(config)) return;
        trackInbound({dataRoot:dataRootOf(config),appId:config.appId,scope,peerId,
            senderId:msg.senderId,id:msg.messageId,text:_text,bot:msg.senderIsBot,
            mentioned:mwState.mention?.wasMentioned === true,logger});
    };
    const replyTarget = {
        scope,
        targetId: peerId,
        msgId: msg.messageId,
        appId: config.appId,
        traceId: _traceId,
        requester: String(msg.senderId ?? ''),
        originals: _qqOriginals,
    };
    if (intentRoot && config.appId && !msg.senderIsBot) {
        try {
            for (const o of _qqOriginals) {
                if (!o.msgId) continue;
                registerIntent({
                    dataRoot: intentRoot, appId: config.appId, scope: o.scope || scope,
                    peerId: o.targetId || peerId, msgId: o.msgId,
                    traceId: o.traceId || (o.role === 'current' ? _traceId : ''),
                    requester: o.requester || o.senderId || '',
                });
            }
        }
        catch { /* 台账失败不影响入站 */ }
    }
    // 2026-10-20 判消息类型 + 写消息历史台账（主人定：按会话分目录 + 一天一个文件 + 保留 7 天）
    // ★ 为什么放这里：群消息先经 debounce 中间件攒窗口，它会 **consume**（不 next）后再调 handleInbound，
    //   所以写在 bot.on('message') 里根本不会执行（实测：台账里只有机器人自己的消息、自动撤回不动）。
    //   handleInbound 才是"消息确实进来了"的唯一必经点。
    let _kind = 'text';
    let _text = '';
    try {
        const _atts = Array.isArray(msg.attachments) ? msg.attachments : [];
        const _ct = (a) => String(a?.content_type ?? '');
        _kind = _atts.length === 0
            ? 'text'
            : _atts.some((a) => /image/i.test(_ct(a))) ? 'image'
                : _atts.some((a) => /audio|voice|silk/i.test(_ct(a))) ? 'voice'
                    : _atts.some((a) => /video/i.test(_ct(a))) ? 'video'
                        : 'file';
        _text = _kind === 'text' ? String(msg.content ?? '') : `[${_kind}]`;
        appendMsgHistory(scope, String(peerId ?? ''), {
            id: String(msg.messageId ?? ''),
            s: String(msg.senderId ?? ''),
            n: String(msg.senderName ?? msg.senderId ?? ''),
            t: Date.now(),
            k: _kind,
            x: _text,
            ...(msg.senderIsBot ? { bot: true } : {}),
        });
    }
    catch { /* 台账失败不影响主流程 */ }
    // 执行书 v14 P0-A.1：在准入/去重之后、首个可能失败的模型依赖（getOrCreate）之前
    // 留存可恢复事实。若会话创建失败，这条消息仍在待答库里，可由补答巡检恢复；
    // 后面明确静默/重复派发时会用 discardInbound 标成 silent，不会冒充漏答。
    trackForRecovery();
    const discardForRecovery = (reason) => {
        if (reason !== 'work' && reason !== 'duplicate-dispatch') _intentState('no_reply', String(reason || 'silent'));
        if (config?.catchup?.enabled === false) return;
        discardInbound({dataRoot:dataRootOf(config),appId:config.appId,scope,peerId,
            senderId:msg.senderId,id:msg.messageId,logger},reason);
    };
    // （自动撤回已由 middleware-setup.ts 里"debounce 之前"的中间件负责，这里不再重复）
    // ── 读取中间件已下载的文件（attachmentProcessor 写入 state.downloadedFiles） ──
    const downloaded = mwState.downloadedFiles ?? [];
    // ── 组装 agentBody（对齐 openclaw-qqbot body-assembler） ──
    // 引用消息短消息号(2026-09-13 主人定): 入站登记到本地台账({dataRoot}/.qqbot/msg-index/{peer}/refs.json),
    // 注入**短号**(如 #0913a)替代长 msg_id 省 token; 出站 [rf:短号] 再查表还原完整 id。
    const refEnabled = config.messageReference !== false;
    let msgRef = '';
    if (refEnabled && msg.messageId) {
        try {
            msgRef = registerMsgIndex(dataRootOf(config), scope, peerId, msg.messageId, {
                senderId: msg.senderId,
                senderName: msg.senderName,
            });
        }
        catch { /* 台账落盘失败不影响消息流 */ }
    }
    // ⚠️ 2026-09-24 修复「当前消息的图片只显示长 URL、拿不到本地路径」(主人多次反馈)：
    //   原代码顺序是 assembleAgentBody(拼消息，其中 Layer4 会查 lookupImagePath) **之后**
    //   才做图片预检并 rememberImagePath —— 等于拼消息时缓存永远是空的，只能回退 QQ 长 URL；
    //   而缓存要到下一条消息(历史)才生效，所以"历史里有本地路径、当前消息没有"。
    //   这里在拼消息**之前**先补一次预检：下载 → sha256(直查) → dHash(相似) → 查图库 → 命中就把 URL→本地路径记进缓存。
    //   2026-12-29：同一消息只做这一次预检（sha1 精确 + dHash 相似 + 读盘都在这里算完），结果挂到 mwState._imgPreflight，
    //   后面的评分/提示段直接复用 —— 之前两段各自下载/算哈希，新图一次消息要下载两遍、算两遍哈希。
    try {
        const _imgUrls = [];
        for (const _a of (Array.isArray(msg.attachments) ? msg.attachments : [])) {
            const _u = String(_a?.url ?? '').trim();
            const _ct = String(_a?.content_type || _a?.contentType || _a?.type || '').toLowerCase();
            if (_u && /image/.test(_ct) && !_imgUrls.includes(_u))
                _imgUrls.push(_u);
        }
        const _first = config.localModel?.attachmentPassthrough?.image === false ? undefined : _imgUrls[0];
        if (_first) {
            const _stickerDir = stickerDirOf(config);
            const _store = getStickerStore(_stickerDir);
            const _pre = await preflightMessageImage(_first, _store, _stickerDir, logger);
            mwState._imgPreflight = _pre;
            if (_pre.libItem?.id) {
                const _p = _store.pathOf(_pre.libItem.id);
                if (_p)
                    logger.info(`[img-path] 预检命中，本条消息将带本地路径: ${_p}`);
            }
        }
    }
    catch (e) {
        logger.warn(`im-qqbot: 拼消息前的图片预检失败(不影响主流程): ${e instanceof Error ? e.message : String(e)}`);
    }
    // 2026-10-01: 登记"这条消息的文本 + 图片本地路径"，供**别人引用它**时还原
    //   （QQ 引用纯图片给不出图，只能自己记；见 transport/msg-content-cache.ts）
    //   ⚠️ 位置讲究：必须在上面那次"图片预检"(会 rememberImagePath) **之后** —— 那时查缓存才有本地路径。
    try {
        const _mi = String(msg.msgIdx ?? '').trim();
        if (_mi) {
            const _imgs = [];
            for (const _a of (Array.isArray(msg.attachments) ? msg.attachments : [])) {
                const _url = String(_a?.url ?? '').trim();
                if (!_url)
                    continue;
                // ⚠️ 2026-10-01: 用**两级解析**（内存缓存 → 图库台账反查）——
                //   台账是落盘的、跨重启/超 TTL 也命中；只查内存缓存的话（TTL 1h），
                //   稍早的图就记不下本地路径了（主人实测：引用的图明明在图库里，却没转成本地路径）。
                const _lp = resolveImageLocalPath(_url, stickerDirOf(config));
                if (_lp && !_imgs.includes(_lp))
                    _imgs.push(_lp);
            }
            const _txt = String(msg.content ?? '').trim();
            rememberMsgContent(dataRootOf(config), `${scope}:${peerId}`, _mi, {
                ...(_txt ? { t: _txt.slice(0, 200) } : {}),
                ...(_imgs.length ? { imgs: _imgs } : {}),
                ...(msg.messageId ? { m: String(msg.messageId) } : {}),
                ...(msg.senderId ? { s: String(msg.senderId) } : {}),
                ...(msg.senderName ? { n: String(msg.senderName) } : {}),
                k: _imgs.length > 0 ? 'image' : (_txt ? 'text' : 'file'),
            });
        }
    }
    catch { /* 台账失败不影响主链 */ }
    const assembled = assembleAgentBody(msg, mwState, scope, logger, downloaded, refEnabled, msgRef, dataRootOf(config), stickerDirOf(config));
    let agentBody = assembled?.body;
    if (!agentBody) {
        discardForRecovery('empty-body');
        return;
    }
    // 条件注入规则(配置化): 消息含图/链接/自定义条件时追加 [系统提示]。
    // 含内置读图兜底(未配置 hasImage 规则时自动生效, 行为与旧写死版一致)。
    // ⚠️ 本地手改功能（曾被重编译冲掉），改完务必保持 src 与部署 dist 同步。
    agentBody = applyInjectRules(agentBody, msg, config.injectRules, logger, config.imageHint !== false);
    // 群友自述 → 临时提醒她"可以记一条"（2026-09-14 主人定：按关键词命中，**零常驻开销**）
    //   为什么不常驻：主人定过"用法不写进守则，常驻注入每轮都占 token"。
    //   为什么敢用关键词：误报代价极小（最多多记一条，能删；一天只有 3 条额度），漏报也无害（下次再说还会触发）。
    //   ⚠️ 候选**不止"当前那条"**（主人 2026-09-14 问"和消息聚合什么关系"）：
    //     消息聚合/批派发时，窗口里前面几条在 mwState.history 里 —— 群聊的 msg.content 只装**最后一条**
    //     （私聊才是多条拼接）。所以两边都扫、取最近 5 条，与价值评分"取最高"的口径一致（见下方评分段）。
    //     更早的历史不进候选：否则会为几天前的老消息反复提醒同一条。
    try {
        const candidates = [
            { text: String(msg.content ?? ''), senderId: msg.senderId, senderName: msg.senderName },
        ];
        if ((mwState.aggregated === true || mwState.batchDispatch === true) && Array.isArray(mwState.history)) {
            for (const h of mwState.history.slice(-5)) {
                const e = h;
                const t = cleanTextForScore(String(e.content ?? ''));
                if (t && typeof e.senderId === 'string') {
                    candidates.push({
                        text: t,
                        senderId: e.senderId,
                        senderName: typeof e.senderName === 'string' ? e.senderName : undefined,
                    });
                }
            }
        }
        for (const c of candidates) {
            const hit = detectSelfDisclosure(c.text);
            if (!hit)
                continue;
            const personKey = `person:${c.senderId}`;
            if (countWroteToday(personKey) > 0)
                continue; // 这人今天已经记过 → 不唠叨
            // 只有"她在意的人"才提醒（主人 2026-09-14 定）：
            //   "每个人都提醒记录会不会太耗费 token…限制只有好感度高了才提醒，其余靠模型自觉，这样才真实"。
            //   口径 = 好感度占其**范围**的比例 ≥ 20%（即"亲近"档；范围随熟识度变，陌生人 ±1 所以更容易达标）。
            //   没达标的不提醒 —— 靠她自觉（真在意的人，她本来就会留神）。
            const dRoot = dataRootOf(config);
            const att = attitudeOf(dRoot, personKey);
            const affEntry = getAffinityEntry(dRoot, personKey);
            const f = affEntry ? memoryStrength(affEntry) : 0;
            const ratio = (att?.a ?? 0) / attitudeRange(f);
            if (ratio < 0.2)
                continue;
            if (!bumpHint(personKey))
                continue; // 每人每天最多提醒 2 次
            agentBody = `${agentBody}\n\n${selfDisclosureHint(hit, c.senderName || c.senderId)}`;
            logger.debug(`[小传提醒] 命中"${hit.matched}": ${c.senderName || (c.senderId ? String(c.senderId).slice(0, 8) + '…' : '')}`);
            break; // 一轮最多提醒一条，别刷屏
        }
    }
    catch { /* 提醒失败不影响主链 */ }
    // 群聊时间戳(原"群守则"拼接位): 守则已迁 systemPrompt.section(session-manager 装配期注册,
    // 每请求进 system, 不再每轮塞 user 历史); 此处改为注入当前系统时间, 让 AI 每轮知道日期/星期/时刻。
    // 2026-09-15 省 token: 去掉"当前时间"四个字(上下文里一看就懂), 一条省 ~4 token。
    // 2026-10-01 省 token(主人要求): **同一分钟只注入一次** —— 同分钟连发几轮/聚合一波时,
    //   重复的时间头(每行 ~25 字符)没有信息量, 直接省掉。见 groupTimeHead()。
    if (scope === 'group') {
        const _head = groupTimeHead(lastGroupTimeHead, scope, peerId, new Date());
        // 2026-10-31 主人拍板「时间头垫底」：放开头会让每轮首 token 都变（prompt 缓存全废），
        //   放在消息末尾同样能让 AI 知道当前时间，且不破坏前缀缓存命中。
        if (_head)
            agentBody = `${agentBody}\n${_head}`;
    }
    logger.debug(`Processing: scope=${scope} peerId=${peerId} body="${agentBody.slice(0, 200)}"`);
    // ── 获取或创建会话 ──
    let record;
    try {
        record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget);
    }
    catch (err) {
        const _msg1 = err instanceof Error ? err.message : String(err);
        logger.error(`ERROR creating session: ${_msg1}`);
        // 2026-10-23 修（真机 harness.log 里每条消息一次的 "already exists"）：
        //   resume 失败 → create 撞上宿主里同 id 的会话 ⇒ 抛错 ⇒ 这里原来直接 return，
        //   把用户刚发的整条消息静默吞掉（这就是"漏消息"的一条真因）。
        //   改成：换一个 sessionId 重开（forceNew）。宁可这段历史另起一档，也不丢消息。
        // [qqbot-mod] retry2 —— 先普通重试两次（不换 id、不丢历史），最后才 forceNew
        let _ok = false;
        for (const _wait of [300, 700]) {
            try {
                await new Promise((r) => setTimeout(r, _wait));
                record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget);
                logger.warn(`getOrCreate 第 ${_wait}ms 普通重试成功（会话没换）: ${_msg1}`);
                _ok = true;
                break;
            }
            catch (_e) {
                logger.warn(`getOrCreate 第 ${_wait}ms 普通重试仍失败: ${_e instanceof Error ? _e.message : String(_e)}`);
            }
        }
        if (!_ok) {
            try {
                record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget, { forceNew: true });
                logger.warn(`getOrCreate 自愈成功(最后手段：已轮换 sessionId 重开): ${_msg1}`);
            }
            catch (err2) {
                logger.error(`ERROR creating session (重试失败，符合条件的文本保留待补答): ${err2 instanceof Error ? err2.message : String(err2)}`);
                return;
            }
        }
    }
    // ── 工具自愈：setup 竞态漏装时补注册通道工具(幂等,几乎零开销) ──
    try {
        await manager.ensureChannelTools(record);
    }
    catch (err) {
        logger.debug(`ensureChannelTools error: ${err instanceof Error ? err.message : String(err)}`);
    }
    // ── qqChannel 上下文自愈: 恢复会话可能没 provide, 工具按本实例路由图库/定时需要它(幂等) ──
    try {
        await manager.ensureChannelContext(record);
    }
    catch (err) {
        logger.debug(`ensureChannelContext error: ${err instanceof Error ? err.message : String(err)}`);
    }
    // ── 守则/身份 context 注册自愈(幂等; 重启恢复会话也覆盖, 保证 systemPrompt.context 注入生效) ──
    try {
        await manager.ensureGroupRules(record);
    }
    catch (err) {
        logger.debug(`ensureGroupRules error: ${err instanceof Error ? err.message : String(err)}`);
    }
    // ── 构建 UserMessage → followup / (nothink) append 不唤醒 ──
    // ⚠️ 2026-09-13 修(主人问"你看到了吗"): 图片预检提示是在**下面的评分段**才追加到 agentBody 的,
    //    而这里 message 早就创建好了(用旧文本) → 提示改了变量却没进上下文。故 message 改为 let,
    //    评分段若追加过提示会重建一次(见后面 `message = createUserMessage(...)`)。
    // ── 提交 B：会话轮换后的「上一段要点」前置（默认关，sessionRotate=true 才会有内容）──
    //   轮换是在 getOrCreate 里发生的，这里拿到的 record 已经是新档 → 首条消息带上前缀，
    //   让新会话开局就知道上一段聊了什么、有哪些相关记忆。取走即清，绝不会重复注入。
    let _introClaim = null;
    let _introSessionKey = '';
    if (config.sessionRotate === true) {
        try {
            _introSessionKey = manager.sessionKey(scope, peerId);
            _introClaim = claimPendingIntro({
                dataRoot: dataRootOf(config),
                sessionKey: _introSessionKey,
                sid: record.sessionId,
            });
            if (_introClaim?.intro) {
                agentBody = _introClaim.intro + '\n\n' + agentBody;
                traceContextless('[rotate] 已给新会话首条消息加前缀(待接收确认): ' + _introClaim.intro.length + ' 字');
            }
        }
        catch (err) {
            logger.debug(`[rotate] intro 注入失败(忽略): ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // v22：只在消息被宿主确认接收（followup / append / 入队）后消费；失败保留待下次安全入站恢复
    const dispatch = async () => {
        const agent=record.agent;
        let lease;
        try {
            lease=await reserveTurn(record,agent,true);
            if (!lease) throw Error('会话已释放');
            if (record.turnActive) throw Error('会话已被其他入口唤醒');
            if (!beginWork(record,replyTarget)) { releaseTurn(record,lease); return; }
            record.replyTarget=replyTarget;
            record.lastInboundAt=Date.now();
            const pending=submitTurn(lease,message,logger);
            if (pending) await pending;
            _intentState('submitted', 'host_accepted');
        } catch (e) {
            if (lease) releaseTurn(record,lease);
            _intentState('rejected', 'host_rejected');
            recordProcessing(dataRootOf(config),config.appId,replyTarget,[replyTarget.msgId],'rejected',logger);
            interruptWork(replyTarget[workKey],'宿主拒绝了本轮执行');
            if(record[workKey]===replyTarget[workKey]) delete record[workKey];
            if(replyTarget[workKey]) {
                await manager.replyWork?.(replyTarget,'宿主拒绝执行，目标 #'+replyTarget[workKey].id+' 已暂停。');
                return;
            }
            // A rejected admission must not suppress a later safe redelivery of this message.
            dispatchedKeys.delete(dispatchKeyOf(scope,peerId,msg,config.appId));
            throw e;
        }
    };
    const consumeIntro = () => {
        if (!_introClaim || !_introSessionKey)
            return false;
        try {
            const done = consumePendingIntro({
                dataRoot: dataRootOf(config), sessionKey: _introSessionKey,
                sid: record.sessionId, claim: _introClaim.claim,
            });
            if (done)
                _introClaim = null;
            return done;
        }
        catch { return false; }
    };
    let content = [{ type: 'text', text: agentBody }];
    let message = createUserMessage({
        content,
        source: { kind: 'user' },
    });
    // ── 本地小模型价值评分(2026-09-13 主人定, 零 token) ──
    // 群聊消息先本地打分: log=只记录分数(观察期, 不改行为) / block=低分不唤醒(消息仍 append 进上下文, 不丢)
    // ⚠️ 2026-09-13 会话级(主人要求"单会话设置就得能单独设"): 先算**本会话生效值** ——
    //    localModel.overrides["group:<gid>"] 优先, 没有则继承账号级默认。
    {
        const lmCfg = config.localModel;
        const ovKey = `${scope}:${peerId}`;
        const ovRaw = (lmCfg?.overrides && typeof lmCfg.overrides === 'object'
            ? lmCfg.overrides[ovKey]
            : undefined) || {};
        const gate = ovRaw.valueGate ?? lmCfg?.valueGate ?? 'log';
        // ⚠️ 2026-09-27 诊断（主人反馈"评分门槛失效、所有消息都放行"）：
        //   gate 不是 'block' 时 inbound 不拦任何消息（见本文件 770 行），所以必须确认这里读到了什么。
        try {
            const allKeys = (lmCfg?.overrides && typeof lmCfg.overrides === 'object')
                ? Object.keys(lmCfg.overrides) : [];
            traceContextless('[gate] ovKey=' + ovKey
                + ' 命中=' + (ovRaw && Object.keys(ovRaw).length > 0 ? 'yes' : 'NO')
                + ' → gate=' + gate
                + ' 账号级gate=' + String(lmCfg?.valueGate)
                + ' 会话级valueGate=' + String(ovRaw.valueGate)
                + ' | overrides里的key=' + JSON.stringify(allKeys)
                + ' | localModel存在=' + (lmCfg ? 'yes' : 'NO'));
        }
        catch { /* trace 失败不影响主流程 */ }
        const baseMin = typeof ovRaw.valueMinScore === 'number'
            ? ovRaw.valueMinScore
            : (typeof lmCfg?.valueMinScore === 'number' ? lmCfg.valueMinScore : 0.5);
        // ── 好感度怎么影响"叫醒判定"（2026-09-14 主人定稿：**加在分数上，不动门槛**）──
        //   主人原话："是不是不应该加减门槛，而是加减消息的最终评分数值？"
        //   对 —— 数学上等价（score+off ≥ min  ⟺  score ≥ min−off），但**语义干净得多**：
        //     · 门槛 = 主人设的标准，保持纯粹（你设 0.9 就是 0.9，不会被偷偷改）
        //     · 偏移加在"这句话在她眼里值多少"上：越亲近越值（正分）、越疏远越不值（负分）
        //     · 原始分不被污染、偏移单独记，审计一目了然
        //   ⚠️ 符号（2026-09-14 修）：偏移 = **+0.1 × 好感占比** —— 亲近加分、冷淡减分。
        //      之前照搬"门槛版"的 −0.1×ratio，冷淡反而 [+0.06] 加分（更容易被叫醒），语义全反。
        //   红线：负档也只是"少理/少主动"，绝不冷落 / 阴阳 / 攻击。开关 ATTITUDE_GATE_ENABLED 可一键回滚。
        const minScore = baseMin;
        let attTier;
        let attOff = 0;
        if (ATTITUDE_GATE_ENABLED) {
            try {
                const g = attitudeGateFor(dataRootOf(config), `person:${msg.senderId}`);
                attTier = g.tier;
                attOff = g.offset;
            }
            catch { /* 算不出 → 不偏移 */ }
        }
        const lmOn = (ovRaw.enabled ?? lmCfg?.enabled) !== false;
        if ((scope === 'group' || scope === 'c2c') && lmOn && gate !== 'off') { // ★ c2c 修复: 私聊原本被整块跳过, 从不评分/不写日志/不拦截
            const mentioned = mwState.mention?.wasMentioned === true;
            // ★ 2026-10-12：**forceWake 是入站扩展的显式覆盖**（`{dataRoot}/.qqbot-extensions/inbound/*.mjs`
            //   里 `ctx.forceWake()` 写的 `ctx.state.qqInboundForceWake`）。
            //   语义 = "这条必须进站"：跳过一切"值不值得回"的判断（价值评分拦截、免@放行、群冷却等待都在内）。
            //   它**不伪造 @**：`mentioned` 仍如实为 false ⇒ 上下文里不会多出假的 (@you)，
            //   聚合加权/点名豁免这些读 mentioned 的地方照旧不受影响。
            //   没有扩展调用 forceWake 时该值恒为 undefined ⇒ 下面三处判定与改动前**逐字一致**（零回归）。
            const forced = mwState.qqInboundForceWake === true || msg.forceWake === true;
            // 这条消息 @ 的是**别人**(不是她)吗？—— 2026-09-15 主人修正的扣分依据（判据见 mentionsOthers 的注释）
            const mentionedOthers = mentionsOthers(msg.mentions, mentioned);
            try {
                const scorer = createValueScorer({
                    dataRoot: dataRootOf(config),
                    modelDir: lmCfg?.modelDir || undefined,
                    logger,
                });
                scorer.warmup(); // 后台预热(幂等): 首次入站不等两次加载, 之后零开销
                // 评分输入清洗(2026-09-13 主人定): 剥掉合并转发/引用块的结构标记, 只留真实语义。
                // 引用消息的**被引用原文**单独算一次分, 与当前消息取较高者(她在回应那句话 → 往往也需要她参与)。
                const rawContent = String(msg.content || '');
                // 引用块切分(认新旧标记: 新 [引]…[/引], 老 [Quoted message begins]…[ends])
                // ⚠️ 用"第一个 begin + 最后一个 end"(不用非贪婪) —— 否则原文里自带标记时会截错(2026-09-13 踩过)
                const _qb = findFirstMarker(rawContent, QUOTE_BEGIN_ALL);
                const _qe = findLastMarker(rawContent, QUOTE_END_ALL);
                const _quoteOk = Boolean(_qb && _qe && _qe.idx > _qb.idx);
                const quotedInner = _quoteOk ? rawContent.slice(_qb.idx + _qb.len, _qe.idx) : undefined;
                const quotedFull = _quoteOk ? rawContent.slice(_qb.idx, _qe.idx + _qe.len) : undefined;
                const currentRaw = quotedFull ? rawContent.replace(quotedFull, ' ') : rawContent;
                // ⚠️ 2026-09-15 修（主人："语音转文字消息没有参与评分吗"）：
                //   转录文字原来**只进 userContent**（给 AI 看的那份），而评分用的是 msg.content →
                //   语音消息在评分链里永远是"无文字"（score=无），哪怕它被清清楚楚转成了文字 ✗
                //   现在把转录并入评分文本：语音里说的话，跟打字说的话**一样参与"值不值得接"的判断**。
                const voiceForScore = extractVoiceTexts(msg.attachments, mwState.processedAttachments, logger)
                    .map((v) => v.text)
                    .filter((t) => t.trim() !== '')
                    .join(' ');
                const plain = cleanTextForScore([currentRaw, voiceForScore].filter((s) => s !== '').join(' '));
                const quotedPlain = quotedInner !== undefined ? cleanTextForScore(quotedInner) : '';
                // ── 图片消息(2026-09-13 主人定 a+b + B预检) ──
                // 小模型只认文字 → 图片本身没法直接评分。三条路都用上:
                //   a) 纯图片也**记一条**(标 📷, 不可评分, 默认不拦)
                //   b) 图**已在库** → 借它的 tags+desc 当文字评分(零成本; 能判出"这张她会接")
                //   B) 注入提示: 已收藏过/新图 —— ⚠️ 实测 QQ 的 fileid **也会变**(2026-09-13 主人重发同图暴露,
                //      两次 fileid 只有前 40 字符相同) → 唯一恒定的是**图片字节哈希**(库 id = sha1 前 12 位),
                //      所以预检 = 下载到临时文件 → sha1 → 查库 → 用完删。
                const imgUrls = [];
                /**
                 * 附件按**类型**归类（2026-09-15 主人："视频和文件不算是图片，为什么也默认唤醒了？"）。
                 *
                 * 原来只有 `imgUrls`，收集条件是「content_type 含 image」**或**「URL 长得像 QQ 多媒体下载链接」——
                 * 那个 `||` 让视频/语音/文件全被当成"图"，一起触发了"只要带图就一律不拦" ✗
                 * 现在分工：只有**真图片**进 imgUrls；四种类型各自记一笔，放行时按类型开关走。
                 */
                const attKinds = { image: false, video: false, voice: false, file: false };
                // ① 当前消息的附件（分类收集：非图片不进 imgUrls）
                for (const a of (Array.isArray(msg.attachments) ? msg.attachments : [])) {
                    const at = a;
                    const u = String(at?.url ?? '').trim();
                    const ct = String(at?.content_type || at?.contentType || at?.type || '').toLowerCase();
                    if (/image/.test(ct))
                        attKinds.image = true;
                    else if (/video/.test(ct))
                        attKinds.video = true;
                    else if (/voice|audio|record|amr|silk/.test(ct))
                        attKinds.voice = true;
                    else if (ct || at?.filename || at?.fileName)
                        attKinds.file = true;
                    if (u && /image/.test(ct) && !imgUrls.includes(u))
                        imgUrls.push(u);
                }
                // 不从历史/引用/转发中的通用 CDN 链接推断图片类型或启动新下载。
                const firstImg = config.localModel?.attachmentPassthrough?.image === false ? '' : (imgUrls[0] || '');
                let libItem;
                if (firstImg) {
                    // 2026-12-29：复用拼消息前那次预检（下载 → sha1 精确 → dHash 相似 → 查库 一次算完），
                    // 同一张图不再二次下载/二次读盘/二次算哈希。只有前面没做过（如 passthrough 切换）才在这里补。
                    try {
                        let pre = mwState._imgPreflight;
                        if (!pre || pre.url !== firstImg) {
                            const store = getStickerStore(stickerDirOf(config));
                            pre = await preflightMessageImage(firstImg, store, stickerDirOf(config), logger);
                            mwState._imgPreflight = pre;
                        }
                        libItem = pre.libItem;
                    }
                    catch (e) {
                        logger.warn(`im-qqbot: 图片预检异常(跳过判重): ${e instanceof Error ? e.message : String(e)}`);
                    }
                }
                // b) 借库标签: 无文字但有库标签 → 用标签+描述当评分文本
                const libText = libItem ? [...(libItem.tags ?? []), libItem.desc ?? ''].filter(Boolean).join(' ').trim() : '';
                // 评分: ① 当前消息正文 ② 被引用原话(取较高) ③ 都没有但图在库 → 借库标签 ④ 纯图 → 无分
                let sc = plain ? await scorer.score(plain) : undefined;
                let scText = plain;
                if (quotedPlain) {
                    const qsc = await scorer.score(quotedPlain);
                    if (qsc && (!sc || qsc.score > sc.score)) {
                        sc = qsc;
                        scText = `[被引用的原话] ${quotedPlain}`;
                    }
                }
                if (!sc && libText) {
                    sc = await scorer.score(libText);
                    if (sc)
                        scText = `[图片·库内: ${libText.slice(0, 60)}]`;
                }
                if (!sc && firstImg)
                    scText = '[图片]';
                let aggCount = 0;
                /**
                 * ★ 归因跟随（2026-09-14 主人查实"扣错人"后加）：
                 *   聚合窗口里"取最高分那条"时，**被计分的那句话可能不是最后一个人说的**。
                 *   原来 `scText` 换成了别人的话，而下面所有归因（熟识度 / 好感度 / 语气 /
                 *   评分日志的 sender）仍用 `msg.senderId`（窗口里**最后**发言的人）→
                 *   实测把「大肥鱼怎么不插话了」（某位路人说的）算到了「愤怒的小鸟」头上，
                 *   还用**那个路人的语气**当他的语气，最后扣了他 −0.12。
                 *   现在：scText 换成谁的话，发送者就跟着换成谁。
                 */
                let srcSenderId = msg.senderId;
                let srcSenderName = msg.senderName;
                let srcFromWindow = false;
                /** 加权综合分（只在加权模式下有值；含各条自己的好感偏移） */
                let aggScore;
                /** 2026-09-15 修回归 bug: 聚合窗口历史里任一条 @ 了她也算本轮被点名 ——
                 *  原来豁免只看当前那条(mwState.mention), 历史里 @ 了而当前那条没 @ 时会被低估拦下。 */
                let aggMentioned = false;
                /** 加权明细（进日志，便于事后核对"这个分是怎么平均出来的"） */
                let aggParts;
                // B) 预检提示: 图片消息附一句 —— ⚠️ **只在真·有信息量时才提示**(2026-09-13 主人定):
                //    候选区(candidate)是插件自动下载的默认状态, 每张图都会落进去 →
                //    提示它纯属噪音, 所以候选区/新图**一律不提示**; 只提示「已收藏过」和「在回收站」。
                if (firstImg) {
                    const lb = libItem;
                    const tg = (lb?.tags ?? []).join('/') || '无';
                    const hint = lb?.layer === 'library'
                        ? `\n[这张图你已收藏过(标签: ${tg}) —— 不用再收藏]`
                        : lb?.layer === 'trash'
                            ? '\n[这张图在回收站里(之前清掉的) —— 想用就还原它]'
                            : '';
                    if (hint) {
                        agentBody = `${agentBody}${hint}`;
                        // ⚠️ 提示是在 message 创建之后追加的 → 必须重建 message, 否则这句进不了上下文(2026-09-13 修)
                        content = [{ type: 'text', text: agentBody }];
                        message = createUserMessage({ content, source: { kind: 'user' } });
                    }
                }
                // 群友小传按需注入(2026-09-13 主人定): 走**运行时上下文**(plugin 来源) ——
                //   AI 看得到, 而聊天界面会把它当上下文过滤掉, 不打扰 web/dock 观感。
                //   同一人 24h 内不重复注入(防监视感); 注入失败不影响主链。
                try {
                    const uid = msg.senderId;
                    const lastAt = memoInjectAt.get(uid) ?? 0;
                    if (scope === 'group' && uid && Date.now() - lastAt > 24 * 3600_000) {
                        const embedder = createLocalEmbedder({
                            modelDir: typeof lmCfg?.modelDir === 'string' ? lmCfg.modelDir : undefined,
                            logger,
                        });
                        const r = await recallLines(dataRootOf(config), uid, plain || scText || '', embedder, 2);
                        if (r.lines.length > 0) {
                            const memoText = `[人家记得的 ${msg.senderName || '他'}: ${r.lines.map((l) => l.replace(/^-\s*/, '')).join(' / ')}]`;
                            // 交给 systemPrompt.context(运行时上下文贡献)注入 —— 不写进用户消息, 不打扰 web/dock 观感,
                            // 且 system prompt 保持字节级稳定 → 前缀缓存全程命中(与 @a9i5k4/dsh-auto-memory 同款姿势)
                            setPendingMemo(memoText);
                            memoInjectAt.set(uid, Date.now());
                        }
                    }
                }
                catch { /* 小传注入失败不影响主链 */ }
                // 聚合/批派发时"取最高"(2026-09-13 主人问): 窗口里可能有多条(如「哈哈哈」+「帮我看看这个报错」),
                // 只算"当前那条"会漏掉窗口里真正需要她的那条 → 对窗口内最近几条也打分, 取最高分那条为准。
                if ((mwState.aggregated === true || mwState.batchDispatch === true) && Array.isArray(mwState.history)) {
                    // ⚠️ 2026-09-13 修: 这里之前直接拿 history 的**原始文本**评分 → 合并转发/引用块的格式元数据
                    //    又混进来了(实测记录里 text 是 `[群聊的聊天记录] === 消息 1 ===…`)。统一过清洗。
                    const extras = mwState.history
                        .map((h) => ({
                        text: cleanTextForScore(String(h.content ?? '')),
                        senderId: h.senderId,
                        senderName: h.senderName,
                        mentioned: h.mentioned === true,
                    }))
                        .filter((e) => e.text !== '')
                        .slice(-5);
                    aggCount = extras.length;
                    // 2026-09-15: 窗口里任一条 @ 过她 → 本轮算被点名(供下面 !mentioned 豁免与面板标记共用)
                    if (extras.some((e) => e.mentioned))
                        aggMentioned = true;
                    const others = [];
                    // 等评分时并发上限可能被热调，按实际处理条数推进，避免跳过或重复。
                    for (let i=0;i<extras.length;) {
                        const batch = extras.slice(i,i+budget.prep);
                        others.push(...await Promise.all(batch.map(e=>scorer.score(e.text))));
                        i+=batch.length;
                    }
                    // 候选池 = 当前那条 + 窗口里那几条（每条都带着"是谁说的"）
                    const pool = [
                        { text: scText, score: sc?.score, senderId: msg.senderId, senderName: msg.senderName, mention: mentioned, fromWindow: false },
                        ...extras.map((e, i) => ({
                            text: e.text,
                            score: others[i]?.score,
                            senderId: e.senderId,
                            senderName: e.senderName,
                            mention: e.mentioned,
                            fromWindow: true,
                        })),
                    ].filter((p) => typeof p.score === 'number');
                    if (AGG_SCORE_MODE === 'weighted' && pool.length > 1) {
                        // 每条先补上"说话人的好感占比 / 偏移"（读台账，所以留在外面做），再交给纯函数算加权
                        const cands = pool.map((p) => {
                            let ratio = 0;
                            let offset = 0;
                            let tier;
                            if (ATTITUDE_GATE_ENABLED) {
                                try {
                                    const g = attitudeGateFor(dataRootOf(config), `person:${p.senderId}`);
                                    ratio = g.ratio;
                                    offset = g.offset;
                                    tier = g.tier;
                                }
                                catch { /* 算不出 → 按中立 */ }
                            }
                            return { text: p.text, score: p.score, ratio, offset, mention: p.mention, name: p.senderName, tier, senderId: p.senderId, fromWindow: p.fromWindow };
                        });
                        const agg = weightedAggregate(cands);
                        if (agg) {
                            aggScore = agg.score;
                            aggParts = agg.parts;
                            // ★ 主角 = 权重最大那条：文本 / 归因 / 档位全跟着它，绝不"平均出一个不存在的人"
                            const top = cands[agg.topIndex];
                            if (top) {
                                scText = top.text || scText;
                                srcSenderId = top.senderId;
                                srcSenderName = top.name;
                                srcFromWindow = top.fromWindow;
                                attTier = top.tier ?? attTier;
                                attOff = top.offset; // 只用于日志（分值里已经各自算过偏移，别再加一次）
                            }
                        }
                    }
                    else {
                        // 旧口径：取最高
                        others.forEach((o, i) => {
                            if (!o)
                                return;
                            if (!sc || o.score > sc.score) {
                                sc = o;
                                scText = extras[i]?.text ?? scText;
                                // ★ 文本换人 → 归因也换人（否则就是"用别人的语气、扣别人的分"）
                                srcSenderId = extras[i]?.senderId ?? srcSenderId;
                                srcSenderName = extras[i]?.senderName ?? srcSenderName;
                                srcFromWindow = true;
                            }
                        });
                    }
                }
                // 记录: 有分数→正常记; 纯图片无分数→也记一条(标 img, 让"图片也在观察范围"看得见)
                // ⚠️ 2026-09-15 改：**任何附件**都要进这个块 —— 否则"纯视频 / 纯文件"（既没文字、又不是图）
                //   会整块跳过"值不值得唤醒"的判断，等于无条件放行，附件开关就形同虚设了。
                const hasAnyAttachment = attKinds.image || attKinds.video || attKinds.voice || attKinds.file;
                // 2026-09-30: 纯文字**没算出分**时也记一行(标 无分) —— 否则观察期里看不出这条到底评没评
                const textNoScore = !sc && !firstImg && !hasAnyAttachment && String(msg.content || '').trim() !== ''; // ⚠️ 只能用此处已在作用域内的 msg.content(scText 声明在后面, 引用会 TDZ 抛错)
                if (sc || firstImg || hasAnyAttachment || textNoScore) {
                    // 会话级门槛: 用本会话算出的 minScore 判定(不是 scorer 内部的默认值); 无分(纯图)视作放行
                    // 判定分：加权模式用**综合分**（Σ权×有效分 / Σ权，各条的好感偏移已在里面算过）；
                    //   单条模式仍是 原始分 + 好感偏移。⚠️ 别重复加偏移（加权时 attOff 只用于日志）。
                    // 再减"**@了别人**"的惩罚（2026-09-15 主人修正：不是"没人@她"要扣分 ——
                    //   没人@她恰恰是她该主动挑话插的常态；真正该扣的是"这句 @ 的是别人"，那轮对话方向是那个人）。
                    const mentionPen = mentionedOthers ? OTHER_MENTION_PENALTY : 0;
                    const effScore = (aggScore !== undefined ? aggScore : (sc ? sc.score + attOff : 0)) - mentionPen;
                    // ── 附件唤醒开关（2026-09-15 主人定：图片/视频/语音/文件**分别**决定是否无视分数唤醒）──
                    //   现状问题：原来只要是"带图"就一律放行 —— 而"图"里混着视频/语音/文件（收集时不区分格式）。
                    //   新规则：
                    //     · 有分数 → 够分 **或** 该类型允许放行
                    //     · 没分数（纯附件、没文字可评）→ **只有该类型允许放行**才唤醒
                    //         ↳ 这条是关键：否则"取消勾选"等于没勾（无分一律放行的话，开关形同虚设）
                    const attP = config.localModel?.attachmentPassthrough ?? {};
                    const mediaPass = (attKinds.image && attP.image !== false) || // 图片：默认放行（群友发图常是给她看的）
                        (attKinds.video && attP.video === true) || // 视频：默认不放行
                        (attKinds.voice && attP.voice === true) || // 语音：默认不放行（有转录文字就按文字评）
                        (attKinds.file && attP.file === true); // 文件：默认不放行
                    const worth = sc ? (effScore >= minScore || mediaPass) : mediaPass;
                    try {
                        traceContextless('[gate] worth=' + String(worth) + ' gate=' + gate + ' min=' + String(minScore)
                            + ' score=' + (sc ? sc.score.toFixed(3) : '无分') + ' eff=' + String(effScore) + ' mediaPass=' + String(mediaPass));
                    }
                    catch { /* ignore */ }
                    // ① 相关度(观察期, **只记录不参与判定**): 当前消息 ↔ 她上一条发言 / 群里最近 5 条(2026-09-13 主人定)
                    const rel = await computeRelevance({
                        gid: scope === 'group' ? (msg.groupOpenid ?? '') : 'c2c',
                        currentText: scText || plain,
                        history: mwState.history,
                        modelDir: typeof lmCfg?.modelDir === 'string' ? lmCfg.modelDir : undefined,
                        logger,
                    }).catch(() => undefined);
                    // ③ 情绪粗分类(观察期**只记录**): 暖/冷/中性（2026-09-14 由"夸/骂"改名）—— 同一个本地模型 + 主人给的 60 条例句库
                    const emo = await classifyEmo(scText || plain, {
                        modelDir: typeof lmCfg?.modelDir === 'string' ? lmCfg.modelDir : undefined,
                        logger,
                    }).catch(() => undefined);
                    // ② 好感度台账(观察期, **只统计不生效**): 互动 / 被点名 / 接话(相关度≥0.6)
                    try {
                        // ⚠️ 2026-09-13 修(借主人截图发现): 键原来只到"会话"(scope:peerId), 于是**整群消息累加到一条**、
                        //   名字还被最后一个发言人覆盖(截图里"愤怒的小鸟 消息85"其实是整群总数)。改成**按人分键**。
                        touchAffinity(dataRootOf(config), `person:${srcSenderId}`, {
                            name: srcSenderName,
                            mention: mentioned,
                            reply: (rel?.relReply ?? 0) >= 0.6,
                        });
                        // 好感度（A 值）需要知道"这一轮在跟她说话的**是谁**"——出站事件只带会话、不带发送者，
                        // 所以这里记一下最近发言的人，出站时用（键与会话一致：<scope>:<targetId>）。
                        // ⚠️ 用 srcSender*（= 被计分那句话的真正说话人），不是 msg.sender*。
                        noteLastSender(scope === 'group' ? `group:${msg.groupOpenid ?? ''}` : `c2c:${srcSenderId}`, srcSenderId, srcSenderName, confidentEmo(emo));
                        // 日报台账(2026-09-13 主人要《本周亲密度小报》): 按天分桶, 只记肉眼可核的事实
                        if (scope === 'group' && msg.groupOpenid) {
                            touchDaily(dataRootOf(config), msg.groupOpenid, srcSenderId, {
                                name: srcSenderName,
                                mention: mentioned,
                                reply: (rel?.relReply ?? 0) >= 0.6,
                                img: Boolean(firstImg),
                            });
                        }
                    }
                    catch { /* ignore */ }
                    appendScoreLog(dataRootOf(config), {
                        gid: scope === 'group' ? (msg.groupOpenid ?? '') : 'c2c',
                        sender: srcSenderName || srcSenderId,
                        // ★ 记下"sender 是从聚合窗口里挑出来的"（不是窗口最后那个人）—— 排查归因问题必需
                        senderFromWindow: srcFromWindow || undefined,
                        mention: mentioned || aggMentioned || undefined,
                        score: sc ? Math.round(sc.score * 1000) / 1000 : undefined,
                        // 判定真正用的分：加权模式=Σ(权×有效分)/Σ权；单条模式=原始分+好感偏移
                        // 判定分：有原始分**或**有加权综合分，都要记。
                        //   （2026-09-14 修：原来只在 sc 存在时记 —— 纯图那条自己没分、但窗口里别人有分，
                        //     加权综合分照样成立，结果面板显示成「📷 + [合·加权]」自相矛盾）
                        scoreAdj: (sc || aggScore !== undefined) ? Math.round(effScore * 1000) / 1000 : undefined,
                        worth,
                        // 被点名 → **必回**（2026-09-14 主人："@不是保证触发吗？"）
                        //   拦截条件三处都写着 `!mentioned`，所以被 @ 时分数再低也放行；
                        //   但 worth 只表示"分数够不够"，日志里会显示成没通过 → 单记一个字段说明白。
                        mentionForced: (mentioned || aggMentioned) || undefined,
                        // ★ 2026-10-12：这条是**入站扩展强制入站**（`ctx.forceWake()`）—— 与"被 @"分开记，
                        //   排查"为什么低分还回话"时一眼能分辨是扩展显式要求的，而不是评分坏了。
                        forceWake: forced || undefined,
                        forceWakeWhy: forced ? (typeof mwState.qqInboundForceWakeReason === 'string' ? mwState.qqInboundForceWakeReason : undefined) : undefined,
                        min: minScore,
                        // 好感度档位与偏移（2026-09-14 定稿：偏移**加在分数上**，门槛保持主人设的值不动）
                        //   ⚠️ 加权模式下 attTier/attOff 是**主角那条**的（权重最大的人），分值本身已各算各的
                        attTier,
                        attOff: attOff || undefined,
                        // @了别人 → 判定分扣了多少（2026-09-15 加；0/undefined = 没扣）
                        pen: mentionPen || undefined,
                        penWhy: mentionPen ? 'mentionOther' : undefined,
                        // 加权明细：每条 {n:昵称, s:价值分, r:好感占比, w:权重} —— 事后能复算出综合分
                        aggWeighted: aggParts ? true : undefined,
                        aggParts,
                        minBase: baseMin,
                        gate, // 2026-09-13 加: 记下**当时生效的模式**(排查"为什么低分还回话"必需; 以前只记 min, log/block 分不出来)
                        img: firstImg ? true : undefined,
                        // 附件类型（2026-09-15）：记下这条带的是视频/语音/文件，便于核对"开关到底生没生效"
                        mediaKinds: hasAnyAttachment
                            ? Object.entries(attKinds).filter(([, v]) => v).map(([k]) => k).join('+')
                            : undefined,
                        lib: libItem ? true : undefined,
                        // 图在库 ≠ 能借它评分：**待整理区（candidate）的图还没打标签/描述**，
                        // 借不到文字 → 评不了分。分开记一个字段，面板好把话说明白
                        // （2026-09-14 主人问"怎么有时候评分变成一个 emoji 了"时发现的）
                        libText: libText ? true : undefined,
                        conf: sc ? Math.round(sc.confidence * 1000) / 1000 : undefined,
                        // 相关度(观察期): relReply=接她的话 / relHist=接群里的话题 / final=期望的融合分(暂不生效)
                        relReply: rel?.relReply,
                        // 情绪粗分类(观察期只记录): emo=暖|冷|中性(2026-09-14 从"夸/骂"改名), 分数与差值便于事后核对准不准
                        emo: emo?.label,
                        emoScore: emo?.best,
                        emoMargin: emo?.margin,
                        relHist: rel?.relHist,
                        final: sc ? Math.round((0.6 * sc.score + 0.25 * (rel?.relReply ?? 0) + 0.15 * (rel?.relHist ?? 0)) * 1000) / 1000 : undefined,
                        agg: aggCount || undefined,
                        top: sc ? sc.top.map((n) => `${n.m.slice(0, 14)}|${n.y}|${n.s.toFixed(2)}`) : undefined,
                        text: scText.slice(0, 120),
                    });
                    if (sc) {
                        logger.debug(`im-qqbot: 价值评分 ${sc.score.toFixed(3)} worth=${worth} min=${minScore} gate=${gate} conf=${sc.confidence.toFixed(2)} mention=${mentioned} agg=${aggCount} "${scText.slice(0, 40)}"`);
                    }
                    // block 模式: 低分 且 未被 @ 且 **不带图** → 不唤醒(append 进上下文, 消息不丢)
                    // ⚠️ 2026-09-13 主人定稿: **取消低置信保护** —— 被 @ 的永远放行, 其余一律只看分数。
                    //
                    // ⚠️ 2026-09-13 三次修(主人问"图片的消息不受影响吧" —— 查记录发现**真的受影响**):
                    //    纯图片(sc 为空)本来就不拦, 但**库里已有的图**会借库标签当评分文本 → 因此有分数,
                    //    而且那个分数往往是低分(实测: 【表情: 微笑】+库内图 = 0.022) → 被拦掉。
                    //    这跟"群友发图往往是给她看/求接梗"的初衷完全相反 ⇒ 现在**只要带图就一律不拦**
                    //    (分数照记, 便于主人观察; 只是不拿它做拦截判定)。
                    // 2026-09-15 改（主人："视频和文件不算是图片，为什么也默认唤醒了？"）：
                    //   入口条件去掉 `sc &&` 与 `!firstImg` —— 无分（纯视频/纯文件）也要能拦，
                    //   "该不该放行"全交给上面的 worth（含**附件类型开关**），这里只负责执行。
                    //   （原来"带图不拦"里那个 firstImg 是**不区分格式**的，视频/文件跟着沾光 ✗）
                    // ★ 2026-10-12 加 `!forced`：入站扩展用 `ctx.forceWake()` 显式要求"这条必须进站"时，
                    //   连价值评分拦截也不再适用（forceWake 的定义就是"跳过一切值不值得回的判断"）。
                    const _scCfg = (lmCfg && lmCfg.specialCare && typeof lmCfg.specialCare === 'object') ? lmCfg.specialCare : {};
                    const _scGroups = Array.isArray(_scCfg.groups) ? _scCfg.groups.map(String) : [];
                    const _scPeople = Array.isArray(_scCfg.people) ? _scCfg.people.map(String) : [];
                    const specialCare = _scGroups.includes(String(peerId)) || _scGroups.includes(String(ovKey))
                        || _scPeople.includes(String(msg.senderId)) || _scPeople.includes(String(srcSenderId));
                    if (specialCare) {
                        try { traceContextless('[gate] special-care=true sender=' + String(srcSenderId) + ' group=' + String(peerId)); } catch { }
                    }
                    if (gate === 'block' && scope === 'group' && !mentioned && !aggMentioned && !forced && !specialCare && !worth) {
                        const ag = record.agent;
                        const sess = ag?.session;
                        let appended = false;
                        // ★ 2026-10-06: 人设未落盘的新会话【绝不能】静默 append（会把会话日志写废，
                        //   见 session/surface-guard.ts）。跳过即可：内容不丢，下次唤醒由 [历史] 段带入。
                        if (sess && typeof sess.append === 'function' && !skipSilentAppend(ag, logger, '价值评分')) {
                            if (typeof ag?.whenIdle === 'function') {
                                try {
                                    await Promise.race([ag.whenIdle(), new Promise((r) => setTimeout(r, 60_000))]);
                                }
                                catch { /* 超时继续追加 */ }
                            }
                            try {
                                sess.append('user/message', message, { surfaceOp: 'append' });
                                appended = true;
                                consumeIntro();
                            }
                            catch (err) {
                                logger.warn(`[价值评分] 低分 append 失败(仍然不唤醒): ${err instanceof Error ? err.message : String(err)}`);
                            }
                        }
                        else {
                            logger.warn('[价值评分] 低分但会话无 append 能力 —— 仍然不唤醒(这条可能不进上下文)');
                        }
                        record.lastInboundAt = Date.now();
                        logger.debug(`[价值评分] 不唤醒 ${sc ? sc.score.toFixed(2) : `无分`}<${minScore} (gate=block, appended=${appended}): key=${scope}:${peerId} "${plain.slice(0, 30)}"`);
                        // ⚠️ 2026-09-13(主人要求"没产生回复就别消耗回复冷却"): 上游派发时戳了一枚群冷却,
                        //    既然这次**没唤醒=没回复**, 就把那枚冷却还回去 —— 否则一条低分闲聊会白让群里静默 90 秒。
                        const rb = mwState.qqCooldownRollback;
                        if (rb && typeof rb.restore === 'function') {
                            try {
                                rb.restore();
                                mwState.qqCooldownRollback = undefined;
                                logger.debug('[价值评分] 已回滚本群回复冷却(本次没产生回复)');
                            }
                            catch (err) {
                                logger.warn(`[价值评分] 冷却回滚失败(忽略): ${err instanceof Error ? err.message : String(err)}`);
                            }
                        }
                        clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
                        discardForRecovery('group-score-silent');
                        return;
                    }
                    // ② 附件放行（图片默认放行、或主人勾了放行的类型）：只打日志，分数照记
                    //   ★ 2026-10-12 加 `!forced`：forceWake 已经无条件放行了，这条日志不该再说"附件放行"。
                    if (gate === 'block' && !mentioned && !forced && mediaPass && (sc ? sc.score < minScore : true)) {
                        const kinds = Object.entries(attKinds).filter(([, v]) => v).map(([k]) => k).join('+');
                        logger.debug(`[价值评分] 附件放行(${kinds || '未知'})不看分数 ${sc ? sc.score.toFixed(2) : '无分'}<${minScore}: key=${scope}:${peerId}`);
                    }
                    // ★ 2026-10-12：forceWake 导致的"低分照样进站"单独留一行——排查"为什么低分还回话"时，
                    //   看到这行就知道是**入站扩展显式要求**的（而不是模式配错/评分坏了）。
                    if (forced && !worth) {
                        logger.debug(`[价值评分] 强制入站(入站扩展 forceWake${String(mwState.qqInboundForceWakeReason ?? '') ? `: ${String(mwState.qqInboundForceWakeReason)}` : ''})` +
                            ` → 跳过低分拦截 ${sc ? sc.score.toFixed(2) : '无分'}<${minScore}${aggCount ? ` agg=${aggCount}` : ''}: key=${scope}:${peerId} "${plain.slice(0, 30)}"`);
                    }
                    if (sc && gate !== 'block' && !mentioned && !forced && !worth) {
                        // ⚠️ 提到 info(2026-09-13): 主人排查"低分为什么还回话"时, 一眼就能在控制台看到
                        //    "哦，是模式还在 log" —— 而不是靠猜。平时也就每次群消息一行, 可接受。
                        logger.debug(`[价值评分] 低分放行(模式=${gate} 不是 block 所以不拦) ${sc.score.toFixed(2)}<${minScore}${aggCount ? ` agg=${aggCount}` : ''}: key=${scope}:${peerId} "${plain.slice(0, 30)}"`);
                    }
                }
            }
            catch (e) {
                // ⚠️ 这条是**fail-open 的可见化**: 评分环节出异常 = 照旧唤醒(不能因为打分坏了把群静音),
                //    但必须在控制台留痕迹, 否则"低分还回话"永远查不出来。
                logger.warn(`im-qqbot: 价值评分异常(本次照常唤醒): ${e instanceof Error ? e.message : String(e)}`);
            }
        }
    }
    // 完全不思考(nothink, 2026-09-07 主人定): QQ 入站不唤醒 LLM, 但消息仍要进入上下文。
    // 组装好的完整 agentBody(含时间戳/发送者标签/历史)以 user/message append 进会话,
    // surfaceOp='append' 不唤醒 —— 下次 web 对话或真人消息唤醒时, AI 自然看到这段记录。
    if (config.outboundMode === 'nothink') {
        const a = record.agent;
        const sess = a?.session;
        if (sess && typeof sess.append === 'function') {
            // ★ 2026-10-06: 人设未落盘 ⇒ 绝不能静默 append（会把会话日志写废，见 surface-guard.ts）。
            //   nothink 的语义是「不唤醒」，所以这里保持不唤醒并直接返回：消息不丢 ——
            //   它还在群历史里，下次真人消息唤醒时由 [历史] 段带入正文。
            if (skipSilentAppend(a, logger, 'nothink')) {
                record.lastInboundAt = Date.now();
                discardForRecovery('nothink');
                return;
            }
            try {
                // 🔒 等 LLM 回合结束再 append(主人硬约束 2026-09-09): 回合活跃时严禁 append(拆散 tool_calls 坏记录)
                if (typeof a.whenIdle === 'function') {
                    try {
                        await Promise.race([a.whenIdle(), new Promise((r) => setTimeout(r, 60_000))]);
                    }
                    catch { /* 超时/异常放弃写回 */ }
                }
                record.lastInboundAt = Date.now();
                sess.append('user/message', message, { surfaceOp: 'append' });
                consumeIntro();
                _intentState('no_reply', 'nothink-append');
                logger.debug(`[nothink] 已 append(不唤醒): key=${scope}:${peerId}`);
                // append 后同样清群历史缓存: 避免下次真人触发时把这段再打包一遍(上下文不重复)
                if (scope === 'group') {
                    clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
                }
                return;
            }
            catch (err) {
                logger.warn(`[nothink] append 失败, 退回正常 followup: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        else {
            logger.warn(`[nothink] 会话无 append 能力, 退回正常 followup: key=${scope}:${peerId}`);
        }
        // 无 append 能力 → 兜底照常 followup(保证消息不丢, 但会唤醒; 罕见路径)
        {
            const _dk0 = dispatchKeyOf(scope, peerId, msg, config.appId);
            if (alreadyDispatched(_dk0)) {
                logger.warn(`[dispatch-guard] 同一消息已派发过，跳过重复回合(nothink 兜底): key=${scope}:${peerId}`);
                discardForRecovery('duplicate-dispatch');
                return;
            }
        }
        record.lastInboundAt = Date.now();
        await dispatch();
        consumeIntro();
        logger.debug(`→ followup sent(nothink 兜底): key=${scope}:${peerId}`);
        return;
    }
    // 最后一道路径幂等闸：同一条消息（同 messageId，或同会话同内容同时间戳）只叫醒一次。
    const _dispatchKey = dispatchKeyOf(scope, peerId, msg, config.appId);
    if (alreadyDispatched(_dispatchKey)) {
        logger.warn(`[dispatch-guard] 同一消息已派发过，跳过重复回合 key=${scope}:${peerId} id=${String(msg.messageId ?? '').slice(0, 14) || '(无)'}`);
        discardForRecovery('duplicate-dispatch');
        return;
    }
    record.lastInboundAt = Date.now();
    // ★ 2026-12-13：回合正忙时不再直接 followup（宿主会把它排成下一个回合，同一件事回两次）。
    //   走合并队列：等本回合结束，与这段时间里其它待发消息合成一条。覆盖 scheduler / 工具注入 /
    //   跨会话这类**绕过 debounce** 的入口（debounce 自己的忙等待仍然保留，这里是最后一道）。
    //
    //   先纠一次「turnActive 卡死」：turn/end 丢失时标记会一直 true，但 agent 其实空闲；
    //   这时若直接入队，会白等 90 秒。用 whenIdle 探 300ms，真的空闲就照常派发。
    if (record.turnActive === true && typeof record.agent?.whenIdle === 'function') {
        let _idleTimer;
        try {
            const idle = await Promise.race([
                Promise.resolve().then(() => record.agent.whenIdle()).then(result => result !== false).catch(() => false),
                new Promise((resolve) => {
                    _idleTimer = setTimeout(() => resolve(false), 300);
                    _idleTimer.unref?.();
                }),
            ]);
            if (idle === true) {
                record.turnActive = false;
                releaseTurn(record);
            }
        }
        catch { /* 探测失败按忙处理 */ }
        finally {
            if (_idleTimer)
                clearTimeout(_idleTimer);
        }
    }
    // ★ 2026-12-13 修：排队队列里还有待发消息时，也必须按“忙”处理。
    //   否则 turn/end 刚把 turnActive 打回 false、队列还没 drain 的 500ms 间隙里进来的新消息
    //   会直接 followup 开新回合，和队列里的旧消息拆成两轮 —— 用户看到的就是“同一波消息回两次”。
    // 队列键优先沿用会话记录自身标识（record.sessionId/sessionKey），让按会话 flush/解绑的调用方
    // 与入站路径看到同一个队列；没有时再用带账号/会话的命名空间串。
    const _queueKey = record.queuedFollowupKey || record.sessionId || record.sessionKey
        || JSON.stringify([config.appId,scope,peerId]);
    replyTarget[actorKey]=msg.senderId;
    const intent = msg.messageId && msg.senderId && config.appId && !msg.senderIsBot &&
        config.outboundMode !== 'silent' && (msg.kind==='c2c' || (msg.kind==='group' && mwState.mention?.wasMentioned))
        && workIntent(plainWorkText(msg.content));
    if (intent) {
        // A work turn owns its own recovery. Never replay a side effect through chat catchup.
        discardForRecovery('work');
        let plan;
        try { plan=prepareWork(workDir(dataRootOf(config),'.qqbot'),config,{...replyTarget,msgRef},msg.senderId,intent); }
        catch { plan={notice:'目标记录暂不可用，为避免重复执行，本次未启动。'}; }
        if(plan.notice) {
            if(plan.cancel && record[workKey]?.id===plan.cancel) {
                if (typeof turnBudget.cancelActiveTurn==='function') turnBudget.cancelActiveTurn(record,logger);
                else try { await record.agent.cancel?.({kind:'user'},{keepInbox:true}); } catch {}
            }
            await manager.replyWork?.(replyTarget,plan.notice);
            return;
        }
        plan.work.makeMessage=createUserMessage;
        replyTarget[workKey]=plan.work;
        agentBody += '\n'+plan.prompt;
        message=createUserMessage({content:[{type:'text',text:agentBody}],source:{kind:'user'}});
    }
    // Don't hold the only preprocessing slot behind another conversation's model task.
    const waitingForSlot = !record.turnActive && turnBudget.loadState().active >= budget.turns;
    if (waitingForSlot || shouldQueueInbound(record, _queueKey)) {
        const _qres = queueFollowup({
            agent: record.agent,
            record,
            key: _queueKey,
            onRejected: () => {
                dispatchedKeys.delete(_dispatchKey);
                _intentState('failed', 'queue-submit-failed');
                recordProcessing(dataRootOf(config),config.appId,replyTarget,[replyTarget.msgId],'rejected',logger);
            },
            text: agentBody,
            compactText: !_introClaim && !msg.attachments?.length ? compactQueuedMessage(assembled.userMessage) : undefined,
            replyTarget,
            dedupeMs: 0,
            windowMs: 500,
            makeMessage: createUserMessage,
            appId: config.appId,
            dataRoot: intentRoot,
            logger,
        });
        if (_qres === 'queued' || _qres === 'dup') {
            _intentState('queued', _qres === 'dup' ? 'already-queued' : 'queued');
            if (waitingForSlot && _qres==='queued') void flushQueuedFollowup(_queueKey).catch(()=>logger.warn('[resource] 待发调度失败'));
            consumeIntro();
            if (scope === 'group') {
                clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
            }
            // ★ 不要把 turnActive 强行置 true：如果只是“队列还有待发、当前回合已经结束”，
            //   drain 会以为回合还在跑 → 白等 90 秒才发。真正的 turnActive 由 drain 在 followup 后置位。
            logger.debug(`→ queued(回合忙/待发合并): key=${scope}:${peerId} res=${_qres} turnActive=${record.turnActive === true}`);
            return;
        }
        if (_qres === 'overloaded') {
            _intentState('overloaded', 'queue-full');
            if(replyTarget[workKey]) {
                interruptWork(replyTarget[workKey],'队列已满');
                await manager.replyWork?.(replyTarget,'执行队列已满，目标 #'+replyTarget[workKey].id+' 已暂停。');
                return;
            }
            dispatchedKeys.delete(_dispatchKey);
            recordProcessing(dataRootOf(config),config.appId,replyTarget,[replyTarget.msgId],'overloaded',logger);
            throw Object.assign(Error('待发队列满'),{code:'QQBOT_BUSY'});
        }
        logger.warn(`[queued-followup] 入队失败(${_qres})，回落直接 followup: key=${scope}:${peerId}`);
    }
    // 置回合活跃(消息聚合, 2026-09-07): followup 发出即算回合开始, debounce 见忙攒消息; turn/end 由 outbound 复位
    await dispatch();
    consumeIntro();
    logger.debug(`→ followup sent: key=${scope}:${peerId}`);
    // 群消息回复后清空历史缓存（避免下次 @ 时重复组包，对齐 openclaw-qqbot dispatch）
    if (scope === 'group') {
        clearGroupHistory(config.appId, msg.groupOpenid ?? msg.senderId);
    }
}
// ══════════════════════════════════════════════════════════════
// Body Assembly（对齐 openclaw-qqbot 5 层组装）
// ══════════════════════════════════════════════════════════════
/**
 * 组装 agentBody — AI 实际看到的完整上下文
 */
function assembleAgentBody(msg, state, scope, logger, downloaded, enableRef, msgRef, dataRoot, stickerDir) {
    // 2026-12-13 修：补历史那段用了 peerId，但本函数签名里没有它 —— 新会话/冷启动
    //   （history < 3）一进来就 ReferenceError: peerId is not defined，消息在进回合前就断了。
    const peerId = String(scope === 'group' ? (msg.groupOpenid ?? msg.senderId ?? '') : (msg.senderId ?? ''));
    const userContentRaw = buildUserContent(msg, state, logger);
    // 2026-10-01 主人实测「别人 @ 别人怎么没转换成昵称，依然是 id」：
    //   正文里 @ 别人的 `<@openid>` 查**群成员台账**换成 `@昵称`（查不到退化成 @短id）；
    //   顺手省 token —— `<@07B470BDA5052489D2D0532C2CC2A2EB>`(35 字符) → `@难崩`(3 字符)。
    let userContent = resolveMentionNames(userContentRaw, stickerDir, scope === 'group' ? msg.groupOpenid : undefined);
    // 批量情绪/梗提示（debounce 聚合层算好的）：只在当前消息末尾追加一句，历史里不重复。
    // 内容是配对标签 [接梗]…[/接梗]，记忆沉淀/日志清洗会把它剥掉。
    if (state?.qqMoodHint)
        userContent = `${userContent}\n\n${String(state.qqMoodHint)}`;
    // ★ P0-2 修复：原来这里 return null → 上游静默 return，而 debounce 早已把这条从
    //   窗口删掉、也打过群冷却 ⇒ 只要有人"只 @ 她、不打字"，同批里排在前面的真实消息会
    //   **一起被吞掉**，且全链路零日志。改为给一句占位正文继续走，消息不再丢。
    if (!userContent && (!msg.attachments || msg.attachments.length === 0)) {
        try { logger?.warn?.('[im-qqbot] 入站正文为空(只@未打字?) → 用占位正文继续，避免吞掉同批消息'); } catch { }
        userContent = '（只 @ 了你一下，没有文字）';
    }
    // ⚠️ 2026-10-01: QQ 引用**纯图片**时 msg_elements 给不出图 —— 先用本地台账补一把（见 msg-content-cache.ts）
    const quotePeer = `${scope}:${scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId}`;
    const quote = enrichQuoteFromCache(state.quote, dataRoot, quotePeer);
    let quotePart = buildQuotePart(quote, stickerDir);
    // 引用消息(2026-09-13): SDK 中间件没解析出 quote 时, 自己从 103/msg_elements 提取被引用原文
    if (!quotePart && enableRef) {
        const quoted = extractQuotedContent(msg);
        // ⚠️ 2026-10-01 主人实测抓到的**漏网之鱼**：这条路（SDK 没解析出 quote 时的兜底）拿到的是
        //   `msg_elements` 的**原串** —— `=== 消息 1 === [消息内容] … [消息类型] 引用消息 …` 模板串，
        //   原来没剥壳就直接塞进上下文（还会被 trimQuoteBlock 按"519 字"截断＋缓存，看着莫名其妙）。
        //   这里跟 buildQuoteBlock 用**同一套清洗**：剥模板壳 + 只留最外层那句 + 表情转可读。
        const lines = [];
        const slim = quoted ? slimQuoteText(quoted, 0) : '';
        if (slim)
            lines.push(escapeBlockMarkers(slim));
        // ⚠️ 2026-10-01 补（主人问"多图+文本混合考虑了吗"时发现的缺口）：
        //   SDK 连 quote 都没解析出来时，**也要查我们自己的内容台账** —— 否则"引用一条图片表情 /
        //   纯图片消息"永远是空的（QQ 那边只给一个空表情标签，没有任何媒体标识）。
        //   被引用消息的索引藏在 `message_scene.ext` 的 `ref_msg_idx=` 里。
        //   台账天然支持**多图 + 文本混合**（imgs 是数组，逐张出行）。
        const _ext = Array.isArray(msg.message_scene?.ext) ? msg.message_scene.ext : [];
        const _refRaw = _ext.find((x) => typeof x === 'string' && x.startsWith('ref_msg_idx='));
        const refIdx = typeof _refRaw === 'string' ? _refRaw.slice('ref_msg_idx='.length).trim() : '';
        if (refIdx) {
            const hit = lookupMsgContent(dataRoot, quotePeer, refIdx);
            if (hit) {
                if (!slim && hit.t)
                    lines.push(escapeBlockMarkers(slimQuoteText(hit.t, 0)));
                for (const p of hit.imgs ?? []) {
                    const line = describeQuoteAttachment({ contentType: 'image/*', url: p }, stickerDir);
                    if (line)
                        lines.push(line);
                }
            }
        }
        // ⚠️ 2026-10-01：这里**不再自带** `[当前]` —— 它由 Layer 5(buildAgentBody) 统一输出，
        //   否则群聊带引用时会出现两个 `[当前]`，引用块被夹在中间（主人实测："引用被塞到当前外面"）。
        if (lines.length > 0)
            quotePart = `${MK.QUOTE_BEGIN}\n${lines.join('\n')}\n${MK.QUOTE_END}\n`;
    }
    // ⚠️ 2026-09-13 主人要求(省 token): 引用原文只给**前 QUOTE_KEEP 字**,
    //   完整原文进本地缓存(每会话最多 10 条) → AI 需要时用 `quote_view` 工具取。
    quotePart = trimQuoteBlock(quotePart, dataRoot, msg, logger);
    const isGroup = scope === 'group';
    const wasMentioned = state.mention?.wasMentioned ?? false;
    const batchDispatch = state.batchDispatch === true;
    const aggregated = state.aggregated === true;
    const userMessage = buildUserMessage(userContent, quotePart, msg.senderId, msg.senderName, isGroup, wasMentioned, msgRef, msg.senderIsBot === true);
    const dynamicCtx = buildDynamicCtx(msg, downloaded);
    const base = dynamicCtx ? `${dynamicCtx}${userMessage}` : userMessage;
    // ⚠️ 2026-09-10 去重(主人: "图片链接重复两次"): 聚合/冷却重新派发时, 同一条消息会**既被
    //   mediaHistoryBuffer 记进历史、又作为当前消息出现** → 同一条消息(含媒体 URL)在上下文里出现
    //   两遍: 历史里是 `[昵称] [图片: url]`(foldMedia 折叠版), 当前是 Layer4 的 `- Image: 名 → url`。
    //   按 messageId 剔掉历史中与当前消息重复的那条。
    let history = (state.history ?? [])
        .filter(h => !h.messageId || h.messageId !== msg.messageId)
        // 省 token: 历史里的 `[图片: <250 字符长链接>]` → 本地路径 / 干脆 `[图片]`
        .map(h => ({ ...h, content: localizeHistoryImages(String(h.content ?? ''), stickerDir) }));
    // 2026-12-13 主人要（开新会话别丢短期上下文）：新会话/冷启动时内存缓冲是空的，
    //   光靠 state.history 会像失忆。这里从台账补最近几条，保证换了会话也接得上上一段话，
    //   但只补**最近 8 条**（不是把旧对话全搬回来，错误积累还是清的）。
    // 2026-12-13 二修：私聊也会开新会话 → 群聊/私聊都补；缓冲很薄(<3)时也补齐，
    //   按 messageId 去重后再并进历史，避免同一句在上下文里出现两遍。
    if (peerId && history.length < LEDGER_FILL_MIN) {
        try {
            const recent = readMsgHistory(scope, String(peerId), { limit: LEDGER_FILL_MAX });
            const seen = new Set(history.map((h) => String(h.messageId ?? '')));
            const filled = recent
                .filter((r) => r && r.id && r.id !== msg.messageId && !seen.has(String(r.id)) && String(r.x ?? '').trim())
                .reverse() // 台账返回新→旧，历史行要旧→新
                .map((r) => ({
                    messageId: String(r.id),
                    senderId: String(r.s ?? ''),
                    senderName: String(r.n ?? r.s ?? ''),
                    content: String(r.x ?? ''),
                    mentioned: false,
                    ...(r.me ? { me: true } : {}),
                    ...(r.bot ? { bot: true } : {}),
                }));
            if (filled.length > 0)
                history = [...filled, ...history].slice(-LEDGER_FILL_MAX);
        }
        catch { /* 台账补不上就不补，不影响主流程 */ }
    }
    const body = buildAgentBody(base, history, isGroup, wasMentioned, batchDispatch, aggregated);
    return { body, userMessage };
}
/**
 * Layer 1: 用户文本内容 + 语音 + 附件
 */
function buildUserContent(msg, state, logger) {
    const parts = [];
    // 2026-09-11 主人要求: 入站 @bot 长 openid 转短标记 @bot 省 token(精确按 mentions.is_you 替换)
    const text = replaceBotMention((msg.content ?? '').trim(), msg.mentions, state.mention?.wasMentioned);
    if (text) {
        parts.push(text);
    }
    const voiceTexts = extractVoiceTexts(msg.attachments, state.processedAttachments, logger);
    if (voiceTexts.length > 0) {
        for (const vt of voiceTexts) {
            const durationTag = vt.duration ? ` (${vt.duration}s)` : '';
            parts.push(`[Voice message${durationTag}] ${vt.text}`);
        }
    }
    const otherAttachments = describeAttachments(msg.attachments, state.processedAttachments);
    if (otherAttachments) {
        parts.push(otherAttachments);
    }
    return parts.join('\n');
}
/**
 * 一条消息的首张图只预检一次（2026-12-29）：
 *   下载（或复用收藏中间件已落盘的本地文件）→ sha1 精确查库 → 没中再 dHash 在正式库里找相似 → 记住本地路径 / 刷新台账。
 *   结果对象 { url, exactId, libItem } 挂在 mwState._imgPreflight 上；后面的评分/提示段原样复用，
 *   不再重复下载、重复读盘或重复算哈希。失败时返回空结果（同样只尝试一次）。
 */
export async function preflightMessageImage(firstImg, store, stickerDir, logger) {
    const empty = { url: firstImg, exactId: undefined, libItem: undefined };
    try {
        let buf;
        // 收藏中间件已经把图落盘了 → 直接读盘算哈希, 省掉重复下载
        const localP = lookupImagePath(firstImg, logger);
        if (localP) {
            try { buf = readFileSync(localP); } catch { buf = undefined; }
        }
        if (!buf || buf.length === 0) buf = await fetchImageBuffer(firstImg);
        if (!buf || buf.length === 0) {
            logger.warn(`im-qqbot: 图片预检下载失败(跳过判重): ${String(firstImg).slice(0, 70)}…`);
            return empty;
        }
        const id = createHash('sha1').update(buf).digest('hex').slice(0, 12);
        let hit = store.get(id);
        // 逐字节不同但"看起来一样"(QQ 重压缩/改尺寸/转格式)? → 用感知哈希 dHash 再查一次
        // 2026-09-13 主人定: 相似匹配只看正式库(library) —— 候选区是自动下载的图, 拿它们判"像不像"会误报。
        if (!hit) {
            const dh = await computeDHash(buf);
            if (dh) hit = store.findByDHash(dh, 5, 'library');
        }
        if (hit?.id) {
            const p = store.pathOf(hit.id);
            if (p) rememberImagePath(firstImg, p);
            // 台账兜底: 只有 sha1 精确命中才刷新「id → QQ 链接」——
            //   dHash 命中的是"看着像"的另一张, 拿它的链接会张冠李戴(保留旧链接更安全)
            if (hit.id === id) recordImageUrl(stickerDir, hit.id, firstImg);
        }
        return { url: firstImg, exactId: hit?.id === id ? id : undefined, libItem: hit };
    } catch (e) {
        logger.warn(`im-qqbot: 图片预检异常(跳过判重): ${e instanceof Error ? e.message : String(e)}`);
        return empty;
    }
}
/**
 * 图片预检专用下载(2026-09-13): 直接用 node:https 取 Buffer, **不经 attachment.ts 的 download()**
 * —— 那个带 SSRF 防护(assertSafeHostname), 在宿主环境里会静默失败(实测: 手工 https 能下、运行时却命中不了)。
 * 任何失败 → undefined(调用方当"判不了"处理, 绝不拦消息)。
 */
async function fetchImageBuffer(url, maxBytes = 5 * 1024 * 1024) {
    try {
        const https = await import('node:https');
        return await new Promise((resolve) => {
            const req = https.get(url, { headers: { 'user-agent': 'dsh-qqbot' } }, (res) => {
                const code = res.statusCode || 0;
                if (code < 200 || code >= 300) {
                    res.resume();
                    resolve(undefined);
                    return;
                }
                const chunks = [];
                let n = 0;
                res.on('data', (c) => {
                    n += c.length;
                    if (n > maxBytes) {
                        req.destroy();
                        resolve(undefined);
                        return;
                    }
                    chunks.push(c);
                });
                res.on('end', () => resolve(Buffer.concat(chunks)));
                res.on('error', () => resolve(undefined));
            });
            req.on('error', () => resolve(undefined));
            req.setTimeout(15000, () => { req.destroy(); resolve(undefined); });
        });
    }
    catch {
        return undefined;
    }
}
/**
 * 评分前清洗(2026-09-13 主人定): 合并转发/引用块会把大量**格式元数据**混进文本,
 * 直接拿去评分 → 语义被稀释(实测一条合并消息里 90% 是 `=== 消息 1 ===`/`[发送者]`/`[附件1] 类型:…`)。
 * 这里只剥"结构与标记", 保留真正的消息正文。
 */
function cleanTextForScore(raw) {
    // 块标记(新旧两套)统一交给 markers.ts 剥 —— 别在这里再写一遍字面量
    let s = stripBlockMarkers(String(raw || ''));
    s = s
        // @ 标记一律剥掉（2026-09-15）：`<@openid>` / `@bot` 留在打分文本里会让"这条 @ 了她"
        //   变成最大共同特征 → 实测「<@xx> 不知道」拿到 1.00 分。语义交给正文，点名交给 mention 特征。
        .replace(/<@[!&]?\d+>/g, ' ')
        .replace(/<@[0-9A-Za-z_-]{6,}>/g, ' ')
        .replace(/@bot\b/gi, ' ')
        .replace(/\[群聊的聊天记录\]/g, ' ')
        .replace(/={2,}\s*消息\s*\d+\s*={2,}/g, ' ') // === 消息 1 ===
        .replace(/---\s*第\s*\d+\s*条\s*---/g, ' ') // --- 第1条 ---
        .replace(/\[发送者\][^\n]*/g, ' ')
        .replace(/\[消息内容\]/g, ' ')
        .replace(/\[消息类型\][^\n]*/g, ' ')
        .replace(/\[关联消息\]/g, ' ')
        .replace(/\[附件\d*\][^\n]*/g, ' ') // [附件1] 类型:图片 文件名:… URL:…
        .replace(/\[图片:\s*https?:\/\/[^\]]*\]/g, ' ') // [图片: URL]
        .replace(/\[表情:\s*[^\]]*\]/g, ' ')
        .replace(/\[当前时间[^\]]*\]/g, ' ') // 旧时间行
        .replace(/\[\d{4}-\d{2}-\d{2}[^\]]*\]/g, ' ') // 新时间行(2026-09-15 起不再带"当前时间"标签)
        .replace(/\[系统提示\][^\n]*/g, ' ')
        .replace(/^\s*[-·]\s*Image:[^\n]*/gim, ' ') // - Image: xxx.jpg (550×550) → URL
        .replace(/^\s*\[[\u4e00-\u9fa5A-Za-z]{1,8}\]\s*$/gm, ' '); // 独占一行的 [标签]
    return s.replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
}
/**
 * Layer 2: 引用消息块
 *
 * ⚠️ 2026-10-01 修（主人实测：群里有人**引用一张表情包**回话，AI 完全不知道引用的是哪张图 → 答非所问）：
 *   两个叠在一起的坑：
 *     ① 原判空只看 `text`/`entry.content` —— 对方引用纯图（自己没有文字）时整块引用**直接消失**；
 *     ② 即使非空，SDK 的 `quote-ref` 中间件把附件**降级成占位文本**（`[image]` / `[image: a.png]`，
 *        见 `@tencent-connect/qqbot-nodejs/src/middleware/quote-ref.ts` 的 `buildText`）——
 *        **URL 被丢掉了**，模型对着 4 个字干瞪眼。
 *   好在 `quote.attachments[].url` 一直都在手边（SDK 已解析，只是没人用）。
 *   → 现在把被引用消息的附件**内联进引用块**，图片给「**本地路径优先、URL 兜底**」的可读目标
 *     （本地路径模型能用视觉工具直接读图；QQ 链接又长又会过期），语音给 ASR 转写，文件给文件名+URL。
 */
/**
 * 用本地台账补齐 QQ 没给全的被引用内容（2026-10-01 主人实测：引用**纯图片**看不到是哪张图）。
 *   QQ 引用纯图时 msg_elements 可能只给个文件名、甚至什么都不给 → 按 SDK 给的 refKey（= 被引用消息的 msg_idx）
 *   回查我们**入站时**记下的台账（见 msg-content-cache.ts），补出图片**本地路径**（AI 能直接读）。
 *   已经够了（有正文 + 有附件）就直接原样返回，零开销。
 */
function enrichQuoteFromCache(q, dataRoot, peerKey) {
    if (!q)
        return q;
    const refKey = String(q.refKey ?? '').trim();
    if (!refKey)
        return q;
    const rawText = String(q.text ?? q.entry?.content ?? '').trim();
    const hasText = Boolean(rawText) && !isPlaceholderQuoteText(rawText);
    const hasAtt = Array.isArray(q.attachments) && q.attachments.length > 0;
    if (hasText && hasAtt)
        return q;
    const hit = lookupMsgContent(dataRoot, peerKey, refKey);
    if (!hit)
        return q;
    const out = { ...q };
    if (!hasText && hit.t)
        out.text = hit.t;
    if (!hasAtt && hit.imgs && hit.imgs.length) {
        // 走"本机路径"分支：describeQuoteAttachment 会原样给出路径（图库/缓存查不到也不会坏）
        out.attachments = hit.imgs.map((p) => ({ contentType: 'image/*', url: p }));
    }
    return out;
}
export function buildQuoteBlock(quote, stickerDir) {
    const atts = Array.isArray(quote?.attachments) ? quote.attachments : [];
    const rawText = String(quote?.text ?? quote?.entry?.content ?? '').trim();
    // 2026-10-01: 表情消息（图片表情 / 收藏表情）在 msg_elements 里只给一个 `<faceType=…,ext="base64">` ——
    //   先把 ext 里**可能藏着**的图片 URL 挖出来当附件用；实测常见形态 ext=`{"text":""}` 是空的，
    //   那种只能靠"那条消息入站时登记的台账"回查（见 msg-content-cache.ts / enrichQuoteFromCache）。
    const faceImgs = extractFaceImageUrls(rawText);
    // SDK 由附件拼出的占位文本（纯 `[image]` / `[voice: xx]`…）在有附件行时不必重复一遍
    const text = (atts.length > 0 || faceImgs.length > 0) && isPlaceholderQuoteText(rawText) ? '' : rawText;
    if (!text && atts.length === 0 && faceImgs.length === 0)
        return '';
    const lines = [];
    // 2026-10-01: 剥掉 QQ 的引用模板壳（`=== 消息 N === [消息内容]…[消息类型] 引用消息 …`）并压平，
    //   只去噪声不限长 —— 限长交给调用方（当前消息走 trimQuoteBlock 的 60 字+缓存，历史行走媒体历史那边）
    if (text) {
        // 表情标签在这里转成 `【表情: 微笑】`（原样是 `<faceType=6,faceId="0",ext="…">`，谁也看不懂）
        const slim = slimQuoteText(text, 0);
        if (slim)
            lines.push(escapeBlockMarkers(slim));
    }
    for (const a of atts) {
        const line = describeQuoteAttachment(a, stickerDir);
        if (line)
            lines.push(line);
    }
    // 表情标签 ext 里挖到的图片 URL（图片表情的其它端形态）→ 同样给一行"被引用的图片"
    for (const u of faceImgs) {
        const line = describeQuoteAttachment({ contentType: 'image/*', url: u }, stickerDir);
        if (line)
            lines.push(line);
    }
    if (lines.length === 0)
        return '';
    // 排版(2026-10-01 专家团共识): 引用内容整体退 2 格 —— 视觉上从属, 不再和正文同权重
    const indented = lines.map((l) => '  ' + l).join('\n');
    return `${MK.QUOTE_BEGIN}\n${indented}\n${MK.QUOTE_END}`;
}
/**
 * Layer 2 成品：引用块 + 紧随其后的 `[当前]`（短标记见 markers.ts）。
 * ⚠️ 历史行请用 {@link buildQuoteBlock} —— 那边不该出现 `[当前]` 标记。
 */
export function buildQuotePart(quote, stickerDir) {
    const blk = buildQuoteBlock(quote, stickerDir);
    // ⚠️ 2026-10-01：`[当前]` 由 Layer 5 统一输出 —— 引用块与正文都属于当前消息，
    //   引用块自己再带一个会让 `[当前]` 重复、引用块看起来"在当前消息之外"（主人实测）。
    return blk ? `${blk}\n` : '';
}
/** SDK 的附件占位文本（整段只有 `[image]`/`[video: x]`/`[voice: x]`/`[file: x]` 这类行） */
function isPlaceholderQuoteText(t) {
    if (!t)
        return true;
    return t.split('\n').every((l) => /^\[(image|video|voice|file)(:\s*[^\]]*)?\]$/i.test(l.trim()));
}
/** 被引用消息的附件 → 一行可读描述（图片优先给**本地路径**，模型能直接读图） */
function describeQuoteAttachment(a, stickerDir) {
    const ct = String(a?.contentType ?? '').toLowerCase();
    const name = String(a?.filename ?? '').trim();
    const url = String(a?.url ?? '').trim();
    const ext = (name.split('.').pop() ?? '').toLowerCase();
    const isImg = ct.startsWith('image/') || /^(jpe?g|png|gif|webp|bmp)$/.test(ext);
    const isVoice = ct.startsWith('audio/') || ct.includes('voice') || /^(silk|amr|ogg|mp3|wav|m4a|aac|opus)$/.test(ext);
    const isVideo = ct.startsWith('video/') || /^(mp4|webm|mov|m4v)$/.test(ext);
    if (isVoice) {
        const asr = String(a?.asrText ?? '').trim();
        return asr ? `🎵 被引用的语音转写: ${asr}` : `🎵 被引用的语音${name ? ': ' + name : ''}`;
    }
    if (isImg) {
        // 与历史图片瘦身同一条解析链(缓存 → 图库台账 → 当前真实路径); 命中就给本地路径, 否则保留 QQ 原链
        const local = url ? resolveImageLocalPath(url, stickerDir) : undefined;
        const target = local ?? url;
        return target ? `📷 被引用的图片: ${target}` : `📷 被引用的图片${name ? ': ' + name : ''}`;
    }
    if (isVideo)
        return `🎬 被引用的视频${name ? ': ' + name : ''}${url ? ' → ' + url : ''}`;
    return `📎 被引用的文件${name ? ': ' + name : ''}${url ? ' → ' + url : ''}`;
}
/**
 * (转义实现已搬到 `markers.ts` 的 `escapeBlockMarkers` —— 新旧两套标记一起转义, 见那里的注释)
 */
/** 引用原文保留字数: 超出部分只进本地缓存(2026-09-13 主人定, 短引用就别折腾了) */
const QUOTE_KEEP = 60;
/**
 * 历史里的图片行瘦身(2026-09-13 主人要求"把省 token 做到极致"):
 *   历史中每条图片都是 `[图片: https://multimedia…fileid=…&rkey=…]`(≈250 字符!) —— 群聊图一多就是纯浪费。
 *   现在改成: ①能定位到本地文件 → `[图片: <本地路径>]`(≈60 字符, 还能真去看图)
 *             ②定位不到 → 直接 `[图片]`(4 字符, 反正也读不了那张过期链接)
 *   解析链: image-path-cache(URL→路径) → 台账反查 id → 图库当前真实路径(搬层也对)。
 */
function resolveImageLocalPath(url, stickerDir) {
    const cached = lookupImagePath(url);
    if (cached)
        return cached;
    try {
        const id = lookupStickerIdByUrl(stickerDir, url);
        if (!id)
            return undefined;
        const store = getStickerStore(stickerDir);
        const p = store.pathOf(id);
        if (p && existsSync(p))
            return p;
    }
    catch { /* 查不到就算了 */ }
    return undefined;
}
function localizeHistoryImages(text, stickerDir) {
    if (!text || text.indexOf('[图片') < 0)
        return text;
    return text.replace(/\[图片:\s*(https?:\/\/[^\]\s]+)\]/g, (_m, url) => {
        const p = resolveImageLocalPath(url, stickerDir);
        // 2026-09-24 改进(主人反馈: 历史里的图片只剩 [图片]、AI 完全读不到图):
        //   找不到本地图库对应时，**保留 QQ 的原始 URL** —— 宁可多花点 token，也别让模型对着 4 个字干瞪眼。
        //   （本地命中仍然优先，那是省 token 的正常路径。）
        return p ? `[图片: ${p}]` : `[图片: ${url}]`;
    });
}
/**
 * 引用块瘦身(2026-09-13 主人要求: 引用太长很吃 token) ——
 *   引用原文只给**前 {@link QUOTE_KEEP} 字**, 完整原文落本地缓存
 *   `{dataRoot}/.qqbot/quote-cache.json`(**每会话最多 10 条**), AI 需要时用 `quote_view` 工具取。
 * 短引用(≤ QUOTE_KEEP)原样不动(免得为了省几个字反而多一次工具调用);
 * 缓存失败则照旧给全文(宁可费 token, 不丢信息)。
 *
 * ⚠️ 2026-09-13 主人实测抓到一个隐蔽 bug: 若**被引用的原文里自带** `[Quoted message begins]`
 *   (比如 AI 在代码块里示范过这个格式), 原来的**非贪婪正则**会先匹配到内层那个"结束"标记 →
 *   截断切错位置、外层的 `[Quoted message ends]` 反而留在后面。
 *   现在: ①取**第一个 begin + 最后一个 end**(认外层) ②引用原文里的标记先转义(见 escapeQuoteMarkers)。
 */
/** 引用块里的"附件行"（`📷 被引用的图片: …` 等）—— 截断豁免标记，别被 60 字上限挤掉
 *  ⚠️ 别写成字符类 `[📷🎵🎬📎]` —— emoji 是代理对，在字符类里会被拆成单个 UTF-16 码元，匹配不上。 */
const QUOTE_ATT_LINE_RE = /^\s*(?:📷|🎵|🎬|📎)\s*被引用的/;
function trimQuoteBlock(quotePart, dataRoot, msg, logger) {
    if (!quotePart)
        return quotePart;
    // 认**新旧两套**标记(老会话里还留着英文长标记), 取"第一个 begin + 最后一个 end"
    const b = findFirstMarker(quotePart, QUOTE_BEGIN_ALL);
    const e = findLastMarker(quotePart, QUOTE_END_ALL);
    if (!b || !e || e.idx <= b.idx)
        return quotePart;
    const full = quotePart.slice(b.idx + b.len, e.idx).trim();
    // ⚠️ 2026-10-01: 附件行**不参与 60 字截断** —— 那是"被引用的是哪张图"的唯一线索,
    //   被前面的文字挤掉就等于白修(见 buildQuotePart 的注释)。
    const allLines = full.split('\n');
    const attLines = allLines.filter((l) => QUOTE_ATT_LINE_RE.test(l.trim()));
    const textPart = allLines.filter((l) => !QUOTE_ATT_LINE_RE.test(l.trim())).join('\n').trim();
    // 文字部分没超长 → 整块原样返回（附件行照旧留着，也不必打"已缓存"提示）
    if (textPart.length <= QUOTE_KEEP)
        return quotePart;
    const key = `${msg.kind === 'group' ? 'group' : 'c2c'}:${(msg.kind === 'group' ? msg.groupOpenid : undefined) ?? msg.senderId}`;
    try {
        const hit = pushQuote(dataRoot, key, full, msg.senderName);
        const head = [textPart.slice(0, QUOTE_KEEP).replace(/\s+/g, ' '), ...attLines].filter(Boolean).join('\n');
        logger.debug(`[引用] 原文 ${full.length} 字 → 只给前 ${QUOTE_KEEP} 字(缓存 #${hit.id}); 附件行 ${attLines.length} 条不截断`);
        return `${quotePart.slice(0, b.idx)}${quotePart.slice(b.idx, b.idx + b.len)}\n${head}…[引用#${hit.id}: 全文 ${full.length} 字已缓存, 需要时用 quote_view 查]\n${quotePart.slice(e.idx)}`;
    }
    catch {
        return quotePart;
    }
}
/**
 * 引用消息原文提取(2026-09-13 主人定): 收到引用消息(message_type=103)时,
 * msg_elements[] 里带被引用消息的原文; 只有标记没有内容时退化为引用索引提示。
 */
function extractQuotedContent(msg) {
    const els = Array.isArray(msg.msgElements) ? msg.msgElements : [];
    const texts = els.map((e) => e?.content).filter((t) => Boolean(t));
    if (texts.length > 0)
        return texts.join('\n');
    const ext = Array.isArray(msg.message_scene?.ext) ? msg.message_scene.ext : [];
    const refIdx = ext.find((x) => typeof x === 'string' && x.startsWith('ref_msg_idx='));
    if (refIdx)
        return `(被引用消息索引: ${refIdx.slice('ref_msg_idx='.length)})`;
    return '';
}
/**
 * Layer 3: 带发送者标签的用户消息
 * 引用消息功能开启时, 每条入站都带**短消息号**(msgRef, 形如 0913a; 群聊挂发送者标签, 私聊独立一行)
 * —— AI 想引用对方时在正文写 [rf:短号](2026-09-13 主人定: 短号省 token, 台账见 msg-index.ts)。
 * 群聊标签的形状(2026-09-15 定稿, 与历史行同口径):
 *   没被 @  → `[昵称 #短号]`            ← 不带 openid(省 token; 32 位 id 每行 20+ token)
 *   被 @ 了 → `[昵称 (openid) #短号]` + 正文后 ` (@you)`  ← 要回 @ 他/认人才给 id
 *   短号两边都留(引用标记 + id_lookup 反查 openid 的入口, 不能省)。
 */
export function buildUserMessage(userContent, quotePart, senderId, senderName, isGroup, wasMentioned, msgRef, senderIsBot = false) {
    if (!isGroup) {
        const idPart = msgRef ? `[消息号: ${msgRef}]\n` : '';
        return `${quotePart}${idPart}${userContent}`;
    }
    const mentionTag = wasMentioned ? ' (@you)' : '';
    const displayName = formatSenderName(senderName ?? shortSenderId(senderId), senderIsBot === true);
    // 省 token(2026-09-12 定, 2026-09-15 主人复查"没 @ 的只显示昵称呢?"):
    //   和**群历史行**一个口径 —— 没被 @ 的消息只给昵称, 32 位 openid 只在"被 @ 了"(要回 @ 他/认人)时才给。
    //   ⚠️ 短消息号 `#ref` **两边都留**: 那是引用标记([rf:xxxx] 靠它), 也是 id_lookup 反查 openid 的入口 ——
    //     去掉它引用功能/认人工具就都废了 (主人 2026-09-15 特别强调)。
    const idPart = wasMentioned ? ` (${senderId})` : '';
    const refPart = msgRef ? ` #${msgRef}` : '';
    const senderTag = `[${displayName}${idPart}${refPart}]`;
    // 排版: 多行正文才缩进(单行保持原样, 不徒增视觉噪声)
    const body = userContent.includes('\n') ? userContent.split('\n').map((l) => '  ' + l).join('\n') : userContent;
    return `${quotePart}${senderTag} ${body}${mentionTag}`;
}
/**
 * Layer 4: 媒体元数据上下文
 */
function buildDynamicCtx(msg, downloaded) {
    const lines = [];
    if (!msg.attachments || msg.attachments.length === 0)
        return '';
    // 本段(Layer 4)是**附件的唯一权威描述**: 一行一个附件, 含「类型 + 文件名 + 尺寸/大小 + 取值」。
    // 因此 Layer 1 的 describeAttachments 对带 URL 的附件不再输出(见该函数注释), 保证一个附件只出现一次。
    //
    // ⚠️ 2026-09-10 根因修复(主人实测: "视频还是附件形式, 图片也变成附件了"):
    //   原来按 `content_type` 分流 —— 但 QQ 群聊里**图片/视频的 content_type 实测就是 `'file'`**,
    //   于是图片视频全被塞进 `- File:` 行, dock(chatAttachmentKind 见 `- File:`)渲染成 `📎 download`。
    //   改为按 inferMediaKind() 推断真实类型, 用**显式类型前缀**输出:
    //     `- Image: 名 (850×651) → 本地路径|url` / `- Video: 名 → url` / `- Voice: 名 → url` / `- File: 名 (1.2MB) → 路径|url`
    //   好处: ① AI 能分清哪个 URL 是图/视频/语音(旧的纯 URL 汇总行做不到, 主人已指出);
    //        ② dock 认类型前缀 → 图片直显、视频可播、语音可放;
    //        ③ 语音的 ASR 转录在 Layer 1 的 `[Voice message] 文本` 里, 此处只给 URL(不重复)。
    for (let _i = 0; _i < msg.attachments.length; _i++) {
        const att = msg.attachments[_i];
        const kind = inferMediaKind(att);
        // 元信息(文件名 + 图片尺寸 / 文件大小)并入同一行 —— Layer 1 因此不必再重复描述一遍附件。
        const dim = kind === 'image' && att.width && att.height ? `(${att.width}×${att.height})` : '';
        const size = kind === 'file' && att.size ? `(${formatFileSize(att.size)})` : '';
        const meta = [att.filename, dim, size].filter(Boolean).join(' ');
        const head = meta ? `${meta} ` : '';
        if (kind === 'file') {
            // v23：只按「本次下载结果」的附件序号（同序回退索引）归属；禁止凭文件名找旧文件，
            //   也禁止在未下载/超限/失败时回退原始临时 URL 让模型绕过限制。
            let d = downloaded.find((x) => x && x.index === _i);
            if (!d && downloaded.length === msg.attachments.length)
                d = downloaded[_i];
            if (!d || d.status === 'skipped') {
                lines.push(`- File: ${head}→ 未读取（未下载或已跳过，不能当作已读文件）`);
                continue;
            }
            if (d.status === 'too_large' || d.status === 'failed') {
                lines.push(`- File: ${head}→ ${d.reason || (d.status === 'too_large' ? '文件超过大小限制，尚未读取' : '附件下载失败，尚未读取')}`);
                continue;
            }
            if (d.displayPath && d.status !== 'too_large' && d.status !== 'failed') {
                lines.push(`- File: ${head}→ ${d.displayPath}`);
            }
            else {
                lines.push(`- File: ${head}→ 未读取（未下载或已跳过，不能当作已读文件）`);
            }
            continue;
        }
        if (!att.url)
            continue;
        // ⚠️ 2026-09-13 主人要求: 图片优先给**本地路径**(收藏中间件已落盘) ——
        //   ① AI 要看图直接读盘, 不用再下载(QQ 的临时 URL 又长又会过期);
        //   ② URL 那串 fileid/rkey 很长, 换成本地路径 token 也短。
        //   没落盘(采集关闭 / 下载失败 / 超预算还没回来) → 老老实实回退原始 URL。
        const localImg = kind === 'image' ? lookupImagePath(att.url) : undefined;
        lines.push(`- ${mediaKindLabel(kind)}: ${head}→ ${localImg ?? att.url}`);
    }
    if (lines.length === 0)
        return '';
    return lines.join('\n') + '\n\n';
}
/**
 * Layer 5: 最终 agentBody 拼合
 */
// ════════════════════════════════════════════════════════════
// 注入块剥离 + 稳定块置顶（2026-11-01 重建；10-31 版随回退丢失 →
// 主人贴的实盘 prompt 实锤：每条历史拖着全套 [印象]/[成长]/[记忆]/[别重复] + 时间头，
// 设定类静态块每轮重发，浪费巨大）。
// 设计：
//   ① 历史条目 → 剥掉一切注入块/时间头/消息号，只留裸对话（历史里的注入已过时，
//      当前轮的注入才是有效的）；
//   ② 当前轮注入里的稳定块（信条/印象/成长/旧识/性格观察/约定/手边/设定/关系）→
//      由记忆扩展按人和轮换周期去重。传输层只排版本次收到的块，不补回过期或被权限过滤的内容。
//   ③ 稳定区固定在最前 + [历史]裸对话居中 + 当前消息/易变块垫底 + 时间头最后。
// ════════════════════════════════════════════════════════════
const _PAIRED_TAGS = ['信条', '印象', '成长', '旧识', '性格观察', '约定', '手边', '设定', '关系', '记忆', '状态', '接梗', '情绪回响', '听懂', 'B站', '学'];
const _STABLE_TAGS = ['信条', '设定', '旧识', '印象', '性格观察', '成长', '约定', '手边', '关系']; // 稳定区顺序
const _TIME_HEAD_RE = /^\[20\d{2}-\d{2}-\d{2}[^\]]*\]\s*/gm; // 任意行首的时间头（含同行接 [历史] 与行尾独立行）
const _MSGNO_RE = /^\[消息号:\s*[^\]]+\]\s*/;
function _pairedRe(tag) {
    return new RegExp(`\\n?\\[${tag}\\][\\s\\S]*?\\[/${tag}\\]\\n?`, 'g');
}
/** 把一条历史/正文里的一切注入痕迹剥成裸文本 */
function stripInjectedBlocks(text) {
    let t = String(text ?? '');
    t = t.replace(_MSGNO_RE, '');
    t = t.replace(_TIME_HEAD_RE, ''); // 先剥时间头（它与 [历史] 同行时，后者的 ^ 锚定才能命中）
    for (const tag of _PAIRED_TAGS) t = t.replace(_pairedRe(tag), '\n');
    t = t.replace(/^\[别重复\][^\n]*(?:\n[^\n\[]*)*/gm, ''); // 单行块（无闭标记）
    t = t.replace(/^\[历史\]\s*/gm, '');
    t = t.replace(/^\[\/历史\]\s*/gm, '');
    t = t.replace(/^\[当前\]\s*/gm, '');
    t = t.replace(/^（以下是你上次开口之后[^）]*）\s*$/gm, ''); // 旧版长说明
    t = t.replace(/^\[系统提示\][^\n]*$/gm, ''); // 聚合提示随历史过时，只在当轮加
    t = t.replace(_TIME_HEAD_RE, '');
    return t.replace(/\n{3,}/g, '\n\n').trim();
}
export function compactQueuedMessage(text) {
    for (const tag of _PAIRED_TAGS) text = text.replace(_pairedRe(tag), '\n');
    text = text.replace(/^[ \t]*\[别重复\][^\n]*/gm,'');
    return text.replace(/\n{3,}/g, '\n\n').trim();
}
function splitStableBlocks(base) {
    let rest = String(base ?? '');
    const found = new Map(); // tag → text
    // 只搬移稳定块。记忆、状态等动态块应留在当前轮，不能在提取后丢弃。
    for (const tag of _STABLE_TAGS) {
        const re = _pairedRe(tag);
        rest = rest.replace(re, (m) => {
            const body = m.replace(/^\n?/, '').replace(/\n?$/, '');
            found.set(tag, body);
            return '\n';
        });
    }
    const headerParts = _STABLE_TAGS.map(tag => found.get(tag)).filter(Boolean);
    rest = rest.replace(/\n{3,}/g, '\n\n').trim();
    return { header: headerParts.join('\n'), rest };
}
export function buildAgentBody(base, history, isGroup, wasMentioned, batchDispatch = false, aggregated = false) {
    const includeHistory = isGroup && (wasMentioned || batchDispatch) && !!history && history.length > 0;
    // 稳定块置顶（私聊/群聊都生效；历史里旧注入会被剥掉，稳定区只显示本轮注入）
    const { header: stableHeader, rest: currentBody } = splitStableBlocks(base);
    // 聚合投递提示(2026-09-07 主人定): 这些消息是我上一轮回合进行中群友发的, 攒到回合结束
    // 才统一入站 —— 必须显式说明, 否则 AI 会误以为它们是"我回完之后群友接着说的"。
    // ⚠️ 2026-10-07 主人: "系统提示太长了, 浪费 token" → 压缩到一句。
    const aggregatedNote = aggregated
        ? '[系统提示] 以下是你思考/输出期间群友发的消息(非对你的回应), 通读后综合回应(如需回应)。\n\n'
        : '';
    if (!includeHistory) {
        // 私聊等无历史打包场景: 稳定区 → 聚合提示 → 正文
        return [stableHeader, aggregatedNote + currentBody].filter(Boolean).join('\n\n');
    }
    const historyLines = history.map((h, _hi) => {
        // 本实例自己发过的消息（台账 me:true / senderId=self）必须显示成「你」；
        // 别的机器人显示成「其他机器人:名字#短码」。两者不能再共用「机器人」。
        const self = h.me === true || String(h.senderId ?? '') === 'self';
        const name = self
            ? '你'
            : formatHistorySenderName(h.senderName ?? shortSenderId(h.senderId), h.senderId, h.bot === true);
        // 2026-09-12 token 瘦身(主人定): 历史行默认**只给昵称**; 只有"当时 @ 过 bot 的那条"带 openid。
        // 2026-11-01: 历史条目剥掉一切注入块/时间头 → 裸对话（注入只活在稳定区与当前轮）。
        const mentioned = h.mentioned === true;
        const raw = stripInjectedBlocks(String(h.content ?? ''));
        if (!raw) return ''; // 整条都是注入的消息（罕见）→ 不占编号
        const c = raw.includes('\n') ? raw.split('\n').map((l) => '  ' + l).join('\n') : raw;
        return mentioned && h.senderId ? `${_hi + 1}. [${name} (${h.senderId})] ${c}` : `${_hi + 1}. [${name}] ${c}`;
    }).filter(Boolean);
    // 2026-11-01 主人: 说明性文字精简 —— 一行说清"独立消息+编号"就够
    const hasOtherBot = history.some((h) => h.bot === true && h.me !== true && String(h.senderId ?? '') !== 'self');
    const historyExplainer = `（群聊近况 ${historyLines.length} 条，逐条独立；标「你」的是你自己之前发的${hasOtherBot ? '；标「其他机器人:」的不是群友，也不是你' : ''}）`;
    return [
        stableHeader,
        aggregated ? '[系统提示] 以下是上次回复前群友所发(非对你的回应), 通读后综合回应。' : '',
        MK.HISTORY_BEGIN,
        historyExplainer,
        ...historyLines,
        '',
        MK.HISTORY_END,
        MK.CURRENT,
        currentBody,
    ].filter(Boolean).join('\n');
}
function extractVoiceTexts(attachments, processed, _logger) {
    const results = [];
    if (processed) {
        for (const pa of processed) {
            if (pa.type === 'voice' && pa.voiceText) {
                results.push({
                    text: pa.voiceText,
                    duration: pa.duration,
                    source: pa.voiceSource ?? 'stt',
                });
            }
        }
    }
    if (results.length === 0 && attachments) {
        for (const att of attachments) {
            if (att.content_type === 'voice' && att.asr_refer_text) {
                results.push({
                    text: att.asr_refer_text.trim(),
                    source: 'asr',
                });
            }
        }
    }
    return results;
}
function describeAttachments(attachments, _processed) {
    if (!attachments || attachments.length === 0)
        return '';
    const parts = [];
    // ⚠️ 2026-09-10 去重(主人: "图片链接重复两次, 那不是又回原来的长上下文咯?"):
    //   带 URL 的附件已由 Layer 4 的 `- Image: 名 (850×651) → url` 一行完整描述(类型+名+尺寸+URL),
    //   本层**不再重复输出** —— 只有"没有 URL"的附件才在这里兜底做文字描述(Layer 4 给不出链接时)。
    //   效果: 当前消息里一个附件只占一行(此前是 `[Image: 名 尺寸]` + `- Image: 名 → url` 两行)。
    for (const att of attachments) {
        const kind = inferMediaKind(att);
        if (kind === 'voice')
            continue; // 语音正文由 `[Voice message] 转录` 承接(不含 URL, 本就不重复)
        if (att.url)
            continue; // 有 URL → Layer 4 已给完整一行
        switch (kind) {
            case 'image': {
                const dim = att.width && att.height ? ` ${att.width}×${att.height}` : '';
                parts.push(`[Image: ${att.filename}${dim}]`);
                break;
            }
            case 'video':
                parts.push(`[Video: ${att.filename}]`);
                break;
            default:
                parts.push(`[File: ${att.filename} (${formatFileSize(att.size)})]`);
                break;
        }
    }
    return parts.join('\n');
}
function formatFileSize(bytes) {
    if (bytes < 1024)
        return `${bytes}B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
/** 发送者短标识长度（openid 前 N 位，无昵称时兜底） */
const SENDER_SHORT_ID_LEN = 8;
/** 开新会话/冷启动时从台账补历史的条数上限（只补最近的，错误积累照样清） */
const LEDGER_FILL_MAX = 8;
/** 内存缓冲少于这个条数就从台账补齐（0=新会话，1~2=重启后只接到半句） */
const LEDGER_FILL_MIN = 3;
/** 无昵称时用 openid 前 N 位作为匿名标识 */
function shortSenderId(senderId) {
    return senderId.slice(0, SENDER_SHORT_ID_LEN);
}
//# sourceMappingURL=inbound.js.map
