// 投喂后的轻量上下文承接：只在真实发送回执确认后写入；同部署/账号/会话/发送者，接下来两轮或 5 分钟内有效，先到先失效。
// 纯进程内短期状态，不逐条消息读写 JSON；撤回、规则保存（收紧）立即失效。
import { join } from 'node:path';

export const FEED_CONTEXT_SCHEMA = 1;
export const FEED_CONTEXT_TTL_MS = 5 * 60 * 1000;
export const FEED_CONTEXT_TURNS = 2;
const MAX_ENTRIES = 500;

/** 兼容诊断：短期承接线索不再落盘，返回旧路径仅用于迁移清理说明。 */
export function feedContextPath(dataRoot) {
  return join(String(dataRoot || ''), '.qqbot', 'chat-feed-context.json');
}
function keyOf(dataRoot, account, kind, peer, senderId) {
  return [String(dataRoot || ''), String(account || ''), String(kind || ''), String(peer || ''), String(senderId || '')].join('|');
}
const memory = new Map();
function purge(now) {
  for (const [k, v] of memory) if (!v || Number(v.expiresAt) <= Number(now) || Number(v.remaining) <= 0) memory.delete(k);
  if (memory.size > MAX_ENTRIES) {
    const rows = [...memory.entries()].sort((a, b) => Number(b[1]?.at || 0) - Number(a[1]?.at || 0)).slice(0, MAX_ENTRIES);
    memory.clear();
    for (const [k, v] of rows) memory.set(k, v);
  }
}
function cleanItem(item) {
  try {
    if (item === undefined || item === null) return null;
    if (typeof item === 'string') return item.slice(0, 40);
    if (typeof item === 'object') return JSON.parse(JSON.stringify(item).slice(0, 300));
    return String(item).slice(0, 40);
  } catch { return null; }
}

/** 发送确认后写入；同一发送者再次投喂会覆盖为最新一条并重置两轮/五分钟。 */
export function recordFeedContext({ dataRoot, account = '', kind = 'c2c', peer = '', senderId = '', type = '', item = null, now = Date.now() }) {
  try {
    if (!dataRoot || !peer || !senderId || !type) return { ok: false, reason: 'missing' };
    purge(now);
    const key = keyOf(dataRoot, account, kind, peer, senderId);
    memory.set(key, {
      account: String(account), kind: String(kind), peer: String(peer), senderId: String(senderId),
      type: String(type).slice(0, 40), item: cleanItem(item),
      remaining: FEED_CONTEXT_TURNS, at: Number(now), expiresAt: Number(now) + FEED_CONTEXT_TTL_MS,
    });
    purge(now);
    return { ok: true, key };
  } catch { return { ok: false, reason: 'state' }; }
}

/** 普通回合开始时取一次并消耗一轮；过期/用完立即删除。 */
export function consumeFeedContext({ dataRoot, account = '', kind = 'c2c', peer = '', senderId = '', now = Date.now() }) {
  try {
    if (!dataRoot || !peer || !senderId) return null;
    purge(now);
    const key = keyOf(dataRoot, account, kind, peer, senderId);
    const e = memory.get(key);
    if (!e) return null;
    const expired = Number(e.expiresAt) <= Number(now) || Number(e.remaining) <= 0;
    if (expired) { memory.delete(key); return null; }
    const out = { type: e.type, item: e.item, at: e.at, remaining: Number(e.remaining) };
    e.remaining = Number(e.remaining) - 1;
    if (e.remaining <= 0) memory.delete(key);
    return out;
  } catch { return null; }
}

export function invalidateFeedContext({ dataRoot, account = '', kind = 'c2c', peer = '', senderId = '', reason = '' } = {}) {
  try {
    if (!dataRoot || !peer || !senderId) return false;
    return memory.delete(keyOf(dataRoot, account, kind, peer, senderId));
  } catch { return false; }
}

/** 规则/边界保存时调用：当前部署全部投喂承接线索立即失效（收紧立即生效）。 */
export function invalidateAllFeedContexts(dataRoot) {
  try {
    if (!dataRoot) return false;
    const prefix = String(dataRoot) + '|';
    let n = 0;
    for (const k of [...memory.keys()]) if (k.startsWith(prefix)) { memory.delete(k); n += 1; }
    return n > 0;
  } catch { return false; }
}

/** 供测试清理：避免同进程多组用例共享短期状态。 */
export function clearFeedContexts() { memory.clear(); }

function itemLabel(item) {
  if (!item) return '';
  if (typeof item === 'string') return item;
  if (typeof item === 'object') return String(item.name || item.label || item.food || item.id || '').slice(0, 24);
  return String(item).slice(0, 24);
}

/** 注入当前合法上下文的轻量承接块；只说明刚发生投喂，不要求每轮重复道谢。 */
export function formatFeedContextBlock(entry) {
  if (!entry || !entry.type) return '';
  const label = itemLabel(entry.item);
  const what = entry.type === 'drink' || /奶茶|咖啡|茶|果汁/.test(label) ? (label || '饮料') : (label || '好吃的');
  return `\n[投喂线索]刚才 TA 投喂了${what}，你已经接住并回应过。若 TA 接着聊味道、分量或下次再带，可自然承接；本轮若同时有情绪、问题或任务，先回应完整消息，不要只重复谢谢投喂。[/投喂线索]`;
}
