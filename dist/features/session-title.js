/**
 * session-title.js — QQ 会话命名（2026-11-30）
 *
 * 问题：dsh 侧边栏里的 QQ 会话标题全是自动生成的模糊短句（取第一条消息），
 *   同一个人的私聊/同一个群换档后出现多个窗口，人根本分不清谁是谁。
 *
 * 做法：会话创建后调宿主 `sessionTitle` 服务 rename 成固定格式：
 *   · 群聊：`群·<群名> 会话N`
 *   · 私聊：`私聊·<昵称> 会话N`
 *   · 拿不到名字时退化成 id 尾号（`群·…a1b2 会话1`），绝不写空标题。
 *
 * 名字来源（只读本地台账，不联网）：
 *   · 群名：{dataRoot}/.qqbot/groups.json（群注册表，和 AI 寻址共用同一份）
 *   · 私聊昵称：{dataRoot}/.qqbot/known-chats.jsonl（chat-ledger 写的台账，取最近一次昵称）
 *
 * 兼容：
 *   · 宿主没有 sessionTitle 服务 / 会话不是 live / 标题非法 → 全程 try/catch，绝不影响入站；
 *   · 只在**新建会话**时命名；resume 的旧会话只在标题为空时补一次，不覆盖人手动改过的标题。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SEQ_VERSION = 1;
const NAME_MAX = 24;

function seqPathOf(dataRoot) {
    return join(String(dataRoot || '.'), '.qqbot', 'session-title-seq.json');
}

function loadSeq(dataRoot) {
    try {
        const p = seqPathOf(dataRoot);
        if (!existsSync(p)) return { v: SEQ_VERSION, peers: {} };
        const raw = JSON.parse(readFileSync(p, 'utf8'));
        return { v: SEQ_VERSION, peers: (raw && typeof raw.peers === 'object' && raw.peers) || {} };
    }
    catch {
        return { v: SEQ_VERSION, peers: {} };
    }
}

function saveSeq(dataRoot, state) {
    try {
        const p = seqPathOf(dataRoot);
        mkdirSync(join(String(dataRoot || '.'), '.qqbot'), { recursive: true });
        const body = JSON.stringify({ v: SEQ_VERSION, peers: state.peers }, null, 1);
        const tmp = p + '.tmp';
        writeFileSync(tmp, body, 'utf8');
        try { renameSync(tmp, p); }
        catch { writeFileSync(p, body, 'utf8'); }
    }
    catch { /* 序号记不下就退化成 1，不影响主链 */ }
}

/** 台账/群注册表缓存（按 mtime+size 失效，避免每条消息重读） */
const _namesCache = new Map(); // file → { key, map }
function readJsonMap(file) {
    let key = 'missing';
    try {
        const st = statSync(file);
        key = `${st.mtimeMs}:${st.size}`;
    }
    catch { /* 文件还没有 */ }
    const hit = _namesCache.get(file);
    if (hit && hit.key === key) return hit.map;
    const map = new Map();
    try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        for (const [id, v] of Object.entries(raw || {})) {
            const name = typeof v === 'string' ? v : (v && (v.name || v.groupName || v.group_name));
            if (typeof name === 'string' && name.trim()) map.set(String(id), name.trim());
        }
    }
    catch { /* 读不出就当空 */ }
    _namesCache.set(file, { key, map });
    return map;
}

/** known-chats.jsonl → scope:id → 最近一次昵称 */
function readLedgerNames(file) {
    let key = 'missing';
    try {
        const st = statSync(file);
        key = `${st.mtimeMs}:${st.size}`;
    }
    catch { /* 还没有台账 */ }
    const hit = _namesCache.get(file);
    if (hit && hit.key === key) return hit.map;
    const map = new Map();
    try {
        const raw = readFileSync(file, 'utf8');
        for (const line of raw.split('\n')) {
            const t = line.trim();
            if (!t) continue;
            try {
                const o = JSON.parse(t);
                if (!o || typeof o.id !== 'string' || !o.id) continue;
                const name = typeof o.name === 'string' ? o.name.trim() : '';
                if (!name) continue;
                map.set(String(o.scope || '') + ':' + o.id, name);
            }
            catch { /* 坏行跳过 */ }
        }
    }
    catch { /* 台账读不出就当空 */ }
    _namesCache.set(file, { key, map });
    return map;
}

