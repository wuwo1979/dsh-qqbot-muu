import { existsSync as __existsSync } from 'node:fs'
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
 * tools/draw.mjs — 工具 `draw`：本地文生图（sd-turbo）
 *
 * 定位：**只有人明确叫她画**才用（"画一张…""给我画个…"），不主动刷图。
 * 链路：中文 prompt →（本地 Ollama 翻成英文）→ 常驻 SD 服务出图 → caps.image 直发
 *
 * 为什么直发：工具返回的文字模型还要再组织一遍，容易变成"我画好了（图片描述…）"却不真的发图；
 * caps.image 带的是本回合真 replyTarget，发出去就完事，返回体只留一句"已发"。
 */
import { loadConfig, draw, translatePrompt, status, dataRootOf } from '../lib/draw-core.mjs';

export const name = 'draw';

export const description =
  '画一张图并发到当前会话（本地 ComfyUI，高质量档；默认按 draw-config 的档位，' +
  '高画质任务会后台继续生成，画好自动发，不会因为耗时长就判定失败）。' +
  '有人明确要求画图/画画时才用。' +
  '画她自己的时候，prompt 里带上外形：圆脸、深蓝紫波浪长发、白色褶边头箍配蓝蝴蝶结、深蓝白女仆裙、身后鲸尾。';

export const inputSchema = {
  prompt: { type: 'string', required: true, description: '想画什么（中文就行；Qwen 档直接用中文原词）' },
  size: { type: 'string', enum: ['square', 'wide', 'tall'], description: '画幅：square 方/wide 横/tall 竖（默认 square）' },
  profile: {
    type: 'string',
    description: '档位（可选，只影响这一次）：不填=用配置里的默认档（高画质）；'
      + 'qwen-image=最强画质（Qwen-Image-2512，1024×1024，约 7~8 分钟；对方要高质量/认真画时用）；'
      + 'flux-hq=FLUX krea 画质档；flux-balanced=快档约 40~60 秒；flux-draft=草稿约 20 秒',
  },
};

const SIZES = {
  square: { width: 512, height: 512 },
  wide: { width: 640, height: 384 },
  tall: { width: 384, height: 640 },
};

async function sendImage(env, path) {
  const caps = env?.caps;
  if (!caps) {
    // 全局 expose:'all' 工具的历史缺口：旧宿主只给 env.qq，不给 caps。
    // 能用 QQ 账号包发就自己发，别让图白画了。
    try {
      const rt = env?.replyTarget;
      const id = rt?.targetId ?? rt?.openid ?? rt?.peerId ?? rt?.id;
      const scope = rt?.scope ?? 'group';
      if (id && typeof env?.qq?.sendImage === 'function') {
        const ok = await env.qq.sendImage(scope, id, path);
        if (ok !== false) return { sent: true, how: 'qq.sendImage' };
      }
    } catch { /* 走下面的原错误 */ }
    return { sent: false, why: '没有 caps（宿主没给能力包）' };
  }
  try {
    if (typeof caps.image === 'function') {
      const r = await caps.image(path);
      if (r !== false) return { sent: true, how: 'caps.image' };
    }
  } catch (e) {
    return { sent: false, why: 'caps.image 抛错: ' + (e instanceof Error ? e.message : String(e)) };
  }
  try {
    if (typeof caps.media === 'function') {
      const r = await caps.media('image', path);
      if (r !== false) return { sent: true, how: "caps.media('image')" };
    }
  } catch (e) {
    return { sent: false, why: 'caps.media 抛错: ' + (e instanceof Error ? e.message : String(e)) };
  }
  return { sent: false, why: 'caps.image 返回 false（sender/目标缺失或上传失败）' };
}

async function sendText(env, text) {
  try {
    if (env?.caps?.text) {
      const r = await env.caps.text(text);
      if (r !== false) return true;
    }
  } catch { /* 走 qq 账号包兜底 */ }
  try {
    const rt = env?.replyTarget;
    const id = rt?.targetId ?? rt?.openid ?? rt?.peerId ?? rt?.id;
    const scope = rt?.scope ?? 'group';
    if (id && typeof env?.qq?.sendText === 'function') {
      await env.qq.sendText(scope, id, text);
      return true;
    }
  } catch { /* 通知失败不重试 */ }
  return false;
}

