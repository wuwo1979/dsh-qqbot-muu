/**
 * ab-understand.mjs — 先判断对方在表达什么，再决定怎么接（只在该判断时注入一句提示）
 *
 * 真机问题（2026-11-07）：群友发“难绷 / 好玩”是在分享、觉得好笑，她当成对自己的评价，
 * 反讽回去，观感很差。根因不是 prompt 不够长，而是上下文里没有“这句话是什么意图”。
 *
 * 做法：本地正则识别意图（分享/吐槽/自嘲/求安慰/求评价/卡片/图视频/纯笑），命中才追加 ≤30 字的
 * [听懂] 提示；不命中就一个字不加（普通聊天零额外 token）。提示块会被 aa / chatlog 的清洗逻辑剥掉，
 * 不会被当成用户原话再次沉淀。
 *
 * 2026-12-13 扩了一类（主人在群里提的）：QQ 小程序 / B 站视频分享卡片是「聚众玩梗」场景，
 *   1) 卡片摘要里混着 source_logo / preview 长 URL，模型容易复述摘要或念链接 → 单列 cardShare 并摘掉噪音行；
 *   2) 整张梗图 / 视频 / 表情包也是分享欲，单列 mediaShare（先看图接一句，别问要不要帮忙）；
 *   3) 整句只有「哈哈哈哈 / 草 / 6」时是起哄，单列 laugh（跟着乐一句，别讲道理）。
 *
 * 排序：文件名 ab- 排在 aa-memory-recall 之后、ac-image-see 之前：
 *   · 在 aa 之后 → 提示不会进入记忆沉淀的原文；
 *   · 在 ac 之前 → 图片描述追加在最后，不冲突。
 */
import { normalizeTypeTags } from '../lib/placeholder-text.mjs';

export const name = 'ab-understand';

// 2026-11-07 二轮：从“分享/自嘲/难受”扩到五类，覆盖吐槽与求评价。
// 关键：分享/自嘲这两类一律禁止反向嘲讽、反问、抬杠（真机最伤观感的错误）。
const SHARE_RE = /(难绷|绷不住|好玩|好笑|笑死|太好笑|笑不活|离谱|绝了|太强|牛啊|可爱|好看|快看|你看这个|分享|安利|哈哈哈|哈哈|爱了)/;
const MOCK_RE = /(吐槽|无语|吐了|什么鬼|服了|逆天|抽象|下头|气死|恶心|有病|傻逼|脑残|智障)/;
const SELF_DEP_RE = /(我(?:太|好|真|又|怎么这么|是不是)?(?:菜|蠢|笨|废|不行|弱|废物|垃圾)|我是(?:不是)?傻子|我服了我自己)/;
const COMFORT_RE = /(求安慰|抱抱|陪我|安慰我|哄我|开导|鼓励|撑不住|emoji|emo|难受|烦死|好烦|累死|好累|太累|累了|崩溃|委屈|难过|焦虑|生气|想哭|不想活|心累|失眠|压力大)/;
const ASK_EVAL_RE = /(你觉得|你看呢|怎么样|好看吗|好听吗|厉害吗|牛不牛|靠谱吗|要不要|该不该|行不行|给我(?:点|个)?(?:建议|评价)|我这样)/;
// 2026-12-13：有人替别人疼/心疼别人（“听着都替她疼”）——这不是求助，是护人。
// 这时模型去“接鞭子梗”会变成补刀，必须单列一类，排在 comfort 前。
const SYMPATHY_RE = /(替(?:她|他|你|人|谁)(?:疼|难受|不值)|听着都(?:疼|难受)|看着都(?:疼|难受)|心疼(?:她|他|你|人)|好心疼)/;
// 2026-12-13 主人：QQ 小程序/B 站分享卡片（ark/json）是「聚众玩梗」场景，光按分享类处理还不够——
//   卡片摘要里混着 source_logo / preview 长 URL，模型容易复述摘要或念链接。
//   这里单列一类，并顺手把这两行噪音从上下文里摘掉（正文里的标题/摘要保留）。
const CARD_MSG_RE = /\[卡片消息\]|source_logo:\s|preview:\s|qq\.ugcimg\.cn/i;
const CARD_SHARE_RE = /(小程序|哔哩哔哩|bilibili|b23\.tv|分享|视频)/i;

