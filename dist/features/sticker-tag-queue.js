/**
 * sticker-tag-queue — 表情包后台打标的唯一队列（2026-12-29）
 *
 * 解决的问题：
 *  - sticker-capture 新图自动打标与“无标签补打”两个分支同时触发 → 同一张新图跑两次视觉模型；
 *  - 启动补标、自动收藏、手动 sticker_tag 各自为政，没有并发上限、失败退避与热重载清理。
 *
 * 设计（保持收敛，不新建服务）：
 *  - 每个表情包目录（dataDir）一条内存队列，默认并发 1（QQBOT_STICKER_TAG_CONCURRENCY 可调，上限 3）；
 *  - 同一 id 在队列里或在跑时只保留一个任务（去重）；自动打标只写缓存/队列，不阻塞入站主链；
 *  - 失败按 30s → 2min → 10min → 30min 退避，最多 4 次；之后只能人工重新触发（sticker_tag force）；
 *  - 同一 dataDir 重新注册（插件热重载）时开启新会话：清掉旧排队，但在跑的那一次仍算数且结果照常写回
 *    （同一 dataDir/index），不会出现“旧任务 + 新任务”同时打同一张图；dispose 后结果不再写回。
 */
import { autoTagImage } from './sticker-tagger.js';
import { budget, loadState, resourceGuardEnabled, resourceGuardStatus } from './resource-budget.js';

const MAX_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.QQBOT_STICKER_TAG_CONCURRENCY) || 1));
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000];
const sessions = new Map();

/** 低资源/前台忙时后台打标先让路：核心回复/入站/下载优先，空闲后 500ms 再检查。 */
function backgroundShouldYield() {
  try {
    if (!resourceGuardEnabled()) return false;
    const st = loadState();
    if (st.active >= budget.turns || st.preparing > 0) return true;
    const status = resourceGuardStatus();
    if (Number(status?.pausedUntil || 0) > Date.now()) return true;
    const total = Number(status?.hardware?.bytes || 0);
    if (total > 0 && process.memoryUsage().rss / total > 0.75) return true;
  } catch { /* 拿不到资源状态就照常运行 */ }
  return false;
}

function stateOf(dataDir) {
  const key = String(dataDir || '');
  let s = sessions.get(key);
  if (!s) {
    s = { dataDir: key, gen: 0, disposed: false, queue: [], inflight: new Set(), active: 0, failures: new Map(), timer: null, started: 0, done: 0, failed: 0, skipped: 0, controllers: new Set() };
    sessions.set(key, s);
  }
  return s;
}

/** 判断一条表情包记录是否还缺自动识图可补的信息（人工标签锁定/已有完整结果的不算）。 */
export function stickerNeedsAutoTag(it) {
  if (!it || it.layer === 'trash' || it.layer === 'negative') return false;
  if (it.tagsSource === 'manual' || it.descSource === 'manual' || it.manualTags) return false;
  const hasTags = Array.isArray(it.tags) && it.tags.length > 0;
  const hasDesc = !!(it.desc && String(it.desc).trim());
  if (!hasTags) return true;
  if (!hasDesc && it.needsDescribe === true) return true;
  return false;
}

/** 开始/重启某个表情包目录的后台打标会话（热重载时调用）。返回代数。 */
export function beginStickerTagSession(dataDir) {
  const s = stateOf(dataDir);
  s.gen += 1;
  s.disposed = false;
  s.queue = [];
  if (s.timer) { clearTimeout(s.timer); s.timer = null; }
  return s.gen;
}

/** 停止该目录的后台任务：清空排队；在跑的那次结果作废且不再补写。 */
export function disposeStickerTagSession(dataDir) {
    const s = stateOf(dataDir);
    s.gen += 1;
    s.stopEpoch = (s.stopEpoch || 0) + 1;
    s.disposed = true;
    s.queue = [];
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    // 卸载时中断仍在等待的视觉请求/CLI，避免旧代继续占着后台模型或子进程。
    for (const ac of s.controllers || []) { try { ac.abort(); } catch { /* ignore */ } }
    s.controllers?.clear?.();
}

export function stickerTagQueueStats(dataDir) {
  const s = sessions.get(String(dataDir || ''));
  if (!s) return { queued: 0, active: 0, inflight: 0, failures: 0, done: 0, failed: 0, skipped: 0 };
  return { queued: s.queue.length, active: s.active, inflight: s.inflight.size, failures: s.failures.size, done: s.done, failed: s.failed, skipped: s.skipped };
}

/**
 * 入队一条后台打标任务。
 * task: { dataDir, store, id, path, visionCli?, dataRoot?, logger?, reason?, force? }
 * 返回 true = 已入队（或被安排稍后重试），false = 重复/不满足条件。
 */
export function enqueueStickerTag(task) {
  if (!task || !task.store || !task.id || !task.path) return false;
  const s = stateOf(task.dataDir);
  if (s.disposed || s.queue.length >= 128) return false;
  const id = String(task.id);
  if (s.inflight.has(id) || s.queue.some((q) => q.id === id)) return false;
  const now = Date.now();
  const fail = s.failures.get(id);
  if (fail?.nextAt === Number.MAX_SAFE_INTEGER && !task.force) return false;
  const nextAt = !task.force && fail && fail.nextAt > now ? fail.nextAt : now;
  s.queue.push({ ...task, id, enqueuedAt: now, nextAt });
  pump(s);
  return true;
}

