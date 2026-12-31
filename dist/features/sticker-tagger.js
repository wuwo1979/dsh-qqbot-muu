/**
 * sticker-tagger.ts — 新图后台自动打标(tags + 详细描述)
 *
 * 2026-12-29 收敛（与 dshqqbot/.qqbot-extensions/lib/vision.mjs 共用同一份分析缓存）：
 *  - 图片按**字节内容 sha256** 定位：同一张图换路径/换 URL 仍复用结果；等长替换内容不会误命中。
 *  - 缓存键含 模型 + 提示词版本 + 分析类型 + 隐私范围；任何一项不同才重新分析。
 *  - 聊天识图（00-vision/ac-image-see）与自动打标共用“通用分析”结果（简述+标签一次产出），
 *    谁先分析，另一个直接读缓存，不再各自调一次视觉模型。
 *  - 同 key 并发单任务去重；失败写退避记录，不会“每见一次就重试一次”。
 *  - 端点只允许本地/局域网/Tailscale；公网端点必须显式 QQBOT_VISION_ALLOW_REMOTE=1；本地失败绝不回退云端。
 *  - 外部 visionCli（如 modlens）仍可用；其成功结果单独缓存（model=cli:<hash>），不影响本地模型缓存。
 *
 * 注意：缓存文件名/键算法必须与 vision.mjs 一致（scripts/selftest-sticker-vision-cache.mjs 校验）。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';

const MODLENS_CANDIDATES = [
// 公开版不内置任何机器绝对路径。用法: 配置 sticker.visionCli 命令模板(含 {img}), 或把本机视觉 CLI 路径加进候选数组。
];
const PROMPT = '请用简体中文回答，只输出两行，不要输出其他内容：第一行以【标签】开头，给出 3-6 个逗号分隔的中文短标签（从内容/情绪/用途三个维度）；第二行以【描述】开头，给一句中文详细描述（画面内容+情绪+适合在什么群聊场合用这张图）。';

// ── 与 vision.mjs 镜像的常量（必须逐字一致，测试校验） ──
export const VISION_PROMPT_REV = 'general-json-1';
export const VISION_PROMPT = '不要思考，直接输出 JSON。用简体中文看这张图，只输出一个 JSON 对象，不要 markdown、不要解释：{"desc":"两三句话说清图里的主体是什么、长相穿着、在做什么、什么风格；图上有文字就抄出来","tags":["3-6 个中文短标签，从内容、情绪、用途概括，适合表情包检索；没有就留空数组"]}';
const CACHE_SCHEMA = 'vision-analysis-v4';
const ANALYSIS_KIND = 'general';
const CACHE_DIR_NAME = 'vision-cache';
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
const DEFAULT_MODEL = 'qwen3-vl:8b';
const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434';
const CTX_TOKENS = 8192;
const CTX_TOKENS_MAX = 16384;
const NUM_PREDICT = 4096;
const FAILURE_RETRY_MS = [60_000, 300_000, 900_000, 3_600_000, 6 * 3_600_000, 6 * 3_600_000];
const FAILURE_LOCKOUT_MS = 7 * 24 * 3_600_000;
const MAX_FAILURE_ATTEMPTS = 6;

const GENERIC = new Set(['人物', '物品', '画面', '图片', '图像', '场景', '内容', '插画', '动漫', '二次元', '背景', '角色', '风格']);

// ── 共享分析缓存（与 vision.mjs 同格式） ──
function sha256Hex(input) { return createHash('sha256').update(input).digest('hex'); }
function visionCacheDir(dataRoot) {
  const base = String(dataRoot || '').trim();
  if (!base) return '';
  const d = join(base, '.qqbot', CACHE_DIR_NAME);
  try { mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  return d;
}
export function analysisCacheKey({ model, promptRev = VISION_PROMPT_REV, scope = 'local', contentHash, endpoint = '' }) {
  return sha256Hex([CACHE_SCHEMA, ANALYSIS_KIND, String(model), String(promptRev), String(scope), String(endpoint || ''), String(contentHash)].join('|'));
}
/** 与 vision.mjs 的 isVisionRefusal 镜像：拒绝/托词文本不得写入成功缓存。 */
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
function writeJsonAtomic(path, obj) {
  if (!path) return;
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(obj), 'utf8'); renameSync(tmp, path); }
  catch { try { unlinkSync(tmp); } catch { /* ignore */ } }
}
function readEntry(dataRoot, key, now = Date.now()) {
  const dir = visionCacheDir(dataRoot);
  if (!dir) return null;
  try {
    const p = join(dir, `a-${key}.json`);
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (!j || j.v !== 4 || j.key !== key || typeof j.text !== 'string') return null;
    if (now - Number(j.ts || 0) > CACHE_TTL_MS) return null;
    return j;
  } catch { return null; }
}
function readFailure(dataRoot, key) {
  const dir = visionCacheDir(dataRoot);
  if (!dir) return null;
  try {
    const p = join(dir, `f-${key}.json`);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch { return null; }
}
function clearFailure(dataRoot, key) {
  const dir = visionCacheDir(dataRoot);
  if (!dir) return;
  try { unlinkSync(join(dir, `f-${key}.json`)); } catch { /* ignore */ }
}
function recordFailure(dataRoot, key, error, at, extra = {}) {
  const dir = visionCacheDir(dataRoot);
  const prev = readFailure(dataRoot, key);
  let attempts = Math.min(MAX_FAILURE_ATTEMPTS, (Number(prev?.attempts) || 0) + 1);
  if (prev && at - Number(prev.lastAt || 0) > 24 * 3600_000) attempts = 1;
  const delay = attempts >= MAX_FAILURE_ATTEMPTS ? FAILURE_LOCKOUT_MS : FAILURE_RETRY_MS[Math.max(0, attempts - 1)];
  const rec = { v: 4, key, attempts, error: String(error || '识图失败').slice(0, 240), lastAt: at, nextRetryAt: at + delay, ...extra };
  if (dir) writeJsonAtomic(join(dir, `f-${key}.json`), rec);
  return rec;
}

/** 本地端点判断：与 vision.mjs 同规则（回环/RFC1918/CGNAT/ULA/link-local/localhost）。 */
export function isLocalVisionEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const [a, b] = host.split('.').map(Number);
      if (a === 127 || a === 10) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    if (host.includes(':')) {
      if (host === '::1') return true;
      if (/^fe[89ab]/i.test(host)) return true;
      if (/^f[cd]/i.test(host)) return true;
      return false;
    }
    return false;
  } catch { return false; }
}

