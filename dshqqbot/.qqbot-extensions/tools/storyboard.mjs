// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * tools/storyboard.mjs — 工具 `storyboard`：多画面「小剧场」→ 一段 mp4
 *
 * 为什么先做这个而不是"真运动视频"：
 *   6GB 显存跑 AnimateDiff/SVD 会又慢又糊（见 06-绘画与视频.md §六）。
 *   把 N 张图串成一段带淡入的 mp4，观感接近"分镜小动画"，成本只有几次出图。
 *
 * 链路：panels[] →（中文翻英文）→ 逐张出图 → ffmpeg 拼 mp4 → caps.video 直发
 * ffmpeg 用 imageio-ffmpeg 自带的二进制（pip 装的，不需要系统装 ffmpeg）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, draw, translatePrompt } from '../lib/draw-core.mjs';
import {
  viewerOf, canSeePrivate, decideVisibility, privateDrawDirOf, privacyRootOf,
  privateTargetOf, ensureDir,
} from '../lib/privacy-media.mjs';

import { repoRoot } from '../lib/repo-root.mjs'

export const name = 'storyboard';

export const description =
  '把 2~5 个画面串成一小段视频（先出图再拼 mp4）并发到当前会话。只在有人明确要"画个故事/做个视频/来段动画"时用。' +
  '涉及隐私的画面（自拍、家人、住址、只给某人看等）只能给特别关心的人看；用 privacy="private" 标记，' +
  '私聊回请求者、不发群，普通用户会被拒绝。';

export const inputSchema = {
  panels: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: '2~5 个画面的描述（中文即可），按顺序播放',
  },
  secondsPer: { type: 'number', description: '每个画面停留秒数，默认 1.6' },
  size: { type: 'string', enum: ['square', 'wide', 'tall'], description: '画幅，默认 square' },
  privacy: {
    type: 'string',
    enum: ['auto', 'private', 'public'],
    description: '可见性：auto=按内容自动判（默认）；private=私密，只私聊发给特别关心的人；public=公开（非主人盖不过隐私关键词）',
  },
};

const SIZES = {
  square: { width: 1024, height: 1024 },
  wide: { width: 1536, height: 864 },
  tall: { width: 1024, height: 1536 },
};

/** 找 imageio-ffmpeg 自带的 ffmpeg.exe */
export function findFfmpeg() {
  const env = String(process.env.QQBOT_FFMPEG || '').trim();
  if (env && existsSync(env)) return env;
  const base = __repoRoot() + "/.venv-draw/Lib/site-packages/imageio_ffmpeg/binaries";
  try {
    if (existsSync(base)) {
      const hit = readdirSync(base).filter((f) => /^ffmpeg.*\.exe$/i.test(f)).sort().pop();
      if (hit) return join(base, hit);
    }
  } catch {
    /* ignore */
  }
  return '';
}

function runFfmpeg(exe, args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (!done) {
        done = true;
        resolve(r);
      }
    };
    const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
    const t = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({ ok: false, reason: 'ffmpeg-timeout' });
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(t);
      finish({ ok: false, reason: 'ffmpeg-spawn: ' + (e && e.message ? e.message : String(e)) });
    });
    child.on('exit', (code) => {
      clearTimeout(t);
      finish({ ok: code === 0, reason: code === 0 ? '' : 'ffmpeg-exit-' + code });
    });
  });
}

/**
 * 生成 concat 清单（每张图 + 停留时长；末张重复一次，否则最后一张会被吃掉）
 *
 * ⚠️ 引号必须是**单引号**：ffmpeg 的 concat demuxer 只认单引号，
 *    用双引号它会把引号当文件名的一部分 → `Impossible to open '"F:/…png"'`。
 */
export function concatList(paths, secondsPer) {
  const d = Math.max(0.4, Number(secondsPer) || 1.6);
  const q = (p) => "'" + String(p).replace(/\\/g, '/').replace(/'/g, "'" + String.fromCharCode(92) + "''") + "'";
  const lines = [];
  for (const p of paths) {
    lines.push('file ' + q(p));
    lines.push('duration ' + d.toFixed(2));
  }
  lines.push('file ' + q(paths[paths.length - 1]));
  return lines.join(String.fromCharCode(10));
}

/**
 * 拼 mp4。
 * @returns {Promise<{ok:boolean, path?:string, bytes?:number, reason?:string}>}
 */
export async function toVideo(paths, outPath, opts = {}) {
  const exe = opts.ffmpeg || findFfmpeg();
  if (!exe) return { ok: false, reason: 'no-ffmpeg（pip install imageio-ffmpeg）' };
  if (!Array.isArray(paths) || paths.length === 0) return { ok: false, reason: 'no-images' };
  const listFile = String(outPath).replace(/\.mp4$/i, '') + '.txt';
  try {
    writeFileSync(listFile, concatList(paths, opts.secondsPer), 'utf8');
  } catch (e) {
    return { ok: false, reason: 'write-list: ' + (e && e.message ? e.message : String(e)) };
  }
  const size = SIZES[String(opts.size || 'square')] || SIZES.square;
  // 偶数宽高 + yuv420p：QQ/微信那类播放器只认这个组合
  const w = size.width % 2 === 0 ? size.width : size.width - 1;
  const h = size.height % 2 === 0 ? size.height : size.height - 1;
  const vf = 'scale=' + w + ':' + h + ',format=yuv420p';
  const args = [
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', listFile,
    '-vf', vf,
    '-r', '24',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    String(outPath),
  ];
  const r = await runFfmpeg(exe, args, opts.timeoutMs || 90000);
  try {
    rmSync(listFile, { force: true });
  } catch {
    /* ignore */
  }
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, path: String(outPath), bytes: 0 };
}

