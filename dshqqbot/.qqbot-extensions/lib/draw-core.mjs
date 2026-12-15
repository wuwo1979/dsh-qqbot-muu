import { existsSync as __existsSync } from 'node:fs'
const __repoRoot = (() => {
  let cached = ''
  const norm = (p) => String(p || '').split(String.fromCharCode(92)).join('/')
  return () => {
    if (cached) return cached
    const cands = []
    const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
    if (env) cands.push(norm(env))
    try {
      let here = decodeURIComponent(new URL('.', import.meta.url).pathname)
      if (here[0] === '/' && here[2] === ':') here = here.slice(1)
      here = norm(here).replace(/\/+$/, '')
      let d = here
      for (let i = 0; i < 6; i += 1) {
        if (!d) break
        cands.push(d)
        const k = d.lastIndexOf('/')
        d = k > 0 ? d.slice(0, k) : ''
      }
    } catch { /* noop */ }
    try { cands.push(norm(process.cwd())) } catch { /* noop */ }
    for (const c of cands) {
      try {
        if (c && (__existsSync(c + '/qqbot-mod/muu-shared.mjs') || __existsSync(c + '/dshqqbot'))) { cached = c; return cached }
      } catch { /* noop */ }
    }
    cached = norm(cands.find(Boolean) || '.')
    return cached
  }
})()
/**
 * draw-core.mjs — 本地文生图（sd-turbo，走常驻 python 微服务）
 *
 * 为什么是"常驻服务 + HTTP"而不是"每张图 spawn 一次 python"：
 *   diffusers 加载 sd-turbo 要 5~15 秒，一次一张等于每张都重付这笔钱。
 *   常驻后：首张 ~2 秒，之后每张 0.5~2 秒（RTX 3060 / 512px / 2 步）。
 *
 * 与沙箱的相处方式：
 *   宿主进程里 spawn 子进程**不允许管道 stdio**（拿不到 stdout），
 *   所以 python 那边不打印结果，结果一律走 HTTP 响应；spawn 时 `stdio:'ignore'`。
 *
 * 配置：`{dataRoot}/.qqbot-extensions/draw-config.json`
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const CONFIG_NAME = 'draw-config.json';

export const DEFAULTS = {
  enabled: true,
  // 画画的 python：优先用专门的 venv（不污染 Anaconda 基环境）
  pythonBin: __repoRoot() + "/.venv-draw/Scripts/python.exe",
  serverScript: __repoRoot() + "/qqbot-mod/scripts/sd_server.py",
  // 默认用 SD1.5 动漫模型（单文件）：sd-turbo 2 步出来的图糊得没法看
  modelDir: __repoRoot() + "/.models/counterfeit3/Counterfeit-V3.0_fix_fp16.safetensors",
  baseUrl: 'http://127.0.0.1:7861',
  /**
   * 出图后端：
   *   sdserver = 旧的 7861 python 微服务（SD1.5 Counterfeit，768px 6 秒，画质一般）
   *   comfyui  = 直接打 ComfyUI 8191 的 FLUX.1-schnell GGUF（1024px 约 50 秒，画质强很多）
   * 选 comfyui 后 baseUrl/sd* 全部不参与，走 comfyUrl。
   */
  backend: 'sdserver',
  comfyUrl: 'http://127.0.0.1:8191',
  comfyStartBat: __repoRoot() + "/services/comfyui/start_comfyui_8191.bat",
  comfyUnet: 'flux1-schnell-Q6_K.gguf',
  comfyClipL: 'clip_l.safetensors',
  comfyT5: 't5-v1_1-xxl-encoder-Q5_K_M.gguf',
  comfyVae: 'ae.safetensors',
  comfySteps: 4,
  /** 架构：flux(UnetLoaderGGUF+DualCLIPLoader) | qwen(Qwen-Image-2512，CLIPLoader type=qwen_image) | krea2(Krea 2 Turbo FP8，UNETLoader) */
  comfyArch: 'flux',
  /** qwen 档的文本塔与 CFG/Shift（flux 档不用这几个键） */
  comfyTe: '',
  comfyCfg: 2.5,
  comfyShift: 3.1,
  /** FLUX dev / krea 的提示词遵循强度（schnell 保持 0，不加 FluxGuidance 节点） */
  comfyGuidance: 0,
  /** 单张图最多等多久（首次含加载） */
  timeoutMs: 120000,
  /** 启动服务后等它把模型加载完的上限 */
  bootWaitMs: 120000,
  width: 512,
  height: 512,
  steps: 24,
  /** CFG：SD1.5 用 7；turbo/lcm 类模型由服务端强制 0 */
  cfg: 7,
  /** 画风锚点：固定放在 prompt 最前面。默认对齐工作流样张的 Krea2 日系线稿+硬赛璐璐风格。 */
  stylePrefix: 'Render everything in a highly atmospheric and cinematic anime style with delicate thin clean lineart, crisp cel shading, and fine linework on both the character and the background.',
  /** 画风后缀（旧 SD 动漫档可按需补；默认不再加泛化质量词，避免把 Krea2 拉回厚涂/3D） */
  styleSuffix: '',
  /** 负面词（SD1.5 动漫模型必须喂，否则十指/多手） */
  negative: 'lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry, ugly, deformed, extra limbs',
  /** 中文 → 英文 prompt 的本地模型（空 = 用 local-llm 的默认模型） */
  translateModel: '',
  maxPromptChars: 300,
  /**
   * 模型档位（6GB 显存的现实约束）：
   *   profiles.<name> = { modelDir, steps, cfg, width, height, vae, lowvram, styleSuffix, negative }
   *   activeProfile 选中哪一档；把更好的单文件模型塞进 modelDir 就能升级，不用改代码。
   */
  profiles: {},
  activeProfile: '',
  /** 外挂 VAE（fp16 VAE 能明显改善 SD1.5 偏灰/糊；空 = 用模型自带） */
  vae: '',
  /** 6GB 卡爆显存时打开：模型分块驻留 CPU（慢一些但不 OOM） */
  lowvram: false,
  /** LoRA 列表：[{path, weight}]，本地小改装（画风/角色一致性）靠它，不用重训底座 */
  loras: [],
};