// 2026-12-13：分享卡片 / 媒体 / 纯笑三类。
// CARD_MSG_RE 认平台给卡片打的形状（[卡片消息] / source_logo: / preview: / qq.ugcimg.cn），
//   CARD_SHARE_RE 再确认它确实是“分享内容”（小程序/视频/分享），避免把普通长文误判成卡片。
const LAUGH_RE = /(哈{2,}|笑死|笑不活|绷不住|难绷|蚌埠住了?|乐死|太草|草了|笑哭|lol|hhh|233+)/i;
const ECHO_ONLY_RE = /^(?:[\s!！?？~～。，,、]*(?:哈+|草+|乐+|6+|233+|awsl|yyds|难绷|绷不住了?|笑死|笑死我了|啊这|好家伙|离谱|绝了|典|好好好|确实|是我)[\s!！?？~～。，,、]*)+$/iu;
const SHARE_INVITE_RE = /(你看|看看这个|快看|看这个|给你看|这个视频|这个图|这张图|分享|安利|快看我)/;
// 带图/视频但明显是“要她干活/排错”的，别当分享哄（会答非所问）
const TASK_RE = /(怎么|如何|帮我|解决|报错|错误|失败|画|写|翻译|查|搜|修|改|部署|安装|配置|这是什么|这是啥|是什么|哪[里个])/;

const HINTS = {
  share: '他在分享，先共鸣；别反讽、别抬杠。',
  cardShare: '他分享了视频/小程序卡片，接着内容聊或玩梗；别念链接、别复述摘要。',
  mediaShare: '他发了图/视频/表情包（多半是分享）：先看内容接一句；别问要不要帮忙、别逐条点评。',
  laugh: '他在笑/起哄：跟着乐一句就收；别讲道理、别解释梗。',
  sympathy: '他在心疼别人：先护住，别怼他、别拿这事开玩笑。',
  mock: '他在吐槽，顺着骂两句；别教育他。',
  selfDep: '他在自嘲，别接成评价你；别补刀。',
  comfort: '他在难受，先陪着；别建议、别发图、别玩梗。',
  askEval: '他在问你看法，先给态度再给理由。',
  quote: '他在接上一句，顺着说。',
};

/** 去掉已注入块（含上一轮的 [听懂]），只看用户真正说的话 */
export function coreTextOf(ctx) {
  let t = String(ctx?.message?.content ?? ctx?.text ?? '');
  t = t
    .replace(/\n?\[听懂\][\s\S]*?\[\/听懂\]\n?/g, '\n')
    .replace(/\n?\[接梗\][\s\S]*?\[\/接梗\]\n?/g, '\n')
    .replace(/\n?\[记忆\][\s\S]*?\[\/记忆\]\n?/g, '\n')
    .replace(/\n?\[设定\][\s\S]*?\[\/设定\]\n?/g, '\n')
    .replace(/\n?\[印象\][\s\S]*?\[\/印象\]\n?/g, '\n')
    .replace(/\n?\[状态\][\s\S]*?\[\/状态\]\n?/g, '\n')
    .replace(/\n?\[看见\][\s\S]*?\[\/看见\]\n?/g, '\n')
    .replace(/\n?\[手边\][^\n]*/g, '\n')
    .replace(/<@[^>]*>/g, '');
  try { t = normalizeTypeTags(t); } catch { /* 忽略 */ }
  return t.replace(/[\s\u3000]+/g, ' ').trim();
}

