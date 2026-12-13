/**
 * outbound/aa-sanitize.mjs — 出站第一道闸：把不该让群友看到的东西剥掉
 *
 * 真机踩到的（2026-10-31 主人贴实锤）：她把**整段注入回显**原样发了出来 ——
 *   「[消息号: 11018] …好。[信条]…[/信条][状态]…[/状态][别重复]刚说过：…」
 * 旧清单只盖了 6 种块，[信条]/[消息号]/[旧识]/[成长]/[性格观察]/[情绪回响]/[约定]/[手边]
 * 全部漏网。v2（2026-10-31）：块清单与入站 stripMemoryBlock 对齐 + 三道兜底：
 *   ① 成对块（[x]…[/x]）逐个剥；
 *   ② 单行块（[别重复]/[手边]/[消息号: N]）整行剥；
 *   ③ 截断回显兜底：剥完还残留开块标记（后面没有闭块，模型回显常被截断）→ 从标记剥到结尾。
 * 文件名 aa- 开头 = 出站链里排最前，先洗干净再让别的扩展改写。
 */
import { createHash } from 'node:crypto';
import { getChatState, setChatState } from '../lib/chatlog-db.mjs';
import { scopeOfTarget } from '../lib/scope-util.mjs';

export const name = 'sanitize-out';

// 成对块：与 inbound/aa-memory-recall.mjs stripMemoryBlock 同一清单（两处增删要同步）
const PAIRED = [
  '记忆', '信条', '设定', '印象', '旧识', '性格观察', '成长',
  '关系', '状态', 'B站', '学', '情绪回响', '约定', '听懂',
];
// 单行块：没有闭标记，一行就是一块
const LINE_TAGS = ['别重复', '手边'];

const PATTERNS = [
  // ① 成对注入块
  ...PAIRED.map((t) => [new RegExp(`\\[${t}\\][\\s\\S]*?\\[/${t}\\]`, 'g'), '']),
  // ② 单行块
  ...LINE_TAGS.map((t) => [new RegExp(`\\n?\\[${t}\\][^\\n]*`, 'g'), '']),
  // [消息号: 11018] 头（入站 msgRef，模型有时会原样念出来）
  [/\[消息号[^\]\n]{0,24}\]\n?/g, ''],
  [/\[消息号(?!\])[^\n]{0,30}\n?/g, ''],
  // QQ 引用标记 `[回复]`：训练语料里自带的（2026-12-04 实测模型会开口就念），纯标记，剥掉留正文
  [/\[回复\]\s*/g, ''],
  // 媒体占位符（[图片]/[表情]…）：真人不会打字打出来，模型念出来只显得像机器
  [/\[(?:图片|视频|语音|文件|表情|动画表情|位置|音乐|表情包|卡片|转发)\]\s*/g, ''],
  // 内部消息号：m01013b / m001f / m01013 这类（真实聊天里不会出现）
  [/\b[mM][0-9a-fA-F]{4,8}\b/g, ''],
  // 形如 #0913a 的裸消息号（[rf:…] 里的不动，因为那是引用语法）
  [/(^|[\s，。！？、])#([0-9a-fA-F]{5})(?=$|[\s，。！？、])/g, '$1'],
  // ③ 截断回显兜底（必须放最后：成对块先剥完，剩下的开标记 = 没有闭块的残段）
  [new RegExp(`\\[(?:${PAIRED.join('|')})\\][\\s\\S]*$`), ''],
  // ④ 工具调用语法泄漏（2026-12-13 实测群里冒出 `</｜｜DSML｜｜ invoke>` 这种）：
  //    模型把工具标签原样写进正文了。凡尖括号里带 DSML 的一律剥掉（半角/全角竖线都算）。
  [/<\/?[^<>]{0,48}?DSML[^<>]{0,48}?>\s*/gi, ''],
  // ⑤ 文明用语兜底（2026-12-13 启星：不要出口就是垃圾话，要做文明的小鱼）：
  //    只拦明确的人身辱骂，把整词抹成「…」；正常口语/口癖不碰（真误伤比漏拦更烦人）。
  [/(?<![a-zA-Z])cnm(?![a-zA-Z])|操你妈|草你妈|你妈逼|你妈死了?|妈了个逼/gi, '…'],
  [/傻逼|煞笔|沙比|傻比|狗东西|贱人|婊子|畜生/g, '…'],
  [/他妈的|妈的智障|去死吧?/g, '…'],
];

