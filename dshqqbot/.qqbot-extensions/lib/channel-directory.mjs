/**
 * channel-directory.mjs — 「跨渠道统一管理」的唯一读模型 / 偏好落盘。
 *
 * 这里不新建消息库、不搬聊天记录。只是把已经存在的渠道真相并按
 * (platform, accountId, kind, rawId) 四元组投影到一张只读目录：
 *   · QQ       : group-tiers.json + groups.json + QQ 台账
 *   · 微信     : dsh-wechat-muu 写出的运行时快照（联系人/群/事实）+ 台账里的 wechat 行
 *   · 小天才   : dsh-xtc-muu 快照（运行中）或缺席时的历史 xtc-peers/台账
 *   · 未知旧项 : group-tiers 里无法确认来源的原始 ID，保留并标 unknown，不猜测归属
 *
 * 外部渠道的特别关心单独存 channel-preferences.json（按平台+账号分桶），
 * 不再往 QQ 的 group-tiers.json 里塞微信 wxid / 小天才数字 ID。
 * 读模型只读；写操作仅有 setDirectoryPriority / migrateLegacyTiers，均带备份、回读。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, statSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadGroupTiers, saveGroupTiers, setGroupTier, setPersonTier, nickIndexOf } from './group-tiers.mjs';
import { writeJsonAtomic, writeTextAtomic } from './atomic-write.mjs';

export const PREFS_FILE = 'channel-preferences.json';
export const SNAPSHOT_DIR = 'channel-directory';
export const SNAPSHOT_SCHEMA = 1;
const SNAPSHOT_MAX_AGE = 75_000;
const PLATFORMS = new Set(['qq', 'wechat', 'xtc', 'unknown', 'global']);
const KINDS = new Set(['person', 'group']);
const PLATFORM_LABEL = { qq: 'QQ', wechat: '微信', xtc: '小天才', unknown: '来源未知', global: '共享画像' };
const KIND_LABEL = { person: '联系人', group: '群聊' };

function hash(s, n = 12) { return createHash('sha1').update(String(s)).digest('hex').slice(0, n); }
function plain(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function str(v, n = 200) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n); }
function safeId(v, n = 128) { return /^[A-Za-z0-9_:.@-]{1,128}$/.test(String(v || '')) ? String(v).slice(0, n) : ''; }
function ensureDir(p) { mkdirSync(p, { recursive: true }); }
function copyIf(p, bak) { try { if (existsSync(p)) copyFileSync(p, bak); } catch { /* 备份失败由调用方决定是否继续 */ } }

export function prefsPathOf(dataRoot) { return join(String(dataRoot || '.'), '.qqbot-extensions', 'data', PREFS_FILE); }
export function snapshotDirOf(dataRoot) { return join(String(dataRoot || '.'), '.qqbot', SNAPSHOT_DIR); }

function emptyPrefs() { return { schema: 1, updatedAt: 0, channels: {} }; }

export function loadChannelPrefs(dataRoot) {
  const p = prefsPathOf(dataRoot);
  if (!existsSync(p)) return emptyPrefs();
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (!plain(j) || !plain(j.channels)) return emptyPrefs();
    // 只保留我们认识的形状；脏项忽略不抛（面板不能因一份偏好文件整页挂掉）。
    const out = emptyPrefs();
    out.updatedAt = Number(j.updatedAt) || 0;
    for (const platform of ['wechat', 'xtc']) {
      const ps = j.channels?.[platform];
      if (!plain(ps)) continue;
      out.channels[platform] = {};
      for (const [acct, a] of Object.entries(ps)) {
        if (!plain(a) || !safeId(acct)) continue;
        const rec = { label: str(a.label, 60), updatedAt: Number(a.updatedAt) || 0, people: {}, groups: {} };
        for (const kind of ['people', 'groups']) {
          if (!plain(a[kind])) continue;
          for (const [rawId, v] of Object.entries(a[kind])) {
            if (!safeId(rawId) || !plain(v) || typeof v.priority !== 'boolean') continue;
            rec[kind][rawId] = { priority: v.priority, updatedAt: Number(v.updatedAt) || 0, source: str(v.source, 40) || 'qqbot-dock' };
          }
        }
        out.channels[platform][acct] = rec;
      }
    }
    return out;
  } catch { return emptyPrefs(); }
}

function saveChannelPrefs(dataRoot, prefs) {
  const p = prefsPathOf(dataRoot);
  try {
    ensureDir(join(String(dataRoot), '.qqbot-extensions', 'data'));
    if (existsSync(p)) copyIf(p, p + '.bak');
    prefs.updatedAt = Date.now();
    writeJsonAtomic(p, prefs);
    return { ok: true, path: p };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
}

function prefEntry(prefs, platform, accountId, kind, rawId) {
  const key = kind === 'group' ? 'groups' : 'people';
  return prefs.channels?.[platform]?.[accountId]?.[key]?.[rawId] || null;
}

/**
 * 外部渠道插件用的同步查询。返回 true/false = 用户显式设置；null = 没设置（由插件旧配置决定）。
 * 每次读盘 —— 文件很小，换来的是统一面板改完下一条消息立即按新偏好执行，不需要重启或 IPC。
 */
export function isChannelPriority(dataRoot, platform, accountId, kind, rawId) {
  if (!['wechat', 'xtc'].includes(String(platform))) return null;
  const p = prefEntry(loadChannelPrefs(dataRoot), String(platform), String(accountId || ''), String(kind), String(rawId || ''));
  return p && typeof p.priority === 'boolean' ? p.priority : null;
}

/** 插件运行时快照：只写自己平台/账号拥有的对象，不碰其他平台文件。 */
export function writeSnapshot(dataRoot, platform, snapshot = {}) {
  try {
    if (!['wechat', 'xtc'].includes(String(platform))) return { ok: false, error: 'bad platform' };
    const accountId = safeId(snapshot?.account?.id);
    if (!accountId) return { ok: false, error: 'account id required' };
    const dir = snapshotDirOf(dataRoot);
    ensureDir(dir);
    const file = join(dir, `${platform}-${hash(accountId)}.json`);
    const clean = {
      schema: SNAPSHOT_SCHEMA,
      platform,
      plugin: str(snapshot.plugin, 60),
      instanceId: str(snapshot.instanceId, 80),
      loadedAt: Number(snapshot.loadedAt) || 0,
      updatedAt: Date.now(),
      state: str(snapshot.state || 'ready', 40),
      account: { id: accountId, label: str(snapshot.account?.label, 60) || accountId },
      capabilities: {
        completeGroupList: snapshot?.capabilities?.completeGroupList === true,
        groupListReason: str(snapshot?.capabilities?.groupListReason, 160),
      },
      contacts: (Array.isArray(snapshot.contacts) ? snapshot.contacts : []).slice(0, 500).map((c) => ({
        rawId: safeId(c?.rawId), name: str(c?.name, 80), relation: str(c?.relation, 80),
        legacyPriority: c?.legacyPriority === true,
        link: { qq: safeId(c?.link?.qq) || '' },
        facts: (Array.isArray(c?.facts) ? c.facts : []).slice(-20).map((f) => str(f, 160)).filter(Boolean),
      })).filter((c) => c.rawId),
      groups: (Array.isArray(snapshot.groups) ? snapshot.groups : []).slice(0, 500).map((g) => ({
        rawId: safeId(g?.rawId), name: str(g?.name, 80), legacyPriority: g?.legacyPriority === true,
        source: str(g?.source, 30) || 'watch',
      })).filter((g) => g.rawId),
    };
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
    // 先写临时文件再 rename，另一个进程不会读到半截 JSON。
    try { renameSync(tmp, file); } catch { copyIf(tmp, file); try { unlinkSync(tmp); } catch { /* ignore */ } }
    return { ok: true, file };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
}

function loadSnapshots(dataRoot) {
  const dir = snapshotDirOf(dataRoot);
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!/^(wechat|xtc)-[a-f0-9]{12}\.json$/.test(name)) continue;
    try {
      const f = join(dir, name);
      const j = JSON.parse(readFileSync(f, 'utf8'));
      if (!plain(j) || j.schema !== SNAPSHOT_SCHEMA || !['wechat', 'xtc'].includes(j.platform) || !safeId(j.account?.id)) continue;
      j._file = name;
      j._mtime = statSync(f).mtimeMs;
      out.push(j);
    } catch { /* 单份坏快照不影响其他渠道 */ }
  }
  return out;
}

