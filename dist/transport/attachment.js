/**
 * 附件下载 — 将 QQ 文件附件安全下载到本地
 *
 * v23（2026-12-26）：
 *   · 只有「本次成功下载并校验」的结果才返回 localPath/displayPath；超限/跳过/失败只返回状态与原因，
 *     绝不返回旧路径，也不把原始临时 URL 交给模型绕过限制。
 *   · 落盘路径按 消息（哈希目录）+ 附件序号 + 稳定附件 ID（URL/ID 哈希）+ 净化展示名 隔离：
 *     不同消息同名、同消息同名、中文名净化撞名、重复投递都不会互相覆盖或错认。
 *   · 流式累计字节限额：先看声明大小（声明超限直接跳过、不发起请求），读取过程中再累计，
 *     超过上限立即停止读取；先写 .part 再原子改名；失败只清理自己创建的半成品。
 */
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import * as dns from 'node:dns';
/** 单个文件大小上限（默认 20 MiB） */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** 单条消息所有附件累计上限 */
export const MAX_MESSAGE_TOTAL_BYTES = 50 * 1024 * 1024;
/** 下载超时（毫秒） */
const DOWNLOAD_TIMEOUT_MS = 15_000;

function shortHash(value, len = 10) {
    return createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, len);
}

/** 文件名净化：去路径、保留可读 unicode 字母数字、过滤危险字符与控制字符；仅用于展示/落盘可读后缀 */
export function sanitizeFilename(name) {
    const base = basename(String(name ?? '').replace(/\\/g, '/'));
    let safe = base
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[^\p{L}\p{N}._-]/gu, '_')
        .replace(/^\.+/, '');
    if (safe.length > 80) {
        const dot = safe.lastIndexOf('.');
        const ext = dot > 0 && safe.length - dot <= 12 ? safe.slice(dot) : '';
        safe = safe.slice(0, 80 - ext.length) + ext;
    }
    return safe || 'attachment';
}

function formatSize(bytes) {
    if (!Number.isFinite(bytes))
        return '';
    if (bytes >= 1024 * 1024)
        return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
    if (bytes >= 1024)
        return `${(bytes / 1024).toFixed(1)}KB`;
    return `${bytes}B`;
}

// ── 统一附件类型解析（供下载器与入站共用；兼容 content_type/contentType/type） ──
export function attachmentMediaType(att) {
    const raw = att?.content_type ?? att?.contentType ?? att?.type ?? '';
    return String(raw).trim().toLowerCase();
}

export function isFileAttachment(att) {
    if (!att || !att.url)
        return false;
    const t = attachmentMediaType(att);
    if (t === 'file' || t === 'pdf' || t === 'document' || t === 'general_file')
        return true;
    if (t.startsWith('application/') && !t.includes('json'))
        return true;
    if (!t) {
        const fn = String(att.filename ?? att.name ?? '').toLowerCase();
        return /\.(pdf|docx?|xlsx?|pptx?|txt|csv|zip|rar|7z|tar|gz|json|md)$/.test(fn);
    }
    return false;
}

// ── SSRF 防护：阻断解析到私有/保留地址的下载 ──
const PRIVATE_RANGES = [
    [0x0a000000n, 8], // 10.0.0.0/8
    [0xac100000n, 12], // 172.16.0.0/12
    [0xc0a80000n, 16], // 192.168.0.0/16
    [0x7f000000n, 8], // 127.0.0.0/8
    [0xa9fe0000n, 16], // 169.254.0.0/16
    [0xe0000000n, 4], // 224.0.0.0/4
    [0x00000000n, 8], // 0.0.0.0/8
    [0xf0000000n, 4], // 240.0.0.0/4
];
function ipToBigInt(ip) {
    const parts = String(ip).split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255))
        return null;
    return parts.reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);
}
function isPrivateIP(ip) {
    const val = ipToBigInt(ip);
    if (val === null)
        return true;
    return PRIVATE_RANGES.some(([mask, prefix]) => (val >> (32n - BigInt(prefix))) === (mask >> (32n - BigInt(prefix))));
}
async function assertSafeHostname(hostname) {
    const addresses = await dns.promises.resolve4(hostname).catch(() => []);
    if (addresses.length === 0)
        throw new Error(`DNS resolution failed: ${hostname}`);
    for (const addr of addresses) {
        if (isPrivateIP(addr))
            throw new Error(`SSRF blocked: ${hostname} resolves to private IP ${addr}`);
    }
}

/** 安全下载：仅 HTTPS + 每次重定向目的主机复核 + 流式累计限额 + 超时；成功先落 .part 再改名。
 * 返回实际写入字节数；超限/失败抛错且不留下本次半成品（仅清自己创建的 .part）。 */
