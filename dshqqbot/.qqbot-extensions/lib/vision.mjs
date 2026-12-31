/**
 * vision.mjs — 图片统一分析 + 内容哈希缓存 + 并发去重 + 失败退避
 *
 * 2026-12-29 收敛（低 Token/低本地算力）：
 *   - 缓存键 = 图片**字节内容 sha256** + 模型 + 提示词版本 + 分析类型 + 隐私范围。
 *     同一张图换 URL / 文件路径仍然命中；同路径等长替换内容不会误命中旧描述。
 *   - 一次“通用分析”同时产出简述与可复用标签（JSON），表情包自动打标（dist/features/sticker-tagger.js）
 *     与聊天识图共用同一条缓存记录：谁先分析，另一个直接复用，不再各自调一次视觉模型。
 *     两侧必须保持同一份 prompt / key 规则（本文件是规范，sticker-tagger.js 镜像实现，测试校验一致）。
 *   - 同一 key 并发只发一个模型请求；失败（超时/空回复/HTTP 错）写失败记录并退避，避免每看到一次就重算。
 *   - 端点边界：只有回环/局域网/Tailscale 等本地地址才自动发送图片；公网视觉端点必须显式授权
 *     （QQBOT_VISION_ALLOW_REMOTE=1 或调用方 allowRemote），且绝不因本地失败自动回退到云端模型。
 *
 * 结果文件（都在 <dataRoot>/.qqbot/vision-cache/）：
 *   a-<key>.json  成功分析 {text, tags, usage, model, promptRev, scope, contentHash, ts}
 *   f-<key>.json  失败退避 {attempts, nextRetryAt, error, lastAt}
 * 旧版按 ref+字节长度做的缓存自然失效（换用新文件名），不会继续拿错描述。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve, join } from 'node:path';

const DEFAULT_MODEL = 'qwen3-vl:8b';
const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434';
const MAX_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
const CACHE_DIR_NAME = 'vision-cache';
const CACHE_SCHEMA = 'vision-analysis-v4';
const ANALYSIS_KIND = 'general';
// 提示词/解析规则换代只改这里（同时改 sticker-tagger.js 的镜像常量；测试会校验两边一致）。
export const VISION_PROMPT_REV = 'general-json-1';
export const VISION_PROMPT = '不要思考，直接输出 JSON。用简体中文看这张图，只输出一个 JSON 对象，不要 markdown、不要解释：{"desc":"两三句话说清图里的主体是什么、长相穿着、在做什么、什么风格；图上有文字就抄出来","tags":["3-6 个中文短标签，从内容、情绪、用途概括，适合表情包检索；没有就留空数组"]}';
const NUM_PREDICT = 4096;
// 2026-12-17 实测：qwen3-vl 的 ollama 模板关不掉思考，num_predict 给足才稳定出正文。
// 2026-11-07：默认 4k 上下文装不下聊天截图，放大到 8k，仍超再升到 16k 重试一次。
const CTX_TOKENS = 8192;
const CTX_TOKENS_MAX = 16384;
// 失败退避：1 分钟 → 5 分钟 → 15 分钟 → 1 小时 → 6 小时；连续失败 6 次后按 7 天处理，需要人工 force 刷新。
const FAILURE_RETRY_MS = [60_000, 300_000, 900_000, 3_600_000, 6 * 3_600_000, 6 * 3_600_000];
const FAILURE_LOCKOUT_MS = 7 * 24 * 3_600_000;
const MAX_FAILURE_ATTEMPTS = 6;

function cacheDir(dataRoot) {
  const base = String(dataRoot || '').trim();
  if (!base) return '';
  const d = join(base, '.qqbot', CACHE_DIR_NAME);
  try { mkdirSync(d, { recursive: true }); } catch { /* 建不出来就跳过缓存，不影响识图 */ }
  return d;
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function contentHashOf(bytes) {
  return sha256Hex(bytes);
}

/**
 * 与 dist/features/sticker-tagger.js 的 analysisCacheKey 必须一致。
 * endpoint 也纳入键：同一个模型名换到另一台/另一个视觉端点，结果不能互相冒充缓存。
 */
