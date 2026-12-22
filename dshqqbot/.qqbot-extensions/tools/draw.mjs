import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * tools/draw.mjs — 工具 `draw`：本地文生图（sd-turbo）
 *
 * 定位：**只有人明确叫她画**才用（"画一张…""给我画个…"），不主动刷图。
 * 链路：中文 prompt →（本地 Ollama 翻成英文）→ 常驻 SD 服务出图 → caps.image 直发
 *
 * 为什么直发：工具返回的文字模型还要再组织一遍，容易变成"我画好了（图片描述…）"却不真的发图；
 * caps.image 带的是本回合真 replyTarget，发出去就完事，返回体只留一句"已发"。
 */
import { loadConfig, draw, translatePrompt, applyProfileTo, status, dataRootOf } from '../lib/draw-core.mjs';
import {
  viewerOf, canSeePrivate, decideVisibility, privateDrawDirOf, privateTargetOf,
  privacyRootOf, ensureDir, careListsOf,
} from '../lib/privacy-media.mjs';

import { repoRoot } from '../lib/repo-root.mjs'

export const name = 'draw';

export const description =
  '画一张图并发到当前会话（本地 ComfyUI；默认走 krea2 工作流，固定 2D 日系细线稿+硬赛璐璐画风，' +
  '不要擅自换画风/换模型；只有对方明确要求换风格或画内中文牌时才传 profile）。' +
  '有人明确要求画图/画画时才用。' +
  '**隐私/鉴权**：涉及隐私的图（自拍、家人、住址、病历、聊天记录、只给某人看等）只能给「特别关心的人」看；' +
  '用 privacy="private" 标记，会私聊发给请求者、不会发到群里；普通用户要这类图会被拒绝。' +
  '不确定时留空（auto），系统会按词和配置自动判私密。' +
  '画她自己的时候，prompt 里带上外形：圆脸、深蓝紫波浪长发、白色褶边头箍配蓝蝴蝶结、深蓝白女仆裙、身后鲸尾。';

export const inputSchema = {
  prompt: { type: 'string', required: true, description: '想画什么（中文就行；Qwen 档直接用中文原词）' },
  size: { type: 'string', enum: ['square', 'wide', 'tall'], description: '画幅：square 方/wide 横/tall 竖（默认 square）' },
  profile: {
    type: 'string',
    description: '档位（可选，只影响这一次）：不填=krea2 默认 2D 日系线稿风（必须保持与工作流样张一致）；'
      + 'qwen-image=备选厚涂/画内中文文字档（约 7~8 分钟，仅在对方明确要求换风格/写中文牌时用）；'
      + 'flux-hq=FLUX krea 备选；flux-balanced=快档约 40~60 秒；flux-draft=草稿约 20 秒',
  },
  privacy: {
    type: 'string',
    enum: ['auto', 'private', 'public'],
    description: '可见性：auto=按内容自动判（默认）；private=私密图，只私聊发给特别关心的人，普通用户看不到；'
      + 'public=公开（非主人不能覆盖隐私关键词判定）。不填=auto。',
  },
};

const SIZES = {
  square: { width: 1024, height: 1024 },
  wide: { width: 1536, height: 864 },
  tall: { width: 1024, height: 1536 },
};