/** 附件类型（card 不算附件，单独由正文判定） */
function mediaKindOf(ctx) {
  const atts = Array.isArray(ctx?.message?.attachments) ? ctx.message.attachments : [];
  const kinds = atts.map((a) => String(a?.content_type ?? a?.contentType ?? a?.type ?? '').toLowerCase());
  if (kinds.some((k) => /video/.test(k))) return 'video';
  if (kinds.some((k) => /image/.test(k))) return 'image';
  if (kinds.some((k) => /voice|audio|silk|record/.test(k))) return 'voice';
  if (kinds.some((k) => /file|application|zip|octet/.test(k))) return '';
  const t = String(ctx?.message?.content ?? '');
  if (/\[视频/.test(t)) return 'video';
  if (/\[图片/.test(t)) return 'image';
  if (/\[表情/.test(t)) return 'sticker';
  return '';
}

/** 返回 { kind, hint } 或 null（纯函数，便于测试） */
export function intentOf(ctx) {
  const text = coreTextOf(ctx);
  const kind = mediaKindOf(ctx);
  if (!text && !kind) return null;
  // 优先级：自嘲 > 求安慰 > 求评价 > 吐槽 > 卡片 > 媒体/纯笑 > 分享
  // （越具体的情绪越先判，避免「分享」盖过求助；纯笑要排在分享前，否则“哈哈哈哈”会被当分享）
  if (text && SELF_DEP_RE.test(text)) return { kind: 'selfDep', hint: HINTS.selfDep };
  if (text && SYMPATHY_RE.test(text)) return { kind: 'sympathy', hint: HINTS.sympathy };
  if (text && COMFORT_RE.test(text)) return { kind: 'comfort', hint: HINTS.comfort };
  if (text && ASK_EVAL_RE.test(text)) return { kind: 'askEval', hint: HINTS.askEval };
  if (text && MOCK_RE.test(text)) return { kind: 'mock', hint: HINTS.mock };
  if (CARD_MSG_RE.test(text) && CARD_SHARE_RE.test(text)) return { kind: 'cardShare', hint: HINTS.cardShare };
  if (kind === 'sticker') return { kind: 'mediaShare', hint: HINTS.mediaShare };
  if ((kind === 'image' || kind === 'video') && text.length <= 40 && !TASK_RE.test(text)) {
    return { kind: 'mediaShare', hint: HINTS.mediaShare };
  }
  if (text && text.length <= 24 && (isEchoOnly(text) || (LAUGH_RE.test(text) && text.replace(LAUGH_RE, '').trim().length <= 4))) {
    return { kind: 'laugh', hint: HINTS.laugh };
  }
  if (text && SHARE_RE.test(text)) return { kind: 'share', hint: HINTS.share };
  if (text && SHARE_INVITE_RE.test(text)) return { kind: 'share', hint: HINTS.share };
  let quoted = '';
  try {
    const q = ctx?.state?.quote;
    if (q && typeof q === 'object') quoted = String(q.text || q.content || '');
  } catch { quoted = ''; }
  if (quoted && text.length <= 12) return { kind: 'quote', hint: HINTS.quote };
  return null;
}

/** 纯复读/纯情绪（整句只有哈哈哈/草/6/难绷，没有实际内容） */
export function isEchoOnly(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 24) return false;
  return ECHO_ONLY_RE.test(s);
}

/** 卡片摘要里的 source_logo / preview 长 URL 是噪音，摘掉（保留 摘要/source/title） */
export function stripCardNoise(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/^\s*(?:source_logo|preview):/i.test(line))
    .join('\n');
}

/** 同一 scope 同一类提示 3 分钟内不重复注（防止连着几轮刷同一句） */
const _lastHint = new Map();
function scopeOf(ctx) {
  const m = ctx?.message || {};
  return m.groupOpenid ? 'group:' + m.groupOpenid : (m.senderId ? 'c2c:' + m.senderId : 'default');
}

export async function onInbound(ctx, next) {
  try {
    const hit = intentOf(ctx);
    if (hit && typeof ctx.rewrite === 'function') {
      const scope = scopeOf(ctx);
      const prev = _lastHint.get(scope);
      const now = Date.now();
      if (!(prev && prev.kind === hit.kind && now - prev.ts < 3 * 60 * 1000)) {
        _lastHint.set(scope, { kind: hit.kind, ts: now });
        const rawBase = String(ctx?.text == null ? '' : ctx.text);
        const base = CARD_MSG_RE.test(rawBase) ? stripCardNoise(rawBase) : rawBase;
        ctx.rewrite({ text: `${base}\n[听懂]${hit.hint}[/听懂]` });
      }
    }
  } catch (e) {
    ctx?.logger?.debug?.(`[understand] 失败(已忽略): ${e?.message || e}`);
  }
  return next();
}
