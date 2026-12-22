/**
 * lib/pet-live2d.mjs — 桌宠 2D 表情引擎（Live2D 式：待机/呼吸/眨眼 + 语义 cue 切换）
 *
 * 由 qqbot-mod/scripts/build-live2d-poses.py 产出的 assets/pet-live2d/<form>/pose/*.webm
 * 是**合成出来的 2D 动作**，比原来逐帧 webm 的「一套动作一段视频」更连续：
 *   · idle_01  安静待机（悬垂摆动 + 呼吸 + 眨眼，无缝循环）
 *   · look     头偏一点、盯人
 *   · nod      点头/应一声
 *   · wave     挥手打招呼
 *   · caught   被拎起来的悬空晃
 *   · loop     说话时的轻微起伏
 *
 * 语义 cue（屏幕/拖拽/思考/说话/点名…）→ 动作名；拖拽优先压过一切，避免「拎着还在挥手」。
 * 纯静态：不联网、不调模型，探测不到素材就返回 enabled:false，宿主照常播老素材。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 语义 cue → 动作名（前端 /ll2d-pose/<motion>.webm 用同一套命名） */
export const CUE_TO_MOTION = {
  screen: 'caught', hold: 'caught', grab: 'caught', reach: 'caught',
  scan: 'look', look: 'look', alert: 'look', point: 'look',
  wait: 'idle_01', think: 'idle_01', warn: 'idle_01',
  nod: 'nod', hm: 'nod', wake: 'nod',
  call: 'wave', greet: 'wave',
  say: 'loop', talk: 'loop',
};

/** 安静类动作：这类里可以自由叠表情；其余算「正在动作」，不要打断 */
const QUIET = new Set(['idle_01', 'look', 'nod']);

/** 拖拽期间强制保持的动作 */
const DRAG_MOTION = 'caught';

let _cache = { key: '', value: null };

function repoRoot() {
  const env = process.env.QQBOT_ROOT || process.env.DSH_QQBOT_ROOT;
  if (env) return env;
  return join(process.env.DSH_WORKSPACE || process.cwd());
}

/** 找素材根：环境变量 → 仓库 assets → 当前工作区 */
function live2dRoot() {
  const env = process.env.QQBOT_PET_LIVE2D;
  if (env && existsSync(env)) return env;
  const candidates = [
    join(repoRoot(), 'assets', 'pet-live2d'),
    join(process.cwd(), 'assets', 'pet-live2d'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

/**
 * 某个形态的 2D 素材清单。
 * @param {string} form - xiaolan | muu | classic | de
 * @returns {{enabled:boolean, form:string, root:string|null, motions:Record<string,{file:string,duration:number,kind:string}>, reason?:string}}
 */
export function info(form) {
  const f = String(form || 'xiaolan');
  const root = live2dRoot();
  if (!root) return { enabled: false, form: f, root: null, motions: {}, reason: '没有 assets/pet-live2d' };
  const dir = join(root, f);
  const metaPath = join(dir, 'meta.json');
  if (!existsSync(metaPath)) return { enabled: false, form: f, root, motions: {}, reason: '这个形态还没做 2D 素材' };
  let mtime = 0;
  try { mtime = statSync(metaPath).mtimeMs; } catch { /* ignore */ }
  const key = f + '|' + mtime;
  if (_cache.key === key) return _cache.value;

  let meta = {};
  try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { meta = {}; }
  const motions = {};
  for (const [cue, m] of Object.entries(meta.poses || {})) {
    const file = join(dir, 'pose', m.file);
    if (!existsSync(file)) continue;
    motions[cue] = { file, duration: Number(m.duration) || 3, kind: m.kind || 'idle', anim: m.anim || cue };
  }
  const value = { enabled: Object.keys(motions).length > 0, form: f, root: dir, motions, meta };
  if (!value.enabled) value.reason = '素材文件缺失';
  _cache = { key, value };
  return value;
}

/** 给前端渲染用的精简清单（不含绝对路径） */
export function publicInfo(form) {
  const i = info(form);
  const poses = {};
  for (const [cue, m] of Object.entries(i.motions)) poses[cue] = { anim: m.anim, duration: m.duration, kind: m.kind };
  return { enabled: i.enabled, form: i.form, poses, reason: i.reason || '' };
}

/** cue → 动作名；未知 cue 回 null（保持当前动作） */
export function motionFor(cue) {
  return CUE_TO_MOTION[String(cue || '').toLowerCase()] || null;
}

/**
 * 决定这一拍该不该切动作。
 * @param {object} o
 * @param {string} o.current - 当前动作名
 * @param {string} o.cue - 这次想做什么
 * @param {boolean} o.dragging - 是否正被拖动
 * @param {number} o.ageMs - 当前非安静动作已经播了多久
 * @returns {{motion:string|null, reason:string}}
 */
export function decide({ current, cue, dragging, ageMs } = {}) {
  const cur = String(current || '');
  if (dragging) return { motion: cur === DRAG_MOTION ? null : DRAG_MOTION, reason: 'dragging' };
  const want = motionFor(cue);
  if (!want) return { motion: null, reason: 'no-cue' };
  if (want === cur) return { motion: null, reason: 'same' };
  const busy = cur && !QUIET.has(cur) && Number(ageMs || 0) < 1400;
  if (busy) return { motion: null, reason: 'busy' };
  return { motion: want, reason: 'cue:' + cue };
}

/** 纯待机该用什么（静置太久 → idle_01） */
export function idleMotion(current, ageMs) {
  if (!current) return 'idle_01';
  if (QUIET.has(current)) return current;
  return Number(ageMs || 0) > 2600 ? 'idle_01' : null;
}