function qqAccountOf(qqAccount) {
  const id = safeId(qqAccount?.id) || 'qq:local';
  return { id, label: str(qqAccount?.label, 60) || 'QQ 账号' };
}

function readDbRows(dataRoot) {
  // 只读快照式查询：node:sqlite 同步 API 在另一个扩展进程读 WAL 没问题。
  const rows = { chat: [], cards: [] };
  try {
    const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ? { DatabaseSync: process.getBuiltinModule('node:sqlite').DatabaseSync } : {};
    if (!DatabaseSync) return rows;
    const f = join(String(dataRoot), '.qqbot', 'memory.db');
    if (!existsSync(f)) return rows;
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      rows.chat = db.prepare("SELECT scope, coalesce(src,'') src, COUNT(*) n, MAX(ts) lastTs, SUM(CASE WHEN dir='in' THEN 1 ELSE 0 END) inbound FROM chat GROUP BY scope, src").all()
        .map((r) => ({ scope: String(r.scope || ''), src: String(r.src || ''), n: Number(r.n) || 0, lastTs: Number(r.lastTs) || 0, inbound: Number(r.inbound) || 0 }));
      rows.cards = db.prepare("SELECT scope, ckey, cvalue, ts FROM persona WHERE ckey LIKE 'card:%' ORDER BY ts ASC").all()
        .map((r) => ({ scope: String(r.scope || ''), ckey: String(r.ckey || ''), cvalue: String(r.cvalue || ''), ts: Number(r.ts) || 0 }));
    } finally { try { db.close(); } catch { /* ignore */ } }
  } catch { /* 库被锁/未装 sqlite 时目录退化为注册表视图，不影响对话 */ }
  return rows;
}

function cardDisplayName(cvalue, ckey) {
  const v = String(cvalue || '');
  const i = v.indexOf('：');
  if (i > 0 && i < 80) return { name: v.slice(0, i).trim(), text: v.slice(i + 1).trim() };
  return { name: String(ckey || '').replace(/^card:/, '').trim(), text: v.trim() };
}

/**
 * @param {string} dataRoot  dshqqbot
 * @param {{qqAccount?:{id:string,label?:string}}} opts
 */