/** 从表情包文件路径反推数据根：<dataRoot>/表情包/<layer>/<id>.<ext> */
function deriveDataRoot(localPath) {
  const p = String(localPath || '');
  const marker = `${sep}表情包${sep}`;
  const i = p.lastIndexOf(marker);
  if (i > 0) return p.slice(0, i);
  const fwd = p.lastIndexOf('/表情包/');
  if (fwd > 0) return p.slice(0, fwd);
  return String(process.env.QQBOT_DATA_ROOT || '').trim();
}

/** 模型/端点解析顺序：调用方 opts > 环境变量 > memory-config.json 的 vision > 默认。与 00-vision 同源。 */
function visionSettings(dataRoot, opts = {}) {
  let mv = {};
  try {
    if (dataRoot) {
      const p = join(String(dataRoot), '.qqbot-extensions', 'memory-config.json');
      if (existsSync(p)) {
        const j = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
        if (j?.vision && typeof j.vision === 'object') mv = j.vision;
      }
    }
  } catch { /* 配置读不到就用默认 */ }
  const model = String(opts.model || process.env.QQBOT_VISION_MODEL || mv.model || DEFAULT_MODEL);
  const endpoint = String(opts.endpoint || process.env.QQBOT_VISION_URL || mv.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '');
  const timeoutMs = Math.max(3000, Number(opts.timeoutMs || mv.timeoutMs) || 90000);
  return { model, endpoint, timeoutMs };
}

function remoteAllowed(opts = {}) {
  return opts.allowRemote === true || process.env.QQBOT_VISION_ALLOW_REMOTE === '1';
}

