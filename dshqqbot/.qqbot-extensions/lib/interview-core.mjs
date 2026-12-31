/**
 * lib/interview-core.mjs — 「面试官」通话的流程状态机（零新依赖）
 *
 * 目标：陪练教师面试（试讲 / 结构化面试 / 学科问答）。
 *
 * 省 token 的四条硬规矩（都写死在核心逻辑里，不靠调用方自觉）：
 *   ① 题目只从题库文件取，模型不现场编题；
 *   ② 评分只走结构化 rubric（关键词覆盖 + 结构判断），**不调模型**；
 *   ③ 只有「追问」和「点评」调模型，且各带 maxTokens 与字数上限；
 *      模型失败 / 超时 / 超预算 → 直接换 templates.json 的模板句；
 *   ④ 每轮只带「滚动摘要 + 当前题 + 考生回答」，**从不整段重发历史**。
 *
 * 可回退：每次状态变更前压一份快照，back() 弹回上一步。
 *
 * 隐私：会话记录、评分、转写全部落在 secrets/interview/sessions/<sid>/。
 * 本模块只负责流程与落盘，HTTP / TTS / 录音由 hooks/interview-panel.mjs 负责。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, unlinkSync, statSync, renameSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { chat, loadConfig as loadLlmConfig, status as llmStatus } from './local-llm.mjs';
import { availableParallelism, totalmem } from 'node:os';

// Reuse the bot's live budget when hosted. A standalone studio can also run on its own.
const guard = await import('../../../dist/features/resource-budget.js').catch(()=>null);
const studioLoad = globalThis[Symbol.for('qqbot.interview.load.v1')] ??= {answers:new Set(),models:0};
export function modelSlotAvailable(limits,load,inUse) {
  if(load.waiting || load.pending) return false;
  const turns=Math.max(1,limits.turns);
  return inUse < (limits.small?1:2) && load.active+inUse<turns;
}

const HERE = dirname(fileURLToPath(import.meta.url));            // {dataRoot}/.qqbot-extensions/lib
const EXT_DIR = dirname(HERE);                                    // {dataRoot}/.qqbot-extensions
const DATA_ROOT_FALLBACK = dirname(EXT_DIR);                      // {dataRoot}

const SID_RE = /^[a-f0-9]{24,40}$/;
const MAX_ANSWER_CHARS = 2000;
const MAX_HISTORY = 12;

const num = (v, def) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
const str = (v) => String(v == null ? '' : v).trim();
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const nowIso = () => new Date().toISOString();

// ── 路径 ────────────────────────────────────────────────────────────────
/** 仓库根（含 secrets/ 的那层）：优先环境变量，其次 dataRoot 的上一级。 */
export function repoRootOf(dataRoot) {
  const env = str(process.env.QQBOT_INTERVIEW_REPO_ROOT);
  if (env) return resolve(env);
  const dr = str(dataRoot) || str(process.env.QQBOT_MEMORY_DATA_ROOT) || DATA_ROOT_FALLBACK;
  return resolve(dirname(resolve(dr)));
}

/** 隐私根：面试记录、评分、录音、转写一律落这里。 */
export function secretsRootOf(dataRoot) {
  const env = str(process.env.QQBOT_INTERVIEW_SECRETS_DIR);
  if (env) return resolve(env);
  const repo = repoRootOf(dataRoot);
  const cands = [join(repo, 'secrets'), join(str(dataRoot) || DATA_ROOT_FALLBACK, 'secrets')];
  for (const p of cands) {
    try { if (existsSync(p)) return p; } catch { /* ignore */ }
  }
  return cands[0];
}

export function interviewRootOf(dataRoot) {
  return join(secretsRootOf(dataRoot), 'interview');
}
export function sessionDirOf(dataRoot, sid) {
  if (!SID_RE.test(String(sid || ''))) throw new Error('bad session id');
  // secrets/ 在本机被打成只读（低完整性 + NW），沙箱里起的服务建不了 sessions/<sid>；
  // 允许用 QQBOT_INTERVIEW_SESSIONS_DIR 把会话落盘目录单独挪到可写位置。
  const alt = str(process.env.QQBOT_INTERVIEW_SESSIONS_DIR);
  if (alt) return join(resolve(alt), String(sid));
  return join(interviewRootOf(dataRoot), 'sessions', sid);
}