export function analysisCacheKey({ model, promptRev = VISION_PROMPT_REV, scope = 'local', contentHash, endpoint = '' }) {
  return sha256Hex([CACHE_SCHEMA, ANALYSIS_KIND, String(model), String(promptRev), String(scope), String(endpoint || ''), String(contentHash)].join('|'));
}

/**
 * 模型偶尔会以 HTTP 200 返回"抱歉，我无法识别这张图片"之类拒绝文本。
 * 这类文本不是识图结果，绝不能写进 30 天成功缓存；否则同一张图会被永久钉在拒绝描述上。
 */
export function isVisionRefusal(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  const s = raw.replace(/\s+/g, '');
  if (s.length > 200) return false;
  const zhHead = /^(?:很)?(?:抱歉|对不起|不好意思|遗憾)[，,。.!！:：\s]*(?:我)?(?:暂时)?(?:无法|不能|没法|看不到|看不清|不能查看|无法查看|无法识别|无法回答|无法处理|无法分析|不便)/;
  const zhUnable = /^(?:我)?(?:暂时)?(?:无法|不能|没法)(?:查看|识别|看到|看清|读取|分析|处理|回答|理解).{0,24}(?:图片|图像|照片|画面|内容|请求|任务)/;
  const zhIdentity = /^(?:作为(?:一个)?(?:AI|人工智能|语言模型|视觉模型)|我只是(?:一个)?(?:AI|人工智能|语言模型))/i;
  const enHead = /^(?:i'?m sorry|i am sorry|sorry[,.!\s]|i (?:can(?:'t|not)|cannot|am unable|'m unable)|unable to (?:view|see|identify|analyze|process|help|assist)|as an ai\b|i don'?t (?:see|have the ability))/i;
  const enTarget = /\b(?:cannot|can'?t|unable to|not able to)\b.{0,60}\b(?:image|picture|photo|content|request|assist|help|identify|analyze|view|see)\b/i;
  return zhHead.test(s) || zhUnable.test(s) || zhIdentity.test(s) || enHead.test(raw) || enTarget.test(raw);
}

function successPath(dataRoot, key) { const d = cacheDir(dataRoot); return d ? join(d, `a-${key}.json`) : ''; }
function failurePath(dataRoot, key) { const d = cacheDir(dataRoot); return d ? join(d, `f-${key}.json`) : ''; }