/** 解析统一分析 JSON（与 vision.mjs 的 parseAnalysis 等价）。 */
export function parseAnalysis(raw) {
  let text = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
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
  if (obj) {
    const desc = String(obj.desc ?? obj.description ?? obj['描述'] ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const seen = new Set(); const tags = [];
    for (const t of (Array.isArray(obj.tags) ? obj.tags : (Array.isArray(obj['标签']) ? obj['标签'] : []))) {
      const c = String(t ?? '').replace(/^[0-9]+[.、]\s*/, '').trim().slice(0, 12);
      if (c && !seen.has(c)) { seen.add(c); tags.push(c); }
      if (tags.length >= 8) break;
    }
    if (desc || tags.length) return { desc, tags };
  }
  return { desc: text.replace(/\s+/g, ' ').slice(0, 300), tags: [] };
}

// 同 key 并发单任务去重（进程内；与 vision.mjs 各自维护，但同一 key 只会有本模块的调用在跑）
// 扩展钩子与打包插件分别加载，按运行环境共享在途任务，数据根和端点必须隔离。
const inflight = globalThis[Symbol.for('qqbot-muu.vision.inflight.v4')] ??= new Map();

/** 找可用的 modlens CLI 路径(缓存) */
let cliPath;
function resolveCli() {
  if (cliPath !== undefined) return cliPath ?? undefined;
  cliPath = null;
  for (const p of MODLENS_CANDIDATES) {
    if (existsSync(p)) { cliPath = p; return p; }
  }
  return undefined;
}

/** 简易命令行切分(支持双引号), 供 visionCli 模板使用 */
function splitArgs(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    const w = m[1] ?? m[2] ?? m[3];
    if (typeof w === 'string') out.push(w);
  }
  return out;
}

/** 统一 json 解析失败时的兜底解析：从文本里按【标签】/【描述】或 JSON 取。 */
function fallbackFromText(text) {
  const m = /\{[\s\S]*\}/.exec(text);
  if (m) {
    try {
      const parsed = JSON.parse(m[0]);
      const summary = parsed?.result?.summary?.trim();
      if (summary) return parseSummary(summary, parsed.result);
    } catch { /* next */ }
  }
  return parseSummary(text, {});
}

/**
 * 本机 Ollama 视觉打标：统一分析缓存 + 并发去重 + 失败退避；失败返回 null 保持待补标。
 * 截图/图片都一样按内容哈希：不因换路径重复识图。
 */