/** 解析数据根（与其它扩展同口径） */
export function dataRootOf(cfg) {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  return (cfg && cfg.dataRoot) || __repoRoot() + "/dshqqbot";
}

export function configPath(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot-extensions', CONFIG_NAME);
}

export function loadConfig(dataRoot) {
  const def = { ...DEFAULTS };
  try {
    const p = configPath(dataRootOf(dataRoot));
    if (!existsSync(p)) return { dataRoot: dataRootOf(dataRoot), ...def };
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const merged = { ...def, ...(raw && typeof raw === 'object' ? raw : {}) };
    // 档位覆盖：activeProfile 里的字段优先（模型/步数/CFG/VAE/offload 一起切）
    const profiles = merged.profiles && typeof merged.profiles === 'object' ? merged.profiles : {};
    const active = String(merged.activeProfile || '').trim();
    if (active && profiles[active] && typeof profiles[active] === 'object') {
      const pick = { ...profiles[active] };
      delete pick['_说明'];
      Object.assign(merged, pick);
      merged.activeProfile = active;
    }
    return { ...merged, dataRoot: dataRootOf(dataRoot) };
  } catch {
    return { dataRoot: dataRootOf(dataRoot), ...def };
  }
}

/** 可用的档位名（面板/测试用） */
export function listProfiles(cfg) {
  const p = cfg && cfg.profiles && typeof cfg.profiles === 'object' ? cfg.profiles : {};
  return Object.keys(p);
}

/**
 * 取某个档位的覆盖字段（2026-11-27「按需切换」）：
 * activeProfile 是**写死在配置里的默认档**；这个函数给单次调用用，
 * 不改配置文件、不影响其它人，只把这一个请求切到指定档（例如认真画时才用 qwen）。
 * 未知档位返回 null，调用方要回一份「有哪些档」的错误，别静默退化。
 */
export function applyProfileTo(cfg, name) {
  const profiles = cfg && cfg.profiles && typeof cfg.profiles === 'object' ? cfg.profiles : {};
  const key = String(name || '').trim();
  if (!key || !profiles[key] || typeof profiles[key] !== 'object') return null;
  const o = { ...profiles[key] };
  delete o['_说明'];
  return { name: key, overrides: o };
}

export function saveConfig(dataRoot, patch) {
  try {
    const p = configPath(dataRootOf(dataRoot));
    const cur = loadConfig(dataRoot);
    const next = { ...cur, ...(patch || {}) };
    delete next.dataRoot;
    mkdirSync(join(String(dataRootOf(dataRoot)), '.qqbot-extensions'), { recursive: true });
    writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/** 探一下服务在不在（1.5 秒超时，绝不阻塞消息链） */
export async function health(cfg) {
  const c = cfg || loadConfig();
  if (isComfy(c)) return comfyHealth(c);
  const url = String(c.baseUrl || '').replace(/\/+$/, '') + '/health';
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);
    const r = await fetch(url, { signal: ac.signal });
    clearTimeout(t);
    if (!r.ok) return { ok: false, reason: 'http-' + r.status, baseUrl: c.baseUrl };
    const j = await r.json();
    return { ok: true, loaded: j.loaded === true, device: String(j.device || ''), model: String(j.model || ''), kind: String(j.kind || ''), steps: num(j.steps, 0), cfg: num(j.cfg, 0), error: String(j.error || ''), baseUrl: c.baseUrl };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), baseUrl: c.baseUrl };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isComfy = (c) => String((c && c.backend) || '').toLowerCase() === 'comfyui';
const comfyBase = (c) => String((c && c.comfyUrl) || 'http://127.0.0.1:8191').replace(/\/+$/, '');

/** ComfyUI 版的探活：/system_stats 能回就算活着（模型是否在显存由它自己调度） */
async function comfyHealth(c) {
  const base = comfyBase(c);
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 2000);
    const r = await fetch(base + '/system_stats', { signal: ac.signal });
    clearTimeout(t);
    if (!r.ok) return { ok: false, reason: 'http-' + r.status, baseUrl: base };
    return {
      ok: true, loaded: true, device: 'cuda', kind: 'comfyui',
      model: String(c.comfyUnet || 'flux'), steps: num(c.comfySteps, 4), cfg: 1,
      error: '', baseUrl: base,
    };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), baseUrl: base };
  }
}