function readJson(p, def) {
  try {
    if (!existsSync(p)) return def;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch { return def; }
}

function writeJsonAtomic(p, obj) {
  const dir = dirname(p);
  mkdirSync(dir, { recursive: true });
  // 本机单进程写入，直接覆盖即可；先写临时文件再改名对 Windows 覆盖不友好
  writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

// ── 配置 / 题库 / 评分表 / 模板 ─────────────────────────────────────────
const DEFAULTS = {
  questionsPerCategory: 1,
  maxFollowups: 2,
  model: '',
  modelTimeoutMs: 20000,
  limits: { followupChars: 40, commentChars: 60, followupTokens: 70, commentTokens: 90 },
  summaryChars: 480,
  tts: { enabled: true, timeoutMs: 60000, maxChars: 160 },
  recordAnswers: true,
  // 视频输入：任意客户端上传/录制，服务端转写 + 可选抽帧；原始视频不送模型
  video: {
    enabled: true,
    maxBytes: 48 * 1024 * 1024,
    maxSessionBytes: 120 * 1024 * 1024,
    chunkBytes: 2 * 1024 * 1024,
    maxSeconds: 120,
    maxFrames: 4,
    analyze: 'transcript',
    visionModel: '',
    asrTimeoutMs: 300000,
  },
  // 隐私默认全留；界面上的开关关掉哪一项，就把哪一项当场删掉
  privacy: { keepSession: true, keepAudio: true, keepVideo: true, keepTranscript: true },
  // 超期会话：默认 14 天后归档到 secrets/interview/archive/，days=0 表示不清理
  retention: { days: 14, action: 'archive' },
  voice: { provider: '', voice: '', model: '', endpoint: '', speed: 0 },
};

/** 默认模式：题库里没写 modes 时，退回单一教师面试模式。 */
const DEFAULT_MODE = {
  id: 'teacher',
  label: '考研复试 / 教资面试',
  short: '教师面试',
  tagline: '教学能力 · 学科专业 · 情景应变 · 自我认知',
  description: '',
  // 2026-12-24：补上 oral（复试口语）。以前这里只有四个板块，题库里就算
  // 有 oral 也永远抽不到，而开场白模板说的是"五个板块" —— 文案和实现对不上。
  categoryIds: ['teaching', 'subject', 'scenario', 'self', 'oral'],
  rubricFile: 'rubric.json',
  feedback: 'score',
  questionsPerCategory: 1,
  maxFollowups: 2,
  codeInput: false,
  rules: [],
};

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined && v !== null) {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig(dataRoot) {
  const official = join(interviewRootOf(dataRoot), 'config.json');
  const fallback = join(EXT_DIR, 'interview', 'config.default.json');
  const cfg = deepMerge(DEFAULTS, readJson(fallback, {}));
  const over = readJson(official, {});
  const merged = deepMerge(cfg, over);
  merged.questionsPerCategory = clamp(num(merged.questionsPerCategory, 1), 1, 4);
  merged.maxFollowups = clamp(num(merged.maxFollowups, 2), 0, 3);
  merged.modelTimeoutMs = clamp(num(merged.modelTimeoutMs, 20000), 3000, 120000);
  merged.summaryChars = clamp(num(merged.summaryChars, 480), 160, 2000);
  merged.privacy = {
    keepSession: (merged.privacy && merged.privacy.keepSession) !== false,
    keepAudio: (merged.privacy && merged.privacy.keepAudio) !== false,
    keepVideo: (merged.privacy && merged.privacy.keepVideo) !== false,
    keepTranscript: (merged.privacy && merged.privacy.keepTranscript) !== false,
  };
  merged.retention = {
    days: clamp(num(merged.retention && merged.retention.days, 14), 0, 365),
    action: str(merged.retention && merged.retention.action) === 'delete' ? 'delete' : 'archive',
  };
  const v = merged.video || {};
  merged.video = {
    enabled: v.enabled !== false,
    maxBytes: clamp(num(v.maxBytes, 48 * 1024 * 1024), 2 * 1024 * 1024, 200 * 1024 * 1024),
    maxSessionBytes: clamp(num(v.maxSessionBytes, 120 * 1024 * 1024), 4 * 1024 * 1024, 400 * 1024 * 1024),
    chunkBytes: clamp(num(v.chunkBytes, 2 * 1024 * 1024), 256 * 1024, 8 * 1024 * 1024),
    maxSeconds: clamp(num(v.maxSeconds, 120), 5, 300),
    maxFrames: clamp(num(v.maxFrames, 4), 0, 8),
    analyze: str(v.analyze) === 'frames' ? 'frames' : 'transcript',
    visionModel: str(v.visionModel),
    asrTimeoutMs: clamp(num(v.asrTimeoutMs, 300000), 30000, 600000),
  };
  merged.source = existsSync(official) ? 'secrets' : 'default';
  return merged;
}

// ── 模型选择（2026-12-24）──────────────────────────────────────────────
/**
 * 这一场可以用的模型清单。
 * 来源是 Ollama 自己在跑/已拉取的那些（local-llm.status 的 models），
 * 再加上全局配置里的当前模型 —— 配置指向一个本地没拉的模型时也要能在页面上看见，
 * 否则用户会以为"选的模型消失了"。
 * 实时性排序：小模型排在前面（参数越少首字越快），这是通话场景最在意的。
 */
export async function listModels(dataRoot, opts = {}) {
  const cfg = loadConfig(dataRoot);
  const llmCfg = loadLlmConfig(str(dataRoot));
  let up = false;
  let models = [];
  try {
    const st = await llmStatus(llmCfg, opts.force === true);
    up = !!st.serverUp;
    models = Array.isArray(st.models) ? st.models.map(str).filter(Boolean) : [];
  } catch { up = false; models = []; }
  const seen = new Set();
  const out = [];
  const push = (name, source) => {
    const n = str(name);
    if (!n || seen.has(n)) return;
    seen.add(n);
    out.push({ name: n, source, sizeB: sizeGuessOf(n) });
  };
  for (const m of models) push(m, 'ollama');
  push(cfg.model, 'config');
  for (const m of Array.isArray(cfg.modelChoices) ? cfg.modelChoices : []) push(m, 'config');
  // 小的在前：1.5b < 7b < 14b < 32b；估不出大小的排最后但保持原序
  out.sort((a, b) => {
    const x = a.sizeB == null ? Number.POSITIVE_INFINITY : a.sizeB;
    const y = b.sizeB == null ? Number.POSITIVE_INFINITY : b.sizeB;
    return x === y ? 0 : x - y;
  });
  return { ok: true, serverUp: up, current: str(cfg.model), models: out };
}

/** 从模型名里猜参数量（1.5b / 7b / 32b …），只用于排序与提示，猜不到就 null。 */
function sizeGuessOf(name) {
  const m = String(name || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 把一个页面传来的模型名校验成真的能用的模型。
 * 只在 listModels 的清单里才放行 —— 不让任意字符串流到 chat() 的后端请求里。
 * 空串 = 用全局配置，合法。
 */
export async function resolveModelChoice(dataRoot, name) {
  const want = str(name);
  if (!want) return { ok: true, model: '' };
  const { models } = await listModels(dataRoot);
  const hit = models.find((m) => m.name === want);
  if (hit) return { ok: true, model: hit.name };
  return { ok: false, model: '', message: `模型不在可用清单里：${want}` };
}

/**
 * 本场中途切换模型（2026-12-25）。
 *
 * 以前页面中途带 model 只更新了界面提示，服务端仍用 s.cfg.model 跑 —— 看着切了其实没切。
 * 这里真的改 s.cfg.model 并落盘，下一次 modelLine() 就会用它。
 * 只认 listModels 清单里出现过的名字（走 resolveModelChoice 白名单），空串=回到全局配置。
 */
export async function setSessionModel(dataRoot, sid, name) {
  const s = loadSession(dataRoot, sid);
  if (!s) return { ok: false, message: '会话不存在' };
  const pick = await resolveModelChoice(dataRoot, name);
  if (!pick.ok) return { ok: false, message: pick.message };
  const prev = str(s.cfg && s.cfg.model);
  const next = pick.model;
  s.cfg = s.cfg || {};
  s.cfg.model = next;
  // 记下切换点：这一场已经答了几题，切换从这之后的问题开始算
  s.modelSwitches = Array.isArray(s.modelSwitches) ? s.modelSwitches : [];
  s.modelSwitches.push({ at: nowIso(), from: prev, to: next, afterAnswers: (s.answers || []).length });
  saveSession(dataRoot, s);
  return {
    ok: true,
    changed: prev !== next,
    model: next,
    route: next || 'template',
    source: next ? 'session' : 'template',
    afterAnswers: (s.answers || []).length,
  };
}

/** 正式文件优先（secrets/interview/*.json），缺失时用扩展目录里的占位文件。 */function loadContract(dataRoot, officialName, placeholderName) {
  const official = join(interviewRootOf(dataRoot), officialName);
  const fallback = join(EXT_DIR, 'interview', placeholderName);
  const officialJson = readJson(official, null);
  if (officialJson && typeof officialJson === 'object') {
    return { data: officialJson, source: 'secrets', path: official, warning: '' };
  }
  const fallbackJson = readJson(fallback, null);
  if (fallbackJson && typeof fallbackJson === 'object') {
    return { data: fallbackJson, source: 'placeholder', path: fallback, warning: '正式文件缺失，正在使用占位数据' };
  }
  return { data: null, source: 'missing', path: official, warning: '题库/评分表文件缺失且占位文件也读不到' };
}

function validBank(b) {
  return b && Array.isArray(b.categories) && b.categories.length > 0
    && b.categories.every((c) => c && typeof c.id === 'string' && Array.isArray(c.questions) && c.questions.length > 0);
}
function validRubric(r) {
  return r && Array.isArray(r.dimensions) && r.dimensions.length > 0
    && r.dimensions.every((d) => d && typeof d.id === 'string' && Array.isArray(d.keywords));
}

function interviewCacheDirOf(dataRoot) {
  return join(str(dataRoot) || DATA_ROOT_FALLBACK, '.qqbot', 'interview-cache');
}

/** 合法增量校验：整包原子；任何字段不合法整包隔离，不做部分写入。 */
function validateBankPack(pack) {
  if (!pack || typeof pack !== 'object' || Array.isArray(pack))
    return { ok: false, field: '$', reason: '增量包必须是 JSON 对象' };
  if (pack.requires !== undefined) {
    if (!Array.isArray(pack.requires) || pack.requires.some((x) => typeof x !== 'string' || !x.trim()))
      return { ok: false, field: 'requires', reason: 'requires 必须是字符串数组' };
  }
  const hasCats = pack.categories !== undefined;
  const hasModes = pack.modes !== undefined;
  if (!hasCats && !hasModes)
    return { ok: false, field: 'categories', reason: '增量包缺少 categories 或 modes' };
  if (hasCats) {
    if (!Array.isArray(pack.categories) || pack.categories.length === 0)
      return { ok: false, field: 'categories', reason: '空题组不能作为增量（categories 为空数组）' };
    for (let i = 0; i < pack.categories.length; i++) {
      const c = pack.categories[i];
      const base = `categories[${i}]`;
      if (!c || typeof c !== 'object' || Array.isArray(c))
        return { ok: false, field: base, reason: '分类必须是对象' };
      if (typeof c.id !== 'string' || !c.id.trim())
        return { ok: false, field: base + '.id', reason: '分类缺少 id' };
      if (c.questions !== undefined) {
        if (!Array.isArray(c.questions))
          return { ok: false, field: base + '.questions', reason: 'questions 必须是数组' };
        if (c.questions.length === 0)
          return { ok: false, field: base + '.questions', reason: '空题组无效：questions 不能为空数组（如需删除请用显式 removedQuestionIds）' };
        const seen = new Set();
        for (let j = 0; j < c.questions.length; j++) {
          const q = c.questions[j];
          const qb = `${base}.questions[${j}]`;
          if (!q || typeof q !== 'object' || Array.isArray(q))
            return { ok: false, field: qb, reason: '题目必须是对象' };
          if (typeof q.id !== 'string' || !q.id.trim())
            return { ok: false, field: qb + '.id', reason: '题目缺少稳定 ID' };
          if (seen.has(q.id.trim()))
            return { ok: false, field: qb + '.id', reason: '题目 ID 在包内重复：' + q.id };
          seen.add(q.id.trim());
          if (typeof q.text !== 'string' || !q.text.trim())
            return { ok: false, field: qb + '.text', reason: '题目缺少题干' };
        }
      }
      if (c.removedQuestionIds !== undefined) {
        if (!Array.isArray(c.removedQuestionIds) || c.removedQuestionIds.some((x) => typeof x !== 'string' || !x.trim()))
          return { ok: false, field: base + '.removedQuestionIds', reason: 'removedQuestionIds 必须是字符串数组' };
      }
      if (c.questions === undefined && c.removedQuestionIds === undefined)
        return { ok: false, field: base + '.questions', reason: '分类既无 questions 也无 removedQuestionIds' };
    }
  }
  if (hasModes) {
    if (!Array.isArray(pack.modes))
      return { ok: false, field: 'modes', reason: 'modes 必须是数组' };
    for (let i = 0; i < pack.modes.length; i++) {
      const m = pack.modes[i];
      if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id.trim())
        return { ok: false, field: `modes[${i}].id`, reason: '模式缺少 id' };
    }
  }
  return { ok: true };
}

function unmetRequiresOf(pack, merged, dataRoot) {
  const out = [];
  for (const raw of (Array.isArray(pack.requires) ? pack.requires : [])) {
    const s = str(raw);
    if (!s) continue;
    const mc = /^category:(.+)$/.exec(s);
    if (mc) { if (!merged.categories.some((c) => c.id === mc[1])) out.push(s); continue; }
    const mm = /^mode:(.+)$/.exec(s);
    if (mm) { if (!merged.modes.some((x) => x.id === mm[1])) out.push(s); continue; }
    const ml = /^material:(.+)$/.exec(s);
    if (ml) { if (!existsSync(join(materialsDirOf(dataRoot), ml[1] + '.json'))) out.push(s); continue; }
    out.push(s);
  }
  return out;
}

function quarantinePack(dataRoot, filePath, fileName) {
  try {
    const dir = join(interviewCacheDirOf(dataRoot), 'quarantine');
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dst = join(dir, `${stamp}-${fileName.replace(/[^A-Za-z0-9._-]/g, '_')}`);
    copyFileSync(filePath, dst);
    return dst;
  } catch { return ''; }
}

function recordDeletions(dataRoot, fileName, entries) {
  try {
    const dir = join(interviewCacheDirOf(dataRoot), 'deletions');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${Date.now()}-${fileName.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
    writeFileSync(p, JSON.stringify({ at: new Date().toISOString(), file: fileName, entries }, null, 2) + '\n', 'utf8');
    return p;
  } catch { return ''; }
}

function saveBankSnapshot(dataRoot, bank) {
  try {
    const p = join(interviewCacheDirOf(dataRoot), 'question-bank.last-good.json');
    const want = JSON.stringify(bank);
    let cur = '';
    try { cur = readFileSync(p, 'utf8'); } catch { /* 首次 */ }
    if (cur.trim() === want) return true;
    mkdirSync(dirname(p), { recursive: true });
    const tmp = p + '.tmp-' + process.pid;
    writeFileSync(tmp, want, 'utf8');
    try { renameSync(tmp, p); } catch { writeFileSync(p, want, 'utf8'); try { unlinkSync(tmp); } catch { /* ignore */ } }
    return true;
  } catch { return false; }
}

function normalizeQuestionForMerge(q, catId, i) {
  if (!q || typeof q !== 'object') return { id: `${str(catId)}-q${i + 1}`, text: str(q) };
  const id = str(q.id) || `${str(catId)}-q${i + 1}`;
  return { ...q, id };
}

/**
 * v20：正式库缺失/损坏 → 上次有效快照 → 占位（placeholder=true 明确标识）；
 * 增量包按题目稳定 ID 合并；空题组/半残包整包隔离并留副本；requires 缺依赖明确提示；
 * 整组替换需显式 replace:true 并记录增删差异；显式删除走 removedQuestionIds 并留可恢复记录。
 */
export function loadQuestionBank(dataRoot) {
  const officialPath = join(interviewRootOf(dataRoot), 'question-bank.json');
  const snapPath = join(interviewCacheDirOf(dataRoot), 'question-bank.last-good.json');
  const placeholderPath = join(EXT_DIR, 'interview', 'question-bank.placeholder.json');
  let base = null, source = '', warning = '';
  let offExists = false, offOk = false, offData = null;
  try { offExists = existsSync(officialPath); } catch { /* ignore */ }
  if (offExists) {
    try { offData = JSON.parse(readFileSync(officialPath, 'utf8')); offOk = true; } catch { offOk = false; }
  }
  if (offOk && validBank(offData)) {
    base = offData; source = 'secrets'; warning = '';
    saveBankSnapshot(dataRoot, offData);
  } else {
    const why = !offExists ? '正式题库缺失' : (!offOk ? '正式题库 JSON 解析失败' : (offData && typeof offData === 'object' && Object.keys(offData).length === 0 ? '正式题库为空对象' : '正式题库格式不合法或为空题库'));
    const snap = readJson(snapPath, null);
    if (validBank(snap)) {
      base = snap; source = 'snapshot'; warning = `${why}，已使用上次有效快照`;
    } else {
      const ph = readJson(placeholderPath, null);
      if (validBank(ph)) {
        base = ph; source = 'placeholder'; warning = `${why}，正在使用占位题库（非正式数据）`;
      } else {
        base = null; source = 'missing'; warning = `${why}，且无可用快照或占位题库`;
      }
    }
  }
  const merged = base
    ? {
      ...base,
      categories: (base.categories || []).map((c) => ({ ...c, questions: (Array.isArray(c.questions) ? c.questions : []).map((q, i) => normalizeQuestionForMerge(q, c.id, i)) })),
      modes: Array.isArray(base.modes) ? base.modes.map((m) => ({ ...m })) : [],
    }
    : { categories: [], modes: [], rules: [] };
  if (!Array.isArray(merged.modes)) merged.modes = [];
  if (!Array.isArray(merged.rules)) merged.rules = [];

  // 补充题库：<dataRoot>/data/interview-bank/*.json，按文件名排序合并。
  const dir = join(str(dataRoot) || DATA_ROOT_FALLBACK, 'data', 'interview-bank');
  let names = [];
  try { names = existsSync(dir) ? readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json')).sort() : []; } catch { names = []; }
  const diagnostics = [];
  const warnings = [];
  let extrasApplied = 0;
  for (const n of names) {
    const fp = join(dir, n);
    let pack = null, parsed = true;
    try { pack = JSON.parse(readFileSync(fp, 'utf8')); } catch { parsed = false; }
    if (!parsed) {
      const q = quarantinePack(dataRoot, fp, n);
      diagnostics.push({ file: n, ok: false, field: '$', reason: 'JSON 解析失败', ...(q ? { quarantine: q } : {}) });
      warnings.push(`增量 ${n} 已隔离：JSON 解析失败`);
      continue;
    }
    const v = validateBankPack(pack);
    if (!v.ok) {
      const q = quarantinePack(dataRoot, fp, n);
      diagnostics.push({ file: n, ok: false, field: v.field, reason: v.reason, ...(q ? { quarantine: q } : {}) });
      warnings.push(`增量 ${n} 已隔离：${v.reason}（${v.field}）`);
      continue;
    }
    const unmet = unmetRequiresOf(pack, merged, dataRoot);
    if (unmet.length) {
      diagnostics.push({ file: n, ok: false, field: 'requires', reason: '缺少依赖：' + unmet.join(', ') });
      warnings.push(`增量 ${n} 未加载：缺少依赖 ${unmet.join(', ')}`);
      continue;
    }
    for (const c of (Array.isArray(pack.categories) ? pack.categories : [])) {
      const incoming = (Array.isArray(c.questions) ? c.questions : []).map((q) => ({ ...q, id: str(q.id) }));
      const idx = merged.categories.findIndex((x) => x.id === c.id);
      const existing = idx >= 0 ? merged.categories[idx] : null;
      const beforeIds = existing ? existing.questions.map((q) => str(q.id)) : [];
      const meta = { ...c };
      delete meta.questions; delete meta.removedQuestionIds; delete meta.replace;
      let nextCat;
      if (c.replace === true) {
        nextCat = { ...(existing || {}), ...meta, questions: incoming.map((q) => ({ ...q })) };
        const afterIds = incoming.map((q) => q.id);
        diagnostics.push({
          file: n, ok: true, action: 'replace', categoryId: c.id,
          diff: { added: afterIds.filter((id) => !beforeIds.includes(id)), removed: beforeIds.filter((id) => !afterIds.includes(id)) },
        });
      } else {
        const list = existing ? existing.questions.map((q) => ({ ...q })) : [];
        for (const q of incoming) {
          const qi = list.findIndex((x) => str(x.id) === q.id);
          if (qi >= 0) list[qi] = { ...list[qi], ...q }; else list.push({ ...q });
        }
        nextCat = { ...(existing || {}), ...meta, questions: list };
        if (incoming.length) {
          diagnostics.push({
            file: n, ok: true, action: 'merge', categoryId: c.id,
            diff: { added: incoming.filter((q) => !beforeIds.includes(q.id)).map((q) => q.id), updated: incoming.filter((q) => beforeIds.includes(q.id)).map((q) => q.id) },
          });
        }
      }
      const rm = Array.isArray(c.removedQuestionIds) ? c.removedQuestionIds.map(str).filter(Boolean) : [];
      if (rm.length) {
        const removedQs = [];
        nextCat.questions = (nextCat.questions || []).filter((q) => { const hit = rm.includes(str(q.id)); if (hit) removedQs.push(q); return !hit; });
        if (removedQs.length) {
          const rec = recordDeletions(dataRoot, n, [{ categoryId: c.id, removed: removedQs }]);
          diagnostics.push({ file: n, ok: true, action: 'remove', categoryId: c.id, removed: removedQs.map((q) => q.id), ...(rec ? { record: rec } : {}) });
        } else {
          diagnostics.push({ file: n, ok: true, action: 'remove', categoryId: c.id, removed: [], note: '指定题目不存在' });
        }
      }
      if (idx >= 0) merged.categories[idx] = nextCat;
      else if ((nextCat.questions || []).length) merged.categories.push(nextCat);
    }
    for (const m of (Array.isArray(pack.modes) ? pack.modes : [])) {
      const id = str(m.id);
      const mi = merged.modes.findIndex((x) => str(x.id) === id);
      diagnostics.push({ file: n, ok: true, action: mi >= 0 ? 'mode-override' : 'mode-add', modeId: id });
      if (mi >= 0) merged.modes[mi] = { ...m }; else merged.modes.push({ ...m });
    }
    extrasApplied += 1;
  }
  const finalWarning = [warning, ...warnings].filter(Boolean).join('；');
  if (!merged.categories.length) {
    return { data: { categories: [], rules: [] }, source: base ? source : 'invalid', path: officialPath, warning: finalWarning || '题库为空且无可用增量', extras: extrasApplied, diagnostics, placeholder: source === 'placeholder' };
  }
  return { data: merged, source, path: officialPath, warning: finalWarning, extras: extrasApplied, diagnostics, placeholder: source === 'placeholder' };
}

export function loadRubric(dataRoot, fileName = 'rubric.json') {
  const name = str(fileName) || 'rubric.json';
  let r;
  if (name === 'rubric.json') {
    r = loadContract(dataRoot, name, 'rubric.placeholder.json');
  } else {
    const official = join(interviewRootOf(dataRoot), name);
    const j = readJson(official, null);
    r = j && typeof j === 'object'
      ? { data: j, source: 'secrets', path: official, warning: '' }
      : { data: null, source: 'missing', path: official, warning: `模式所需的评分表 ${name} 不存在` };
  }
  if (!validRubric(r.data)) {
    return { data: { dimensions: [], levels: [] }, source: r.source === 'missing' ? 'missing' : 'invalid', path: r.path, warning: r.source === 'missing' ? r.warning : `评分表格式不合法（需要 dimensions[].keywords[]）` };
  }
  return r;
}

/** 模式清单：题库里的 modes 优先；缺失时退回单一教师模式。 */
export function loadModes(dataRoot) {
  const bank = loadQuestionBank(dataRoot);
  const raw = Array.isArray(bank.data && bank.data.modes) ? bank.data.modes : [];
  const list = raw.filter((m) => m && typeof m.id === 'string').map((m) => ({
    id: str(m.id),
    label: str(m.label) || str(m.id),
    short: str(m.short) || str(m.label) || str(m.id),
    tagline: str(m.tagline),
    description: str(m.description),
    categoryIds: Array.isArray(m.categoryIds) ? m.categoryIds.map(str).filter(Boolean) : [],
    rubricFile: str(m.rubricFile) || 'rubric.json',
    feedback: str(m.feedback) === 'verdict' ? 'verdict' : 'score',
    questionsPerCategory: num(m.questionsPerCategory, 1),
    itemCount: num(m.itemCount, 0),
    maxFollowups: num(m.maxFollowups, 2),
    codeInput: m.codeInput === true,
    rules: Array.isArray(m.rules) ? m.rules.map(str).filter(Boolean) : [],
  }));
  return list.length ? list : [{ ...DEFAULT_MODE }];
}

/**
 * 按 id 取模式。
 * 老写法：查不到就静默退回 modes[0] —— 用户发 `/面试 面试`（打错的模式名）会被
 * 悄悄当成"教师面试"，他以为换了个科目，其实没换。现在给了 id 就必须真存在。
 * 不传 id 才用默认模式（第一条）。2026-12-24 修。
 */
export function modeOf(dataRoot, id) {
  const modes = loadModes(dataRoot);
  const want = str(id);
  if (!want) return modes[0];
  const hit = modes.find((m) => m.id === want);
  if (hit) return hit;
  const names = modes.map((m) => m.id).filter(Boolean).join(' / ');
  const err = new Error(`没有「${want}」这个模式。可选：${names || '（暂无）'}`);
  err.code = 'MODE_NOT_FOUND';
  err.known = modes.map((m) => m.id).filter(Boolean);
  throw err;
}

export function loadTemplates(dataRoot) {
  const r = loadContract(dataRoot, 'templates.json', 'templates.json');
  return r.data || {};
}

// ── 问答式资料包 ────────────────────────────────────────────────────────
// 资料放 secrets/interview/materials/<id>.json：
//   { id, title, source, text, items:[{ id, topic, text, keywords, avoid,
//     answer, correction, supplement, sourceQuote }] }
// 硬约束：每条题目的 sourceQuote 必须能在 text 里原文找到，找不到就丢弃，
// 保证「不编资料里没有的东西」。
const normText = (v) => String(v || '').replace(/\s+/g, '');

function materialsDirOf(dataRoot) {
  return join(interviewRootOf(dataRoot), 'materials');
}

/**
 * v20：资料题项统一校验（列表/详情/练习/复盘共用同一索引）。
 * 可用题最低条件：稳定题目 ID（资料内唯一）、题干、答案、引用能在原文定位；
 * 缺任意一项进入 dropped 并记原因，questionCount == items.length == 实际可出题数。
 */
function validateMaterialDoc(raw, file) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fileBase = file.replace(/\.json$/i, '');
  const baseId = str(raw.id) || fileBase;
  const text = str(raw.text);
  const title = str(raw.title) || baseId;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const seen = new Set();
  const items = [];
  const dropped = [];
  const normSource = normText(text);
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    const reasons = [];
    const iid = str(it && it.id);
    if (!iid) reasons.push('缺少题目 ID');
    else if (seen.has(iid)) reasons.push('题目 ID 重复');
    if (!it || typeof it !== 'object' || !str(it.text)) reasons.push('缺少题干');
    if (!it || typeof it !== 'object' || !str(it.answer)) reasons.push('缺少答案');
    const quote = str(it && it.sourceQuote);
    if (!quote) reasons.push('缺少引用');
    else if (!normSource.includes(normText(quote))) reasons.push('引用无法在原文定位');
    if (it && it.page !== undefined && it.page !== null && it.page !== '') {
      const pg = String(it.page).trim();
      if (!/^[0-9]{1,6}(?:\s*[-–~至]\s*[0-9]{1,6})?$/.test(pg)) reasons.push('页码格式非法');
    }
    if (reasons.length) { dropped.push({ index: i, id: iid, reasons }); continue; }
    seen.add(iid);
    items.push({
      ...it,
      id: iid,
      topic: str(it.topic),
      text: str(it.text),
      answer: str(it.answer),
      keywords: Array.isArray(it.keywords) ? it.keywords : [],
      avoid: Array.isArray(it.avoid) ? it.avoid : [],
      sourceQuote: quote,
      correction: str(it.correction),
      supplement: str(it.supplement),
    });
  }
  const sig = createHash('sha1').update(JSON.stringify({ title, source: str(raw.source), text, items: items.map((x) => [x.id, x.text, x.answer, x.sourceQuote]) })).digest('hex');
  return { baseId, file, fileBase, title, source: str(raw.source), text, items, total: rawItems.length, dropped, sig };
}

function materialReasonOf(doc) {
  if (!doc) return '资料不可读';
  if (!doc.items.length) {
    if (!doc.total) return '资料里没有题目';
    const first = doc.dropped[0];
    return `共 ${doc.total} 题，0 题通过校验` + (first ? `（示例：第 ${first.index + 1} 题 ${first.reasons.join('、')}）` : '');
  }
  return doc.dropped.length ? `共 ${doc.total} 题，${doc.dropped.length} 题未通过校验` : '';
}

function sanitizeFileBase(s) {
  return String(s || 'file').replace(/[^A-Za-z0-9_-]/g, '_') || 'file';
}

function buildMaterialIndex(dataRoot) {
  const dir = materialsDirOf(dataRoot);
  let names = [];
  try { names = existsSync(dir) ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort() : []; } catch { names = []; }
  const docs = [];
  const diagnostics = [];
  for (const f of names) {
    const raw = readJson(join(dir, f), null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      diagnostics.push({ file: f, ok: false, reason: 'JSON 损坏或不是对象' });
      continue;
    }
    const doc = validateMaterialDoc(raw, f);
    if (doc) docs.push(doc);
  }
  const groups = new Map();
  for (const d of docs) {
    const arr = groups.get(d.baseId) || [];
    arr.push(d);
    groups.set(d.baseId, arr);
  }
  const entries = [];
  const keys = new Map(); // key -> {doc, key} | {ambiguous:true, baseId, candidates}
  for (const [baseId, group] of groups) {
    const sigs = new Set(group.map((d) => d.sig));
    if (group.length === 1 || sigs.size === 1) {
      const d = group[0];
      entries.push({
        id: baseId, baseId, title: d.title, source: d.source, file: d.file,
        files: group.map((g) => g.file), conflict: false,
        questionCount: d.items.length, total: d.total, usable: d.items.length > 0,
        ...(d.items.length ? {} : { reason: materialReasonOf(d) }),
      });
      keys.set(baseId, { doc: d, key: baseId });
    } else {
      const candidates = [];
      for (const d of group) {
        const key = `${baseId}@${sanitizeFileBase(d.fileBase)}`;
        candidates.push(key);
        entries.push({
          id: key, baseId, title: d.title, source: d.source, file: d.file,
          files: group.map((g) => g.file), conflict: true,
          questionCount: d.items.length, total: d.total, usable: d.items.length > 0,
          ...(d.items.length ? {} : { reason: materialReasonOf(d) }),
        });
        keys.set(key, { doc: d, key });
      }
      keys.set('!' + baseId, { ambiguous: true, baseId, candidates });
    }
  }
  return { dir, entries, keys, diagnostics };
}

export function loadMaterials(dataRoot) {
  const idx = buildMaterialIndex(dataRoot);
  return idx.entries.slice().sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh') || String(a.id).localeCompare(String(b.id)));
}

/** 统一解析资料选择：显式 key / 无歧义 id → 可用资料；歧义/失效/无可用题 → 可恢复错误，绝不按遍历顺序猜。 */
export function resolveMaterial(dataRoot, id) {
  const want = str(id);
  const idx = buildMaterialIndex(dataRoot);
  const usableKeys = idx.entries.filter((e) => e.usable).map((e) => e.id);
  if (!want) return { ok: false, code: 'MATERIAL_NOT_FOUND', message: '未指定资料', candidates: usableKeys };
  const amb = idx.keys.get('!' + want);
  if (amb && amb.ambiguous) {
    return { ok: false, code: 'MATERIAL_CONFLICT', message: `资料「${want}」存在多份不同来源：${amb.candidates.join(' / ')}，请明确选择来源`, candidates: amb.candidates };
  }
  const hit = idx.keys.get(want);
  if (!hit) {
    return { ok: false, code: 'MATERIAL_NOT_FOUND', message: `没有「${want}」这份资料。可用：${usableKeys.join(' / ') || '（暂无）'}`, candidates: usableKeys };
  }
  const doc = hit.doc;
  if (!doc.items.length) {
    return { ok: false, code: 'MATERIAL_UNUSABLE', message: `资料「${doc.title}」没有可用题（${materialReasonOf(doc)}）`, candidates: usableKeys };
  }
  return {
    ok: true, key: hit.key,
    material: {
      id: hit.key, title: doc.title, source: doc.source, text: doc.text,
      file: doc.file, baseId: doc.baseId,
      items: doc.items.map((it) => ({ ...it, source: `${doc.title}${it.topic ? ` · ${it.topic}` : ''}` })),
    },
  };
}

export function loadMaterial(dataRoot, id) {
  const r = resolveMaterial(dataRoot, id);
  return r.ok ? r.material : null;
}

// ── 评分（纯函数，不调模型）────────────────────────────────────────────
// 2026-11-08 改口径：以 rubric 锚点条件为准，不再按“说了几个词”给分。
//   ① 评分规则写在 rubric.dimensions[].scoring（checks 检查项 + gates 档位条件 + minChars 字数门槛），
//      core 只做通用求值，锚点改动不需要改代码；
//   ② 关键词只作为检查项里的信号之一，覆盖不再单独占 45 分；
//   ③ 3 档必须同时有分层和具体例子，长度够但没例子最多 2 档；
//   ④ 学科关键错误命中即 0（一票否决先判）。
//   没有 scoring 的评分表（占位文件）仍走旧的关键词公式，保证回落可用。
const LEGACY_STRUCTURE_RE = /(首先|其次|然后|接下来|最后|第一|第二|第三|因为|所以|例如|比如|如果|那么|一是|二是)/;

function compilePatterns(list) {
  return (Array.isArray(list) ? list : [])
    .map((p) => { try { return new RegExp(String(p)); } catch { return null; } })
    .filter(Boolean);
}

/** 按锚点检查项求档位：返回 { level(0–3), score(0–100), gaps(离上一档还缺什么) } */
function evalAnchorScoring(dim, t) {
  const sc = dim && dim.scoring;
  if (!sc || !Array.isArray(sc.checks) || sc.checks.length === 0) return null;

  const passed = {};
  const labelOf = {};
  for (const c of sc.checks) {
    if (!c || typeof c.id !== 'string') continue;
    const pats = compilePatterns(c.patterns);
    const need = Math.max(1, num(c.need, 1));
    let hits = 0;
    if (c.count) {
      for (const re of pats) {
        const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
        const m = t.match(g);
        if (m) hits += m.length;
      }
    } else {
      hits = pats.filter((re) => re.test(t)).length;
    }
    passed[c.id] = hits >= need;
    labelOf[c.id] = str(c.label) || c.id;
  }

  const minChars = sc.minChars || {};
  let level = 0;
  for (const lv of [3, 2, 1]) {
    const gates = Array.isArray(sc.gates && sc.gates[lv]) ? sc.gates[lv] : [];
    if (t.length < num(minChars[lv], 0)) continue;
    // 2/3 档必须有明确条件；空条件不许白给高档（1 档允许作为“答了但没做到”的兜底档）
    if (gates.length === 0 && lv > 1) continue;
    if (gates.every((id) => passed[id] === true)) { level = lv; break; }
  }

  const gaps = [];
  const next = level + 1;
  if (next <= 3) {
    const gates = Array.isArray(sc.gates && sc.gates[next]) ? sc.gates[next] : [];
    for (const id of gates) {
      if (passed[id] !== true && labelOf[id] && !gaps.includes(labelOf[id])) gaps.push(labelOf[id]);
    }
  }
  return { level, score: Math.round((level * 100) / 3), gaps: gaps.slice(0, 4) };
}

/** 把一段回答按某个 rubric 维度打分（锚点档位制；无 scoring 时回落旧公式）。 */
export function scoreText(rubric, dimensionId, text) {
  const t = str(text);
  const dim = (rubric.dimensions || []).find((d) => d.id === dimensionId) || { keywords: [] };
  const keywords = Array.isArray(dim.keywords) ? dim.keywords : [];
  const hit = keywords.filter((k) => t.includes(k));
  const missing = keywords.filter((k) => !hit.includes(k)).slice(0, 4);

  // 一票否决先判：学科关键错误命中即 0（引用/纠正常见误解的说法不算命中，靠 guard 排除）
  const keyErr = (Array.isArray(dim.keyErrorPatterns) ? dim.keyErrorPatterns : [])
    .find((p) => {
      const re = compilePatterns([p && p.pattern])[0];
      if (!re) return false;
      const m = re.exec(t);
      if (!m) return false;
      if (p.guard) {
        const from = Math.max(0, m.index - 14);
        const to = Math.min(t.length, m.index + m[0].length + 14);
        const g = compilePatterns([p.guard])[0];
        if (g && g.test(t.slice(from, to))) return false;
      }
      return true;
    });

  let score = 0;
  let level = 0;
  let gaps = [];
  const anchored = evalAnchorScoring(dim, t);
  if (keyErr) {
    score = 0; level = 0;
    gaps = [`命中学科关键错误：${str(keyErr.label) || '关键概念错误'}`];
  } else if (anchored) {
    score = anchored.score;
    level = anchored.level;
    gaps = anchored.gaps;
  } else {
    const denom = Math.max(1, Math.min(4, keywords.length));
    score = 25 + Math.min(1, hit.length / denom) * 45
      + (LEGACY_STRUCTURE_RE.test(t) ? 1 : 0.35) * 15
      + Math.min(1, t.length / 100) * 15;
    if (t.length < 15) score = Math.min(score, 45);
  }
  if (!t) { score = 0; level = 0; }
  return { score: clamp(Math.round(score), 0, 100), level, gaps, hits: hit, missing };
}

/** 问答式判定：只判对错 + 给依据出处，不评分、不调模型。 */
export function judgeQuiz(item, text) {
  const t = str(text);
  const keywords = Array.isArray(item && item.keywords) ? item.keywords : [];
  const avoid = compilePatterns(item && item.avoid);
  const hit = keywords.filter((p) => compilePatterns([p]).some((re) => re.test(t)));
  const need = Math.max(1, Math.ceil(keywords.length * 0.6));
  const bad = avoid.find((re) => re.test(t));
  const correct = !!t && !bad && hit.length >= need;
  return {
    correct,
    verdict: correct ? '对' : '错',
    hit: hit.length,
    need,
    matched: hit,
    wrong: bad ? String(bad) : '',
    feedback: correct
      ? (str(item && item.supplement) || `答对了。${str(item && item.answer)}`)
      : (str(item && item.correction) || `不对。${str(item && item.answer)}`),
    reference: str(item && item.answer),
    source: str(item && item.source),
  };
}

// ── 会话读写 ────────────────────────────────────────────────────────────
/** 「不留会话日志」时靠内存撑住状态机（进程重启即丢，符合“不保留”的语义）。 */
const MEM_SESSIONS = new Map();
// 内存缓存也必须按数据根隔离：只按 sid 存的话，另一个账号/数据根拿到同一个 sid
// 就能读到上一根（别人的）会话内容。
function memKey(dataRoot, sid) {
  return resolveRootKey(dataRoot) + '\u0000' + String(sid || '');
}
const ROOT_KEY_CACHE = new Map();
function resolveRootKey(dataRoot) {
  const raw = str(dataRoot) || '.';
  const hit = ROOT_KEY_CACHE.get(raw);
  if (hit) return hit;
  let key = raw;
  try { key = resolve(raw); } catch { /* 非法路径就按原样当键 */ }
  if (ROOT_KEY_CACHE.size > 200) ROOT_KEY_CACHE.clear();
  ROOT_KEY_CACHE.set(raw, key);
  return key;
}

function sessionFile(dataRoot, sid) {
  return join(sessionDirOf(dataRoot, sid), 'session.json');
}

export function saveSession(dataRoot, s) {
  s.updatedAt = nowIso();
  const k = memKey(dataRoot, s.sid);
  MEM_SESSIONS.set(k, s);
  if (MEM_SESSIONS.size > 40) {
    const oldest = MEM_SESSIONS.keys().next().value;
    MEM_SESSIONS.delete(oldest);
  }
  // keepSession=false：状态只在内存里，磁盘上不留 session.json
  if (s.policy && s.policy.keepSession === false) {
    try { unlinkSync(sessionFile(dataRoot, s.sid)); } catch { /* 本来就没有 */ }
    return s;
  }
  const dir = sessionDirOf(dataRoot, s.sid);
  mkdirSync(dir, { recursive: true });
  // 会话 id 本身是随机 128bit，落盘文件名固定 session.json，避免路径注入
  writeJsonAtomic(join(dir, 'session.json'), s);
  return s;
}

export function loadSession(dataRoot, sid) {
  if (!SID_RE.test(String(sid || ''))) return null;
  const mem = MEM_SESSIONS.get(memKey(dataRoot, sid));
  if (mem && mem.sid === sid) return mem;
  const j = readJson(sessionFile(dataRoot, sid), null);
  return j && j.sid === sid ? j : null;
}

// ── 视频/音频输入（服务端只收文件与转写结果，不假设本机有摄像头）──────────
const MEDIA_ID_RE = /^[a-f0-9]{16,40}$/;

export function mediaDirOf(dataRoot, sid) {
  return join(sessionDirOf(dataRoot, sid), 'media');
}

/** 上传成功后登记一份媒体元数据：{uploadId,kind,mime,bytes,durationSec,analyze,transcript,frames,visionNote} */
export function recordMedia(dataRoot, sid, meta) {
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  if (!meta || !MEDIA_ID_RE.test(String(meta.uploadId || ''))) throw new Error('媒体 id 不合法');
  // 单场总容量上限，避免一次会话塞爆磁盘
  const cap = num(s.cfg && s.cfg.video && s.cfg.video.maxSessionBytes, 120 * 1024 * 1024);
  const used = (s.media || []).filter((m) => m && m.uploadId !== str(meta.uploadId))
    .reduce((n, m) => n + num(m && m.bytes, 0), 0);
  if (used + num(meta.bytes, 0) > cap) throw new Error('本场媒体总量已超上限');
  s.media = Array.isArray(s.media) ? s.media : [];
  const clean = {
    uploadId: str(meta.uploadId),
    kind: str(meta.kind) === 'audio' ? 'audio' : 'video',
    mime: str(meta.mime),
    bytes: num(meta.bytes, 0),
    durationSec: num(meta.durationSec, 0),
    analyze: str(meta.analyze) === 'frames' ? 'frames' : 'transcript',
    transcript: str(meta.transcript).slice(0, MAX_ANSWER_CHARS * 4),
    frames: Array.isArray(meta.frames) ? meta.frames.map(str).filter(Boolean).slice(0, 8) : [],
    visionNote: str(meta.visionNote).slice(0, 600),
    createdAt: nowIso(),
  };
  s.media = s.media.filter((m) => m && m.uploadId !== clean.uploadId).concat([clean]);
  saveSession(dataRoot, s);
  return clean;
}

export function getMedia(dataRoot, sid, uploadId) {
  if (!MEDIA_ID_RE.test(String(uploadId || ''))) return null;
  return readJson(join(mediaDirOf(dataRoot, sid), `${uploadId}.json`), null);
}

/** 只删原始视频/音频与抽帧，保留元数据；隐私开关「不留视频」时用。 */
function purgeMediaPayloads(dataRoot, sid) {
  const dir = mediaDirOf(dataRoot, sid);
  let names = [];
  try { names = existsSync(dir) ? readdirSync(dir) : []; } catch { names = []; }
  for (const n of names) {
    if (/\.json$/.test(n)) continue;
    try { unlinkSync(join(dir, n)); } catch { /* ignore */ }
  }
  removeDir(join(dir, 'frames'));
}

/** 把 media/<uploadId>.json 里的转写正文/帧清单也抹掉，避免只清了 session.json。 */
function redactMediaFiles(dataRoot, sid, opts = {}) {
  const dir = mediaDirOf(dataRoot, sid);
  let names = [];
  try { names = existsSync(dir) ? readdirSync(dir) : []; } catch { names = []; }
  for (const n of names) {
    if (!MEDIA_ID_RE.test(n.replace(/\.json$/, '')) || !/\.json$/.test(n)) continue;
    const p = join(dir, n);
    const m = readJson(p, null);
    if (!m) continue;
    if (opts.transcript) { m.transcript = ''; m.transcriptRedacted = true; }
    if (opts.frames) { m.frames = []; m.discarded = true; }
    try { writeFileSync(p, JSON.stringify(m, null, 2), 'utf8'); } catch { /* ignore */ }
  }
}

export function listSessions(dataRoot, limit = 10) {
  const root = join(interviewRootOf(dataRoot), 'sessions');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SID_RE.test(d.name))
      .map((d) => {
        const j = readJson(join(root, d.name, 'session.json'), null);
        return j ? { sid: j.sid, createdAt: j.createdAt, updatedAt: j.updatedAt, stage: j.stage, overall: j.review ? j.review.overall : null } : null;
      })
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, limit);
  } catch { return []; }
}

