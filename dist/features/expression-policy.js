// 本轮表达策略：从用户当前明确要求/情绪推断简短、少贴图、别卖萌、自然结束等要求，
// 持久化 90 秒供入站模型提示与出站 split-reply / ad-sticker-auto 共同遵循；不增加模型调用。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isEndCue } from './conversation-control.js';

export const EXPRESSION_POLICY_SCHEMA = 1;
export const EXPRESSION_POLICY_TTL_MS = 90 * 1000;
const MAX_ENTRIES = 500;

export function expressionPolicyPath(dataRoot) { return join(String(dataRoot || ''), '.qqbot', 'expression-policy.json'); }
function keyOf(account, kind, peer) { return createHash('sha256').update([account, kind, peer].join('|')).digest('hex').slice(0, 32); }
function readDoc(dataRoot) {
  const p = expressionPolicyPath(dataRoot);
  if (!existsSync(p)) return { schema: EXPRESSION_POLICY_SCHEMA, version: 1, entries: {} };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || raw.schema !== EXPRESSION_POLICY_SCHEMA || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) throw Error('invalid');
    return raw;
  } catch { return { schema: EXPRESSION_POLICY_SCHEMA, version: 1, entries: {}, corrupt: true }; }
}
function writeDoc(dataRoot, doc, now = Date.now()) {
  const p = expressionPolicyPath(dataRoot);
  mkdirSync(join(String(dataRoot), '.qqbot'), { recursive: true });
  let entries = Object.entries(doc.entries || {}).filter(([, v]) => v && Number(v.expiresAt) > now);
  if (entries.length > MAX_ENTRIES) {
    entries.sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0));
    entries = entries.slice(0, MAX_ENTRIES);
  }
  doc.entries = Object.fromEntries(entries);
  doc.version = (Number(doc.version) || 0) + 1;
  const tmp = p + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
}

/** 从用户消息推断本轮表达要求；空对象表示无特别要求。 */
export function inferExpressionPolicy(text) {
  const t = String(text || '').trim();
  if (!t) return {};
  const p = {};
  if (/(?:简短|短一点|短点|少说|少写|别啰嗦|不要啰嗦|一句话|精简|别写太长|别太长|说重点)/u.test(t)) p.brief = true;
  if (/(?:别发|不要发|不用发|别再发)(?:表情包|表情|贴图|图)|(?:表情包|贴图)别发了/u.test(t)) p.suppressSticker = true;
  if (/(?:我好?)?(?:难过|伤心|低落|委屈|想哭|哭了|崩溃|心情很差|很丧|好累|崩溃了)|[😭😢😔💔]/u.test(t)) p.suppressSticker = true;
  if (/(?:认真|严肃|正式|正经|别卖萌|不要卖萌|别撒娇|不要撒娇|说正事)/u.test(t)) p.noBabyTalk = true;
  if (/(?:睡觉|睡了|晚安|困了|先这样|就这样|结束吧|不想聊|别问了|没事了|拜拜|再见)/u.test(t) || isEndCue(t)) p.noNewTopic = true;
  if (isEndCue(t)) p.endConversation = true;
  return p;
}

export function saveExpressionPolicy({ dataRoot, account = '', kind = 'c2c', peer = '', policy = {}, now = Date.now() }) {
  try {
    if (!dataRoot || !peer) return false;
    const clean = {};
    for (const k of ['brief', 'suppressSticker', 'noBabyTalk', 'noNewTopic', 'endConversation']) if (policy[k] === true) clean[k] = true;
    if (!Object.keys(clean).length) return false;
    const doc = readDoc(dataRoot);
    const key = keyOf(String(account), String(kind), String(peer));
    const prev = doc.entries[key];
    // 新消息与上一条同会话策略取并集但以新消息的明确要求覆盖过期项；短 TTL 防止情绪要求长期生效。
    doc.entries[key] = { account: String(account), kind: String(kind), peer: String(peer), ...(prev && Number(prev.expiresAt) > now ? prev : {}), ...clean, at: Number(now), expiresAt: Number(now) + EXPRESSION_POLICY_TTL_MS };
    writeDoc(dataRoot, doc, now);
    return true;
  } catch { return false; }
}

export function loadExpressionPolicy({ dataRoot, account = '', kind = 'c2c', peer = '', now = Date.now() }) {
  try {
    if (!dataRoot || !peer) return null;
    const doc = readDoc(dataRoot);
    const exact = doc.entries[keyOf(String(account), String(kind), String(peer))];
    if (exact && Number(exact.expiresAt) > now) return exact;
    if (!account) {
      const matches = Object.entries(doc.entries).map(([k, v]) => ({ k, v })).filter(({ v }) => v && v.kind === kind && v.peer === peer && Number(v.expiresAt) > now);
      if (matches.length === 1) return matches[0].v;
    }
    return null;
  } catch { return null; }
}

export function formatExpressionPolicyBlock(policy) {
  if (!policy) return '';
  const parts = [];
  if (policy.brief) parts.push('回答简短直接，不要拆成长篇。');
  if (policy.suppressSticker) parts.push('本轮不追加搞笑表情包/贴图，先照顾情绪或正事。');
  if (policy.noBabyTalk) parts.push('不要卖萌、撒娇或加多余语气词，保持认真。');
  if (policy.noNewTopic) parts.push('不要主动开启新话题；对方想结束时自然收尾。');
  if (!parts.length) return '';
  return `\n[本轮表达]${parts.join('').trim().slice(0, 180)}[/本轮表达]`;
}