/** ComfyUI 没起就用本地 bat 拉起来（窗口隐藏、detached，不随扩展卸载而死） */
async function ensureComfy(c, log) {
  if ((await comfyHealth(c)).ok) return { ok: true, started: false, device: 'cuda' };
  const bat = String(c.comfyStartBat || '');
  if (!bat || !existsSync(bat)) return { ok: false, reason: 'comfy-down: ' + (bat || '(no comfyStartBat)') };
  await freeLlm(c, log);
  try {
    log?.('info', `[draw] ComfyUI 没起，后台启动：${bat}`);
    const child = spawn('cmd', ['/c', bat], { stdio: 'ignore', detached: true, windowsHide: true, env: process.env });
    child.unref();
  } catch (e) {
    return { ok: false, reason: 'spawn-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }
  const until = Date.now() + num(c.bootWaitMs, 120000);
  while (Date.now() < until) {
    await sleep(3000);
    if ((await comfyHealth(c)).ok) return { ok: true, started: true, device: 'cuda' };
  }
  return { ok: false, reason: 'comfy-boot-timeout' };
}

/** 服务里正跑着的是不是配置里这个模型（比 basename，忽略路径分隔符/大小写） */
function sameModel(serverModel, wantModel) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean).pop() || '';
  const a = norm(serverModel);
  const b = norm(wantModel);
  if (!a || !b) return true; // 问不出来就别瞎重启
  return a === b;
}

/**
 * 向算力面板（8199）要一张 GPU 凭证。
 * 拿到凭证 = 面板已经腾退本地 LLM、按实测预算校验过显存、并把调度状态切到
 * IMAGE_VIDEO_PRIORITY；出图结束必须 jobRelease 还回去，否则 Strata 不会自己回显存。
 * 面板没起 = degraded，调用方走老路径（只 freeLlm），绝不因为面板缺失卡住出图。
 */
const computePanel = () => String(process.env.COMPUTE_PANEL || 'http://127.0.0.1:8199').replace(/\/+$/, '');

async function jobAcquire(kind, c) {
  const panel = computePanel();
  try {
    const r = await fetch(panel + '/api/job/acquire', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, backend: 'comfyui' }),
      signal: AbortSignal.timeout(num(c?.jobAcquireTimeoutMs, 180000)),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j?.ok) {
      return { ok: false, degraded: false, reason: j?.message || ('http-' + r.status) };
    }
    return { ok: true, token: j.token, panel, mode: j?.job?.mode, plan: j?.plan };
  } catch (e) {
    return { ok: false, degraded: true, reason: e instanceof Error ? e.message : String(e) };
  }
}

async function jobRelease(credit) {
  if (!credit?.ok || !credit.token) return;
  try {
    await fetch(String(credit.panel) + '/api/job/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: credit.token, reason: 'draw-core' }),
      signal: AbortSignal.timeout(120000),
    });
  } catch {
    /* 收尾失败不影响出图结果：面板看门狗到点会自己回收凭证 */
  }
}

/**
 * 出图前把 Ollama 的模型从显存里请出去（6GB 卡上两个模型不能共存）。
 * 失败一律忽略 —— 显存够的机器根本不需要这一步。
 */
async function freeLlm(cfg, log) {
  if (cfg.freeLlmBeforeDraw === false) return;
  try {
    const llm = await import('./local-llm.mjs');
    const lcfg = llm.loadConfig(dataRootOf(cfg));
    const h = await llm.health(lcfg);
    if (!h.ok || !h.hasModel) return;
    const r = await llm.unload(lcfg);
    if (r?.ok) log?.('info', '[draw] 已把本地模型挪出显存（给 sd-turbo 腾地方）');
  } catch {
    /* 忽略 */
  }
}

/**
 * 确保服务在跑且模型已加载。
 * @returns {Promise<{ok:boolean, started?:boolean, reason?:string, device?:string}>}
 */