function cleanName(raw) {
    const s = String(raw || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[\\/:*?"<>|]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!s) return '';
    return s.length > NAME_MAX ? s.slice(0, NAME_MAX - 1) + '…' : s;
}

/** 这个 peer 显示名（群名 / 私聊昵称）；找不到给 id 尾号 */
export function peerDisplayName(dataRoot, scope, peerId) {
    const id = String(peerId || '');
    const root = String(dataRoot || '');
    if (!id) return '';
    try {
        if (scope === 'group') {
            const reg = readJsonMap(join(root, '.qqbot', 'groups.json'));
            const nm = cleanName(reg.get(id));
            if (nm) return nm;
        }
        const ledger = readLedgerNames(join(root, '.qqbot', 'known-chats.jsonl'));
        const nm2 = cleanName(ledger.get(String(scope || '') + ':' + id));
        if (nm2) return nm2;
    }
    catch { /* 名字读不到就走尾号 */ }
    return '…' + id.slice(-4);
}

/** 标题前缀：群 / 私聊 */
export function titlePrefixOf(scope) {
    return scope === 'group' ? '群' : '私聊';
}

/** 当前序号（不递增） */
export function peekSessionTitle({ dataRoot, scope, peerId } = {}) {
    const st = loadSeq(dataRoot);
    const n = Number(st.peers[String(scope) + ':' + String(peerId)]) || 0;
    return `${titlePrefixOf(scope)}·${peerDisplayName(dataRoot, scope, peerId)} 会话${Math.max(1, n)}`;
}

/** 新建会话时取下一个序号并落盘 */
export function nextSessionTitle({ dataRoot, scope, peerId } = {}) {
    const st = loadSeq(dataRoot);
    const key = String(scope) + ':' + String(peerId);
    const n = (Number(st.peers[key]) || 0) + 1;
    st.peers[key] = n;
    saveSeq(dataRoot, st);
    return `${titlePrefixOf(scope)}·${peerDisplayName(dataRoot, scope, peerId)} 会话${n}`;
}

function titleServiceOf(ctx) {
    try {
        const svc = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : null;
        return svc && typeof svc.rename === 'function' ? svc : null;
    }
    catch {
        return null;
    }
}

/**
 * 给一个 live 会话命名。
 * @param {object} opts
 * @param {object} opts.ctx        插件 cordis ctx（取宿主 sessionTitle 服务）
 * @param {object} opts.session    agent.session（必须是 live）
 * @param {boolean} opts.fresh     true=新建会话（递增序号）；false=resume（标题为空才补）
 * @returns {string} 实际写入的标题（没写就是空串）
 */
export function nameSession({ ctx, session, dataRoot, scope, peerId, fresh = false, logger } = {}) {
    try {
        if (!session) return '';
        const svc = titleServiceOf(ctx);
        if (!svc) return '';
        let current = '';
        try { current = String(svc.get?.(session)?.title || ''); }
        catch { current = ''; }
        if (!fresh && current) return '';       // 旧会话已有标题（人改的 / 上次命名的）→ 不动
        const title = fresh
            ? nextSessionTitle({ dataRoot, scope, peerId })
            : peekSessionTitle({ dataRoot, scope, peerId });
        svc.rename(session, title);
        logger?.debug?.(`[title] 会话命名: ${title}`);
        return title;
    }
    catch (err) {
        logger?.debug?.(`[title] 命名失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        return '';
    }
}