async function localVisionTag(localPath, logger, opts = {}) {
  const dataRoot = opts.dataRoot || deriveDataRoot(localPath);
  let bytes;
  try { bytes = readFileSync(localPath); } catch (e) { logger?.debug?.(`[sticker-tagger] 读不到图: ${e instanceof Error ? e.message : String(e)}`); return null; }
  if (!bytes.length) return null;
  const { model, endpoint, timeoutMs } = visionSettings(dataRoot, opts);
  if (!isLocalVisionEndpoint(endpoint) && !remoteAllowed(opts)) {
    logger?.debug?.('[sticker-tagger] 视觉端点不是本地地址；未授权不外发图片（QQBOT_VISION_ALLOW_REMOTE=1 可显式允许）');
    return null;
  }
  const scope = String(opts.scope || 'local');
  const contentHash = sha256Hex(bytes);
  const key = analysisCacheKey({ model, promptRev: VISION_PROMPT_REV, scope, contentHash, endpoint });
  const now = Date.now();
  if (!opts.force) {
    const hit = readEntry(dataRoot, key, now);
    if (hit) {
      const tags = Array.isArray(hit.tags) ? hit.tags : [];
      const desc = String(hit.text || '');
      if (tags.length || desc) return { tags, desc, cached: true, usage: hit.usage || null, model, contentHash };
    }
    const prev = readFailure(dataRoot, key);
    if (!opts.ignoreBackoff && prev && now < Number(prev.nextRetryAt || 0)) {
      logger?.debug?.(`[sticker-tagger] 上次识图失败，退避到 ${new Date(Number(prev.nextRetryAt)).toISOString()}（attempts=${prev.attempts}）`);
      return null;
    }
  }
  const flight = JSON.stringify([dataRoot ? resolve(dataRoot) : null, endpoint, key]);
  if (inflight.has(flight)) {
    const shared = await inflight.get(flight);
    if (!shared || shared.ok === false) return null;
    return { ...shared, desc:shared.desc ?? shared.text, cached:true, ms:0 };
  }

  const extSignal = opts.signal;
  if (extSignal?.aborted) return null;
  const p = (async () => {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let cancelled = false;
    const onAbort = () => { cancelled = true; try { ac.abort(); } catch { /* ignore */ } };
    try { extSignal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* ignore */ }
    let calls = 0;
    const usage = { inTokens: 0, outTokens: 0, ms: 0, calls: 0 };
    const failIt = (error) => {
      if (cancelled) return null;
      recordFailure(dataRoot, key, error, Date.now(), { model, promptRev: VISION_PROMPT_REV, scope, contentHash });
      logger?.debug?.(`[sticker-tagger] 本地视觉失败: ${error}`);
      return null;
    };
    try {
      const send = async (numCtx, prompt = VISION_PROMPT, numPredict = NUM_PREDICT) => {
        calls += 1;
        return fetch(endpoint + '/api/chat', {
          redirect: 'error',
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: ac.signal,
          body: JSON.stringify({
            model, stream: false, think: false, format: 'json',
            messages: [{ role: 'user', content: prompt, images: [bytes.toString('base64')] }],
            options: { temperature: 0.2, num_predict: numPredict, num_ctx: numCtx },
          }),
        });
      };
      let res;
      try { res = await send(CTX_TOKENS); }
      catch (e) { return failIt(e?.name === 'AbortError' ? `超时 ${Math.round(timeoutMs / 1000)}s` : (e?.message || String(e))); }
      if (res.status === 400) {
        const err = await res.text();
        if (!/context size/i.test(err)) return failIt(`ollama HTTP 400 ${err.slice(0, 80)}`);
        try { res = await send(CTX_TOKENS_MAX); } catch (e) { return failIt(e?.message || String(e)); }
        if (!res.ok) return failIt(`ollama HTTP ${res.status}（大图仍超上下文）`);
      } else if (!res.ok) return failIt('ollama HTTP ' + res.status);
      let j = await res.json().catch(() => null);
      const addUsage = (jj) => { usage.inTokens += Number(jj?.prompt_eval_count) || 0; usage.outTokens += Number(jj?.eval_count) || 0; };
      addUsage(j);
      // 只认 content；thinking 只留长度给日志排查，绝不参与解析（2026-12-17 教训）。
      const pick = (jj) => String(jj?.message?.content || jj?.response || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
      let text = pick(j);
      if (!text && (j?.message?.thinking || j?.error)) {
        try { const r2 = await send(CTX_TOKENS_MAX, '这张图里是什么？只输出 JSON：{"desc":"一句话说清主体，有文字就抄出来","tags":[]}', 1600); if (r2.ok) { j = await r2.json(); addUsage(j); text = pick(j); } }
        catch { /* ignore */ }
      }
      if (!text) return failIt(`视觉模型没出正文（think=${String(j?.message?.thinking || '').length}）model=${model}`);
      let parsed = parseAnalysis(text);
      if (!parsed.desc && !parsed.tags.length) parsed = fallbackFromText(text);
      if (!parsed.desc && !parsed.tags.length) return failIt('视觉输出无法解析');
      if (isVisionRefusal(parsed.desc)) return failIt('模型拒绝识图，不写入成功缓存');
      usage.ms = Date.now() - started;
      usage.calls = calls;
      writeJsonAtomic(join(visionCacheDir(dataRoot), `a-${key}.json`), {
        v: 4, key, contentHash, model, promptRev: VISION_PROMPT_REV, scope, analysis: ANALYSIS_KIND,
        ts: Date.now(), text: parsed.desc, tags: parsed.tags, usage, bytes: bytes.length,
      });
      clearFailure(dataRoot, key);
      return { tags: parsed.tags, desc: parsed.desc, cached: false, usage, ms: usage.ms, model, contentHash };
    } catch (e) {
      if (cancelled) return null;
      return failIt(e?.name === 'AbortError' ? `超时 ${Math.round(timeoutMs / 1000)}s` : (e?.message || String(e)));
    } finally {
      clearTimeout(timer);
      try { extSignal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  })().finally(() => { inflight.delete(flight); });
  inflight.set(flight, p);
  return p;
}

/**
 * 对本地图片自动打标。visionCli 为空时走本机 Ollama 统一视觉分析（与聊天识图共用缓存）；
 * 探测不到/失败 → null(图保持待整理，不会每见一次就重算)。
 * opts: { dataRoot, model, endpoint, timeoutMs, scope, force, allowRemote }
 */
const cliTasks = globalThis[Symbol.for('qqbot.vision.cli.pending')] ??= new Map();
export async function autoTagImage(localPath, visionCli, logger, opts = {}) {
  const templ = (visionCli ?? '').trim();
  if (templ) {
    const dataRoot = opts.dataRoot || deriveDataRoot(localPath);
    // 先检查取消：已取消调用不读图、不读缓存、不加入共享任务，也不产生计费。
    if (opts.signal?.aborted) return null;
    let bytes;
    try { bytes = readFileSync(localPath); } catch { return null; }
    const contentHash = sha256Hex(bytes);
    const model = 'cli:' + sha256Hex(templ).slice(0, 12);
    const key = analysisCacheKey({ model, promptRev: 'cli-v1', scope: String(opts.scope || 'local'), contentHash, endpoint: '' });
    const hit = !opts.force && readEntry(dataRoot,key);
    if(hit) return {tags:hit.tags,desc:hit.text,cached:true,model,contentHash};
    // 同参数跨根复用同一次 CLI 执行；等待者各自处理取消，取消不取消共享任务。
    const taskKey = JSON.stringify([templ, key]);
    let task = cliTasks.get(taskKey);
    if (!task) {
      task = runCli().finally(() => { if (cliTasks.get(taskKey) === task) cliTasks.delete(taskKey); });
      cliTasks.set(taskKey, task);
    }
    const signal = opts.signal;
    if (!signal) return await task;
    if (signal.aborted) return null;
    return await new Promise((resolve) => {
      const onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
      task.then((v) => { signal.removeEventListener('abort', onAbort); resolve(signal.aborted ? null : v); },
                () => { signal.removeEventListener('abort', onAbort); resolve(null); });
    });
    async function runCli(){
    const argv = splitArgs(templ).map(arg=>arg.replaceAll('{img}',()=>localPath));
    if (argv.length) {
      const bin = argv[0];
      try {
        const stdout = await new Promise((resolve, reject) => {
          execFile(bin, argv.slice(1), { encoding: 'utf8', timeout: 90_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...(opts.signal ? { signal: opts.signal } : {}) },
            (err, out) => (err ? reject(err) : resolve(out)));
        });
        const m = stdout.match(/\{[\s\S]*\}/);
        if (m) {
          const parsed = JSON.parse(m[0]);
          const summary = parsed?.result?.summary?.trim();
          if (summary) {
            const { tags, desc } = parseSummary(summary, parsed.result);
            if ((desc || tags.length) && !isVisionRefusal(desc)) {
              // 外部 CLI 结果单独缓存（model=cli:<模板哈希>），不与本地模型混淆
              try {
                if(sha256Hex(readFileSync(localPath))!==contentHash)return null;
                const dir = visionCacheDir(dataRoot);
                if (dir) writeJsonAtomic(join(dir, `a-${key}.json`), { v: 4, key, contentHash, model, promptRev: 'cli-v1', scope: String(opts.scope || 'local'), analysis: ANALYSIS_KIND, ts: Date.now(), text: desc, tags, usage: null, bytes: bytes.length });
              } catch { /* 缓存失败不影响返回 */ }
              return { tags, desc };
            }
            if (isVisionRefusal(desc)) logger?.debug?.('[sticker-tagger] 外部 CLI 返回拒绝文本，不写入缓存');
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) return null;
        logger?.debug?.(`[sticker-tagger] 自动打标失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      // 外部 CLI 没装/超时/无结果 → 回落本机 Ollama（本地，不产生云费用）
      const local = await localVisionTag(localPath, logger, opts);
      if (local) return local;
      return null;
    }
    return null;
    }
  }
  return localVisionTag(localPath, logger, opts);
}

/** 启发式从语义字段取标签(视觉未输出【标签】行时兜底) */
function heuristicTags(json) {
  const out = [];
  const push = (s) => {
    if (!s) return;
    const t = s.trim().replace(/[，,。.!！?？]/g, ' ').split(/\s+/).filter(Boolean);
    for (const w of t) {
      const clean = w.trim().slice(0, 12);
      if (clean && !GENERIC.has(clean) && !out.includes(clean)) out.push(clean);
      if (out.length >= 5) return;
    }
  };
  const sem = json?.semantics ?? {};
  push(sem.scene);
  for (const e of sem.entities ?? []) push(e.name);
  push(sem.intent);
  return out.slice(0, 6);
}

/** 解析视觉输出: 优先【标签】/【描述】行 */
function parseSummary(summary, json) {
  const tags = [];
  let desc = '';
  const lines = String(summary || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith('【标签】') || line.startsWith('标签:')) {
      for (const t of line.replace(/^【标签】|^标签:/, '').split(/[,，]/)) {
        const c = t.trim().replace(/^[0-9]+[.、]/, '').trim();
        if (c && !tags.includes(c)) tags.push(c.slice(0, 12));
      }
    } else if (line.startsWith('【描述】') || line.startsWith('描述:')) {
      desc = line.replace(/^【描述】|^描述:/, '').trim();
    } else if (!desc && line.length > desc.length) {
      desc = line; // 未按格式时整行作描述
    }
  }
  if (tags.length === 0) tags.push(...heuristicTags(json));
  return { tags: tags.slice(0, 8), desc: desc.slice(0, 300) };
}
//# sourceMappingURL=sticker-tagger.js.map