async function sendVideo(env, path) {
  const caps = env?.caps;
  if (!caps) return { sent: false, why: '没有 caps（宿主没给能力包）' };
  try {
    if (typeof caps.video === 'function') {
      const r = await caps.video(path);
      if (r !== false) return { sent: true, how: 'caps.video' };
    }
  } catch (e) {
    return { sent: false, why: 'caps.video 抛错: ' + (e && e.message ? e.message : String(e)) };
  }
  try {
    if (typeof caps.media === 'function') {
      const r = await caps.media('video', path);
      if (r !== false) return { sent: true, how: "caps.media('video')" };
    }
  } catch (e) {
    return { sent: false, why: 'caps.media 抛错: ' + (e && e.message ? e.message : String(e)) };
  }
  return { sent: false, why: 'caps.video 返回 false（sender/目标缺失或上传失败）' };
}

async function sendC2cVideo(env, path, target) {
  const tries = [];
  const qq = env?.qq;
  if (typeof qq?.sendVideo === 'function') tries.push(() => qq.sendVideo('c2c', target.targetId, { localPath: path }));
  const s = env?.sender;
  if (typeof s?.sendMedia === 'function' && s.sendMedia.length >= 3) tries.push(() => s.sendMedia(target, 'video', { localPath: path }));
  if (typeof s?.sendVideo === 'function') tries.push(() => s.sendVideo(target, { localPath: path }));
  const b = env?.bot;
  if (typeof b?.sendVideo === 'function') {
    tries.push(async () => {
      try {
        return await b.sendVideo(target, { localPath: path });
      } catch (e) {
        if (!target?.msgId) throw e;
        const t = { ...target };
        delete t.msgId;
        return await b.sendVideo(t, { localPath: path });
      }
    });
  }
  let lastWhy = '';
  for (const fn of tries) {
    try {
      const r = await fn();
      if (r !== false) return { sent: true };
      lastWhy = '发送返回 false';
    } catch (e) { lastWhy = e instanceof Error ? e.message : String(e); }
  }
  return { sent: false, why: lastWhy || '没有可用的私聊视频发送通道' };
}

/** 私密视频只私聊回请求者（特别关心的人），绝不发群 */
async function sendVideoTo(env, path, privateMode, viewer) {
  if (!privateMode) return sendVideo(env, path);
  // 2026-12-19 审计修复：这里原本是 known===false 就 sendVideo()（公开发），
  // 等于「判成私密 ⇒ 反而公开」。私密模式下一律不能走公开通道，认不出人就别发。
  if (!viewer || !viewer.openid) return { sent: false, why: '认不出请求的人，私密视频没法只发给你' };
  if (!canSeePrivate(viewer)) return { sent: false, why: '不在特别关心名单里' };
  const rt = env?.replyTarget || {};
  const sameC2c = rt.scope === 'c2c' && String(rt.targetId || '') === viewer.openid;
  if (sameC2c) {
    const r = await sendVideo(env, path);
    if (r.sent) return r;
  }
  const target = privateTargetOf(viewer);
  if (!target) return { sent: false, why: '没有私聊目标' };
  try {
    const mid = env?.manager?.getSessionRecord?.('c2c', viewer.openid)?.replyTarget?.msgId;
    if (mid) target.msgId = String(mid);
  } catch { /* 拿不到就主动发 */ }
  return sendC2cVideo(env, path, target);
}

