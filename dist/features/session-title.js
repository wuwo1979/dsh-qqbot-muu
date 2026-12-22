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
 *   · 私聊昵称：三路兜底（2026-12-19 修）
 *       ① known-chats.jsonl —— ⚠️ 它实际写在 **{dataRoot}/表情包/** 下
 *          （middleware-setup 里 `ledgerDataDir = stickerDirOf(config)`）。
 *          本文件早期只找 {dataRoot}/.qqbot/ 那份，**永远读不到**，私聊于是全退化成尾号。
 *          现在两处都找，优先采用带 name 的记录。
 *       ② group-members.jsonl —— QQ 私聊接口**根本不返回 senderName**，c2c 台账 name 恒为空；
 *          但同一个人在群里说过话，那里就记着昵称，可按 openid 反查。
 *       ③ msg-history 明细 —— 最后兜底，同样按 openid 反查 n 字段。
 *
 * 兼容：
 *   · 宿主没有 sessionTitle 服务 / 会话不是 live / 标题非法 → 全程 try/catch，绝不影响入站；
 *   · 新建会话递增「会话N」；已存在的会话（含进程内 live）每次入站会校正一次：
 *     空标题、宿主自动标题、本插件旧格式标题都更新；人手动改的标题保持不动。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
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

/** 群成员台账 group-members.jsonl → openid → 昵称（按文件 mtime+size 缓存） */
function readMemberNames(file) {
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
                const mid = typeof o.mid === 'string' ? o.mid.trim() : '';
                const name = typeof o.name === 'string' ? o.name.trim() : '';
                if (!mid || !name) continue;
                if (/^[0-9A-Fa-f]{32}$/.test(name) || name === mid) continue; // 昵称位塞了 openid，不算
                map.set(mid, name);
            }
            catch { /* 坏行跳过 */ }
        }
    }
    catch { /* 读不出就当空 */ }
    _namesCache.set(file, { key, map });
    return map;
}

/** msg-history/<dir>/*.jsonl → openid → 昵称（逐目录、取最近两个文件） */
function readHistoryNames(msgHistoryRoot, peerId) {
    const map = new Map();
    const id = String(peerId || '');
    if (!id) return map;
    const dirs = ['c2c_' + id, 'group_' + id];
    for (const d of dirs) {
        const base = join(msgHistoryRoot, d);
        let files = [];
        try { files = readdirSync(base).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-2); }
        catch { continue; }
        for (const f of files) {
            let lines = [];
            try {
                const st = statSync(join(base, f));
                if (st.size > 4 * 1024 * 1024) continue;
                lines = readFileSync(join(base, f), 'utf8').split('\n');
            }
            catch { continue; }
            for (const ln of lines) {
                if (!ln || ln.charCodeAt(0) !== 123) continue;
                try {
                    const o = JSON.parse(ln);
                    const sid = String(o.s || '');
                    const nm = String(o.n || '').trim();
                    if (sid && nm && !/^[0-9A-Fa-f]{32}$/.test(nm) && nm !== sid && nm !== '机器人') {
                        map.set(sid, nm);
                    }
                }
                catch { /* 跳过坏行 */ }
            }
        }
    }
    return map;
}

/**
 * 这个 peer 的显示名（群名 / 私聊昵称）；实在找不到才给 id 尾号。
 * 2026-12-19：私聊昵称走三路兜底，修掉"私聊永远显示尾号"。
 */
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
        // ① 聊天台账：真实落点是 {dataRoot}/表情包/，老位置 {dataRoot}/.qqbot/ 也认
        for (const dir of ['表情包', '.qqbot']) {
            const ledger = readLedgerNames(join(root, dir, 'known-chats.jsonl'));
            const nm = cleanName(ledger.get(String(scope || '') + ':' + id));
            if (nm) return nm;
        }
        // ② 群成员台账：私聊接口不给昵称，靠"这个人平时在群里叫什么"反查
        for (const dir of ['表情包', '.qqbot']) {
            const members = readMemberNames(join(root, dir, 'group-members.jsonl'));
            const nm = cleanName(members.get(id));
            if (nm) return nm;
        }
        // ③ 消息历史明细兜底
        for (const dir of ['', '.qqbot']) {
            const hist = readHistoryNames(join(root, dir, 'msg-history'), id);
            const nm = cleanName(hist.get(id));
            if (nm) return nm;
        }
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
        let snap = null;
        try { snap = svc.get?.(session) || null; }
        catch { snap = null; }
        const current = String(snap?.title || '');
        const sourceKind = String(snap?.source?.kind || '');
        // 我们生成的固定格式（也是 rename() 的产物，source.kind 会变成 user）。
        // 旧版只按「非空」判断，导致带尾号的旧标题永远是 user 源、resume/live 时再也不更新。
        const isOurs = /^(群|私聊)·[\s\S]* 会话\d+$/.test(current);
        if (!fresh) {
            // 人手动改过的名字不动；空标题、自动标题（fallback/provider）、
            // 以及我们自己的旧格式标题都允许校正（后者可把「…尾号」补成真昵称）。
            if (current && sourceKind === 'user' && !isOurs) return '';
            if (current && !sourceKind && !isOurs) return '';
        }
        // 旧会话保留它自己的「会话N」：peekSessionTitle 取的是该 peer 的最新序号，
        // 直接用它会把老会话改成新会话的编号（甚至和当前会话撞号）。
        const curN = (() => {
            const m = current.match(/ 会话(\d+)$/);
            return m ? Number(m[1]) : 0;
        })();
        const title = fresh
            ? nextSessionTitle({ dataRoot, scope, peerId })
            : (isOurs && curN > 0
                ? `${titlePrefixOf(scope)}·${peerDisplayName(dataRoot, scope, peerId)} 会话${curN}`
                : peekSessionTitle({ dataRoot, scope, peerId }));
        if (!fresh && title === current) return '';
        svc.rename(session, title);
        logger?.debug?.(`[title] 会话命名: ${title}`);
        return title;
    }
    catch (err) {
        logger?.debug?.(`[title] 命名失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        return '';
    }
}
