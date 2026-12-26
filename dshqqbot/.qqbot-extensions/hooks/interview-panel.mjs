/**
 * hooks/interview-panel.mjs — 「面试官」视频通话页 + 本机 TTS / 录音落盘
 *
 * 挂载：
 *   GET  /api/qqbot-settings/interview                 全屏通话页（page.html）
 *   POST /api/qqbot-settings/interview/start           开场 + 规则
 *   POST /api/qqbot-settings/interview/answer          提交一轮回答
 *   POST /api/qqbot-settings/interview/proceed         进入下一题 / 出复盘
 *   POST /api/qqbot-settings/interview/back            回退一步
 *   POST /api/qqbot-settings/interview/end             结束通话
 *   GET  /api/qqbot-settings/interview/state?sid=      恢复状态
 *   GET  /api/qqbot-settings/interview/status          题库/评分表/配置来源自检
 *   POST /api/qqbot-settings/interview/tts             合成一句面试官语音
 *   GET  /api/qqbot-settings/interview/audio?sid&name  播放已合成的语音（支持 Range）
 *   POST /api/qqbot-settings/interview/record          保存本轮用户录音（写 secrets）
 *
 * 隐私：
 *   · 会话、评分、转写 → {secrets}/interview/sessions/<sid>/
 *   · 语音 → 同目录 tts/；用户录音 → 同目录 answers/
 *   · 日志只打会话 id / 状态 / 耗时，绝不打回答内容、录音或 TTS 文本
 */
import { renderInterviewPage } from '../interview/render-page.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, renameSync, unlinkSync, readdirSync, openSync, writeSync, closeSync } from 'node:fs';
import { join, dirname, basename, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import * as core from '../lib/interview-core.mjs';
import * as auth from '../lib/interview-auth.mjs';
import * as media from '../lib/media-tools.mjs';
import * as llm from '../lib/local-llm.mjs';
import { synthesize } from '../lib/tts-core.mjs';
import { toLocalFull } from '../lib/timefmt.mjs';
import { createModuleGate } from '../lib/module-gate.mjs';
import * as face from '../lib/face-core.mjs';

const BASE = '/api/qqbot-settings/interview';
const FILE_DIR = dirname(fileURLToPath(import.meta.url));                 // …/.qqbot-extensions/hooks
const FILE_ROOT = dirname(dirname(FILE_DIR));                             // …（dataRoot）
const FILE_EXT = join(FILE_ROOT, '.qqbot-extensions');

let DATA_ROOT = FILE_ROOT;
let EXT_DIR = FILE_EXT;
let PAGE_PATH = join(FILE_EXT, 'interview', 'page.html');
let LOGGER = console;
let registered = false;

/**
 * 解析扩展资产目录。
 * env.dataRoot 可能配成仓库根（<仓库根>），而扩展文件实际在 (<仓库根>)；
 * 钩子自己就住在扩展目录里，所以「数据根扩展目录缺页面」时回退到文件所在扩展目录，
 * 避免页面 500。
 */
function resolveExtDir() {
  const cand = [join(DATA_ROOT, '.qqbot-extensions'), FILE_EXT];
  for (const dir of cand) {
    try {
      if (existsSync(join(dir, 'interview', 'page.html')) || existsSync(join(dir, 'voice-config.json'))) return dir;
    } catch { /* ignore */ }
  }
  return FILE_EXT;
}

const MAX_BODY = 12 * 1024 * 1024;       // 录音 base64 可能到 8MB，留余量
const MAX_AUDIO = 8 * 1024 * 1024;
const SID_RE = /^[a-f0-9]{24,40}$/;
const AUDIO_RE = /^tts-[a-f0-9]{12}\.(mp3|wav)$/;
const TURN_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MIME_EXT = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};
// 视频：任意客户端上传的片段都收（不在服务端假设"本机有摄像头"）
const VIDEO_EXT = {
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'video/x-msvideo': 'avi',
};
const MEDIA_ID_RE = /^[a-f0-9]{16,40}$/;
const MEDIA_CHUNK_EXTRA = 256 * 1024;   // 分片请求体上限 = chunkBytes + 余量
const UPLOAD_STALE_MS = 3600000;        // 上传临时文件 1 小时没人动就清掉
const VISION_PROMPT = '这是一段面试视频按时间顺序截取的关键帧。只描述画面中可确认、与表达相关的事实：坐姿与手势、视线是否看镜头、是否有板书或手写内容、屏幕上是否有代码或文字。不要评价外貌、性别、年龄、身份；看不清就写"未看清"，不要编造。60 字以内。';
let _lastUploadCleanupAt = 0;

function safeExt(name, mime, fallback = 'bin') {
  const byMime = VIDEO_EXT[mime] || MIME_EXT[mime];
  if (byMime) return byMime;
  const e = extname(String(name || '')).replace('.', '').toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(e) ? e : fallback;
}

function mediaMetaPath(sid, uploadId) {
  return join(core.mediaDirOf(DATA_ROOT, sid), `${uploadId}.json`);
}

function readMediaMeta(sid, uploadId) {
  try {
    const p = mediaMetaPath(sid, uploadId);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  } catch { return null; }
}

function writeMediaMeta(sid, uploadId, meta) {
  const dir = core.mediaDirOf(DATA_ROOT, sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(mediaMetaPath(sid, uploadId), JSON.stringify(meta, null, 2), 'utf8');
}

/** 清理超期没写完的分片/临时 WAV，防止大文件把磁盘和内存拖住 */
function cleanupStaleUploads(force = false) {
  const now = Date.now();
  if (!force && now - _lastUploadCleanupAt < 600000) return 0;
  _lastUploadCleanupAt = now;
  const base = join(core.interviewRootOf(DATA_ROOT), 'sessions');
  let sids = [];
  try { sids = readdirSync(base); } catch { return 0; }
  let n = 0;
  for (const sid of sids) {
    if (!SID_RE.test(sid)) continue;
    const dir = join(base, sid, 'media');
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/\.part$|\.wav$|\.txt$/.test(name)) continue;
      const p = join(dir, name);
      try {
        if (now - statSync(p).mtimeMs > UPLOAD_STALE_MS) { unlinkSync(p); n += 1; }
      } catch { /* ignore */ }
    }
  }
  if (n) logInfo('[interview] 已清理超期上传临时文件', String(n));
  return n;
}

function logInfo(msg, ...args) { try { (LOGGER.info || console.log).call(LOGGER, msg, ...args); } catch { /* ignore */ } }
function logWarn(msg, ...args) { try { (LOGGER.warn || console.warn).call(LOGGER, msg, ...args); } catch { /* ignore */ } }

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

// ── 私聊排队（2026-12-24）────────────────────────────────────────────────
// 扩展 hook 没有 QQ 凭据，发不了消息；插件 30s ticker 会重读 timers.json，
// 到点伪造一条入站消息走出站链路。这里只负责把任务写进去。
const DM_JOB_PREFIX = 'review-';
const DM_MIN_GAP_MS = 60_000;

// 调度器真正读的是 {dataRoot}/.qqbot/timers.json（见 dist/features/schedule-store.js）。
//   ⚠ 2026-12-25 修：以前这里（和 proactive-share）写的是 {dataRoot}/timers.json ——
//   调度器只在 canonical 为空时把旧文件"接管"一次，之后就再也不看它了。
//   结果：第二场起的复盘私聊排进去就没下文，页面还回报 queued，属于假回执。
function timersFileOf() { return join(DATA_ROOT, '.qqbot', 'timers.json'); }
function legacyTimersFileOf() { return join(DATA_ROOT, 'timers.json'); }

// 读 timers.json。
//   · canonical 不存在/为空 → 看一眼旧文件，有就接管过来（只搬数据，不删旧文件）；
//   · 文件坏了 → 拒绝写。以前「不存在」和「坏了」都当空库、随后整个覆盖，
//     会把同账号下别的定时任务一起抹掉。2026-12-25
function readTimersFile() {
  const file = timersFileOf();
  const readOne = (p) => {
    let raw;
    try {
      raw = readFileSync(p, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, missing: true, jobs: [] };
      return { ok: false, reason: 'unreadable', error: String((e && e.message) || e), jobs: [] };
    }
    try {
      const j = JSON.parse(raw);
      if (j && Array.isArray(j.jobs)) return { ok: true, version: j.version || 1, jobs: j.jobs };
      return { ok: false, reason: 'no-jobs-array', jobs: [] };
    } catch (e) {
      return { ok: false, reason: 'bad-json', error: String((e && e.message) || e), jobs: [] };
    }
  };
  const cur = readOne(file);
  if (!cur.ok) return cur;
  if (cur.jobs.length) return cur;
  const legacy = readOne(legacyTimersFileOf());
  if (legacy.ok && legacy.jobs.length) return { ok: true, version: legacy.version || 1, jobs: legacy.jobs, adopted: true };
  return { ok: true, version: cur.version || 1, jobs: [] };
}

// 原子替换：先写临时文件再 rename，避免写一半断电留下残文件。
function writeTimersFileAtomic(db) {
  const file = timersFileOf();
  // 目标在 .qqbot/ 下，那个目录可能还没建（新装 / 手动清过）——不建好会 ENOENT。
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  renameSync(tmp, file);
}