/** 裸 SDK bot.sendImage：被动 msgId 失败时去 msgId 主动重试一次（长任务后 msgId 常过期） */
async function sdkSendImage(bot, target, path) {
  try {
    return await bot.sendImage(target, { localPath: path });
  } catch (e) {
    if (!target?.msgId) throw e;
    const t = { ...target };
    delete t.msgId;
    return await bot.sendImage(t, { localPath: path });
  }
}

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
        const ok = await env.qq.sendImage(scope, id, { localPath: path });
        if (ok !== false) return { sent: true, how: 'qq.sendImage' };
      }
    } catch { /* 走下面的原错误 */ }
    // 命令侧（尤其私聊经 SDK slash 进来的）只有裸 ctx.bot：SDK 的 sendImage(target, {localPath})
    try {
      const rt2 = env?.replyTarget;
      if (rt2 && typeof env?.bot?.sendImage === 'function' && rt2.targetId) {
        await sdkSendImage(env.bot, rt2, path);
        return { sent: true, how: 'bot.sendImage' };
      }
    } catch { /* 继续原错误 */ }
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
  try {
    const rt3 = env?.replyTarget;
    if (rt3 && typeof env?.bot?.sendImage === 'function' && rt3.targetId) {
      await sdkSendImage(env.bot, rt3, path);
      return { sent: true, how: 'bot.sendImage' };
    }
  } catch { /* 走最后一条错误 */ }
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

/** 私聊发图：要发给「提出请求的特别关心的人」，绝对不能发到群 */
async function sendC2cImage(env, path, target) {
  const tries = [];
  const qq = env?.qq;
  if (typeof qq?.sendImage === 'function') {
    tries.push(['qq.sendImage', () => qq.sendImage('c2c', target.targetId, { localPath: path })]);
  }
  const s = env?.sender;
  // 插件 sender 的 sendMedia(target, kind, source) 是三参；SDK bot 的 sendMedia(opts) 是单参
  if (typeof s?.sendMedia === 'function' && s.sendMedia.length >= 3) {
    tries.push(['sender.sendMedia', () => s.sendMedia(target, 'image', { localPath: path })]);
  }
  if (typeof s?.sendImage === 'function') {
    tries.push(['sender.sendImage', () => s.sendImage(target, { localPath: path })]);
  }
  const b = env?.bot;
  if (typeof b?.sendImage === 'function') {
    tries.push(['bot.sendImage', () => sdkSendImage(b, target, path)]);
  }
  let lastWhy = '';
  for (const [how, fn] of tries) {
    try {
      const r = await fn();
      if (r !== false) return { sent: true, how };
      lastWhy = '发送返回 false';
    } catch (e) {
      lastWhy = e instanceof Error ? e.message : String(e);
    }
  }
  return { sent: false, why: lastWhy || '没有可用的私聊发送通道' };
}

/**
 * 按可见性发图。
 * 私密图：只在「特别关心名单 + 主人」范围内发，且只走私聊；当前会话是群时绝不发群里。
 */
async function deliverImage(env, path, privateMode, viewer) {
  if (!privateMode) return sendImage(env, path);
  if (!viewer || !viewer.openid) return { sent: false, why: '认不出请求的人，私密图没法只发给你' };
  if (!canSeePrivate(viewer)) return { sent: false, why: '不在特别关心名单里' };
  const rt = env?.replyTarget || {};
  const sameC2c = rt.scope === 'c2c' && String(rt.targetId || rt.openid || '') === viewer.openid;
  // 当前就是和 TA 的私聊：走原通道（保留被动回复的 msgId）
  if (sameC2c) {
    const r = await sendImage(env, path);
    if (r.sent) return r;
  }
  const target = privateTargetOf(viewer);
  if (!target) return { sent: false, why: '没有私聊目标' };
  // 有该私聊最近的 msgId 就带上（被动回复，不占主动配额）；没有就纯主动
  try {
    const mid = env?.manager?.getSessionRecord?.('c2c', viewer.openid)?.replyTarget?.msgId;
    if (mid) target.msgId = String(mid);
  } catch { /* 拿不到就主动发 */ }
  return sendC2cImage(env, path, target);
}

