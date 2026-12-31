/**
 * inbound-dedupe.ts —— 持久化入站去重(0.1.6)
 *
 * SDK 自带的 `messageFilter` 用**内存 Map + 5 秒窗口**去重（`@tencent-connect/qqbot-nodejs/dist/middleware/message-filter.js`）。
 * 两个洞，正好是用户抱怨的"重复发送会话"：
 *   ① 5 秒太短：断线重连、QQ 推送延迟、网关重建，重复帧常常在 5~60 秒后才到；
 *   ② 只在内存：**重启（/bot-restart 或崩溃重连）后窗口清零**，积压帧全部重放 → 同一句话回两遍。
 *
 * 这里做的是"落盘 + 可配窗口"的补丁层：
 *   · 键 = `messageId`（没有 messageId 的事件直接放行，宁可重复也不吞消息）；
 *   · 窗口默认 600 秒（`runtime.inboundDedupeTtlSec`，0=关）；
 *     2026-12-13：从 120s 提到 600s —— 重启/重连后的积压帧可能几分钟后才重放，
 *     只按两分钟兜会漏；messageId 唯一、内容指纹带服务器时间戳，拉长不会误杀真新消息。
 *   · 落 `{dataRoot}/.qqbot/inbound-dedupe.json`，最多 3000 条，过期即清，写盘节流 1.5 秒；
 *   · 命中重复 → `ctx.stop('dedupe-persist')`，只打 debug，不打扰任何人。
 *
 * 纪律：本模块**永不抛出**（读写盘失败一律降级成"这次不落盘，但仍用内存去重"）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

/** 落盘文件最多保留多少条 messageId（超出按时间淘汰最旧的） */
// 每条消息会记 1 个 messageId + 1 个内容指纹 ⇒ 上限翻倍，保证 10 分钟窗口在热闹群里也够用
const MAX_ENTRIES = 6000;

/**
 * 内容指纹：messageId 之外的**第二道去重键**（2026-12-13）。
 *
 * 为什么需要：QQ 断线重连/网关重建时，同一条消息偶尔会以**新的 messageId** 重放；
 * 只按 id 去重就会漏掉，表现正是「同一个问题回两次」。而真正的「用户故意重复发」
 * （再发一遍「在吗」）服务器时间戳一定不同 ⇒ 把时间戳纳入指纹就不会误杀。
 *
 * 只在**有服务器时间戳且有正文**时启用；纯附件消息仍只认 messageId（附件 URL 会变）。
 */
function fingerprintOf(msg) {
    const content = String(msg?.content ?? '').trim();
    if (!content)
        return '';
    const tsRaw = msg?.timestamp;
    const ts = typeof tsRaw === 'number' ? tsRaw : Date.parse(String(tsRaw ?? ''));
    if (!Number.isFinite(ts))
        return '';
    const sender = String(msg?.senderId ?? '');
    const raw = `${sender}|${ts}|${content.slice(0, 500)}`;
    return '#fp:' + createHash('sha1').update(raw).digest('hex').slice(0, 32);
}

function readStore(file) {
    try {
        if (!existsSync(file))
            return {};
        const o = JSON.parse(readFileSync(file, 'utf8'));
        return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    }
    catch {
        return {};
    }
}

