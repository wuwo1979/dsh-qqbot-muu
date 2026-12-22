// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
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
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, renameSync, unlinkSync } from 'node:fs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { join, dirname } from 'node:path';

import { repoRoot } from './repo-root.mjs'
import { fetchObjectInfo, verifyKrea2, explainComfyReject } from './draw-verify.mjs'

export const CONFIG_NAME = 'draw-config.json';

/**
 * 资源根（P2 · 2026-12-21）：python/服务脚本/权重这些**只读资源**该挂在哪。
 * 为什么不再在模块加载时就拼进 DEFAULTS：以前 DEFAULTS.pythonBin 之类的值在 import 那一刻
 * 就烘成了 `F:/qqbot/...`，换台机器 / 换 checkout 目录 / 换资源盘之后：
 *   · 面板上看到的默认值永远是打包机的路径（用户照抄就错）
 *   · 想改只能改代码或加环境变量，配置里的相对路径无从表达
 * 现在 DEFAULTS 只放**相对资源根的相对路径**，读取时由 resolveAssets() 拼成绝对路径：
 *   1) 配置里显式写了绝对路径 → 原样用（用户说了算）
 *   2) 配置里写了相对路径 → 资源根 + 相对路径
 *   3) 资源根 = QQBOT_RESOURCE_ROOT 环境变量 > 配置 resourceRoot > 仓库根
 * 判据里不出现任何盘符，所以拷到别的盘、别的用户名下都成立。
 */
const REL = {
  pythonBin: '.venv-draw/Scripts/python.exe',
  serverScript: 'qqbot-mod/scripts/sd_server.py',
  modelDir: '.models/counterfeit3/Counterfeit-V3.0_fix_fp16.safetensors',
  comfyStartBat: 'services/comfyui/start_comfyui_8191.bat',
  /** Krea2 工作流模板（唯一事实源）。★ 必须随包发布，缺了就只能走内置兜底图并报警。 */
  workflowKrea2: 'config/workflows/krea2-t2i.json',
};
const separatorSafe = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const isAbsoluteish = (p) => /^[A-Za-z]:[\\/]/.test(String(p || '')) || /^\\\\/.test(String(p || '')) || String(p || '').startsWith('/');

/** 资源根：环境变量 > 配置 > 仓库根（都不含盘符硬编码） */
export function resourceRootOf(cfg) {
  const env = separatorSafe(process.env.QQBOT_RESOURCE_ROOT || '');
  if (env) return env;
  const fromCfg = separatorSafe(cfg && cfg.resourceRoot || '');
  if (fromCfg) return isAbsoluteish(fromCfg) ? fromCfg : separatorSafe(__repoRoot()) + '/' + fromCfg;
  return separatorSafe(__repoRoot());
}

/** 把 REL 里的每一条解析成绝对路径（配置给了绝对路径就尊重配置）
 *  ★ 2026-12-21：以前这里硬编码了 4 个键名，新加 workflowKrea2 时忘了同步 → 它会被静默丢掉。 */
export function resolveAssets(cfg) {
  const root = resourceRootOf(cfg);
  const out = {};
  for (const [k, rel] of Object.entries(REL)) {
    const v = separatorSafe(cfg && cfg[k] || '');
    out[k] = !v ? root + '/' + rel : (isAbsoluteish(v) ? v : root + '/' + v);
  }
  return { ...out, resourceRoot: root };
}

export const DEFAULTS = {
  enabled: true,
  /** 只读资源根（python venv / 服务脚本 / 权重 / 启动脚本）。空 = 用仓库根。 */
  resourceRoot: '',
  // 画画的 python：优先用专门的 venv（不污染 Anaconda 基环境）
  // ★ 存的是**相对资源根的路径**，读取时才拼绝对（见 resolveAssets / P2 注释）
  pythonBin: REL.pythonBin,
  serverScript: REL.serverScript,
  // 默认用 SD1.5 动漫模型（单文件）：sd-turbo 2 步出来的图糊得没法看
  modelDir: REL.modelDir,
  baseUrl: 'http://127.0.0.1:7861',
  /**
   * 出图后端：
   *   sdserver = 旧的 7861 python 微服务（SD1.5 Counterfeit，768px 6 秒，画质一般）
   *   comfyui  = 直接打 ComfyUI 8191 的 FLUX.1-schnell GGUF（1024px 约 50 秒，画质强很多）
   * 选 comfyui 后 baseUrl/sd* 全部不参与，走 comfyUrl。
   */
  backend: 'sdserver',
  comfyUrl: 'http://127.0.0.1:8191',
  comfyStartBat: REL.comfyStartBat,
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
  /**
   * ★ K4 · 2026-12-21：ComfyUI 三个 HTTP 触点各自的超时（以前全是裸 fetch，没有超时）。
   * 为什么必须分开：这三步的"正常慢"完全不是一个量级——
   *   · /prompt    提交工作流，回执只是一小段 JSON，慢于几十秒就是出事了 → 30s
   *   · /history   轮询回执，本来就要反复读，单次慢点是正常的 → 10s
   *   · /view      下载整张成品图（2048 长边 PNG 可以几十 MB）→ 60s
   * 合用一个超时的话，要么把下载图掐死，要么让提交卡三小时。
   * 下限（5000/2000/5000ms）是硬保护：配置写错了也不许比这更短，否则正常出图会被误判。
   */
  comfySubmitTimeoutMs: 30000,
  comfyPollTimeoutMs: 10000,
  comfyViewTimeoutMs: 60000,
  /** /history 连续读不到这么多次就报错，不再假装"还在跑"（15 次 ≈ 20 秒） */
  comfyPollMissLimit: 15,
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
  /**
   * 可见性/鉴权（2026-12-17）：私密图只给「特别关心的人」+ 主人看，只私聊发。
   *   enabled:false 关闭整条隐私判定（全部按公开处理，不建议）
   *   defaultVisibility: auto | private | public
   *   keywords: 命中即按私密处理（隐私优先，普通用户即使写 public 也盖不过）
   * 规则实现见 lib/privacy-media.mjs；发送咽喉还会再拦一次（dist/gateway/bootstrap.js）。
   */
  privacy: {
    enabled: true,
    defaultVisibility: 'auto',
    // 2026-12-22：关键词表只有一份 —— privacy-media.mjs 的 PRIVACY_DEFAULTS（含 weakKeywords）。
    // 这里以前内嵌的旧表仍把 家人/爸妈/爸爸/妈妈/孩子/小朋友/学校 当强词，loadConfig 把它
    // 合并进 cfg.privacy 后会盖回 privacy-media 的 12-19 修正（「妈妈辛苦啦」牌子被判私密）。
    // 只保留结构性默认；keywords 为 undefined 时 privacyConfigOf 会用 PRIVACY_DEFAULTS。
  },
};

/**
 * 解析数据根（与其它扩展同口径）。
 *
 * ★ P2 · 2026-12-21 改优先级：**实例显式给的 > 进程级默认**。
 *   旧实现是先看 process.env.QQBOT_MEMORY_DATA_ROOT，再看 cfg ---- 于是宿主/测试里
 *   一个进程级变量就能把"这次调用必须读 A 号数据根"的意图盖掉，串档的根源就在这里。
 *   现在的顺序：
 *     1) cfg.dataRoot（字符串或 cfg 对象都认 ---- 以前传对象会被当成"[object Object]"）
 *     2) process.env.QQBOT_MEMORY_DATA_ROOT（宿主没显式传时，进程级默认才生效）
 *     3) 仓库根/dshqqbot（最后兜底）
 */
export function dataRootOf(cfg) {
  if (cfg && typeof cfg === 'object') {
    const own = String(cfg.dataRoot || '').trim();
    if (own) return own;
  } else if (typeof cfg === 'string' && cfg.trim()) {
    return cfg.trim();
  }
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  return __repoRoot() + "/dshqqbot";
}

export function configPath(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot-extensions', CONFIG_NAME);
}

/**
 * 读配置，返回**有效参数**（可以直接拿去用）。
 *
 * ★ K2（2026-12-21）：以前这里把 `profiles[active]` 整体 Object.assign 进 merged，
 *   于是"先选 krea2 再切 flux-draft"会让 flux 档继续用 krea2 的 UNET/LoRA。
 *   现在把分层交给 effectiveConfig()：基础层 -> 架构默认 -> 所选档 -> 单次覆盖。
 *
 * 返回对象上额外挂了：
 *   raw        —— 文件里的原始内容（不含推导值），面板/保存用这个
 *   arch       —— 生效架构
 *   profileOf  —— 生效档位名
 *   droppedFields —— 因为跨架构被丢弃的字段（面板可以提示"这些已按新架构复原"）
 *   unknownProfile —— 配置里写的档不存在（面板要提示，别静默用默认）
 */
