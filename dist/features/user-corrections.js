// 自然语言纠正的持久化：只保存用户明确说出的称呼/事实/边界，按部署数据根+账号+稳定发送者ID隔离。
// 不是人物画像，不做推测，不保存临时情绪；最新明确纠正优先于旧印象与旧记忆。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { detectCorrections } from './conversation-control.js';

export const USER_CORRECTIONS_SCHEMA = 1;
const MAX_USERS = 500;
const MAX_LIST = 24;

export function correctionsPath(dataRoot) {
  return join(String(dataRoot || ''), '.qqbot', 'user-corrections.json');
}

function keyOf(account, senderId) {
  return createHash('sha256').update(String(account || '') + '|' + String(senderId || '')).digest('hex').slice(0, 32);
}
function emptyState() {
  return { nickname: { prefer: '', avoid: [] }, facts: {}, resolved: [], topics: [], contact: '', updatedAt: 0 };
}
function readDoc(dataRoot) {
  const p = correctionsPath(dataRoot);
  if (!existsSync(p)) return { schema: USER_CORRECTIONS_SCHEMA, version: 1, users: {} };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || raw.schema !== USER_CORRECTIONS_SCHEMA || typeof raw.users !== 'object' || Array.isArray(raw.users)) throw Error('invalid');
    return raw;
  } catch {
    return { schema: USER_CORRECTIONS_SCHEMA, version: 1, users: {}, corrupt: true };
  }
}
function writeDoc(dataRoot, doc) {
  const p = correctionsPath(dataRoot);
  mkdirSync(join(String(dataRoot), '.qqbot'), { recursive: true });
  // 有界：只保留最近更新的用户
  const entries = Object.entries(doc.users || {});
  if (entries.length > MAX_USERS) {
    entries.sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0));
    doc.users = Object.fromEntries(entries.slice(0, MAX_USERS));
  }
  doc.version = (Number(doc.version) || 0) + 1;
  const tmp = p + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
}

export function loadUserCorrectionState({ dataRoot, account = '', senderId = '' }) {
  if (!dataRoot || !senderId) return emptyState();
  const doc = readDoc(dataRoot);
  const raw = doc.users?.[keyOf(account, senderId)];
  const st = emptyState();
  if (!raw || typeof raw !== 'object') return st;
  st.nickname = {
    prefer: typeof raw.nickname?.prefer === 'string' ? raw.nickname.prefer.slice(0, 24) : '',
    avoid: Array.isArray(raw.nickname?.avoid) ? raw.nickname.avoid.map((x) => String(x).slice(0, 24)).filter(Boolean).slice(-MAX_LIST) : [],
  };
  st.facts = raw.facts && typeof raw.facts === 'object' ? raw.facts : {};
  st.resolved = Array.isArray(raw.resolved) ? raw.resolved.slice(-MAX_LIST) : [];
  st.topics = Array.isArray(raw.topics) ? raw.topics.slice(-MAX_LIST) : [];
  st.contact = typeof raw.contact === 'string' ? raw.contact : '';
  st.updatedAt = Number(raw.updatedAt) || 0;
  return st;
}

function pushUnique(list, value) {
  const v = String(value || '').trim();
  if (!v) return list;
  const next = list.filter((x) => String(x) !== v);
  next.push(v);
  return next.slice(-MAX_LIST);
}

/**
 * 识别并保存本轮纠正；返回 {changed, state, entries}。任何异常只返回不变，不抛到入站链。
 */
export function applyUserCorrections({ dataRoot, account = '', senderId = '', text = '', now = Date.now() }) {
  const entries = detectCorrections(text, { now });
  const before = loadUserCorrectionState({ dataRoot, account, senderId });
  if (!entries.length || !dataRoot || !senderId) return { changed: false, state: before, entries: [] };
  const next = JSON.parse(JSON.stringify(before));
  for (const e of entries) {
    if (e.type === 'nickname') {
      if (e.action === 'prefer') {
        next.nickname.prefer = String(e.value).slice(0, 24);
        next.nickname.avoid = next.nickname.avoid.filter((x) => x !== next.nickname.prefer);
      } else if (e.action === 'avoid') {
        next.nickname.avoid = pushUnique(next.nickname.avoid, e.value);
        if (next.nickname.prefer === e.value) next.nickname.prefer = '';
      }
    } else if (e.type === 'fact') {
      next.facts[String(e.key || 'fact')] = { summary: String(e.summary).slice(0, 80), at: now };
    } else if (e.type === 'resolved') {
      next.resolved = pushUnique(next.resolved, String(e.summary || e.value).slice(0, 90));
    } else if (e.type === 'topic') {
      next.topics = pushUnique(next.topics, String(e.value).slice(0, 40));
    } else if (e.type === 'contact') {
      next.contact = 'reduce';
    }
  }
  next.updatedAt = now;
  const changed = JSON.stringify(next) !== JSON.stringify(before);
  if (!changed) return { changed: false, state: before, entries: [] };
  try {
    const doc = readDoc(dataRoot);
    doc.users[keyOf(account, senderId)] = next;
    writeDoc(dataRoot, doc);
  } catch { /* 存储失败不影响本轮注入；下轮再试 */ }
  return { changed: true, state: next, entries };
}

/** 生成高优先级纠错块；超过预算截断，绝不输出 openid。 */
export function formatCorrectionBlock(state, maxChars = 360) {
  if (!state || !Number(state.updatedAt) && !state.nickname?.prefer && !(state.nickname?.avoid?.length) && !Object.keys(state.facts || {}).length && !state.resolved?.length && !state.topics?.length && !state.contact) return '';
  const lines = [];
  if (state.nickname?.prefer) lines.push(`称呼用户为“${state.nickname.prefer}”。`);
  if (state.nickname?.avoid?.length) lines.push(`不要再叫用户：${state.nickname.avoid.join('、')}。`);
  for (const v of Object.values(state.facts || {})) if (v?.summary) lines.push(String(v.summary) + '。');
  for (const x of state.resolved || []) lines.push(`已解决：${x}。`);
  if (state.topics?.length) lines.push(`避免主动聊：${state.topics.join('、')}。`);
  if (state.contact === 'reduce') lines.push('用户希望减少主动联系，不要频繁追问或主动打扰。');
  if (!lines.length) return '';
  const body = `用户最新明确更正（优先于历史印象、旧称呼和旧记忆；不要再用旧信息反驳或追问）：${lines.join(' ')}`;
  return `\n[用户更正]${body.slice(0, maxChars)}[/用户更正]`;
}