function pump(s) {
  if (s.disposed) return;
  if (s.timer) { clearTimeout(s.timer); s.timer = null; }
  const now = Date.now();
  // 先到点的先跑；同时间按入队时间（回填任务较早入队）
  s.queue.sort((a, b) => (a.nextAt || 0) - (b.nextAt || 0) || (a.enqueuedAt || 0) - (b.enqueuedAt || 0));
  if (s.queue.length && s.queue.some((q) => (q.nextAt || 0) <= now) && backgroundShouldYield()) {
    s.timer = setTimeout(() => { s.timer = null; pump(s); }, 500);
    if (typeof s.timer.unref === 'function') s.timer.unref();
    return;
  }
  let nextWake = Infinity;
  while (s.active < MAX_CONCURRENCY) {
    const idx = s.queue.findIndex((q) => (q.nextAt || 0) <= now);
    if (idx < 0) {
      for (const q of s.queue) if ((q.nextAt || 0) < nextWake) nextWake = q.nextAt || 0;
      break;
    }
    const item = s.queue.splice(idx, 1)[0];
    if (s.inflight.has(item.id)) continue; // 理论上 enqueue 已挡住；保守再查
    s.active += 1;
    s.inflight.add(item.id);
    runOne(s, item).catch(() => { /* runOne 内部已兜底 */ }).finally(() => {
      s.active = Math.max(0, s.active - 1);
      s.inflight.delete(item.id);
      pump(s);
    });
  }
  if (nextWake !== Infinity && s.queue.length) {
    const wait = Math.max(50, Math.min(nextWake - Date.now(), 2 ** 30));
    s.timer = setTimeout(() => { s.timer = null; pump(s); }, wait);
    if (typeof s.timer.unref === 'function') s.timer.unref();
  }
}

async function runOne(s, item) {
  const epoch = s.stopEpoch;
  const ac = new AbortController();
  s.controllers ??= new Set();
  s.controllers.add(ac);
  let res = null;
  try {
    res = await autoTagImage(item.path, item.visionCli ?? '', item.logger, {
      dataRoot: item.dataRoot || undefined,
      force: item.force === true,
      signal: ac.signal,
    });
  } catch (e) {
    item.logger?.debug?.(`[sticker-tag-queue] #${item.id} 打标异常: ${e instanceof Error ? e.message : String(e)}`);
    res = null;
  } finally {
    s.controllers?.delete?.(ac);
  }
  if (s.disposed || epoch !== s.stopEpoch) { s.skipped += 1; return; }
  const tags = Array.isArray(res?.tags) ? res.tags : [];
  const desc = res?.desc ? String(res.desc) : '';
  const cur = item.store.items && item.store.items.get(item.id);
  if (!cur || cur.layer === 'trash' || cur.layer === 'negative') { s.skipped += 1; return; }
  if (tags.length || desc) {
    // 自动结果绝不覆盖人工标签/描述（sticker-store.setDescTags 的 source:'auto' 语义）
    const before = JSON.stringify([cur.tags || [], cur.desc || '']);
    try {
      item.store.setDescTags(item.id, tags.length ? tags : undefined, desc || undefined, { source: 'auto' });
      // 自动写回必须确认落盘成功；store.save() 是防抖+吞错的，这里用同步落盘结果判断。
      if (typeof item.store.persistNow === 'function' && !item.store.persistNow()) {
        item.logger?.debug?.(`[sticker-tag-queue] #${item.id} 回写落盘失败，退避重试`);
        return retryTag(s, item, cur, true);
      }
    } catch (e) {
      item.logger?.debug?.(`[sticker-tag-queue] #${item.id} 回写失败: ${e instanceof Error ? e.message : String(e)}`);
      return retryTag(s, item, cur, true);
    }
    const after = JSON.stringify([cur.tags || [], cur.desc || '']);
    if (after === before) { s.skipped += 1; item.logger?.debug?.(`[sticker-tag-queue] #${item.id} 人工标签优先，未覆盖`); }
    else s.done += 1;
    s.failures.delete(item.id);
    item.logger?.debug?.(`[sticker-tag-queue] #${item.id} 打标完成(${item.reason || 'auto'}${res?.cached ? '·缓存命中' : ''}) tags=${(cur.tags || []).join('/')}`);
    return;
  }
  retryTag(s,item,cur);
}
function retryTag(s,item,cur,retryOnWriteFailure=false) {
  if (s.failures.size >= 512 && !s.failures.has(item.id)) s.failures.delete(s.failures.keys().next().value);
  s.failed += 1;
  const prev = s.failures.get(item.id) || { attempts: 0 };
  const attempts = prev.attempts + 1;
  // 写回失败时内存里可能已经有新标签，stickerNeedsAutoTag 会是 false；仍必须退避重试落盘。
  if (s.queue.length < 128 && attempts <= RETRY_DELAYS_MS.length && (retryOnWriteFailure || stickerNeedsAutoTag(cur))) {
    const nextAt = Date.now() + RETRY_DELAYS_MS[attempts - 1];
    s.failures.set(item.id, { attempts, nextAt });
    s.queue.push({ ...item, attempts, nextAt, enqueuedAt: Date.now() });
  } else {
    s.failures.set(item.id, { attempts, nextAt: Number.MAX_SAFE_INTEGER });
    item.logger?.debug?.(`[sticker-tag-queue] #${item.id} 自动补标暂不可用(${item.reason || 'auto'})，保留待补标状态`);
  }
}
