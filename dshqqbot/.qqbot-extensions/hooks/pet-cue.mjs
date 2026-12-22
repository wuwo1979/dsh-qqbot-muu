/**
 * hooks/pet-cue.mjs — cue 小账本（零依赖，不会被误当成 hook 注册）
 *
 * 用途：记录最近一次语义 cue，排查「表情没跟着动作切」时看这里。
 * 真正的切动作在 dsh-pet 注入的客户端脚本里做：它自己轮询视频源 + 听 SSE，
 * 拿不到 cue 就保持原动画——所以这里什么都不做也不会坏。
 * 语义表见 lib/pet-live2d.mjs（CUE_TO_MOTION），两边同一套词。
 */
import { motionFor } from '../lib/pet-live2d.mjs';

let _last = { cue: '', motion: '', at: 0 };

/** 记一条 cue 并换成动作名（纯函数，不发网络） */
export function noteCue(cue) {
  const c = String(cue || '').toLowerCase();
  _last = { cue: c, motion: motionFor(c) || '', at: Date.now() };
  return _last.motion;
}

export function lastCue() { return { ..._last }; }