// ── 公开状态（给页面用）────────────────────────────────────────────────
function currentQuestion(s) {
  const q = s.queue && s.queue[s.qi];
  if (!q) return null;
  return { index: s.qi + 1, total: s.queue.length, qid: q.qid, category: q.categoryName, text: q.text };
}

function lastInterviewerSay(s) {
  for (let i = (s.turns || []).length - 1; i >= 0; i -= 1) {
    if (s.turns[i].role === 'interviewer') return s.turns[i].text;
  }
  return '';
}

export function publicState(s, extra = {}) {
  const q = currentQuestion(s);
  const say = extra.say != null ? extra.say : lastInterviewerSay(s);
  return {
    ok: true,
    sid: s.sid,
    answerTurn: s.answerTurn || '',
    stage: s.stage,
    question: (s.stage === 'asking' || s.stage === 'followup') ? q : null,
    say,
    // speak 是给 TTS 的短版（规则列表不上语音，避免开场念太久）
    speak: extra.speak != null ? extra.speak : say,
    review: s.review || null,
    followupDepth: s.followupDepth || 0,
    maxFollowups: s.cfg ? s.cfg.maxFollowups : 2,
    mode: s.mode || { id: 'teacher', label: '考研复试 / 教资面试', short: '教师面试', feedback: 'score', codeInput: false },
    material: s.material || null,
    policy: s.policy || {},
    // 媒体只回元数据（不含转写正文），正文在回答里；页面上传成功后另行拿到
    media: (s.media || []).map((m) => ({
      uploadId: m.uploadId, kind: m.kind, bytes: m.bytes, durationSec: m.durationSec,
      analyze: m.analyze, frames: (m.frames || []).length, hasTranscript: !!str(m.transcript),
    })),
    video: s.cfg && s.cfg.video
      ? {
        enabled: s.cfg.video.enabled !== false,
        chunkBytes: num(s.cfg.video.chunkBytes, 2 * 1024 * 1024),
        maxBytes: num(s.cfg.video.maxBytes, 48 * 1024 * 1024),
        maxSeconds: num(s.cfg.video.maxSeconds, 120),
        maxFrames: num(s.cfg.video.maxFrames, 4),
        analyze: str(s.cfg.video.analyze) === 'frames' ? 'frames' : 'transcript',
      }
      : null,
    ttsEnabled: s.ttsEnabled !== false,
    recordAnswers: s.recordAnswers !== false,
    // 生效模型要回给前端：页面以前只能读 s.cfg.model，切完模型界面根本拿不到确认。
    //   route 是这一场实际会用的路由（模板模式代表不调用模型）。
    model: {
      id: str(s.cfg && s.cfg.model) || '',
      route: str(s.modelRoute) || (str(s.cfg && s.cfg.model) ? str(s.cfg.model) : 'template'),
      source: str(s.modelSource) || (str(s.cfg && s.cfg.model) ? 'session' : 'template'),
    },
    metrics: s.metrics || {},
    warning: extra.warning || '',
    ...extra,
  };
}