export async function run(args, env) {
  const root = String(env?.caps?.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT || __repoRoot() + "/dshqqbot");
  // ── 模块闸（U1-STORE 视频 effect 分档）──────────────────────────────
  // 小剧场是"创作"档：它不生成视频，但每个画面都调一次 draw()，走 ComfyUI 8191 / SD。
  // 关掉 video 模块时**必须**在这里就拒绝 —— 否则"关掉后视频流水线不再被调用"是空话，
  // 而且 5 个画面 = 5 次 GPU 申请，比单张图更容易把显存吃满。
  // 注意：bili_ops 那种"只上传/投稿、不生成"的运营路径**不**受此闸门约束（见 modules.json 的 effect 说明）。
  {
    const { createModuleGate } = await import('../lib/module-gate.mjs');
    const gate = createModuleGate({ dataRoot: env?.dataRoot || root });
    if (!gate.isOn('video')) return { ok: false, error: gate.message('video') };
  }
  const cfg = loadConfig(root);
  if (cfg.enabled === false) return { ok: false, error: '画画功能关着（draw-config.json 的 enabled=false）' };

  const panels = Array.isArray(args?.panels) ? args.panels.map((x) => String(x || '').trim()).filter(Boolean) : [];
  if (panels.length < 2) return { ok: false, error: '至少要 2 个画面（panels）' };
  if (panels.length > 5) return { ok: false, error: '最多 5 个画面（太多了又慢又糊）' };

  const viewer = viewerOf(env, root);
  const vis = decideVisibility({ argsPrivacy: args?.privacy, prompt: panels.join(' '), cfg, viewer });
  const privateMode = vis.private === true;
  const internalSession = !viewer.known;
  // 先看认不认得出人：openid 为空时 canSeePrivate 必然 false，
  // 先判名单会误报「你不在名单里」，其实是身份没读到（桌面端直接调工具就是这样）。
  if (privateMode && viewer.known && !viewer.openid) {
    return { ok: false, error: '认不出请求的人，私密剧场没法只发给你。' };
  }
  if (privateMode && viewer.known && !canSeePrivate(viewer)) {
    return { ok: false, error: '这张剧场涉及隐私，只有特别关心的人才能看；你不在名单里，不画也不发。' };
  }

  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    return { ok: false, error: '没有 ffmpeg（imageio-ffmpeg 没装）', hint: 'python -m pip install imageio-ffmpeg' };
  }

  const sizeKey = String(args?.size || 'square');
  const size = SIZES[sizeKey] || SIZES.square;
  const t0 = Date.now();
  const images = [];
  const fails = [];
  let privateImgDir = '';
  if (privateMode) {
    try { privateImgDir = ensureDir(privateDrawDirOf(root)); } catch { /* draw 会用默认目录并报错 */ }
  }
  for (let i = 0; i < panels.length; i += 1) {
    const zh = panels[i];
    let prompt = zh;
    const isZh = /[\u4e00-\u9fa5]/.test(zh);
    try {
      const tr = await translatePrompt(zh, cfg);
      if (tr.ok && tr.prompt) prompt = tr.prompt;
      else if (isZh) {
        fails.push('第' + (i + 1) + '个画面翻译失败');
        continue;
      }
    } catch {
      /* 用原文 */
    }
    const drawOpt = { width: size.width, height: size.height };
    if (privateMode && privateImgDir) drawOpt.out = join(privateImgDir, `story-${t0}-${i + 1}.png`);
    const r = await draw(prompt, drawOpt, cfg);
    if (!r.ok) {
      fails.push('第' + (i + 1) + '个画面出图失败: ' + (r.reason || '?'));
      continue;
    }
    images.push(r.path);
  }

  if (images.length < 2) {
    return { ok: false, error: '能用的画面不够 2 张，先别拼视频', detail: fails.slice(0, 3), images };
  }

  // 统一产出（2026-11-28）：分镜视频落 out/video/<yyyy-MM>/，不再藏在 {dataRoot}/.qqbot/video
  const ym = new Date().toISOString().slice(0, 7);
  let dir = privateMode && privacyRootOf(root)
    ? join(privacyRootOf(root), 'video', ym)
    : join(__repoRoot(), 'out', 'video', ym);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
  const out = join(dir, 'story-' + Date.now() + '.mp4');
  const v = await toVideo(images, out, { ffmpeg, size: sizeKey, secondsPer: args?.secondsPer });
  if (!v.ok) return { ok: false, error: '拼视频失败：' + v.reason, images };

  const sent = await sendVideoTo(env, v.path, privateMode, viewer);
  let bytes = 0;
  try {
    bytes = existsSync(v.path) ? statSync(v.path).size : 0;
  } catch {
    bytes = 0;
  }
  const secs = (images.length * (Math.max(0.4, Number(args?.secondsPer) || 1.6))).toFixed(1);
  const base = {
    ok: true,
    sent: sent.sent,
    frames: images.length,
    seconds: secs,
    ms: Date.now() - t0,
    bytes,
  };
  if (privateMode) {
    return {
      ...base,
      private: true,
      ...(internalSession ? { path: v.path, images } : {}),
      msg: sent.sent
        ? '小剧场视频做好啦，已私聊发给请求的人，只有特别关心的人能看（' + images.length + ' 个画面，约 ' + secs + ' 秒）—— 别把路径或画面细节发到群里。'
        : internalSession
          ? '视频好了，存在私密目录里（当前不是 QQ 会话，没发出去）：' + v.path
          : '视频做好了但私聊没发出去（' + (sent.why || '发送失败') + '）；只有特别关心的人能看，不会发到群里。',
    };
  }
  return {
    ...base,
    path: v.path,
    images,
    msg: sent.sent
      ? '小剧场视频已经发到群里了（' + images.length + ' 个画面，约 ' + secs + ' 秒）—— 别再重复描述画面，随口说一句就行'
      : '视频做好了但没发出去（' + sent.why + '），文件在 ' + v.path,
  };
}

export default { name, description, inputSchema, run, expose: 'all' };