export async function ensure(cfg, log) {
  const c = cfg || loadConfig();
  if (isComfy(c)) return ensureComfy(c, log);
  const h = await health(c);

  // 换了模型（面板/配置里改了 modelDir）→ 把旧服务关掉重起，否则还在画旧模型
  if (h.ok && sameModel(h.model, c.modelDir) === false) {
    log?.('info', `[draw] 模型变了（服务在跑 ${h.model}），重启出图服务：${c.modelDir}`);
    await stopServer(c);
    await sleep(400);
  } else if (h.ok && h.loaded) {
    return { ok: true, started: false, device: h.device };
  } else if (h.ok && !h.loaded) {
    // 服务起了但还在加载模型（正常：冷启 10~20 秒）
    if (!h.error) {
      const okBoot = await waitLoaded(c);
      if (okBoot.ok) return { ok: true, started: false, device: okBoot.device };
      return { ok: false, reason: okBoot.reason || 'loading-timeout' };
    }
    return { ok: false, reason: 'load-failed: ' + h.error };
  }

  // 服务不在 → 先腾显存，再起一个（detached：不阻塞、不随扩展卸载而死）
  await freeLlm(c, log);
  const py = String(c.pythonBin || '');
  const script = String(c.serverScript || '');
  if (!py || !existsSync(py)) return { ok: false, reason: 'no-python: ' + py };
  if (!script || !existsSync(script)) return { ok: false, reason: 'no-server-script: ' + script };
  if (!existsSync(String(c.modelDir || ''))) return { ok: false, reason: 'no-model-dir: ' + c.modelDir };

  const port = String(c.baseUrl || '').split(':').pop();
  const args = [script, '--model', String(c.modelDir), '--port', String(num(port, 7861)),
    '--outdir', join(String(c.dataRoot || dataRootOf(c)), '.qqbot', 'draw')];
  if (String(c.vae || '').trim()) args.push('--vae', String(c.vae));
  if (c.lowvram === true) args.push('--lowvram');
  for (const l of (Array.isArray(c.loras) ? c.loras : [])) {
    const path = typeof l === 'string' ? l : String(l?.path || '');
    if (!path || !existsSync(path)) continue;
    const weight = typeof l === 'object' && Number(l?.weight) > 0 ? Number(l.weight) : 0.8;
    args.push('--lora', path + '@' + weight);
  }
  try {
    log?.('info', `[draw] 启动本地出图服务：${py} ${args.join(' ')}`);
    const child = spawn(py, args, { stdio: 'ignore', detached: true, windowsHide: true, env: process.env });
    child.unref();
  } catch (e) {
    return { ok: false, reason: 'spawn-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }

  const boot = await waitLoaded(c);
  if (boot.ok) return { ok: true, started: true, device: boot.device };
  return { ok: false, reason: boot.reason || 'boot-timeout' };
}

/** 轮询 /health 直到 loaded 或超时 */
async function waitLoaded(c) {
  const until = Date.now() + num(c.bootWaitMs, 90000);
  let last = '';
  while (Date.now() < until) {
    const h = await health(c);
    if (h.ok && h.loaded) return { ok: true, device: h.device };
    if (h.ok && h.error) return { ok: false, reason: 'load-failed: ' + h.error };
    last = h.ok ? 'loading' : h.reason || 'down';
    await sleep(1200);
  }
  return { ok: false, reason: 'boot-timeout(' + last + ')' };
}

/**
 * 画一张。
 * @param {string} prompt 英文 prompt（中文请先 translatePrompt）
 * @param {{width?:number,height?:number,steps?:number,seed?:number,out?:string,initImage?:string,strength?:number}} opts
 */
export async function draw(prompt, opts = {}, cfg) {
  // cfg 常被调用方当成「只需覆盖 dataRoot」的补丁传进来，所以先垫一层文件配置，
  // 否则 backend/comfyUrl 这类键会被整个丢掉（曾导致 comfyui 后端不生效）。
  const base = loadConfig((cfg && cfg.dataRoot) || (opts.cfg && opts.cfg.dataRoot));
  const c = { ...base, ...(cfg || {}), ...(opts.cfg || {}) };
  // 单次调用指定档位：opts.profile='qwen-image' 只影响这一次，不写回 draw-config.json
  let usedProfile = String(c.activeProfile || '');
  const wantProfile = String(opts.profile || (opts.cfg && opts.cfg.profile) || '').trim();
  if (wantProfile) {
    const picked = applyProfileTo(c, wantProfile);
    if (!picked) return { ok: false, reason: 'unknown-profile: ' + wantProfile, profiles: listProfiles(c) };
    Object.assign(c, picked.overrides);
    usedProfile = picked.name;
  }
  const text = String(prompt || '').trim().slice(0, num(c.maxPromptChars, 300));
  if (!text) return { ok: false, reason: 'empty-prompt' };

  // 统一产出根（2026-11-28）：所有产物只落 F:\qqbot\out\<image|video|audio|text>\<yyyy-MM>\
  //   之前画图默认藏在 {dataRoot}/.qqbot/draw，主人根本找不到；现在和本地模型/SD/工具箱同一个出口。
  const ym = new Date().toISOString().slice(0, 7);
  const dir = join(__repoRoot(), 'out', 'image', ym);
  try { mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  const out = opts.out || join(dir, `draw-${Date.now()}.png`);
  if (isComfy(c)) return { ...(await drawComfy(text, opts, c, out)), profile: usedProfile };

  const ready = await ensure(c);
  if (!ready.ok) return { ok: false, reason: 'server: ' + (ready.reason || '?') };

  const negBase = String(c.negative || '');
  const negExtra = String(opts.negative || '');
  const body = {
    prompt: styledPrompt(c, text),
    negative: [negBase, negExtra].filter(Boolean).join(', '),
    width: num(opts.width, num(c.width, 512)),
    height: num(opts.height, num(c.height, 512)),
    steps: num(opts.steps, num(c.steps, 24)),
    cfg: num(opts.cfg, num(c.cfg, 7)),
    seed: num(opts.seed, 0),
    out: out.replace(/\\/g, '/'),
  };
  if (opts.initImage) {
    body.init_image = String(opts.initImage).replace(/\\/g, '/');
    body.strength = num(opts.strength, 0.6);
  }
  const url = String(c.baseUrl || '').replace(/\/+$/, '') + '/draw';
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), num(c.timeoutMs, 120000));
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
    clearTimeout(t);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j?.ok !== true) return { ok: false, reason: 'draw-failed: ' + (j?.error || 'http-' + r.status) };
    const p = String(j.path || out);
    let bytes = 0;
    try { bytes = statSync(p).size; } catch { /* ignore */ }
    return { ok: true, path: p, ms: num(j.ms, 0), seed: num(j.seed, 0), bytes, device: ready.device || '' };
  } catch (e) {
    return { ok: false, reason: 'request-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }
}

/** 统一拼提示词：画风锚点在前，场景/人物在后。Krea2 样张就是这种顺序。 */
function styledPrompt(c, text) {
  const prefix = String(c.stylePrefix || '').trim();
  const suffix = String(c.styleSuffix || '').trim();
  return [prefix, String(text || '').trim(), suffix].filter(Boolean).join(' ');
}

/** FLUX GGUF 工作流（ComfyUI 自带 GGUF 节点；cfg 固定 1）。
 *  蒸馏版 schnell 不吃 guidance/负面词；dev / krea 必须靠 FluxGuidance 节点注入（cfg 仍为 1），
 *  否则 cfg=1 + 没 guidance 会出「灰蒙蒙、不听提示词」的图。comfyGuidance=0 表示不加该节点。
 *
 *  2026-12-08 改成两段式（二采）+ 可选 4x 超分，原因：单段一次成型时细节全靠模型硬扛，
 *  1216x832 的脸和材质明显发糊。现在的链路：
 *    ① 基础采样（构图/主体/光影）→ ② latent 放大 → ③ 低 denoise 二次采样（补细节）
 *    → ④ 可选 4x-UltraSharp（像素空间）→ ⑤ 缩到最终尺寸
 *  二采 denoise 超过 0.6 会改构图，低于 0.3 等于没采，默认 0.42。
 *  超分只跑一次，不要和二采叠加多轮，否则会出现「过度锐化 + 脸变样」。
 */
function comfyFluxWorkflow(c, prompt, negative, w, h, steps, seed, guidance = 0) {
  const twoPass = c.comfyTwoPass !== false;
  const upscaleBy = Math.max(1, Math.min(2, num(c.comfyUpscaleBy, 1.35)));
  const upscaler = String(c.comfyUpscaler || '').trim();
  const refineSteps = Math.max(2, Math.min(20, Math.round(num(c.comfyRefineSteps, 8))));
  const refineDenoise = Math.max(0.15, Math.min(0.65, num(c.comfyRefineDenoise, 0.42)));
  const wf = {
    '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: String(c.comfyUnet || 'flux1-schnell-Q6_K.gguf') } },
    '2': {
      class_type: 'DualCLIPLoaderGGUF',
      inputs: {
        clip_name1: String(c.comfyClipL || 'clip_l.safetensors'),
        clip_name2: String(c.comfyT5 || 't5-v1_1-xxl-encoder-Q5_K_M.gguf'),
        type: 'flux',
      },
    },
    '3': { class_type: 'VAELoader', inputs: { vae_name: String(c.comfyVae || 'ae.safetensors') } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: prompt } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(negative || '') } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: w, height: h, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
        seed, steps, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
      },
    },
  };
  if (num(guidance, 0) > 0) {
    wf['10'] = { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: num(guidance, 0) } };
    wf['7'].inputs.positive = ['10', 0];
  }

  // 第二段：latent 放大 + 低 denoise 重采。步数少是因为起点已经是成图，不是噪声。
  let sampleOut = ['7', 0];
  if (twoPass) {
    wf['20'] = { class_type: 'LatentUpscaleBy', inputs: { samples: ['7', 0], upscale_method: 'bislerp', scale_by: upscaleBy } };
    wf['21'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0], positive: wf['7'].inputs.positive, negative: ['5', 0], latent_image: ['20', 0],
        seed: seed + 1, steps: refineSteps, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: refineDenoise,
      },
    };
    sampleOut = ['21', 0];
  }
  wf['8'] = { class_type: 'VAEDecode', inputs: { samples: sampleOut, vae: ['3', 0] } };

  if (upscaler) {
    wf['30'] = { class_type: 'UpscaleModelLoader', inputs: { model_name: upscaler } };
    wf['31'] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['30', 0], image: ['8', 0] } };
    // 4x 模型出图巨大，等比缩到 comfyFinalMax 的长边，避免几百 MB 的 PNG 和后续发图超时。
    // 必须用 ImageScaleBy（等比），ImageScale 指定固定宽高会把 3:2 压成 1:1（2026-12-08 实测踩过：出图变 2048x2048）。
    const finalMax = Math.max(1024, Math.min(3072, Math.round(num(c.comfyFinalMax, 2048))));
    const longest4 = Math.max(w, h) * upscaleBy * 4;
    wf['32'] = {
      class_type: 'ImageScaleBy',
      inputs: { image: ['31', 0], upscale_method: 'lanczos', scale_by: Math.round((finalMax / longest4) * 10000) / 10000 },
    };
    wf['9'] = { class_type: 'SaveImage', inputs: { images: ['32', 0], filename_prefix: 'qqbot/draw' } };
  } else {
    wf['9'] = { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'qqbot/draw' } };
  }
  return wf;
}

