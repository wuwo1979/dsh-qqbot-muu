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
  '画一张图并发到当前会话（本地 ComfyUI；默认用 flux-balanced 快速档，约 30~60 秒；' +
  '有人明确要求画图/画画时才用。想要更高画质可传 profile=flux-hq，但冷启动可能较慢）。' +
  '画她自己的时候，prompt 里带上外形：圆脸、深蓝紫波浪长发、白色褶边头箍配蓝蝴蝶结、深蓝白女仆裙、身后鲸尾。';

export const inputSchema = {
  prompt: { type: 'string', required: true, description: '想画什么（中文就行，会翻成英文）' },
  size: { type: 'string', enum: ['square', 'wide', 'tall'], description: '画幅：square 方/wide 横/tall 竖（默认 square）' },
  profile: {
    type: 'string',
    description: '档位（可选，只影响这一次）：不填=用配置里的默认档（krea≈90 秒）；'
      + 'qwen-image=最强画质（Qwen-Image-2512，1024×1024，约 7~8 分钟，只有对方明确要"高质量/认真画"时才用）；'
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

  // 中文 → 英文（sd-turbo 的文本编码器只认英文）
  let prompt = prompt0;
  let translated = false;
  const isZh = /[\u4e00-\u9fa5]/.test(prompt0);
  try {
    const tr = await translatePrompt(prompt0, cfg);
    if (tr.ok && tr.prompt) {
      prompt = tr.prompt;
      translated = tr.translated === true;
    } else if (isZh) {
      // 翻译不出来就别硬画：中文喂给 sd-turbo 只会出一张糊图，白烧 2 秒 + 显存
      return {
        ok: false,
        error: '中文描述没能翻成英文，画不出来（' + (tr.reason || '?') + '）',
        hint: '让她换个更具体的说法（"画一个戴帽子的鲸鱼娘"），或者直接用英文短句描述；别硬画，硬画出来的图是糊的。',
      };
    }
  } catch { /* 翻译抛错就用原文 */ }

  // 档位：不填走 draw-config 的 activeProfile；填了就只切这一次（尺寸也交给该档，别用 512 覆盖 1024）
  // 默认走快速档：旧默认 flux-hq 冷启动 + 二采经常超过工具调用时限，
  // 群里会只看到“失败: done”。需要画质时显式传 profile=flux-hq。
  const useProfile = String(args?.profile || '').trim() || 'flux-balanced';
  const drawOpts = {};
  if (useProfile) drawOpts.profile = useProfile;
  if (!useProfile || args?.size) {
    drawOpts.width = size.width;
    drawOpts.height = size.height;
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