// ── 投递意图台账（2026-12-25 · 执行书 v12 第三优先级 A/C）────────────────────
//   为什么要单独一本账，而不是把幂等键记在 timers.json 的任务上？
//     调度器消费一次任务会 markDone，once 任务直接从 jobs 里删掉 ——
//     幂等键跟着任务一起消失，于是「消费后再点一次」又能重新排上（v12 复现第 1 条）。
//     幂等记录必须活得比任务久，所以放独立文件，由面板独占写。
//   状态机（执行书 v12 C 要求区分清楚）：
//     queued    已排队，等调度器来取
//     consumed  调度器已 markDone（任务已不在 timers.json 里）—— 仍然算「发过」
//     cancelled 撤销留存等原因主动取消
//     expired   到期很久没被消费，按过期处理，允许新意图
//   ⚠ 这里只记「意图」的事实，不代表平台送达。注入成功 ≠ 用户收到，
//     所以 consumed 不等于 delivered；要写"已送达"必须另有平台回执。
const DELIVERY_FILE = 'deliveries.json';
const DELIVERY_KEEP_MS = 7 * 24 * 3_600_000;   // 留 7 天，够跨重启对账，也不至于无限长

function deliveriesFileOf() { return join(DATA_ROOT, '.qqbot', DELIVERY_FILE); }

function readDeliveries() {
  const file = deliveriesFileOf();
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, version: 1, intents: [] };
    return { ok: false, reason: 'unreadable', intents: [] };
  }
  try {
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.intents)) return { ok: true, version: j.version || 1, intents: j.intents };
    return { ok: false, reason: 'no-intents-array', intents: [] };
  } catch {
    return { ok: false, reason: 'bad-json', intents: [] };
  }
}

function writeDeliveriesAtomic(db) {
  const file = deliveriesFileOf();
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  renameSync(tmp, file);
}

// 同一意图「跨消费、跨重启」都认成同一次：只要台账里还有活性记录就命中。
// 返回命中的那条（没有则 null）。
function findLiveIntent(intents, idemKey, nowMs) {
  const k = String(idemKey || '');
  if (!k) return null;
  for (const it of intents) {
    if (String(it.idem || '') !== k) continue;
    const st = String(it.status || '');
    if (st === 'cancelled') continue;              // 主动撤销：允许重新发起（那是新意图）
    if (st === 'expired') continue;                // 过期：允许重排
    if (st === 'queued' && Number(it.dueAt) < nowMs - 3_600_000) continue;  // 排了 1h 还没人取
    return it;                                     // queued 新鲜 / consumed：都算发过
  }
  return null;
}

// ── 定时任务库的单一序列化点（2026-12-25 · 执行书 v11 P0-A 第 34 条）────────
//   场景：queuePrivateMessage / cancelReviewMessages 都是「读 → 改 → 写」。
//     如果将来这段里出现任何 await（比如改成异步读盘、加审计日志、写前查一次别的东西），
//     两个请求就会交错：A 读到 [x] → B 读到 [x] → A 写 [x,a] → B 写 [x,b]，A 的任务凭空消失。
//   做法：把整段「读改写」串到一条链上，同一时刻只有一段在跑，把将来的异步切点堵死。
//     链尾必须挂 catch，否则一次异常会让后面所有人永远等下去。
//   ⚠ 现在的实现体是纯同步的，Node 单线程下本来就不会被切开 —— 这个闸是防回归，不是修一个现存 bug。
//     想验证它有效，得先往函数体里「读之后、写之前」插一个 await 再跑 dm-idem-check 第 8 节。
//     实测（2026-12-25）：插 await 后去掉闸 → 5 条并发只活下 1 条（丢 4）、同键并发排出 2 条；
//     带上闸 → 34/0、一条不丢。⚠ 插在函数开头是不行的（那时还没读盘），测不出东西 —— 我第一次就插错了。
//   跨进程：靠临时文件 + renameSync 原子替换保证「要么旧的要么新的」，不产生半截文件。
//     多进程之间仍是 last-writer-wins —— 本仓库只在本进程内排队任务，
//     真要多进程并发写同一个 timers.json，得由宿主调度器那边加文件锁，此处不装作已解决。
let timersChain = Promise.resolve();
function serializedTimers(fn) {
  const run = timersChain.then(() => fn());
  timersChain = run.then(() => undefined, () => undefined);
  return run;
}

function queuePrivateMessage({ openid, text, key, idem }) {
  return serializedTimers(() => queuePrivateMessageLocked({ openid, text, key, idem }));
}

function queuePrivateMessageLocked({ openid, text, key, idem }) {
  const db = readTimersFile();
  if (!db.ok) {
    // 库坏了就别动它：原文件留着给人恢复，只报错不写盘。
    return {
      ok: false,
      status: 'failed',
      message: `定时任务文件读不出来（${db.reason}），为免覆盖别的任务这次没写。`
        + '把 timers.json 修好或移走再试。',
    };
  }
  const now = Date.now();
  const base = String(key || 'msg');
  // ── 幂等键（2026-12-25 · 执行书 v11 P0-A 第 34 条）────────────────────
  //   键 = 主体:sid:复盘版本:目标:意图。同样的键重复点、消费后重试、重启后再点，
  //   都应当认成"同一次发送"，而不是再排一条 —— 否则用户点两下就收到两条一样的。
  //   命中还活着的同键任务 → duplicate（把原 jobId 交回去，前端可以据此对账）；
  //   命中但任务已过期（>1h 还没被消费）→ 允许重排，但那属于新一轮，给新 id。
  //   只在 idem 为真时启用；老的 msg 类任务不受影响。
  const idemKey = idem ? String(idem) : '';
  const led = idemKey ? readDeliveries() : { ok: true, intents: [] };
  if (idemKey) {
    if (led.ok) {
      // 台账里还活着 → 认成同一次发送。这里能挡住「消费后再点」（任务已 markDone 删掉，
      // 幂等键只剩台账里这一份）。jobId 交回去让前端能对账。
      const dup = findLiveIntent(led.intents, idemKey, now);
      if (dup) {
        const dueAt = Number(dup.dueAt) || 0;
        return {
          ok: true,
          status: 'duplicate',
          id: String(dup.jobId || ''),
          jobId: String(dup.jobId || ''),
          dueAt,
          dueInSec: Math.max(0, Math.round((dueAt - now) / 1000)),
          message: '这条刚排过，没有重复发送。',
        };
      }
    } else {
      // 台账坏了就保守拒绝，不冒「重复发一条」的险。人修好台账再发。
      return {
        ok: false,
        status: 'failed',
        message: `投递台账读不出来（${led.reason}），为免重复发送这次没排。`
          + '把 .qqbot/deliveries.json 修好或移走再试。',
      };
    }
  }
  const sameKey = db.jobs.filter((j) => String(j.id || '').startsWith(base + '-'));
  const last = sameKey.reduce((m, j) => Math.max(m, Number(j.createdAt) || 0), 0);
  // 同一个 sid 冷却期内只排一次，连点不刷屏。
  //   ⚠ 这里必须给 queued/cooldown 的明确状态，不能再用 ok:true + skipped。
  //   前端见到 ok 就显示"发好了"，而实际什么都没排进去 —— 那是假回执。2026-12-25
  if (last && now - last < DM_MIN_GAP_MS) {
    const waitMs = DM_MIN_GAP_MS - (now - last);
    return {
      ok: true,
      status: 'cooldown',
      id: 'cooldown',
      skipped: true,
      waitMs,
      waitSec: Math.ceil(waitMs / 1000),
      message: `刚发过一条，${Math.ceil(waitMs / 1000)} 秒后才能再发。`,
    };
  }
  // 清掉自己超过 1 小时还没被消费的（会话不活跃 / 私聊窗过期），别越堆越多
  db.jobs = db.jobs.filter((j) => !(String(j.id || '').startsWith(DM_JOB_PREFIX) && Number(j.dueAt) < now - 3_600_000));
  const id = `${base}-${now.toString(36)}-${randomBytes(2).toString('hex')}`;
  const job = {
    id,
    kind: 'once',
    scope: 'c2c',
    peerId: openid,
    prompt: String(text).slice(0, 1200),
    createdAt: now,
    enabled: true,
    dueAt: now + 30_000,
  };
  if (idemKey) job.idem = idemKey;
  db.jobs.push(job);
  try {
    writeTimersFileAtomic(db);
  } catch (e) {
    return { ok: false, status: 'failed', message: '写定时任务失败：' + String((e && e.message) || e) };
  }
  // 任务落盘之后再登记意图：反过来会出现「台账说有、任务没排上」的假记录。
  //   台账写失败不回滚任务（任务已经真排上了），只记一条告警 —— 宁可少一层去重，不留假回执。
  if (idemKey) {
    try {
      const l = readDeliveries();
      const intents = (l.ok ? l.intents : []).filter((it) => String(it.idem || '') !== idemKey);
      intents.push({
        idem: idemKey, jobId: id, status: 'queued',
        createdAt: now, dueAt: Number(job.dueAt) || now + 30_000, updatedAt: now,
      });
      // 顺手清掉过期老记录，别让台账无限长
      const keep = intents.filter((it) => (Number(it.updatedAt) || Number(it.createdAt) || 0) > now - DELIVERY_KEEP_MS);
      writeDeliveriesAtomic({ version: 1, intents: keep });
    } catch (e) {
      logWarn('[interview] 投递台账写入失败（任务已排上，去重这次只剩任务层）', String((e && e.message) || e));
    }
  }
  return { ok: true, status: 'queued', id, jobId: id, dueInSec: 30 };
}

/**
 * 撤销留存时，把这场的复盘私聊任务一起取消（执行书 v11 P0-A · 撤销要撤干净）。
 *
 * 场景：用户点"关闭留存"，意思是"别再留、也别再往外发"。
 *   排队中的 once 任务 30 秒后才真的发出去，这中间撤销必须能拦住 ——
 *   否则人已经撤了，私聊照样弹出来。
 * 只动 review-<sid>- 前缀的，别人排的任务一根毫毛都不碰。
 * 返回 { ok, removed } ；读不出库就报错不写。
 */
function cancelReviewMessages(sid) {
  return serializedTimers(() => cancelReviewMessagesLocked(sid));
}

