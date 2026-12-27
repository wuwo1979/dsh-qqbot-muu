/**
 * embedder.mjs — 记忆 / 表情检索的统一向量入口（本地优先，可切 Ollama）
 *
 * 用户 2026-10-23：给负责检索记忆的加个模型选择；图片检索也是，应以本地为主。
 *
 * 解析顺序：
 *   memory-config.json →
 *     retrieval.embeddingModel        记忆检索（'local' | 'ollama:nomic-embed-text'）
 *     retrieval.stickerEmbeddingModel 表情检索（缺省跟随 embeddingModel）
 *
 * 'local' = 插件自带的 ONNX bge-small-zh（零依赖、离线；插件升级不覆盖本文件）；
 * 'ollama:<name>' = 本机 Ollama /api/embed（nomic-embed-text / bge-m3 等）。
 * 模型拿不到时统一退化成 256 维字符 n-gram，保证召回永远有结果。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findPluginDir } from './plugin-dir.mjs';
import { noteUse } from './model-policy.mjs';

export const EMBED_DEFAULTS = {
  embeddingModel: 'local',
  stickerEmbeddingModel: '',
  ollamaBase: 'http://127.0.0.1:11434',
  // 2026-12-26：Ollama embed 模型冷启动实测可达 15~40s；原来配置 20s 会在冷启动边界 abort，
  //   会话召回直接退化成词频。下限 60s，热起来后单次约 0.8s。
  timeoutMs: 60000,
  batch: 16,
};

/** 找真正在跑的插件目录（桌面端 .generations/live 优先；QQBOT_PLUGIN_DIR 可覆盖） */
export function pluginDir() {
  const found = findPluginDir();
  if (found) return found;
  const envHome = String(process.env.DSH_HOME || '').trim();
  const home = String(process.env.USERPROFILE || process.env.HOME || '').split(String.fromCharCode(92)).join('/');
  const appData = String(process.env.APPDATA || '').split(String.fromCharCode(92)).join('/');
  const base = appData ? appData + '/dsh-desktop/harness/profiles/web/node_modules' : '';
  const dotDsh = home ? home + '/.dsh/profiles/web/node_modules' : '';
  // 2026-11-05：插件已改名 dsh-qqbot-muu，旧 @zaofan/dsh-qqbot 目录已不存在——新名优先
  const cands = [
    envHome && join(envHome, 'profiles', 'web', 'node_modules', 'dsh-qqbot-muu'),
    envHome && join(envHome, 'profiles', 'web', 'node_modules', '@zaofan', 'dsh-qqbot'),
    join(base, 'dsh-qqbot-muu'),
    join(base, '@zaofan', 'dsh-qqbot'),
    dotDsh && join(dotDsh, 'dsh-qqbot-muu'),
    dotDsh && join(dotDsh, '@zaofan', 'dsh-qqbot'),
  ].filter(Boolean);
  return cands.find((p) => existsSync(join(p, 'dist', 'features', 'local-embed.js'))) || cands.find(Boolean) || '';
}

/** 读 retrieval 配置（独立读文件，避免与 memory.mjs 循环依赖） */
export function loadRetrieval(dataRoot) {
  let cfg = {};
  try {
    const p = join(String(dataRoot || ''), '.qqbot-extensions', 'memory-config.json');
    if (existsSync(p)) cfg = JSON.parse(readFileSync(p, 'utf8')) || {};
  } catch { /* 配置坏了用默认 */ }
  const r = (cfg && cfg.retrieval) || {};
  return {
    ...EMBED_DEFAULTS,
    ...r,
    embeddingModel: String(r.embeddingModel || EMBED_DEFAULTS.embeddingModel),
    stickerEmbeddingModel: String(r.stickerEmbeddingModel || r.embeddingModel || EMBED_DEFAULTS.embeddingModel),
    timeoutMs: Math.max(60000, Number(r.timeoutMs) || EMBED_DEFAULTS.timeoutMs),
  };
}

/** 模型标识（用于缓存/重建判断）：local → onnx:bge-small-zh */
export function modelTagOf(name) {
  const s = String(name || 'local').trim();
  if (!s || s === 'local') return 'onnx:bge-small-zh';
  if (s.startsWith('ollama:')) return s;
  return 'ollama:' + s;
}

// ── 本地 ONNX（插件自带）────────────────────────────────────────────────
let _localPromise = null;

function getLocal() {
  if (!_localPromise) {
    _localPromise = (async () => {
      try {
        const dir = pluginDir();
        const mod = await import('file:///' + String(dir).replace(/\\/g, '/') + '/dist/features/local-embed.js');
        const emb = mod.createLocalEmbedder({ modelDir: '', logger: undefined });
        const probe = await emb.embedQuery('测试');
        if (!Array.isArray(probe) || !probe.length) throw new Error('local embed probe failed');
        return emb;
      } catch { return null; }
    })();
  }
  return _localPromise;
}

