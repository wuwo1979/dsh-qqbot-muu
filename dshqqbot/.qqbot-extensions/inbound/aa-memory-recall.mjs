// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * memory-recall.mjs — 入站时按需召回长期记忆（Neuro 式「检索而非重放」）
 *
 * 挂点：早挂点 onInbound —— 链上唯一能 `ctx.rewrite()` 改到"进上下文那版文本"的位置。
 *
 * 它做两件事：
 *   ① 召回：拿当前这句话去记忆库做向量近邻，命中就追加一个 [记忆] 块（≤300 字）
 *   ② 沉淀：把这条消息（去掉 [记忆] 块的原文本）记成一条 event 记忆，带 embedding 去重
 *
 * 为什么这样省钱：
 *   现在每轮带的是「最近 10 条原文」（常 1000~2000 字），超出就永久丢；
 *   改成「4 条语义相关的提炼」≈160 字，且旧信息能随时被召回。
 *
 * 安全契约：
 *   · 全程 try/catch，任何异常都只记日志并照常 next() —— 绝不让记忆功能影响聊天；
 *   · 拿不到模型就退化成字符 n-gram（memory-core 内部处理），再不行就整块跳过。
 */

// 存储后端在门面里选：优先 SQLite（memory-db），不可用自动回退 JSONL（memory-core）。
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  loadConfig, recall, remember, drainInbox, digestScope, shouldDigest, formatRecallBlock, stats,
  ingestChatHistory, personProfile,
} from '../lib/memory.mjs';
// 世界书：设定按关键词命中才注入，不进常驻 prompt
import { loreFor } from '../lib/lore-core.mjs';
// 印象卡 + 心情 + 关系温度：让"对熟人更熟、今天状态不同"能被主模型看见
// 2026-10-23：印象卡与熟识度在底层统一成 persona.fam:<senderId>，注入只留一个 [印象] 块
import { familiarityBlockFor, moodBlockFor, getPersonaValue } from '../lib/profile-core.mjs';
// scope / subj 统一口径（与 outbound/memory-agent、tools/memory 共用一份实现）
import { scopeOfMessage, subjOfMessage } from '../lib/scope-util.mjs';
// 记忆轨迹：给浮窗「记忆」页显示召回/整理是否真的跑了
import { trace as traceMemory } from '../lib/memory-trace.mjs';
// 反重复：把她刚说过的几句附在后面（AI 味最大来源就是重复）
import { formatEchoBlock } from '../lib/self-echo.mjs';
// 学来的说话习惯（从群聊/导入记录里提炼，只学表达方式）
import { currentStyle } from '../lib/imitate.mjs';
// 记忆"过一遍小模型"：把 2 条以上的召回压成一句她自己的回忆（省 token + 去念资料感）
import { rewriteRecall } from '../lib/memory-llm.mjs';
import { isMemoryRecallable, loadMemoryRecallRestrictions, classifyMessage } from '../../../dist/features/message-boundary.js';
// 群等级：特别关心群/私聊走完整档；普通群只看信息本身，但保留一个极短认人块（避免不认人）
import { tierOf, recallPolicyFor, isPriorityPerson } from '../lib/group-tiers.mjs';
import { compactBlockFor } from '../lib/profile-core.mjs';
import { bedrockBlock } from '../lib/bedrock.mjs';
import { beliefs } from '../lib/memory-hippo.mjs';
// 表情包提醒：用会话状态记"上次发图/上次提醒"的时间（2026-10-27）
import { getChatState, setChatState } from '../lib/chatlog-db.mjs';
// 注入块统一预算（第 4 批「上下文统一」）：与微信侧同一套打包规则
import { packByBudget, joinKept } from '../lib/context-budget.mjs';
// [mmtr 2026-10-27]：会遗忘的记忆层——防自增强（刚用过的降权+只记日志）与承诺账本（[约定]块）
import { promiseBlockFor, applyRecallGuard } from '../lib/memory-mmtr.mjs';
// 2026-11-11 主人报「消息号跑到 [信条] 前面」→ 稳定块一律置顶，其余垫底
import { mergeStableFirst } from '../lib/stable-first.mjs';
// 2026-11-30 记忆审查：主人身份表（谁的提问算"自己人"）
import { personalIds } from '../lib/personal-ids.mjs';
import { redactSensitive, isDumpRequest, ownerIds } from '../lib/sensitive.mjs';
import { aliasesFor } from '../lib/person-link.mjs';

import { repoRoot } from '../lib/repo-root.mjs'

// ── 2026-12-04 按来源归类的并集召回 ─────────────────────────────────────────
// 规则（主人 2026-12-04 定的口径）：
//   ① 每条记忆都属于它**被说出来的那个会话**：群记忆挂 group:<群号>，私聊挂 c2c:/wechat:，
//      并保留写入时间 —— 注入时把来源一起带给模型，A 群的话不会被当成 B 群的；
//   ② 群与群之间**永不并集**（A 群的记忆只能在 A 群被召回，不会串到 B 群）；
//   ③ 同一个人的私聊之间**全并集**（QQ 号 / openid / 微信 wxid / 小天才都算），
//      因为那本来就是"和同一个人说话"；
//   ④ 唯一被排除在外的只有隐私字段本身（手机号/证件/密码/密钥），由 lib/sensitive.mjs 遮蔽。
function scopeKind(scope) {
  const s = String(scope || '');
  if (s.startsWith('group:')) return '群';
  if (s.startsWith('wechat:')) return '微信';
  if (s.startsWith('xtc:') || s.includes('xtc')) return '小天才';
  if (s.startsWith('c2c:')) return '私聊';
  if (s === '__global__') return '长期';
  return '私聊';
}

/**
 * 2026-12-12：从 chat 原始台账兜底捞几条回忆。
 * 为什么需要：mem 表存的是「提炼过的记忆」，而刚导入的 37 万条微信对话只进了台账（chat 表），
 * 从没被提炼过 → 召回永远看不到它们，等于"回忆在库里但想不起来"。
 * 这里按当前这个人（跨 QQ/微信，同一个人的两套 scope 一起查）取原话片段补上。
 * 中文没有分词，所以把这句话切成若干 2~4 字片段做 OR LIKE，命中率比整句高得多。
 */
function chatProbes(text) {
  const s = normText(text);
  const out = [];
  for (const n of [4, 3, 2]) {
    for (let i = 0; i + n <= s.length && out.length < 6; i += n) {
      const seg = s.slice(i, i + n);
      if (!/[\u4e00-\u9fa5]/.test(seg)) continue;
      if (!out.includes(seg)) out.push(seg);
    }
    if (out.length >= 4) break;
  }
  return out.slice(0, 6);
}