function cancelReviewMessagesLocked(sid) {
  const s = String(sid || '');
  if (!SID_RE.test(s)) return { ok: false, reason: 'bad sid', removed: 0 };
  const db = readTimersFile();
  if (!db.ok) return { ok: false, reason: db.reason, removed: 0 };
  const prefix = `${DM_JOB_PREFIX}${s}-`;
  const before = db.jobs.length;
  const gone = db.jobs.filter((j) => String(j.id || '').startsWith(prefix));
  db.jobs = db.jobs.filter((j) => !String(j.id || '').startsWith(prefix));
  const removed = before - db.jobs.length;
  if (!removed) return { ok: true, removed: 0 };
  try {
    writeTimersFileAtomic(db);
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e), removed: 0 };
  }
  // 台账同步标 cancelled：人已经关了留存，这条意图就不该再挡着以后重新排。
  //   不标的话，撤销后重发会被 findLiveIntent 认成"发过了"，变成另一种静默失效。
  try {
    const l = readDeliveries();
    if (l.ok && l.intents.length) {
      const ids = new Set(gone.map((j) => String(j.id || '')));
      const now2 = Date.now();
      let touched = false;
      for (const it of l.intents) {
        if (ids.has(String(it.jobId || '')) && String(it.status || '') === 'queued') {
          it.status = 'cancelled';
          it.updatedAt = now2;
          touched = true;
        }
      }
      if (touched) writeDeliveriesAtomic({ version: 1, intents: l.intents });
    }
  } catch (e) {
    logWarn('[interview] 撤销留存时投递台账更新失败', String((e && e.message) || e));
  }
  return { ok: true, removed };
}

function readJsonBody(req, limit = MAX_BODY) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) { resolveBody({}); return; }
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', (e) => reject(e));
  });
}

/** 原始字节分片：视频按 2MB 一片收，绝不整段进内存 */
function readRawBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('chunk too large'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', (e) => reject(e));
  });
}

function readJsonFile(p, def) {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : def; }
  catch { return def; }
}

function loadVoiceConfig() {
  return readJsonFile(join(EXT_DIR, 'voice-config.json'), {});
}

function ttsOpts(cfg, outDir) {
  const vc = loadVoiceConfig();
  const ov = cfg.voice || {};
  const pick = (a, b, d) => (String(a || '').trim() || String(b || '').trim() || d);
  const speed = Number(ov.speed) > 0 ? Number(ov.speed) : (Number(vc.speed) > 0 ? Number(vc.speed) : 1);
  return {
    dataRoot: DATA_ROOT,
    outDir,
    provider: pick(ov.provider, vc.provider, 'edge'),
    voice: pick(ov.voice, vc.voice, 'zh-CN-XiaoyiNeural'),
    model: pick(ov.model, vc.model, ''),
    endpoint: pick(ov.endpoint, vc.endpoint, ''),
    speed,
    rate: vc.rate,
    pitch: vc.pitch,
    rateJitter: 1,
    pitchJitter: 1,
    tailProb: 0.1,
    timeoutMs: Math.max(5000, Math.min(600000, Number(cfg.tts && cfg.tts.timeoutMs) || 120000)),
    vramSoft: vc.vramSoft === true,
  };
}

// 同文本并发请求复用一次合成
const ttsInflight = new Map();

async function synthOnce(sid, text, cfg) {
  const dir = join(core.sessionDirOf(DATA_ROOT, sid), 'tts');
  mkdirSync(dir, { recursive: true });
  const hash = createHash('sha1').update(text).digest('hex').slice(0, 12);
  for (const ext of ['.mp3', '.wav']) {
    const p = join(dir, `tts-${hash}${ext}`);
    if (existsSync(p)) {
      return { ok: true, url: `${BASE}/audio?sid=${sid}&name=${encodeURIComponent(basename(p))}`, cached: true, ms: 0 };
    }
  }

  const key = `${sid}:${hash}`;
  if (ttsInflight.has(key)) return ttsInflight.get(key);

  const job = (async () => {
    const t0 = Date.now();
    const r = await synthesize(text, ttsOpts(cfg, dir));
    if (!r || !r.ok || !r.path) {
      return { ok: false, message: String((r && (r.error || r.reason)) || 'TTS 合成失败'), ms: Date.now() - t0 };
    }
    let target = r.path;
    const ext = extname(r.path).toLowerCase() === '.wav' ? '.wav' : '.mp3';
    const want = join(dir, `tts-${hash}${ext}`);
    try {
      if (target !== want) {
        if (existsSync(want)) unlinkSync(want);
        renameSync(target, want);
        target = want;
      }
    } catch { /* 保留原文件，照样能播 */ }
    const name = basename(target);
    if (!/^tts-[a-f0-9]{12}\.(mp3|wav)$/.test(name)) {
      return { ok: false, message: 'TTS 输出文件名不合法', ms: Date.now() - t0 };
    }
    return {
      ok: true,
      url: `${BASE}/audio?sid=${sid}&name=${encodeURIComponent(name)}`,
      name,
      ms: Date.now() - t0,
    };
  })();

  ttsInflight.set(key, job);
  try { return await job; } finally { ttsInflight.delete(key); }
}

/** 找到会话并更新 ttsCalls 计数（只写 sessions/<sid>/session.json） */
function bumpTts(sid) {
  try {
    const s = core.loadSession(DATA_ROOT, sid);
    if (!s) return;
    s.metrics = s.metrics || {};
    s.metrics.ttsCalls = Number(s.metrics.ttsCalls || 0) + 1;
    core.saveSession(DATA_ROOT, s);
  } catch { /* ignore */ }
}