// ── 乱码兜底（2026-12-13 主人报「发送消息有错误乱码」）────────────────────
// 三个来源：① 流式切分/上游截断把 emoji 的代理对切成半个（lone surrogate）
//   ② 模型从某些来源抄来的 UTF-8 被按 Latin-1 解过的残串（ä¸­æ–‡ 这种）
//   ③ 中间环节已经替换成 U+FFFD（�）。
// 只做**能确定的修**：替换字符删掉；代理对补齐；mojibake 只有在"还原后中文明显变多、
// 且没引入新的替换字符"时才采用（宁可不修，绝不把正常文本改坏）。
const MOJIBAKE_HINT = /[ÃÂÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßâ€ä¸æ–é€çšä½ï¿½]/;

export function repairMojibake(s) {
  let t = String(s == null ? '' : s);
  // ① 半截代理对：先补成合法串（Node 的 toWellFormed 不可用时手动扫）
  try {
    if (typeof t.toWellFormed === 'function') t = t.toWellFormed();
    else t = t.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g, '');
  } catch { /* ignore */ }
  // ② UTF-8 被当 Latin-1 解出来的残串：还原后中文更多才采纳
  if (MOJIBAKE_HINT.test(t)) {
    try {
      const fixed = Buffer.from(t, 'latin1').toString('utf8');
      const cnBefore = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
      const cnAfter = (fixed.match(/[\u4e00-\u9fa5]/g) || []).length;
      const badBefore = (t.match(/\uFFFD/g) || []).length;
      const badAfter = (fixed.match(/\uFFFD/g) || []).length;
      if (cnAfter > cnBefore && badAfter <= badBefore) t = fixed;
    } catch { /* ignore */ }
  }
  // ③ 确定修不好的替换字符直接去掉（留着只会让群友看见 �）
  t = t.replace(/\uFFFD/g, '');
  return t;
}

export function sanitize(text) {
  let t = String(text == null ? '' : text);
  for (const [re, to] of PATTERNS) t = t.replace(re, to);
  t = repairMojibake(t);
  t = t.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return t;
}

// ── 同文重复发送拦截（2026-10-31 主人反馈「容易把同一消息反复发送」）──
// 短窗口内（120s）与刚发出去的正文完全相同（去标点/空白归一后）→ 消灭这条，不再出站。
// 只拦整句重复： Length≥8 才算（「嗯」「6」这种短句自然重复不拦）；主人让她「再说一遍」
// 时隔得久，不受影响。
const _lastSent = new Map(); // key: target → { norm, h, at }（内存快路径）
const DUP_META_PREFIX = 'dup:'; // chat_meta 键前缀（实际落盘为 state:dup:<target>）
function normForDup(s) {
  return String(s || '').replace(/[\s\u3000]+/g, '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').toLowerCase();
}
function hashOf(norm) {
  try { return createHash('sha1').update(String(norm || '')).digest('hex').slice(0, 16); } catch { return ''; }
}
function dupKeyOf(ctx) {
  try {
    const t = ctx?.target;
    if (t && typeof t === 'object') return String(t.openid || t.id || t.chatId || JSON.stringify(t));
  } catch { /* ignore */ }
  return String(ctx?.target ?? 'unknown');
}
function rootOf(ctx) {
  try { return String(ctx?.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT || ''); } catch { return ''; }
}