/** Qwen-Image-2512 工作流（comfyArch=qwen 时用）。
 *  和 FLUX 的三处硬区别，别混：①文本塔 CLIPLoader 的 type 必须是 'qwen_image'（不是 flux）；
 *  ②UNET 后必须挂 ModelSamplingAuraFlow(shift≈3.1)，否则画面发灰/过饱和；
 *  ③它是真 CFG 模型（2.5~3.0），走 cfg 而不是 FluxGuidance。
 */
function comfyQwenWorkflow(c, prompt, negative, w, h, steps, seed, cfg = 2.5) {
  return {
    '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: String(c.comfyUnet || 'qwen-image-2512-Q4_K_M.gguf') } },
    '2': {
      class_type: 'CLIPLoader',
      inputs: { clip_name: String(c.comfyTe || 'qwen_2.5_vl_7b_fp8_scaled.safetensors'), type: 'qwen_image', device: 'default' },
    },
    '3': { class_type: 'VAELoader', inputs: { vae_name: String(c.comfyVae || 'qwen_image_vae.safetensors') } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: prompt } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(negative || '') } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: w, height: h, batch_size: 1 } },
    '7': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: num(c.comfyShift, 3.1) } },
    '8': {
      class_type: 'KSampler',
      inputs: {
        model: ['7', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
        seed, steps, cfg: num(cfg, 2.5), sampler_name: 'euler', scheduler: 'simple', denoise: 1,
      },
    },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'qqbot/draw' } },
  };
}