function serveAudio(req, res, urlObj) {
  const sid = String(urlObj.searchParams.get('sid') || '');
  const name = String(urlObj.searchParams.get('name') || '');
  if (!SID_RE.test(sid) || !AUDIO_RE.test(name)) { sendJson(res, { ok: false, message: 'bad audio request' }, 400); return; }
  let dir;
  try { dir = join(core.sessionDirOf(DATA_ROOT, sid), 'tts'); } catch { sendJson(res, { ok: false, message: 'bad sid' }, 400); return; }
  const file = resolve(dir, name);
  if (!resolve(file).startsWith(resolve(dir) + sep) || !existsSync(file)) {
    sendJson(res, { ok: false, message: 'audio not found' }, 404);
    return;
  }
  let data;
  try { data = readFileSync(file); } catch { sendJson(res, { ok: false, message: 'audio read failed' }, 500); return; }
  const type = name.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';
  const total = data.length;
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : total - 1;
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= total) end = total - 1;
      if (start > end) { res.writeHead(416, { 'content-range': `bytes */${total}` }); res.end(); return; }
      res.writeHead(206, {
        'content-type': type,
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${total}`,
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=86400',
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': String(total),
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=86400',
  });
  res.end(data);
}

/** 收完分片后的服务端处理：探测时长 → 抽 WAV → 转写 →（可选）抽帧+视觉模型。 */
async function finishMedia(sid, uploadId) {
  const meta = readMediaMeta(sid, uploadId);
  if (!meta) throw new Error('上传记录不存在或已过期');
  const sess = core.loadSession(DATA_ROOT, sid);
  if (!sess) throw new Error('会话不存在');
  const cfg = core.loadConfig(DATA_ROOT);
  const v = cfg.video || {};
  const dir = core.mediaDirOf(DATA_ROOT, sid);
  const part = join(dir, `${uploadId}.part`);
  let size = 0;
  try { size = statSync(part).size; } catch { throw new Error('分片文件不存在'); }
  if (size !== Number(meta.bytes)) {
    const e = new Error(`上传未完成（${size}/${meta.bytes}）`);
    e.code = 'incomplete';
    e.offset = size;
    throw e;
  }
  const original = join(dir, `${uploadId}.${meta.ext || safeExt(meta.name, meta.mime)}`);
  try {
    if (existsSync(original)) unlinkSync(original);
    renameSync(part, original);
  } catch { throw new Error('媒体文件落盘失败'); }
  meta.status = 'processing';
  meta.startedAt = new Date().toISOString();
  writeMediaMeta(sid, uploadId, meta);

  let durationSec = 0;
  try { durationSec = await media.probeDuration(original, 30000); } catch { /* 音频可能读不到时长 */ }
  const maxSec = Number(v.maxSeconds) || 120;
  if (durationSec && durationSec > maxSec + 1) {
    try { unlinkSync(original); } catch { /* ignore */ }
    meta.status = 'rejected';
    meta.error = 'too_long';
    writeMediaMeta(sid, uploadId, meta);
    throw new Error(`媒体时长 ${Math.round(durationSec)}s 超过上限 ${maxSec}s`);
  }

  // 转写：WAV 与识别结果都是临时文件，读完即删；失败不阻断，让页面降级到文字
  const wav = join(dir, `${uploadId}.wav`);
  const txt = join(dir, `${uploadId}.txt`);
  let transcript = '';
  let asrEngine = '';
  let asrError = '';
  try {
    await media.extractWav(original, wav, { maxSeconds: maxSec, timeoutMs: Math.min(120000, Number(v.asrTimeoutMs) || 300000) });
    const tr = await media.transcribeWav(wav, { outPath: txt, timeoutMs: Number(v.asrTimeoutMs) || 300000 });
    transcript = String(tr.text || '');
    asrEngine = String(tr.engine || '');
    if (!tr.ok) asrError = String(tr.error || '转写失败');
  } catch (e) {
    asrError = String((e && e.message) || e);
  } finally {
    for (const p of [wav, txt]) { try { unlinkSync(p); } catch { /* ignore */ } }
  }

  // 按任务选：只转写（丢帧）或关键帧给模型看；抽帧与转写都在服务端
  const analyze = meta.analyze === 'frames' ? 'frames' : 'transcript';
  let frames = [];
  let visionNote = '';
  if (meta.kind === 'video' && analyze === 'frames' && durationSec > 0 && Number(v.maxFrames) > 0) {
    const fdir = join(dir, 'frames');
    mkdirSync(fdir, { recursive: true });
    const n = Math.min(Number(v.maxFrames) || 4, 8);
    for (let i = 0; i < n; i += 1) {
      const name = `${uploadId}-${i}.jpg`;
      try {
        await media.extractFrame(original, join(fdir, name), durationSec * (i + 0.5) / n, { width: 320, timeoutMs: 60000 });
        frames.push(name);
      } catch { /* 单帧失败不影响整段 */ }
    }
    const vm = String(v.visionModel || '');
    if (frames.length && vm) {
      const imgs = [];
      for (const name of frames.slice(0, 4)) {
        try { imgs.push(readFileSync(join(fdir, name)).toString('base64')); } catch { /* ignore */ }
      }
      const r = await llm.chat({
        messages: [{ role: 'user', content: VISION_PROMPT, images: imgs }],
        cfg: llm.loadConfig(DATA_ROOT),
        model: vm,
        timeoutMs: 45000,
        maxTokens: 120,
        temperature: 0.2,
      }).catch(() => null);
      if (r && r.ok) visionNote = String(r.text || '').slice(0, 600);
      else if (r) logWarn('[interview] 视觉模型调用失败', String(r.error || ''));
    }
  }

  // 隐私开关：不留视频 → 原始文件与抽帧当场删；不留转写 → 不落正文
  const keepVideo = !(sess.policy && sess.policy.keepVideo === false);
  const keepTranscript = !(sess.policy && sess.policy.keepTranscript === false);
  if (!keepVideo) {
    try { unlinkSync(original); } catch { /* ignore */ }
    for (const name of frames) { try { unlinkSync(join(dir, 'frames', name)); } catch { /* ignore */ } }
    frames = [];
  }

  const stored = {
    uploadId,
    sid,
    kind: meta.kind,
    status: 'done',
    mime: meta.mime,
    ext: meta.ext,
    name: meta.name,
    bytes: size,
    durationSec: Math.round(durationSec * 10) / 10,
    analyze,
    transcript: keepTranscript ? transcript : '',
    transcriptRedacted: !keepTranscript,
    asrEngine,
    asrError,
    frames,
    visionNote,
    discarded: !keepVideo,
    createdAt: meta.createdAt || new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
  writeMediaMeta(sid, uploadId, stored);
  core.recordMedia(DATA_ROOT, sid, stored);
  logInfo('[interview] 媒体处理完成', `sid=${sid.slice(0, 8)}`, `bytes=${size}`, `dur=${stored.durationSec}s`, `asr=${transcript.length}`);
  return { ...stored, transcript };
}

/** 挂载代次。热更新时 dispose() 自增，让所有旧回调变成空操作。 */
let GENERATION = 0;
/** 当前这次 mount 往 webServer 上注册过的路由，dispose 时用于核对。 */
let mountedRoutes = [];
/** 最近一次挂载用的 webServer，dispose 里尝试解绑。 */
let LAST_WS = null;
// ── 每路径稳定分发器（2026-12-25 · 执行书 v12 第三优先级 D）──────────────────
//   宿主不是都有 unregister。没有 unregister 的同一台 webServer 上重新挂载，
//   过去是「22 条 → 44 条」越叠越多；更要紧的是 dispose 之后旧 handler 仍然活着，
//   还能读数据、改数据 —— 那是权限问题，不只是整洁问题。
//   做法：宿主每个路径只认领一次，handler 本身是个稳定壳子。
//     壳子里并不直接指向业务函数，而是问「此刻哪个代次有效」：
//       有效 → 调用当前实现；
//       无效（已 dispose 且没重挂）→ 直接 410，一行业务代码都不跑。
//   于是重挂只是把 CURRENT_IMPL 换成新代实现，注册次数永远不涨。
//   分发器槽位按「服务实例」存放，不能只放模块级变量：
//     热更新会重新 import 本模块，模块级变量全部重置（这是执行书 D 说的"缓存破坏后的重新 import"），
//     可宿主那台 webServer 还是同一台、上面还留着上一代的注册。
//     注册表挂在 webServer 实例自己身上，重导入之后仍能看到「这条路径已经认领过」。
const DISPATCH_SLOT = Symbol.for('qqbot.interview.routeDispatch');
function dispatchTable(ws) {
  if (!ws[DISPATCH_SLOT]) {
    try {
      Object.defineProperty(ws, DISPATCH_SLOT, { value: new Map(), enumerable: false, configurable: true });
    } catch { ws[DISPATCH_SLOT] = new Map(); }
  }
  return ws[DISPATCH_SLOT];
}

function makeDispatcher(path, ws) {
  return function dispatch(req, res) {
    const table = dispatchTable(ws);
    const slot = table.get(path);
    if (!slot || slot.gen !== GENERATION) {
      // 停用 / 已换代但还没重挂：明确告诉调用方这边不服务了，别让它以为页面坏了。
      try {
        res.writeHead(410, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, gone: true, message: '面试官面板已卸载（热更新中或已停用），请稍后重试' }));
      } catch { /* 响应已结束就算了 */ }
      return;
    }
    return slot.impl(req, res);
  };
}

function mount(ctx, gen = GENERATION) {
  // 旧代次的回调晚到 → 直接丢弃。宿主热重载后 inject 回调可能仍留在监听表里，
  //   过去这里只重置 registered 标志，旧回调重新跑一遍 mount 就把 20 条路由又注册一次。2026-12-25 修。
  if (gen !== GENERATION) return;
  const ws = ctx && (ctx.webServer || (ctx.get && ctx.get('webServer')));
  if (!ws || typeof ws.register !== 'function') {
    logWarn('[interview] webServer 不可用，通话页未挂载');
    return;
  }
  if (registered) return;
  registered = true;

  const pagePath = PAGE_PATH;
  // 模块闸（2026-11-28）：面试官模式在 config/modules.json 里声明为「默认关」，
  //   开关状态落在 {dataRoot}/.qqbot/modules.state.json（设置页 ⑬ 写的就是它）。
  //   这里每次请求现读一次（几十字节，代价可忽略），关着就直接回 disabled，
  //   不给"UI 藏了但 URL 还能进"的漏网机会。
  const moduleStateCands = () => [
    join(DATA_ROOT, '.qqbot', 'modules.state.json'),
    join(FILE_ROOT, '.qqbot', 'modules.state.json'),
    join(dirname(DATA_ROOT), '.qqbot', 'modules.state.json'),
  ];
  // 2026-12-25：改用统一模块闸 createModuleGate —— 旧实现只认 modules.state.json 里
  //   显式 interview:true，注册表 default / 扩展配置 / 损坏状态全被当成"关"，与设置页
  //   显示的开关状态可能不一致（设置页显示开、页面却回 disabled）。统一判定后口径一致。
  let _modGate = null;
  try { _modGate = createModuleGate({ dataRoot: DATA_ROOT, extDir: EXT_DIR }); } catch { /* 下面是旧兜底 */ }
  function interviewEnabled() {
    if (_modGate) {
      try { return _modGate.isOn('interview'); } catch { /* 走旧逻辑 */ }
    }
    for (const p of moduleStateCands()) {
      try {
        if (!existsSync(p)) continue;
        const j = JSON.parse(readFileSync(p, 'utf8'));
        return !!(j && j.interview === true);
      } catch { /* 换下一个候选 */ }
    }
    return false;   // 没有任何状态文件 = 按注册表默认（关）
  }
  const reg = (path, handler) => {
    try {
      // 记下这次注册，dispose 时能按代际回收；同时留住 ws 供解绑用。
      LAST_WS = ws;
      mountedRoutes.push(path);
      // 业务实现包一层模块闸，真正的入口放进本代槽位。
      const impl = (req, res) => {
        if (!interviewEnabled()) {
            if (String(path) === BASE) {
              res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
              res.end('<!doctype html><meta charset="utf-8"><title>面试官模式已关闭</title>'
                + '<body style="font:14px/1.7 -apple-system,\'Segoe UI\',sans-serif;padding:40px;color:#333">'
                + '<h2 style="margin:0 0 8px">🎓 面试官模式已关闭</h2>'
                + '<p>到设置页 → <b>⑬ 模块中心 → 工具 → 面试官模式</b> 打开即可；打开后刷新本页。</p>'
                + '<p style="color:#888;font-size:12px">本页不会读取任何面试记录；关闭状态下录音/转写/评分接口一律拒绝。</p></body>');
              return;
            }
            res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, disabled: true, message: '面试官模式已关闭（设置页 ⑬ 模块中心可开）' }));
            return;
          }
          return handler(req, res);
      };
      // 分发器每路径只注册一次。已经注册过就把槽位换成新实现（重挂场景），
      //   不重复 register —— 这是修「22 → 44」的地方。
      //   注册表挂在 ws 实例上，所以就算模块被重新 import 过，也能认出"这条路径认领过了"。
      const table = dispatchTable(ws);
      const existing = table.get(path);
      if (existing) {
        existing.gen = gen;
        existing.impl = impl;
        return;
      }
      if (typeof ws.register === 'function') {
        try {
          ws.register({ kind: 'exact', path, handler: makeDispatcher(path, ws) });
        } catch (e) {
          // 注册失败不能留下半条槽位，否则分发器会指向一个从没被宿主认领的路径
          table.delete(path);
          throw e;
        }
      }
      table.set(path, { gen, impl });
    }
    catch (e) { logWarn('[interview] 注册路由失败', path, String((e && e.message) || e)); }
  };

  // 桌宠路由未挂载时，面试仍可独立读取登记的本机动作。手机沿用原素材代理。
  reg(`${BASE}/portrait`, async (req, res) => {
    try {
      if (!req.companionRemote && req.method === 'GET') {
        const q = new URL(req.url, 'http://localhost').searchParams;
        const form = q.get('form');
        const { FORMS, animSourcePath } = await import('../lib/pet-anim.mjs');
        const anim = ['xiaolan','muu'].includes(form) && FORMS[form].anims.find(a => a.name === q.get('name'));
        const file = anim && animSourcePath(anim.name);
        if (file) {
          const { readFile } = await import('node:fs/promises');
          const bytes = await readFile(file);
          if (bytes.subarray(0,4).toString('hex') === '1a45dfa3') {
            res.writeHead(200, {'content-type':'video/webm','content-length':bytes.length,'cache-control':'private, max-age=60'});
            return res.end(bytes);
          }
        }
      }
    } catch {}
    res.writeHead(404); res.end();
  });
  reg(`${BASE}`, (req, res) => {
    try {
      const html = mobileNav(req,renderInterviewPage(pagePath));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('通话页文件缺失：' + pagePath);
    }
  });

  reg(`${BASE}/status`, (req, res) => {
    try {
      const bank = core.loadQuestionBank(DATA_ROOT);
      const rubric = core.loadRubric(DATA_ROOT);
      const cfg = core.loadConfig(DATA_ROOT);
      const cats = bank.data.categories || [];
      const qTotal = cats.reduce((n, c) => n + (Array.isArray(c.questions) ? c.questions.length : 0), 0);
      const modes = core.loadModes(DATA_ROOT).map((m) => {
        const ids = Array.isArray(m.categoryIds) && m.categoryIds.length ? m.categoryIds : cats.map((c) => c.id);
        const picked = cats.filter((c) => ids.includes(c.id));
        const questions = picked.reduce((n, c) => n + (Array.isArray(c.questions) ? c.questions.length : 0), 0);
        return {
          id: m.id, label: m.label, short: m.short, tagline: m.tagline,
          description: m.description, scored: m.feedback !== 'verdict',
          codeInput: m.codeInput, questions,
        };
      });
      // ★ 2026-11-08：会话列表/「相关检测」里时间停在旧时刻 —— 页面要用服务端**当前时间**做基准，
      //   而不是拿缓存文件或目录 mtime 当“现在”。latestSession 带本地化文本，方便对照。
      const now = Date.now();
      const latest = core.listSessions(DATA_ROOT, 1)[0] || null;
      sendJson(res, {
        ok: true,
        now,
        serverTime: toLocalFull(now),
        serverTimeIso: new Date(now).toISOString(),
        timeZone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } })(),
        latestSession: latest ? {
          sid: latest.sid,
          createdAt: latest.createdAt,
          createdAtText: toLocalFull(latest.createdAt),
          updatedAt: latest.updatedAt,
          updatedAtText: toLocalFull(latest.updatedAt),
          stage: latest.stage,
        } : null,
        dataRoot: DATA_ROOT,
        secretsRoot: core.secretsRootOf(DATA_ROOT),
        bankSource: bank.source,
        bankWarning: bank.warning || '',
        rubricSource: rubric.source,
        rubricWarning: rubric.warning || '',
        categories: cats.length,
        questions: qTotal,
        dimensions: (rubric.data.dimensions || []).length,
        modes,
        materials: core.loadMaterials(DATA_ROOT),
        retention: cfg.retention,
        privacy: cfg.privacy,
        ttsEnabled: cfg.tts ? cfg.tts.enabled !== false : true,
        recordAnswers: cfg.recordAnswers !== false,
        model: cfg.model || '(local default)',
        limits: cfg.limits,
        maxFollowups: cfg.maxFollowups,
        video: {
          enabled: cfg.video ? cfg.video.enabled !== false : true,
          maxBytes: cfg.video ? cfg.video.maxBytes : 0,
          maxSessionBytes: cfg.video ? cfg.video.maxSessionBytes : 0,
          chunkBytes: cfg.video ? cfg.video.chunkBytes : 0,
          maxSeconds: cfg.video ? cfg.video.maxSeconds : 0,
          maxFrames: cfg.video ? cfg.video.maxFrames : 0,
          analyze: cfg.video ? cfg.video.analyze : 'transcript',
          visionModel: cfg.video ? cfg.video.visionModel : '',
          asr: 'windows-speech',
          ffmpeg: (() => { try { return media.ffmpegPath() ? 'ok' : ''; } catch { return ''; } })(),
        },
      });
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 模型清单（2026-12-24）：通话页的"用哪个模型"下拉直接从这儿取，
  //   不让页面自己猜模型名 —— 能选的必须是 Ollama 真的有的。
  reg(`${BASE}/models`, async (req, res) => {
    try {
      const force = /[?&]force=1/.test(String(req.url || ''));
      sendJson(res, await core.listModels(DATA_ROOT, { force }));
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/start`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 1024 * 1024); } catch { body = {}; }
    try {
      // 模型先过白名单：不在清单里就别开局，免得开局后每句都静默掉回模板句
      let model = '';
      if (body.model) {
        const pick = await core.resolveModelChoice(DATA_ROOT, body.model);
        if (!pick.ok) { sendJson(res, { ok: false, message: pick.message }); return; }
        model = pick.model;
      }
      // 开局这一刻把「谁开的」写进会话（2026-12-25）。页面没带 token 就当场签一个，
      //   一起回给它 —— 这样连旧页面也能被绑上主人，不会留下谁都能改的野会话。
      let token = String(body.token || '');
      let who = auth.resolvePrincipal(DATA_ROOT, token);
      let issued = null;
      if (!who.ok) {
        issued = auth.issuePrincipal(DATA_ROOT);
        if (!issued.ok) { sendJson(res, { ok: false, message: issued.message }); return; }
        token = issued.token;
        who = { ok: true, principal: issued.principal };
      }
      const st = core.createSession(DATA_ROOT, {
        mode: String(body.mode || ''), policy: body.policy || {},
        materialId: String(body.materialId || ''), model,
        owner: { principal: who.principal, local: true },
      });
      sendJson(res, issued ? { ...st, token: issued.token } : st);
    }
    catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 我是谁 / 能发给谁（2026-12-25 · 执行书 v12 B）
  //   token 只从请求头或请求体取，绝不放进 URL（避免进入日志与浏览器历史）。
  //   页面不再拿到原始 openid：只拿不透明 ref 与脱敏名；boundRef 由服务端按主体绑定给出。
  reg(`${BASE}/whoami`, async (req, res) => {
    let token = tokenOf(req, {});
    let who = auth.resolvePrincipal(DATA_ROOT, token);
    if (!who.ok) {
      const issued = auth.issuePrincipal(DATA_ROOT);
      if (!issued.ok) { sendJson(res, { ok: false, message: issued.message }); return; }
      token = issued.token;
      who = { ok: true, principal: issued.principal };
    }
    const refs = auth.listRecipientRefs(DATA_ROOT);
    const bound = auth.identityFor(DATA_ROOT, who.principal);
    const boundRef = bound ? auth.recipientRefOf(bound) : '';
    sendJson(res, {
      ok: true,
      token,
      me: who.principal.slice(0, 8),
      recipients: refs,
      boundRef,
      canShareTo: !!boundRef,
      note: boundRef ? '' : '本机身份表未把本主体绑定到收件人，复盘只能在本页查看或复制。',
    });
  });

  // ── 面对面闲聊（2026-12-25）：独立于评分/题库/直播的纯聊天页 ────────────
  //   默认不落盘、不读近期消息；只有点击「近期消息」且身份表把本主体绑定到私聊对象
  //   时才从 msg-history 取最近 3–5 条本人私聊，且带入草稿前由页面确认不自动发送。
  function mobileNav(req,html) {
    if(!req.companionRemote) return html;
    // Studio skins hide the original call header on narrow screens.
    if(html.includes('class="topbar"')) return html.replace('<body>','<body><a href="/hub" aria-label="返回陪伴首页" style="position:fixed;left:10px;top:calc(8px + env(safe-area-inset-top));z-index:2147483646;border:1px solid #7cdefe66;background:#0b243be8;color:#cdf7ff;border-radius:20px;padding:8px 12px;font:13px system-ui;text-decoration:none">‹ 陪伴</a>');
    return html.replace(/<header\b[^>]*>/,'$&<a href="/hub" style="flex:none;color:inherit;padding:8px 6px;text-decoration:none;font-size:13px" aria-label="返回陪伴首页">‹ 陪伴</a>')
      .replace('href="/api/qqbot-settings/interview" target="_blank"','href="/api/qqbot-settings/interview"');
  }
  const facePath = join(dirname(pagePath), 'face.html');
  const faceStore = new face.FaceStore();
  reg(`${BASE}/face`, (req, res) => {
    try {
      if (!existsSync(facePath)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('face.html 缺失'); return; }
      const html = mobileNav(req,renderInterviewPage(facePath));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch (e) {
      sendJson(res, { ok: false, message: String((e && e.message) || e) }, 500);
    }
  });
  reg(`${BASE}/face/state`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 64 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }, 400); return; }
    const who = auth.resolvePrincipal(DATA_ROOT, tokenOf(req, body));
    if (!who.ok) { sendJson(res, { ok: false, reason: who.reason || 'no-auth', message: '身份无效，请刷新页面重试' }, 403); return; }
    const sid = String(body.sid || '');
    if (!sid) { sendJson(res, { ok: true, sid: '', messages: [] }); return; }
    sendJson(res, { ok: true, sid, messages: faceStore.snapshot(who.principal, sid) });
  });
  reg(`${BASE}/face/chat`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 64 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }, 400); return; }
    const who = auth.resolvePrincipal(DATA_ROOT, tokenOf(req, body));
    if (!who.ok) { sendJson(res, { ok: false, reason: who.reason || 'no-auth', message: '身份无效，请刷新页面重试' }, 403); return; }
    const text = face.cleanUserText(body.text);
    if (!text) { sendJson(res, { ok: false, reason: 'empty', message: '先说点什么吧。' }, 400); return; }
    try {
      const r = await face.faceReply({
        dataRoot: DATA_ROOT,
        principal: who.principal,
        sid: String(body.sid || ''),
        text,
        style: body.style,
        store: faceStore,
      });
      sendJson(res, r, r.ok ? 200 : 200);
    } catch (e) {
      sendJson(res, { ok: false, message: String((e && e.message) || e) }, 500);
    }
  });
  reg(`${BASE}/face/recent`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 64 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }, 400); return; }
    const who = auth.resolvePrincipal(DATA_ROOT, tokenOf(req, body));
    if (!who.ok) { sendJson(res, { ok: false, reason: who.reason || 'no-auth', message: '身份无效，请刷新页面重试' }, 403); return; }
    try {
      const r = face.recentMessages(DATA_ROOT, who.principal, body.limit);
      if (!r.ok) {
        sendJson(res, { ok: false, reason: r.reason, message: '本机身份表还没把这个页面绑定到本人私聊，暂时读不到近期消息。', items: [] });
        return;
      }
      sendJson(res, { ok: true, items: r.items });
    } catch (e) {
      sendJson(res, { ok: false, message: String((e && e.message) || e), items: [] });
    }
  });

  // 本场中途切换模型（2026-12-25）：真的改会话里的 cfg.model 并落盘，
  //   不是只改界面提示。名字必须过 listModels 白名单，由 core.setSessionModel 负责。
  reg(`${BASE}/model`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 8 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    const sid = String(body.sid || '');
    try {
      const r = await core.setSessionModel(DATA_ROOT, sid, body.model);
      if (!r.ok) { sendJson(res, r); return; }
      logInfo('[interview] 模型切换', `sid=${sid.slice(0, 8)}…`, `-> ${r.model || '(全局)'}`, `changed=${r.changed}`);
      sendJson(res, r);
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/privacy`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 256 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    // 这个入口会**真删**留存文件，归属校验不能少
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try {
      const sid = String(body.sid || '');
      const r = core.applyPolicy(DATA_ROOT, sid, body.policy || {});
      if (r.changed.length) logInfo('[interview] 隐私开关已关闭并删除', r.changed.join('、'));
      // 撤销要及时：排着还没发出去的复盘私聊，这时候必须一起拦下。
      //   不拦的话，人刚点完"关闭留存"，30 秒后私聊照样弹出去。2026-12-25
      //   ⚠ 不能挂在 r.changed 上：changed 只记"这次真删掉了东西"，
      //     本场本来就没存录音/转写时它是空的，但用户撤销的意图照样成立。
      const asked = body.policy && typeof body.policy === 'object' ? body.policy : {};
      const revoking = Object.keys(asked).some((k) => asked[k] === false);
      let cancel = { ok: true, removed: 0 };
      if (revoking) {
        // 同样必须 await，否则 cancel.removed 是 undefined，撤销看起来"没东西要撤"。
        cancel = await cancelReviewMessages(sid);
        if (cancel.removed) logInfo('[interview] 撤销留存，已取消排队中的复盘私聊', `sid=${sid.slice(0, 8)}…`, `removed=${cancel.removed}`);
      }
      sendJson(res, { ok: true, ...r, dmCancelled: cancel.removed || 0 });
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 视频帧：浏览器本地截一帧上传，只为留存；不开留存就不落盘
  reg(`${BASE}/frame`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 1024 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try {
      const sid = String(body.sid || '');
      const s = g.session;
      if (s.policy && s.policy.keepVideo === false) {
        sendJson(res, { ok: true, stored: false, message: '视频留存已关闭，帧未写入' });
        return;
      }
      let b64 = String(body.data || '');
      const comma = b64.indexOf(',');
      if (b64.startsWith('data:') && comma > 0) b64 = b64.slice(comma + 1);
      if (!b64) { sendJson(res, { ok: false, message: '空帧' }); return; }
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length || buf.length > 512 * 1024) { sendJson(res, { ok: false, message: '帧大小不合法' }); return; }
      const dir = join(core.sessionDirOf(DATA_ROOT, sid), 'video');
      mkdirSync(dir, { recursive: true });
      const qid = /^[A-Za-z0-9_-]{1,40}$/.test(String(body.qid || '')) ? String(body.qid) : 'misc';
      const existing = readdirSync(dir).filter((f) => /^frame-.*\.jpg$/.test(f)).sort();
      // 每道题最多留 2 张关键帧；整场最多 120 张，超了删最旧
      const sameQ = existing.filter((f) => f.startsWith(`frame-${qid}-`));
      if (sameQ.length >= 2) { sendJson(res, { ok: true, stored: false, message: '该题已保留 2 张关键帧' }); return; }
      while (existing.length >= 120) { try { unlinkSync(join(dir, existing.shift())); } catch { /* ignore */ } }
      const seq = String(Date.now()) + '-' + String(sameQ.length + 1);
      const file = join(dir, `frame-${qid}-${seq}.jpg`);
      writeFileSync(file, buf);
      logInfo('[interview] 视频帧已落盘', basename(file), buf.length);
      sendJson(res, { ok: true, stored: true, key: body.key === true, qid, name: basename(file), bytes: buf.length });
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  /**
   * 归属校验（2026-12-25 · 执行书 v11 P0-A 第 2 条）
   *
   * 改造前这 21 条路由没有一条校验 owner：知道 sid 就能读别人的会话、替人答题、
   * 结束别人的练习。这里集中成一个函数，所有"有 sid 的写操作"都必须先过它。
   *
   *   · 页面递来的 token → 服务端解析成 principal（不认 sid、不认 localStorage 里的 openid）
   *   · 会话记了主人 → 必须同一主体；缺 actor 直接拒，绝不因"两边都有值才比"放行
   *   · 会话没记主人（老会话 / QQ 命令开的）→ 本机仍可用，但标 wild，不许外发
   *
   * 返回 { ok:true, principal, session } 或 { ok:false, code, message }
   */
  function gate(body, token) {
    const sid = String((body && body.sid) || '');
    if (!SID_RE.test(sid)) return { ok: false, code: 400, message: 'bad sid' };
    const who = auth.resolvePrincipal(DATA_ROOT, token);
    const principal = who.ok ? who.principal : '';
    let s = null;
    try { s = core.loadSession(DATA_ROOT, sid); } catch { s = null; }
    if (!s) return { ok: false, code: 404, message: '会话不存在' };
    const own = auth.checkOwner(s, principal);
    if (!own.ok) {
      return { ok: false, code: 403, message: own.message || '这场不是你开的，不能操作', reason: own.reason };
    }
    return { ok: true, principal, session: s, wild: !!own.wild };
  }

  /** 从请求里取 token：先看头，再看 body（页面走 body，命令行走头） */
  function tokenOf(req, body) {
    const h = String((req && req.headers && (req.headers['x-interview-token'] || req.headers['X-Interview-Token'])) || '');
    if (h) return h;
    return String((body && body.token) || '');
  }

  /** 校验失败统一回执：带 reason 便于前端说人话 */
  function deny(res, g) {
    sendJson(res, { ok: false, reason: g.reason || '', message: g.message || '不能操作' }, g.code || 403);
  }

  reg(`${BASE}/answer`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req); } catch (e) { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try {
      const j = await core.submitAnswer(DATA_ROOT, String(body.sid || ''), String(body.text || ''), { audioName: String(body.audioName || ''), mediaId: String(body.mediaId || '') });
      sendJson(res, j);
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/proceed`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try { sendJson(res, core.proceed(DATA_ROOT, String(body.sid || ''))); }
    catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/back`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try { sendJson(res, core.stepBack(DATA_ROOT, String(body.sid || ''))); }
    catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/end`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try { sendJson(res, core.endSession(DATA_ROOT, String(body.sid || ''), { actor: { principal: g.principal } })); }
    catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  /**
   * 复盘一键发私聊（2026-12-24）
   *   POST /review/dm  { sid, openid }
   *
   * 为什么绕道 timers.json：扩展 hook 拿不到 QQ 凭据（caps 里没有 appId/appSecret/sender），
   * 自己调不了发送接口。插件自带的 30s ticker 会重读 timers.json，到点伪造一条入站消息，
   * 命中那个人的私聊原会话，出站链路自然推过去 —— 跟 proactive-share 用的是同一条路。
   *
   * 安全边界（2026-12-25 重写 · 执行书 v11 P0-A 第 2 条）：
   *   · **不给 openid 就不能发**：收件人只能是 /whoami 给出的候选（本机身份表里认的人），
   *     页面传别的 id 一律拒。旧版本页面自己编 openid，等于谁都能发到任意地址；
   *   · 会话必须是调用者本人开的（缺 actor 也拒，不因"两边都有值才比"放行）；
   *   · 老会话没记主人 → 不发外发，只让本页看/复制；
   *   · 只动自己 id 前缀（review-）的任务；
   *   · 同一 sid 60 秒内只排一次，连点不会刷屏；
   *   · 复盘文案只含分数/建议/示范，不含音频、不含整段转写。
   */
  reg(`${BASE}/review/dm`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 64 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const sid = String(body.sid || '');
    if (!SID_RE.test(sid)) { sendJson(res, { ok: false, message: 'bad sid' }); return; }
    const who = auth.resolvePrincipal(DATA_ROOT, tokenOf(req, body));
    const principal = who.ok ? String(who.principal || '') : '';
    // 目标只认 /whoami 的不透明 ref；即使传原始 openid 也必须等于服务端为本人绑定的那一个。
    const refTarget = body.recipientRef ? auth.resolveRecipientRef(DATA_ROOT, body.recipientRef) : '';
    const bound = auth.identityFor(DATA_ROOT, principal);
    const openid = (refTarget || String(body.openid || '').trim().toUpperCase());
    if (!bound || openid !== bound) {
      logInfo('[interview] 复盘私聊被拒', `sid=${sid.slice(0, 8)}…`, 'reason=not-bound-principal');
      sendJson(res, { ok: false, status: 'failed', reason: 'not-bound-principal',
        message: '这个收件人不是服务端为本主体绑定的本人，不能发。' }, 403);
      return;
    }
    let s = null;
    try { s = core.loadSession(DATA_ROOT, sid); } catch { s = null; }
    if (!s) { sendJson(res, { ok: false, message: '会话不存在' }); return; }
    const verdict = auth.canSendReview(s, principal, openid, DATA_ROOT);
    if (!verdict.ok) {
      logInfo('[interview] 复盘私聊被拒', `sid=${sid.slice(0, 8)}…`, `reason=${verdict.reason}`);
      sendJson(res, { ok: false, status: 'failed', reason: verdict.reason, message: verdict.message }, 403);
      return;
    }
    try {
      const msg = core.reviewToMessage(DATA_ROOT, sid);
      // 主体用已核验的 principal（没登录就按匿名，仍然按 sid 隔开）；
      //   复盘版本取"复盘时间 + 总分"的指纹 —— 重新出过复盘就是一个新版本，该允许再发一次；
      //   目标是核验后的 openid；意图固定 dm-review。
      //   ⚠ 2026-12-25 修（执行书 v12 B）：resolvePrincipal 返回的 principal 是**字符串**，
      //     这里以前写 who.principal.id || who.principal.openid，两个字段都不存在 →
      //     actor 永远是空串 → 幂等键永远带 'anon'。后果不只是难看：
      //     所有持有令牌的人在同一个 sid 上会撞进同一个键，
      //     第二个人点"发复盘"会被判成 duplicate 而**静默不排**（丢消息）。
      const actor = who.ok ? String(who.principal || '') : '';
      const rv = s.review || {};
      const rvStamp = Number(rv.at || s.updatedAt || s.createdAt || 0);
      const rvPrint = `${rvStamp}:${rv.overall == null ? '-' : rv.overall}:${rv.correct == null ? '-' : rv.correct}`;
      const idem = `${actor || 'anon'}:${sid}:${rvPrint}:${openid}:dm-review`;
      // 必须 await：queuePrivateMessage 现在走串行队列、返回 Promise。
      //   漏了 await 的话 r.ok 是 undefined，任务明明写进去了却回 failed —— 假失败。
      const r = await queuePrivateMessage({ openid, text: msg.text, key: `review-${sid}`, idem });
      if (!r.ok) { sendJson(res, { ...r, status: r.status || 'failed', chars: msg.text.length }); return; }
      // status 原样透传：queued = 真的排进去了；cooldown = 冷却中没排。
      //   前端只能对 queued 说"已发"，冷却要显示剩余秒数。2026-12-25
      const status = r.status || 'queued';
      logInfo('[interview] 复盘私聊', `sid=${sid.slice(0, 8)}…`, `status=${status}`, `job=${r.id}`);
      sendJson(res, {
        ok: true,
        status,
        id: r.id,
        jobId: r.jobId || null,
        waitMs: r.waitMs || 0,
        waitSec: r.waitSec || 0,
        dueInSec: r.dueInSec || 0,
        message: r.message || '',
        chars: msg.text.length,
        preview: msg.text.slice(0, 120),
      });
    } catch (e) {
      sendJson(res, { ok: false, message: String((e && e.message) || e) });
    }
  });

  // ── 直播预演 · 弹幕预览（2026-12-25）──────────────────────────────
  /**
   * 预演规则：先把真实弹幕流出来看节奏，确认「该回哪条、隔多久回」顺手了，
   * 再去把 dryRun 关掉。所以这里全部只读 —— 不开播、不连麦、不发一条消息。
   *
   *   GET ${BASE}/live/status   连接态 / 预算 / 草稿计数
   *   GET ${BASE}/live/feed     最近 N 条弹幕 + 对应的草稿
   *
   * 数据来源是直播模块自己的 events.jsonl / drafts.jsonl；
   * 模块没起来（enabled:false）也照样能读，页面照常能预演历史。
   */
  reg(`${BASE}/live/status`, async (req, res) => {
    try {
      const { getController } = await import('../live/index.mjs');
      const c = getController(DATA_ROOT);
      const st = c && typeof c.status === 'function' ? c.status() : null;
      if (!st) {
        sendJson(res, { ok: true, running: false, dryRun: true, connection: { state: 'stopped' },
                        note: '直播模块没启用；下面显示的是历史弹幕，可以拿来练节奏。' });
        return;
      }
      sendJson(res, {
        ok: true,
        running: !!st.running,
        platform: st.platform,
        dryRun: st.dryRun !== false,
        connection: st.connection,
        room: st.room,
        counters: st.counters,
        budgets: st.budgets,
        replyConfig: st.replyConfig,
        lastError: st.lastError || '',
      });
    } catch (e) {
      sendJson(res, { ok: false, message: String((e && e.message) || e) });
    }
  });

  reg(`${BASE}/live/feed`, async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const n = Math.max(5, Math.min(60, Number(u.searchParams.get('n')) || 30));
      const { pathsOf } = await import('../live/config.mjs');
      const { readTailJsonl } = await import('../live/store.mjs');
      const p = pathsOf(DATA_ROOT);
      // 草稿只留了 40 字正文，够拼一条弹幕；按 at 对齐到最近的那条事件上。
      const drafts = readTailJsonl(p.draftsFile, n).map((d) => ({
        at: Number(d.at) || 0,
        reply: String(d.reply || ''),
        source: String(d.source || ''),
        type: String(d.type || ''),
      }));
      const events = readTailJsonl(p.eventsFile, n).map((e) => ({
        at: Number(e.at) || 0,
        type: String(e.type || ''),
        name: String(e.name || ''),
        text: String(e.text || ''),
        rmb: Number(e.rmb) || 0,
        gift: e.gift && typeof e.gift === 'object' ? { name: String(e.gift.name || ''), num: Number(e.gift.num) || 1 } : null,
        skipped: String(e.skipped || e.reason || ''),
      })).filter((e) => e.at > 0);
      sendJson(res, { ok: true, events, drafts, hasHistory: events.length > 0 });
    } catch (e) {
      sendJson(res, { ok: false, message: String((e && e.message) || e), events: [], drafts: [] });
    }
  });

  // 读状态也要认人（2026-12-25）：别人拿到 sid 不该能读到你的问答内容
  reg(`${BASE}/state`, (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const sid = String(u.searchParams.get('sid') || '');
      if (!SID_RE.test(sid)) { sendJson(res, { ok: false, message: 'bad sid' }, 400); return; }
      const g = gate({ sid }, tokenOf(req, {}));
      if (!g.ok) { deny(res, g); return; }
      sendJson(res, core.getState(DATA_ROOT, sid));
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/tts`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 1024 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    // 合成语音会往会话目录写文件，按归属拦一道
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try {
      const sid = String(body.sid || '');
      const cfg = core.loadConfig(DATA_ROOT);
      if (!cfg.tts || cfg.tts.enabled === false) { sendJson(res, { ok: false, disabled: true, message: 'TTS 已关闭' }); return; }
      const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, Math.max(1, Number(cfg.tts.maxChars) || 160));
      if (!text) { sendJson(res, { ok: false, message: '空文本' }); return; }
      const r = await synthOnce(sid, text, cfg);
      if (r.ok) bumpTts(sid);
      sendJson(res, r);
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 播放已合成的语音：同样认人 —— 音频内容就是面试官要说的那几句
  reg(`${BASE}/audio`, (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const sid = String(u.searchParams.get('sid') || '');
      const g = gate({ sid }, tokenOf(req, {}));
      if (!g.ok) { deny(res, g); return; }
      serveAudio(req, res, u);
    }
    catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  reg(`${BASE}/record`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, { ok: false, message: '录音体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try {
      const sid = String(body.sid || '');
      const turnId = String(body.turnId || '');
      if (!TURN_RE.test(turnId)) { sendJson(res, { ok: false, message: 'turnId 不合法' }); return; }
      const sess = g.session;
      if (sess && sess.policy && sess.policy.keepAudio === false) {
        sendJson(res, { ok: true, stored: false, message: '录音留存已关闭，未写入' });
        return;
      }
      const mime = String(body.mime || '').split(';')[0].trim().toLowerCase();
      const ext = MIME_EXT[mime];
      if (!ext) { sendJson(res, { ok: false, message: '录音格式不支持' }); return; }
      let b64 = String(body.data || '');
      const comma = b64.indexOf(',');
      if (b64.startsWith('data:') && comma > 0) b64 = b64.slice(comma + 1);
      if (!b64) { sendJson(res, { ok: false, message: '空录音' }); return; }
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length || buf.length > MAX_AUDIO) { sendJson(res, { ok: false, message: '录音大小不合法' }); return; }
      const dir = join(core.sessionDirOf(DATA_ROOT, sid), 'answers');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${turnId}.${ext}`);
      writeFileSync(file, buf);
      // 只记文件名和字节数，不记内容
      logInfo('[interview] 录音已落盘', basename(file), buf.length);
      sendJson(res, { ok: true, name: basename(file), bytes: buf.length });
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // ── 视频/音频输入：任意客户端上传，服务端只收文件与转写结果 ──
  // 1) 申请上传：拿到 uploadId 与分片大小；带 uploadId 时返回已收字节数，可断点续传
  reg(`${BASE}/media/init`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 256 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    const g = gate(body, tokenOf(req, body));
    if (!g.ok) { deny(res, g); return; }
    try {
      cleanupStaleUploads();
      const sid = String(body.sid || '');
      const s = g.session;
      const cfg = core.loadConfig(DATA_ROOT);
      const v = cfg.video || {};
      if (v.enabled === false) { sendJson(res, { ok: false, message: '视频输入已关闭' }); return; }
      const mime = String(body.mime || '').split(';')[0].trim().toLowerCase();
      const name = String(body.name || '').slice(0, 120);
      const kind = mime.startsWith('video/') ? 'video' : (mime.startsWith('audio/') ? 'audio' : '');
      if (!kind) { sendJson(res, { ok: false, message: '只接收视频或音频文件' }); return; }
      const analyze = String(body.analyze || '') === 'frames' ? 'frames' : 'transcript';
      const maxBytes = Number(v.maxBytes) || 48 * 1024 * 1024;
      const maxSessionBytes = Number(v.maxSessionBytes) || 120 * 1024 * 1024;

      // 续传：同一个 uploadId 且已登记未完成 → 直接回报 offset
      const resumeId = String(body.uploadId || '');
      if (MEDIA_ID_RE.test(resumeId)) {
        const old = readMediaMeta(sid, resumeId);
        if (old && old.status !== 'done') {
          const part = join(core.mediaDirOf(DATA_ROOT, sid), `${resumeId}.part`);
          let offset = 0;
          try { offset = statSync(part).size; } catch { offset = 0; }
          sendJson(res, { ok: true, uploadId: resumeId, offset, chunkBytes: Number(v.chunkBytes) || 2 * 1024 * 1024, maxBytes, maxSeconds: Number(v.maxSeconds) || 120, resumed: true });
          return;
        }
      }

      const bytes = Math.floor(Number(body.bytes) || 0);
      if (bytes <= 0) { sendJson(res, { ok: false, message: '缺少文件大小' }); return; }
      if (bytes > maxBytes) { sendJson(res, { ok: false, message: `单个文件上限 ${Math.round(maxBytes / 1048576)}MB` }); return; }
      const used = (s.media || []).reduce((n, m) => n + (Number(m && m.bytes) || 0), 0);
      if (used + bytes > maxSessionBytes) { sendJson(res, { ok: false, message: `本场媒体总量上限 ${Math.round(maxSessionBytes / 1048576)}MB` }); return; }

      const uploadId = randomBytes(16).toString('hex');
      const ext = safeExt(name, mime);
      mkdirSync(core.mediaDirOf(DATA_ROOT, sid), { recursive: true });
      writeMediaMeta(sid, uploadId, {
        uploadId, sid, bytes, mime, name, kind, ext, analyze, status: 'uploading',
        createdAt: new Date().toISOString(),
      });
      sendJson(res, { ok: true, uploadId, offset: 0, chunkBytes: Number(v.chunkBytes) || 2 * 1024 * 1024, maxBytes, maxSeconds: Number(v.maxSeconds) || 120 });
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 2) 分片：按服务端 offset 追加写，偏移不一致就回报当前 offset 让客户端重试
  reg(`${BASE}/media/chunk`, async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const sid = String(u.searchParams.get('sid') || '');
      const uploadId = String(u.searchParams.get('uploadId') || '');
      const offset = Number(u.searchParams.get('offset'));
      if (!SID_RE.test(sid) || !MEDIA_ID_RE.test(uploadId)) { sendJson(res, { ok: false, message: 'bad media request' }, 400); return; }
      // 分片是按 sid 往会话目录里追加写的，归属先过一道（token 走请求头，绝不进 URL）
      const g = gate({ sid }, tokenOf(req, {}));
      if (!g.ok) { deny(res, g); return; }
      const meta = readMediaMeta(sid, uploadId);
      if (!meta) { sendJson(res, { ok: false, message: '上传记录不存在或已过期' }, 404); return; }
      const cfg = core.loadConfig(DATA_ROOT);
      const chunkBytes = Number(cfg.video && cfg.video.chunkBytes) || 2 * 1024 * 1024;
      const part = join(core.mediaDirOf(DATA_ROOT, sid), `${uploadId}.part`);
      let cur = 0;
      try { cur = statSync(part).size; } catch { cur = 0; }
      if (!Number.isFinite(offset) || offset !== cur) {
        sendJson(res, { ok: false, offset: cur, message: 'offset 不匹配，请从服务端 offset 续传' }, 409);
        return;
      }
      let buf;
      try { buf = await readRawBody(req, chunkBytes + MEDIA_CHUNK_EXTRA); }
      catch { sendJson(res, { ok: false, offset: cur, message: '分片过大' }, 413); return; }
      const total = Number(meta.bytes) || 0;
      if (cur + buf.length > total) { sendJson(res, { ok: false, offset: cur, message: '分片超出声明大小' }, 413); return; }
      if (buf.length) {
        mkdirSync(core.mediaDirOf(DATA_ROOT, sid), { recursive: true });
        const fd = openSync(part, 'a');
        try { writeSync(fd, buf, 0, buf.length); } finally { closeSync(fd); }
      }
      const next = cur + buf.length;
      sendJson(res, { ok: true, offset: next, complete: next >= total });
    } catch (e) { sendJson(res, { ok: false, message: String((e && e.message) || e) }); }
  });

  // 3) 收尾：探测时长 → 转写 →（可选）抽帧/视觉模型；返回转写让页面填进输入框
  reg(`${BASE}/media/finish`, async (req, res) => {
    let body = {};
    try { body = await readJsonBody(req, 256 * 1024); } catch { sendJson(res, { ok: false, message: '请求体不合法' }); return; }
    try {
      const sid = String(body.sid || '');
      const uploadId = String(body.uploadId || '');
      if (!SID_RE.test(sid) || !MEDIA_ID_RE.test(uploadId)) { sendJson(res, { ok: false, message: 'bad media request' }); return; }
      const g = gate({ sid }, tokenOf(req, {}));
      if (!g.ok) { deny(res, g); return; }
      const r = await finishMedia(sid, uploadId);
      sendJson(res, { ok: true, ...r });
    } catch (e) {
      const code = e && e.code === 'incomplete' ? 409 : 200;
      sendJson(res, { ok: false, offset: e && e.offset, message: String((e && e.message) || e) }, code);
    }
  });

  logInfo('[interview] 已挂载', `${BASE}（页面/TTS/录音/视频输入；数据仅写 secrets）`);
}