async function chatFallback(dataRoot, scopes, queryText, limit) {
  try {
    const { recallUnified } = await import('../lib/chatlog-db.mjs');
    const probes = chatProbes(queryText);
    if (!probes.length) return [];
    // 限定最近两年：台账有 37 万行，不加时间窗的话每条消息召回都要全表扫好几遍
    const afterTs = Date.now() - 730 * 86400e3;
    const rows = recallUnified(dataRoot, { scopes, query: probes, limit, afterTs }) || [];
    // 平台按 scope 限定：QQ 的 c2c:<数字> 只收 QQ 来源行（不把旧版小天才 src=xtc 行当成 QQ）；
    // 只有显式绑定后 aliasesFor 才会给出 xtc:c2c: 的 scope，那时才读小天才来源行。
    return rows.filter((r) => {
      const sc = String(r.scope || '');
      const src = String(r.src || '');
      if (sc.startsWith('xtc:')) return /^xtc/i.test(src);
      return !/^(wechat|xtc)/i.test(src);
    }).map((r) => ({
      id: 'chat:' + (r.id || r.ts + ':' + String(r.text || '').slice(0, 12)),
      text: String(r.text || ''),
      cos: 0.5,
      ts: Number(r.ts) || 0,
      _scope: r.scope,
      _from: 'chat',
      person: r.person,
    })).filter((x) => x.text);
  } catch { return []; }
}

async function recallUnion(dataRoot, scope, queryText, cfg) {
  // 群：只查本群（不跨群、不并入私聊），但每条会带上"群 + 时间"的来源标签
  let scopes = [scope];
  if (!String(scope || '').startsWith('group:')) {
    try {
      const a = aliasesFor(dataRoot, scope);
      // aliasesFor 已按平台解析：QQ 裸数字只会拿回 QQ/显式绑定人的 scope；
      // 未显式绑定的小天才不会出现在这里。显式绑定同人时 xtc:c2c: scope 可一起召回。
      if (Array.isArray(a)) scopes = [scope, ...a.filter((x) => String(x).startsWith('c2c:') || String(x).startsWith('xtc:c2c:'))];
    } catch { /* 身份表读不到就只查当前 scope */ }
  }
  // 自动召回只合并同一身份的 QQ/显式绑定的小天才 scope；微信原始 scope 仍只在显式检索中。
  const uniq = [...new Set(scopes)].filter(Boolean).slice(0, 6);
  if (uniq.length <= 1) {
    const one = await recall(dataRoot, scope, queryText, cfg);
    const base = (Array.isArray(one) ? one : []).map((it) => ({ ...it, _scope: it?._scope || scope }));
    const extra = await chatFallback(dataRoot, uniq, queryText, 3);
    return [...base, ...extra];
  }
  const out = [];
  for (const sc of uniq) {
    try {
      const r = await recall(dataRoot, sc, queryText, cfg);
      if (Array.isArray(r)) for (const it of r) out.push({ ...it, _scope: it?._scope || sc });
    } catch { /* 单个 scope 失败不影响其它 */ }
  }
  const byKey = new Map();
  for (const it of out) {
    const k = String(it?.id || it?.text || '');
    if (!k) continue;
    const prev = byKey.get(k);
    if (!prev || Number(it?.score || 0) > Number(prev?.score || 0)) byKey.set(k, it);
  }
  const merged = [...byKey.values()];
  // 有 score 就按分数（含时间衰减）排，没有就保持各 scope 的原始先后
  if (merged.some((x) => Number.isFinite(Number(x?.score)))) {
    merged.sort((a, b) => Number(b?.score || 0) - Number(a?.score || 0));
  }
  const cap = Math.max(4, Math.min(16, Number(cfg?.recallTopK) || 8));
  // 台账兜底额外占 3 条额度，不挤掉 mem 里的提炼记忆
  const extra = await chatFallback(dataRoot, uniq, queryText, 3);
  return [...merged.slice(0, cap), ...extra];
}

// ── 2026-11-30 注入总控（memory-config.json → inject）──────────────────────────
// 目的：把"每轮都塞一大段"改成"新会话一次性全量 + 之后只注入变化"，
//   并让人按喜好关掉某类块（比如不喜欢带性格、不要世界书）。
//   没写 inject 的旧配置 → 全部默认开，行为与以前一致（兼容）。
function injectOn(cfg, key, dflt = true) {
  const inj = cfg && cfg.inject;
  if (!inj || typeof inj !== 'object') return dflt;
  return inj[key] !== false;
}

// ── 2026-11-30 记忆审查（2026-12-04 抽到 lib/sensitive.mjs：召回 / 记忆工具 / 设置面板共用同一份规则）──

// 一个会话里性格/印象只强调一次（换档/压缩时纪元 +1 → 自然重置）
const _personaOnce = new Set();


// 性格倾向 → 一句话（主人 2026-10-26 要求让 belief 层真正被模型看到）。
// trait 值是小步长缓变量，文本天然轮间稳定，不会破坏 prompt 缓存；
// 只在完整档（特别关心/私聊）注入，普通群一个字不多花。
const TRAIT_LABELS = {
  warmth: ['待人热情', '偏冷淡'],
  trust: ['值得信任', '需留个心眼'],
  humor: ['爱开玩笑', '正经话少'],
  reliability: ['说到做到', '常放鸽子'],
  boundary: ['有分寸', '爱越界'],
  energy: ['活跃话多', '安静寡言'],
};
function traitBlockFor(dataRoot, senderId) {
  const sid = String(senderId || '').trim();
  if (!sid || !/^[\w-]+$/.test(sid)) return '';
  let rows = [];
  try { rows = beliefs(dataRoot, 'person:qq:' + sid) || []; } catch { return ''; }
  const hits = rows
    .filter((b) => b && Math.abs(b.value) >= 0.3 && (b.n || 0) >= 3)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, 2)
    .map((b) => {
      const pair = TRAIT_LABELS[b.key];
      if (!pair) return '';
      return b.value > 0 ? pair[0] : pair[1];
    })
    .filter(Boolean);
  if (!hits.length) return '';
  return `\n[性格观察]和他相处下来，感觉他${hits.join('、')}[/性格观察]`;
}

export const name = 'aa-memory-recall';

/** 插件数据根（优先级：环境变量 > memory-config.json 的 dataRoot > 默认 {cwd}/dshqqbot） */
function dataRootOf(cfg) {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  return (cfg && cfg.dataRoot) || __repoRoot() + "/dshqqbot";
}

/** 会话作用域：群按群 openid，私聊按用户 openid（唯一口径见 lib/scope-util.mjs） */
function scopeOf(ctx) {
  return scopeOfMessage(ctx?.message);
}

/** 注入量埋点（与微信侧 contextChars 对等）：只写字数/预算，不写消息内容与原始 scope */
function meterInject(dataRoot, scope, chars, dropped) {
  try {
    const sid = createHash('sha1').update(String(scope || '')).digest('hex').slice(0, 10);
    appendFileSync(`${dataRoot}/token-usage.jsonl`, JSON.stringify({
      ts: Date.now(), channel: 'qq', scope: sid, chars, dropped: dropped.length,
    }) + '\n');
  } catch { /* 统计失败绝不影响聊天 */ }
}