export function loadConfig(dataRoot, overrides) {
  const dr = dataRootOf(dataRoot);
  const def = { ...DEFAULTS };
  let raw = null;
  let broken = '';
  try {
    const p = configPath(dr);
    if (existsSync(p)) {
      const text = String(readFileSync(p, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
      else broken = '配置文件不是一个对象';
    }
  } catch (e) {
    broken = e instanceof Error ? e.message : String(e);
  }

  // 基础层 = 默认值 + 文件顶层（注意：**不**在这里 merge 档位）
  const base = { ...def, ...(raw || {}) };
  const eff = effectiveConfig(base, undefined, overrides);
  const out = finish(eff.value, dr);
  out.raw = raw === null ? null : JSON.parse(JSON.stringify(raw));
  out.arch = eff.arch;
  out.profileOf = eff.profile;
  out.droppedFields = eff.dropped;
  out.unknownProfile = eff.unknownProfile;
  if (broken) out.configBroken = broken;
  return out;
}

/**
 * 收尾：把相对资源路径拼成绝对。
 * ★ P2：`dataRoot` 一定要是**本次实际读的那个根**（老代码这里又调了一次 dataRootOf(dataRoot)，
 *   如果那期间环境变量变了，返回的 dataRoot 会和真读的文件对不上 → 写配置写到别处去）。
 */
function finish(merged, dr) {
  return { ...merged, ...resolveAssets(merged), dataRoot: dr };
}

/** 可用的档位名（面板/测试用） */
/**
 * ★ K2-b（2026-12-21）：**每个架构独占的一组字段**。
 *
 * 病根：旧 loadConfig 把 `profiles[active]` 整体 Object.assign 进 merged。
 * 于是「先选 krea2（写入 comfyUnet=krea2_turbo、comfyLora=krea2_style_reference）
 * 再改 activeProfile=flux-draft」时，flux-draft 档里没写 comfyUnet，就**继承**了 krea2 的值 ->
 * 用 flux 的 steps/width 去跑 krea2 的 UNET+LoRA。实测复现过：提交图里 unet 是 krea2_turbo_fp8。
 *
 * 修法：字段按架构分组，切到某个架构时，**别的架构的独占字段一律回到该架构的默认值**，
 * 而不是留在原地。共享字段（width/height/steps/negative/timeout 等）照常继承。
 *
 * 注意：这不是"猜用户想要什么"——是"不能把上一个架构的模型名当成本架构的"。
 */
export const ARCH_FIELDS = {
  krea2: ['comfyUnet', 'comfyTe', 'comfyVae', 'comfyLora', 'comfyShift', 'comfyCfg'],
  qwen: ['comfyUnet', 'comfyTe', 'comfyVae', 'comfyLora', 'comfyShift', 'comfyCfg'],
  flux: ['comfyUnet', 'comfyClipL', 'comfyT5', 'comfyVae', 'comfyLora', 'comfyGuidance'],
};

/** 各架构的"干净默认"（flux 就是 DEFAULTS 里那份；别的架构必须显式给全） */
export const ARCH_DEFAULTS = {
  flux: {
    comfyUnet: 'flux1-schnell-Q6_K.gguf',
    comfyClipL: 'clip_l.safetensors',
    comfyT5: 't5-v1_1-xxl-encoder-Q5_K_M.gguf',
    comfyVae: 'ae.safetensors',
    comfyLora: null,
    comfyGuidance: 0,
  },
  krea2: {
    comfyUnet: 'krea2_turbo_fp8.safetensors',
    comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors',
    comfyVae: 'qwen_image_vae.safetensors',
    comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
    comfyShift: 3.1,
    comfyCfg: 1,
  },
  qwen: {
    comfyUnet: 'qwen-image-2512-Q4_K_M.gguf',
    comfyTe: 'qwen_2.5_vl_7b_fp8_scaled.safetensors',
    comfyVae: 'qwen_image_vae.safetensors',
    comfyLora: null,
    comfyShift: 3.1,
    comfyCfg: 2.5,
  },
};

/** 文件指纹：mtime+size 就够判断"换没换"，但同名同尺寸的新旧两版会撞——
 *  所以再算 sha256 前 12 位。大文件不重复读：按 size+mtime 缓存。
 *
 *  ⚠️ 2026-12-21 实测踩坑：12.3 GB 的 krea2 unet 用 readFileSync 整个读进内存
 *  再算 sha256，会失败（返回空串），等于四个权重里两个指纹是空的——合并时
 *  "换没换模型"又看不出来了。现在只读 **头 4 MB + 尾 4 MB**：
 *  safetensors 头部带张量索引（层名/形状/dtype 全在里面），换版本头部必变；
 *  尾部兜住"头一样但权重被裁过"的情况。8 MB 读盘对 520 GB 的模型库可忽略。
 */
const _fpCache = new Map();
const FP_CHUNK = 4 * 1024 * 1024;
export function fileFingerprint(abs) {
  const p = String(abs || '');
  if (!p || !existsSync(p)) return null;
  let st;
  try { st = statSync(p); } catch { return null; }
  const key = p + '|' + st.size + '|' + st.mtimeMs;
  const hit = _fpCache.get(key);
  if (hit) return hit;
  let sha = '';
  try {
    const h = createHash('sha256');
    if (st.size <= FP_CHUNK * 2) {
      h.update(readFileSync(p));
    } else {
      const fd = fs.openSync(p, 'r');
      try {
        const head = Buffer.allocUnsafe(FP_CHUNK);
        const tail = Buffer.allocUnsafe(FP_CHUNK);
        const nHead = fs.readSync(fd, head, 0, FP_CHUNK, 0);
        const nTail = fs.readSync(fd, tail, 0, FP_CHUNK, st.size - FP_CHUNK);
        h.update(head.subarray(0, nHead));
        h.update(tail.subarray(0, nTail));
        h.update(String(st.size)); // 头尾都撞上时还有长度兜底
      } finally {
        fs.closeSync(fd);
      }
    }
    sha = h.digest('hex').slice(0, 12);
  } catch { sha = ''; }
  const out = { file: path.basename(p), size: st.size, mtime: new Date(st.mtimeMs).toISOString(), sha256_12: sha };
  _fpCache.set(key, out);
  return out;
}

/** 这次出图实际用到的权重（按架构取），带上各自的指纹。
 *  只认"确实会进图"的那几个键，别把配置里没用上的东西也记进来。 */
export function archWeights(cfg, arch) {
  const c = cfg || {};
  const a = String(arch || 'flux').toLowerCase();
  const names = [];
  const pick = (v) => { const s = String(v || '').trim(); if (s) names.push(s); };
  if (a === 'krea2' || a === 'qwen') {
    pick(c.comfyUnet);
    pick(c.comfyTe);
    pick(c.comfyVae);
  } else {
    pick(c.comfyUnet);
    pick(c.comfyClipL);
    pick(c.comfyT5);
    pick(c.comfyVae);
  }
  const lora = c.comfyLora;
  if (lora && typeof lora === 'object' && lora.name) pick(lora.name);
  else if (typeof lora === 'string') pick(lora);
  // 权重文件散在 .models 的各个分类目录里，按分类找一遍
  const root = resourceRootOf(c);
  const bases = ['.models'];
  const dirs = ['diffusion_models', 'unet', 'text_encoders', 'clip', 'vae', 'loras', 'image/diffusion_models', 'image/text_encoders', 'image/vae', 'image/loras'];
  const seen = new Set();
  const out = [];
  for (const n of names) {
    if (seen.has(n)) continue;
    seen.add(n);
    let fp = null;
    for (const b of bases) {
      for (const d of dirs) {
        for (const pre of [`krea2/${d}`, `${d}`]) {
          fp = fileFingerprint(join(root, b, pre, n));
          if (fp) break;
        }
        if (fp) break;
      }
      if (fp) break;
    }
    out.push(fp ? { ...fp } : { file: n, found: false });
  }
  return out;
}

/**
 * 给工作流挂一份**可复现的摘要**：架构、有效参数、权重文件指纹、档名。
 *
 * 为什么需要：只记 source/lora/twoPass 的话，"过两天再出一张一样的"复现不了——
 * 步数/cfg/尺寸/seed 全是运行时算的，谁也没记。而 krea2 那种 cfg=1/8 步的档，
 * 参数差一点点画风就飘，光有 seed 没用。
 *
 * 铁律：**绝不记录提示词**（主人输的可能是私事）。只记参数和文件指纹。
 * ⚠️ __diagnostics 是 defineProperty 定的（默认不可写）：必须整块重新定义。
 */
export function recordWorkflowSummary(wf, spec) {
  if (!wf || typeof wf !== 'object') return wf;
  const { c = {}, arch = 'flux', w, h, steps, seed, cfg = null, guidance = null } = spec || {};
  const prev = wf.__diagnostics || {};
  Object.defineProperty(wf, '__diagnostics', {
    value: {
      ...prev,
      arch: String(arch || 'flux').toLowerCase(),
      params: {
        width: w, height: h, steps, seed,
        cfg: cfg === null || cfg === undefined ? null : Number(cfg),
        guidance: guidance === null || guidance === undefined ? null : Number(guidance),
        sampler: String(c.comfySampler || 'euler'),
        scheduler: String(c.comfyScheduler || 'simple'),
      },
      weights: archWeights(c, arch),
      profile: String(c.activeProfile || ''),
    },
    enumerable: false,
    configurable: true,
  });
  return wf;
}

/**
 * 把已经合好的一层配置**按架构洗一遍**：只保留本架构的独占字段，
 * 其它架构的独占字段一律删掉（删掉后由 ARCH_DEFAULTS 补），不做"就近继承"。
 * 返回新对象，不改入参。
 */
export function scopedToArch(layer, arch) {
  const a = String(arch || 'flux').toLowerCase();
  const keep = new Set(ARCH_FIELDS[a] || []);
  const out = {};
  const dropped = [];
  const foreign = new Set();
  for (const k of Object.keys(ARCH_FIELDS)) {
    if (k === a) continue;
    for (const f of ARCH_FIELDS[k]) foreign.add(f);
  }
  for (const [k, v] of Object.entries(layer || {})) {
    if (foreign.has(k) && !keep.has(k)) { dropped.push(k); continue; }
    out[k] = v;
  }
  return { value: out, dropped };
}

/**
 * 档位名 → 架构。档里显式写了 comfyArch 就用它；没写就**按名字前缀推断**。
 *
 * ★ K2-b 的关键一步：配置里 `flux-draft` / `flux-balanced` / `flux-hq` / `flux-dev8`
 *   这些档都**没写** comfyArch（它们跟 flux 基础层同名，写不写一样——以前确实一样）。
 *   但只要 activeProfile 从 krea2 切到 flux-draft，基础层的 comfyArch 还是 krea2，
 *   于是"名字叫 flux 的档，跑的是 krea2 的模型"。实测就是这么复现出来的。
 *
 * 推断规则只看**档位名的第一段**（flux-* / qwen-* / krea2-*），不做模糊匹配：
 * 认不出来就沿用基础层的架构，并把来源标成 inherited 方便排查。
 */
export function archOfProfile(name, fallback) {
  const raw = String(name || '').trim().toLowerCase();
  const head = raw.split(/[-_.]/)[0];
  const known = Object.keys(ARCH_FIELDS);
  const alias = { flux: 'flux', qwen: 'qwen', krea2: 'krea2', krea: 'krea2', qwenimage: 'qwen' };
  if (alias[head] && (known.includes(alias[head]))) return alias[head];
  // 名字里任意一段命中（例如 "image-qwen"）也算，但优先级低于首段
  for (const seg of raw.split(/[-_.]/)) if (alias[seg] && known.includes(alias[seg])) return alias[seg];
  return String(fallback || 'flux').toLowerCase();
}

/**
 * 算出"某一档在当前配置上真正该生效的结果"——K2 的核心。
 *
 * 分层（后来者覆盖前者）：
 *   1) 公共基础值   —— 配置文件顶层的字段（不是任何档位）
 *   2) 架构默认值   —— 由 arch 决定，只用本架构的独占字段
 *   3) 所选档       —— profiles[name]，按本架构洗过
 *   4) 单次覆盖     —— 调用方显式给的（width/steps/cfg…），最高优先级
 *
 * 关键：**第 2 步先垫底、第 3 步再覆盖**，所以档位不写 comfyUnet 时拿到的是
 * "本架构的默认 UNET"，绝不会拿到上一个架构的。
 *
 * @param {object} cfg   已加载的配置（顶层字段当基础层）
 * @param {string} name  档位名（空 = 不叠加档位）
 * @param {object} opts  单次覆盖
 * @returns {{ value: object, arch: string, profile: string, dropped: string[], unknownProfile: boolean }}
 */
export function effectiveConfig(cfg, name, opts) {
  const base = { ...(cfg || {}) };
  // 顶层里可能残留旧版本写进来的 profile 专属键，先按顶层 arch 洗一遍
  const baseArch = String(base.comfyArch || 'flux').toLowerCase();
  const baseScoped = scopedToArch(base, baseArch).value;

  const profiles = baseScoped.profiles && typeof baseScoped.profiles === 'object' ? baseScoped.profiles : {};
  const keyOnce = String(name === undefined || name === null ? baseScoped.activeProfile || '' : name).trim();
  const has = !!(keyOnce && profiles[keyOnce] && typeof profiles[keyOnce] === 'object');
  const unknownProfile = !!keyOnce && !has;
  const pick = has ? { ...profiles[keyOnce] } : {};
  delete pick['_说明'];
  delete pick['_二采说明'];

  // 本档架构：档里显式写的 > 按档名推断 > 基础层（见 archOfProfile 的注释）
  let arch;
  if (pick.comfyArch) arch = String(pick.comfyArch).toLowerCase();
  else if (has) arch = archOfProfile(keyOnce, baseScoped.comfyArch || 'flux');
  else arch = String(baseScoped.comfyArch || 'flux').toLowerCase();
  const archDef = ARCH_DEFAULTS[arch] || ARCH_DEFAULTS.flux;

  const layer2 = { ...baseScoped };
  // 清掉**所有**架构独占字段（不是只清本架构那份），再垫上本架构默认。
  // ★ 这里曾经写成 `for (const f of Object.keys(ARCH_FIELDS)) { for (const k of ARCH_FIELDS[f]) ... }`
  //   —— 变量名绕了，等于"把每个架构的字段都删一遍"，看着对；但只要某个字段只在**别的**
  //   架构列表里（comfyLora 在 krea2/qwen 里、flux 里没有同名字段），它就会被漏掉。
  //   实测泄漏的就是它：flux 档还挂着 krea2_style_reference.safetensors。
  const foreignKeys = new Set();
  for (const arch of Object.keys(ARCH_FIELDS)) {
    for (const f of ARCH_FIELDS[arch]) foreignKeys.add(f);
  }
  for (const k of foreignKeys) delete layer2[k];
  const dropped = [];
  for (const k of foreignKeys) {
    if (k in base) dropped.push(k);
  }
  Object.assign(layer2, archDef);

  const scoped = scopedToArch(pick, arch).value;
  const layer3 = { ...layer2, ...scoped, comfyArch: arch, activeProfile: has ? keyOnce : baseScoped.activeProfile };

  const over = opts && typeof opts === 'object' ? opts : {};
  const merged = { ...layer3, ...over };
  // 单次覆盖改不了架构：防止"这次传了个 comfyArch 但档位还是旧架构"
  merged.comfyArch = arch;
  return { value: merged, arch, profile: has ? keyOnce : '', dropped, unknownProfile };
}

/**
 * 单次调用切档时，算出「这次真正要用的配置」。
 *
 * 2026-12-22（K2）：必须是 raw 顶层（base.raw）当基准 —— 传 loadConfig() 的有效值会把
 * 当前档的共享字段（comfySteps/timeoutMs 等）带进目标档（实测 flux-draft 仍按 8 步跑）。
 * 抽成导出函数是为了让 selftest-draw-config 能直接测「切档后的有效步数」。
 *
 * @param {object} loadedBase loadConfig() 的返回值（带 raw）
 * @param {object} callerCfg  调用方显式覆盖（只应含 dataRoot 之类的补丁，不要传整份有效配置）
 */
export function rebuildForProfile(loadedBase, callerCfg, name, override) {
  const rawBase = loadedBase && loadedBase.raw && typeof loadedBase.raw === 'object'
    ? { ...DEFAULTS, ...loadedBase.raw }
    : loadedBase;
  const eff = effectiveConfig(rawBase, name, override && typeof override === 'object' ? override : {});
  const rebuilt = { ...eff.value, ...(callerCfg && typeof callerCfg === 'object' ? callerCfg : {}) };
  if (loadedBase && loadedBase.dataRoot) rebuilt.dataRoot = loadedBase.dataRoot;
  return { eff, rebuilt };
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
 *
 * ★ K2-b：返回的 overrides **已经按本档架构洗过**（foreign 字段被剔除），
 *   这样调用方把它 Object.assign 进当前配置时，不会把上一个架构的 UNET/LoRA 带过去。
 */
export function applyProfileTo(cfg, name) {
  const profiles = cfg && cfg.profiles && typeof cfg.profiles === 'object' ? cfg.profiles : {};
  const key = String(name || '').trim();
  if (!key || !profiles[key] || typeof profiles[key] !== 'object') return null;
  const o = { ...profiles[key] };
  delete o['_说明'];
  delete o['_二采说明'];
  // ★ 架构判定必须和 effectiveConfig 用同一套（档里写的 > 按档名推断 > 当前），
  //   否则这里会认为 flux-draft 还是 krea2，把外架构字段原样放过去。
  const curArch = String((cfg && cfg.comfyArch) || 'flux').toLowerCase();
  const arch = o.comfyArch ? String(o.comfyArch).toLowerCase() : archOfProfile(key, curArch);
  const sameArch = arch === curArch;
  if (sameArch) {
    // 同架构：只剔除本架构用不到的别的架构字段，其余照旧交给调用方覆盖
    const out = scopedToArch(o, arch).value;
    out.comfyArch = arch;
    return { name: key, overrides: out, arch, archChanged: false };
  }
  // 换架构：**整层重算**，绝不能把当前架构的 UNET/LoRA 留在原地
  const eff = effectiveConfig(cfg, key, {});
  return { name: key, overrides: eff.value, arch, archChanged: true };
}

/**
 * ★ K2-a/K2-c：只把**显式改动的字段**写回配置文件。
 *
 * 旧实现是 `{...loadConfig(...), ...patch}` 整份写回，而 loadConfig 的返回值里混着
 * dataRoot、resolveAssets 拼出来的绝对路径、以及（旧版）档位有效值。后果：
 *   - 换台机器/换个用户，配置里就钉死了打包机的绝对路径；
 *   - 改一个开关会把"当前档位的有效步数"固化到顶层，之后再切档就不生效了。
 *
 * 现在的做法：
 *   1) 读**原始文件**（不是 loadConfig 的有效值）当基底；
 *   2) 只把 patch 里出现的键写进去；
 *   3) 永远不写 dataRoot / resourceRoot，也不写 resolveAssets 推出来的绝对路径；
 *   4) 文件里的未知键原样保留。
 *
 * @param {string|object} dataRoot
 * @param {object} patch  显式要改的字段
 * @param {object} [opts] { dropKeys:[], keepUnknown:true }
 */
export function saveConfig(dataRoot, patch, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const drop = new Set(['dataRoot', 'resourceRoot', ...(Array.isArray(o.dropKeys) ? o.dropKeys : [])]);
  const p = configPath(dataRootOf(dataRoot));
  let raw = {};
  try {
    if (existsSync(p)) {
      const parsed = JSON.parse(String(readFileSync(p, 'utf8')).replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    }
  } catch {
    // 文件坏了：保留一份旁证再覆盖，别让用户的历史配置无声消失
    try { writeFileSync(p + '.broken-' + Date.now(), String(readFileSync(p, 'utf8')), 'utf8'); } catch { /* 尽力 */ }
    raw = {};
  }
  const next = { ...raw };
  const applied = [];
  for (const [k, v] of Object.entries(patch || {})) {
    if (drop.has(k)) continue;
    // 机器推导出来的绝对资源路径不落盘（相对值/用户显式写的值照写）
    if (REL[k] && typeof v === 'string' && isAbsoluteish(v) && !o.allowAbsolute) continue;
    next[k] = v;
    applied.push(k);
  }
  try {
    mkdirSync(join(String(dataRootOf(dataRoot)), '.qqbot-extensions'), { recursive: true });
    writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
    return { ok: true, path: p, applied };
  } catch (e) {
    return { ok: false, path: p, applied, reason: e instanceof Error ? e.message : String(e) };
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

// ── 出图任务台账：prompt_id 落盘，重启后还能认领 ─────────────────────────────
//
// ★ K4 · 2026-12-22。以前 prompt_id 只活在内存变量 pid 里：
//   进程一重启（插件热重载、飞书那边一卡就重启、断电），**谁也不知道上次提交过什么**。
//   于是"已提交但回执丢失"和"根本没提交"就再也分不开了，
//   用户重试一次 → ComfyUI 里同一张图排两遍，白占显存和时间。
//
// 台账规则：
//   ① 提交**之前**先落一条 pending（带任务号 + 幂等键），拿到 prompt_id 后补写进去；
//   ② 提交失败/超时也留着这条，标成同一种"不确定"，重启时先查历史再决定；
//   ③ 成功交付后标 done，失败标 failed；
//   ④ 只记参数摘要和 prompt_id，**绝不记提示词**（用户输入的可能是私事）。
//
// 幂等键 = 提示词哈希 + 尺寸 + 步数 + seed + 档位。同样的输入再点一次，
// 不是"再来一张"，而是"这一张可能已经在跑了"——这正是幂等要表达的事。

const TASK_LEDGER_MAX = 200;

/** 台账文件路径。放在数据根下（不是仓库里），随包分发不会带别人的记录。 */
export function taskLedgerPath(cfg) {
  return join(dataRootOf(cfg), 'draw-tasks.json');
}

/**
 * 幂等键：同一组输入算出同一个键。
 *
 * 用 sha256 而不是直接拼提示词——台账要落盘，明文提示词等于把用户说的话写到磁盘上。
 */
export function idempotencyKey({ prompt, width, height, steps, seed, arch, lora }) {
  const h = createHash('sha256')
    .update(String(prompt || '') + '\u0000' + String(width) + 'x' + String(height)
      + '\u0000' + String(steps) + '\u0000' + String(seed)
      + '\u0000' + String(arch) + '\u0000' + String(lora || ''))
    .digest('hex');
  return h.slice(0, 24);
}

/** 读台账。文件不存在/坏了都当空台账——台账是辅助，不能因为它坏掉就出不了图。 */
export function readTaskLedger(cfg) {
  try {
    const p = taskLedgerPath(cfg);
    if (!existsSync(p)) return { version: 1, tasks: [] };
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (!j || !Array.isArray(j.tasks)) return { version: 1, tasks: [] };
    return j;
  } catch {
    return { version: 1, tasks: [] };
  }
}

/** 原子写台账：先写 .part 再改名，写一半断电不会留下半截 JSON。 */
export function writeTaskLedger(cfg, ledger) {
  const p = taskLedgerPath(cfg);
  const tasks = (ledger && Array.isArray(ledger.tasks) ? ledger.tasks : []).slice(-TASK_LEDGER_MAX);
  const body = JSON.stringify({ version: 1, tasks }, null, 2);
  const tmp = p + '.part-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  try {
    mkdirSync(dirname(p), { recursive: true });
    if (fsHooks && typeof fsHooks.ledgerWrite === 'function') {
      fsHooks.ledgerWrite(tmp, p, body);
    } else {
      writeFileSync(tmp, body);
      renameSync(tmp, p);
    }
    return true;
  } catch {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

/**
 * 记一笔任务，返回整条记录。
 *
 * 同一个 taskId 再调用就是**更新**（补写 prompt_id、改状态），不会堆重复条目。
 */
export function upsertTask(cfg, taskId, patch) {
  const ledger = readTaskLedger(cfg);
  const i = ledger.tasks.findIndex((t) => t && t.taskId === taskId);
  const at = new Date().toISOString();
  let rec;
  if (i >= 0) {
    rec = { ...ledger.tasks[i], ...patch, taskId, updatedAt: at };
    ledger.tasks[i] = rec;
  } else {
    rec = { taskId, createdAt: at, updatedAt: at, ...patch };
    ledger.tasks.push(rec);
  }
  writeTaskLedger(cfg, ledger);
  return rec;
}

/**
 * 重启后认领：找出"提交过但没交付"的任务。
 *
 * 这些就是重启前在跑的图。上层应该先按 prompt_id 查 /history：
 *   - 查到且有图 → 直接复用那张图交付（**不要重新提交**）；
 *   - 查不到但还在 /queue → 继续等；
 *   - 都没有 → 才允许重提。
 *
 * submitted 为 'unknown' 的（提交超时/回执丢失）也在这里：
 * 它们最危险——不知道提没提交，草率重提会让两张图一起跑。
 */
/**
 * 标终态。★ K4 · 2026-12-22
 *
 * 为什么不能只写 queued：台账是“重启后认领”的依据，
 * 一张图交付完了还挂在 queued，就会一直被当成“还在跑”——
 * 用户下次要同一张图时会被自己的旧任务拦住，反而不能出图。
 *
 * 三态分得很清，不能合并：
 *   done      图已经在本地了，下次直接复用
 *   failed    确定没成（ComfyUI 拒了 / 执行报错），下次可以重提
 *   queued    不确定（提交超时/回执丢了），**留着待认领**，不能标成失败
 */
export function markTaskTerminal(cfg, taskId, status, extra = {}) {
  if (status !== 'done' && status !== 'failed') return null;
  return upsertTask(cfg, taskId, { ...extra, status });
}

export function pendingTasks(cfg, { maxAgeMs = 6 * 3600_000, now = Date.now() } = {}) {
  const ledger = readTaskLedger(cfg);
  return ledger.tasks.filter((t) => {
    if (!t || t.status === 'done' || t.status === 'failed') return false;
    const t0 = Date.parse(t.createdAt || '') || 0;
    if (!t0) return false;
    return now - t0 <= maxAgeMs;
  });
}

/**
 * 取回来的字节到底是不是一张图。
 *
 * 为什么不能只看 HTTP 200：ComfyUI 出错/被反代挡下时，/view 可能回 200 + 一页 HTML
 * 或者 200 + 空 body。以前直接 writeFileSync 存成 .png，上层看到文件存在就当成功，
 * 发到群里是一张打不开的图——最难查的那种故障。
 *
 * 只认头几个字节（魔数），不做完整解码：完整解码要引库，这里只求"明显不是图就拦下"。
 */
export function checkImageBytes(buf) {
  const b = buf && buf.length ? buf : null;
  if (!b) return { ok: false, kind: '', reason: '空响应（0 字节）' };
  // 只挡"连文件头都不完整"的。真实成品图是几十 KB 到几 MB，
  // 但这里不按大小判废——1×1 的合法 PNG 只有 67 字节，误判会把对的图扔掉。
  if (b.length < 40) return { ok: false, kind: '', reason: `太小了（${b.length} 字节），连文件头都不完整` };
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ok: true, kind: 'png', reason: '' };
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ok: true, kind: 'jpeg', reason: '' };
  // WebP: RIFF....WEBP
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    return { ok: true, kind: 'webp', reason: '' };
  }
  const head = b.toString('utf8', 0, Math.min(200, b.length)).trim().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{')) {
    return { ok: false, kind: 'text', reason: '回来的是一段文字/HTML（不是图），服务端可能报错了：' + head.slice(0, 80) };
  }
  return { ok: false, kind: '', reason: '认不出图片格式（头 8 字节 ' + b.toString('hex', 0, Math.min(8, b.length)) + '）' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 带超时的取数：**每一次**请求都必须有上限。
 *
 * 为什么要单独写：2026-12-21 复查发现 /prompt、/history/<id>、/view 三处都是裸 fetch，
 * 没有 signal。ComfyUI 在显存吃紧/掉驱动/卡在某个节点时，TCP 连接是**建着但不回**的，
 * 裸 fetch 会一直挂着——上层 draw() 的 hardDeadline 是 3 小时，等于整个绘画通道哑死，
 * 而且算力名额（8199 那个 token）也跟着一直被占。用户在群里看到的就是"没反应"。
 *
 * 返回 {ok, status, text(), json(), arrayBuffer()} 这类直接用会踩空的形状，
 * 所以这里统一成 {ok, status, body(Buffer), json}：
 *   · timeout -> { ok:false, timeout:true, reason }   ← 调用方据此决定"重试"还是"放弃"
 *   · 网络异常 -> { ok:false, reason }
 */
async function fetchWithTimeout(url, { timeoutMs = 8000, ...init } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), Math.max(500, timeoutMs));
  try {
    const r = await fetch(url, { ...init, signal: ac.signal });
    const body = Buffer.from(await r.arrayBuffer());
    let json = null;
    try { json = JSON.parse(body.toString('utf8')); } catch { /* 不是 json 就留 null */ }
    return { ok: r.ok, status: r.status, body, json, timeout: false };
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')));
    return {
      ok: false,
      status: 0,
      body: null,
      json: null,
      timeout: !!aborted,
      reason: aborted ? `timeout(${timeoutMs}ms)` : (e instanceof Error ? e.message : String(e)),
    };
  } finally {
    clearTimeout(t);
  }
}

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

/**
 * ComfyUI 自启只对 Windows 的 cmd/bat 启动器有意义。
 * Linux/macOS 上不要 spawn('cmd')：那会抛异步 ENOENT 并可能直接带崩进程。
 * 2026-12-22：0.1.31 的 Linux CI 就是被这条路径挂掉的。
 */
export function canAutoStartComfy(platform = process.platform) {
  return platform === 'win32';
}

/** ComfyUI 没起就用本地 bat 拉起来（窗口隐藏、detached，不随扩展卸载而死） */
async function ensureComfy(c, log) {
  if ((await comfyHealth(c)).ok) return { ok: true, started: false, device: 'cuda' };
  if (!canAutoStartComfy()) {
    return { ok: false, reason: 'comfy-down: auto-start is Windows-only; start ComfyUI manually' };
  }
  const bat = String(c.comfyStartBat || '');
  if (!bat || !existsSync(bat)) return { ok: false, reason: 'comfy-down: ' + (bat || '(no comfyStartBat)') };
  // The bat launches the sibling .vbs. If that is missing, do not spawn: on
  // Windows a missing .vbs makes wscript pop up a modal "cannot find script
  // file" dialog, and every retry popped another one (2026-12-22).
  const vbs = /\.bat$/i.test(bat) ? bat.replace(/\.bat$/i, '.vbs') : '';
  if (vbs && !existsSync(vbs)) return { ok: false, reason: 'comfy-down: missing launcher ' + vbs };
  // QQBOT_ROOT may be a data root (tests set it on purpose), while the bat
  // path was resolved from the resource root. Force the launcher's own root so
  // the bat cannot walk into the wrong tree.
  const root = dirname(dirname(dirname(bat)));
  await freeLlm(c, log);
  try {
    log?.('info', `[draw] ComfyUI 没起，后台启动：${bat}`);
    let spawnError = null;
    const child = spawn('cmd', ['/c', bat], {
      stdio: 'ignore', detached: true, windowsHide: true,
      env: { ...process.env, QQBOT_ROOT: root },
    });
    // spawn 的 ENOENT/EPERM 是异步 error 事件；只 try/catch 接不到，没监听器时
    // Node 会把它升级成未捕获异常。这里接住，并在等待循环里提前返回。
    child.once('error', (e) => {
      spawnError = e;
      log?.('warn', `[draw] ComfyUI 启动失败：${e?.message || e}`);
    });
    child.unref();
  } catch (e) {
    return { ok: false, reason: 'spawn-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }
  const until = Date.now() + num(c.bootWaitMs, 120000);
  while (Date.now() < until) {
    if (spawnError) {
      return { ok: false, reason: 'spawn-failed: ' + (spawnError instanceof Error ? spawnError.message : String(spawnError)) };
    }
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
 *
 * ★ K1 · 2026-12-21：三种结局必须分开，以前它们被压成同一个 {ok:false}：
 *   · denied    面板**明确拒绝**（HTTP 409 / {ok:false}）→ 调用方必须放弃，不许再提交工作流。
 *               面板拒绝意味着"显存不够 / 已有任务在跑"，这时候硬提交会：
 *               ① 和正在跑的 LLM 抢显存直接 OOM；② 绕过调度器，GPU 温度保护看不到它。
 *   · degraded  面板**连不上**（没起 / 超时）→ 老路径照跑（本机没装面板是合法状态）。
 *   · granted   拿到 token。
 * 区别靠 `denied` 字段，不靠 reason 文本（文本是给人看的，会被改）。
 */
const computePanel = () => String(process.env.COMPUTE_PANEL || 'http://127.0.0.1:8199').replace(/\/+$/, '');

async function jobAcquire(kind, c) {
  const panel = computePanel();
  // ★ 409 + code=busy 是**瞬态**的：面板底下某个后端正在收尾（闲置回收、
  //   上一张图的 release 还没跑完）。新版面板会自己等；但用户很可能
  //   还挂着旧版面板，这里再兜一层保险：短退避重试，避免“出图凭空失败”。
  //   其他 4xx（显存不够、维护模式）是确定拒绝，不重试。
  const deadline = Date.now() + num(c?.jobAcquireRetryMs, 12000);
  for (;;) {
    const hit = await jobAcquireOnce(panel, kind, c);
    if (hit.ok || !hit.ok && !(hit.status === 409 && hit.code === 'busy')) return hit;
    if (Date.now() >= deadline) return hit;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function jobAcquireOnce(panel, kind, c) {
  try {
    const r = await fetch(panel + '/api/job/acquire', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, backend: 'comfyui' }),
      signal: AbortSignal.timeout(num(c?.jobAcquireTimeoutMs, 180000)),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j?.ok) {
      // 2026-12-22（K1）：只要面板有 HTTP 回应而没授权，就一律拒绝。
      // 旧实现把 5xx 和 200+{ok:false} 当"面板自己出问题"→ degraded → 照样提交，
      // 等于绕过调度器/温控；v5 要求「不能由网络失败隐式触发独立模式」。
      // 只有 fetch 抛错/超时（下面的 catch）才是"面板连不上"。
      const rejected = true;
      return {
        ok: false,
        denied: rejected,
        status: r.status,
        code: String(j?.error || ''),
        degraded: false,
        reason: String(j?.message || j?.error || '').trim() || ('http-' + r.status + (r.ok ? '（面板未返回 ok）' : '')),
      };
    }
    // 有授权也必须带有效 token；200+{ok:true} 却无 token 是坏契约，不能当成已授权。
    const token = typeof j.token === 'string' ? j.token.trim() : '';
    if (!token) {
      return { ok: false, denied: true, status: r.status, code: 'missing-token', degraded: false,
        reason: '算力面板回了 ok 但没有有效 token，拒绝提交（不能无凭证占用受管资源）' };
    }
    return { ok: true, token, panel, mode: j?.job?.mode, plan: j?.plan };
  } catch (e) {
    return { ok: false, denied: false, degraded: true, reason: e instanceof Error ? e.message : String(e) };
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
async function drawInner(prompt, opts = {}, cfg) {
  /**
   * 出图任务号。★ 由外层收口层**预先分配**后传进来，不在这里现生。
   *
   * 为什么要预先分配：以前任务号是在真正提交 ComfyUI 那一层才生成的，
   * 于是“连提交都没到”的失败（GPU 调度器拒绝、档位不认识）**根本没有任务号**，
   * 台账里就不会有这一笔，收口层也无从下手。预先分配后，每次 draw() 都有一条账。
   */
  let __tid = String((opts && opts.__preTaskId) || '');
  const tag = (o) => {
    if (o && typeof o === 'object' && __tid) { o.__taskId = __tid; if (o.__promptId === undefined) o.__promptId = ''; }
    return o;
  };
  // cfg 常被调用方当成「只需覆盖 dataRoot」的补丁传进来，所以先垫一层文件配置，
  // 否则 backend/comfyUrl 这类键会被整个丢掉（曾导致 comfyui 后端不生效）。
  const base = loadConfig((cfg && cfg.dataRoot) || (opts.cfg && opts.cfg.dataRoot));
  const c = { ...base, ...(cfg || {}), ...(opts.cfg || {}) };
  // 单次调用指定档位：opts.profile='qwen-image' 只影响这一次，不写回 draw-config.json
  let usedProfile = String(c.activeProfile || '');
  const wantProfile = String(opts.profile || (opts.cfg && opts.cfg.profile) || '').trim();
  if (wantProfile) {
    // ★ K2-b：不能只 Object.assign(overrides) —— 那样"这次切到 flux"会继续挂着
    //   配置里 krea2 的 comfyUnet/comfyLora。改走 effectiveConfig，按目标档的架构重算。
    const picked = applyProfileTo(c, wantProfile);
    if (!picked) return tag({ ok: false, reason: 'unknown-profile: ' + wantProfile, profiles: listProfiles(c) });
    // 2026-12-22（K2）：切档以**原始顶层配置**（base.raw）为基准，见 rebuildForProfile。
    const { eff, rebuilt } = rebuildForProfile(base, cfg, wantProfile,
      opts.cfg && typeof opts.cfg === 'object' ? opts.cfg : {});
    for (const k of Object.keys(c)) delete c[k];
    Object.assign(c, rebuilt);
    c.comfyArch = eff.arch;
    usedProfile = eff.profile || picked.name;
    // 资源路径按新配置重算（换架构后 VAE/文本塔都变了）
    Object.assign(c, resolveAssets(c));
  }
  // ★ K4：一进来就先落一条账。以前是“提交前才记”，结果调度器拒绝、
  //   档位不认识这类“根本没进到提交”的失败在台账里查不到任何踪迹。
  //   先记一笔不会带来任何副作用：外层收口会把它改成真正的终态。
  if (__tid) {
    try { upsertTask(c, __tid, { status: 'submitting', submitted: false, profile: usedProfile }); } catch { /* 台账不可用不能挡住出图 */ }
  }
  const text = String(prompt || '').trim().slice(0, num(c.maxPromptChars, 300));
  if (!text) return tag({ ok: false, reason: 'empty-prompt' });

  // 统一产出根（2026-11-28）：所有产物只落 F:\qqbot\out\<image|video|audio|text>\<yyyy-MM>\
  //   之前画图默认藏在 {dataRoot}/.qqbot/draw，主人根本找不到；现在和本地模型/SD/工具箱同一个出口。
  const ym = new Date().toISOString().slice(0, 7);
  const dir = join(__repoRoot(), 'out', 'image', ym);
  try { mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  // ★ K4：默认文件名以前是 `draw-${Date.now()}.png`。同一毫秒里两次出图（连拍/并发）
  //   会撞同一个名字：后一张覆盖前一张，或者 `.part-<pid>` 临时文件互相踩。
  //   现在带上进程号 + 4 位随机，撞名概率降到"几乎不可能"，同时保持可读、可排序。
  const uniq = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  const out = opts.out || join(dir, `draw-${uniq}.png`);
  if (isComfy(c)) return tag({ ...(await drawComfy(text, opts, c, out)), profile: usedProfile });

  const ready = await ensure(c);
  if (!ready.ok) return tag({ ok: false, reason: 'server: ' + (ready.reason || '?') });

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
    if (!r.ok || j?.ok !== true) return tag({ ok: false, reason: 'draw-failed: ' + (j?.error || 'http-' + r.status) });
    const p = String(j.path || out);
    let bytes = 0;
    try { bytes = statSync(p).size; } catch { /* ignore */ }
    return tag({ ok: true, path: p, ms: num(j.ms, 0), seed: num(j.seed, 0), bytes, device: ready.device || '' });
  } catch (e) {
    return tag({ ok: false, reason: 'request-failed: ' + (e instanceof Error ? e.message : String(e)) });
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

/** Krea 2 Turbo FP8 工作流（comfyArch=krea2 时用）。
 *
 *  ★ 2026-12-21（K2-b）**单一事实源**：节点图来自 config/workflows/krea2-t2i.json，
 *    这里只负责①读文件②替换占位符③按配置挂/摘节点。以前这里是第二份内联节点图，
 *    注释写着"与 json 保持一致"，实际上两边已经在悄悄漂移
 *    （json 里 ComfyUI 是 1536x864 固定尺寸、没有占位符，永远不会跟着 draw-config 走；
 *    代码里多了二采与 lora 判断）——改一处忘另一处，最后谁也说不清线上跑的是哪张图。
 *    现在：文件在 → 用文件；文件缺/坏 → 回退到内置兜底图 **并把原因带出去**，
 *    绝不静默换模型（那正是"选了 Krea2 却出 flux 样张"的来源）。
 *
 *  JSON 约定（见该文件 _doc）：占位符是字符串形式的 <PROMPT>/<NEGATIVE>/<WIDTH>/<HEIGHT>/<SEED>/<STEPS>/<CFG>。
 *  - 没写 <NEGATIVE> 的模板 → 负向文本直接留空（krea2 是 turbo，本来就不吃负向）
 *  - 没写 LoraLoader 的模板 → 不插 lora；写了但配置里没 comfyLora → 摘掉节点并把引用改直连
 *    （否则 ComfyUI 会报 lora 文件不存在，或者更糟：悄悄按 0 强度跑）
 *  - 占位符替换后仍是字符串的数值位 → 明确报错，不把 "<SEED>" 发给 ComfyUI
 */
const KREA2_PLACEHOLDERS = {
  '<PROMPT>': (v) => String(v.prompt || ''),
  '<NEGATIVE>': (v) => String(v.negative || ''),
  '<WIDTH>': (v) => Math.round(Number(v.width)),
  '<HEIGHT>': (v) => Math.round(Number(v.height)),
  '<SEED>': (v) => Math.round(Number(v.seed)),
  '<STEPS>': (v) => Math.max(1, Math.round(Number(v.steps))),
  '<CFG>': (v) => Number(v.cfg),
};

/** 递归替换占位符：整串恰好是占位符 → 换成真类型（数字就是数字）；夹在文本里 → 字符串插值。 */
function fillPlaceholders(node, values, where) {
  if (Array.isArray(node)) return node.map((x, i) => fillPlaceholders(x, values, where + '[' + i + ']'));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '_doc' || k.startsWith('_')) continue; // 文档注释不进工作流
      out[k] = fillPlaceholders(v, values, where + '.' + k);
    }
    return out;
  }
  if (typeof node !== 'string') return node;
  const keys = Object.keys(KREA2_PLACEHOLDERS);
  const hit = keys.find((p) => node === p);
  if (hit) {
    const v = KREA2_PLACEHOLDERS[hit](values);
    if (typeof v === 'number' && !Number.isFinite(v)) {
      throw new Error('placeholder ' + hit + ' @' + where + ' 取值不合法（' + v + '）');
    }
    return v;
  }
  let s = node;
  for (const p of keys) if (s.includes(p)) s = s.split(p).join(String(KREA2_PLACEHOLDERS[p](values)));
  // 插值后还残留 "<XXX>" 说明模板用了不认识的占位符：报出来，别带着问号去请求
  const leftover = s.match(/<[A-Z_]{2,}>/);
  if (leftover) throw new Error('未知占位符 ' + leftover[0] + ' @' + where);
  return s;
}

/** 删掉某节点，并把所有引用它的 [id, slot] 改成 fallback。用于"配置里没配 lora"。 */
function dropNode(wf, dropId, fallbackBySlot = {}) {
  const fallback = fallbackBySlot;
  for (const [id, node] of Object.entries(wf)) {
    if (id === dropId || !node || typeof node.inputs !== 'object') continue;
    for (const [k, v] of Object.entries(node.inputs)) {
      if (Array.isArray(v) && String(v[0]) === String(dropId)) {
        const fb = fallback[v[1] ?? 0];
        if (!fb) throw new Error('节点 ' + id + '.' + k + ' 引用了被删除的 ' + dropId + '[' + v[1] + ']，但没有兜底连线');
        node.inputs[k] = fb;
      }
    }
  }
  delete wf[dropId];
  return wf;
}

/** 找到第一个 LoraLoader（模板里通常就是 10 号） */
function findLoraNodeId(wf) {
  for (const [id, n] of Object.entries(wf)) {
    if (n && n.class_type === 'LoraLoader') return id;
  }
  return '';
}

/** 工作流文件路径解析：配置给了相对路径 → 按资源根拼；绝对路径 → 尊重配置。
 *  这样"新电脑没有原盘符"时只要 QQBOT_RESOURCE_ROOT 指对，工作流就找得到。 */
function krea2WorkflowPath(c) {
  const raw = String(c.comfyWorkflow || '').trim();
  const rel = raw || REL.workflowKrea2;
  if (!rel) return '';
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('/') || rel.startsWith('\\\\')) return rel; // 绝对路径：尊重配置
  const assets = resolveAssets(c);
  return path.join(assets.resourceRoot || __repoRoot(), rel);
}

/** 读模板（带进程内缓存；文件 mtime 变了自己失效，改完 json 不用重启） */
const _wfCache = new Map();
function readKrea2Template(c) {
  const file = krea2WorkflowPath(c);
  if (!file) return { ok: false, reason: '工作流路径为空（comfyWorkflow / REL.workflowKrea2 都没配）' };
  try {
    const st = fs.statSync(file);
    const hit = _wfCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return { ok: true, file, json: hit.json, cached: true };
    const json = JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''));
    _wfCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, json });
    return { ok: true, file, json };
  } catch (e) {
    return { ok: false, file, reason: (e instanceof Error ? e.message : String(e)) };
  }
}

/** 内置兜底图：**只在工作流文件缺失/损坏时**用，且返回值里会带 workflowFallback 标记。
 *  内容和 config/workflows/krea2-t2i.json 的"基础段"等价，别在这里加新特性。 */
function krea2FallbackWorkflow() {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_turbo_fp8.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'krea2', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '10': { class_type: 'LoraLoader', inputs: { model: ['1', 0], clip: ['2', 0], lora_name: '', strength_model: 1, strength_clip: 1 } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['10', 1], text: '<PROMPT>' } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['10', 1], text: '<NEGATIVE>' } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: '<WIDTH>', height: '<HEIGHT>', batch_size: 1 } },
    '7': { class_type: 'KSampler', inputs: { model: ['10', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0], seed: '<SEED>', steps: '<STEPS>', cfg: '<CFG>', sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'qqbot/krea2' } },
  };
}