function pushHistory(s) {
  s.history = s.history || [];
  s.history.push({
    stage: s.stage, qi: s.qi, followupDepth: s.followupDepth,
    turnsLen: (s.turns || []).length,
    answers: JSON.parse(JSON.stringify(s.answers || [])),
    summary: s.summary || '',
    metrics: { ...(s.metrics || {}) },
  });
  if (s.history.length > MAX_HISTORY) s.history = s.history.slice(-MAX_HISTORY);
}

function popHistory(s) {
  if (!s.history || s.history.length === 0) return false;
  const h = s.history.pop();
  s.stage = h.stage; s.qi = h.qi; s.followupDepth = h.followupDepth;
  s.turns = (s.turns || []).slice(0, h.turnsLen);
  s.answers = h.answers;
  s.summary = h.summary;
  s.metrics = h.metrics;
  s.review = null;
  return true;
}

function addTurn(s, role, text) {
  s.turns = Array.isArray(s.turns) ? s.turns : [];
  s.turns.push({ role, text: str(text).slice(0, MAX_ANSWER_CHARS), at: nowIso() });
  // 只保留最近 80 轮作记录；模型永远看不到整段 turns
  if (s.turns.length > 80) s.turns = s.turns.slice(-80);
}

/** 滚动摘要：确定性拼接，不调模型。超过上限就从头丢最旧的。 */
function appendSummary(s, line) {
  const cap = num(s.cfg && s.cfg.summaryChars, 480);
  const next = (s.summary ? s.summary + '\n' : '') + str(line);
  if (next.length <= cap) { s.summary = next; return; }
  const lines = next.split('\n');
  while (lines.length > 1 && lines.join('\n').length > cap) lines.shift();
  s.summary = lines.join('\n').slice(-cap);
}