export async function run(args, env) {
  const root = String(env?.caps?.dataRoot || env?.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT || __repoRoot() + "/dshqqbot");
  const cfg = loadConfig(root);

  if (cfg.enabled === false) {
    return { ok: false, error: '画画功能关着（draw-config.json 的 enabled=false）' };
  }

  const prompt0 = String(args?.prompt || '').trim();
  if (!prompt0) return { ok: false, error: 'prompt 不能为空' };
  const maxPromptChars = Math.max(300, Number(cfg.maxPromptChars) || 300);
  if (prompt0.length > maxPromptChars) return { ok: false, error: `prompt 太长了（≤${maxPromptChars} 字）` };

  // ── 隐私/鉴权判定（2026-12-17）────────────────────────────────────────────
  // 谁能看私密图：主人 + group-tiers.json 的 priorityPeople。
  // 普通用户（包括特别关心群里其他成员）不能要/看私密图；私密图只私聊回请求者，不发群。
  const viewer = viewerOf(env, root);
  const vis = decideVisibility({ argsPrivacy: args?.privacy, prompt: prompt0, cfg, viewer });
  const privateMode = vis.private === true;
  const internalSession = !viewer.known; // 本地 web/内部会话：没有 QQ 身份，不对群友开放
  // 先看认不认得出人：openid 为空时 canSeePrivate 必然 false，
  // 先判名单会误报「你不在名单里」，其实是身份没读到（桌面端直接调工具就是这样）。
  if (privateMode && viewer.known && !viewer.openid) {
    return { ok: false, error: '认不出请求的人，私密图没法只发给你。' };
  }
  if (privateMode && viewer.known && !canSeePrivate(viewer)) {
    return { ok: false, error: '这张图涉及隐私，只有特别关心的人才能看；你不在名单里，不画也不发。' };
  }
  // 2026-12-19：名单里格式不对的条目（QQ号、昵称、写错的 openid）永远匹配不上，
  // 以前是静默失效 —— 加了人却不生效，谁也看不出来。这里把无效条目带出去。
  let careWarn = [];
  try {
    const _L = careListsOf(root);
    careWarn = (_L.invalid || []).map((x) => String(x.raw));
  } catch { /* 读不到就不提示 */ }

  let privateOut = '';
  if (privateMode) {
    try {
      const dir = ensureDir(privateDrawDirOf(root));
      privateOut = join(dir, `draw-${Date.now()}.png`);
    } catch { /* 下面 draw 会按默认目录/报错 */ }
  }

  const sizeKey = String(args?.size || 'square');
  const size = SIZES[sizeKey] || SIZES.square;


  // 2026-12-19：画内中文自动升档。
  // 背景：默认档是 krea2（日系线稿），它不认中文 —— 牌子上写的字会变成鬼画符。
  // 项目里 qwen-image 档原生懂中文，但一直要调用方手动传 profile，忘了就翻车。
  // 这里做一层兜底：prompt 里「有中文」且「要写字」时自动切 qwen。
  // 只升档、不降档；调用方显式传了 profile 就完全听调用方的。
  const WANT_TEXT_RE = /(牌子|牌子上|标语|横幅|海报|卡片|字牌|门牌|写着|写上|写了|文字|字幕|标题字|大字|小字|汉字|中文)/;
  function needsChineseText(p) {
      const s = String(p || '');
      if (!/[\u4e00-\u9fa5]/.test(s)) return false;
      return WANT_TEXT_RE.test(s);
  }

  // 档位：不填走 draw-config 的 activeProfile；填了只切这一次。
  // Qwen-Image 原生懂中文，而且牌子上要写中文，绝不能先翻译成英文。
  let useProfile = String(args?.profile || '').trim();
  let effectiveProfile = useProfile || String(cfg.activeProfile || '');
  // 2026-12-19：调用方没指定档位、而图里要写中文 → 自动升到 qwen-image（原生懂中文）。
  // 只在「当前不是 qwen 档」时升，避免来回切；显式传了 profile 就完全听调用方的。
  let autoUpgraded = false;
  if (!useProfile && !/qwen/i.test(String(effectiveProfile)) && needsChineseText(prompt0)) {
      const up = applyProfileTo(cfg, 'qwen-image');
      if (up) {
          effectiveProfile = up.name;
          useProfile = up.name;
          autoUpgraded = true;
      }
  }
  const isQwen = /qwen/i.test(effectiveProfile);

  // 中文 → 英文（FLUX/Krea2 的提示词样张是英文）；Qwen 原样保留中文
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
    } catch { /* 翻译异常就保留原中文，不换画风 */ }
    // 翻译没起来时保持原中文，绝不偷偷切到 Qwen 换掉整条画风路线。
    // 默认的 Krea2 文本塔是 Qwen3-VL，能直接吃中文；FLUX 档则由调用方明确重试。
    if (!ok) prompt = prompt0;
  }

  const drawOpts = {};
  if (useProfile) drawOpts.profile = useProfile;
  if (!effectiveProfile || args?.size) {
    drawOpts.width = size.width;
    drawOpts.height = size.height;
  }
  if (privateOut) drawOpts.out = privateOut;

  // 高画质任务本来就要几分钟，不能因为工具调用等待上限把它判死。
  // 放到后台继续跑，画完用同一个会话的 caps/qq 直接发图。
  const longJob = /qwen-image|qwen|flux-hq|flux-dev8|dev8/i.test(effectiveProfile);
  if (longJob) {
    const jobId = 'draw_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    const jobsDir = privateMode
      ? join(privacyRootOf(root) || join(root, '.qqbot'), 'draw-jobs')
      : join(root, '.qqbot', 'draw-jobs');
    const save = (rec) => {
      try {
        mkdirSync(jobsDir, { recursive: true });
        writeFileSync(join(jobsDir, jobId + '.json'), JSON.stringify(rec, null, 2), 'utf8');
      } catch { /* 状态文件失败不影响出图 */ }
    };
    save({
      id: jobId, status: 'running', profile: effectiveProfile, startedAt: Date.now(), prompt: prompt0,
      privacy: privateMode ? 'private' : 'public', requester: viewer.openid || undefined,
    });
    // ★ 2026-12-17：高清档要跑 7~14 分钟，等它画完 env.replyTarget 早就随会话失效了，
    //   当场取到的是 null → sender 没有目标 → caps.image 返回 false → 图白画（实测 13:59/14:06
    //   两次都是 sent:false 且 why 被丢掉，查不出原因）。所以起跑时先把发送能力快照下来。
    const sendLater = {
      caps: env?.caps,
      replyTarget: env?.replyTarget,
      qq: env?.qq,
      sender: env?.sender,
      bot: env?.bot,
      manager: env?.manager,
      viewer,
    };
    const work = (async () => {
      try {
        // 只传 dataRoot 当覆盖：draw() 自己会按档位重算；把整份有效配置（cfg）传进去
        // 会把当前档的共享字段（comfySteps 等）带进新档，切档不生效（2026-12-22 K2）。
        const r = await draw(prompt, drawOpts, { dataRoot: root });
        if (!r.ok) {
          save({ id: jobId, status: 'failed', profile: effectiveProfile, error: String(r.reason || '?'), finishedAt: Date.now() });
          await sendText(sendLater, '这张没画成，本鲸等下再试。');
          return;
        }
        const sent = await deliverImage(sendLater, r.path, privateMode, viewer);
        save({
          id: jobId, status: 'completed', profile: effectiveProfile, path: r.path,
          ms: r.ms, seed: r.seed, bytes: r.bytes, sent: sent.sent,
          privacy: privateMode ? 'private' : 'public',
          // ★ 把失败原因落盘：以前只存 sent 布尔，出问题只能猜。
          ...(sent.sent ? { how: sent.how } : { why: sent.why || '(未给原因)' }),
          finishedAt: Date.now(),
        });
      } catch (e) {
        save({ id: jobId, status: 'failed', profile: effectiveProfile, error: e instanceof Error ? e.message : String(e), finishedAt: Date.now() });
        await sendText(sendLater, '这张没画成，本鲸等下再试。');
      }
    })();
    work.catch(() => {});
    return {
      ok: true,
      ...(careWarn.length ? { careWarn, careWarnHint: '特别关心名单里有格式不对、永远不会生效的条目：' + careWarn.join(', ') } : {}),
      pending: true,
      job_id: jobId,
      ...(privateMode ? { private: true } : {}),
      msg: privateMode
        ? `开始画了（${effectiveProfile || cfg.activeProfile || '默认档'}），这是私密图，画好会私聊发给特别关心的人，不会发到群里。`
        : `开始画了（${effectiveProfile || cfg.activeProfile || '默认档'}），这张画质高、会跑得久一点，画好自动发到当前会话，不用催。`,
    };
  }
        const r = await draw(prompt, drawOpts, { dataRoot: root });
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
      // ★ K3：缺权重/缺节点时 draw-core 已经算好了「缺哪个文件、放哪个目录」，
      //   别被这里的通用兜底话盖掉——那句"模型目录不对？"等于什么都没说。
      ...(r.hint
        ? {
          hint: r.hint,
          ...(r.missing && r.missing.length ? { missing: r.missing } : {}),
          // ★ K4 · 2026-12-21：「到底提交没提交」必须原样传上去。
          //   以前只透传 submitted === false，把 submitted:'unknown' / uncertain 吞掉了，
          //   上层拿不到区分，就会把"可能已经提交、正在出图"当成"没提交"直接重试 ——
          //   结果是两张图、两个算力名额。false 和 unknown 是不同的事实，不能合并。
          ...(r.submitted !== undefined && r.submitted !== null ? { submitted: r.submitted } : {}),
          ...(r.uncertain ? { uncertain: true } : {}),
        }
        : {
          hint: st.up
            ? '服务在但没画出来：看一眼 python 那边（显存不足？模型目录不对？）'
            : '本地出图服务没起来：跑 `node qqbot-mod/scripts/draw-selftest.mjs` 看看是 python 缺依赖还是模型没下',
          ...(r.submitted !== undefined && r.submitted !== null ? { submitted: r.submitted } : {}),
          ...(r.uncertain ? { uncertain: true } : {}),
        }),
    };
  }

  const sent = await deliverImage(env, r.path, privateMode, viewer);
  const base = {
    ok: true,
      ...(careWarn.length ? { careWarn, careWarnHint: '特别关心名单里有格式不对、永远不会生效的条目：' + careWarn.join(', ') } : {}),
    sent: sent.sent,
    ms: r.ms,
    seed: r.seed,
    bytes: r.bytes,
    prompt: translated ? prompt : undefined,
  };
  if (privateMode) {
    // 私密图不回传本地路径（防止被模型写进群消息）；内部会话（本地 web）例外，方便主人自己取图
    return {
      ...base,
      private: true,
      ...(internalSession ? { path: r.path } : {}),
      msg: sent.sent
        ? `画好了，已私聊发给请求的人，只有特别关心的人能看（${r.ms}ms，${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : '已保存'}）—— 别把出图路径或画面细节发到群里。`
        : internalSession
          ? `画好了，存在私密目录里（当前不是 QQ 会话，没发出去）：${r.path}`
          : `画好了，但私聊没发出去（${sent.why || '发送失败'}）；这张图只有特别关心的人能看，不会发到群里。`,
    };
  }
  return {
    ...base,
    path: r.path,
    msg: sent.sent
      ? `画好了，已经发到群里（${r.ms}ms，${r.bytes ? Math.round(r.bytes / 1024) + 'KB' : '已保存'}）—— 别再重复描述这张图，正常说一句话就行`
      : `画好了但没发出去（${sent.why}），图片在 ${r.path}；可以说一句"画好啦"并把路径带上用 [MEDIA:image|路径] 发`,
  };
}

export default { name, description, inputSchema, run, expose: 'all' };