export async function run(env = {}) {
  const { ctx } = env;
  DATA_ROOT = String(env.dataRoot || FILE_ROOT);
  EXT_DIR = resolveExtDir();
  PAGE_PATH = join(EXT_DIR, 'interview', 'page.html');
  LOGGER = env.logger || console;
  // 启动时跑一次超期清理（默认 14 天，归档到 secrets/interview/archive/）
  try {
    const r = core.cleanupSessions(DATA_ROOT, { force: true });
    if ((r.archived && r.archived.length) || (r.removed && r.removed.length)) {
      logInfo('[interview] 超期会话已清理', `归档 ${r.archived.length} / 删除 ${r.removed.length}`, `天数=${r.days}`);
    }
  } catch { /* ignore */ }
  // 上传临时文件也清一遍（进程重启后残留的 .part/.wav 不会一直占盘）
  try { cleanupStaleUploads(true); } catch { /* ignore */ }
  if (!ctx) return 'no-ctx';
  // 每次 run 领一代；dispose 之后所有旧代回调都不再能挂载。
  const gen = GENERATION;
  // 热重载后宿主会重新 run：这一代的 mount 必须能真挂上，
  //   不能让上一代残留的 registered=true 把新路由一起挡掉。2026-12-25 修。
  registered = false;
  mountedRoutes = [];
  try { ctx.inject(['webServer'], (serverCtx) => mount(serverCtx, gen)); }
  catch { /* inject 不可用走兜底 */ }
  try { if (ctx.webServer) mount(ctx, gen); } catch { /* ignore */ }
  return 'ok';
}