function writeJsonAtomic(path, obj) {
  if (!path) return;
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    renameSync(tmp, path);
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function readAnalysisEntry(dataRoot, key, now = Date.now()) {
  const p = successPath(dataRoot, key);
  if (!p) return null;
  try {
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (!j || j.v !== 4 || j.key !== key || typeof j.text !== 'string' || !j.text.trim()) return null;
    if (now - Number(j.ts || 0) > CACHE_TTL_MS) return null;
    return j;
  } catch { return null; }
}

export function readAnalysisFailure(dataRoot, key) {
  const p = failurePath(dataRoot, key);
  if (!p) return null;
  try {
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

function clearFailure(dataRoot, key) {
  const p = failurePath(dataRoot, key);
  if (!p) return;
  try { unlinkSync(p); } catch { /* ignore */ }
}

function recordFailure(dataRoot, key, error, at, extra = {}) {
  const prev = readAnalysisFailure(dataRoot, key);
  let attempts = Math.min(MAX_FAILURE_ATTEMPTS, (Number(prev?.attempts) || 0) + 1);
  // 距上次失败已超过一天：视作新一轮，不把旧的失败次数永远算在头上
  if (prev && at - Number(prev.lastAt || 0) > 24 * 3600_000) attempts = 1;
  const delay = attempts >= MAX_FAILURE_ATTEMPTS ? FAILURE_LOCKOUT_MS : FAILURE_RETRY_MS[Math.max(0, attempts - 1)];
  const rec = {
    v: 4, key, attempts, error: String(error || '识图失败').slice(0, 240),
    lastAt: at, nextRetryAt: at + delay, ...extra,
  };
  writeJsonAtomic(failurePath(dataRoot, key), rec);
  return rec;
}

/** 本地端点判断：回环 / RFC1918 / CGNAT(Tailscale) / ULA / link-local / localhost。 */
export function isLocalVisionEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
    const family = isIP(host);
    if (family === 4) {
      const [a, b] = host.split('.').map(Number);
      if (a === 127 || a === 10) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale 100.64.0.0/10
      return false;
    }
    if (family === 6) {
      const h = host.split('%')[0];
      if (h === '::1') return true;
      if (/^fe[89ab]/i.test(h)) return true;
      if (/^f[cd]/i.test(h)) return true;
      if (/^::ffff:(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/i.test(h)) return true;
      return false;
    }
    return false;
  } catch { return false; }
}

function remoteAllowed(opts = {}) {
  return opts.allowRemote === true || process.env.QQBOT_VISION_ALLOW_REMOTE === '1';
}

/** 去掉思考段/```json 围栏后解析统一分析结果。解析失败时整段文本当描述（tags 为空）。 */
export function parseAnalysis(raw) {
  let text = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();
  if (!text) return { desc: '', tags: [] };
  let obj = null;
  const candidates = [text];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) candidates.push(fence[1].trim());
  const i = text.indexOf('{'), k = text.lastIndexOf('}');
  if (i >= 0 && k > i) candidates.push(text.slice(i, k + 1));
  for (const c of candidates) {
    try { const o = JSON.parse(c); if (o && typeof o === 'object' && !Array.isArray(o)) { obj = o; break; } } catch { /* next */ }
  }
  const cleanTags = (arr) => {
    const out = []; const seen = new Set();
    for (const t of (Array.isArray(arr) ? arr : [])) {
      const c = String(t ?? '').replace(/^[0-9]+[.、]\s*/, '').trim().slice(0, 12);
      if (c && !seen.has(c)) { seen.add(c); out.push(c); }
      if (out.length >= 8) break;
    }
    return out;
  };
  if (obj) {
    const desc = String(obj.desc ?? obj.description ?? obj['描述'] ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const tags = cleanTags(obj.tags ?? obj['标签'] ?? []);
    if (desc || tags.length) return { desc, tags };
  }
  return { desc: text.replace(/\s+/g, ' ').slice(0, 300), tags: [] };
}

function pickContent(j) {
  return String(j?.message?.content || j?.response || '').trim();
}

// 同一 key 并发只允许一个模型请求（进程内）。旧代码里 00-vision 与 ac-image-see 可能同时进来。
// 扩展钩子与打包插件分别加载，按运行环境共享在途任务，数据根和端点必须隔离。
const inflight = globalThis[Symbol.for('qqbot-muu.vision.inflight.v4')] ??= new Map();

/**
 * 对已读入内存的图片字节做一次“通用视觉分析”（或命中缓存）。
 * @returns {Promise<{ok:boolean,text?:string,tags?:string[],cached?:boolean,ms?:number,usage?:object,error?:string,retryAt?:number,backingOff?:boolean,key?:string,model?:string,contentHash?:string}>}
 */
export async function analyzeImageBytes(dataRoot, bytes, opts = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!buf.length) return { ok: false, error: '空图片' };
  if (buf.length > MAX_BYTES) return { ok: false, error: `图太大 ${Math.round(buf.length / 1024)}KB` };
  const model = String(opts.model || DEFAULT_MODEL);
  const endpoint = String(opts.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '');
  const scope = String(opts.scope || 'local');
  const timeoutMs = Math.max(3000, Number(opts.timeoutMs) || 90000);
  if (!isLocalVisionEndpoint(endpoint) && !remoteAllowed(opts)) {
    return { ok: false, error: '视觉端点不是本地地址；未授权不把图片发往远端（需显式设置 QQBOT_VISION_ALLOW_REMOTE=1 或 allowRemote）', denied: true };
  }
  const now = typeof opts.now === 'function' ? Number(opts.now()) || Date.now() : Date.now();
  const contentHash = sha256Hex(buf);
  const key = analysisCacheKey({ model, promptRev: VISION_PROMPT_REV, scope, contentHash, endpoint });

  if (!opts.force) {
    const hit = readAnalysisEntry(dataRoot, key, now);
    if (hit) {
      return { ok: true, text: hit.text, tags: Array.isArray(hit.tags) ? hit.tags : [], cached: true, ms: 0,
        usage: hit.usage || null, key, model, contentHash };
    }
    const prevFail = readAnalysisFailure(dataRoot, key);
    if (!opts.ignoreBackoff && prevFail && now < Number(prevFail.nextRetryAt || 0)) {
      return { ok: false, backingOff: true, retryAt: Number(prevFail.nextRetryAt), attempts: Number(prevFail.attempts) || 0,
        error: prevFail.error || '最近一次识图失败，退避中' };
    }
  }
  const flight = JSON.stringify([dataRoot ? resolve(dataRoot) : null, endpoint, key]);
  if (inflight.has(flight)) {
    const shared = await inflight.get(flight);
    if (!shared) return {ok:false,error:'并发打标未获得结果'};
    if (shared.ok === false) return shared;
    return { ...shared, ok:true, text:shared.text ?? shared.desc, key, cached:true, ms:0 };
  }

  const extSignal = opts.signal;
  if (extSignal?.aborted) return { ok: false, error: '已取消', aborted: true };
  const p = (async () => {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let cancelled = false;
    const onAbort = () => { cancelled = true; try { ac.abort(); } catch { /* ignore */ } };
    try { extSignal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* ignore */ }
    let calls = 0;
    let usage = { inTokens: 0, outTokens: 0, ms: 0, calls: 0 };
    try {
      const send = async (numCtx, prompt = VISION_PROMPT, numPredict = NUM_PREDICT) => {
        calls += 1;
        return fetch(endpoint + '/api/chat', {
          redirect: 'error',
          method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt, images: [buf.toString('base64')] }],
            stream: false,
            // think:false 对 qwen3-vl 的模板无效（没有 enable_thinking），保留是为了别家的推理模型；qwen3-vl 靠 num_predict 兜底。
            think: false,
            format: 'json',
            options: { num_predict: numPredict, temperature: 0.2, num_ctx: numCtx },
          }),
        });
      };
      const failIt = (error) => {
        if (cancelled) return { ok: false, error: '已取消', aborted: true };
        const rec = recordFailure(dataRoot, key, error, Date.now(), { model, promptRev: VISION_PROMPT_REV, scope, contentHash });
        return { ok: false, error, retryAt: rec.nextRetryAt, attempts: rec.attempts };
      };
      let r;
      try { r = await send(CTX_TOKENS); }
      catch (e) { return failIt(e?.name === 'AbortError' ? `超时 ${Math.round(timeoutMs / 1000)}s` : (e?.message || String(e))); }
      if (r.status === 400) {
        const err = await r.text();
        if (!/context size/i.test(err)) return failIt(`ollama HTTP 400 ${err.slice(0, 80)}`);
        try { r = await send(CTX_TOKENS_MAX); }
        catch (e) { return failIt(e?.name === 'AbortError' ? `超时 ${Math.round(timeoutMs / 1000)}s` : (e?.message || String(e))); }
        if (!r.ok) return failIt(`ollama HTTP ${r.status}（大图仍超上下文）`);
      } else if (!r.ok) {
        return failIt('ollama HTTP ' + r.status);
      }
      let j = await r.json().catch(() => null);
      const addUsage = (jj) => {
        usage.inTokens += Number(jj?.prompt_eval_count) || 0;
        usage.outTokens += Number(jj?.eval_count) || 0;
      };
      addUsage(j);
      let raw = pickContent(j);
      // 兜底：万一还是被思考段吃光（换模型/换图可能），用最简单的问法再要一次。
      if (!raw && (j?.message?.thinking || j?.error)) {
        try { const r2 = await send(CTX_TOKENS_MAX, '这张图里是什么？只输出 JSON：{"desc":"一句话说清主体，有文字就抄出来","tags":[]}', 1600); if (r2.ok) { j = await r2.json(); addUsage(j); raw = pickContent(j); } }
        catch { /* 忽略兜底失败，按空结果处理 */ }
      }
      const parsed = parseAnalysis(raw);
      if (!parsed.desc && !parsed.tags.length) return failIt('模型没说话或输出无法解析');
      if (isVisionRefusal(parsed.desc)) return failIt('模型拒绝识图，不写入成功缓存');
      usage.ms = Date.now() - started;
      usage.calls = calls;
      const entry = {
        v: 4, key, contentHash, model, promptRev: VISION_PROMPT_REV, scope, analysis: ANALYSIS_KIND,
        ts: Date.now(), text: parsed.desc, tags: parsed.tags, usage, bytes: buf.length,
      };
      writeJsonAtomic(successPath(dataRoot, key), entry);
      clearFailure(dataRoot, key);
      return { ok: true, text: parsed.desc, tags: parsed.tags, cached: false, ms: usage.ms, usage, key, model, contentHash };
    } catch (e) {
      if (cancelled) return { ok: false, error: '已取消', aborted: true };
      const aborted = e?.name === 'AbortError';
      return { ok: false, error: aborted ? `超时 ${Math.round(timeoutMs / 1000)}s` : (e?.message || String(e)) };
    } finally {
      clearTimeout(timer);
      try { extSignal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  })().finally(() => { inflight.delete(flight); });
  inflight.set(flight, p);
  return p;
}