// ── Ollama ──────────────────────────────────────────────────────────────
const _ollamaWarned = new Set();
// 失败冷却：Ollama 超时/断连后 60s 内直接走本地/词频，避免每条消息都卡 20s 再退化
let _ollamaStallUntil = 0;

async function ollamaEmbed(base, model, input, timeoutMs) {
  const url = String(base || EMBED_DEFAULTS.ollamaBase).replace(/\/+$/, '') + '/api/embed';
  const ctrl = new AbortController();
  const t = setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, Math.max(1000, Number(timeoutMs) || 20000));
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // ★ 2026-12-12：不再用 keep_alive:0 立刻卸载。
      //   模型是 274MB，冷启动要 20s 以上，正好卡在超时边界上 →
      //   第一次召回被 abort、回退成词频，语义召回等于失效。
      //   改成 30 分钟保活：不常驻显存一整天，但一次对话里连续召回是热的。
      body: JSON.stringify({ model, input, keep_alive: '30m' }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const arr = Array.isArray(j?.embeddings) ? j.embeddings : null;
    if (!arr || !arr.length) throw new Error('no embeddings');
    try { noteUse('embed', model); } catch { /* 策略模块坏了不影响检索 */ }
    return arr;
  } finally {
    clearTimeout(t);
  }
}

/** 字符 n-gram 兜底（与 memory-core 同实现，256 维） */
export function lexicalVec(text, dims = 256) {
  const v = new Float64Array(dims);
  const s = String(text).toLowerCase().replace(/\s+/g, '');
  const add = (gram, w) => {
    let h = 2166136261;
    for (let i = 0; i < gram.length; i++) { h ^= gram.charCodeAt(i); h = Math.imul(h, 16777619); }
    const idx = (h >>> 0) % dims;
    v[idx] += ((h >>> 31) ? -1 : 1) * w;
  };
  for (let i = 0; i < s.length; i++) {
    add(s[i], 0.35);
    if (i + 1 < s.length) add(s.slice(i, i + 2), 1);
    if (i + 2 < s.length) add(s.slice(i, i + 3), 0.5);
  }
  let n = 0;
  for (let i = 0; i < dims; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < dims; i++) v[i] /= n;
  return Array.from(v);
}

/**
 * 批量算向量。
 * @param {string} dataRoot
 * @param {string[]} texts
 * @param {object} [o]
 * @param {'memory'|'sticker'} [o.role]
 * @param {'query'|'passage'} [o.kind]
 * @returns {Promise<{vecs:number[][], model:string, mode:'local'|'ollama'|'lexical', error:string}>}
 */
export async function embedTexts(dataRoot, texts, { role = 'memory', kind = 'passage', cfg = null } = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t == null ? '' : t));
  if (!list.length) return { vecs: [], model: '', mode: 'local', error: '' };
  const c = cfg || loadRetrieval(dataRoot);
  const raw = role === 'sticker' ? c.stickerEmbeddingModel : c.embeddingModel;
  const model = modelTagOf(raw);

  if (model.startsWith('ollama:') && Date.now() >= _ollamaStallUntil) {
    const name = model.slice('ollama:'.length);
    try {
      const vecs = await ollamaEmbed(c.ollamaBase, name, list, c.timeoutMs);
      if (vecs.length === list.length && Array.isArray(vecs[0])) {
        _ollamaStallUntil = 0;
        return { vecs, model, mode: 'ollama', error: '' };
      }
      throw new Error('返回数量不匹配');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/abort|timeout|fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(msg)) {
        _ollamaStallUntil = Date.now() + 60000;
      }
      if (!_ollamaWarned.has(model)) {
        _ollamaWarned.add(model);
        try { console.warn(`[embedder] ${model} 不可用，临时回退本地/词频：${msg}`); } catch { /* ignore */ }
      }
    }
  }

  const local = await getLocal();
  if (local) {
    try {
      const vecs = kind === 'query'
        ? await Promise.all(list.map((t) => local.embedQuery(t)))
        : await local.embedPassages(list);
      if (Array.isArray(vecs) && vecs.length === list.length && Array.isArray(vecs[0])) {
        return { vecs, model: 'onnx:bge-small-zh', mode: 'local', error: '' };
      }
      throw new Error('local 返回异常');
    } catch { /* 落到词频 */ }
  }
  return { vecs: list.map((t) => lexicalVec(t)), model: 'lexical:ngram256', mode: 'lexical', error: 'embeddings unavailable' };
}

