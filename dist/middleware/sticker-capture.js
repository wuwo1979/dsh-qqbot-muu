/**
 * sticker-capture — 群图自动收进候选区（2026-12-29 收敛）
 *
 * 打标只走一个入口：sticker-tag-queue（同一 dataDir 一条队列、同 id 去重、并发 1、失败退避）。
 * 旧代码在新图分支里直接 autoTagImage 一次，紧接着“无标签补打”分支又打一次 → 新图下载一次却调用视觉模型两次。
 * 现在不论 new/dup，最多入队一次；启动回填也只是把缺标签/待补描述的历史条目交给同一队列。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { stickerDirOf, dataRootOf } from '../gateway/data-root.js';
import { getStickerStore } from '../features/sticker-store.js';
import { enqueueStickerTag, beginStickerTagSession, disposeStickerTagSession, stickerTagQueueStats } from '../features/sticker-tag-queue.js';
import { rememberImagePath } from '../features/image-path-cache.js';
import { recordImageUrl } from '../features/image-url-ledger.js';

/** 同进程并发下载上限，防止群图轰炸时打爆连接 */
let inflight = 0;
const MAX_INFLIGHT = 3;
/** 候选区软上限(2026-09-13 主人定: 300 → 500) —— 超出的最久未见条目滚进回收站 */
const MAX_CANDIDATES = 500;
const MAX_TRASH = 800;
const MAX_PER_MSG = 3;

/** 图片 URL 是否可收藏（仅 https + 看似 QQ 图片下载链接） */
function isCollectableImage(url) {
    return !!url && /^https:\/\//i.test(url) && /multimedia|qq\.com|download/i.test(url);
}
/** 类型粗筛：SDK 的 content_type 是 MIME(如 image/jpeg —— 已实测不是 'image')。明确非图片(音/视频)的排除；未知/缺失交给 store 的魔数校验兜底(非图不入库)。 */
function isNonImageContentType(ct) {
    if (!ct)
        return false;
    const t = ct.toLowerCase();
    return t.startsWith('audio/') || t.startsWith('video/') || t === 'voice';
}

/** 自动打标可观测化 —— 写一份到数据根 tmp（跟着数据目录走，不写死路径）。 */
function autotagLog(line, config) {
    try {
        let base = '';
        try { base = dataRootOf(config); } catch { base = ''; }
        if (!base) base = join(stickerDirOf(config), '..');
        const dir = join(base, 'tmp');
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, "sticker-autotag.log"), new Date().toISOString() + " " + line + "\n");
    }
    catch { /* 日志写不了不影响主流程 */ }
}