/** 把 ref 变成字节：本机路径 / file: / http(s) / data: 四种 */
export async function readRef(ref, { timeoutMs = 20000 } = {}) {
  const s = String(ref || '').trim();
  if (!s) return { ok: false, error: '空 ref' };
  try {
    if (s.startsWith('data:')) {
      const i = s.indexOf(',');
      if (i < 0) return { ok: false, error: 'data URI 没有逗号' };
      const head = s.slice(0, i);
      const b64 = s.slice(i + 1);
      const buf = head.includes(';base64') ? Buffer.from(b64, 'base64') : Buffer.from(decodeURIComponent(b64), 'utf8');
      return { ok: true, bytes: buf };
    }
    if (/^https?:\/\//i.test(s)) {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetch(s, {
          signal: ac.signal,
          headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126' },
        });
        if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > MAX_BYTES) return { ok: false, error: `图太大 ${Math.round(buf.length / 1024)}KB` };
        return { ok: true, bytes: buf };
      } finally { clearTimeout(t); }
    }
    const p = s.startsWith('file://') ? decodeURIComponent(s.replace(/^file:\/\//i, '')) : s;
    if (!existsSync(p)) return { ok: false, error: '文件不存在: ' + p };
    const buf = readFileSync(p);
    if (buf.length > MAX_BYTES) return { ok: false, error: `图太大 ${Math.round(buf.length / 1024)}KB` };
    return { ok: true, bytes: buf };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * 看图 → 简述（命中统一分析缓存时零模型调用）。
 * @returns {Promise<{ok:boolean,text?:string,tags?:string[],ms?:number,cached?:boolean,error?:string,usage?:object}>}
 */
export async function describeImage(dataRoot, ref, opts = {}) {
  const timeoutMs = Math.max(3000, Number(opts.timeoutMs) || 90000);
  const got = await readRef(ref, { timeoutMs: Math.min(timeoutMs, 20000) });
  if (!got.ok) return { ok: false, error: got.error };
  const r = await analyzeImageBytes(dataRoot, got.bytes, { ...opts, timeoutMs });
  if (!r.ok) return r;
  return { ok: true, text: r.text, tags: r.tags, ms: r.cached ? 0 : r.ms, cached: !!r.cached, usage: r.usage || null, key: r.key };
}

/**
 * 从消息里挑出图片，最多 n 张。
 * 2026-11-07：补上引用消息里的图（quote.attachments）与表情包（contentType=sticker/emoji），
 * 之前只读 message.attachments，引用图/表情包永远只有一句「收到一张图」。
 */
export function imageRefsOf(message, n = 2) {
  const lists = [
    message?.attachments,
    message?.quote?.attachments,
    message?.quoted?.attachments,
    message?.quote?.message?.attachments,
  ];
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      const ct = String(a?.contentType || a?.type || a?.content_type || '').toLowerCase();
      const url = String(a?.url || a?.file || a?.path || a?.localPath || a?.filePath || '').trim();
      if (!url) continue;
      // 普通图片：contentType 带 image 或扩展名像图；表情包：sticker/emoji 或 gif/webp
      const isImg = ct.includes('image') || ct.includes('sticker') || ct.includes('emoji')
        || /\.(png|jpe?g|gif|webp|bmp)$/i.test(url);
      if (!isImg) continue;
      if (out.includes(url)) continue;
      out.push(url);
      if (out.length >= n) return out;
    }
  }
  return out;
}