export class InboundDedupe {
    file;
    ttlMs;
    logger;
    seen;
    dirty = 0;
    scope = '';
    constructor(opts = {}) {
        this.logger = opts.logger;
        this.ttlMs = Math.max(0, Number(opts.ttlSec ?? 600)) * 1000;
        // 多 Bot 可能共用一个 dataRoot：去重键必须带账号/实例命名空间，否则两个 Bot 收到
        // 同一条群消息（同 messageId）时第二个会被当成重复丢掉。
        this.scope = String(opts.appId ?? opts.scope ?? '').trim();
        this.file = opts.dataRoot ? join(String(opts.dataRoot), '.qqbot', 'inbound-dedupe.json') : '';
        this.seen = this.file ? readStore(this.file) : {};
        this.prune();
    }
    prune() {
        const cutoff = Date.now() - this.ttlMs;
        let removed = 0;
        for (const [id, ts] of Object.entries(this.seen)) {
            if (typeof ts !== 'number' || ts < cutoff) {
                delete this.seen[id];
                removed += 1;
            }
        }
        // 兜底：条数封顶（时间淘汰可能因为时钟跳变失效，条数是最硬的闸）
        const ids = Object.keys(this.seen);
        if (ids.length > MAX_ENTRIES) {
            ids.sort((a, b) => (this.seen[a] ?? 0) - (this.seen[b] ?? 0));
            for (const id of ids.slice(0, ids.length - MAX_ENTRIES))
                delete this.seen[id];
        }
        return removed;
    }
    /**
     * 命中返回 true（= 重复，应该丢掉）。
     * @param {string|object} input messageId，或整条消息（推荐传消息，能启用内容指纹）
     */
    hit(input) {
        if (this.ttlMs <= 0)
            return false;
        const msg = input && typeof input === 'object' ? input : undefined;
        const id = String(msg?.messageId ?? (typeof input === 'string' ? input : '') ?? '').trim();
        const fp = msg ? fingerprintOf(msg) : '';
        if (!id && !fp)
            return false;
        const now = Date.now();
        const hitKey = (k) => {
            if (!k)
                return false;
            const prev = this.seen[k];
            if (typeof prev === 'number' && now - prev < this.ttlMs) {
                this.seen[k] = now; // 续期：重复帧不该把原始记录挤掉
                return true;
            }
            return false;
        };
        const keyOf = (k) => (this.scope ? this.scope + '|' + k : k);
        const idKey = id ? keyOf(id) : '';
        const fpKey = fp ? keyOf(fp) : '';
        const dup = hitKey(idKey) || hitKey(fpKey);
        if (dup) {
            // 任一键命中都续期另一个键，避免 120s 边缘的「一个过期、一个还在」漏放
            if (idKey)
                this.seen[idKey] = now;
            if (fpKey)
                this.seen[fpKey] = now;
            this.save();
            return true;
        }
        if (idKey)
            this.seen[idKey] = now;
        if (fpKey)
            this.seen[fpKey] = now;
        // 立即落盘：宁可每次多写 1ms，也不能"刚收到就重启"时窗口清零（那正是重连重复的成因）。
        // 写盘失败会降级成"内存里仍然有效"，不抛。
        this.save();
        return false;
    }
    save() {
        if (!this.file)
            return;
        this.dirty = 0;
        try {
            // 同一 dataRoot 多个 Bot 各持一份内存视图：写前并入磁盘上别的实例新增的条目，
            // 避免后写的实例把先写实例的去重记录覆盖丢失。
            const disk = readStore(this.file);
            for (const [k, v] of Object.entries(disk)) {
                if (typeof v !== 'number') continue;
                if (typeof this.seen[k] !== 'number' || v > this.seen[k]) this.seen[k] = v;
            }
            this.prune();
            mkdirSync(dirname(this.file), { recursive: true });
            writeFileSync(this.file, JSON.stringify(this.seen), 'utf8');
        }
        catch (err) {
            this.logger?.warn?.(`im-qqbot: 入站去重落盘失败(仍在内存生效): ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    dispose() {
        if (this.dirty > 0)
            this.save();
    }
}

/**
 * 造一个中间件（挂在 messageFilter 之后）。
 * `ttlSec <= 0` 时返回直通中间件（完全零行为，给"我要关掉"的人）。
 */
export function createInboundDedupeMiddleware(opts = {}) {
    const ttlSec = Math.max(0, Number(opts.ttlSec ?? 600));
    if (!(ttlSec > 0))
        return async (_ctx, next) => next();
    const dedupe = new InboundDedupe({ ...opts, ttlSec });
    opts.registerDispose?.(() => dedupe.dispose());
    const mw = async (ctx, next) => {
        try {
            if (dedupe.hit(ctx?.message)) {
                try {
                    ctx.log?.debug?.(`[dedupe] 丢弃重复入站 messageId=${ctx.message.messageId ?? '(无)'} sender=${ctx.message.senderId ?? ''}`);
                }
                catch { /* ignore */ }
                ctx.stop?.('dedupe-persist');
                return;
            }
        }
        catch (err) {
            // 去重层坏了也绝不能挡住消息
            try {
                opts.logger?.warn?.(`im-qqbot: 入站去重异常(已放行): ${err instanceof Error ? err.message : String(err)}`);
            }
            catch { /* ignore */ }
        }
        await next();
    };
    mw.dedupe = dedupe;
    return mw;
}