/** 溯源用：各宿主/各版本的消息号字段名不一致，挨个兜一遍 */
function msgIdOf(m) {
  if (!m || typeof m !== 'object') return '';
  return String(m.msgId ?? m.msg_id ?? m.messageId ?? m.message_id ?? m.id ?? '').slice(0, 96);
}

/** 归一化：去 @、去空白、去标点，只留汉字/字母/数字 —— 用于自匹配判重 */function normText(s) {
  return String(s || '')
    .replace(/<@[^>]*>/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
    .toLowerCase();
}

/** 去掉我们上一轮可能注入过的块（[记忆] / [设定] / [印象] / [关系] / [状态]），避免注入被自己的注入污染 */
function stripMemoryBlock(text) {
  return String(text || '')
    .replace(/\n?\[记忆\][\s\S]*?\[\/记忆\]\n?/g, '\n')
    .replace(/\n?\[信条\][\s\S]*?\[\/信条\]\n?/g, '\n')
    .replace(/\n?\[设定\][\s\S]*?\[\/设定\]\n?/g, '\n')
    .replace(/\n?\[印象\][\s\S]*?\[\/印象\]\n?/g, '\n')
    .replace(/\n?\[旧识\][\s\S]*?\[\/旧识\]\n?/g, '\n')
    .replace(/\n?\[性格观察\][\s\S]*?\[\/性格观察\]\n?/g, '\n')
    .replace(/\n?\[成长\][\s\S]*?\[\/成长\]\n?/g, '\n')
    .replace(/\n?\[关系\][\s\S]*?\[\/关系\]\n?/g, '\n')
    .replace(/\n?\[状态\][\s\S]*?\[\/状态\]\n?/g, '\n')
    .replace(/\n?\[B站\][\s\S]*?\[\/B站\]\n?/g, '\n')
    .replace(/\n?\[学\][\s\S]*?\[\/学\]\n?/g, '\n')
    .replace(/\n?\[别重复\][^\n]*/g, '\n')
    // 2026-10-29 补漏：这三个新块以前不在清单里——若注入文本被引用/回显回来，
    // 会被当成用户原文再次沉淀+召回，块会越滚越大（token 放大器）
    .replace(/\n?\[情绪回响\][\s\S]*?\[\/情绪回响\]\n?/g, '\n')
    .replace(/\n?\[手边\][^\n]*/g, '\n')
    .replace(/\n?\[约定\][\s\S]*?\[\/约定\]\n?/g, '\n')
    // 2026-11-07：ab-understand 的意图提示也要剥掉，避免被回显后当成用户原话沉淀
    .replace(/\n?\[听懂\][\s\S]*?\[\/听懂\]\n?/g, '\n')
    .trim();
}

// 聊天台账补录的节流（每 15s 最多一次；读的是插件已落盘的 msg-history，增量很小）
let _lastChatIngest = 0;
function maybeIngestChat(dataRoot, cfg, logger) {
  try {
    const now = Date.now();
    const every = Math.max(3000, Number(cfg?.chatlog?.ingestThrottleMs) || 15000);
    if (now - _lastChatIngest < every) return;
    _lastChatIngest = now;
    const r = ingestChatHistory(dataRoot, cfg?.chatlog || {});
    if (r && r.ok && r.imported > 0) logger?.debug?.(`[chatlog] 补录 ${r.imported} 条`);
  } catch { /* 台账是旁路，失败不影响聊天 */ }
}

/** 纯表情/纯标点/复读/命令 之类不值得记 */
function worthRemembering(text, cfg) {
  const t = String(text || '').trim();
  if (t.length < (cfg.minTextLen || 6)) return false;
  // ★ 2026-10-22 修：实测抓到了 "/bot-restart" —— 斜杠命令不是聊天内容，
  //   进记忆库只会污染召回（问"上次说啥"时可能召回一条命令）。
  if (t.startsWith('/')) return false;
  // 空正文占位（P0-2 引入的）也不该记
  if (/^（只 @ 了你一下/.test(t)) return false;
  // 不含任何文字/数字 = 纯标点或纯表情符号
  if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(t)) return false;
  if (/^\[(图片|语音|视频|表情|文件)[^\]]*\]$/.test(t)) return false;
  if (/^[哈嗯哦啊额唔咦哦嘿呀吧嘛]+$/.test(t)) return false;
  return true;
}

  // ── [qqbot-mod] slow-block 节流（2026-10-28 主人定：长期可能变的块不必每条消息重复）──
// 现状浪费：印象卡/旧识/学/约定/性格观察这些慢变量（分钟~天级才变）以前**每条消息都全文重发**，
// 且历史里永久留存 → N 条消息 N 份，token 线性上涨。
// 改法：按 scope+tag 记住上次注入的内容指纹，**内容没变就不再注入**——历史里上一份还在，
// 模型照样看得见（语义不变）；只有真变了才注入一份新的（新版在后，模型取最新）。
// 快块（[记忆]召回/[状态]/[echo]）是为当前句服务的，保持每条，但连续相同内容也跳过。
const _slowBlockMemo = new Map(); // key: scope+'|'+tag → 上次注入文本
let _lastRoot = __repoRoot() + "/dshqqbot"; // onInbound 每轮刷新，供 blockIfChanged 持久化记账用
// 2026-10-29：召回源判重——key: scope → 上次实际注入的那批记忆源文本指纹。
// 连续同话题时同一批旧记忆不再每条重发（历史里上一份仍在，模型照样看得见）。
const _recallSrcMemo = new Map();
// 2026-10-30 主人拍板「上下间隔不远就不至于每次都发送」：距上次召回注入 <5 分钟的消息
// 直接跳过召回 —— 连续聊天时上一轮的 [记忆] 块还在会话历史里（全量重发模型），模型看得见。
const _recallTimeMemo = new Map(); // scope → 上次实际注入召回块的时间戳

// ── 会话账本纪元（2026-11-08，P1-4）──
// 问题：blockIfChanged 只按 scope|tag 去重；会话轮换/压缩后旧历史被裁掉，慢块指纹却没变
//   ⇒ 新会话里信条/印象/旧识等整套长期上下文不再注入（文档 P1-4）。
// 解决：给账本加"纪元"维度 —— 检测到轮换/压缩时纪元 +1，所有旧账立刻失效，
//   下一条消息强制整套注入一次；纪元本身落 chat_meta，重启后继续沿用 ⇒ 未轮换时仍续用旧账（重启不丢）。
// 为什么不直接用 sessionId：入站 ctx 拿不到 session/event 里的 session.id（只有出站链的 session.header.id），
//   所以改从 ctx.caps.kernel 订阅宿主事件，用"压缩/首次见到新会话"作为轮换信号。
let _blkEpoch = null;
let _blkEpochRoot = '';
const _seenSessions = new Set(); // 已见过的 DSH 会话 id（最多留 40 个）
let _seenSessionsLoaded = false;
let _rotationHookInstalled = false;
const ROTATION_HOOK_KEY = Symbol.for('im-qqbot.memory-block-epoch');