function comfyKrea2Workflow(c, prompt, negative, w, h, steps, seed, cfg = 1) {
  const tpl = readKrea2Template(c);
  let wf;
  let fallbackReason = '';
  if (tpl.ok) {
    wf = fillPlaceholders(tpl.json, { prompt, negative, width: w, height: h, seed, steps, cfg }, '$');
  } else {
    fallbackReason = tpl.reason || 'unknown';
    wf = fillPlaceholders(krea2FallbackWorkflow(), { prompt, negative, width: w, height: h, seed, steps, cfg }, '$');
  }

  // ── lora：模板有 LoraLoader 节点时，按配置决定留还是摘
  const loraId = findLoraNodeId(wf);
  if (loraId) {
    const raw = c.comfyLora;
    const name = String(typeof raw === 'string' ? raw : (raw && raw.name) || '').trim();
    // ★ 2026-12-21 修：原来写的是 `s > 0 ? s : 1`，于是 strength: 0 会被**改写成 1**——
    //   用户手动填 0 的意思明明是"这次别挂风格"，结果被满强度挂上，正好反着来。
    //   现在：0 或负数 = 明确要求不挂（走摘节点那条路）；没填/填坏了才退回 1。
    //   写成字符串 "0"/"0.7" 也认（配置是手改的，JSON 里常带引号）。
    const s = typeof raw === 'object' && raw && raw.strength !== undefined && raw.strength !== null && raw.strength !== ''
      ? Number(raw.strength)
      : NaN;
    const strength = Number.isFinite(s) ? s : 1;
    if (!name || strength <= 0) {
      // 没配 lora：摘掉节点，模型/文本用直连，强度不再有歧义
      // （强度为 0 等价于不挂：留着节点只会让 ComfyUI 白读一次文件）
      // CLIPLoader 只有一个输出口（slot 0）：文本编码器必须接回 ['2', 0]。
      // 以前写成 ['2', 1]（把 LoraLoader 的 clip 输出口号误当成 CLIPLoader 的），
      // 强度 0 / 未配 lora 时 ComfyUI 会直接 400（不存在的输出槽）。
      dropNode(wf, loraId, { 0: ['1', 0], 1: ['2', 0] });
    } else {
      // 配了 lora：以配置为准（模板里的文件名只是示例）
      wf[loraId].inputs.lora_name = name;
      wf[loraId].inputs.strength_model = strength;
      wf[loraId].inputs.strength_clip = strength;
    }
  } else if (c.comfyLora) {
    // 模板里没有 lora 节点却配了 lora：不能装作挂上了（旧代码正是这样，.models/krea2/loras 从没被加载）
    fallbackReason = (fallbackReason ? fallbackReason + '; ' : '')
      + '工作流模板里没有 LoraLoader 节点，comfyLora 无法生效';
  }

  // ── 二采：只在模板确实是"基础段"（7→8）时挂；模板自己写好了二采就照模板走
  const directDecode = Array.isArray(wf['8']?.inputs?.samples) && wf['8'].inputs.samples[0] === '7';
  if (c.comfyTwoPass === true && directDecode) {
    const scaleBy = Math.max(1, Math.min(2, num(c.comfyUpscaleBy, 1.5)));
    const rSteps = Math.max(2, Math.min(20, Math.round(num(c.comfyRefineSteps, 6))));
    const rDenoise = Math.max(0.15, Math.min(0.6, num(c.comfyRefineDenoise, 0.35)));
    const finalMax = Math.max(1024, Math.min(3072, Math.round(num(c.comfyFinalMax, 2048))));
    const shrink = Math.min(1, finalMax / Math.max(w, h) / scaleBy);
    const ks = wf['7'].inputs;
    wf['20'] = { class_type: 'LatentUpscaleBy', inputs: { samples: ['7', 0], upscale_method: 'bislerp', scale_by: scaleBy } };
    wf['21'] = {
      class_type: 'KSampler',
      inputs: {
        model: ks.model, positive: ks.positive, negative: ks.negative, latent_image: ['20', 0],
        seed, steps: rSteps, cfg: num(cfg, 1), sampler_name: 'euler', scheduler: 'simple', denoise: rDenoise,
      },
    };
    wf['8'].inputs.samples = ['21', 0];
    if (shrink < 0.999) {
      wf['30'] = { class_type: 'ImageScaleBy', inputs: { image: ['8', 0], upscale_method: 'lanczos', scale_by: shrink } };
      wf['9'].inputs.images = ['30', 0];
    }
  }

  // 把诊断信息挂在工作流对象上：drawComfyOnce 会把它带进返回值与日志，
  // 让"到底跑的是文件还是兜底"这件事在机器上可查，而不是靠人回忆。
  Object.defineProperty(wf, '__diagnostics', {
    value: {
      source: tpl.ok ? (tpl.cached ? 'workflow-file(cached)' : 'workflow-file') : 'builtin-fallback',
      file: tpl.file || '',
      fallbackReason,
      lora: loraId && wf[loraId] ? String(wf[loraId].inputs.lora_name || '') : '',
      twoPass: !!wf['21'],
    },
    enumerable: false,
    configurable: true, // recordWorkflowSummary 要在这块之上补参数/权重指纹
  });
  return wf;
}