export function dispose() {
  // 先换代，再清状态：顺序反了会给旧回调留一个可以挂上的窗口。
  GENERATION += 1;
  registered = false;
  ttsInflight.clear();
  // 关键：把这条服务实例上所有路径的槽位**置为失效**，但条目本身留着。
  //   留着的原因：宿主可能没有 unregister，它留着的旧 handler 还是会继续被调用；
  //   而重挂时也要靠这条记录认出"这个路径已经认领过了"，从而只换实现、不再 register。
  //   槽位的 gen 改成 -1（永远不等于当前 GENERATION），壳子看到就回 410，
  //   一行业务代码都不跑 —— 这是「dispose 之后旧 handler 不再能读/改数据」的保证。
  const ws = LAST_WS;
  LAST_WS = null;
  if (ws) {
    try {
      const table = dispatchTable(ws);
      for (const slot of table.values()) {
        slot.gen = -1;
        slot.impl = null;
      }
    } catch { /* ignore */ }
  }
  if (ws && typeof ws.unregister === 'function') {
    // 宿主能解绑：那就真解绑，并把认领记录一起撤掉，下次重挂老老实实重新 register。
    const table = dispatchTable(ws);
    for (const r of mountedRoutes) {
      try { ws.unregister(r); } catch { /* ignore */ }
      table.delete(r);
    }
  }
  mountedRoutes = [];
}

// 只给离线复核用（docs/_rev/timers-corrupt-check.mjs）：宿主不会读这个键。
export const __test = { queuePrivateMessage, cancelReviewMessages, readTimersFile, timersFileOf, DM_MIN_GAP_MS };

export default { run, dispose, BASE };
