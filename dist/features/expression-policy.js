// 本轮表达策略：短期、进程内、按「部署/渠道/账号/会话/发送者」绑定，不写磁盘、不合并旧策略。
// 只影响当前发送者即将产生的回复；出站链按 target.requester/targetId 精确读取，缺失身份时不回退借用他人策略。
import { isEndCue } from './conversation-control.js';
import { join } from 'node:path';

export const EXPRESSION_POLICY_SCHEMA = 1;
export const EXPRESSION_POLICY_TTL_MS = 90 * 1000;
const MAX_ENTRIES = 500;

/** 兼容旧诊断调用：短期策略不再落盘，返回预期路径仅用于说明/迁移清理。 */
export function expressionPolicyPath(dataRoot) { return join(String(dataRoot || ''), '.qqbot', 'expression-policy.json'); }
function keyOf({ channel = 'qq', account = '', kind = 'c2c', peer = '', senderId = '' }) {
  return [channel, account, kind, peer, senderId].map((x) => String(x ?? '').trim()).join('|');
}
const memory = new Map();

function purge(now) {
  for (const [k, v] of memory) if (!v || Number(v.expiresAt) <= now) memory.delete(k);
  if (memory.size > MAX_ENTRIES) {
    const rows = [...memory.entries()].sort((a, b) => Number(b[1]?.at || 0) - Number(a[1]?.at || 0)).slice(0, MAX_ENTRIES);
    memory.clear();
    for (const [k, v] of rows) memory.set(k, v);
  }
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

/**
 * 保存本轮表达策略到进程内短期状态。必须同时提供 peer 与 senderId；
 * 同一发送者的新消息覆盖旧策略（不把上一轮情绪/结束语并集到下一轮），其他发送者互不影响。
 */
export function saveExpressionPolicy({ dataRoot = '', channel = 'qq', account = '', kind = 'c2c', peer = '', senderId = '', turnId = '', policy = {}, now = Date.now() }) {
  try {
    if (!peer || !senderId) return false;
    const clean = {};
    for (const k of ['brief', 'suppressSticker', 'noBabyTalk', 'noNewTopic', 'endConversation']) if (policy[k] === true) clean[k] = true;
    if (!Object.keys(clean).length) return false;
    purge(now);
    const key = keyOf({ channel, account, kind, peer, senderId });
    memory.set(key, {
      channel: String(channel || ''), account: String(account || ''), kind: String(kind || ''),
      peer: String(peer || ''), senderId: String(senderId || ''), turnId: String(turnId || ''),
      dataRoot: String(dataRoot || ''), ...clean, at: Number(now), expiresAt: Number(now) + EXPRESSION_POLICY_TTL_MS,
    });
    purge(now);
    return true;
  } catch { return false; }
}

/**
 * 精确读取当前发送者未过期的本轮策略。account/peer/senderId 任一缺失都返回 null：
 * 不再按“同会话唯一匹配”跨账号/跨发送者借用策略。
 */
export function loadExpressionPolicy({ dataRoot = '', channel = 'qq', account = '', kind = 'c2c', peer = '', senderId = '', now = Date.now() }) {
  try {
    if (!account || !peer || !senderId) return null;
    purge(now);
    const k = keyOf({ channel, account, kind, peer, senderId });
    const hit = memory.get(k);
    if (!hit || Number(hit.expiresAt) <= now) return null;
    return hit;
  } catch { return null; }
}

/** 供诊断/测试：清理某个部署或全部进程内策略。 */
export function clearExpressionPolicies({ dataRoot = '' } = {}) {
  if (!dataRoot) { memory.clear(); return; }
  for (const [k, v] of memory) if (v?.dataRoot === String(dataRoot)) memory.delete(k);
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