/**
 * 给一组条目做语义排序（表情检索用）。失败返回 null，让调用方退回关键词。
 * @returns {Promise<Array<{item:object, score:number}>|null>}
 */
export async function rankItems(dataRoot, query, items, { role = 'sticker', textOf } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!query || !list.length) return null;
  const text = typeof textOf === 'function' ? textOf : (it) => String(it?.desc || it?.text || '');
  const c = loadRetrieval(dataRoot);
  const q = await embedTexts(dataRoot, [query], { role, kind: 'query', cfg: c });
  if (q.mode === 'lexical') return null;
  const docs = list.map((it) => text(it));
  const d = await embedTexts(dataRoot, docs, { role, kind: 'passage', cfg: c });
  if (d.mode === 'lexical' || d.vecs.length !== list.length) return null;
  const qv = q.vecs[0];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const v = d.vecs[i];
    if (!Array.isArray(v) || v.length !== qv.length) continue;
    let dot = 0; let na = 0; let nb = 0;
    for (let k = 0; k < v.length; k += 1) { dot += qv[k] * v[k]; na += qv[k] * qv[k]; nb += v[k] * v[k]; }
    const score = na && nb ? dot / Math.sqrt(na * nb) : 0;
    out.push({ item: list[i], score });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** 健康检查：当前每个角色的模型是否可用（给浮窗模型页显示） */
export async function health(dataRoot) {
  const c = loadRetrieval(dataRoot);
  const local = await getLocal();
  const out = {
    ok: true,
    local: { available: !!local, model: 'onnx:bge-small-zh' },
    retrieval: c,
    embedding: null,
    sticker: null,
    ollamaModels: [],
  };
  try {
    const res = await fetch(String(c.ollamaBase).replace(/\/+$/, '') + '/api/tags', { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const j = await res.json();
      out.ollamaModels = (Array.isArray(j?.models) ? j.models : []).map((m) => String(m?.name || '')).filter(Boolean);
    }
  } catch { /* Ollama 没开 */ }
  try { out.embedding = await embedTexts(dataRoot, ['健康检查'], { role: 'memory', kind: 'query', cfg: c }); } catch { /* ignore */ }
  try { out.sticker = await embedTexts(dataRoot, ['无语'], { role: 'sticker', kind: 'query', cfg: c }); } catch { /* ignore */ }
  return out;
}

const KNOWN_DIMS = {
  'onnx:bge-small-zh': 512,
  'ollama:nomic-embed-text': 768,
  'ollama:bge-m3': 1024,
  'ollama:mxbai-embed-large': 1024,
  'ollama:all-minilm': 384,
};

/**
 * 2026-12-26：浮窗记忆页专用「轻量状态」——只查配置 + Ollama /api/tags（短超时），
 * 绝不现场跑向量探测。原 GET 顺序 await 两次 embed（冷启动 20s×3），浏览器 12s 超时
 * 直接拿不到 JSON，页面就报「接口没有返回」。
 */
export async function quickStatus(dataRoot, timeoutMs = 1500) {
  const c = loadRetrieval(dataRoot);
  const ollamaModels = [];
  try {
    const res = await fetch(String(c.ollamaBase).replace(/\/+$/, '') + '/api/tags', { signal: AbortSignal.timeout(Math.max(300, Number(timeoutMs) || 1500)) });
    if (res.ok) {
      const j = await res.json();
      for (const m of (Array.isArray(j?.models) ? j.models : [])) {
        const n = String(m?.name || '').trim();
        if (n) ollamaModels.push(n);
      }
    }
  } catch { /* Ollama 没开就按未就绪展示 */ }
  const tag = modelTagOf(c.embeddingModel);
  const isOllama = tag.startsWith('ollama:');
  const wanted = tag.slice('ollama:'.length).replace(/:latest$/, '');
  const found = !isOllama || ollamaModels.some((n) => n.replace(/:latest$/, '') === wanted);
  const dim = KNOWN_DIMS[tag] || KNOWN_DIMS[tag.replace(/:latest$/, '')] || 0;
  let error = '';
  if (isOllama && !found) error = ollamaModels.length ? `Ollama 里没有 ${wanted}，召回暂退词频/本地` : 'Ollama 未就绪，召回暂退词频/本地';
  const embedder = { model: tag, mode: isOllama ? 'ollama' : 'local', dim, available: found, error };
  const health = {
    ok: true,
    local: { available: false, model: 'onnx:bge-small-zh' },
    retrieval: c,
    embedding: { model: tag, mode: embedder.mode, error, available: found },
    sticker: null,
    ollamaModels,
  };
  return { embedder, health };
}

export default { embedTexts, rankItems, loadRetrieval, modelTagOf, pluginDir, health, quickStatus };
