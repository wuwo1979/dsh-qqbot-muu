// 投喂后的轻量上下文承接：只在真实发送回执确认后写入；同账号/会话/发送者，接下来两轮或 5 分钟内有效，先到先失效。
// 不调用模型、不建养成系统；撤回、规则保存（收紧）立即失效。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const FEED_CONTEXT_SCHEMA = 1;
export const FEED_CONTEXT_TTL_MS = 5 * 60 * 1000;
export const FEED_CONTEXT_TURNS = 2;
const MAX_ENTRIES = 500;

export function feedContextPath(dataRoot) {
  return join(String(dataRoot || ''), '.qqbot', 'chat-feed-context.json');
}
function keyOf(account, kind, peer, senderId) {
  return createHash('sha256').update([account, kind, peer, senderId].join('|')).digest('hex').slice(0, 32);
}
function readDoc(dataRoot) {
  const p = feedContextPath(dataRoot);
  if (!existsSync(p)) return { schema: FEED_CONTEXT_SCHEMA, version: 1, entries: {} };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || raw.schema !== FEED_CONTEXT_SCHEMA || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) throw Error('invalid');
    return raw;
  } catch {
    return { schema: FEED_CONTEXT_SCHEMA, version: 1, entries: {}, corrupt: true };
  }
}
function writeDoc(dataRoot, doc) {
  const p = feedContextPath(dataRoot);
  mkdirSync(join(String(dataRoot), '.qqbot'), { recursive: true });
  const now = Date.now();
  const entries = Object.entries(doc.entries || {}).filter(([, v]) => v && Number(v.expiresAt) > now && Number(v.remaining) > 0);
  if (entries.length > MAX_ENTRIES) {
    entries.sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0));
    doc.entries = Object.fromEntries(entries.slice(0, MAX_ENTRIES));
  } else doc.entries = Object.fromEntries(entries);
  doc.version = (Number(doc.version) || 0) + 1;
  const tmp = p + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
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
    const doc = readDoc(dataRoot);
    const key = keyOf(String(account), String(kind), String(peer), String(senderId));
    doc.entries[key] = {
      account: String(account), kind: String(kind), peer: String(peer), senderId: String(senderId),
      type: String(type).slice(0, 40), item: cleanItem(item),
      remaining: FEED_CONTEXT_TURNS, at: Number(now), expiresAt: Number(now) + FEED_CONTEXT_TTL_MS,
    };
    writeDoc(dataRoot, doc);
    return { ok: true, key };
  } catch { return { ok: false, reason: 'io' }; }
}

/** 普通回合开始时取一次并消耗一轮；过期/用完立即删除。 */
export function consumeFeedContext({ dataRoot, account = '', kind = 'c2c', peer = '', senderId = '', now = Date.now() }) {
  try {
    if (!dataRoot || !peer || !senderId) return null;
    const doc = readDoc(dataRoot);
    const key = keyOf(String(account), String(kind), String(peer), String(senderId));
    const e = doc.entries[key];
    if (!e) return null;
    const expired = Number(e.expiresAt) <= Number(now) || Number(e.remaining) <= 0;
    if (expired) {
      delete doc.entries[key];
      writeDoc(dataRoot, doc);
      return null;
    }
    const out = { type: e.type, item: e.item, at: e.at, remaining: Number(e.remaining) };
    e.remaining = Number(e.remaining) - 1;
    if (e.remaining <= 0) delete doc.entries[key];
    writeDoc(dataRoot, doc);
    return out;
  } catch { return null; }
}

export function invalidateFeedContext({ dataRoot, account = '', kind = 'c2c', peer = '', senderId = '', reason = '' } = {}) {
  try {
    if (!dataRoot || !peer || !senderId) return false;
    const doc = readDoc(dataRoot);
    const key = keyOf(String(account), String(kind), String(peer), String(senderId));
    if (!doc.entries[key]) return false;
    delete doc.entries[key];
    writeDoc(dataRoot, doc);
    return true;
  } catch { return false; }
}

/** 规则/边界保存时调用：全部投喂承接线索立即失效（收紧立即生效）。 */
export function invalidateAllFeedContexts(dataRoot) {
  try {
    if (!dataRoot) return false;
    const p = feedContextPath(dataRoot);
    if (!existsSync(p)) return false;
    const doc = readDoc(dataRoot);
    if (!Object.keys(doc.entries || {}).length) return false;
    doc.entries = {};
    writeDoc(dataRoot, doc);
    return true;
  } catch { return false; }
}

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