export function buildDirectory(dataRoot, opts = {}) {
  const root = String(dataRoot || '.');
  const qqAcct = qqAccountOf(opts.qqAccount);
  const prefs = loadChannelPrefs(root);
  const now = Date.now();
  const objs = new Map(); // key -> object
  const accounts = new Map(); // platform:account -> account meta
  const addAccount = (platform, accountId, label, extra = {}) => {
    const k = `${platform}:${accountId}`;
    if (!accounts.has(k)) accounts.set(k, { platform, platformLabel: PLATFORM_LABEL[platform] || platform, id: accountId, label: label || accountId, ...extra });
    return accounts.get(k);
  };
  const add = (o) => {
    const platform = o.platform, accountId = o.accountId, kind = o.kind, rawId = o.rawId;
    if (!platform || !accountId || !kind || !rawId) return null;
    o.key = `${platform}:${accountId}:${kind}:${rawId}`;
    o.platformLabel = PLATFORM_LABEL[platform] || platform;
    o.kindLabel = KIND_LABEL[kind] || kind;
    o.sources = [...new Set((o.sources || []).filter(Boolean))];
    if (objs.has(o.key)) {
      const prev = objs.get(o.key);
      for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') prev[k] = v;
      prev.sources = [...new Set([...(prev.sources || []), ...(o.sources || [])])];
      return prev;
    }
    objs.set(o.key, o);
    return o;
  };

  // ── 1) 插件快照（当前/最后一次已知状态）────────────────────────────────
  const snaps = loadSnapshots(root);
  const multipleWx=new Set(snaps.filter(s=>s.platform==='wechat').map(s=>s.account?.id)).size>1;
  const WX_LEGACY = 'wechat-legacy';
  const wxLegacyLabel = '微信（历史台账，未绑定真实账号）';
  function addWechatLegacyAccount() {
    if (!accounts.has('wechat:' + WX_LEGACY)) {
      addAccount('wechat', WX_LEGACY, wxLegacyLabel, {
        online: false, status: 'historical', stale: true, source: 'memory.chat',
        capabilities: { completeGroupList: false, groupListReason: '旧版台账/画像未带账号标识，无法确认属于哪个真实账号；仅作历史展示' },
      });
    }
  }
  function wxScope(scope) {
    const parts=/^wechat-acct:([^:]+):(.+)$/.exec(scope);
    if(!parts)return null;
    try{
      const id=decodeURIComponent(parts[1]);
      return safeId(id) && safeId(parts[2]) ? {id,raw:parts[2],label:accounts.get('wechat:'+id)?.label || '微信（历史台账）'} : null;
    }catch{return null}
  }
  const snapByPlatform = new Map();
  for (const s of snaps) {
    const age = now - Number(s.updatedAt || 0);
    const fresh = age >= 0 && age <= SNAPSHOT_MAX_AGE && s.state === 'ready';
    const snapStatus = fresh ? 'active' : (s.state === 'unavailable' ? 'unavailable' : 'stale');
    if (!snapByPlatform.has(s.platform) || fresh) snapByPlatform.set(s.platform, s);
    const platform = s.platform, accountId = s.account.id, label = s.account.label || accountId;
    addAccount(platform, accountId, label, {
      online: fresh, status: snapStatus, updatedAt: Number(s.updatedAt) || 0,
      ageMs: Math.max(0, age), stale: !fresh, plugin: s.plugin,
      capabilities: { completeGroupList: s.capabilities?.completeGroupList === true, groupListReason: s.capabilities?.groupListReason || '' },
      source: 'plugin-snapshot',
    });
    for (const c of (s.contacts || [])) {
      const rawId = safeId(c.rawId); if (!rawId) continue;
      add({
        platform, accountId, accountLabel: label, kind: 'person', rawId,
        name: str(c.name, 80) || ('#' + rawId.slice(-4)),
        source: 'plugin-snapshot', sources: ['plugin-snapshot'], pluginState: snapStatus, historical: !fresh,
        canManage: fresh, legacyPriority: c.legacyPriority === true,
        link: c.link?.qq ? { qq: c.link.qq } : undefined,
        nativeFacts: Array.isArray(c.facts) ? c.facts : [], relation: c.relation || '',
      });
    }
    for (const g of (s.groups || [])) {
      const rawId = safeId(g.rawId); if (!rawId) continue;
      add({
        platform, accountId, accountLabel: label, kind: 'group', rawId,
        name: str(g.name, 80) || ('#' + rawId.slice(-4)),
        source: 'plugin-snapshot', sources: ['plugin-snapshot'], pluginState: snapStatus, historical: !fresh,
        canManage: fresh, legacyPriority: g.legacyPriority === true,
      });
    }
  }

  // ── 2) QQ：groups.json / 台账 / 特别关心名单 ───────────────────────────────
  addAccount('qq', qqAcct.id, qqAcct.label, { online: true, status: 'active', stale: false, source: 'qq-registry', capabilities: { completeGroupList: true, groupListReason: 'QQ 群注册表 groups.json + 台账' } });
  const db = readDbRows(root);
  let nick = {};
  try { nick = nickIndexOf(root) || {}; } catch { nick = {}; }
  const xtcPeers = (() => { try { return JSON.parse(readFileSync(join(root, '.qqbot', 'xtc-peers.json'), 'utf8')) || {}; } catch { return {}; } })();
  const xtcLegacyIds = new Set([
    ...Object.keys(xtcPeers),
    ...snaps.filter((s) => s.platform === 'xtc').flatMap((s) => (s.contacts || []).map((c) => c.rawId)),
  ].filter((id) => safeId(id)));
  // 同一个数字 ID 同时出现在 QQ 联系人/台账和 XTC 联系人里时，旧名单里这一项无法确认是哪一个，按未知处理。
  const ambiguousLegacy = (id) => !/^[0-9A-Fa-f]{32}$/.test(id) && xtcLegacyIds.has(id);
  let groupsReg = {};
  try { groupsReg = JSON.parse(String(readFileSync(join(root, '.qqbot', 'groups.json'), 'utf8')).replace(/^\uFEFF/, '')) || {}; } catch { groupsReg = {}; }
  const tiers = (() => { try { return loadGroupTiers(root, {}); } catch { return { priority: [], priorityPeople: [], normal: [] }; } })();
  const qqPriGroups = new Set((tiers.priority || []).map((x) => String(x).replace(/^group:/, '')));
  const qqPriPeople = new Set((tiers.priorityPeople || []).map((x) => String(x).replace(/^c2c:/, '')));
  const qqActivity = new Map(); // rawId -> {kind,n,lastTs,inbound}
  const qqKind = new Map();
  for (const r of db.chat) {
    const s = r.scope;
    const qqSrc = /^msg-history/.test(r.src) || r.src === 'qq' || /^qq-/.test(r.src);
    const qqGroup = s.startsWith('group:') && r.src !== 'ha-recovery';
    const qqC2c = s.startsWith('c2c:') && qqSrc;
    if (!qqGroup && !qqC2c) continue;
    const kind = qqGroup ? 'group' : 'person';
    const rawId = s.slice(s.indexOf(':') + 1);
    if (!safeId(rawId)) continue;
    const k = kind + ':' + rawId;
    const a = qqActivity.get(k) || { n: 0, inbound: 0, lastTs: 0 };
    a.n += r.n; a.inbound += r.inbound; a.lastTs = Math.max(a.lastTs, r.lastTs);
    qqActivity.set(k, a); qqKind.set(rawId, kind);
  }
  for (const id of Object.keys(groupsReg)) {
    if (!safeId(id)) continue;
    const a = qqActivity.get('group:' + id) || { n: 0, inbound: 0, lastTs: 0 };
    add({
      platform: 'qq', accountId: qqAcct.id, accountLabel: qqAcct.label, kind: 'group', rawId: id,
      name: str(groupsReg[id]?.name, 80) || ('群 #' + id.slice(-4)), source: 'groups.json', sources: ['groups.json'],
      pluginState: 'active', historical: false, canManage: true, priority: qqPriGroups.has(id), prioritySource: qqPriGroups.has(id) ? 'qq-tier' : null,
      activity: { messages: a.n, inbound: a.inbound, lastAt: a.lastTs || Number(groupsReg[id]?.lastAt) || 0 },
    });
  }
  for (const [k, a] of qqActivity) {
    const [kind, rawId] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
    if (objs.has(`qq:${qqAcct.id}:${kind}:${rawId}`)) continue;
    if (kind === 'group' && !groupsReg[rawId] && a.n === 0) continue;
    const nm = kind === 'person' ? (nick[rawId] || '') : '';
    add({
      platform: 'qq', accountId: qqAcct.id, accountLabel: qqAcct.label, kind, rawId,
      name: nm || ('#' + rawId.slice(-4)), source: 'memory.chat', sources: ['memory.chat'],
      pluginState: 'active', historical: false, canManage: true,
      priority: kind === 'person' ? (qqPriPeople.has(rawId) && !ambiguousLegacy(rawId)) : qqPriGroups.has(rawId),
      prioritySource: (kind === 'person' ? (qqPriPeople.has(rawId) && !ambiguousLegacy(rawId)) : qqPriGroups.has(rawId)) ? 'qq-tier' : null,
      activity: { messages: a.n, inbound: a.inbound, lastAt: a.lastTs },
    });
  }
  // 名单里还没进台账/群表的 QQ 原始项：只认 32 位 hex openid 或明确在 QQ 表中出现过的；
  // 其他无法证实为 QQ 的旧数字 ID 若仍在名单里，走 unknown 保留，不冒充 QQ。
  for (const id of qqPriPeople) {
    if (objs.has(`qq:${qqAcct.id}:person:${id}`) && !ambiguousLegacy(id)) continue;
    if (!ambiguousLegacy(id) && (/^[0-9A-Fa-f]{32}$/.test(id) || nick[id])) {
      add({
        platform: 'qq', accountId: qqAcct.id, accountLabel: qqAcct.label, kind: 'person', rawId: id,
        name: nick[id] || ('#' + id.slice(-4)), source: 'group-tiers.priorityPeople', sources: ['group-tiers.priorityPeople'],
        pluginState: 'active', historical: false, canManage: true, priority: true, prioritySource: 'qq-tier',
        activity: { messages: 0, inbound: 0, lastAt: 0 },
      });
    } else if (!objs.has(`unknown:qq-legacy:person:${id}`)) {
      add({
        platform: 'unknown', accountId: 'qq-legacy', accountLabel: 'QQ 旧名单（未确认来源）', kind: 'person', rawId: id,
        name: '#' + id.slice(-4), source: 'group-tiers.priorityPeople', sources: ['group-tiers.priorityPeople'],
        pluginState: 'unknown', historical: true, canManage: false, priority: true, prioritySource: 'unknown-legacy',
        warning: ambiguousLegacy(id) ? '该数字 ID 同时存在于 QQ 与 XTC 联系人，旧名单项无法确认属于谁；保留原记录且不自动映射' : '原始记录保留在旧名单；无法确认平台/账号，未自动映射',
        activity: { messages: 0, inbound: 0, lastAt: 0 },
      });
    }
  }

  // ── 3) 台账中的外部会话：补齐插件当前不可用/禁用时的历史对象 ─────────────
  // 小天才当前没有运行快照时，只有确实存在历史 peers/台账才补历史账号；完全没有小天才数据时不要凭空造出本机桥账号。
  const xtcAcct = { id: 'xtc-bridge', label: '小天才 · 本机桥' };
  const xtcSnap = snapByPlatform.get('xtc') || snaps.find((s) => s.platform === 'xtc');
  const hasFreshXtc = !!(xtcSnap && (now - Number(xtcSnap.updatedAt || 0)) <= SNAPSHOT_MAX_AGE && xtcSnap.state === 'ready');
  const hasXtcHistory = xtcLegacyIds.size > 0 || db.chat.some((r) => /^xtc/.test(r.src) && r.scope.startsWith('c2c:'));
  if (!xtcSnap && hasXtcHistory) addAccount('xtc', xtcAcct.id, xtcAcct.label, { online: false, status: 'historical', stale: true, source: 'legacy-xtc', capabilities: { completeGroupList: false, groupListReason: '插件未加载/已停用；仅显示历史台账' } });
  for (const [id, nm] of Object.entries(xtcPeers)) {
    if (!safeId(id)) continue;
    add({
      platform: 'xtc', accountId: xtcAcct.id, accountLabel: xtcAcct.label, kind: 'person', rawId: id,
      name: str(nm, 80) || ('#' + id.slice(-4)), source: 'xtc-peers.json', sources: ['xtc-peers.json'],
      pluginState: hasFreshXtc ? 'active' : 'historical', historical: !hasFreshXtc, canManage: hasFreshXtc,
      activity: { messages: 0, inbound: 0, lastAt: 0 },
    });
  }
  // 微信历史 canonical c2c:<qq openid>（有显式 qqId 关联）→ 记到对应微信 wxid 对象上，不新增混合对象。
  // 旧版无账号前缀的 wechat:<id> 行/画像不能确定属于哪个真实账号，一律保守归 wechat-legacy，不挂到当前 fresh 账号。
  for (const r of db.chat) {
    if (/^wechat/.test(r.src)) {
      const scoped = wxScope(r.scope);
      if (r.scope.startsWith('wechat:') || scoped) {
        const rawId = scoped?.raw || r.scope.slice('wechat:'.length);
        if (!safeId(rawId)) continue;
        const legacy = !scoped;
        const acctId = scoped?.id || WX_LEGACY;
        const acctLabel = scoped?.label || wxLegacyLabel;
        if (legacy) addWechatLegacyAccount();
        else if (!accounts.has('wechat:' + acctId)) addAccount('wechat', acctId, acctLabel, { online: false, status: 'historical', stale: true, source: 'memory.chat', capabilities: { completeGroupList: false, groupListReason: '未收到该账号插件快照，仅有历史会话' } });
        const isGroup = rawId.endsWith('@chatroom');
        if (!objs.has(`wechat:${acctId}:${isGroup ? 'group' : 'person'}:${rawId}`)) {
          add({
            platform: 'wechat', accountId: acctId, accountLabel: acctLabel, kind: isGroup ? 'group' : 'person', rawId,
            name: '#' + rawId.slice(-4), source: 'memory.chat', sources: ['memory.chat'],
            pluginState: 'historical', historical: true, canManage: false,
            ...(legacy ? { warning: '旧版本微信台账未带账号标识，无法确认属于哪个真实账号；仅归历史台账展示，不自动挂到当前账号' } : {}),
            activity: { messages: 0, inbound: 0, lastAt: 0 },
          });
        }
      }
      continue;
    }
    if (/^xtc/.test(r.src) && (r.scope.startsWith('c2c:') || r.scope.startsWith('xtc:c2c:'))) {
      const rawId = r.scope.startsWith('xtc:c2c:') ? r.scope.slice('xtc:c2c:'.length) : r.scope.slice('c2c:'.length);
      if (!safeId(rawId)) continue;
      add({
        platform: 'xtc', accountId: xtcAcct.id, accountLabel: xtcAcct.label, kind: 'person', rawId,
        name: str(xtcPeers[rawId], 80) || ('#' + rawId.slice(-4)), source: 'memory.chat', sources: ['memory.chat'],
        pluginState: hasFreshXtc ? 'active' : 'historical', historical: !hasFreshXtc, canManage: hasFreshXtc,
        activity: { messages: 0, inbound: 0, lastAt: 0 },
      });
    }
  }
  // 外部私聊写进 canonical scope 的行：只按快照里显式 qqId 关联，且该 qqId 必须有 QQ 侧所有权证据、
  // 唯一指向一个微信联系人、且当前不是多微信账号歧义现场；不因同名/同数字误绑。
  const trustedQQLink = (q) => {
    const s = String(q || '').trim();
    if (!safeId(s)) return '';
    if (/^[0-9A-Fa-f]{32}$/.test(s)) return s;
    if (ambiguousLegacy(s)) return '';
    if (Object.prototype.hasOwnProperty.call(nick, s)) return s;
    if (qqActivity.has('person:' + s)) return s;
    return '';
  };
  const linkOwners = new Map();
  if (!multipleWx) {
    for (const o of objs.values()) {
      if (o.platform !== 'wechat' || o.kind !== 'person' || !o.link?.qq) continue;
      const q = trustedQQLink(o.link.qq);
      if (!q) continue;
      if (!linkOwners.has(q)) linkOwners.set(q, []);
      linkOwners.get(q).push(o);
    }
  }
  for (const [q, owners] of linkOwners) {
    if (owners.length !== 1) continue;
    const o = owners[0];
    for (const r of db.chat) if (/^wechat/.test(r.src) && r.scope === `c2c:${q}`) {
      const a = o.activity || { messages: 0, inbound: 0, lastAt: 0 };
      a.messages += r.n; a.inbound += r.inbound; a.lastAt = Math.max(a.lastAt, r.lastTs); o.activity = a;
    }
  }
  // 其余外部队列：xtc 历史(已处理) / wechat 已处理；把 activity 套到对象上。
  for (const r of db.chat) {
    if (!/^wechat/.test(r.src) || (!r.scope.startsWith('wechat:') && !wxScope(r.scope))) continue;
    const scoped = wxScope(r.scope);
    const rawId = scoped?.raw || r.scope.slice('wechat:'.length);
    const isGroup = rawId.endsWith('@chatroom');
    const acctId = scoped?.id || WX_LEGACY;
    const o = objs.get(`wechat:${acctId}:${isGroup ? 'group' : 'person'}:${rawId}`);
    if (o) {
      const a = o.activity || { messages: 0, inbound: 0, lastAt: 0 };
      a.messages += r.n; a.inbound += r.inbound; a.lastAt = Math.max(a.lastAt, r.lastTs); o.activity = a;
    }
  }
  for (const r of db.chat) {
    if (!/^xtc/.test(r.src) || !(r.scope.startsWith('c2c:') || r.scope.startsWith('xtc:c2c:'))) continue;
    const rawId = r.scope.startsWith('xtc:c2c:') ? r.scope.slice('xtc:c2c:'.length) : r.scope.slice('c2c:'.length);
    const o = objs.get(`xtc:${xtcAcct.id}:person:${rawId}`);
    if (o) {
      const a = o.activity || { messages: 0, inbound: 0, lastAt: 0 };
      a.messages += r.n; a.inbound += r.inbound; a.lastAt = Math.max(a.lastAt, r.lastTs); o.activity = a;
    }
  }
  // 微信私聊里有一类 canonical c2c:<qqId> 行已按 link 归并；不把这种 c2c 行当微信独立对象。

  // ── 4) 偏好生效（显式覆盖 > 插件旧配置 > 否）──────────────────────────────
  for (const o of objs.values()) {
    if (o.platform === 'qq') {
      o.prioritySource = o.priority ? 'qq-tier' : null;
    } else if (['wechat', 'xtc'].includes(o.platform)) {
      const pe = prefEntry(prefs, o.platform, o.accountId, o.kind, o.rawId);
      if (pe) { o.priority = pe.priority === true; o.prioritySource = 'channel-preference'; o.priorityUpdatedAt = pe.updatedAt; o.priorityExplicit = true; }
      else { o.priority = o.legacyPriority === true; o.prioritySource = o.priority ? 'legacy-plugin-config' : null; o.priorityExplicit = false; }
    }
    delete o.legacyPriority;
    if (o.kind === 'person') o.relation = o.relation || '';
    o.activity = o.activity || { messages: 0, inbound: 0, lastAt: 0 };
    o.hasImpression = false;
  }

  // ── 5) 印象卡（数据库原生 + 微信 people.json 原生事实），按来源归到对象 ───
  const cards = [];
  for (const c of db.cards) {
    const { name, text } = cardDisplayName(c.cvalue, c.ckey);
    const scope = c.scope;
    let platform = 'unknown', accountId = 'unknown-legacy', accountLabel = '未归属画像', kind = '', rawId = '';
    if (scope === '__global__') { platform = 'global'; accountId = qqAcct.id; accountLabel = '共享/群级画像（未绑定到具体联系人）'; }
    else if (scope.startsWith('xtc:c2c:')) {
      rawId = scope.slice('xtc:c2c:'.length);
      platform = 'xtc'; accountId = xtcAcct.id; accountLabel = xtcAcct.label; kind = 'person';
    } else if (scope.startsWith('ambiguous:c2c:')) {
      rawId = scope.slice('ambiguous:c2c:'.length);
      platform = 'unknown'; accountId = 'ambiguous'; accountLabel = '归属不明（已隔离保留）'; kind = 'person';
    } else if (scope.startsWith('c2c:')) {
      rawId = scope.slice(4);
      const xtcHit = objs.get(`xtc:${xtcAcct.id}:person:${rawId}`);
      const qqHit = objs.get(`qq:${qqAcct.id}:person:${rawId}`);
      const scoped = db.chat.filter((r) => r.scope === scope);
      const hasX = scoped.some((r) => /^xtc/.test(r.src));
      const hasQ = scoped.some((r) => /^msg-history|^qq/.test(r.src));
      if ((hasX && hasQ) || (xtcHit && qqHit)) { platform = 'unknown'; accountId = 'ambiguous'; accountLabel = '作用域跨渠道冲突'; }
      else if (hasX) { platform = 'xtc'; accountId = xtcAcct.id; accountLabel = xtcAcct.label; kind = 'person'; }
      else if (hasQ) { platform = 'qq'; accountId = qqAcct.id; accountLabel = qqAcct.label; kind = 'person'; }
      else if (xtcHit && !qqHit) { platform = 'xtc'; accountId = xtcAcct.id; accountLabel = xtcAcct.label; kind = 'person'; }
      else if (qqHit && !xtcHit) { platform = 'qq'; accountId = qqAcct.id; accountLabel = qqAcct.label; kind = 'person'; }
    } else if (wxScope(scope)) {
      const wx=wxScope(scope);
      platform='wechat'; accountId=wx.id; accountLabel=wx.label; rawId=wx.raw; kind=rawId.endsWith('@chatroom')?'group':'person';
    } else if (scope.startsWith('wechat:')) {
      rawId = scope.slice('wechat:'.length); kind = rawId.endsWith('@chatroom') ? 'group' : 'person';
      addWechatLegacyAccount();
      platform = 'wechat'; accountId = WX_LEGACY; accountLabel = wxLegacyLabel;
    }
    const linked = !!(kind && rawId && objs.has(`${platform}:${accountId}:${kind}:${rawId}`));
    const quarantinedCard = platform === 'unknown' && scope.startsWith('ambiguous:c2c:');
    const ambiguousCard = platform === 'unknown' && (scope.startsWith('c2c:') || quarantinedCard);
    const linkedObj = linked ? objs.get(`${platform}:${accountId}:${kind}:${rawId}`) : null;
    const legacyCard = platform === 'wechat' && accountId === WX_LEGACY;
    const cardEditable = platform !== 'unknown' && platform !== 'ambiguous' && !legacyCard && (platform === 'global' || (linked && linkedObj?.canManage === true));
    const warning = quarantinedCard
      ? '该记录原 scope 在旧库中同时有 QQ 与小天才来源，归属不明；已隔离保留，不自动归给任何一方。'
      : (ambiguousCard ? '同一 scope 同时有 QQ 与 XTC 台账，无法确认此卡归谁；保留原文并标未归属。'
        : (legacyCard ? '旧版微信画像未带账号标识，无法确认属于哪个真实账号；仅归历史台账展示，不挂到当前账号。' : ''));
    const card = { key: c.ckey, scope, name, text, ts: c.ts, platform, platformLabel: PLATFORM_LABEL[platform] || platform, accountId, accountLabel, kind, kindLabel: kind ? KIND_LABEL[kind] : '', rawId, linked, editable: cardEditable, source: 'memory.persona', ...(warning ? { warning } : {}) };
    cards.push(card);
    if (linked) { const o = linkedObj; o.hasImpression = true; o.impressionCount = (o.impressionCount || 0) + 1; }
  }
  // 微信/小天才人物库里的 facts 是渠道原生「印象卡」；统一视图只读展示，
  // 不改写成 memory.db 的 persona 卡，也不和 QQ/小天才的卡合并。
  for (const o of objs.values()) {
    if ((o.platform === 'wechat' || o.platform === 'xtc') && Array.isArray(o.nativeFacts) && o.nativeFacts.length) {
      const wx = o.platform === 'wechat';
      const staleFacts = o.pluginState !== 'active';
      cards.push({
        key: `${wx ? 'wx' : 'xtc'}-facts:${o.rawId}`, scope: `${wx ? 'bridge-people' : 'xtc-people'}:${o.rawId}`, name: o.name, text: o.nativeFacts.join('；'), facts: o.nativeFacts,
        ts: 0, platform: o.platform, platformLabel: PLATFORM_LABEL[o.platform], accountId: o.accountId, accountLabel: o.accountLabel,
        kind: 'facts', kindLabel: '渠道原生事实', rawId: o.rawId, linked: true, editable: false, source: wx ? 'wechat-bridge/people.json' : 'xtc-bridge/people.json',
        ...(staleFacts ? { historical: true, warning: '快照已过期或身份暂不可用：仅展示最后已知原生事实，不视为当前在线证据。' } : {}),
      });
      o.hasImpression = true; o.impressionCount = (o.impressionCount || 0) + 1;
    }
    delete o.nativeFacts;
  }

  const list = [...objs.values()].map((o) => {
    const has = o.activity.messages > 0;
    return { ...o, hasActivity: has, activity: { ...o.activity, lastAt: Number(o.activity.lastAt) || 0 } };
  }).sort((a, b) => (Number(b.priority) - Number(a.priority)) || ((b.activity?.lastAt || 0) - (a.activity?.lastAt || 0)) || a.name.localeCompare(b.name, 'zh'));

  const accountList = [...accounts.values()].sort((a, b) => a.platform.localeCompare(b.platform));
  // 已经加载 snapshot 的微信账号如果只有历史台账而没账号元数据，这里补上历史账户；
  // 不会把它标 online，也不会挂到另一个 wxid 账号上。
  for (const o of list) {
    if (!accountList.some((a) => a.platform === o.platform && a.id === o.accountId)) {
      accountList.push({ platform: o.platform, platformLabel: PLATFORM_LABEL[o.platform] || o.platform, id: o.accountId, label: o.accountLabel, online: o.pluginState === 'active', status: o.pluginState, stale: o.pluginState !== 'active', source: o.source });
    }
  }
  const revision = createHash('sha256').update(JSON.stringify({ prefsRaw: existsSync(prefsPathOf(root)) ? readFileSync(prefsPathOf(root), 'utf8') : '', tiers: tiers, snaps: snaps.map((s) => [s.platform, s.account?.id, s.updatedAt, s.instanceId]) })).digest('hex').slice(0, 24);
  return {
    ok: true, generatedAt: now, revision,
    accounts: accountList,
    objects: list,
    cards,
    summary: {
      objects: list.length,
      contacts: list.filter((o) => o.kind === 'person').length,
      groups: list.filter((o) => o.kind === 'group').length,
      withActivity: list.filter((o) => o.hasActivity).length,
      impressions: cards.length,
      priority: list.filter((o) => o.priority).length,
      unknown: list.filter((o) => o.platform === 'unknown').length,
    },
  };
}