export async function download(url, destPath, maxBytes = MAX_DOWNLOAD_BYTES) {
    let current = String(url);
    let resp = null;
    for (let hop = 0; hop <= 3; hop++) {
        const parsed = new URL(current);
        if (parsed.protocol !== 'https:')
            throw new Error(`Only HTTPS allowed: ${parsed.protocol}`);
        await assertSafeHostname(parsed.hostname);
        resp = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        if ([301, 302, 303, 307, 308].includes(resp.status)) {
            const loc = resp.headers.get('location');
            if (!loc || hop === 3)
                throw new Error(`Redirect not allowed/too many: ${resp.status}`);
            current = new URL(loc, current).toString();
            continue;
        }
        break;
    }
    if (!resp)
        throw new Error('Download failed: no response');
    if (!resp.ok)
        throw new Error(`HTTP ${resp.status}`);
    const declared = Number(resp.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes)
        throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB (declared ${declared})`);
    const tmpPath = `${destPath}.part-${process.pid}-${Date.now()}`;
    let bytes = 0;
    try {
        mkdirSync(join(destPath, '..'), { recursive: true });
        if (resp.body && typeof resp.body.getReader === 'function') {
            const reader = resp.body.getReader();
            const chunks = [];
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    const chunk = Buffer.from(value);
                    bytes += chunk.length;
                    if (bytes > maxBytes) {
                        try { await reader.cancel(); } catch { /* ignore */ }
                        throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB (stream)`);
                    }
                    chunks.push(chunk);
                }
            }
            catch (err) {
                // 确保停止读取；下面 finally/外层清理半成品
                throw err;
            }
            const buf = Buffer.concat(chunks, bytes);
            if (buf.length > maxBytes)
                throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB`);
            writeFileSync(tmpPath, buf);
            bytes = buf.length;
        }
        else {
            const buf = Buffer.from(await resp.arrayBuffer());
            if (buf.length > maxBytes)
                throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB`);
            writeFileSync(tmpPath, buf);
            bytes = buf.length;
        }
        // 原子改名（同卷覆盖）
        renameSync(tmpPath, destPath);
        return bytes;
    }
    catch (err) {
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        throw err;
    }
}

/**
 * 下载消息中的文件附件到本地。
 * 返回每项都含 filename/index/attachmentId/status；只有 status==='ok' 才带 localPath/displayPath。
 */
export async function downloadFileAttachments(attachments, cwd, messageId, logger) {
    const all = Array.isArray(attachments) ? attachments : [];
    const indexed = [];
    all.forEach((a, index) => {
        if (isFileAttachment(a))
            indexed.push({ a, index });
    });
    if (indexed.length === 0)
        return [];
    const day = new Date().toISOString().slice(0, 10);
    const msgSeg = shortHash(messageId || 'nomsg');
    const dir = join(cwd, '.qqbot', 'attachments', day, 'msg-' + msgSeg);
    let dirReady = false;
    let totalBytes = 0;
    const results = [];
    for (const { a: file, index } of indexed) {
        const displayName = String(file.filename ?? file.name ?? 'attachment');
        const safeName = sanitizeFilename(displayName);
        const rawId = String(file.id ?? file.attachmentId ?? file.fileId ?? file.url ?? '');
        const attachmentId = shortHash(rawId || `${index}:${displayName}`);
        const localPath = join(dir, `${String(index).padStart(3, '0')}-${attachmentId}-${safeName}`);
        const baseInfo = { filename: displayName, index, attachmentId };
        const declaredSize = Number(file.size);
        if (Number.isFinite(declaredSize) && declaredSize > MAX_DOWNLOAD_BYTES) {
            logger?.debug?.(`im-qqbot: skip download (${declaredSize}B too large): ${displayName}`);
            results.push({ ...baseInfo, status: 'too_large', localPath: null, displayPath: null, reason: '文件超过大小限制，尚未读取' });
            continue;
        }
        if (totalBytes + Math.max(0, Number.isFinite(declaredSize) ? declaredSize : 0) > MAX_MESSAGE_TOTAL_BYTES) {
            results.push({ ...baseInfo, status: 'too_large', localPath: null, displayPath: null, reason: '本条消息附件合计超过限制，尚未读取' });
            continue;
        }
        if (!dirReady) {
            mkdirSync(dir, { recursive: true });
            dirReady = true;
        }
        const remaining = Math.min(MAX_DOWNLOAD_BYTES, MAX_MESSAGE_TOTAL_BYTES - totalBytes);
        let bytes;
        try {
            bytes = await download(file.url, localPath, remaining);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const tooLarge = /exceeds .*MB/i.test(msg);
            logger?.warn?.(`im-qqbot: download ${tooLarge ? 'limit ' : ''}failed: ${displayName} — ${msg}`);
            results.push({
                ...baseInfo, status: tooLarge ? 'too_large' : 'failed', localPath: null, displayPath: null,
                reason: tooLarge ? '文件超过大小限制，尚未读取' : '附件下载失败，尚未读取',
            });
            continue;
        }
        totalBytes += bytes;
        logger?.debug?.(`im-qqbot: attachment downloaded: ${displayName} (${formatSize(bytes)}) → ${localPath}`);
        results.push({ ...baseInfo, status: 'ok', localPath, displayPath: localPath, bytes });
    }
    return results;
}
//# sourceMappingURL=attachment.js.map
