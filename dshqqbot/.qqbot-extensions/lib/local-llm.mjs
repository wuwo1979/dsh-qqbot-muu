// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * local-llm.mjs — 本地小模型（Ollama）客户端
 *
 * 为什么要有这一层：
 *   "哈哈哈"、"在吗"、"鲸鲸" 这种消息走云端大模型是纯浪费（一次几百~上千 token）。
 *   本机跑一个 0.5B 的小模型，这类消息直接本地出话，**云端 token = 0**，
 *   而且延迟 200~600ms，比等云快得多。
 *
 * 设计原则（和记忆库一致）：
 *   · 永不抛异常，失败一律返回 { ok:false, error }，调用方照常走云端；
 *   · 服务没起来 / 模型没拉 / 超时 —— 全部静默降级，不影响正常聊天；
 *   · 只要 HTTP，不需要装任何 npm 依赖（Node 24 自带 fetch）。
 *
 * 配置：{dataRoot}/.qqbot-extensions/local-llm-config.json
 */

import { existsSync, readFileSync, mkdirSync, writeFileSync, statSync, renameSync, openSync, readSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { keepAliveFor, noteUse, ensureWatcher, snapshot as policySnapshot } from './model-policy.mjs';
import { trace as traceCall, newId } from './local-exec.mjs';

import { repoRoot } from './repo-root.mjs'

export const CONFIG_NAME = 'local-llm-config.json';

export const DEFAULTS = {
  enabled: true,
  // provider：ollama（默认，/api/chat）| openai（任意 OpenAI 兼容 /v1/chat/completions：
  //   Strata 8080 / vLLM / LM Studio / 云端中转都算）。留空 = 看 baseUrl 自动判断。
  provider: 'ollama',
  // Ollama 默认监听；若用户改了 OLLAMA_HOST 需要同步改这里
  baseUrl: 'http://127.0.0.1:11434',
  // provider=openai 时如果端点要 key，填这里（本地 Strata 留空即可）
  apiKey: '',
  model: 'dolphin3:8b',
  // 单次生成超时（实测 qwen2.5:7b 热态 0.27s、冷启 7.3s，留足余量）
  timeoutMs: 12000,
  // 生成上限：小蓝的回复本来就 ≤50 字，48 token 够了（中文约 1 字 ≈ 1 token）
  maxTokens: 48,
  // 模型常驻时长（Ollama keep_alive）。
  // 2026-10-26 改口：主人要求"不要常驻，有需求再唤醒" ⇒ 这里只是兜底，
  // 真正的取值走 residency（见下）与 lib/model-policy.mjs：
  //   没有被 pin（游戏/配音）时 = '0'（这一轮生成完就离开显存）
  //   被 pin 时 = '10m'（多轮之间不冷启）
  keepAlive: '0',
  /** 显存/常驻策略（详见 lib/model-policy.mjs） */
  residency: {
    enabled: true,
    idleUnloadSec: 60,       // 没 pin 且 60 秒没人用就全卸
    pinnedKeepAlive: '10m',  // 游戏/配音期间钉住
    looseKeepAlive: '0',     // 平时生成完即卸
    watchMs: 20000,
  },
  temperature: 0.7,
  topP: 0.9,
  // 健康检查结果缓存多久（避免每条消息都探测一次）
  healthTtlMs: 5000,
  // ── 下面这些是「入站代答」的策略参数（local-answer 用）──
  /**
   * 谁来回这条消息（★ 面板里那个下拉就是它）：
   *   off    全交云端（本地只当语义检索用）
   *   simple 只有"简单消息"本地答（默认；碎句/打招呼/表情）
   *   chat   简单 + 闲聊也本地答（更省 token，废话精度略降）
   *   all    尽量本地（除任务型/长文，全本地）
   * 判据见 local-answer.mjs 的 worthLocal()。
   */
  whoAnswers: 'simple',
  maxInputChars: 80,      // 超过这么多字就不给本地模型（长文它会胡说）
  maxReplyChars: 60,      // 本地回复截断上限（人设 ≤50 字/3 句，留余量）
  shortChatChars: 12,     // ≤ 这个字数的非任务句也算"简单消息"
  minIntervalMs: 6000,    // 两次本地代答的最小间隔
  maxPerWindow: 6,        // 每窗口最多几条
  windowMs: 60000,
  allowUnmentioned: false, // 群里没 @ 她要不要也抢答
  unmentionedProb: 0.25,   // allowUnmentioned=true 时，没 @ 她的消息按这个概率接
  ownerToo: true,          // 主人的消息要不要也本地代答（只限简单话；复杂活照样交云端）
  /**
   * "简单话本地先接"的开关（2026-10-23 晚改口）：
   *   主人实测"私聊里一句你好也调大模型太浪费" ⇒ 私聊 / 被 @ 的**简单话**也归本地，
   *   摘得掉（annihilate 成功，含 ownerAck）就省下一整轮云 token，摘不掉自动回落云端。
   *   c2cLocal=false / onlyUnmentioned=true 仍然可用，含义变成"连简单话也不许本地抢"。
   */
  onlyUnmentioned: false,
  c2cLocal: true,
  /**
   * 单脑仲裁窗口（毫秒）：云端在这个窗口内被放行过 / 刚说完，本地就不插嘴。
   * 0 = 关闭仲裁（想复现"左右脑互搏"时用）。
   * 12 秒的依据：云端一回合（含工具调用）通常 3~10 秒，窗口盖住一个回合即可。
   */
  brainHoldMs: 12000,
  systemPrompt: '',        // 空 = 用 local-answer 内置人设
};

/** 解析数据根（环境变量优先，便于测试隔离） */
export function dataRootOf(cfg) {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  return (cfg && cfg.dataRoot) || __repoRoot() + "/dshqqbot";
}

export function configPath(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot-extensions', CONFIG_NAME);
}

/** 读配置：文件不存在就用默认值（不写盘），字段缺失用默认值补齐 */
export function loadConfig(dataRoot) {
  const def = { ...DEFAULTS, dataRoot };
  try {
    const p = configPath(dataRoot);
    if (!existsSync(p)) return def;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object') return def;
    // ★ 这里踩过坑：原来只拷贝 DEFAULTS 里有的键 ⇒ 配置文件里那些"策略参数"
    //   （minIntervalMs / maxPerWindow / allowUnmentioned / systemPrompt …）
    //   被静默丢掉，改配置等于没改。现在反过来：文件里的键**全部生效**。
    const out = { ...def, ...raw };
    out.dataRoot = dataRoot;
    return out;
  } catch {
    return def;
  }
}

/** 写配置（给脚本/工具用） */
export function saveConfig(dataRoot, patch) {
  const p = configPath(dataRoot);
  try {
    const cur = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
    const next = { ...DEFAULTS, ...(cur && typeof cur === 'object' ? cur : {}), ...(patch || {}) };
    delete next.dataRoot;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
    return { ok: true, path: p, config: next };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function urlOf(cfg, path) {
  const base = String(cfg.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
  return base + path;
}

/**
 * 走 OpenAI 兼容协议吗？
 *   provider 显式写了就听它的；没写就看 baseUrl 是不是以 /v1 结尾
 *   （Strata 8080/v1、LM Studio 1234/v1、各种中转都是这个形状）。
 */
export function useOpenAI(cfg) {
  const p = String((cfg && cfg.provider) || '').toLowerCase();
  if (p === 'openai') return true;
  if (p === 'ollama') return false;
  return /\/v1$/.test(String((cfg && cfg.baseUrl) || '').replace(/\/+$/, ''));
}

function authHeaders(cfg) {
  const k = String((cfg && cfg.apiKey) || '').trim();
  return k ? { authorization: 'Bearer ' + k } : {};
}

// ── 判定日志（面板要靠它显示"这条是谁答的"）─────────────────────
/**
 * 为什么要有日志：本地代答不生效时，界面上**什么都看不出来**（用户实测反馈
 * "本地小模型似乎没有生效"）。把每次判定写进 jsonl，面板就能显示
 * "最近 8 条：本地 took=1 / 云端 why=tier:task"，一眼看出是被哪道门挡了。
 */
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_BYTES = 1024 * 1024;   // 轮转后只留尾部 1MB
const LOG_CHECK_EVERY = 32;           // 每 N 次追加才 stat 一次（每条消息都走，别每次都 stat）

export function logFile(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot', 'local-answer-log.jsonl');
}

let _logSinceCheck = 0;

export function appendLog(dataRoot, rec) {
  try {
    const p = logFile(dataRoot);
    mkdirSync(dirname(p), { recursive: true });
    const line = JSON.stringify({
      ts: Date.now(),
      by: String(rec.by || 'cloud'),
      why: String(rec.why || ''),
      model: String(rec.model || ''),
      ms: Number(rec.ms || 0),
      scope: String(rec.scope || ''),
      text: String(rec.text || '').slice(0, 120),
      reply: String(rec.reply || '').slice(0, 120),
    }) + '\n';
    // 先追加（快），再按需轮转
    writeFileSync(p, line, { encoding: 'utf8', flag: 'a' });
    // 2026-12-18 修：原来这里每次都 readFileSync 整个文件判大小，
    // 609KB / 2372 行 ⇒ 每写 263 字节先读 610KB（放大 2372 倍），
    // 而它在 local-answer.mjs 里是**每条消息必经**。
    // 改成：每 LOG_CHECK_EVERY 次才 stat 一次；轮转只读尾部 1MB，
    // 且用 tmp + rename 原子替换（避免进程被杀留下一半文件）。
    if (++_logSinceCheck < LOG_CHECK_EVERY) return true;
    _logSinceCheck = 0;
    try {
      if (statSync(p).size <= LOG_MAX_BYTES) return true;
      const buf = readFileSync(p);                       // 只可能读到 <=2MB+
      const from = Math.max(0, buf.length - LOG_KEEP_BYTES);
      let tail = buf.subarray(from).toString('utf8');
      const nl = tail.indexOf('\n');                     // 丢掉被切断的首行
      if (nl >= 0) tail = tail.slice(nl + 1);
      const tmp = p + '.tmp';
      writeFileSync(tmp, tail, 'utf8');
      renameSync(tmp, p);
    } catch { /* 轮转失败不影响记录 */ }
    return true;
  } catch { return false; }
}

/** 读最近 N 条判定（面板用；新的在后面） */
export function readLog(dataRoot, limit = 10) {
  try {
    const p = logFile(dataRoot);
    if (!existsSync(p)) return [];
    const n = Math.max(1, Math.min(200, Number(limit) || 10));
    // 只读尾部：面板最多要 200 条，按平均 264 字节估算 200 条 ≈ 53KB，留 256KB 足够
    const size = statSync(p).size;
    const window = Math.min(size, 256 * 1024);
    let text;
    if (size <= window) {
      text = readFileSync(p, 'utf8');
    } else {
      const fd = openSync(p, 'r');
      try {
        const buf = Buffer.alloc(window);
        readSync(fd, buf, 0, window, size - window);
        text = buf.toString('utf8');
        const nl = text.indexOf('\n');                   // 丢掉被切断的首行
        if (nl >= 0) text = text.slice(nl + 1);
      } finally { closeSync(fd); }
    }
    const lines = text.split('\n').filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/** 带超时的 fetch（Node 自带 AbortController） */
async function timedFetch(url, opts = {}, timeoutMs = 6000) {
  const ac = new AbortController();
  const t = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, Math.max(500, timeoutMs));
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

// ── 健康检查（带缓存） ─────────────────────────────────────────────
// 缓存按 **baseUrl** 分桶（2026-10-23 修：原来只有一个全局槽，测过一个坏地址之后
// 好地址的检查结果会被那次的失败污染 5 秒，表现为"模型明明起着却说离线"）。
let _health = { key: '', at: 0, ok: false, models: [], error: null };

/**
 * 探测 Ollama 是否活着、模型是否已拉下来。
 * @returns {{ok:boolean, models:string[], hasModel:boolean, error:string|null}}
 */
export async function health(cfg, force = false, opts = {}) {
  const now = Date.now();
  const ttl = Number(cfg && cfg.healthTtlMs) || DEFAULTS.healthTtlMs;
  const oa = useOpenAI(cfg);
  const key = String(urlOf(cfg, oa ? '/models' : '/api/tags'));
  if (!force && _health.at && _health.key === key && now - _health.at < ttl) {
    return { ..._health, hasModel: _health.models.includes(String(cfg?.model || DEFAULTS.model)) };
  }
  let ok = false;
  let models = [];
  let error = null;
  try {
    const res = await timedFetch(key, { method: 'GET', headers: authHeaders(cfg) }, 2500);
    if (!res.ok) {
      error = 'HTTP ' + res.status;
    } else {
      const j = await res.json();
      models = oa
        ? (Array.isArray(j?.data) ? j.data.map((m) => String(m?.id || '')).filter(Boolean) : [])
        : (Array.isArray(j?.models) ? j.models.map((m) => String(m?.name || '')).filter(Boolean) : []);
      ok = true;
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  // ★ 2026-12-09（阶段 0）：**探测不再有副作用**。
  //   老行为：health() 不通就 tryStartStrata()，于是"看一眼模型在不在"会把 20G 引擎点着，
  //   云端答完后本地又冷启 68s 跑一遍（doc: docs/arch-v3/00-stage0-audit.md §3.10）。
  //   现在只有调用方显式 health(cfg, true, { allowStart: true }) 才允许拉起，
  //   普通聊天/面板/摘要一律只读。
  let started = false;
  if (!ok && opts && opts.allowStart === true) {
    started = oa ? tryStartStrata(cfg) : tryStartOllama(cfg);
  }
  _health = { key, at: now, ok, models, error, started };
  return { ok, models, error, started, hasModel: models.includes(String(cfg?.model || DEFAULTS.model)) };
}

let _autoStartAt = 0;
let _strataStartAt = 0;
/**
 * OpenAI 兼容的本机端点（strata 8080）没起来时，用配置里的 autoStartCmd 拉起。
 * 为什么要有：Qwen4 空闲会被脚本 stop 掉释放显存（"用了再唤醒"），
 * 下一条消息进来时如果这里不拉起，就会一直回落云端，本地模型等于白装。
 * 同样 60 秒限频，拉不起来照常降级。
 */
function tryStartStrata(cfg) {
  try {
    const cmd = String(cfg?.autoStartCmd || '').trim();
    if (!cmd) return false;
    const now = Date.now();
    if (now - _strataStartAt < 60_000) return false;
    _strataStartAt = now;
    const p = spawn('cmd.exe', ['/c', 'start', '', '/min', cmd], { detached: true, stdio: 'ignore', windowsHide: true });
    p.unref();
    return true;
  } catch { return false; }
}

/** 记一次"本地端点被用过"——服务脚本靠它的 mtime 判断空闲多久 */

/**
 * 尝试把 Ollama 拉起来（仅 ollama 协议；OpenAI 兼容端点不碰）。
 * 依次试：OLLAMA_EXE 环境变量 → PATH 里的 ollama → 桌面版默认安装位置。
 */
function tryStartOllama(cfg) {
  try {
    if (String(cfg?.provider || '').toLowerCase() === 'openai' || useOpenAI(cfg)) return false;
    if (cfg?.autoStartOllama === false) return false;
    const now = Date.now();
    if (now - _autoStartAt < 60_000) return false;
    _autoStartAt = now;
    const local = process.env.LOCALAPPDATA || '';
    // 顺序很重要：桌面版 `ollama app.exe`（托盘常驻）优先。
    // 实测直接 `ollama serve` 会随父进程退出，端口过几秒又没了 —— 这正是 12-04 整晚"本地离线"的根因。
    const cands = [
      process.env.OLLAMA_EXE,
      local ? join(local, 'Programs', 'Ollama', 'ollama app.exe') : '',
      local ? join(local, 'Programs', 'Ollama', 'ollama.exe') : '',
      'ollama',
    ].filter(Boolean);
    for (const exe of cands) {
      try {
        const isApp = /ollama app\.exe$/i.test(exe);
        const p = spawn(exe, isApp ? [] : ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
        p.unref();
        return true;
      } catch { /* 试下一个 */ }
    }
  } catch { /* 自愈失败就照常降级 */ }
  return false;
}

/** 测试用：清空健康缓存 */
export function resetHealthCache() {
  _health = { key: '', at: 0, ok: false, models: [], error: null };
}

/**
 * 调 /api/chat（非流式）。
 * @param {object} p
 * @param {Array<{role:string,content:string}>} p.messages
 * @param {object} [p.cfg]
 * @returns {Promise<{ok:boolean, text?:string, ms?:number, model?:string, error?:string}>}
 */
export async function chat({ messages, cfg, model, timeoutMs, maxTokens, temperature, format, traceMeta } = {}) {
  const c = cfg || loadConfig(dataRootOf());
  const started = Date.now();
  // 阶段 0：每次模型调用都留一条可追溯记录（谁、为什么、哪个模型、多久、成没成）
  const _callId = newId('call');
  const _meta = traceMeta && typeof traceMeta === 'object' ? traceMeta : {};
  const _log = (extra) => traceCall({
    event: 'model_call', execution_id: _callId, task_source: String(_meta.task_source || 'ext-hook'),
    turn_id: String(_meta.turn_id || ''), task_id: String(_meta.task_id || ''),
    request_id: String(_meta.request_id || ''), model_provider: 'strata',
    model_id: String(model || (c && c.model) || ''), ...extra,
  });
  // [qqbot-mod] ollama-prefix 2026-10-27：配置里允许写 'ollama:qwen2.5:7b'（说明自己也是这么写的），
  //   但 ollama API 不认这个前缀 —— digest 历史切片就因此 404 秒失败（10-24 后切片再没长过）。
  //   统一在入口剥掉，写不写前缀都通。
  const wantModel = String(model || c.model || DEFAULTS.model).replace(/^ollama:/, '');
  // 常驻策略：默认 0（生成完即离开显存）；游戏/配音期间被 pin 住才给 10m
  // 2026-12-22：residency 里不再有 stopCmd（那个字段指向打包机路径，已从配置删掉）。
  // model-policy.tick 在没有 stopCmd 时会走 Ollama 的 /api/ps + unload ——
  // 若不让它知道当前端点是 Strata(8080)，它就会默认去 11434 把 Ollama 的 embedding/视觉模型卸掉。
  // 这里把当前 baseUrl 传进去（去掉 /v1 后缀）；非 Ollama 端点 /api/ps 404 → 不动作。
  const _policyBase = String(c.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '');
  ensureWatcher(() => ({ ...(c.residency || DEFAULTS.residency), baseUrl: _policyBase }));
  const keepAlive = keepAliveFor({ residency: { ...DEFAULTS.residency, ...(c.residency || {}) } });
  try {
    const oa = useOpenAI(c);
    const msgs = Array.isArray(messages) ? messages : [];
    const temp = typeof temperature === 'number' ? temperature : c.temperature;
    const cap = typeof maxTokens === 'number' ? maxTokens : c.maxTokens;
    // ★ 2026-12-02 修（本地代答"永远空回复"）：Strata/qwen3.6 默认开思考，
    //   48 token 全被 reasoning 吃掉 → content 空 → local-answer 判 'empty' 回落云端。
    //   本机端点(127.0.0.1/localhost)一律显式关思考；云端点不加这两个字段(严格的服务会 400)。
    const localEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/i.test(String(c.baseUrl || ''));
    const noThink = localEndpoint ? { enable_thinking: false, chat_template_kwargs: { enable_thinking: false } } : {};
    // OpenAI 兼容端（Strata 8080 / vLLM / LM Studio / 中转）走 /v1/chat/completions；
    // 老的 Ollama 路径保持原样，两边字段名不同但都只依赖 Node 自带 fetch。
    const body = oa
      ? {
          model: wantModel,
          messages: msgs,
          stream: false,
          temperature: temp,
          top_p: c.topP,
          max_tokens: cap,
          ...noThink,
          ...(format === 'json' ? { response_format: { type: 'json_object' } } : {}),
        }
      : {
          model: wantModel,
          messages: msgs,
          stream: false,
          // ★ 2026-12-03（换默认本地模型那天踩的）：qwen3 系（含 huihui abliterated）
          //   默认先"想"一大段，48 token 全被 thinking 吃光 → content 空 → 本地代答永远
          //   判 empty 回落云端。Ollama 认 think:false，但对 llama 系模型传它会报错，
          //   所以只对会思考的模型开。
          ...(/qwen3|qwq|huihui|deepseek|r1|muu-8b/i.test(wantModel) ? { think: false } : {}),
          // Ollama 的结构化输出：写脚本时传 'json'，解析成功率明显高
          ...(format ? { format } : {}),
          // ★ 2026-10-26：不再无条件常驻。没被 pin → '0'（显存立刻释放），
          //   被游戏/配音 pin 住 → '10m'（多轮不冷启）。见 lib/model-policy.mjs
          keep_alive: keepAlive,
          options: {
            temperature: temp,
            top_p: c.topP,
            top_k: 40,
            min_p: 0.05,
            num_predict: cap,
            // 2026-12-05 实测：repeat_penalty 抬到 1.25 会让 8B 发散成长篇（"我刚跑完步…"），
            // 真正管住短话的是低温 + top_k 收窄，所以这里回退成 1.0。
            repeat_penalty: 1.0,
          },
        };
    const wakeHeaders = localEndpoint ? { 'x-wake-allow': '1' } : {};
    let res = await timedFetch(urlOf(c, oa ? '/chat/completions' : '/api/chat'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders(c), ...wakeHeaders },
      body: JSON.stringify(body),
    }, typeof timeoutMs === 'number' ? timeoutMs : c.timeoutMs);
    // 本地代理的冷启约定——带 x-wake-allow 时，代理会先回 503（已在后台加载），
    // 等 retry-after 再重试一次就能接上。没有这个重试，第一条简单消息永远回落云端，
    // 用户看到的就是「本地算力没在工作」。
    if (!res.ok && localEndpoint && res.status === 503) {
      const retryAfter = Number(res.headers.get('retry-after') || 0);
      if (retryAfter > 0) {
        await new Promise((r) => setTimeout(r, Math.min(Math.max(retryAfter * 1000, 1000), 60000)));
        res = await timedFetch(urlOf(c, oa ? '/chat/completions' : '/api/chat'), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders(c), ...wakeHeaders },
          body: JSON.stringify(body),
        }, typeof timeoutMs === 'number' ? timeoutMs : c.timeoutMs);
      }
    }
    if (!res.ok) {
      const hint = res.status === 404
        ? (oa ? '模型不存在(端点没这个模型: ' + wantModel + ')' : '模型不存在(需要 ollama pull ' + wantModel + ')')
        : 'HTTP ' + res.status;
      noteUse('chat', wantModel);
      _log({ state: 'failed', error: hint, ms: Date.now() - started });
      return { ok: false, error: hint, ms: Date.now() - started, model: wantModel };
    }
    const j = await res.json();
    noteUse('chat', wantModel);
    const text = String(oa ? (j?.choices?.[0]?.message?.content || '') : (j?.message?.content || '')).trim();
    // 两边都回真实 token 数：Ollama 用 prompt_eval_count/eval_count，OpenAI 用 usage.*
    const usage = oa
      ? {
          promptTokens: Number(j?.usage?.prompt_tokens) || 0,
          completionTokens: Number(j?.usage?.completion_tokens) || 0,
        }
      : {
          promptTokens: Number(j?.prompt_eval_count) || 0,
          completionTokens: Number(j?.eval_count) || 0,
        };
    if (!text) {
      _log({ state: 'failed', error: 'empty', ms: Date.now() - started, usage });
      return { ok: false, error: 'empty', ms: Date.now() - started, model: wantModel, usage };
    }
    _log({ state: 'completed', ms: Date.now() - started, usage, output_chars: text.length });
    return { ok: true, text, ms: Date.now() - started, model: wantModel, usage };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const friendly = /abort/i.test(msg) ? 'timeout' : msg;
    _log({ state: 'failed', error: friendly, ms: Date.now() - started });
    return { ok: false, error: friendly, ms: Date.now() - started, model: wantModel };
  }
}

/** 一句话问答的便捷封装（单轮） */
export async function ask(prompt, { system, cfg, model, timeoutMs, maxTokens } = {}) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt || '') });
  return chat({ messages, cfg, model, timeoutMs, maxTokens });
}

/** 预热：把模型加载进内存（避免第一条消息等 3~5 秒加载） */
export async function warmup(cfg, model) {
  const started = Date.now();
  const r = await chat({
    messages: [{ role: 'user', content: '咕' }],
    cfg,
    model,
    maxTokens: 4,
    timeoutMs: 60000,
  });
  return { ok: r.ok, ms: Date.now() - started, error: r.error || null };
}

/**
 * 把模型从显存里卸掉（keep_alive=0）。
 *
 * 为什么需要：RTX 3060 只有 6GB，qwen2.5:7b 量化占 ~5GB、sd-turbo 占 ~4GB，
 * 两个一起挂在显存里必然 `CUDA out of memory`。
 * 出图前先把它请出去，画完下一次对话它会自己冷启动回来（~7 秒，只付一次）。
 */
export async function unload(cfg, model) {
  try {
    const c = cfg || loadConfig(dataRootOf());
    // OpenAI 兼容端没有「卸载模型」的概念（Strata/vLLM 自己管显存），直接跳过
    if (useOpenAI(c)) return { ok: false, error: 'not-supported-by-provider' };
    const m = String(model || c.model || '').trim();
    if (!m) return { ok: false, error: 'no-model' };
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 4000);
    const r = await fetch(urlOf(c, '/api/generate'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: m, keep_alive: 0 }),
      signal: ac.signal,
    });
    clearTimeout(t);
    return { ok: r.ok };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 状态汇总（给面板/脚本用） */
export async function status(cfg, force = false) {
  const c = cfg || loadConfig(dataRootOf());
  const h = await health(c, force);
  return {
    enabled: c.enabled !== false,
    baseUrl: c.baseUrl,
    model: c.model,
    timeoutMs: c.timeoutMs,
    serverUp: h.ok,
    models: h.models,
    hasModel: h.hasModel,
    error: h.error,
    residency: await policySnapshot(c.baseUrl),
  };
}