/** 走 ComfyUI 出图：抢 GPU 凭证 → 提交 → 轮询 /history → 取回 /view 落盘 → 还凭证
 *
 *  ★ K1 · 2026-12-21：**被拒绝就不许再往下走**。
 *    旧实现：`const credit = await jobAcquire(...)` 之后无论 credit.ok 是什么都
 *    `return await drawComfyOnce(...)` ---- drawComfyOnce 里只有一句
 *    `if (!credit?.ok) await freeLlm(c)`，然后就去 ensureComfy + POST /prompt。
 *    也就是说"调度器说不许"，出图这边理解成"那我自己腾一下"，
 *    和正在跑的 35B 抢显存、并且绕开了温控。
 *    现在：denied（面板明确 4xx 拒绝）→ 直接返回失败，不 spawn、不提交、不占 GPU；
 *          degraded（面板连不上）→ 保持原行为，走老路径只腾 LLM。
 */
async function drawComfy(text, opts, c, out) {
  const credit = await jobAcquire('image', c);
  if (credit && credit.ok === false && credit.denied) {
    return {
      ok: false,
      path: '',
      reason: `gpu-denied: ${credit.reason || '调度器拒绝'}`,
      denied: true,
      code: credit.code || '',
      status: credit.status || 0,
    };
  }
  // 2026-12-22（K1）：离线独立模式必须显式配置。授权服务连不上/超时（degraded）时，
  // 默认必须拒绝；只有配置里写 allowStandalone:true 才允许走"自己腾显存再直接提交"的老路。
  if (credit && credit.ok === false && credit.degraded && c.allowStandalone !== true) {
    return {
      ok: false,
      path: '',
      reason: `gpu-panel-unreachable: ${credit.reason || '算力面板连不上'}（未显式允许独立模式；需要离线出图请把 draw-config.json 的 allowStandalone 设为 true）`,
      denied: true,
      code: 'standalone-not-allowed',
      status: 0,
    };
  }
  try {
    // 把任务号带回来：这一层不关心失败还是成功，
    // 只要真的提交了，台账就得认得回来。
    let sink = null;
    const r = await drawComfyOnce(text, opts, c, out, credit, (info) => { sink = info; });
    if (sink && r && typeof r === 'object') {
      r.__taskId = sink.taskId;
      r.__promptId = typeof sink.promptId === 'function' ? sink.promptId() : '';
    }
    return r;
  } finally {
    await jobRelease(credit);
  }
}