function estTokens(chars) { return Math.ceil(Math.max(0, chars) / 1.6); }

/** 记账：优先用 Ollama 回传的真实 token（prompt_eval_count / eval_count），拿不到才按字数估算。 */
function noteModelCall(s, promptChars, completionChars, ok, usage) {
  s.metrics = s.metrics || { modelCalls: 0, modelFailures: 0, promptTokens: 0, completionTokens: 0, ttsCalls: 0 };
  s.metrics.modelCalls += 1;
  if (!ok) s.metrics.modelFailures += 1;
  const up = num(usage && usage.promptTokens, 0);
  const uc = num(usage && usage.completionTokens, 0);
  if (up || uc) {
    s.metrics.promptTokens += up;
    s.metrics.completionTokens += uc;
    if (!s.metrics.tokenSource) s.metrics.tokenSource = 'ollama';
  } else {
    s.metrics.promptTokens += estTokens(promptChars);
    s.metrics.completionTokens += estTokens(completionChars);
    s.metrics.tokenSource = s.metrics.tokenSource === 'ollama' ? 'mixed' : 'estimate';
  }
}

/** 让模型说一句短话；失败 / 超时 / 超字数 → null（由调用方换模板句）。 */
async function modelLine(dataRoot, s, { system, user, maxTokens, charLimit, kind }) {
  const cfg = s.cfg || {};
  const limits=guard?.budget || {small:availableParallelism()<=2 || totalmem()<=2.5*2**30,turns:1};
  const load=guard?.loadState() || {active:0};
  if (!modelSlotAvailable(limits,load,studioLoad.models)) {
    s.metrics ??= {};
    s.metrics.templateByLoad=(s.metrics.templateByLoad||0)+1;
    return null;
  }
  const promptChars = str(system).length + str(user).length;
  const llmCfg = loadLlmConfig(str(dataRoot) || s.dataRoot);
  let r = null;
  studioLoad.models++;
  try {
    r = await chat({
      messages: [
        { role: 'system', content: str(system) },
        { role: 'user', content: str(user) },
      ],
      cfg: llmCfg,
      model: cfg.model || undefined,
      maxTokens: clamp(num(maxTokens, 70), 8, 200),
      timeoutMs: clamp(num(cfg.modelTimeoutMs, 20000), 3000, 120000),
      temperature: 0.6,
    });
  } catch { r = null; }
  finally { studioLoad.models--; }
  const text = r && r.ok ? str(r.text) : '';
  const oneLine = text.replace(/[\r\n]+/g, ' ').replace(/^["'“”「」]+|["'“”「」]+$/g, '').trim();
  const over = oneLine.length > clamp(num(charLimit, 40), 8, 200);
  const ok = !!oneLine && !over;
  noteModelCall(s, promptChars, oneLine.length, ok, r && r.usage);
  if (!ok) return null;
  return oneLine;
}

// ── 题库转任务队列（按模式筛类别）──────────────────────────────────────
function modeCategories(bank, mode) {
  const cats = Array.isArray(bank.categories) ? bank.categories : [];
  const ids = Array.isArray(mode.categoryIds) ? mode.categoryIds : [];
  if (!ids.length) return cats;
  const picked = ids.map((id) => cats.find((c) => c && str(c.id) === id)).filter(Boolean);
  return picked.length ? picked : cats;
}

function queueItem(cat, q, i) {
  return {
    qid: str(q.id) || `${str(cat.id)}-${i + 1}`,
    categoryId: str(cat.id),
    categoryName: str(cat.name) || str(cat.id),
    text: str(q.text),
    probeHints: Array.isArray(q.probeHints) ? q.probeHints.map(str).filter(Boolean) : [],
    rubricDimension: str(cat.rubricDimension) || str(cat.id),
    // 问答式专用字段：参考答案、依据出处、关键词/反例、纠正与补充句
    keywords: Array.isArray(q.keywords) ? q.keywords : [],
    avoid: Array.isArray(q.avoid) ? q.avoid : [],
    answer: str(q.answer),
    source: str(q.source),
    sourceQuote: str(q.sourceQuote),
    topic: str(q.topic),
    // 单题走判定不评分（如复试口语）：在教师模式里也能用
    scored: q.scored !== false,
    correction: str(q.correction),
    supplement: str(q.supplement),
  };
}

function buildQueue(bank, mode, material) {
  // itemCount 语义：>0 才是"只要这么多题"；没写/写 0 一律取用全部可用题目。
  //   老写法 loadModes 把缺省撑成 0，这里 clamp(0,1,n) 又把它夹成 1 ——
  //   3 道题的题库只出了 1 题，而且看不出是配置少了字段。2026-12-24 修。
  const wantN = (total) => {
    const raw = num(mode.itemCount, 0);
    return raw > 0 ? clamp(raw, 1, Math.max(1, total)) : Math.max(1, total);
  };
  // 问答式优先用资料包：题目全部来自资料原文，只判对错+出处
  if (mode.feedback === 'verdict' && material && Array.isArray(material.items) && material.items.length) {
    const cat = { id: 'material', name: material.title, rubricDimension: 'quiz' };
    const items = material.items.map((q, i) => queueItem(cat, q, i));
    return items.slice(0, wantN(items.length));
  }
  const cats = modeCategories(bank, mode);
  const out = [];
  if (mode.feedback === 'verdict') {
    const all = [];
    for (const cat of cats) {
      for (const q of (cat.questions || [])) all.push(queueItem(cat, q, all.length));
    }
    return all.slice(0, wantN(all.length));
  }
  const perCat = clamp(num(mode.questionsPerCategory, 1), 1, 4);
  for (const cat of cats) {
    const n = clamp(perCat, 1, (cat.questions || []).length);
    for (let i = 0; i < n; i += 1) out.push(queueItem(cat, cat.questions[i], i));
  }
  return out;
}

// ── 开场 ────────────────────────────────────────────────────────────────
function normalizePolicy(base, patch) {
  const out = { ...(base || {}) };
  for (const k of ['keepSession', 'keepAudio', 'keepVideo', 'keepTranscript']) {
    if (patch && patch[k] !== undefined) out[k] = patch[k] !== false;
    else out[k] = out[k] !== false;
  }
  return out;
}

export function createSession(dataRoot, opts = {}) {
  const cfg = loadConfig(dataRoot);
  // 逐场模型覆盖（2026-12-24）：通话页可以临时指定用哪个模型跑这一场，
  // 只活在会话里，不动 secrets/interview/config.json 的全局配置。
  const wantModel = str(opts.model);
  if (wantModel) cfg.model = wantModel;
  const mode = modeOf(dataRoot, opts.mode);
  const bank = loadQuestionBank(dataRoot);
  const rubric = mode.feedback === 'verdict'
    ? { data: { dimensions: [], levels: [] }, source: 'none', warning: '' }
    : loadRubric(dataRoot, mode.rubricFile);
  const templates = loadTemplates(dataRoot);
  if (mode.feedback !== 'verdict' && !rubric.data.dimensions.length) throw new Error(rubric.warning || '评分表为空');

  // 问答式可以选一份资料包；显式选择的资料必须真实可用（不退回内置题库、不按遍历顺序猜）；
  // 只有未指定 materialId 时才允许用内置问答题库（v20）。
  let material = null;
  const wantMaterial = str(opts.materialId);
  if (mode.feedback === 'verdict' && wantMaterial) {
    const picked = resolveMaterial(dataRoot, wantMaterial);
    if (!picked.ok) {
      const err = new Error(picked.message);
      err.code = picked.code;
      err.known = picked.candidates || [];
      throw err;
    }
    material = picked.material;
  }
  if (!material && !bank.data.categories.length) throw new Error(bank.warning || '题库为空');
  const queue = buildQueue(bank.data, mode, material);
  if (!queue.length) throw new Error('题库里没有可用题目');
  cleanupSessions(dataRoot);

  const rules = mode.rules.length ? mode.rules : (Array.isArray(bank.data.rules) ? bank.data.rules.map(str).filter(Boolean) : []);
  const greeting = str(templates.modeGreeting && templates.modeGreeting[mode.id]) || str(templates.greeting) || '你好，我是今天的模拟面试官。';
  const ready = str(templates.readyPrompt) || '准备好了我们就开始。';
  const say = [
    greeting,
    str(templates.rulesIntro) || '规则我先说清楚：',
    ...rules.map((r) => `· ${r}`),
    ready,
  ].join('\n');
  // 语音只念开场 + 提示，规则留在屏幕上看，避免开场 TTS 太长
  const speak = `${greeting}${ready}`;

  const s = {
    sid: randomBytes(16).toString('hex'),
    createdAt: nowIso(),
    updatedAt: nowIso(),
    dataRoot: str(dataRoot),
    stage: 'opening',
    qi: 0,
    // 归属：谁开的这一场。共享数据根下，只有本人（同一账号）能结束/撤销别人的场次。
    // 两个来源并存（2026-12-25）：
    //   · 群聊侧：accountId / senderId（QQ 身份）
    //   · 网页侧：principal（本地面板的凭据主体，见 lib/interview-auth.mjs）
    // 以前只认前两个，网页开的场子 principal 被 str(undefined) 吞成空串，
    //   owner 变成 {accountId:'',senderId:''} —— 看着"有主"，实际谁都能接管。
    owner: opts.owner && typeof opts.owner === 'object'
      ? {
        accountId: str(opts.owner.accountId),
        senderId: str(opts.owner.senderId),
        principal: str(opts.owner.principal),
        local: opts.owner.local === true,
      }
      : null,
    followupDepth: 0,
    queue,
    answers: [],
    turns: [],
    summary: '',
    history: [],
    mode: {
      id: mode.id,
      label: mode.label,
      short: mode.short,
      tagline: mode.tagline,
      feedback: mode.feedback,
      codeInput: mode.codeInput,
      maxFollowups: mode.maxFollowups,
    },
    policy: normalizePolicy(cfg.privacy, opts.policy),
    material: material ? { id: material.id, title: material.title, source: material.source } : null,
    quizResults: [],
    media: [],
    cfg: {
      questionsPerCategory: cfg.questionsPerCategory,
      maxFollowups: mode.maxFollowups,
      model: cfg.model,
      modelTimeoutMs: cfg.modelTimeoutMs,
      limits: cfg.limits,
      summaryChars: cfg.summaryChars,
      video: cfg.video,
    },
    bankSource: bank.source,
    rubricSource: rubric.source,
    warning: [bank.warning, rubric.warning].filter(Boolean).join('；'),
    rubric: rubric.data,
    templates,
    ttsEnabled: cfg.tts ? cfg.tts.enabled !== false : true,
    recordAnswers: cfg.recordAnswers !== false,
    metrics: { modelCalls: 0, modelFailures: 0, promptTokens: 0, completionTokens: 0, ttsCalls: 0 },
    review: null,
  };
  addTurn(s, 'interviewer', say);
  saveSession(dataRoot, s);
  return publicState(s, { say, speak });
}

// ── 进入下一题 ──────────────────────────────────────────────────────────
function beginQuestion(dataRoot, s) {
  s.answerTurn=randomBytes(10).toString('hex');
  const q = s.queue[s.qi];
  if (!q) return buildReview(dataRoot, s);
  s.stage = 'asking';
  s.followupDepth = 0;
  s.answers[s.qi] = {
    qid: q.qid,
    categoryId: q.categoryId,
    rubricDimensionId: q.rubricDimension,
    categoryName: q.categoryName,
    questionText: q.text,
    chunks: [],
    score: 0,
    hits: [],
    missing: [],
    comment: '',
    verdict: '',
    source: q.source || '',
    reference: q.answer || '',
  };
  const t = s.templates || {};
  const intro = str(t.questionIntro).replace('{n}', String(s.qi + 1)).replace('{category}', q.categoryName) || `第 ${s.qi + 1} 题，${q.categoryName}。`;
  const say = `${intro}\n${q.text}\n${str(t.questionOutro) || ''}`.trim();
  // 语音念题目和类别；「你可以慢慢说」留在字幕里
  const speak = `${intro}${q.text}`;
  addTurn(s, 'interviewer', say);
  return publicState(s, { say, speak });
}

export function proceed(dataRoot, sid) {
  if (studioLoad.answers.has(memKey(dataRoot,sid))) throw new Error('回答正在处理，请稍后再切题');
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  if (s.stage === 'opening') {
    pushHistory(s);
    const r = beginQuestion(dataRoot, s);
    saveSession(dataRoot, s);
    return r;
  }
  // 「跳过这题」：stage 还停在 asking/followup 时用户点了 /下一题。
  //   以前这里两个 if 都不命中，直接落到末尾 return publicState(s) ——
  //   把**没动过的旧状态**原样返回，于是 /下一题 成了空操作：题目不变、还带着上次的题干。
  //   现在补一条 skipped 记录再推进，和「答完进 comment 再 proceed」殊途同归。2026-12-24 修。
  if (s.stage === 'asking' || s.stage === 'followup') {
    pushHistory(s);
    const q = s.queue[s.qi];
    if (q) {
      const a = s.answers[s.qi] || (s.answers[s.qi] = {
        qid: q.qid, categoryId: q.categoryId, rubricDimensionId: q.rubricDimension,
        categoryName: q.categoryName, questionText: q.text, chunks: [], score: 0,
        hits: [], missing: [], comment: '',
      });
      a.skipped = true;
      a.scored = false;
      a.comment = a.comment || '这题跳过了';
      addTurn(s, 'candidate', '（跳过）');
      appendSummary(s, `${q.categoryName}·${q.text.slice(0, 30)} 跳过`);
    }
    s.qi += 1;
    if (s.qi >= s.queue.length) {
      const r = buildReview(dataRoot, s);
      saveSession(dataRoot, s);
      return r;
    }
    const r = beginQuestion(dataRoot, s);
    saveSession(dataRoot, s);
    return r;
  }
  if (s.stage === 'comment') {
    pushHistory(s);
    s.qi += 1;
    if (s.qi >= s.queue.length) {
      const r = buildReview(dataRoot, s);
      saveSession(dataRoot, s);
      return r;
    }
    const r = beginQuestion(dataRoot, s);
    saveSession(dataRoot, s);
    return r;
  }
  if (s.stage === 'ended') return publicState(s);
  return publicState(s);
}

// ── 追问 / 点评 ────────────────────────────────────────────────────────
function combinedAnswer(a) {
  return (a.chunks || []).map((c) => c.text).join('\n').trim();
}

async function askFollowup(dataRoot, s, q, a, depth) {
  const cfg = s.cfg || {};
  const limits = cfg.limits || {};
  const t = s.templates || {};
  const fallbackPool = Array.isArray(t.followupFallback) ? t.followupFallback : [];
  const hint = q.probeHints && q.probeHints[depth - 1];
  const full = combinedAnswer(a);
  const algo = s.mode && s.mode.id === 'algo';

  // ★ 2026-12-24：以前只把「最后一段的前 180 字」喂给模型，前面讲的全看不见——
  //   考生认真讲了三分半的试讲，考官却像没听，只能从结尾抠一句泛泛的追问。
  //   现在先把整段读完：长答压成按段落的摘录（每段留头一句，保住信息量又不爆 token），
  //   短答原样给全。追问要说得出「你刚才提到的那句 …」才算真听过。
  const FILE_LIMIT = num(limits.followupSourceChars, 2600);
  const clip = (txt, n) => {
    const t0 = str(txt);
    return t0.length <= n ? t0 : t0.slice(0, n);
  };
  const digest = (txt) => {
    const whole = str(txt).trim();
    if (!whole) return '（没有听到内容）';
    if (whole.length <= FILE_LIMIT) return whole;
    // 超长：按句切，分段取「第一句 + 关键句」，保持原话，不做改写
    const paras = whole.split(/\n+|(?<=[。！？!?])/).map((x) => x.trim()).filter(Boolean);
    const picked = [];
    let used = 0;
    for (let i = 0; i < paras.length && used < FILE_LIMIT; i += 1) {
      const p = paras[i];
      // 每段都留，但只留前半，避免某一长段吃掉全部预算
      const piece = clip(p, Math.max(120, Math.floor(FILE_LIMIT / 6)));
      picked.push(piece);
      used += piece.length;
    }
    return clip(picked.join(' '), FILE_LIMIT) + `\n（原答共 ${whole.length} 字，以上为压缩摘录）`;
  };

  const whole = digest(full);
  const hasSubstance = full.trim().length >= 60;

  const system = algo
    ? `你是算法面试官。只输出一句追问，不超过 ${num(limits.followupChars, 40)} 个字。先读完整段回答，再挑他确实说过、但没说透的一个点追问：优先时间复杂度、空间复杂度、边界条件或能否优化。不要给答案、不要重复原题、不要泛泛地说"再详细点"。`
    : `你是教师面试考官。只输出一句追问，不超过 ${num(limits.followupChars, 40)} 个字。
【取材规则】考生刚讲完一整段，你要挑的追问点是：
1) 优先从中段和开头挑：具体环节怎么组织、学生怎么参与、某个设计为什么这么定；
2) 不要只盯最后一句总结或课后作业——那是最省事也最没信息量的地方；
3) 可以点名引用他的原话（"你刚才说……，这一步具体怎么带学生做？"）；
4) 不要解释、不要评价、不要重复原题、不要泛泛地说"再具体一点"。
只输出这一句话本身。`;
  const user = algo
    ? `题目：${q.text}\n考生完整回答：\n${whole}\n滚动摘要：${(s.summary || '').slice(-240)}`
    : `原题：${q.text}\n考生完整试讲/回答：\n${whole}\n滚动摘要：${(s.summary || '').slice(-240)}`;

  const modelText = await modelLine(dataRoot, s, {
    system,
    user,
    maxTokens: limits.followupTokens,
    charLimit: limits.followupChars,
    kind: 'followup',
  });

  // 模型没给（离线/超时/超字数）时的兜底：也不能只认最后 180 字。
  //   从整段里挑一句"有内容"的原话，拼成一个指向明确的问题，而不是套话。
  //   刻意避开最后两成（那多半是"谢谢大家/课后作业"这类收束），从正文里取。
  const keySentence = (() => {
    if (!hasSubstance) return '';
    const sents = full.split(/[。！？!?\n]/).map((x) => x.trim()).filter((x) => x.length >= 12);
    if (!sents.length) return '';
    const bodyEnd = Math.max(1, Math.floor(sents.length * 0.8));
    const idx = Math.min(bodyEnd - 1, Math.max(0, Math.floor(sents.length * 0.55)));
    return sents[idx];
  })();
  const quoteFollow = keySentence
    ? `你刚才提到「${clip(keySentence, 24)}」，这一步具体怎么带学生做？`
    : '';

  // ★ 「是不是只听了个结尾」这条要由代码判定，不能指望 7b 听话。
  //   模型给的问句若整句都能在最后一小块里找到出处，说明它没往前面看 —— 换成摘句追问。
  const TAIL_CHARS = 180;
  const tailBlock = full.slice(-TAIL_CHARS);
  const factTokens = (() => {
    // 从问句里抠出"实词块"（去掉问法用语），看它们是否全都只在尾巴里出现
    const cleaned = str(modelText)
      .replace(/你刚才说|你刚才提到|你说|刚才提到|为什么|怎么|如何|是不是|有没有|能不能|具体|说说|谈谈|呢|吗|？|\?|，|,|。|「|」|“|”|"|'/g, ' ')
      .split(/\s+/)
      .filter((x) => x.length >= 2);
    return cleaned;
  })();
  const onlyTail = !!str(modelText) && factTokens.length > 0
    && factTokens.every((tok) => tailBlock.includes(tok))      // 每个实词都能在尾巴里找到
    && !factTokens.some((tok) => !tailBlock.includes(tok) && full.includes(tok));

  const algoFallback = algo ? '时间复杂度和空间复杂度分别是多少？边界条件有哪些？' : '';
  // ★ 模型偶尔会漏格式：把「评语」当追问交回来（"逻辑清晰，应增加互动环节"）。
  //   那不是问考生的话，念出来考场当场就出戏。没问号且不像提问的，一律丢掉走兜底。
  const looksLikeQuestion = (txt) => {
    const t0 = str(txt).trim();
    if (!t0) return false;
    if (/[？?]/.test(t0)) return true;
    return /(吗|呢|如何|怎么|为什么|多少|哪些|是否|能不能|可不可以说|具体说说|说说|谈谈|举一个|举个例子|区别|依据)/.test(t0);
  };
  // 顺序讲究：模型给了真问句、且不是只盯结尾的，就用它；否则优先用"从他整段里摘出来的那句"
  //   追问（最贴人），其次题库预设的 probeHint，最后才轮到通用套话。
  const modelUsable = !!modelText && looksLikeQuestion(modelText) && !onlyTail;
  const say = (modelUsable ? modelText : '')
    || quoteFollow || hint || algoFallback
    || (fallbackPool[(depth - 1) % Math.max(1, fallbackPool.length)]) || '能再具体说一个课堂上的例子吗？';
  s.stage = 'followup';
  s.followupDepth = depth;
  // 落一条记录，复盘时能对上"这句追问是从哪句话追出来的"
  if (keySentence) s.lastFollowupSource = clip(keySentence, 120);
  if (onlyTail) s.metrics.tailOnlyFollowups = num(s.metrics.tailOnlyFollowups, 0) + 1;
  addTurn(s, 'interviewer', say);
  return say;
}

function needsAnotherFollowup(a, rubric, q) {
  const text = combinedAnswer(a);
  const r = scoreText(rubric, q.rubricDimension, text);
  // 按锚点缺口判断：没到 3 档且还差条件 → 再追一层；答得很短也再追一层
  return text.length < 30 || (r.gaps || []).length > 0;
}

async function makeComment(dataRoot, s, q, a, score) {
  const cfg = s.cfg || {};
  const limits = cfg.limits || {};
  const t = s.templates || {};
  const algo = s.mode && s.mode.id === 'algo';
  const fb = algo
    ? (score >= 92 ? '思路、复杂度和边界都说清了，代码也读得懂，可以。' : score >= 67 ? '思路成立，复杂度和例子有；把边界和代码补上就更完整。' : '先把思路和复杂度说清，再补边界，最后贴代码。')
    : ((t.commentFallback && (score >= 75 ? t.commentFallback.high : score >= 55 ? t.commentFallback.mid : t.commentFallback.low)) || '方向是对的，再补一点具体做法就更完整。');
  const answer = combinedAnswer(a);

  const system = algo
    ? `你是算法面试官。只输出一句点评，不超过 ${num(limits.commentChars, 60)} 个字。先肯定思路，再指出复杂度或边界上的一个缺口，最后给一个下一轮动作。不要展开讲解。`
    : `你是教师面试考官。只输出一句点评，不超过 ${num(limits.commentChars, 60)} 个字。先肯定一个具体点，再指出一个最该改的地方。不要写长段评价。`;

  const modelText = await modelLine(dataRoot, s, {
    system,
    user: `题目：${q.text}\n考生回答：${answer.slice(0, 220)}\n本题得分：${score}\n本题离上一档还缺：${(a.gaps || []).join('、') || '（无）'}`,
    maxTokens: limits.commentTokens,
    charLimit: limits.commentChars,
    kind: 'comment',
  });
  const say = modelText || fb;
  s.stage = 'comment';
  addTurn(s, 'interviewer', say);
  return say;
}

// ── 提交回答 ────────────────────────────────────────────────────────────
/** 转写不留存：答完就地把考生原话抹掉，只保留分数与结论。 */
function applyTranscriptPolicy(s) {
  if (!(s.policy && s.policy.keepTranscript === false)) return;
  for (const a of (s.answers || [])) {
    if (!a) continue;
    a.redacted = true;
    for (const c of (a.chunks || [])) { c.text = ''; c.redacted = true; }
  }
  for (const t of (s.turns || [])) {
    if (t.role === 'candidate') t.text = '（转写未留存）';
  }
  for (const m of (s.media || [])) {
    if (!m) continue;
    m.transcript = '';
    m.redacted = true;
  }
  // 撤销靠 history 快照回滚：快照里同样存着原文，不清掉的话一步 undo 就把文字捞回来了
  for (const h of (s.history || [])) {
    if (!h) continue;
    if (h.answers) serializeAnswers(h.answers);
    if (h.review) h.review = stripTranscript(h.review);
  }
  if (s.review) s.review = stripTranscript(s.review);
}

/** 把一份回答数组就地抹掉文本（保留题目与评分，便于复盘看"哪题没讲清"而不泄露讲了什么）。 */
function serializeAnswers(list) {
  for (const a of (list || [])) {
    if (!a) continue;
    a.redacted = true;
    for (const c of (a.chunks || [])) { c.text = ''; c.redacted = true; }
  }
  return list;
}

/** 复盘对象里凡是会带出原文的字段，统一抹掉。 */
function stripTranscript(review) {
  if (!review || typeof review !== 'object') return review;
  const out = { ...review };
  if (Array.isArray(out.questions)) {
    out.questions = out.questions.map((q) => (q ? { ...q, answer: q.answer ? '（转写未留存）' : '', media: null } : q));
  }
  if (out.demoAnswer) out.demoAnswer = '（转写未留存）';
  return out;
}

export async function submitAnswer(dataRoot, sid, text, opts = {}) {
  const key=memKey(dataRoot,sid);
  if(studioLoad.answers.has(key)) throw new Error('本题回答正在处理，请勿重复提交');
  studioLoad.answers.add(key);
  try { return await acceptAnswer(dataRoot,sid,text,opts); }
  finally { studioLoad.answers.delete(key); }
}
async function acceptAnswer(dataRoot,sid,text,opts) {
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  if (opts.answerTurn && opts.answerTurn!==s.answerTurn) throw new Error('题目已更新，请刷新并继续上次通话');
  if (s.stage !== 'asking' && s.stage !== 'followup') throw new Error('当前不是答题阶段');
  pushHistory(s);
  s.answerTurn=randomBytes(10).toString('hex');

  const q = s.queue[s.qi];
  const a = s.answers[s.qi] || (s.answers[s.qi] = {
    qid: q.qid, categoryId: q.categoryId, rubricDimensionId: q.rubricDimension, categoryName: q.categoryName, questionText: q.text,
    chunks: [], score: 0, hits: [], missing: [], comment: '',
  });
  const answer = str(text).slice(0, MAX_ANSWER_CHARS);
  // 视频/音频作为「本轮输入方式」挂到这条回答上：只留元数据，不留原片
  let mediaRef = null;
  const mediaId = str(opts.mediaId);
  if (mediaId && MEDIA_ID_RE.test(mediaId)) {
    const m = getMedia(dataRoot, sid, mediaId) || (s.media || []).find((x) => x && x.uploadId === mediaId);
    if (m) {
      mediaRef = {
        uploadId: mediaId, kind: m.kind || 'video', mime: str(m.mime),
        durationSec: num(m.durationSec, 0), analyze: m.analyze || 'transcript',
        frames: (m.frames || []).length, transcriptChars: str(m.transcript).length,
      };
    }
  }
  a.chunks.push({ text: answer, at: nowIso(), depth: s.followupDepth || 0, audio: str(opts.audioName) || '', media: mediaRef });
  if (mediaRef) a.media = mediaRef;
  addTurn(s, 'candidate', answer);

  // ── 问答式 / 单题判定（如复试口语）：只判对错 + 给依据出处，不评分、不调模型 ──
  const verdictCheck = (s.mode && s.mode.feedback === 'verdict') || q.scored === false;
  if (verdictCheck) {
    const j = judgeQuiz(q, answer);
    a.score = 0;
    a.scored = false;
    a.verdict = j.verdict;
    a.correct = j.correct;
    a.hits = j.hit;
    a.source = j.source;
    a.reference = j.reference;
    a.comment = j.feedback;
    s.stage = 'comment';
    s.quizResults = (s.quizResults || []).concat([{
      qid: q.qid, category: q.categoryName, correct: j.correct, source: j.source,
      reference: j.reference, question: q.text,
    }]);
    addTurn(s, 'interviewer', j.feedback);
    appendSummary(s, `【问答】${q.text.slice(0, 24)} → ${j.verdict}（${j.hit}/${j.need} 要点）`);
    applyTranscriptPolicy(s);
    saveSession(dataRoot, s);
    const speak = j.feedback.length > 80 ? `${j.feedback.slice(0, 80)}…` : j.feedback;
    return publicState(s, {
      say: j.feedback,
      speak,
      quizFeedback: {
        verdict: j.verdict, correct: j.correct, hit: j.hit, need: j.need,
        source: j.source, reference: j.reference,
      },
    });
  }

  // 结构化评分（不调模型）
  const scored = scoreText(s.rubric || {}, q.rubricDimension, combinedAnswer(a));
  a.scored = true;
  a.score = scored.score;
  a.level = scored.level;
  a.gaps = scored.gaps;
  a.hits = scored.hits;
  a.missing = scored.missing;

  const maxFollowups = num((s.cfg && s.cfg.maxFollowups), 2);
  const nextDepth = (s.followupDepth || 0) + 1;

  let say;
  if (nextDepth <= maxFollowups && (s.stage === 'asking' || needsAnotherFollowup(a, s.rubric || {}, q))) {
    say = await askFollowup(dataRoot, s, q, a, nextDepth);
  } else {
    say = await makeComment(dataRoot, s, q, a, a.score);
    appendSummary(s, `【${q.categoryName}】${q.text.slice(0, 30)} → ${combinedAnswer(a).slice(0, 48)}（${a.score}分）`);
    a.comment = say;
  }
  applyTranscriptPolicy(s);
  saveSession(dataRoot, s);
  return publicState(s, { say });
}

// ── 复盘 ────────────────────────────────────────────────────────────────
function levelOf(rubric, score) {
  const levels = (rubric.levels || []).slice().sort((a, b) => num(b.min, 0) - num(a.min, 0));
  for (const l of levels) if (score >= num(l.min, 0)) return str(l.label) || '合格';
  return '待提升';
}

function buildDemo(templates, dimension, bestAnswer) {
  const t = templates || {};
  const k = (dimension && dimension.keywords ? dimension.keywords : []).slice(0, 4);
  // 按维度给一句能照着做的示范（对齐锚点条件，避免把关键词硬塞进句子）
  const demoLines = {
    teaching: '我会先点题，说清这节课要解决什么；再按「导入—新授—练习—小结—作业」五步讲，目标写成“能说出/能解释”的可测句；中间留两次提问，准备好学生答错时怎么纠正；最后用对比表收束，作业分层。',
    subject: '我会先用一句话讲清概念，再给因果推导，配一个生活或实验例子；然后说清怎么讲给学生（类比、示意图、让他们自己填）；最后指出学生最容易混淆的地方，以及我会怎么纠正。',
    scenario: '我会先接住情绪或先保安全，再按顺序做三件事，然后说清向谁上报或跟谁沟通；最后补一句事后怎么跟进、怎么验证效果。',
    self: '我会先讲一段具体经历和结果，再承认一个短板并给证据；然后说计划的时间、动作和验证方式；最后落到这个岗位最需要什么。',
  };
  const line = demoLines[dimension && dimension.id] || '';
  if (bestAnswer && bestAnswer.questionText) {
    const head = `${str(t.demoIntro) || '如果这题让我示范，我会这样说：'}\n「${bestAnswer.questionText}」`;
    const body = line || (k.length
      ? `我会先点题，把「${k[0]}」和「${k[2] || k[0]}」写清楚；再按「${k[1] || k[0]}」设计学生能参与的活动；最后用一句话收束。`
      : str(t.demoPrefix) || '先点题，再给做法，最后说判断标准。');
    return `${head}\n${body}`;
  }
  return line || str(t.noAnswerDemo) || '我会先了解学生的情况，再定一个可执行的小目标，最后用课堂反馈验证。';
}

/** 问答式复盘：不评分，只统计对错 + 逐题依据出处。 */
function buildQuizReview(dataRoot, s) {
  const templates = s.templates || {};
  const results = (s.answers || []).filter(Boolean).map((a) => ({
    qid: a.qid,
    question: a.questionText,
    answer: combinedAnswer(a),
    redacted: !!a.redacted,
    correct: !!a.correct,
    verdict: str(a.verdict) || (a.correct ? '对' : '错'),
    source: str(a.source),
    reference: str(a.reference),
    comment: str(a.comment),
  }));
  const correct = results.filter((r) => r.correct).length;
  const wrong = results.filter((r) => !r.correct);
  const improvements = wrong.length
    ? wrong.slice(0, 3).map((r) => `错题 ${r.qid}：${r.question} —— 依据出处：${r.source || '题库'}。先把参考答案复述一遍，再记出处。`)
    : ['本组全对。下一轮可以只做错题本里的题，或者换一组知识点。'];
  const review = {
    scored: false,
    mode: s.mode ? s.mode.id : 'quiz',
    modeLabel: s.mode ? s.mode.label : '问答式',
    overall: null,
    level: '',
    total: results.length,
    correct,
    results,
    dimensions: [],
    improvements,
    demoAnswer: '',
    questions: results,
    material: s.material || null,
    metrics: { ...(s.metrics || {}) },
    generatedAt: nowIso(),
  };
  s.review = review;
  s.stage = 'review';
  const intro = str(templates.quizReviewIntro)
    || `这一组 ${results.length} 题，答对 ${correct} 题。对错和依据都标在屏幕上了。`;
  addTurn(s, 'interviewer', intro);
  writeReport(dataRoot, s, review);
  const speak = `这一组 ${results.length} 题，答对 ${correct} 题。${wrong.length ? '错题的依据我放在屏幕上了。' : '全对，下一组继续。'}`;
  return publicState(s, { say: intro, speak });
}

export function buildReview(dataRoot, s) {
  if (s.mode && s.mode.feedback === 'verdict') return buildQuizReview(dataRoot, s);
  const rubric = s.rubric || {};
  const templates = s.templates || {};
  const dims = (rubric.dimensions || []).map((d) => {
    const rel = (s.answers || []).filter((a) => a && a.scored !== false && (a.rubricDimensionId === d.id || a.categoryId === d.id));
    const scores = rel.map((a) => num(a.score, 0));
    const score = scores.length ? Math.round(scores.reduce((x, y) => x + y, 0) / scores.length) : 0;
    const missing = [];
    const gaps = [];
    for (const a of rel) {
      for (const m of (a.missing || [])) if (!missing.includes(m)) missing.push(m);
      for (const g of (a.gaps || [])) if (!gaps.includes(g)) gaps.push(g);
    }
    return {
      id: d.id,
      name: str(d.name) || d.id,
      weight: num(d.weight, 0),
      score,
      level: Math.round((score * 3) / 100),
      missing: missing.slice(0, 5),
      gaps: gaps.slice(0, 4),
      focus: str(d.focus),
      keywords: Array.isArray(d.keywords) ? d.keywords.map(str).filter(Boolean) : [],
    };
  });

  // 权重归一化只做一次。全零权重（或没配权重）时按等权平均，
  // 老写法分母退成 dims.length、每一项又乘 1/dims.length，等于除了两次，80 分会变成 40。
  const weighted = dims.reduce((x, d) => x + (d.weight > 0 ? d.weight : 0), 0);
  const overall = dims.length
    ? Math.round(
        weighted > 0
          ? dims.reduce((x, d) => x + d.score * (d.weight > 0 ? d.weight : 0), 0) / weighted
          : dims.reduce((x, d) => x + d.score, 0) / dims.length,
      )
    : 0;

  const weakest = dims.slice().sort((a, b) => a.score - b.score).slice(0, 3);
  const difficultyTips = {
    teaching: '压缩备课时间到 20 分钟，或把学情改成“一半学生基础薄弱”，重讲一遍。',
    subject: '换一道跨模块题（光合作用联动细胞呼吸），或要求现场画图讲解。',
    scenario: '把对象从家长换成学生本人或年级组长，同一套动作重答一遍。',
    self: '追问“如果这学期没考下教资，计划怎么改”，看你的备选方案。',
  };
  const improvements = [];
  for (const d of weakest) {
    if (d.score >= 100) {
      improvements.push(`「${d.name}」：已经满档，下一轮加难度——${difficultyTips[d.id] || '压缩准备时间或多加一层追问，再看能不能守住。'}`);
      continue;
    }
    // 以锚点缺口为准：说清“现在几档、升一档还缺什么”，而不是只报关键词
    if (d.gaps.length) {
      improvements.push(`「${d.name}」：现在 ${d.level} 档，升到 ${d.level + 1} 档还缺——${d.gaps.slice(0, 2).join('；')}。`);
      continue;
    }
    const miss = d.missing.slice(0, 2).join('、');
    improvements.push(miss
      ? `「${d.name}」：缺少「${miss}」的具体描述，回答容易停在原则上。`
      : `「${d.name}」：做法可以再具体一层，补上判断标准和学生反应。`);
  }
  // 维度少于 3 条时补通用建议；按模式各说各的，避免把同一句复读三遍
  const fillers = (s.mode && s.mode.id === 'algo')
    ? [
        '答算法题先报复杂度：先说时间复杂度，再说空间复杂度，最后补空输入 / 重复元素 / 超大输入三个边界。',
        '代码只贴核心循环和关键变量，别贴整段模板；贴完用一个小用例走一遍，确认返回值。',
        '思路卡住时先画数据结构每一步的变化，再讲每一步在做什么，比直接背结论好讲。',
      ]
    : [
        '回答时先给结论，再给一个课堂里的具体例子，最后说你怎么判断有效。',
        '把「学生可能怎么错」先说一句，再给对应的应对动作。',
        '结尾补一句自评：这节课最想改进的一点是什么。',
      ];
  let fi = 0;
  while (improvements.length < 3 && fi < fillers.length * 2) {
    improvements.push(fillers[fi % fillers.length]);
    fi += 1;
  }

  const answered = (s.answers || []).filter((a) => a && a.scored !== false && combinedAnswer(a).length > 0);
  const best = answered.slice().sort((a, b) => num(b.score, 0) - num(a.score, 0))[0] || null;
  const bestDim = best ? dims.find((d) => d.id === best.categoryId) : dims[0];
  const demoAnswer = buildDemo(templates, bestDim, best);

  const questions = (s.answers || []).filter((a) => a && a.scored !== false).map((a) => ({
    qid: a.qid, category: a.categoryName, question: a.questionText,
    answer: combinedAnswer(a), score: a.score, comment: a.comment, missing: a.missing,
    media: a.media || null,
  }));

  const review = {
    overall,
    level: levelOf(rubric, overall),
    dimensions: dims,
    improvements: improvements.slice(0, 3),
    demoAnswer,
    questions,
    // 教师模式里的单题判定项（如复试口语）：不评分，只给对错与依据
    extras: (s.mode && s.mode.feedback !== 'verdict') ? (s.quizResults || []).slice() : [],
    material: s.material || null,
    media: (s.media || []).map((m) => ({
      uploadId: m.uploadId, kind: m.kind, bytes: m.bytes, durationSec: m.durationSec,
      analyze: m.analyze, frames: (m.frames || []).length, redacted: !!m.redacted,
    })),
    metrics: { ...(s.metrics || {}) },
    generatedAt: nowIso(),
  };
  s.review = review;
  s.stage = 'review';
  const intro = str(templates.reviewIntro) || '这场练完啦，我给你一份复盘。';
  addTurn(s, 'interviewer', intro);
  writeReport(dataRoot, s, review);
  const speak = `${intro}总分 ${review.overall} 分，${review.level}。三条建议放在屏幕上了。`;
  return publicState(s, { say: intro, speak });
}

function writeReport(dataRoot, s, review) {
  try {
    // 留存策略先于写盘：承诺不留会话日志，就不能在复盘里留一份
    if (s.policy && s.policy.keepSession === false) return;
    const keepTurn = !(s.policy && s.policy.keepTranscript === false);
    if (!keepTurn) {
      // 不留转写：题目和回答原文都不进复盘文件
      review = stripTranscript(review);
    }
    const dir = sessionDirOf(dataRoot, s.sid);
    mkdirSync(dir, { recursive: true });
    const modeLabel = (s.mode && s.mode.label) || '教师面试';
    const scored = review.scored !== false;
    writeJsonAtomic(join(dir, 'report.json'), {
      sid: s.sid, createdAt: s.createdAt, finishedAt: nowIso(),
      mode: s.mode ? s.mode.id : 'teacher', modeLabel, scored,
      overall: review.overall, level: review.level,
      correct: review.correct, total: review.total,
      dimensions: review.dimensions || [], improvements: review.improvements || [],
      demoAnswer: review.demoAnswer || '', questions: review.questions || [],
      extras: review.extras || [], material: s.material || null,
      // 视频输入只归档元数据与转写状态，原始视频按隐私开关另行留存/删除
      media: (s.media || []).map((m) => ({
        uploadId: m.uploadId, kind: m.kind, bytes: m.bytes, durationSec: m.durationSec,
        analyze: m.analyze, frames: (m.frames || []).length, redacted: !!m.redacted,
      })),
      metrics: review.metrics, policy: s.policy || {}, summary: s.summary,
    });
    const usage = [
      '## 用量（真实回传，非估算）',
      `- 模型调用：${review.metrics.modelCalls || 0} 次（失败 ${review.metrics.modelFailures || 0} 次）`,
      `- prompt token：${review.metrics.promptTokens || 0}`,
      `- completion token：${review.metrics.completionTokens || 0}`,
      `- token 来源：${review.metrics.tokenSource || 'estimate'}`,
      `- 滚动摘要：${s.summary || '（空）'}`,
    ];
    if (!scored) {
      const lines = [
        `# ${modeLabel}陪练复盘`,
        '',
        `- 会话：${s.sid}`,
        `- 时间：${s.createdAt}`,
        `- 结果：答对 ${review.correct} / ${review.total}（不评分，只判对错）`,
        `- 留存策略：${JSON.stringify(s.policy || {})}`,
        '',
        '## 逐题判定与依据',
        ...review.results.map((r, i) => [
          `${i + 1}. ${r.verdict}｜${r.question}`,
          `   - 依据出处：${r.source || '（未标注）'}`,
          `   - 参考答案：${r.reference || '（无）'}`,
          `   - 你的回答：${r.redacted ? '（转写未留存）' : (r.answer || '（未作答）')}`,
        ].join('\n')),
        '',
        '## 错题回顾建议',
        ...review.improvements.map((x, i) => `${i + 1}. ${x}`),
        '',
        ...usage,
      ];
      writeFileSync(join(dir, 'report.md'), lines.join('\n') + '\n', 'utf8');
      return true;
    }
    const lines = [
      `# ${modeLabel}陪练复盘`,
      '',
      `- 会话：${s.sid}`,
      `- 时间：${s.createdAt}`,
      `- 总分：${review.overall}（${review.level}）`,
      `- 留存策略：${JSON.stringify(s.policy || {})}`,
      '',
      '## 各维度',
      ...review.dimensions.map((d) => `- ${d.name}：${d.score} 分${d.missing.length ? `（缺：${d.missing.join('、')}）` : ''}`),
      '',
      '## 三条最该改的地方',
      ...review.improvements.map((x, i) => `${i + 1}. ${x}`),
      '',
      '## 示范答法',
      review.demoAnswer,
      '',
      '## 逐题记录',
      ...review.questions.map((q, i) => [
        `### ${i + 1}. [${q.category}] ${q.question}`,
        `- 得分：${q.score}`,
        `- 点评：${q.comment || '（无）'}`,
        `- 回答：${q.answer || '（未作答）'}`,
      ].join('\n')),
      '',
      ...usage,
    ];
    writeFileSync(join(dir, 'report.md'), lines.join('\n') + '\n', 'utf8');
    return true;
  } catch { return false; }
}

// ── 复盘转私聊（2026-12-24）──────────────────────────────────────────────
/**
 * 把一场复盘压成一条能发进 QQ 私聊的短消息。
 * 私聊不是文件柜 —— 整份 report.md 塞过去没人看。这里只留：
 *   分数/对错 → 三条最该改的 → 一句示范 → 一句还能回哪看。
 * 上限 900 字（QQ 单条太长会被折叠），超了就从中间砍。
 */
export function reviewToMessage(dataRoot, sid) {
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  const rev = s.review || buildReview(dataRoot, s);
  if (!rev) throw new Error('这场还没出复盘');
  const label = rev.modeLabel || '面试';
  const cut = (t, n) => {
    const x = str(t).replace(/\s+/g, ' ');
    return x.length <= n ? x : x.slice(0, n - 1) + '…';
  };
  const stamp = (() => {
    const d = new Date(rev.at || s.createdAt || Date.now());
    if (Number.isNaN(d.getTime())) return '';
    const p = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  })();
  const lines = [];
  lines.push(`【${label}复盘】${stamp}`.trim());
  if (rev.scored === false) {
    lines.push(`答对 ${rev.correct || 0} / ${rev.total || 0}`);
  } else {
    lines.push(`总分 ${rev.overall}（${rev.level}）`);
    const dims = (rev.dimensions || []).slice(0, 3)
      .map((d) => `${d.name} ${d.score}`).join(' · ');
    if (dims) lines.push(dims);
  }
  const impr = (rev.improvements || []).slice(0, 3);
  if (impr.length) {
    lines.push('');
    lines.push('最该改的三处：');
    impr.forEach((x, i) => lines.push(`${i + 1}. ${x}`));
  }
  const demo = str(rev.demoAnswer);
  if (demo) {
    lines.push('');
    lines.push(`示范：${cut(demo, 180)}`);
  }
  lines.push('');
  lines.push(`完整逐题记录在 secrets/interview/sessions/${s.sid}/report.md`);
  let out = lines.join('\n');
  if (out.length > 900) out = out.slice(0, 897) + '…';
  return { text: out, sid: s.sid, mode: label };
}

// ── 回退 / 结束 / 查询 ──────────────────────────────────────────────────
export function stepBack(dataRoot, sid) {
  if (studioLoad.answers.has(memKey(dataRoot,sid))) throw new Error('回答正在处理，请稍后再退回');
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  if (!popHistory(s)) return publicState(s, { warning: '已经回到最初，不能再退' });
  s.answerTurn=randomBytes(10).toString('hex');
  saveSession(dataRoot, s);
  return publicState(s, { say: lastInterviewerSay(s) });
}

export function endSession(dataRoot, sid, opts = {}) {
  if (studioLoad.answers.has(memKey(dataRoot,sid))) throw new Error('回答正在处理，请稍后再结束');
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  // 归属校验：会话记了主人，就只有主人能收。共享数据根下另一个账号拿同一个 sid
  // 也能结束别人的练习（老版本就是这样）。2026-12-24 修。
  const owner = s.owner && typeof s.owner === 'object' ? s.owner : null;
  const actor = opts.actor && typeof opts.actor === 'object' ? opts.actor : null;
  if (owner && owner.accountId && actor && str(actor.accountId) && str(actor.accountId) !== owner.accountId)
    throw new Error('这场不是你开的，不能替人结束');
  s.stage = 'ended';
  const say = str(s.templates && s.templates.closing) || '这场就到这里，辛苦啦。';
  addTurn(s, 'interviewer', say);
  saveSession(dataRoot, s);
  return publicState(s, { say });
}

function removeDir(p) {
  try { rmSync(p, { recursive: true, force: true }); return true; } catch { return false; }
}

let _lastCleanupAt = 0;
/**
 * 超期会话清理：默认 14 天后归档到 secrets/interview/archive/；
 * retention.action=delete 时直接删。每 1 小时最多跑一次，force=true 立即跑。
 */
export function cleanupSessions(dataRoot, opts = {}) {
  const cfg = loadConfig(dataRoot);
  const ret = cfg.retention || { days: 14, action: 'archive' };
  const days = num(ret.days, 14);
  if (days <= 0) return { skipped: 'disabled' };
  const now = Date.now();
  if (!opts.force && now - _lastCleanupAt < 3600000) return { skipped: 'throttle' };
  _lastCleanupAt = now;

  const base = join(interviewRootOf(dataRoot), 'sessions');
  let names = [];
  try { names = existsSync(base) ? readdirSync(base) : []; } catch { names = []; }
  const cutoff = now - days * 86400000;
  const archived = [];
  const removed = [];
  for (const name of names) {
    if (!SID_RE.test(name)) continue;
    const src = join(base, name);
    let st;
    try { st = statSync(src); } catch { continue; }
    if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
    if (ret.action === 'delete') { removeDir(src); removed.push(name); continue; }
    try {
      const dstDir = join(interviewRootOf(dataRoot), 'archive');
      mkdirSync(dstDir, { recursive: true });
      renameSync(src, join(dstDir, `${name}-${new Date(st.mtimeMs).toISOString().slice(0, 10)}`));
      archived.push(name);
    } catch { /* 跨卷或占用：下次再试 */ }
  }
  return { days, action: ret.action, archived, removed };
}

/** 界面开关：关掉哪一项，就把本场已落盘的那一项当场删掉。 */
export function applyPolicy(dataRoot, sid, patch = {}) {
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  const before = { ...(s.policy || {}) };
  const next = normalizePolicy(before, patch);
  const dir = sessionDirOf(dataRoot, sid);
  const changed = [];
  if (before.keepAudio !== false && next.keepAudio === false) {
    removeDir(join(dir, 'answers'));
    changed.push('录音');
  }
  if (before.keepVideo !== false && next.keepVideo === false) {
    removeDir(join(dir, 'video'));
    purgeMediaPayloads(dataRoot, sid);
    // 元数据里的帧数也要归零，避免状态里还显示有帧
    for (const m of (s.media || [])) { if (m) { m.frames = []; m.discarded = true; } }
    for (const a of (s.answers || [])) {
      if (!a) continue;
      if (a.media) a.media.frames = 0;
      for (const c of (a.chunks || [])) if (c.media) c.media.frames = 0;
    }
    redactMediaFiles(dataRoot, sid, { frames: true });
    changed.push('视频帧');
  }
  s.policy = next;
  if (before.keepTranscript !== false && next.keepTranscript === false) {
    applyTranscriptPolicy(s);
    redactMediaFiles(dataRoot, sid, { transcript: true });
    // 已经生成过的复盘文件里也有原文，一起清掉（保留结论，抹掉说了什么）
    scrubReportTranscript(dir);
    changed.push('转写文本');
  }
  // 顺序很重要：先让 saveSession 决定落不落盘，再删目录。
  // 老写法先 removeDir 再 saveSession，等于删完立刻又被写回 session.json。
  const state = saveSession(dataRoot, s);
  if (next.keepSession === false) {
    removeDir(dir);
    changed.push('会话日志');
  }
  return { policy: next, changed, state: publicState(state || s, {}) };
}

/** 把已有复盘文件里的回答原文替换成占位符。 */
function scrubReportTranscript(dir) {
  const jsonFile = join(dir, 'report.json');
  try {
    const rep = readJson(jsonFile, null);
    if (rep) {
      writeJsonAtomic(jsonFile, {
        ...rep,
        demoAnswer: rep.demoAnswer ? '（转写未留存）' : '',
        questions: (rep.questions || []).map((q) => (q ? { ...q, answer: q.answer ? '（转写未留存）' : '', media: null } : q)),
      });
    }
  } catch { /* 没写过或写失败都不影响授权 */ }
  const mdFile = join(dir, 'report.md');
  try {
    if (existsSync(mdFile)) {
      const md = readFileSync(mdFile, 'utf8');
      // 复盘 md 里回答段落以 "**回答**" / "A：" 之类的行内文本出现，整段替换成占位
      const scrubbed = md
        .replace(/(回答[^\n]*：)[^\n]*/g, '$1（转写未留存）')
        .replace(/(你的回答[^\n]*：)[^\n]*/g, '$1（转写未留存）');
      writeFileSync(mdFile, scrubbed, 'utf8');
    }
  } catch { /* 同上 */ }
}

export function getState(dataRoot, sid) {
  const s = loadSession(dataRoot, sid);
  if (!s) throw new Error('会话不存在');
  return publicState(s);
}

/** 生成一轮 TTS 的文件名（同文本复用，避免重复合成）。 */
export function ttsNameFor(text) {
  const h = createHash('sha1').update(str(text)).digest('hex').slice(0, 12);
  return `tts-${h}.mp3`;
}

export default {
  repoRootOf, secretsRootOf, interviewRootOf, sessionDirOf,
  loadConfig, loadQuestionBank, loadRubric, loadTemplates, loadModes, modeOf,
  loadMaterials, loadMaterial,
  createSession, proceed, submitAnswer, stepBack, endSession, getState, applyPolicy,
  cleanupSessions,
  mediaDirOf, recordMedia, getMedia,
  buildReview, scoreText, judgeQuiz, publicState, listSessions, ttsNameFor,
};