/** Krea 2 Turbo FP8 工作流（comfyArch=krea2 时用），与 config/workflows/krea2-t2i.json 保持一致。
 *  和 FLUX/Qwen 的硬区别：UNETLoader 读 diffusion_models 下的 FP8 权重；CLIPLoader 必须写
 *  type=krea2（Qwen3-VL 4B）；latent 也是 16 通道，继续用 EmptySD3LatentImage；Turbo 8 步、
 *  cfg=1、负向留空。不要加 FluxGuidance，也不要把它当 Qwen 走 qwen_image 文本塔。
 */
function comfyKrea2Workflow(c, prompt, negative, w, h, steps, seed, cfg = 1) {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: String(c.comfyUnet || 'krea2_turbo_fp8.safetensors'), weight_dtype: 'default' } },
    '2': {
      class_type: 'CLIPLoader',
      inputs: { clip_name: String(c.comfyTe || 'qwen3vl_4b_fp8_scaled.safetensors'), type: 'krea2', device: 'default' },
    },
    '3': { class_type: 'VAELoader', inputs: { vae_name: String(c.comfyVae || 'qwen_image_vae.safetensors') } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: prompt } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(negative || '') } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: w, height: h, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
        seed, steps, cfg: num(cfg, 1), sampler_name: 'euler', scheduler: 'simple', denoise: 1,
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'qqbot/krea2' } },
  };
}

/** 走 ComfyUI 出图：抢 GPU 凭证 → 提交 → 轮询 /history → 取回 /view 落盘 → 还凭证 */
async function drawComfy(text, opts, c, out) {
  const credit = await jobAcquire('image', c);
  try {
    return await drawComfyOnce(text, opts, c, out, credit);
  } finally {
    await jobRelease(credit);
  }
}