/** 读一次本机 GPU 状态；读不到返回 null（不影响出图，只影响保护判断）。 */
/**
 * 读一次 GPU 温度/负载。读不到返回 null（调用方不许因此判失败）。
 *
 * ★ K4：gpuProbe 让测试能塞假 GPU（本机没显卡也要能验高温保护）。
 *   生产永远走下面 execFileSync 那条；这个钩子只在测试里被替换。
 */
let gpuProbe = null;

/**
 * ★ K4：落盘钩子。生产是 null，直接用 node:fs 的实现；
 *   测试把它换成"写完临时文件就抛错"的版本，用来验证**半截文件不会留在目标路径上**。
 *
 * 为什么要这个钩子：原子落盘的价值恰恰在于"中途炸了"那一刻。
 * 只断言"成功后没有 .part 残留"是测不出的——直接 writeFileSync 写目标文件
 * 同样不会留 .part，两种实现都绿。必须能真的把写入打断。
 */
let fsHooks = null;
// ★ K4 · nvidia-smi 的延迟：本机实测 63–79ms（5 次），而采样间隔是 5 秒（见下方
//   `Date.now() - lastGpuAt >= 5000`），占比约 1.4%，**不是瓶颈，无需改成异步**。
//   唯一的隐患是它是 execFileSync：出图时显卡正忙，nvidia-smi 偶发要等几百毫秒甚至
//   卡到 5 秒超时，而 Node 是单线程——这期间整个进程（含同进程的聊天收发、定时器）
//   都被堵住。所以加一层 1 秒短缓存：同一个窗口内只真调一次，其余复用上次读数。
//   采样间隔本来就 5 秒，这层缓存不会改变任何判据（高温要连续 hotAbortMs 才中止）。
let _gpuCache = { at: 0, val: null };
function gpuSnapshot() {
  if (typeof gpuProbe === 'function') {
    try { return gpuProbe(); } catch { return null; }
  }
  const now = Date.now();
  if (now - _gpuCache.at < 1000) return _gpuCache.val;
  let val = null;
  try {
    const line = execFileSync('nvidia-smi', [
      '--query-gpu=temperature.gpu,utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim().split(/\r?\n/)[0] || '';
    const [temp, util, used, total] = line.split(',').map((x) => Number(String(x).trim()));
    if (Number.isFinite(temp)) val = { temp, util: Number.isFinite(util) ? util : 0, used, total };
  } catch { val = null; }
  _gpuCache = { at: now, val };
  return val;
}
/** 测试用：把缓存清掉，保证用例之间不串味 */
function resetGpuCache() { _gpuCache = { at: 0, val: null }; }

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

/**
 * 从 /history 的 outputs 里挑出"最终那张图"。
 *
 * ★ K4：以前取 `Object.keys(outs)` 第一个。键就是节点 id，对象整数键恰好升序，
 *   看着"稳"，其实是巧合；更麻烦的是**判断不出哪个节点才是最终图**——
 *   预览节点、蒙版（mask）、调试图也都是 images，随便取就可能拿到蒙版。
 * 规则：真输出(type==='output') 优先于 temp/preview；同档里节点 id 大的优先
 *   （图里 SaveImage 一般排在最后）；再平手按文件名，保证结果稳定可复现。
 *
 * ★ K4 · 2026-12-21：再加一条**最强的**判据 —— 本次提交时用的那个 SaveImage 节点 id。
 *   上面那些规则都是"猜"，只有这条是"知道"：工作流里有几个 SaveImage 时
 *   （比如模板 10 号节点是最终图、9 号是中间预览），按 id 最大去猜恰好猜对是运气；
 *   一旦模板加了更靠后的调试图，规则就会静默取错，而且看起来一切正常。
 *   传了 expectedNode 就只认那个节点，找不到再退回猜。
 */
function pickHistoryImage(outs, expectedNode = null) {
  const nodes = Object.keys(outs || {});
  // ① 知道是哪个节点：只认它，别的节点（预览/蒙版/调试图）一概不看
  if (expectedNode !== null && expectedNode !== undefined && expectedNode !== '') {
    const want = String(expectedNode);
    if (nodes.includes(want)) {
      const arr = outs[want]?.images;
      const hit = Array.isArray(arr) ? arr.find((x) => x && x.filename) : null;
      if (hit) return hit;
    }
    // 指定节点还没出现在 outputs 里 —— 说明它没跑完，宁可返回 null 让上层继续等，
    // 也不要拿别的节点的图顶上去（那正是"预览早于最终图"会踩的坑）。
    return null;
  }
  const picked = nodes
    .map((node) => {
      const arr = outs[node]?.images;
      const first = Array.isArray(arr) ? arr.find((x) => x && x.filename) : null;
      return first ? { id: Number(node), img: first } : null;
    })
    .filter(Boolean)
    .sort((a, b) => {
      const ta = a.img.type === 'output' ? 0 : 1;
      const tb = b.img.type === 'output' ? 0 : 1;
      if (ta !== tb) return ta - tb;
      const na = Number.isFinite(a.id) ? a.id : -1;
      const nb = Number.isFinite(b.id) ? b.id : -1;
      if (na !== nb) return nb - na;
      return String(a.img.filename).localeCompare(String(b.img.filename));
    });
  return picked.length ? picked[0].img : null;
}

/**
 * 任务还在队列里吗？返回 true / false / null（问不出来）。
 *
 * ★ K4 · 2026-12-21：以前是 `JSON.stringify(row).includes(pid)` —— 两个问题：
 *   ① **子串匹配**：pid 是 "abc" 时，"abc123" 这种别人的任务也算命中，
 *      结果是"任务还在跑"永远误判成真，一直等到 hardDeadline；
 *   ② 不认结构：ComfyUI 的 /queue 每行是 `[number, prompt_id, prompt, extra, outputs]`，
 *      pid 固定在索引 1；靠字符串搜等于放弃了"这个字段根本不存在"的信息。
 * 判不出来一律返回 null，让调用方走"不因此判失败"的老路——
 * 宁可多等，也不要凭一个瞎猜的 false 把还在跑的任务判死。
 */
/**
 * 重启后认领一个旧任务：先查历史，能复用就复用，别重排。
 *
 * ★ K4 · 2026-12-22。没有这一步，台账只是个日志——记了也没人看，
 *   重启后照样会重新提交一遍，ComfyUI 里同一张图跑两遍、抢显存。
 *
 * 返回四种结论（调用方据此决定要不要重提）：
 *   { state:'done', image }      历史里有图 → **直接用这张**，绝对不要重提
 *   { state:'running' }          还在队列里跑 → 接着等，不要重提
 *   { state:'absent' }           队列和历史都没有 → 可以安全重提
 *   { state:'unknown', reason }  查不清（服务挂了/超时）→ **不要重提**，宁可让用户再点一次
 *
 * 为什么 'unknown' 严禁当 'absent'：换个说法就是"不确定时默认已经在跑"。
 * 猜错的代价是一张图排队两遍（占显存、拖慢别人），比多等一会儿贵得多。
 */
/**
 * 入口处的认领决策：这一组输入是不是已经有一张图在跑/已经跑完了？
 *
 * ★ K4 · 2026-12-22。「重启后重复排队」的期间实现。
 * 场景：用户点了出图 → 进程被重启 → 用户又点了一次（或者上层自动重试）。
 * 以前这里会**老老实实再提交一遍**，ComfyUI 里同一张图跑两遍。
 *
 * 现在：先按幂等键翻台账，找到还没结束的旧任务就去问 ComfyUI 它到底怎么样了：
 *   - 已经有图 → 直接把图还给上层（**不提交**），上层照常交付；
 *   - 还在跑   → 返回一个 blocking 结果，告诉上层"在跑，别重提"；
 *   - 查不清   → 也返回 blocking（宁可多等，也不要重复排队）；
 *   - 确实没有 → 返回 null，让调用方走正常提交流程。
 *
 * 只在"同一组输入"上生效（幂等键相同），不会拦住用户真想再来一张的需求——
 * 想再来一张就改 seed / 改提示词，幂等键自然就变了。
 */
/**
 * 把 ComfyUI 历史里的一张图真正取回本地：下载 → 验字节 → 原子落盘。
 *
 * ★ K4 · 2026-12-22。重启认领时复用原图，必须走和正常出图**完全相同**的
 * 下载与校验，否则“复用”就成了一条没人验证过的旁路：
 * 服务端回一页 HTML 也会被当成 png 存下来。
 *
 * 失败一律返回 null（不抛），让调用方退回“重新出一张”——
 * 复用只是省事，不能因为省事而把整个出图卡死。
 */
async function downloadHistoryImage(cfg, image, out) {
  // 2026-12-22（K4）：这里查的是 ComfyUI 的 /history + /view，不是 SD 的 baseUrl(7861)。
  // 真实配置只写 comfyUrl；以前用 baseUrl 会打到 7861 → 重启认领/取图永远失败。
  const base = comfyBase(cfg);
  const viewTimeout = Math.max(5000, num(cfg && cfg.comfyViewTimeoutMs, 60000));
  const tmpOut = out + '.part-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  try {
    const q = new URLSearchParams({
      filename: image.filename,
      subfolder: image.subfolder || '',
      type: image.type || 'output',
    });
    const got = await fetchWithTimeout(base + '/view?' + q.toString(), { timeoutMs: viewTimeout });
    if (!got.ok) return null;
    const buf = got.body || Buffer.alloc(0);
    if (!checkImageBytes(buf).ok) return null;
    mkdirSync(dirname(out), { recursive: true });
    if (fsHooks && typeof fsHooks.writeAndRename === 'function') {
      fsHooks.writeAndRename(tmpOut, out, buf);
    } else {
      writeFileSync(tmpOut, buf);
      renameSync(tmpOut, out);
    }
    return { path: out, bytes: buf.length };
  } catch {
    try { if (existsSync(tmpOut)) unlinkSync(tmpOut); } catch { /* ignore */ }
    return null;
  }
}

export async function reclaimIfDuplicate(cfg, key, { excludeTaskId = '', now = Date.now(), out = '' } = {}) {
  if (!key) return null;
  const cands = pendingTasks(cfg, { now }).filter(
    (t) => t && t.idempotencyKey === key && t.taskId !== excludeTaskId,
  );
  if (!cands.length) return null;
  // 最近的那条最可能是"正在跑的那张"
  cands.sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
  const task = cands[0];

  const r = await claimTaskFromLedger(cfg, task, { now });

  if (r.state === 'done') {
    // ★ 光知道“历史里有图”不够：上层要的是**本地一个能发出去的文件**。
    //   out 没给（就是不知道放哪）就不充充复用，而是放行让调用方正常出图。
    const saved = out ? await downloadHistoryImage(cfg, r.image, out) : null;
    if (!saved) {
      // 下不下来（图被清了/校验不过）也不能就此报错：把旧任务标失败，让下面正常提交。
      upsertTask(cfg, task.taskId, { status: 'failed', why: 'reuse-download-failed' });
      return null;
    }
    upsertTask(cfg, task.taskId, { status: 'done', reusedBy: 'restart-claim' });
    return {
      ok: true,
      path: saved.path,
      bytes: saved.bytes,
      reused: true,
      taskId: task.taskId,
      promptId: task.promptId || '',
      note: '同一组输入先前已经出过图，直接复用，没有重复排队',
    };
  }
  if (r.state === 'running') {
    return {
      ok: false,
      busy: true,
      reason: 'comfy-inflight: 同一组输入已经有一张图在跑（task ' + task.taskId + '）',
      hint: '等它出完再要；确实想要新的一张，就换个 seed 或者改一句提示词',
      submitted: true,
      uncertain: true,
      taskId: task.taskId,
      promptId: task.promptId || '',
    };
  }
  if (r.state === 'unknown') {
    return {
      ok: false,
      busy: true,
      reason: 'comfy-unverified: 上一次的提交状态查不清（' + String(r.reason || '') + '）',
      hint: '不确定那张图是不是在跑，先别重提；过一会儿再看，或者去 ComfyUI 队列里确认',
      submitted: 'unknown',
      uncertain: true,
      taskId: task.taskId,
      promptId: task.promptId || '',
    };
  }
  // absent：真的没有了。把它标成 failed，免得下次又被翻出来。
  upsertTask(cfg, task.taskId, { status: 'failed', why: r.why || 'absent' });
  return null;
}

export async function claimTaskFromLedger(cfg, task, opts = {}) {
  const base = comfyBase(cfg);
  if (!task || !task.taskId) return { state: 'absent' };
  const pid = String(task.promptId || '');

  // 提交超时/回执丢失：连 prompt_id 都没有，只能去队列里找幂等键。
  // 找不到就是真没提交过（或者早就跑完被别的进程取走了），可以重提。
  if (!pid) {
    // 2026-12-22（K4）：提交超时（submitted:'unknown'）或进程崩在提交途中（status:'submitting'）
    // 的记录没有 prompt_id —— 这正是"回执丢了、图可能已经在跑"的典型形态。
    // 以前这里直接当 absent，让上层放行重提 → ComfyUI 里同一张图排两遍。
    if (task.submitted === 'unknown' || task.uncertain === true || task.status === 'submitting') {
      return { state: 'unknown', reason: 'submit-inflight-no-prompt-id' };
    }
    const pending = pendingTasks(cfg, opts);
    const dup = pending.find((t) => t.taskId !== task.taskId
      && t.idempotencyKey && t.idempotencyKey === task.idempotencyKey);
    // 同名幂等键的另一条还在跑 → 说明上次很可能提交成功了，只是回执没回来
    return dup ? { state: 'running', byIdempotency: dup.taskId } : { state: 'absent' };
  }

  const histTimeout = Math.max(2000, num(cfg.comfyPollTimeoutMs, 10000));
  // ① 先查历史：已经出完的图直接拿走，这是最省事也最正确的一条路
  try {
    const r = await fetchWithTimeout(base + '/history/' + encodeURIComponent(pid), { timeoutMs: histTimeout });
    if (!r.ok) {
      // 服务在但读不到这条记录：ComfyUI 重启过、历史被清过 → 确实没有了
      if (r.status === 404) return { state: 'absent', why: 'history-404' };
      return { state: 'unknown', reason: 'history-http-' + r.status };
    }
    const hist = r.json ? (r.json[pid] || null) : null;
    if (hist) {
      const outs = hist.outputs || {};
      const img = pickHistoryImage(outs, task.saveNode !== undefined ? task.saveNode : null);
      if (img) return { state: 'done', image: img };
      const err = comfyHistoryError(hist);
      // 历史里有记录但报错了 → 这个任务确实失败过，重提是合理的
      if (err) return { state: 'absent', why: 'history-error: ' + err };
      // 有记录但还没出图 → 当成还在跑，别急着重提
      if (hist.status && hist.status.status_str === 'error') return { state: 'absent', why: 'history-error-status' };
      return { state: 'running', why: 'history-no-image-yet' };
    }
  } catch (e) {
    // 网络炸了/超时：完全不知道那边什么情况，绝不能当成"没提交"。
    // ⚠️ 这里平时走不到：fetchWithTimeout 把网络错误也兜成 {ok:false} 了，
    //    所以"连不上"是靠上面的 status 分支返回 unknown 的。留着是防它以后改语义。
    return { state: 'unknown', reason: 'history-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }

  // ② 历史里没有：可能还在队列里排着/跑着
  try {
    const inQ = await comfyQueueHas(base, pid);
    if (inQ === true) return { state: 'running', why: 'in-queue' };
    if (inQ === null) return { state: 'unknown', reason: 'queue-unreadable' };
    // 队列明确说没有 + 历史明确没有 → 这个任务真的没了
    return { state: 'absent', why: 'not-in-queue' };
  } catch (e) {
    return { state: 'unknown', reason: 'queue-failed: ' + (e instanceof Error ? e.message : String(e)) };
  }
}

async function comfyQueueHas(base, pid) {
  if (!pid) return null;
  try {
    const r = await fetchWithTimeout(base + '/queue', { timeoutMs: 4000 });
    const q = r.ok ? r.json : null;
    if (!q) return null;
    const all = [...(Array.isArray(q?.queue_running) ? q.queue_running : []),
      ...(Array.isArray(q?.queue_pending) ? q.queue_pending : [])];
    const want = String(pid);
    return all.some((row) => {
      if (Array.isArray(row)) {
        // 标准结构：pid 在索引 1；也兼容别的索引上整值相等的情况
        return row.some((cell) => typeof cell === 'string' && cell === want);
      }
      if (row && typeof row === 'object') {
        return row.prompt_id === want || row.id === want;
      }
      return false; // 既不是数组也不是对象：不认，别拿它当证据
    });
  } catch { return null; }
}

async function drawComfyOnce(text, opts, c, out, credit, tagSink) {
  const base = comfyBase(c);
  const ready = await ensureComfy(c);
  if (!ready.ok) return { ok: false, reason: 'server: ' + (ready.reason || '?') };
  // 拿到凭证说明面板已经腾过显存；只有降级（面板没起）时才需要自己 freeLlm
  if (!credit?.ok) await freeLlm(c);

  // 提交之前先问一次 /object_info：缺节点/缺权重在这里就报清楚，别等 ComfyUI 回 400 一堆 JSON。
  // 只在 Krea2 档做（它是默认档，出错最容易被当成"画风变了"而不是"根本没跑"）；
  // 探针拿不到 object_info 时不拦——服务可能老版本，宁可让它试也不要在这一步瞎失败。
  if (String(c.comfyArch || '').toLowerCase() === 'krea2') {
    const oi = await fetchObjectInfo(base, 8000);
    if (oi.ok) {
      const v = verifyKrea2(oi.info, c);
      if (!v.ok) {
        return {
          ok: false,
          reason: 'krea2-not-ready: ' + (v.missing.length + v.nodeMissing.length) + ' 项缺失',
          hint: v.hint,
          missing: v.missing.map((m) => ({ node: m.node, field: m.field, want: m.want })),
          nodeMissing: [...new Set(v.nodeMissing)],
          submitted: false,
        };
      }
      c = { ...c, __krea2Verified: true };
    }
  }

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
  // 2026-12-19: qwen 档不能用 SD1.5 那条通用负向词——里面有 text/watermark，
  // 而 qwen 档的活儿恰恰是「把中文字画对」。负向压 text 会和 prompt 打架，
  // 实测表现是人物被压没、只剩一块干净的牌子。qwen 单独给一套不压文字的词。
  const negForQwen = String(c.negativeQwen || 'lowres, bad anatomy, bad hands, extra digit, fewer digits, cropped, worst quality, low quality, jpeg artifacts, blurry, ugly, deformed, extra limbs');
  const neg = arch === 'qwen' ? negForQwen : String(c.negative || '');
  const wf = arch === 'qwen'
    ? comfyQwenWorkflow(c, prompt, neg, w, h, steps, seed, num(opts.cfg, num(c.comfyCfg, 2.5)))
    : arch === 'krea2'
      ? comfyKrea2Workflow(c, prompt, neg, w, h, steps, seed, num(opts.cfg, num(c.comfyCfg, 1)))
      : comfyFluxWorkflow(c, prompt, neg, w, h, steps, seed, guidance);

  // ★ 2026-12-21：把「这张图到底用什么跑出来的」记成一份可复现的摘要。
  //   之前只记 source/lora/twoPass，"过两天想再出一张一样的"根本复现不了：
  //   步数、cfg、尺寸、seed 全是运行时算的，没人记。
  //   这里**绝不写提示词**（用户输的可能是私事），只写参数 + 权重文件的指纹。
  //   指纹用 mtime+size+sha256 前 12 位：换了同名但不同版本的文件能看出来，
  //   又不至于把大文件读两遍（sha256 走缓存，见 fileFingerprint）。
  // ⚠️ __diagnostics 是 defineProperty 定的（不可写）：必须整块重新定义，不能直接赋值。
  recordWorkflowSummary(wf, { c, arch, w, h, steps, seed, cfg: arch === 'qwen' ? num(opts.cfg, num(c.comfyCfg, 2.5))
    : arch === 'krea2' ? num(opts.cfg, num(c.comfyCfg, 1)) : null, guidance: arch === 'flux' ? guidance : null });

  const t0 = Date.now();
  let pid = '';
  // ★ K4：这一张图的身份证。提交前先落台账——重启后才认得出"上次提过什么"。
  // 优先用外层预分配的号（opts.__preTaskId）：同一次 draw() 只能有一个任务号，
  // 否则台账里会出现两条指向同一张图的孤儿记录。
  const drawTaskId = String((opts && opts.__preTaskId) || '') || ('draw-' + t0 + '-' + Math.random().toString(36).slice(2, 8));
  // 任务号交给调用方：draw() 外层收口靠它认领账。
  // 用回调而不是返回值：这个函数有十几个出口，
  // 每个都往回执里塞任务号的话，漏一个就会少记一笔。
  if (typeof tagSink === 'function') tagSink({ taskId: drawTaskId, promptId: () => pid });
  // ★ K4：提交前先把最终输出节点扫出来。
  //   这一步必须在台账之前：台账里要记下 saveNode，
  //   重启后才能按同一个节点去 /history 里把原图取回来。
  if (wf.__saveNode === undefined) {
    const saves = Object.keys(wf)
      .filter((k) => k !== '__diagnostics' && k !== '__saveNode' && wf[k] && wf[k].class_type === 'SaveImage')
      .map(Number)
      .filter((n) => Number.isFinite(n));
    wf.__saveNode = saves.length ? String(Math.max(...saves)) : null;
  }

  const drawIdemKey = idempotencyKey({
    prompt, width: w, height: h, steps, seed, arch,
    lora: (wf.__diagnostics && wf.__diagnostics.lora) || '',
  });
  // ★ K4：重启后先认领旧任务，能复用就复用。
  //   没有这一步，台账只是个日志——记了也没人看，
  //   重启后照样重新提交一遍，ComfyUI 里同一张图跑两遍、抢显存。
  //   只在我们真的对"同一组输入"重新提交时才认领；别的一律不碰。
  const reclaimed = await reclaimIfDuplicate(c, drawIdemKey, { excludeTaskId: drawTaskId, out });
  if (reclaimed) return reclaimed;
  upsertTask(c, drawTaskId, {
    status: 'submitting',
    submitted: false,
    idempotencyKey: drawIdemKey,
    promptId: '',
    arch,
    width: w,
    height: h,
    steps,
    seed,
    saveNode: wf.__saveNode || null,
    out,
  });
  const promptUrl = base + '/prompt';
  // ★ 本地元数据一律不发给 ComfyUI。校验器遇到不认识的键（哪怕值不是节点）有可能直接拒，
  //   把 "__diagnostics/__saveNode" 这些混进 prompt 是在赌对方宽容——不要赌。
  const outbound = {};
  for (const k of Object.keys(wf)) if (!k.startsWith('__')) outbound[k] = wf[k];
  const submitBody = JSON.stringify({ prompt: outbound, client_id: 'qqbot-draw-' + t0 });
  // 提交要留足时间：ComfyUI 接 /prompt 时会先做一遍图校验，大图（尤其带 lora 的二采）
  // 校验本身要几百毫秒到几秒；但**绝不能无限等**（见 fetchWithTimeout 注释）。
  const submitTimeout = Math.max(5000, num(c.comfySubmitTimeoutMs, 30000));
  try {
    const r = await fetchWithTimeout(promptUrl, {
      timeoutMs: submitTimeout,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: submitBody,
    });
    if (r.timeout) {
      // ★ 关键区分：提交请求超时不等于"没提交"。ComfyUI 可能已经收下并开始跑了，
      //   只是回执在路上丢了。报"没提交"会让人以为可以放心重试，结果出两张图/占两个名额。
      //   这里按"可能已提交但回执丢失"上报，并明确建议先用 /queue 查一眼再决定。
      return {
        ok: false,
        reason: 'comfy-submit-timeout: 提交请求 ' + submitTimeout + 'ms 没回音',
        hint: 'ComfyUI 可能已经收下这张图在跑了；先看 ComfyUI 队列/历史再决定要不要重试，别直接连发',
        submitted: 'unknown',
        uncertain: true,
      };
    }
    if (!r.ok) {
      // 4xx/5xx：ComfyUI 明确拒了，没有任务落库
      const why = explainComfyReject(r.json || {}, c);
      return {
        ok: false,
        reason: 'comfy-reject: ' + (why || (r.json ? JSON.stringify(r.json).slice(0, 220) : 'http-' + r.status)),
        hint: why || `ComfyUI 回了 HTTP ${r.status}，看服务端日志`,
        submitted: false,
      };
    }
    pid = String(r.json?.prompt_id || '');
    // ★ K4：拿到回执立刻落盘。这一刻之后，就算进程被重启，
    //   "这张图在 ComfyUI 里叫什么"也不会丢——重启后能直接查 /history 复用原图。
    if (pid) upsertTask(c, drawTaskId, { status: 'queued', submitted: true, promptId: pid });
    if (!pid) {
      // 200 但没有 prompt_id：格式不认识（版本差异），同样属于"不确定提交没提交"
      const why = explainComfyReject(r.json || {}, c);
      return {
        ok: false,
        reason: 'comfy-reject: ' + (why || 'ComfyUI 回了 200 但没有 prompt_id'),
        hint: why || 'ComfyUI 版本可能变了（/prompt 回执格式），先看队列里有没有这个任务',
        submitted: 'unknown',
        uncertain: true,
      };
    }
  } catch (e) {
    return {
      ok: false,
      reason: 'comfy-request-failed: ' + (e instanceof Error ? e.message : String(e)),
      submitted: 'unknown',
      uncertain: true,
    };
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
  // 取不到 history 的次数：单次读失败是正常的（ComfyUI 在出图高峰期 response 会慢），
  // 但**连续**读不到就不是"暂时不可见"了，得说话。以前这里 catch{} 全吞，最长能吞 3 小时。
  let histMiss = 0;
  let histLastErr = '';
  const histTimeout = Math.max(2000, num(c.comfyPollTimeoutMs, 10000));
  while (Date.now() < hardDeadline && !img) {
    await sleep(1200);
    let hist = null;
    {
      const r = await fetchWithTimeout(base + '/history/' + encodeURIComponent(pid), { timeoutMs: histTimeout });
      if (r.ok && r.json) {
        histMiss = 0;
        histLastErr = '';
        hist = r.json?.[pid] || null;
        const outs = (hist && hist.outputs) || {};
        // ★ K4：多个 SaveImage 时取哪张。规则见 pickHistoryImage（导出给测试直测）。
        //   以前是 `Object.keys(outs)` 里第一个——真正的问题是**判断不出哪个节点才是最终图**：
        //   预览节点、蒙版（mask）、调试图也是 images，随便取一个就可能拿到蒙版。
        //   优先用"提交时就知道的那个 SaveImage 节点 id"，猜不到才退回通用规则。
        const wantNode = wf.__saveNode !== undefined ? wf.__saveNode : null;
        const first = pickHistoryImage(outs, wantNode);
        if (first) img = first;
        const err = comfyHistoryError(hist);
        if (err && !img) return { ok: false, reason: 'comfy-error: ' + err, submitted: true };
      } else {
        histMiss++;
        histLastErr = r.timeout ? `timeout(${histTimeout}ms)` : (r.reason || ('http-' + r.status));
        // 连续 15 次（约 20 秒）都读不到 → 不再假装"还在跑"，明确报出来
        if (histMiss >= Math.max(3, num(c.comfyPollMissLimit, 15))) {
          return {
            ok: false,
            reason: `comfy-history-unreadable: 连续 ${histMiss} 次读不到 /history（最后错误 ${histLastErr}）`,
            hint: '图可能已经出完了但回执读不到：去 ComfyUI 的 output/qqbot 目录看一眼，再决定重试',
            submitted: true,
            uncertain: true,
          };
        }
      }
    }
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
            // ★ K4：能走到这里说明 prompt 早提交出去了、任务在 GPU 上跑着。
            //   不标 submitted:true 的话，上层会当成"没提交"直接重试 → 同一张图跑两遍，
            //   而且这时正是显存紧张的时候，重试等于火上浇油。
            return { ok: false, reason: `gpu-hot: temp=${lastGpu.temp}C util=${lastGpu.util}%`, submitted: true, uncertain: true };
          }
        } else {
          hotSince = 0;
        }
      }
    }
  }
  if (!img) {
    // 等满上限放弃：任务是提交过的，产物可能还在 ComfyUI 的 output 里
    return { ok: false, reason: 'comfy-max-wait(' + (Date.now() - t0) + 'ms)', submitted: true, uncertain: true };
  }

  // 取图：不能信任"HTTP 200 就当成 png"。
  // 2026-12-21 复查发现三件事以前都没管：
  //   ① /view 也是裸 fetch，没超时 → 图下到一半挂住，整个出图卡死
  //   ② writeFileSync 直接写目标文件 → 中途失败留下**半张图**，上层看到文件存在就以为成了
  //   ③ 不验内容 → ComfyUI 出错时可能回一页 HTML（<html>...），存成 .png 还是个"有效文件"
  // 现在：超时 + 验魔数 + 过小就判废 + 先写临时文件再原子改名。
  const viewTimeout = Math.max(5000, num(c.comfyViewTimeoutMs, 60000));
  //   ★ 临时名不能只用 pid：同一进程里并发出两张图，pid 是同一个，
  //     两张图会抢同一个 .part-<pid> 文件 → 一个 rename 走了、另一个 rename 报 ENOENT，
  //     或者干脆把别人的字节改名成自己的成品。带上时间戳+随机串，每张图唯一。
  const tmpOut = out + '.part-' + pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  try {
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const got = await fetchWithTimeout(base + '/view?' + q.toString(), { timeoutMs: viewTimeout });
    if (got.timeout) return { ok: false, reason: 'comfy-view-timeout: 取图 ' + viewTimeout + 'ms 没下完', submitted: true };
    if (!got.ok) return { ok: false, reason: 'comfy-view-http-' + got.status, submitted: true };
    const buf = got.body || Buffer.alloc(0);
    const v = checkImageBytes(buf);
    if (!v.ok) return { ok: false, reason: 'comfy-view-bad-image: ' + v.reason, submitted: true, hint: '服务端可能出错了，看一眼 ComfyUI 控制台' };
    // 写临时文件 + 原子改名。走 fsHooks 是为了让测试能在这里注入失败，
    // 验证"中途炸了也不会在目标路径留下半张图"——那是原子落盘的唯一意义。
    if (fsHooks && typeof fsHooks.writeAndRename === 'function') {
      fsHooks.writeAndRename(tmpOut, out, buf);
    } else {
      writeFileSync(tmpOut, buf);
      renameSync(tmpOut, out); // 同目录 rename：要么没有，要么是完整文件
    }
    // 显存回收交给算力面板（8199）：POST /api/job/release 会卸模型 + 冲 /free 的 flag
    // （0.4.0 的 /free 只打 flag，要补一个不含模型的小 prompt 才立刻生效），
    // 再把调度状态切回 LLM_PRIORITY 并在后台叫醒 Strata（68s 回到 141 专家）。
    // 兜底还有 --cache-none（services/comfyui/run_comfy.py），双保险。
    return { ok: true, path: out, ms: Date.now() - t0, seed, bytes: buf.length, device: 'cuda', workflow: wf.__diagnostics || null };
  } catch (e) {
    // 临时文件失败后不留垃圾
    try { if (existsSync(tmpOut)) unlinkSync(tmpOut); } catch { /* ignore */ }
    return { ok: false, reason: 'comfy-save-failed: ' + (e instanceof Error ? e.message : String(e)), submitted: true };
  }
}

