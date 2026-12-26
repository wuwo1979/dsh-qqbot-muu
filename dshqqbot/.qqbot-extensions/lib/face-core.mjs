/**
 * lib/face-core.mjs — 「面对面闲聊」核心（2026-12-25）
 *
 * 独立于面试评分与直播：不读题库/评分表、不写 secrets/interview 会话、不出现在
 * 复盘与任务里。默认不落盘，只在本进程内存里保留最近几轮；重启即清空。
 *
 * 近期消息默认关闭：只有本机身份表把当前主体绑定到某个私聊对象时，页面主动请求
 * 才从 {dataRoot}/.qqbot/msg-history 读取最近 3–5 条；带入草稿前由页面确认，
 * 不自动发送，也不会自动塞进模型上下文。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { chat, loadConfig as loadLlmConfig } from './local-llm.mjs';
import { identityFor } from './interview-auth.mjs';

const MAX_INPUT = 2000;
const MAX_STORE_SESSIONS = 40;
const MAX_TURNS_KEPT = 12;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

const STYLES = {
  listen: '先接住对方说的一两个具体细节，自然表达你在听；不要机械复述整句、不急着列方案；对方只想倾诉时安静陪着。',
  advice: '先回应情绪，再给 1 条可执行的小建议；不长篇说教，不替对方做决定。',
  question: '回应一句后，最多问 1 个开放式问题；对方想收尾就自然结束，不过度追问。',
};

export function normalizeStyle(style) {
  const s = String(style || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STYLES, s) ? s : 'listen';
}

export function cleanUserText(raw) {
  let s = String(raw == null ? '' : raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim();
  if (s.length > MAX_INPUT) s = s.slice(0, MAX_INPUT);
  return s;
}

export function systemPrompt(style, opts = {}) {
  const tip = STYLES[normalizeStyle(style)];
  const callName = String(opts?.callName ?? opts?.name ?? '').trim().slice(0, 24);
  return [
    '你正在和对方「面对面闲聊」。' + (callName ? `本场约定称呼对方为「${callName}」，不要自行改称呼或推断关系。` : '称呼沿用已有配置；没有明确约定时不要自报固定名字。'),
    '这不是面试，不评分、不出题、不打分、不做复盘；也不是直播间，不要念弹幕。',
    '用自然、简短、口语化的中文回应，一般 1–3 句；不机械复述、不说教、不一口气列清单；提问一次最多一个，允许自然结束。',
    '只依据对方明确说出或当前确实可见的信息回应；没有语音或画面证据时，不要声称自己听到、看到或读取过什么。',
    tip,
    '如果对方提到需要紧急帮助或危险，先关心安全；不编造自己做不到的事。',
  ].join('\n');
}

/** 进程内会话存储（按 principal + sid 隔离，不落盘） */
export class FaceStore {
  constructor() {
    this.sessions = new Map();
  }
  keyOf(principal, sid) {
    return `${String(principal || '')}:${String(sid || '')}`;
  }
  prune(now = Date.now()) {
    for (const [k, v] of this.sessions) {
      if (now - (v.updatedAt || 0) > SESSION_TTL_MS) this.sessions.delete(k);
    }
    while (this.sessions.size > MAX_STORE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }
  start(principal, sid) {
    this.prune();
    const id = String(sid || '').trim() || `face-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const key = this.keyOf(principal, id);
    if (!this.sessions.has(key)) {
      this.sessions.set(key, { principal: String(principal), sid: id, messages: [], updatedAt: Date.now() });
    }
    return id;
  }
  get(principal, sid) {
    const k = this.keyOf(principal, sid);
    const v = this.sessions.get(k);
    if (!v) return null;
    if (Date.now() - v.updatedAt > SESSION_TTL_MS) {
      this.sessions.delete(k);
      return null;
    }
    return v;
  }
  append(principal, sid, role, content) {
    if (!sid) return null;
    let rec = this.get(principal, sid);
    if (!rec) rec = { principal: String(principal), sid, messages: [], updatedAt: Date.now() };
    rec.messages.push({ role, content: String(content || '') });
    if (rec.messages.length > MAX_TURNS_KEPT * 2) rec.messages = rec.messages.slice(-MAX_TURNS_KEPT * 2);
    rec.updatedAt = Date.now();
    this.sessions.set(this.keyOf(principal, sid), rec);
    return rec;
  }
  clear(principal, sid) {
    this.sessions.delete(this.keyOf(principal, sid));
  }
  snapshot(principal, sid) {
    const rec = this.get(principal, sid);
    return rec ? rec.messages.map((m) => ({ role: m.role, content: m.content })) : [];
  }
}

/**
 * 生成一条面对面回复。失败时返回 ok:false（不伪造模板回复冒充实模型）。
 * @param {{dataRoot:string, principal:string, sid:string, text:string, style?:string, store:FaceStore}} opts
 */
export async function faceReply({ dataRoot, principal, sid, text, style, store, callName, name }) {
  const clean = cleanUserText(text);
  if (!clean) return { ok: false, reason: 'empty', message: '先说点什么吧。' };
  if (!store) store = new FaceStore();
  const id = store.start(principal, sid);
  const st = normalizeStyle(style);
  const prev = store.snapshot(principal, id).slice(-10);
  const messages = [
    { role: 'system', content: systemPrompt(st, { callName, name }) },
    ...prev.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
    { role: 'user', content: clean },
  ];
  let reply = '';
  let err = '';
  try {
    const cfg = loadLlmConfig(String(dataRoot));
    const r = await chat({
      messages,
      cfg,
      model: cfg && cfg.model ? cfg.model : undefined,
      maxTokens: 220,
      timeoutMs: 25000,
      temperature: 0.7,
    });
    if (r && r.ok) reply = String(r.text || '').trim();
    else err = String((r && (r.error || r.message)) || 'model-failed');
  } catch (e) {
    err = String((e && e.message) || e);
  }
  if (!reply) {
    return { ok: false, sid: id, reason: 'model-unavailable', message: '暂未收到有效回复，请稍后再试。' };
  }
  store.append(principal, id, 'user', clean);
  store.append(principal, id, 'assistant', reply);
  return { ok: true, sid: id, reply, style: st };
}

/**
 * 读取「本人」最近 3–5 条私聊消息（仅当身份表把 principal 绑定到私聊对象时）。
 * 不返回 openid、不返回任何群聊内容、不写日志。
 */
export function recentMessages(dataRoot, principal, limit = 5) {
  const max = Math.max(1, Math.min(5, Number(limit) || 5));
  const openid = identityFor(String(dataRoot || ''), String(principal || ''));
  if (!openid) return { ok: false, reason: 'not-bound', items: [] };
  const root = join(String(dataRoot || '.'), '.qqbot', 'msg-history');
  let dir = '';
  try {
    const want = `c2c_${openid}`.toLowerCase();
    const hit = readdirSync(root).find((n) => String(n).toLowerCase() === want);
    if (!hit) return { ok: true, items: [] };
    dir = join(root, hit);
  } catch {
    return { ok: true, items: [] };
  }
  let files = [];
  try {
    files = readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().slice(-2);
  } catch { return { ok: true, items: [] }; }
  const rows = [];
  for (const f of files) {
    try {
      const raw = readFileSync(join(dir, f), 'utf8');
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        let o = null;
        try { o = JSON.parse(t); } catch { continue; }
        if (!o || typeof o.x !== 'string' || !o.x.trim()) continue;
        if (o.k && o.k !== 'text') continue;
        if (/^(?:⚠️|\[系统|\[补回\])/.test(o.x)) continue;
        rows.push({
          from: o.s === 'self' ? 'assistant' : 'user',
          text: o.x.replace(/\s+/g, ' ').trim().slice(0, 140),
          at: Number(o.t) || 0,
        });
      }
    } catch { /* 单个文件坏了跳过 */ }
  }
  rows.sort((a, b) => a.at - b.at);
  return { ok: true, items: rows.slice(-max) };
}

export default { FaceStore, faceReply, recentMessages, systemPrompt, cleanUserText, normalizeStyle };