/** 统一面板的唯一写入口：只改「特别关心」，范围由当前目录中真实存在的对象限定。 */
function directoryWrite(root,work) {
  let lock;
  try {
    const dir=join(root,'.qqbot');ensureDir(dir);
    const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
    lock=new DatabaseSync(join(dir,'directory-write.sqlite'));
    lock.exec('PRAGMA busy_timeout=0;BEGIN IMMEDIATE');
    return work();
  } catch {return {ok:false,error:'目录写入冲突或文件不可用',moved:[]}}
  finally {lock?.close()}
}
export function setDirectoryPriority(dataRoot, change = {}, opts = {}) {
  return directoryWrite(dataRoot,()=>setPriorityLocked(dataRoot,change,opts));
}
function setPriorityLocked(dataRoot,change,opts) {
  const root = String(dataRoot || '.');
  const qqAcct = qqAccountOf(opts.qqAccount);
  const platform = str(change.platform, 20), accountId = safeId(change.accountId), kind = str(change.kind, 12), rawId = safeId(change.rawId);
  if (!['qq', 'wechat', 'xtc'].includes(platform) || !accountId || !KINDS.has(kind) || !rawId || typeof change.on !== 'boolean') return { ok: false, error: '无效的平台/账号/对象' };
  const before = buildDirectory(root, opts);
  if (change.revision && change.revision !== before.revision) return { ok: false, error: '目录已变更，请刷新确认' };
  const obj = before.objects.find((o) => o.platform === platform && o.accountId === accountId && o.kind === kind && o.rawId === rawId);
  if (!obj) return { ok: false, error: '对象不在当前账号/平台的目录中，拒绝跨账号写入' };
  if (!obj.canManage) {
    const staleEvidence = obj.pluginState && obj.pluginState !== 'active';
    return { ok: false, error: staleEvidence ? '该账号快照已过期或身份暂不可用，仅展示；恢复在线后再修改' : '来源未知的记录只展示，不自动绑定' };
  }
  if (obj.priority === change.on) return { ok: false, error: '状态已变化' };
  if (platform === 'qq') {
    if (accountId !== qqAcct.id) return { ok: false, error: 'QQ 账号不匹配' };
    const r = kind === 'group' ? setGroupTier(root, [rawId], change.on ? 'priority' : 'normal') : setPersonTier(root, [rawId], change.on ? 'priority' : 'clear');
    if (!r?.ok) return { ok: false, error: r?.reason || '写入失败' };
  } else {
    const prefs = loadChannelPrefs(root);
    const bucket = kind === 'group' ? 'groups' : 'people';
    const rec = prefs.channels[platform]?.[accountId] || (prefs.channels[platform] = prefs.channels[platform] || {}, prefs.channels[platform][accountId] = { label: obj.accountLabel, updatedAt: Date.now(), people: {}, groups: {} });
    rec[bucket] = rec[bucket] || {};
    rec[bucket][rawId] = { priority: change.on, updatedAt: Date.now(), source: 'qqbot-dock' };
    rec.label = obj.accountLabel; rec.updatedAt = Date.now();
    const saved = saveChannelPrefs(root, prefs);
    if (!saved.ok) return { ok: false, error: saved.error || '写入失败' };
  }
  const after = buildDirectory(root, opts);
  const hit = after.objects.find((o) => o.platform === platform && o.accountId === accountId && o.kind === kind && o.rawId === rawId);
  if (!hit || hit.priority !== change.on) return { ok: false, error: '回读不一致' };
  return { ok: true, directory: after };
}