/**
 * 出图入口（对外保持原名 draw）。★ K4 · 2026-12-22
 *
 * 为什么要外包一层而不是在每个 return 前手写台账：
 * drawInner 里有十几个出口（提交超时/被拒/无回执/取图失败/超时/成功…），
 * 手写只要漏一个，那条路就会永远卡在“还在跑”，而且**很难被发现**——
 * 图出来了、用户也收到了，只是下次要同一张时被自己拦住。
 * 收口到一个地方，就算以后新增出口也不会漏。
 */
export async function draw(prompt, opts = {}, cfg) {
  // ★ K4：任务号在**进来的第一步**就分配好。
  //   不能等到真提交 ComfyUI 才分配：“连提交都没到”的失败（GPU 调度器拒绝、
  //   档位不认识、提示词为空）也要留一条账，否则出事了根本查不到。
  const preTaskId = 'draw-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const opts2 = { ...(opts && typeof opts === 'object' ? opts : {}), __preTaskId: preTaskId };
  // 配置先按调用方传的盖一层（只为了知道台账落哪个 dataRoot）
  let c = null;
  try {
    c = { ...loadConfig((cfg && cfg.dataRoot) || (opts && opts.cfg && opts.cfg.dataRoot)), ...(cfg || {}), ...((opts && opts.cfg) || {}) };
  } catch { c = null; }
  // 2026-12-22（K1/H5）：模块/配置关着时在申请资源前就拒绝（直接调 draw() 的入口也要拦）。
  if (c && c.enabled === false) {
    try { markTaskTerminal(c, preTaskId, 'failed', { why: 'disabled: draw-config.json enabled=false' }); } catch { /* ignore */ }
    return { ok: false, path: '', reason: '画画功能关着（draw-config.json 的 enabled=false）' };
  }

  let r;
  try {
    r = await drawInner(prompt, opts2, cfg);
  } catch (e) {
    // drawInner 自己已经把能想到的异常都兜了；能距到这里说明是意外。
    // 这时不能假装没事，但也不能直接丢——台账先标上失败再把异常丢出去。
    if (c) { try { markTaskTerminal(c, preTaskId, 'failed', { why: String(e && e.message || e).slice(0, 200) }); } catch { /* 台账写不了也不能盖住原异常 */ } }
    throw e;
  }

  if (c && r && typeof r === 'object') {
    const tid = typeof r.__taskId === 'string' && r.__taskId ? r.__taskId : preTaskId;
    try {
      if (r.reused) {
        // 复用路径自己已经把台账标好了，这里不重复写。
      } else if (r.ok) {
        markTaskTerminal(c, tid, 'done', {
          promptId: r.__promptId || '',
          bytes: num(r.bytes, 0),
          // 记下图在哪：重启后要同一张图时直接拿这张，不再重新排队。
          path: typeof r.path === 'string' ? r.path : '',
        });
      } else if (r.submitted === true || r.submitted === 'unknown') {
        // ★ 图很可能真的在跑（提交超时 / 回执读不到 / 取图失败）。
        //   标 failed 会让下次重提，结果出两张图。正确做法是**留着让下次先查历史**。
        upsertTask(c, tid, {
          submitted: r.submitted,
          uncertain: r.submitted === 'unknown' || r.uncertain === true,
          why: String(r.reason || '').slice(0, 200),
        });
      } else {
        // 确定没提交（调度器拒绝 / 档位不认识 / 提示词为空）。标 failed，下次可以安心重提。
        markTaskTerminal(c, tid, 'failed', { why: String(r.reason || '').slice(0, 200) });
      }
    } catch { /* 台账写失败不能把已经出好的图弄丢 */ }
  }
  if (r && typeof r === 'object') { delete r.__taskId; delete r.__promptId; }
  return r;
}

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