let _bootChecked = false;
/** 每次进程启动一个唯一戳：用来判断"这次是重启后第一次注入" */
const BOOT_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function epochOf(root) {
  const r = String(root || '');
  if (_blkEpoch !== null && _blkEpochRoot === r) return _blkEpoch;
  _blkEpochRoot = r;
  try {
    const n = Number(getChatState(r, 'blk-epoch')?.n);
    _blkEpoch = Number.isFinite(n) && n >= 0 ? n : 0;
  } catch { _blkEpoch = 0; }
  // 2026-11-10 主人实测「重启后印象卡失效」：慢块账本落 chat_meta，重启后照样命中"内容没变→不注入"，
  //   可新进程的会话历史里根本没有那份块 ⇒ 卡片凭空消失。
  //   修法：每个进程启动后把纪元 +1，重启后整套慢块重新注入一次（一次性成本，之后继续按内容去重）。
  if (!_bootChecked) {
    _bootChecked = true;
    try {
      const mark = String(getChatState(r, 'blk-boot')?.id || '');
      if (mark !== BOOT_ID) {
        _blkEpoch += 1;
        _slowBlockMemo.clear();
        _recallSrcMemo.clear();
        _recallTimeMemo.clear();
        try { setChatState(r, 'blk-epoch', { n: _blkEpoch, ts: Date.now() }); } catch { /* 写失败下次再写 */ }
        try { setChatState(r, 'blk-boot', { id: BOOT_ID, ts: Date.now() }); } catch { /* 写失败下次再写 */ }
      }
    } catch { /* 读不到就当首次启动 */ }
  }
  // 已见会话集也持久化：重启后 resume 的旧会话不会被误判成"新轮换"（避免重启整套重发的旧毛病）
  if (!_seenSessionsLoaded) {
    try {
      const ids = getChatState(r, 'blk-seen-sessions')?.ids;
      if (Array.isArray(ids)) {
        for (const x of ids.slice(-40)) {
          const s = String(x || '').trim();
          if (s) _seenSessions.add(s);
        }
      }
    } catch { /* 读不到就当空集 */ }
    _seenSessionsLoaded = true;
  }
  return _blkEpoch;
}

function bumpEpoch(reason) {
  const root = String(_lastRoot || '');
  epochOf(root);
  _blkEpoch += 1;
  // 旧账全部作废：慢块 memo + 召回源/时间闸也一起清（新会话里上一份注入 / 5 分钟闸都不再成立）
  _slowBlockMemo.clear();
  _recallSrcMemo.clear();
  _recallTimeMemo.clear();
  _personaOnce.clear();
  try { setChatState(root, 'blk-epoch', { n: _blkEpoch, ts: Date.now() }); } catch { /* 写失败下次再写 */ }
  try { console.debug?.(`[memory] 账本纪元 → ${_blkEpoch}（${reason}）`); } catch { }
}

function installRotationHook(ctx) {
  if (_rotationHookInstalled) return;
  _rotationHookInstalled = true;
  const kernel = ctx?.caps?.kernel;
  if (!kernel || typeof kernel.on !== 'function') return; // 拿不到遥控器 → 退回旧行为
  // 热重载会重新装载本模块：先 dispose 上一份，避免监听器累积（见 ext-capabilities.d.ts 的"铁律"）
  try { globalThis[ROTATION_HOOK_KEY]?.dispose?.(); } catch { }
  const handler = (session, event) => {
    try {
      epochOf(_lastRoot); // 顺便把已见会话集从 chat_meta 载入
      const type = String(event?.type || '');
      if (type === 'compaction/start') { bumpEpoch('上下文压缩'); return; }
      const sid = String(session?.header?.id || session?.id || '').trim();
      if (!sid || _seenSessions.has(sid)) return;
      _seenSessions.add(sid);
      while (_seenSessions.size > 40) _seenSessions.delete(_seenSessions.values().next().value);
      try { setChatState(_lastRoot, 'blk-seen-sessions', { ids: [..._seenSessions], ts: Date.now() }); } catch { }
      // 首次见到某会话 = 新建 / /bot-new 轮换（重启后 resume 的旧会话已在持久化集合里，不会误判）
      bumpEpoch('新会话');
    } catch { /* 事件回调绝不影响主链 */ }
  };
  try {
    const dispose = kernel.on('session/event', handler);
    globalThis[ROTATION_HOOK_KEY] = { dispose: typeof dispose === 'function' ? dispose : () => { } };
  } catch { /* 订阅失败就退回旧行为 */ }
}

function blockIfChanged(scope, tag, text) {
  const root = _lastRoot;
  const ep = epochOf(root);
  const key = 'e' + ep + '|' + String(scope || '') + '|' + String(tag || '');
  let prev = _slowBlockMemo.get(key);
  // 2026-11-02 主人问「怎么每轮注入这么多」：这份"上次发过什么"的记账原来只在进程内存里，
  //   一重启就全忘 —— 于是重启后头几条消息会把所有慢变量块**整套重发一遍**（一次上千 token）。
  //   现在落 chat_meta（key = blk:e<纪元>:<scope>|<tag>），重启也能续上，只在真的变了才再发。
  if (prev === undefined) {
    try { prev = String(getChatState(root, 'blk:' + key)?.text || ''); } catch { prev = ''; }
  }
  const cur = String(text || '');
  if (cur === prev) return '';            // 内容没变 → 不注入（历史里那份仍可见）
  _slowBlockMemo.set(key, cur);
  try { setChatState(root, 'blk:' + key, { text: cur.slice(0, 1600), ts: Date.now() }); } catch { /* 记账失败不影响注入 */ }
  return cur;
}

/** 撤销某块"已发过"的记账（块因超预算被丢弃时用，让下一条消息还能补发） */
function forgetBlock(scope, tag) {
  const root = _lastRoot;
  const key = 'e' + epochOf(root) + '|' + String(scope || '') + '|' + String(tag || '');
  _slowBlockMemo.delete(key);
  // 印象被丢弃时把"一个会话只强调一次"也一起撤销，否则补发永远不会再来
  if (tag === 'profile' || tag === 'profile-compact') _personaOnce.delete('e' + epochOf(root) + '|' + scope + '|persona');
  try { setChatState(root, 'blk:' + key, { text: '', ts: Date.now() }); } catch { /* 撤销失败下轮重试 */ }
}


