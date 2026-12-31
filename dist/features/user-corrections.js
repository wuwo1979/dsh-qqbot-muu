// 自然语言纠正的持久化：只保存用户明确说出的称呼/事实/边界，按部署数据根+渠道+账号+稳定发送者ID隔离。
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

function keyOf(channel, account, senderId) {
  return createHash('sha256').update([channel, account, senderId].map((x) => String(x || '')).join('|')).digest('hex').slice(0, 32);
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
let atomicWriteMod;
async function writeDoc(dataRoot, doc) {
  const p = correctionsPath(dataRoot);
  // 有界：只保留最近更新的用户
  const entries = Object.entries(doc.users || {});
  if (entries.length > MAX_USERS) {
    entries.sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0));
    doc.users = Object.fromEntries(entries.slice(0, MAX_USERS));
  }
  doc.version = (Number(doc.version) || 0) + 1;
  const payload = JSON.stringify(doc, null, 2) + '\n';
  // 宿主提供 @deepseek-ai/dsh-atomic-write 时复用其 wx 临时文件 + Windows 重试 rename；独立 Termux 无宿主包时退回本地原子写。
  if (atomicWriteMod === undefined) {
    try { atomicWriteMod = await import('@deepseek-ai/dsh-atomic-write'); } catch { atomicWriteMod = null; }
  }
  if (atomicWriteMod && typeof atomicWriteMod.writeFileAtomic === 'function') {
    try { globalThis.__qqbotHostCapabilities = { ...(globalThis.__qqbotHostCapabilities || {}), atomicWrite: '@deepseek-ai/dsh-atomic-write' }; } catch { /* 诊断标记 */ }
    await atomicWriteMod.writeFileAtomic(p, payload, { mode: 0o600 });
    return;
  }
  mkdirSync(join(String(dataRoot), '.qqbot'), { recursive: true });
  const tmp = p + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, payload, { mode: 0o600 });
    renameSync(tmp, p);
  } catch (e) {
    try { if (existsSync(tmp)) renameSync(tmp, tmp + '.failed-' + Date.now()); } catch { /* ignore */ }
    throw e;
  }
}

export function loadUserCorrectionState({ dataRoot, channel = 'qq', account = '', senderId = '' }) {
  if (!dataRoot || !channel || !account || !senderId) return emptyState();
  const doc = readDoc(dataRoot);
  const raw = doc.users?.[keyOf(channel, account, senderId)];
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
 * 识别并保存本轮纠正。明确区分：recognized（识别到）、changed（状态变化）、applied（本轮采用）、
 * persisted（已写入磁盘）、persistenceError。身份不完整或写入失败时绝不返回 persisted:true。
 */
export async function applyUserCorrections({ dataRoot, channel = 'qq', account = '', senderId = '', text = '', now = Date.now() }) {
  const entries = detectCorrections(text, { now });
  const before = loadUserCorrectionState({ dataRoot, channel, account, senderId });
  if (!entries.length) return { recognized: false, changed: false, applied: false, persisted: false, state: before, entries: [] };
  if (!dataRoot || !channel || !account || !senderId) {
    return { recognized: true, changed: false, applied: false, persisted: false, persistenceError: 'IDENTITY_INCOMPLETE', state: before, entries };
  }
  const next = JSON.parse(JSON.stringify(before));
  for (const e of entries) {
    if (e.type === 'nickname') {
      if (e.action === 'prefer') {
        next.nickname.prefer = String(e.value).slice(0, 24);
        next.nickname.avoid = next.nickname.avoid.filter((x) => x !== next.nickname.prefer);
      } else if (e.action === 'avoid') {
        next.nickname.avoid = pushUnique(next.nickname.avoid, e.value);
        if (next.nickname.prefer === e.value) next.nickname.prefer = '';
      } else if (e.action === 'allow') {
        const v = String(e.value || '').trim();
        if (v) next.nickname.avoid = next.nickname.avoid.filter((x) => x !== v);
        else next.nickname.avoid = [];
      }
    } else if (e.type === 'fact') {
      next.facts[String(e.key || 'fact')] = { summary: String(e.summary).slice(0, 80), at: now };
    } else if (e.type === 'resolved') {
      next.resolved = pushUnique(next.resolved, String(e.summary || e.value).slice(0, 90));
    } else if (e.type === 'topic') {
      if (e.action === 'remove') next.topics = next.topics.filter((x) => x !== String(e.value));
      else next.topics = pushUnique(next.topics, String(e.value).slice(0, 40));
    } else if (e.type === 'contact') {
      next.contact = e.value === 'normal' ? '' : 'reduce';
    }
  }
  next.updatedAt = now;
  const changed = JSON.stringify(next) !== JSON.stringify(before);
  if (!changed) return { recognized: true, changed: false, applied: false, persisted: false, state: before, entries };
  try {
    const doc = readDoc(dataRoot);
    doc.users[keyOf(channel, account, senderId)] = next;
    await writeDoc(dataRoot, doc);
    return { recognized: true, changed: true, applied: true, persisted: true, state: next, entries };
  } catch (e) {
    // 持久化失败：当前轮不能冒充长期记住；返回实际状态 before 与明确错误。
    return { recognized: true, changed: false, applied: false, persisted: false, persistenceError: String(e?.message || e).slice(0, 120), state: before, entries };
  }
}

/** 主动触达前核验：用户明确要求减少主动联系后，主动问候/分享/补答/定时触达直接停用。 */
export function isProactiveBlocked({ dataRoot, channel = 'qq', account = '', senderId = '' }) {
  try {
    const st = loadUserCorrectionState({ dataRoot, channel, account, senderId });
    if (st.contact === 'reduce') return { blocked: true, reason: 'USER_REDUCED_CONTACT' };
    return { blocked: false, reason: 'ALLOWED' };
  } catch { return { blocked: false, reason: 'STATE_UNREADABLE' }; }
}

/** 最终表达复核：用户明确禁止的称呼不得出现在出站正文中。 */
export function applyNicknameGuard(text, state) {
  let t = String(text ?? '');
  const avoid = Array.isArray(state?.nickname?.avoid) ? state.nickname.avoid.map((x) => String(x || '').trim()).filter(Boolean) : [];
  if (!t || !avoid.length) return { text: t, changed: false, rules: [] };
  const prefer = String(state?.nickname?.prefer || '').trim();
  const rules = [];
  for (const word of avoid) {
    if (!word || word === prefer) continue;
    const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    if (re.test(t)) {
      re.lastIndex = 0;
      t = t.replace(re, prefer || '你');
      rules.push('nickname-avoid');
    }
  }
  return { text: t, changed: t !== String(text ?? ''), rules };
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