/** 离线回归专用导出（不参与工具注册）：让测试能直接检查"实际提交给 ComfyUI 的那张图长什么样"，
 *  而不必 spawn 一个 ComfyUI。改这些函数的签名时记得同步 scripts/selftest-draw-jobgate.mjs。 */
export const __workflowForTest = {
  krea2: (c, prompt, negative, w, h, steps, seed, cfg) => comfyKrea2Workflow(c, prompt, negative, w, h, steps, seed, cfg),
  flux: (c, prompt, negative, w, h, steps, seed, guidance) => comfyFluxWorkflow(c, prompt, negative, w, h, steps, seed, guidance),
  qwen: (c, prompt, negative, w, h, steps, seed, cfg) => comfyQwenWorkflow(c, prompt, negative, w, h, steps, seed, cfg),
  workflowPath: (c) => krea2WorkflowPath(c),
  REL,
  // ★ K2：让测试能直接验证"某档在某个基础配置上到底算出什么"
  effectiveConfig,
  rebuildForProfile,
  scopedToArch,
  ARCH_FIELDS,
  ARCH_DEFAULTS,
  // ★ K3：缺组件要在提交前说清楚，测试用假 object_info 直接验这个函数
  verifyKrea2,
  explainComfyReject,
  // ★ 2026-12-21：出图记录（可复现摘要）——参数 + 权重指纹，绝不写提示词
  recordWorkflowSummary,
  fileFingerprint,
  archWeights,
  fetchObjectInfo,
  // ★ K4：队列归属判定必须能直测——子串匹配置信会让别人的任务被当成自己的
  comfyQueueHas,
  // ★ K4：允许测试塞假 GPU，验"高温该中止、不该误杀"（本机没显卡也能跑）
  setGpuProbe: (fn) => { gpuProbe = typeof fn === 'function' ? fn : null; resetGpuCache(); },
  // ★ K4：允许测试注入落盘失败，验"原子落盘"真的原子（不留半张图）
  setFsHooks: (h) => { fsHooks = h && typeof h === 'object' ? h : null; },
  // ★ K4：多个 SaveImage 时取哪张 —— 必须能直测，别靠"碰巧第一个"
  pickHistoryImage,
};