/** 读一次本机 GPU 状态；读不到返回 null（不影响出图，只影响保护判断）。 */
function gpuSnapshot() {
  try {
    const line = execFileSync('nvidia-smi', [
      '--query-gpu=temperature.gpu,utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim().split(/\r?\n/)[0] || '';
    const [temp, util, used, total] = line.split(',').map((x) => Number(String(x).trim()));
    if (!Number.isFinite(temp)) return null;
    return { temp, util: Number.isFinite(util) ? util : 0, used, total };
  } catch { return null; }
}

/** 从 ComfyUI history 里取真正的执行错误；有错误就不要傻等到超时。 */
function comfyHistoryError(hist) {
  if (!hist) return '';
  const st = hist.status || {};
  if (st.status_str !== 'error' && st.status_str !== 'failed') return '';
  const msgs = Array.isArray(st.messages) ? st.messages : [];
  for (const m of msgs) {
    if (!Array.isArray(m)) continue;
    if (m[0] === 'execution_error' && m[1] && typeof m[1] === 'object') {
      return String(m[1].exception_message || m[1].type || 'execution_error').slice(0, 300);
    }
  }
  return 'execution_error';
}

/** 任务还在 ComfyUI 队列里吗？true/false；查询失败返回 null（不要据此误杀任务）。 */
async function comfyQueueHas(base, pid) {
  try {
    const q = await fetch(base + '/queue', { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
    const all = [...(Array.isArray(q?.queue_running) ? q.queue_running : []),
      ...(Array.isArray(q?.queue_pending) ? q.queue_pending : [])];
    return all.some((row) => JSON.stringify(row).includes(pid));
  } catch { return null; }
}

async function drawComfyOnce(text, opts, c, out, credit) {
  const base = comfyBase(c);
  const ready = await ensureComfy(c);
  if (!ready.ok) return { ok: false, reason: 'server: ' + (ready.reason || '?') };
  // 拿到凭证说明面板已经腾过显存；只有降级（面板没起）时才需要自己 freeLlm
  if (!credit?.ok) await freeLlm(c);

  const snap = (n, d) => {
    const v = Math.round(num(n, d) / 16) * 16;
    return Math.max(256, Math.min(1536, v));
  };
  const w = snap(opts.width, num(c.width, 1024));
  const h = snap(opts.height, num(c.height, 1024));
  const steps = Math.max(1, Math.min(30, Math.round(num(opts.steps, num(c.comfySteps, 4)))));
  const seed = num(opts.seed, 0) > 0 ? Math.round(num(opts.seed, 0)) : Math.floor(Math.random() * 2 ** 31);
  const guidance = num(opts.guidance, num(c.comfyGuidance, 0));
  // comfyArch: flux | qwen | krea2 —— 三条工作流不能互相硬套（文本塔/文本编码器/CFG 都不同）。
  const arch = String(c.comfyArch || 'flux').toLowerCase();
  const prompt = styledPrompt(c, text);
  const neg = String(c.negative || '');
  const wf = arch === 'qwen'
    ? comfyQwenWorkflow(c, prompt, neg, w, h, steps, seed, num(opts.cfg, num(c.comfyCfg, 2.5)))
    : arch === 'krea2'
      ? comfyKrea2Workflow(c, prompt, neg, w, h, steps, seed, num(opts.cfg, num(c.comfyCfg, 1)))
      : comfyFluxWorkflow(c, prompt, neg, w, h, steps, seed, guidance);

  const t0 = Date.now();
  let pid = '';
  try {
    const r = await fetch(base + '/prompt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: wf, client_id: 'qqbot-draw-' + t0 }),
    });
    const j = await r.json().catch(() => ({}));
    pid = String(j?.prompt_id || '');
    if (!pid) return { ok: false, reason: 'comfy-reject: ' + JSON.stringify(j).slice(0, 220) };
  } catch (e) {
    return { ok: false, reason: 'comfy-request-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }

  // 高画质档（尤其 Qwen-Image）跑几分钟是正常的：不能按固定墙钟时间判死。
  // 只要 ComfyUI 任务还在队列里、GPU 温度/负载正常，就继续等；
  // 真正的失败只来自：ComfyUI 返回执行错误、任务从队列消失、GPU 持续过热/异常。
  // hardTimeoutMs 只是防无限挂死的极端保护，默认 3 小时，远高于正常出图时间。
  const hardDeadline = t0 + Math.max(600000, num(c.hardTimeoutMs, 10800000));
  const warnTemp = num(c.gpuTempWarn, 80);
  const abortTemp = num(c.gpuTempAbort, 88);
  const hotAbortMs = Math.max(10000, num(c.gpuHotAbortMs, 30000));
  let img = null;
  let lastQueueAt = 0;
  let inQueue = null;
  let absentSince = 0;
  let lastGpuAt = 0;
  let lastGpu = null;
  let hotSince = 0;
  while (Date.now() < hardDeadline && !img) {
    await sleep(1200);
    let hist = null;
    try {
      const r = await fetch(base + '/history/' + pid);
      const j = await r.json();
      hist = j?.[pid] || null;
      const outs = (hist && hist.outputs) || {};
      for (const node of Object.keys(outs)) {
        const arr = outs[node]?.images;
        if (Array.isArray(arr) && arr[0]?.filename) { img = arr[0]; break; }
      }
      const err = comfyHistoryError(hist);
      if (err && !img) return { ok: false, reason: 'comfy-error: ' + err };
    } catch { /* 暂时读不到 history，继续轮询 */ }
    if (img) break;

    // 队列状态：任务还在 running/pending 就绝不能按“等了多久”判失败。
    if (Date.now() - lastQueueAt >= 5000) {
      lastQueueAt = Date.now();
      inQueue = await comfyQueueHas(base, pid);
      if (inQueue === false && !hist) {
        if (!absentSince) absentSince = Date.now();
        if (Date.now() - absentSince > 60000) {
          return { ok: false, reason: 'comfy-lost: prompt not in queue and no history' };
        }
      } else {
        absentSince = 0;
      }
    }

    // GPU 负载 + 温度联合判断：温度高但负载低可能是刚跑完/缓存还没释放，不误杀；
    // 持续高温且负载高才中止。读不到 GPU 状态时不因此判失败。
    if (Date.now() - lastGpuAt >= 5000) {
      lastGpuAt = Date.now();
      lastGpu = gpuSnapshot();
      if (lastGpu) {
        const hot = lastGpu.temp >= abortTemp + 5
          || (lastGpu.temp >= abortTemp && lastGpu.util >= 20)
          || (lastGpu.temp >= warnTemp && lastGpu.util >= 95 && lastGpu.temp >= abortTemp - 2);
        if (hot) {
          if (!hotSince) hotSince = Date.now();
          if (Date.now() - hotSince >= hotAbortMs) {
            return { ok: false, reason: `gpu-hot: temp=${lastGpu.temp}C util=${lastGpu.util}%` };
          }
        } else {
          hotSince = 0;
        }
      }
    }
  }
  if (!img) {
    return { ok: false, reason: 'comfy-max-wait(' + (Date.now() - t0) + 'ms)' };
  }

  try {
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const got = await fetch(base + '/view?' + q.toString());
    if (!got.ok) return { ok: false, reason: 'comfy-view-http-' + got.status };
    const buf = Buffer.from(await got.arrayBuffer());
    writeFileSync(out, buf);
    // 显存回收交给算力面板（8199）：POST /api/job/release 会卸模型 + 冲 /free 的 flag
    // （0.4.0 的 /free 只打 flag，要补一个不含模型的小 prompt 才立刻生效），
    // 再把调度状态切回 LLM_PRIORITY 并在后台叫醒 Strata（68s 回到 141 专家）。
    // 兜底还有 --cache-none（services/comfyui/run_comfy.py），双保险。
    return { ok: true, path: out, ms: Date.now() - t0, seed, bytes: buf.length, device: 'cuda' };
  } catch (e) {
    return { ok: false, reason: 'comfy-save-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }
}

/** 关掉服务（换了模型 / 要省显存时用） */
export async function stopServer(cfg) {
  const c = cfg || loadConfig();
  if (isComfy(c)) return false; // ComfyUI 是公用服务，不随出图停
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);
    await fetch(String(c.baseUrl || '').replace(/\/+$/, '') + '/stop', { signal: ac.signal });
    clearTimeout(t);
    return true;
  } catch {
    return false;
  }
}

const ZH_RE = /[\u4e00-\u9fa5]/;
const EN_WORD_RE = /[a-zA-Z]{3,}/g;

/** 把模型输出里的中文片段剔掉，只留英文（SD 的文本编码器只认英文） */
function englishOnly(s) {
  let t = String(s || '');
  t = t.replace(/["'“”‘’]/g, ' ');
  // 括号里的中文注释（很常见："(意思是…)"）直接整组丢掉
  t = t.replace(/[（(][^）)]*[）)]/g, ' ');
  // 剩下的中文片段（连同紧跟的标点）丢掉，汉字前后补空格
  t = t.replace(/[\u3000-\u303f\u4e00-\u9fa5\uff00-\uffef]+/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[,:;\-–—\s]+/, '').replace(/[,:;\-–—\s]+$/, '');
  return t;
}

/**
 * 中文 prompt → 英文 SD prompt（用本机 Ollama 小模型，失败就原样返回）。
 * 为什么要翻译：sd-turbo 的文本编码器只认英文，中文它基本画不出来。
 *
 * 实测 qwen2.5:7b 会三种跑偏：①带中文解释 ②给 "subject:/action:" 结构 ③偶尔超时。
 * 所以：两次尝试 + 只留英文 + 至少 2 个英文词才算数。
 */
export async function translatePrompt(zh, cfg) {
  const text = String(zh || '').trim();
  if (!text) return { ok: false, prompt: '', reason: 'empty' };
  if (!ZH_RE.test(text)) return { ok: true, prompt: text, translated: false };

  const c = cfg || loadConfig();
  const SYS1 = 'You translate Chinese image requests into ONE short English Stable Diffusion prompt. Output only the prompt: subject, action, style, colors. No quotes, no explanation, no Chinese.';
  const SYS2 = 'Translate to English keywords for image generation. Reply with English words and commas ONLY. Never output Chinese characters. No labels, no explanation.';
  try {
    const llm = await import('./local-llm.mjs');
    const lcfg = llm.loadConfig(dataRootOf(c));
    const h = await llm.health(lcfg);
    if (!h.ok || !h.hasModel) return { ok: false, prompt: text, reason: 'llm-offline' };
    const model = String(c.translateModel || lcfg.model || '');
    let last = '';
    for (const [i, sys] of [SYS1, SYS2].entries()) {
      const r = await llm.chat({
        cfg: { ...lcfg, model, timeoutMs: Math.min(25000, num(lcfg.timeoutMs, 12000) + 8000), maxTokens: 96, temperature: i === 0 ? 0.3 : 0.1 },
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: text },
        ],
      });
      const en = englishOnly(r?.text || '');
      const words = (en.match(EN_WORD_RE) || []).length;
      last = String(r?.text || '').slice(0, 120);
      if (r?.ok && words >= 2) return { ok: true, prompt: en, translated: true, model, attempt: i + 1 };
    }
    return { ok: false, prompt: text, reason: 'translate-failed: ' + last };
  } catch (e) {
    return { ok: false, prompt: text, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** 一句话状态（给工具/面板用） */
export async function status(cfg) {
  const c = cfg || loadConfig();
  const h = await health(c);
  return {
    enabled: c.enabled !== false,
    backend: isComfy(c) ? 'comfyui' : 'sdserver',
    baseUrl: isComfy(c) ? comfyBase(c) : c.baseUrl,
    modelDir: isComfy(c) ? String(c.comfyUnet || '') : c.modelDir,
    up: h.ok === true,
    loaded: h.loaded === true,
    device: h.device || '',
    error: h.error || h.reason || '',
    python: c.pythonBin,
  };
}

export default { DEFAULTS, loadConfig, saveConfig, health, ensure, draw, stopServer, translatePrompt, status, configPath, dataRootOf };