/**
 * 旧 group-tiers.priorityPeople 里混进了小天才数字 ID：能由 XTC 持久联系人表可靠确认的，
 * 迁到 channel-preferences 的 xtc/xtc-bridge 命名空间；同时从 QQ 名单移除该 ID（不删画像、不删台账）。
 * 无法确认的原始 ID 留在原处，面板标 unknown。重复执行无副作用。
 */
export function migrateLegacyTiers(dataRoot, opts = {}) {
  return directoryWrite(dataRoot,()=>migrateOffline(dataRoot,opts));
}
function migrateOffline(dataRoot,opts) {
  const heartbeat=join(dataRoot,'.qqbot','gateway-heartbeat.json');
  if(existsSync(heartbeat)){
    const hb=JSON.parse(readFileSync(heartbeat,'utf8'));
    let alive=true;
    if(Number.isSafeInteger(hb.pid) && hb.pid>1)try{process.kill(hb.pid,0)}catch(e){alive=e.code!=='ESRCH'}
    if(alive || !Number.isFinite(Date.parse(hb.at)) || Date.now()-Date.parse(hb.at)<15000)
      return {ok:false,error:'网关仍在运行或停机未确认，拒绝在线迁移',moved:[]};
  }
  const fault = opts && opts.__fault && typeof opts.__fault === 'object' ? opts.__fault : {};
  const inject = (name, info) => {
    const f = fault[name];
    if (typeof f === 'function') { f(info); return; }
    if (f) throw new Error(`注入故障：${name}`);
  };
  const tierPath=join(dataRoot,'.qqbot-extensions','data','group-tiers.json');
  const prefsPath=prefsPathOf(dataRoot);
  const raw=p=>existsSync(p)?readFileSync(p,'utf8'):null;
  let initial=null,prefsBefore=null;
  try { initial=raw(tierPath); prefsBefore=raw(prefsPath); }
  catch(e){ return { ok:false, error:'读取迁移目标失败：'+String(e?.message||e), moved:[] }; }
  if(prefsBefore!==null){
    try { const pj=JSON.parse(prefsBefore); if(!plain(pj) || !plain(pj.channels) && pj.channels!==undefined) throw Error('bad shape'); }
    catch { return { ok:false, error:'偏好文件损坏/不可读，拒绝迁移', moved:[] }; }
  }

  const root = String(dataRoot || '.');
  const qqAcct = qqAccountOf(opts.qqAccount);
  const move = [];
  let tiers;
  try { tiers = loadGroupTiers(root, {}); } catch { return { ok: false, error: '群等级文件不可读', moved: [] }; }
  const pri = (tiers.priorityPeople || []).slice();
  if (!pri.length) return { ok: true, moved: [], unknown: [], unchanged: true };
  let nick = {};
  try { nick = nickIndexOf(root) || {}; } catch { nick = {}; }
  const knownQq = new Set(Object.keys(nick));
  for (const id of Object.keys(nick)) knownQq.add(id);
  const db = readDbRows(root);
  for (const r of db.chat) {
    if ((r.src === 'qq' || /^qq-/.test(r.src)) && r.scope.startsWith('c2c:')) knownQq.add(r.scope.slice(4));
  }
  const xtcPeers = (() => { try { return JSON.parse(readFileSync(join(root, '.qqbot', 'xtc-peers.json'), 'utf8')) || {}; } catch { return {}; } })();
  const xtcIds = new Set(Object.keys(xtcPeers).filter((id) => safeId(id)));
  // 已落盘快照中的小天才联系人也是可靠来源（例如 peer 文件丢了）。
  for (const s of loadSnapshots(root)) if (s.platform === 'xtc') for (const c of (s.contacts || [])) if (safeId(c.rawId)) xtcIds.add(c.rawId);
  const removed = [];
  const unknown = [];
  const prefs = loadChannelPrefs(root);
  let changedPrefs = false;
  for (const raw of pri) {
    const id = String(raw).replace(/^c2c:/, '');
    if (/^[0-9A-Fa-f]{32}$/.test(id)) continue; // QQ openid 形状，明确是 QQ
    // 同一个数字 ID 既像 QQ 联系人文又有 XTC 联系人：旧名单项归属不明，保留并标未知，不迁也不擅自给 QQ。
    if (knownQq.has(id) && xtcIds.has(id)) { unknown.push(id); continue; }
    if (knownQq.has(id)) continue; // 仅 QQ 侧已证实联系人
    if (xtcIds.has(id)) {
      const rec = prefs.channels.xtc?.['xtc-bridge'] || (prefs.channels.xtc = prefs.channels.xtc || {}, prefs.channels.xtc['xtc-bridge'] = { label: '小天才 · 本机桥', updatedAt: Date.now(), people: {}, groups: {} });
      rec.people = rec.people || {};
      if (rec.people[id]?.priority===false) {unknown.push(id);continue;}
      if (!rec.people[id]) { rec.people[id] = { priority: true, updatedAt: Date.now(), source: 'legacy-group-tiers-migrate' }; changedPrefs = true; }
      removed.push(id); move.push({ from: 'qq.priorityPeople', to: `xtc/xtc-bridge/person/${id}`, rawId: id });
    } else unknown.push(id);
  }
  if (!removed.length) return { ok: true, moved: [], unknown, unchanged: true };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPathOf = (p) => {
    let cand = `${p}.pre-channel-migrate-${stamp}.bak`;
    for (let i = 1; existsSync(cand); i++) cand = `${p}.pre-channel-migrate-${stamp}-${i}.bak`;
    return cand;
  };
  let tierBackup=null, prefsBackup=null;
  let writtenPrefs=false, writtenTiers=false, expectedPrefsText=null, expectedTierText=null;
  // 只回滚“仍然是我们写出的内容”的文件；检测到外部并发写入时不覆盖对方内容。
  const rollback = () => {
    const notes=[]; let complete=true;
    if(writtenPrefs){
      try {
        const cur=raw(prefsPath);
        if(cur===expectedPrefsText || cur===prefsBefore){
          if(prefsBefore===null){ if(existsSync(prefsPath)) unlinkSync(prefsPath); }
          else if(cur!==prefsBefore) writeTextAtomic(prefsPath,prefsBefore);
          if(raw(prefsPath)!==prefsBefore) throw Error('偏好回滚回读不一致');
          notes.push('prefs:restored');
        } else { complete=false; notes.push('prefs:external-change-kept'); }
      } catch(e) { complete=false; notes.push('prefs:rollback-failed:'+String(e?.message||e)); }
    }
    if(writtenTiers){
      try {
        const cur=raw(tierPath);
        if(cur===expectedTierText || cur===initial){
          if(cur!==initial) writeTextAtomic(tierPath,initial);
          if(raw(tierPath)!==initial) throw Error('名单回滚回读不一致');
          notes.push('tiers:restored');
        } else { complete=false; notes.push('tiers:external-change-kept'); }
      } catch(e) { complete=false; notes.push('tiers:rollback-failed:'+String(e?.message||e)); }
    }
    return { complete, notes };
  };
  // 1) 任何目标写盘之前先做带时间戳的备份，并校验备份字节；备份失败立即中止，两个目标文件都不动。
  try {
    inject('backup',{tierPath,prefsPath});
    if(initial===null) throw Error('群等级源文件不存在');
    tierBackup=backupPathOf(tierPath); copyFileSync(tierPath,tierBackup);
    if(raw(tierBackup)!==initial) throw Error('群等级备份校验不一致');
    if(changedPrefs && prefsBefore!==null){
      prefsBackup=backupPathOf(prefsPath); copyFileSync(prefsPath,prefsBackup);
      if(raw(prefsBackup)!==prefsBefore) throw Error('偏好备份校验不一致');
    }
  } catch(e) {
    return { ok:false, error:'迁移前备份失败，未写入任何文件：'+String(e?.message||e), moved:[], rollback:'none' };
  }
  try {
    // 2) 二次核对：若已有旧进程/其他写入改动任一源文件，直接拒绝。
    if(raw(tierPath)!==initial || raw(prefsPath)!==prefsBefore)
      throw Error('迁移期间配置已变更（疑似旧进程写回），未写入，请复核');
    // 3) 先写偏好（目标），回读校验成功后再写名单（源）。
    if(changedPrefs){
      prefs.updatedAt=Date.now();
      expectedPrefsText=JSON.stringify(prefs,null,2);
      inject('writePrefs',{prefsPath,tierPath});
      writtenPrefs=true;
      writeJsonAtomic(prefsPath,prefs);
      if(raw(prefsPath)!==expectedPrefsText) throw Error('偏好写入回读不一致');
      const prefsBack=loadChannelPrefs(root);
      for(const id of removed) if(prefsBack.channels.xtc?.['xtc-bridge']?.people?.[id]?.priority!==true)
        throw Error('偏好写入回读失败');
      inject('afterWritePrefs',{prefsPath,tierPath});
    }
    // 4) 第二次写盘前重新读取两个文件：检测不遵守新锁的旧进程是否在迁移中途写回/改动。
    if(typeof fault.beforeTiersWrite==='function') fault.beforeTiersWrite({tierPath,prefsPath});
    else if(fault.beforeTiersWrite) throw new Error('注入故障：beforeTiersWrite');
    if(raw(tierPath)!==initial)
      throw Error('检测到旧进程写回或并发修改群等级文件；已回滚本次偏好写入，保留当前源文件待复核');
    if(changedPrefs && raw(prefsPath)!==expectedPrefsText)
      throw Error('检测到并发修改偏好文件；保留现场待复核');
    if(!changedPrefs && raw(prefsPath)!==prefsBefore)
      throw Error('迁移期间偏好文件已变更，待复核');
    // 5) 再写名单（源）；回读两文件均成功才算完成，旧源保留在时间戳备份里。
    const next = pri.filter((x) => !removed.includes(String(x).replace(/^c2c:/, '')));
    const tiersNext = { ...loadGroupTiers(root, {}), priorityPeople: next };
    expectedTierText = JSON.stringify(tiersNext, null, 2);
    inject('writeTiers',{prefsPath,tierPath});
    writtenTiers=true;
    writeJsonAtomic(tierPath,tiersNext);
    inject('afterWriteTiers',{prefsPath,tierPath});
    const tierAfter = loadGroupTiers(root, {});
    const prefsAfter = loadChannelPrefs(root);
    if (tierAfter.priorityPeople.some((x) => removed.includes(String(x).replace(/^c2c:/, '')))) throw Error('QQ 名单回读仍有已迁移项');
    for (const id of removed) if (prefsAfter.channels.xtc?.['xtc-bridge']?.people?.[id]?.priority !== true) throw Error('偏好回读失败');
    if(raw(tierPath)!==expectedTierText || (changedPrefs && raw(prefsPath)!==expectedPrefsText))
      throw Error('迁移回读发现配置被外部修改，已尝试安全回滚，请复核');
    // 迁移审计仅记原始 ID 与去向，不记画像正文。
    try {
      const dir = snapshotDirOf(root); ensureDir(dir);
      writeFileSync(join(dir, 'migration-log.jsonl'), JSON.stringify({ ts: Date.now(), kind: 'legacy-group-tiers', moved: move.map((x) => x.rawId), unknown }) + '\n', { flag: 'a' });
    } catch { /* ignore */ }
    return { ok: true, moved: move, unknown, backupStamped: stamp, backups: { tier: tierBackup, prefs: prefsBackup } };
  } catch (e) {
    const roll=rollback();
    return { ok:false, error:String(e?.message||e), moved:[], rollback:roll.complete?'restored':'incomplete', rollbackNotes:roll.notes, backups:{tier:tierBackup,prefs:prefsBackup} };
  }
}

export default {
  PREFS_FILE, SNAPSHOT_DIR, prefsPathOf, snapshotDirOf, loadChannelPrefs, isChannelPriority,
  writeSnapshot, buildDirectory, setDirectoryPriority, migrateLegacyTiers,
};