/** 收藏一张图（落盘 + 记住本地路径）；返回本地路径（失败/并发超限返回 undefined） */
async function captureOne(url, contentType, ctx, config, logger) {
    if (inflight >= MAX_INFLIGHT)
        return undefined;
    inflight += 1;
    const msg = ctx.message;
    const stickerDir = stickerDirOf(config);
    const store = getStickerStore(stickerDir, logger);
    const senderId = msg.senderId;
    const senderName = msg.senderName;
    const sourceGroup = ctx.message.kind === 'group' ? msg.groupOpenid : undefined;
    const msgText = (msg.content ?? '').trim().slice(0, 120) || undefined;
    let resolved;
    try {
        resolved = await store.capture(url, { sourceGroup, senderId, senderName, msgText, sourceUrl: url, strict: true }, contentType);
    }
    catch (err) {
        inflight -= 1;
        logger.debug(`[sticker] capture error: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
    inflight -= 1;
    if (!resolved.id) {
        if (resolved.status === 'error')
            logger.debug(`[sticker] capture failed: ${resolved.error}`);
        return undefined;
    }
    // 台账兜底(只图片): 记「图库 id → 这条 QQ 链接」，本地文件被清理/搬层/删掉时还能拿链接显示。上限 1000 条。
    recordImageUrl(stickerDir, resolved.id, url);
    const localPath = store.pathOf(resolved.id);
    if (localPath)
        rememberImagePath(url, localPath);
    if (resolved.status === 'new') {
        logger.debug(`[sticker] captured #${resolved.id} → ${localPath ?? '(path?)'}`);
        // 候选区软上限 + 回收站物理清理（纯本地操作，同步做完很快）
        try { store.cleanupCandidates(MAX_CANDIDATES); } catch { /* ignore */ }
        try { store.cleanupTrash(MAX_TRASH); } catch { /* ignore */ }
        try { store.purgeTrashed(); } catch { /* ignore */ }
    }
    else {
        logger.debug(`[sticker] dup #${resolved.id} (已在库, 只刷新 lastSeenAt)`);
    }
    // 新图 / 已在库但还没标签的图：统一交给后台队列（只入队一次；人工标签锁定的不排）。
    if (localPath && config.sticker.autoTagEnabled !== false) {
        const cur = store.items && store.items.get(resolved.id);
        // 人工写过标签/描述的图（含扩展工具 sticker_tag 的 manual 标记）不再进自动补标队列，避免白调一次视觉模型
        const manualLocked = !!cur && (cur.tagsSource === 'manual' || cur.descSource === 'manual' || cur.manualTags === true || cur.manualDesc === true);
        const need = !manualLocked && (!cur || !(Array.isArray(cur.tags) && cur.tags.length > 0) || (!cur.desc && cur.needsDescribe === true));
        if (need) {
            const queued = enqueueStickerTag({
                dataDir: stickerDir, store, id: resolved.id, path: localPath,
                visionCli: config.sticker.visionCli ?? '', dataRoot: dataRootOf(config),
                logger, reason: 'capture:' + resolved.status,
            });
            if (queued) autotagLog(`enqueue #${resolved.id} status=${resolved.status}`, config);
        }
    }
    return localPath;
}

/** 启动补标：把历史上缺标签 / 待补描述（needsDescribe）的条目交给同一后台队列；不再自己 sleep 循环。 */
const _backfillStarted = new Set();
function startStickerBackfill(config, logger, dataDir) {
    if (_backfillStarted.has(dataDir)) return;
    _backfillStarted.add(dataDir);
    try {
        const stk = (config && config.sticker) || {};
        if (stk.autoTagEnabled === false) return;
        const store = getStickerStore(dataDir, logger);
        // 只挑“自动可补”的：跳过回收站/负样本/人工标签锁定/已有标签与描述
        const pending = [...store.items.values()].filter((it) => it.layer !== 'trash' && it.layer !== 'negative'
            && !(it.tagsSource === 'manual' || it.descSource === 'manual' || it.manualTags)
            && (!(Array.isArray(it.tags) && it.tags.length > 0) || (!it.desc && it.needsDescribe === true)));
        autotagLog('backfill enqueue pending=' + pending.length, config);
        let n = 0;
        for (const it of pending.slice(0, 120)) {
            const p = store.pathOf(it.id);
            if (!p) continue;
            if (enqueueStickerTag({ dataDir, store, id: it.id, path: p, visionCli: stk.visionCli ?? '', dataRoot: dataRootOf(config), logger, reason: 'backfill' })) n += 1;
        }
        autotagLog('backfill queued=' + n, config);
    }
    catch (e) { autotagLog('backfill fatal ' + (e && e.message ? e.message : String(e)), config); }
}

export function stickerCapture(config, logger) {
    const dataDir = stickerDirOf(config);
    // 同一 dataDir 重新注册（插件热重载/重载模块）→ 新的后台会话：清掉旧排队，在跑的那次结果仍有效，不重复打标。
    beginStickerTagSession(dataDir);
    startStickerBackfill(config, logger, dataDir);
    return async (ctx, next) => {
        // 先"发起"下载（不等它完成），再走主链 —— 保证被后续截断(未@被门控吞)也照样收藏。主链 0 等待。
        if (config.sticker.collectEnabled) {
            try {
                const msg = ctx.message;
                // content_type 是 MIME(image/jpeg 等)，不能 == 'image'
                const images = (msg.attachments ?? [])
                    .filter(a => isCollectableImage(a.url) && !isNonImageContentType(a.content_type))
                    .slice(0, MAX_PER_MSG);
                for (const img of images) {
                    void captureOne(img.url, img.content_type, ctx, config, logger).catch(() => undefined);
                }
            }
            catch { /* 收藏调度失败不影响主链 */ }
        }
        await next();
    };
}

/** 模块停用/卸载时调用：取消该数据目录的排队并让在跑结果作废。 */
export function disposeStickerCapture(config) {
    try { disposeStickerTagSession(stickerDirOf(config)); } catch { /* ignore */ }
}

/** 诊断用：后台打标队列状态（不调模型）。 */
export function stickerCaptureStats(config) {
    try { return stickerTagQueueStats(stickerDirOf(config)); } catch { return null; }
}
//# sourceMappingURL=sticker-capture.js.map