export async function onInbound(ctx, next) {
  let cfg;
  try {
    cfg = loadConfig(dataRootOf({})); // 2026-10-29 修：原来这里连续 load 两次（第二次包一层 dataRoot 纯属历史残留），每条消息白读一遍配置文件
  } catch {
    return next(); // 配置都读不了 → 直接放行
  }

  if (cfg.enabled === false) return next();

  const scope = scopeOf(ctx);
  if (!scope) return next();

  const dataRoot = dataRootOf(cfg);
  _lastRoot = dataRoot;               // 供 blockIfChanged 把"已发过什么"落到 chat_meta
  installRotationHook(ctx);           // P1-4：订阅会话轮换/压缩，轮换时账本纪元 +1（只装一次）
  const boundaryAccount = String(ctx?.caps?.appId ?? ctx?.appId ?? ctx?.message?.appId ?? process.env.QQBOT_APP_ID ?? '');
  let recallRestrictions = { restrictedSenders: [], restrictedGroups: [], ok: true };
  try {
    // 生产召回路径接入消息隔离：当前消息受限时不召回/不沉淀；历史命中按受限来源过滤。
    const curClass = classifyMessage({ dataRoot, account: boundaryAccount, platform: 'qq', message: ctx?.message || {} });
    if (curClass.action !== 'normal') return next();
    recallRestrictions = loadMemoryRecallRestrictions({ dataRoot, account: boundaryAccount });
  } catch { /* 规则读取异常：不因记忆过滤失败泄露受限内容，按保守空过滤继续 */ }
  const original = stripMemoryBlock(ctx.text).replace(/\[(?:用户更正|投喂线索|本轮表达)\][\s\S]*?\[\/\1\]/g, '').trim();
  if (!original) return next();

  // ── ⓪a 顺手把聊天台账补进 SQLite（幂等、增量；给记忆分身和运维查）──
  maybeIngestChat(dataRoot, cfg, ctx?.logger);

  // ── ⓪ 先把"她自己记下的"（memory 工具写的收件箱）并入本群 ──
  //    工具拿不到当前 scope，所以写公共收件箱；这里在拿到 scope 之后归位。
  //    放在召回之前，这样她刚记的东西下一条消息就能被召回。
  try {
    const merged = await drainInbox(dataRoot, scope, cfg);
    if (merged > 0) ctx?.logger?.debug?.(`[memory] 收件箱并入 ${merged} 条 → ${scope}`);
  } catch (e) {
    ctx?.logger?.debug?.(`[memory] 收件箱并入失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
  }

  // ── ① 先召回（必须早于沉淀：否则会把"当前这句话"当成历史记忆注回去，白烧 token）──
  //   群等级策略：普通群（水群）不召回长期记忆——只看信息本身；特别关心群/私聊才召回。
  const tier = tierOf(dataRoot, scope, cfg.groupTiers);
  // 特别关心的人（2026-10-25 主人要求）：普通群里遇到名单里的 QQ，也按 priority 档走
  //   —— 完整印象卡 + 长期记忆召回/沉淀；名单在浮窗「记忆」→「特别关心（手动添加）」里维护。
  let tierEff = tier;
  try {
    if (tier === 'normal' && isPriorityPerson(dataRoot, ctx?.message?.senderId, cfg.groupTiers)) tierEff = 'priority';
  } catch { /* 名单读不到就按原档 */ }
  const policy = recallPolicyFor(tierEff, cfg.groupTiers, scope, ctx?.caps);
  // ── 2026-11-30 注入开关 + 记忆审查 ──
  //   owner=主人本人（豁免审查）；dumpBlocked=有人在套"把记忆/设定全列出来" → 本轮不注入召回
  const senderIdNow = String(ctx?.message?.senderId || '');
  const isOwner = ownerIds().has(senderIdNow);
  const guardCfg = (cfg.memoryGuard && typeof cfg.memoryGuard === 'object') ? cfg.memoryGuard : {};
  const guardOn = guardCfg.enabled !== false;
  const redactOn = guardOn && !isOwner && guardCfg.redactForNonOwner !== false;
  const dumpBlocked = guardOn && !isOwner && guardCfg.blockDumpRequests !== false && isDumpRequest(original);
  if (dumpBlocked) ctx?.logger?.debug?.('[memory-guard] 识别到倾倒请求，本轮不注入召回');
  let memBlock = '';
  const recallT0 = Date.now();
  let recallRaw = 0;
  let recallKept = 0;
  let recallRewritten = false;
  let recallErr = '';
  if (policy.recall && injectOn(cfg, 'memory') && !dumpBlocked) {
  try {
    // ── ⓪b 短句闸（2026-10-29 token 调度）──
    //   「哈哈」「嗯嗯」「6」这类几乎没有语义的电荷，拿去跑向量召回只会捞回噪声，
    //   召回块还可能把不相关的旧事注进上下文 → 主模型多读一段废话。
    //   有效字符 <4 直接跳过召回（沉淀另有 worthRemembering 把关，不受影响）。
    const coreLen = normText(original).length;
    if (coreLen >= 4) {
    // ── ⓪c 时间闸（2026-10-30）：距上次召回注入 <5 分钟 → 跳过检索（历史里仍可见）
    //   deltaOnly=false 时退回旧行为（每条都查），供人按需关掉省 token 的增量策略。
    const deltaOnly = injectOn(cfg, 'deltaOnly');
    const _recent = deltaOnly && (Date.now() - Number(_recallTimeMemo.get(scope) || 0) < 5 * 60 * 1000);
    const hits = _recent ? [] : await recallUnion(dataRoot, scope, original, cfg);
    recallRaw = Array.isArray(hits) ? hits.length : 0;
    // ★ 自匹配过滤：库里存着"这句话本身"时（上一轮沉淀的），cos 常是 0.93~0.97，
    //   低于 0.98 的老阈值会漏过去，于是每轮把用户刚说的话再注回去一次 —— 纯浪费 token。
    //   这里按**文本**判重，比按余弦稳：只要召回条目的正文等于/包含当前这句就丢掉。
    const qNorm = normText(original);
    const seenHit = new Set();
    const kept = (Array.isArray(hits) ? hits : []).filter((h) => {
      if (!isMemoryRecallable(h, { restrictedSenders: recallRestrictions.restrictedSenders, restrictedGroups: recallRestrictions.restrictedGroups })) return false;
      if (/^\s*\[微信\]/.test(h?.text)) return false;
      const t = normText(h && h.text);
      if (!t) return false;
      if (t === qNorm) return false;
      // 当前这句被完整包含在记忆里（比如记忆是"甲：乙"的长句）也算自匹配
      if (t.length > qNorm.length && t.includes(qNorm) && qNorm.length >= 8) return false;
      // 库里历史重复（去重上线前写进去的）也不要重复占额度
      if (seenHit.has(t)) return false;
      seenHit.add(t);
      return true;
    });
    // [mmtr 2026-10-27] 防自增强：刚被用过的记忆本轮降权 + 记使用日志（重要性不受检索影响）
    try { applyRecallGuard(dataRoot, scope, kept); } catch { /* 护栏失败不影响召回 */ }
    // 2026-11-30 记忆审查：非主人只遮蔽敏感字段（手机号/证件/地址/账号），不整条丢弃
    const guarded = redactOn ? kept.map((h) => (h && h.text ? { ...h, text: redactSensitive(h.text) } : h)) : kept;
    memBlock = formatRecallBlock(guarded, cfg);
    recallKept = kept.length;
    // ★ 同源去重（2026-10-29 token 调度）：连着聊同一话题时，每条的召回命中常常是
    //   同一批旧记忆（top hit 不变），只是 LLM 改写出的句子措辞不同 →
    //   以前按改写后文本判重拦不住，等于同一份记忆每条消息重发一遍。
    //   改成按**召回源文本**判重：这一批和上一条注入过的完全一样 → 不再注入
    //   （历史里上一份还在，模型照样看得见）。有新记忆进来才注入增量。
    const srcKey = kept.map((h) => normText(h.text)).sort().join('|');
    const prevSrc = _recallSrcMemo.get(scope) || '';
    if (deltaOnly && srcKey && srcKey === prevSrc) {
      memBlock = '';
      ctx?.logger?.debug?.('[memory] 召回源与上一条相同，跳过注入（历史里仍有）');
    } else if (srcKey) {
      _recallSrcMemo.set(scope, srcKey);
    }
    if (memBlock) {
      ctx?.logger?.debug?.(`[memory] 召回 ${kept.length} 条 (${kept.map((h) => h.cos.toFixed(2)).join(',')})`);
      _recallTimeMemo.set(scope, Date.now());   // 时间闸：只记真实注入
    }
    // ── ①a2 本地小模型"过一遍"（用户 2026-10-23 提的方案）──
    //   · 2 条以上才值得过一次模型（1 条时原文更准）；块本身已经很短（<100 字）
    //     也没必要过模型——省一次本地调用，延迟立省 0.5~1.5s；
    //   · 成功 → 压成一句第一人称回忆（4 条 160 字 → 1 句 ~30 字），还顺便丢掉噪声；
    //   · 失败/超时/模型离线 → 保留原来的编号列表（永不因此丢记忆、更不卡回复）。
    if (memBlock && kept.length >= 2 && memBlock.length >= 100) {
      try {
        const lr = await rewriteRecall(kept, original, cfg, { dataRoot });
        if (lr && lr.ok && lr.text) {
          memBlock = '\n[记忆]' + lr.text + '[/记忆]';
          recallRewritten = true;
          ctx?.logger?.info?.(`[memory] 本地模型改写 ${kept.length} 条 → ${lr.text.length} 字(${lr.ms}ms): ${lr.text}`);
        } else {
          ctx?.logger?.debug?.(`[memory] 保留编号列表(${(lr && lr.reason) || '?'}${lr && lr.ms ? ' ' + lr.ms + 'ms' : ''})`);
        }
      } catch (e) {
        ctx?.logger?.debug?.(`[memory] 改写异常(已忽略): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    } // ── 短句闸结束（coreLen >= 4 才走召回）
  } catch (e) {
    recallErr = e instanceof Error ? e.message : String(e);
    ctx?.logger?.debug?.(`[memory] 召回失败(已忽略): ${recallErr}`);
  }
  }
  // [记忆] 召回结果连续相同（连着聊同一话题）也不再重复注入——历史里那份还在
  memBlock = injectOn(cfg, 'deltaOnly') ? blockIfChanged(scope, 'mem', memBlock) : memBlock;
  // 轨迹只记摘要（不存全文），给浮窗看"这条消息到底有没有查库、查到几条"
  try {
    traceMemory(dataRoot, {
      kind: 'recall', scope, query: original.replace(/<@[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 50),
      raw: recallRaw, hits: recallKept, rewritten: recallRewritten,
      ok: !recallErr, error: recallErr, ms: Date.now() - recallT0,
    });
  } catch { /* ignore */ }


  // ── ①b 世界书：命中关键词才带 1~2 条设定（Neuro 式，设定不进常驻 prompt）──
  //   slow-block：同一关键词组合连续命中时不再重复注入
  let loreBlock = '';
  if (injectOn(cfg, 'worldbook')) {
  try {
    const l = loreFor(dataRoot, original, cfg.lore || {});
    loreBlock = blockIfChanged(scope, 'lore', l.block);
    if (l.block && loreBlock) ctx?.logger?.debug?.(`[lore] 注入 ${l.hits.map((h) => h.id).join(',')}`);
    else if (l.block) ctx?.logger?.debug?.(`[lore] 命中但与上次相同，跳过`);
  } catch (e) {
    ctx?.logger?.debug?.(`[lore] 注入失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
  }
  }

  // ── ①c 反重复：把她刚说过的几句附在后面（AI 味最大来源就是重复同一个句式/口头禅）──
  let echoBlock = '';
  if (injectOn(cfg, 'echo')) {
  try {
    const ec = formatEchoBlock(dataRoot, scope, cfg.echo || {});
    echoBlock = ec.block;
    if (echoBlock) ctx?.logger?.debug?.(`[echo] 反重复 ${ec.lines.length} 句`);
  } catch (e) {
    ctx?.logger?.debug?.(`[echo] 反重复生成失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
  }
  }

  // ── ①d 印象 + 熟识度（个人层：跨群统一；稳定模式，保云端缓存）──
  //   特别关心群/私聊：完整卡；普通群：只给「名字 · 等级」极简认人块（不认识的人一个字都不多花）。
  const profileScope = scope.startsWith('group:') ? scope + '|' + senderIdNow : scope;
  let profileBlock = '';
  if (injectOn(cfg, 'persona')) {
  try {
    const who = {
      senderId: String(ctx?.message?.senderId || ''),
      senderName: String(ctx?.message?.senderName || ''),
    };
    const profileCfg = { ...(cfg.profile || {}), ...(cfg.bond || {}) };
    // 2026-11-30：personaOnce（默认开）——一个会话里性格/印象只强调一次；
    //   之后内容再变也不重发（新会话/压缩后纪元 +1 自动重置）。
    const onceKey = 'e' + epochOf(dataRoot) + '|' + profileScope + '|persona';
    const personaDone = injectOn(cfg, 'personaOnce') && _personaOnce.has(onceKey);
    if (policy.profile === 'full') {
      profileBlock = familiarityBlockFor(dataRoot, scope, who, profileCfg);
      // [性格观察]（2026-10-26）：belief 层的性格倾向终于被模型看到（此前只存不消费）
      try {
        const tb = traitBlockFor(dataRoot, who.senderId);
        if (tb) profileBlock += tb;
      } catch { /* 性格观察失败不影响印象块 */ }
      // [成长]（2026-10-26）：她的自我心得（growth:latest，自我反思每天一变的慢变量）——
      // 让"完善自我"这条信条真的有出口：她能看到自己上一次的反思。
      try {
        const gv = getPersonaValue(dataRoot, '__global__', 'growth:latest');
        if (gv && gv.value) profileBlock += '\n[成长]' + String(gv.value).replace(/\s+/g, ' ').trim().slice(0, 90) + '[/成长]';
      } catch { /* 成长块失败不影响印象块 */ }
      if (profileBlock && personaDone) profileBlock = '';
      else {
        // slow-block：印象卡/性格/成长都是慢变量，内容没变就不再每条重发
        profileBlock = blockIfChanged(profileScope, 'profile', profileBlock);
        if (profileBlock) _personaOnce.add(onceKey);
      }
      if (profileBlock) ctx?.logger?.debug?.(`[profile] 已注入完整印象+熟识度 (tier=${tier})`);
    } else if (policy.profile === 'compact') {
      profileBlock = personaDone ? '' : blockIfChanged(profileScope, 'profile-compact', compactBlockFor(dataRoot, scope, who, profileCfg));
      if (profileBlock) _personaOnce.add(onceKey);
      if (profileBlock) ctx?.logger?.debug?.(`[profile] 已注入精简认人块 (tier=${tier})`);
    }
  } catch (e) {
    ctx?.logger?.debug?.(`[profile] 印象块失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
  }
  }

  // ── ①e 状态：本轮/近 30 分钟的当下心情（≤30 字，过期自动不带）──
  //  2026-10-31 主人拍板（信条等没必要反复出现）：状态也是慢变量 —— 心情没变就不重发
  //  （历史里上一份还在）；变了/过期才注一份新的。
  let moodBlock = '';
  if (injectOn(cfg, 'mood')) {
  try {
    moodBlock = blockIfChanged(scope, 'mood', moodBlockFor(dataRoot, scope, cfg.mood || {}));
    if (moodBlock) ctx?.logger?.debug?.('[mood] 已注入状态');
  } catch (e) {
    ctx?.logger?.debug?.(`[mood] 状态失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
  }
  }

  // ── ①f 情绪回响（2026-10-29 参考 Companion-AI-Memory 的主动回忆机制）──
  //   不是被动等 TA 问「怎么了」，而是：检测到情绪词 → 去记忆库翻「上次因为什么」
  //   → 把那个旧事带进上下文，让她能像熟人一样具体地接（「是又加班了吗？」）。
  //   隐私分层沿用：只在当前 scope 的记忆库内翻（不跨人聚合）；仅 full 权限场景；
  //   每 scope 30 分钟最多一次；至少半小时前的旧事才算「回忆」（刚说的不算）。
  let moodEchoBlock = '';
  if (policy.profile === 'full' && cfg.moodEcho !== false && injectOn(cfg, 'moodEcho')) {
    try {
      const MOOD_WORDS = ['累', '倦', '疲惫', '加班', '熬夜', '压力大', '崩了', '破防', 'emo',
        '难过', '伤心', '委屈', '烦', '生气', '焦虑', '孤独', '寂寞',
        '开心', '高兴', '兴奋', '乐死', '爽', '感动', '幸福'];
      const hitWord = MOOD_WORDS.find((w) => original.includes(w));
      // 2026-10-29 修：状态键原来用全局 'mood-echo'，注释写的是「每 scope 30 分钟一次」，
      //   实际 A 群触发后 B 群 30 分钟内被无辜连坐。改成按 scope 记账，与注释语义一致。
      const meState = getChatState(dataRoot, 'mood-echo:' + scope) || {};
      if (hitWord && Date.now() - (Number(meState.ts) || 0) > 30 * 60 * 1000) {
        setChatState(dataRoot, 'mood-echo:' + scope, { ts: Date.now() });
        const hits = await recall(dataRoot, scope, hitWord + ' ' + original.slice(0, 40), cfg);
        const older = (hits || []).filter((h) => !/^\s*\[微信\]/.test(h?.text) && Date.now() - Number(h.ts || 0) > 30 * 60 * 1000);
        if (older.length) {
          const h = older[0];
          const agoH = Math.floor((Date.now() - Number(h.ts)) / 3600000);
          const when = agoH >= 24 ? Math.floor(agoH / 24) + ' 天前' : (agoH >= 1 ? agoH + ' 小时前' : '刚才不久');
          moodEchoBlock = `\n[情绪回响]TA 情绪「${hitWord}」；你记得 ${when} 也有过——「${String(h.text).replace(/\s+/g, ' ').slice(0, 45)}」。顺着旧事关心，别干巴巴问「怎么了」。[/情绪回响]`;
          ctx?.logger?.debug?.(`[mood-echo] 情绪回响已注入（词=${hitWord}，旧事=${when}）`);
        }
      }
    } catch (e) {
      ctx?.logger?.debug?.(`[mood-echo] 情绪回响失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── ①d2 旧识：这个人的历史聊天记录导入后留下的画像 ──
  //   数据隔离：只读 senderId 自己那一个 scope（person:qq:<号>），不跨人聚合。
  //   可见性：只有拿到了"完整印象"权限的场景（特别关心群/私聊）才带；
  //   普通群连"认识这个人"都不展开，更不能把他在别处说过的话搬过来。
  let pastBlock = '';
  if (policy.profile === 'full' && cfg.pastProfile !== false && injectOn(cfg, 'pastProfile')) {
    try {
      const sid = String(ctx?.message?.senderId || '').trim();
      const p = sid ? personProfile(dataRoot, sid) : null;
      if (p && p.ok && p.impression) {
        // 画像本身已经是一句统计结论（≤120 字），这里只做截断，不改写语义
        const line = p.impression.replace(/\s+/g, ' ').slice(0, 120);
        // slow-block：旧识画像也是慢变量，没变不重发
        pastBlock = blockIfChanged(scope, 'past', `\n[旧识]${line}[/旧识]`);
        if (pastBlock) ctx?.logger?.debug?.(`[past] 已注入旧识画像 (${p.say} 条)`);
      }
    } catch (e) {
      ctx?.logger?.debug?.(`[past] 旧识画像失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── ①d3 学来的说话习惯：她观察群里怎么说话，只学表达方式（≤90 字）──
  let styleBlock = '';
  if (cfg.imitate?.inject !== false && injectOn(cfg, 'style')) {
    try {
      const st = currentStyle(dataRoot);
      if (st) styleBlock = blockIfChanged(scope, 'style', `\n[学]${String(st).slice(0, 90)}[/学]`); // slow-block
    } catch { /* 学不到就算了 */ }
  }

  // ── ①d4 手痒提醒：她几乎从不发表情包（2026-10-27 主人点名）──
  //   不是命令，只是"手边有图"的轻推：距上次发图 ≥ 30 分钟才出现，且最多每 30 分钟一次，
  //   免得每轮都催（催多了反而机械）。
  let stickerBlock = '';
  try {
    if (cfg.stickerNudge !== false && policy.capture && injectOn(cfg, 'sticker')) {
      const st = getChatState(dataRoot, 'sticker:last') || {};
      const lastTs = Number(st.ts) || 0;
      const gap = Date.now() - lastTs;
      const nudge = getChatState(dataRoot, 'sticker:nudge') || {};
      if (gap > 30 * 60 * 1000 && Date.now() - (Number(nudge.ts) || 0) > 30 * 60 * 1000) {
        stickerBlock = '\n[手边]表情包：sticker_auto 搜；兴头配一张，正事/难过不发。[/手边]';
        setChatState(dataRoot, 'sticker:nudge', { ts: Date.now() });
      }
    }
  } catch { /* 提醒失败不影响对话 */ }

  // ── ①d5 [约定]（2026-10-27 mmtr）：到期的承诺/约定自己浮上来——
  //   事实锁定原文、越接近截止越清晰、超宽限自动 broken 并付关系代价。
  let promiseB = '';
  if (injectOn(cfg, 'promise')) {
    try { promiseB = blockIfChanged(scope, 'promise', promiseBlockFor(dataRoot, scope)); } catch { /* 约定块失败不影响对话 */ } // slow-block
  }

  // 所有块合并成一次 rewrite（改两次会让中间态被别的扩展看见）
  // [信条]（2026-10-26）：底层刻写常驻块，全静态、跨群不变（prompt 缓存友好）；
  // 放最前——它是主人手笔，LLM 只读不可改，优先级高于一切注入。
  // 2026-10-31 主人拍板（「信条等真的没必要反复出现那么多次」）：信条全静态，
  //   一个 scope 只在内容变化时注入一次（历史里上一份仍在，模型照样看得见），
  //   不再每条消息重发 —— N 条消息 N 份信条的 token 线性浪费到此为止。
  const bedrock = injectOn(cfg, 'bedrock') ? blockIfChanged(scope, 'bedrock', bedrockBlock(dataRoot)) : '';
  const identityHint = injectOn(cfg, 'bedrock') ? blockIfChanged(scope, 'identityHint',
    '[关系]身份只采信当事人明确自述。爸妈等称呼可照用，不据此推断两人关系或权限。不撮合、不代人表态、不替别人安排照护。[/关系]') : '';
  // ── 注入总预算（2026-11-02）：块越加越多，一条消息能带两三千字 —— 而且这些字会**永久留在对话历史里**，
  //    每轮都在为它们付钱（复利）。所以给总长设硬上限，按优先级装，装不下的直接这轮不带（下轮内容变了还会来）。
  const INJECT_BUDGET = Math.max(400, Number(cfg.injectBudgetChars) || 1200);
  // tag → 中文名（dropped 里是中文名，要能反查回慢块 tag 好撤销"已发过"记账）
  const parts = [
    ['bedrock', '信条', bedrock], ['identityHint', '身份边界', identityHint],
    ['mem', '记忆', memBlock], ['profile', '印象', profileBlock], ['promise', '约定', promiseB],
    ['mood', '状态', moodBlock], ['lore', '世界书', loreBlock], ['past', '旧识', pastBlock],
    ['echo', '反重复', echoBlock], ['style', '说话习惯', styleBlock], ['sticker', '表情包', stickerBlock], ['moodEcho', '情绪回响', moodEchoBlock],
  ];
  // 打包规则与微信侧共用 lib/context-budget.mjs（同一套「超预算整块丢弃 + 记 dropped」语义）
  const packed = packByBudget(parts.map((p) => [p[1], p[2]]), INJECT_BUDGET, 400);
  const extra = joinKept(packed.kept);
  const dropped = packed.dropped;
  // ★ 2026-11-30 一次性注入的漏洞修复：blockIfChanged 在打包前就记了"已发过"，
  //   若这一块因超预算被丢掉，本会话就再也不会补发（新会话首次全量注入会缺块）。
  //   这里按 dropped 反查 tag，撤销记账 → 下一条消息还会再来。
  if (dropped.length) {
    for (const p of parts) {
      if (!dropped.includes(p[1])) continue;
      try {
        if (p[0] === 'profile') forgetBlock(profileScope, policy.profile === 'compact' ? 'profile-compact' : 'profile');
        else forgetBlock(scope, p[0]);
      } catch { /* 撤销失败不影响本轮 */ }
    }
  }
  if (dropped.length) ctx?.logger?.debug?.(`[budget] 注入超 ${INJECT_BUDGET} 字，本轮不带：${dropped.join('、')}`);
  if (extra) meterInject(dataRoot, scope, extra.length, dropped);
  if (extra && typeof ctx.rewrite === 'function') {
    // 2026-11-11：稳定块（信条/设定/印象…）置顶，易变块（记忆/状态/世界书…）垫底。
    //   旧写法 ctx.text + extra 会把 [信条] 塞到 [消息号] 后面（主人实测的 bug）。
    ctx.rewrite({ text: mergeStableFirst(ctx.text, extra) });
  }
  // ── ② 再沉淀（用"原文本"，不含刚注入的记忆块）──
  //   普通群不沉淀长期记忆：水群只看信息本身，不把闲聊塞进向量库（省本地算力）
  if (policy.capture && cfg.capture !== false && worthRemembering(original, cfg)) {
    try {
      await remember(dataRoot, scope, {
        text: original.slice(0, 200),
        kind: 'event',
        // subj 只写"人名"：以前兜底写 senderId，库里就多出 82 条主体是 32 位 openid 的记忆，
        // 面板按主体统计时看起来像"记到别人名下"。拿不到真名就留空（空比错好）。
        subj: subjOfMessage(ctx?.message),
        // 溯源：记住这句话是从哪条原始消息来的（不同宿主字段名不一样，挨个兜）
        srcMsgId: msgIdOf(ctx?.message),
      }, cfg);
    } catch (e) {
      ctx?.logger?.debug?.(`[memory] 沉淀失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── ③ 中层记忆：攒够 digestEvery 条就压一次"前情摘要"（零 token，抽取式）──
  //    只做增量判断（shouldDigest 很便宜），真正压缩才扫库；绝不删原记忆。
  if (policy.digest) {
    try {
      if (shouldDigest(dataRoot, scope, cfg)) {
        const d = digestScope(dataRoot, scope, cfg);
        if (d.ok) ctx?.logger?.info?.(`[memory] 中层摘要已生成: 覆盖 ${d.covered} 条 → ${d.text.slice(0, 40)}…`);
      }
    } catch (e) {
      ctx?.logger?.debug?.(`[memory] 摘要失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return next();
}

/** 测试钩子：清空召回节流备忘（时间闸/判重/慢块），闭环测试里背靠背两条消息也要能召回 */
export function _testResetRecallMemo() {
  _slowBlockMemo.clear();
  _recallSrcMemo.clear();
  _recallTimeMemo.clear();
  _personaOnce.clear();
}

/** 调试用：让她能通过日志看到记忆库状态 */
export function dumpStats(ctx) {
  try {
    const cfg = loadConfig(dataRootOf({}));
    return stats(dataRootOf(cfg), scopeOf(ctx) || 'unknown', cfg);
  } catch { return null; }
}