export async function run(args, env) {
  const root = String(env?.caps?.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT || __repoRoot() + "/dshqqbot");
  const cfg = loadConfig(root);

  if (cfg.enabled === false) {
    return { ok: false, error: '画画功能关着（draw-config.json 的 enabled=false）' };
  }

  const prompt0 = String(args?.prompt || '').trim();
  if (!prompt0) return { ok: false, error: 'prompt 不能为空' };
  if (prompt0.length > 300) return { ok: false, error: 'prompt 太长了（≤300 字）' };

  const sizeKey = String(args?.size || 'square');
  const size = SIZES[sizeKey] || SIZES.square;

  // 档位：不填走 draw-config 的 activeProfile；填了只切这一次。
  // Qwen-Image 原生懂中文，而且牌子上要写中文，绝不能先翻译成英文。
  let useProfile = String(args?.profile || '').trim();
  let effectiveProfile = useProfile || String(cfg.activeProfile || '');
  let isQwen = /qwen/i.test(effectiveProfile);

  // 中文 → 英文（FLUX 的文本编码器只认英文）；Qwen 原样保留中文
  let prompt = prompt0;
  let translated = false;
  const isZh = /[\u4e00-\u9fa5]/.test(prompt0);
  if (!isQwen && isZh) {
    let ok = false;
    try {
      const tr = await translatePrompt(prompt0, cfg);
      if (tr.ok && tr.prompt) {
        prompt = tr.prompt;
        translated = tr.translated === true;
        ok = true;
      }
    } catch { /* 下面走 Qwen 兜底 */ }
    if (!ok) {
      // 中文翻译器没拉起来时，不画糊图、也不判失败：直接切到原生中文的 Qwen 高质量档。
      useProfile = 'qwen-image';
      effectiveProfile = 'qwen-image';
      isQwen = true;
      prompt = prompt0;
      translated = false;
    }
  }

  const drawOpts = {};
  if (useProfile) drawOpts.profile = useProfile;
  const highQualityProfile = /qwen|flux-hq/i.test(effectiveProfile);
  if (!effectiveProfile || (args?.size && !highQualityProfile)) {
    drawOpts.width = size.width;
    drawOpts.height = size.height;
  }

  // 高画质任务本来就要几分钟，不能因为工具调用等待上限把它判死。
  // 放到后台继续跑，画完用同一个会话的 caps/qq 直接发图。
  const longJob = /qwen-image|qwen|flux-hq|flux-dev8|dev8/i.test(effectiveProfile);
  if (longJob) {
    const jobId = 'draw_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const jobsDir = join(root, '.qqbot', 'draw-jobs');
    const save = (rec) => {
      try {
        mkdirSync(jobsDir, { recursive: true });
        writeFileSync(join(jobsDir, jobId + '.json'), JSON.stringify(rec, null, 2), 'utf8');
      } catch { /* 状态文件失败不影响出图 */ }
    };
    save({ id: jobId, status: 'running', profile: effectiveProfile, startedAt: Date.now(), prompt: prompt0 });
    const work = (async () => {
      try {
        const r = await draw(prompt, drawOpts, cfg);
        if (!r.ok) {
          save({ id: jobId, status: 'failed', profile: effectiveProfile, error: String(r.reason || '?'), finishedAt: Date.now() });
          await sendText(env, '这张没画成，本鲸等下再试。');
          return;
        }
        const sent = await sendImage(env, r.path);
        save({
          id: jobId, status: 'completed', profile: effectiveProfile, path: r.path,
          ms: r.ms, seed: r.seed, bytes: r.bytes, sent: sent.sent,
          finishedAt: Date.now(),
        });
      } catch (e) {
        save({ id: jobId, status: 'failed', profile: effectiveProfile, error: e instanceof Error ? e.message : String(e), finishedAt: Date.now() });
        await sendText(env, '这张没画成，本鲸等下再试。');
      }
    })();
    work.catch(() => {});
    return {
      ok: true,
      pending: true,
      job_id: jobId,
      msg: `开始画了（${effectiveProfile || cfg.activeProfile || '默认档'}），这张画质高、会跑得久一点，画好自动发到当前会话，不用催。`,
    };
  }
  const r = await draw(prompt, drawOpts, cfg);
  if (!r.ok) {
    if (String(r.reason || '').startsWith('unknown-profile')) {
      return {
        ok: false,
        error: '没有这个档位：' + useProfile,
        hint: '可用档位：' + (r.profiles || []).join(' / ') + '（不填就用默认档）',
      };
    }
    const st = await status(cfg);
    return {
      ok: false,
      error: '出图失败：' + (r.reason || '?'),
      hint: st.up
        ? '服务在但没画出来：看一眼 python 那边（显存不足？模型目录不对？）'
        : '本地出图服务没起来：跑 `node qqbot-mod/scripts/draw-selftest.mjs` 看看是 python 缺依赖还是模型没下',
    };
  }

  const sent = await sendImage(env, r.path);
  return {
    ok: true,
    sent: sent.sent,
    path: r.path,
    ms: r.ms,
    seed: r.seed,
    bytes: r.bytes,
    prompt: translated ? prompt : undefined,
    msg: sent.sent
      ? `画好了，已经发到群里（${r.ms}ms，${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : '已保存'}）—— 别再重复描述这张图，正常说一句话就行`
      : `画好了但没发出去（${sent.why}），图片在 ${r.path}；可以说一句"画好啦"并把路径带上用 [MEDIA:image|路径] 发`,
  };
}

export default { name, description, inputSchema, run, expose: 'all' };