// ── 2026-12-13 木囿：犯错后要记得道歉和弥补 ───────────────────────────────
// 出站被清洗/拦截时给模型留一张回执：下一轮入站由 aa-memory-recall 读出并注入
// [提醒]，让她知道"刚才那条没发干净"。标在 chat_meta，按 scope 存（与入站 scope 同格式）。
function markFlub(ctx, reason, orig) {
  try {
    const root = rootOf(ctx);
    const scope = scopeOfTarget(ctx?.target);
    if (!root || !scope) return;
    setChatState(root, 'flub:' + scope, {
      at: Date.now(),
      reason: String(reason || '').slice(0, 40),
      orig: String(orig || '').replace(/\s+/g, ' ').slice(0, 60),
    });
  } catch { /* 标记失败不影响发送 */ }
}
// 读「上次发过什么」：内存优先，未命中再读 chat_meta（重启后继续生效）
function readLast(ctx, key) {
  const mem = _lastSent.get(key);
  if (mem) return mem;
  const root = rootOf(ctx);
  if (!root) return null;
  try {
    const st = getChatState(root, DUP_META_PREFIX + key);
    const at = Number(st?.at);
    const h = String(st?.h || '');
    if (!h || !Number.isFinite(at) || at <= 0) return null;
    return { norm: '', h, at };
  } catch { return null; }
}
// 「发送失败」：删掉内存账并把持久化写空（chatlog-db 没有删除 API）
function forgetLast(ctx, key) {
  try { _lastSent.delete(key); } catch { /* ignore */ }
  const root = rootOf(ctx);
  if (!root) return;
  try { setChatState(root, DUP_META_PREFIX + key, { h: '', at: 0 }); } catch { /* ignore */ }
}

export async function onOutbound(ctx, next) {
  if (!ctx || ctx.phase !== 'send' || ctx.kind !== 'text') return next();
  const before = String(ctx.text || '');
  if (!before) return next();
  let after = sanitize(before);
  if (!after) after = '……';

  const key = dupKeyOf(ctx);
  const norm = normForDup(after);
  const isDupCandidate = Boolean(norm && norm.length >= 8);

  // 同文重复拦截（剥完块再比，免得被剥掉的前后缀造成假差异）
  try {
    if (isDupCandidate) {
      const now = Date.now();
      const last = readLast(ctx, key);
      const same = Boolean(last && (last.norm ? last.norm === norm : last.h === hashOf(norm)));
      if (same && now - last.at < 120_000) {
        try { ctx.logger?.warn?.(`[sanitize] 同文重复发送已拦截（${Math.round((now - last.at) / 1000)}s 前发过同一句）`); } catch {}
        try { ctx.note && ctx.note('sanitize: 拦截同文重复'); } catch {}
        markFlub(ctx, '同文重复被拦下', before);
        ctx.annihilate?.('重复发送拦截');
        return; // 已被消灭，链不必再走
      }
    }
  } catch { /* 判重失败不拦正常发送 */ }

  if (after !== before) {
    try {
      ctx.note && ctx.note('sanitize: 剥掉了内部标记');
    } catch {}
    try {
      markFlub(ctx, '出站清洗剥掉了内容', before);
      ctx.rewrite(after);
    } catch {}
  }

  // 2026-11-08（P1-5）：记账挪到 next() 之后 —— 下游失败时不留"已发过"的假账。
  //   边界：出站链是「发送前改写链」，真正网络发送由 transport 在链后执行，
  //   本闸只能观测「链内抛错 / 明确返回 false」，观察不到 transport 的发送结果。
  let ret;
  try {
    ret = await next();
  } catch (err) {
    if (isDupCandidate) forgetLast(ctx, key); // 失败删除该键，允许立刻重试同句
    throw err;
  }
  if (ret === false) {
    if (isDupCandidate) forgetLast(ctx, key);
    return ret;
  }
  // 记录「已发出去的正文」供下一条判重（内存 + chat_meta：target + hash + 时间，不落正文）
  try {
    if (isDupCandidate) {
      const at = Date.now();
      _lastSent.set(key, { norm, h: hashOf(norm), at });
      const root = rootOf(ctx);
      if (root) setChatState(root, DUP_META_PREFIX + key, { h: hashOf(norm), at });
    }
  } catch { /* 记账失败不影响发送 */ }
  return ret;
}

export default onOutbound;
