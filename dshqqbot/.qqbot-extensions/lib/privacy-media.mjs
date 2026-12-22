/**
 * privacy-media.mjs — 出图 / 媒体的「特别关心」可见性闸门（2026-12-17）
 *
 * 解决的问题：生成出来的图默认会发到当前会话。群里只要有一个普通人，
 * 图就对全群可见；涉及隐私的图（自拍/家人/地址/病历…）不该这样。
 *
 * 规则（与 group-tiers.json 同源，和 README 的 access.care 口径一致）：
 *   · 私密图只允许两类人查看/收到：
 *       1) 主人（config.owners 里的 openid，caps.user.isOwner=true）
 *       2) 「特别关心的人」（<dataRoot>/.qqbot-extensions/data/group-tiers.json 的 priorityPeople）
 *   · 群聊里由特别关心的人要私密图：一律走私聊 c2c 回给本人，绝不发到群里。
 *   · 普通用户要私密图：直接拒绝（不画、不发），没有"先发群里再说"的兜底。
 *   · 私密文件统一放在 <dataRoot>/.qqbot/private/ 下；host 的 sendMedia 咽喉会再拦一次，
 *     就算模型绕过 draw 工具、用 [MEDIA] / qq_send 硬发，也发不到群或非特别关心的私聊。
 *
 * 说明：这里不依赖宿主 / DSH，纯 Node；既给 tools/draw.mjs 用，也给测试用。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const PRIVACY_DEFAULTS = {
  enabled: true,
  /** auto=只把"像隐私"的图当私密；private=全部私密；public=默认公开（仍受关键词兜底） */
  defaultVisibility: 'auto',
  /**
   * 名单里的人和主人要 public 时，命中「自拍/合照」这类真隐私词，还放不放行？
   * false（默认）= 不放行，仍走私聊。名单给的是「能看私密图」的资格，不是「能把私密图公开」。
   * 想让爸爸妈妈连自拍都能自己决定公开，把它改 true。
   */
  allowTrustedPublicSensitive: false,
  /** 命中这些词就按私密处理（可在 draw-config.json 的 privacy.keywords 覆盖） */
  keywords: [
    '自拍', '自拍照', '我的照片', '合照', '全家福', '私密', '隐私', '真人照片', '家庭照', '家里人', '卧室', '浴室',
    '只给我看', '别发群', '不要发群', '私发', '私聊发', '只发给我',
    '身份证', '手机号', '电话', '住址', '地址', '银行卡', '密码', '聊天记录',
    '病历', '体检',
  ],
  /**
   * 弱关键词：**不参与隐私判定**，只是登记一下「这些词从强词表里挪出来了」。
   * 2026-12-19：'妈妈'/'爸爸'/'家人'/'学校' 以前在强词表里，画一句「妈妈辛苦啦」的牌子
   * 都会被判私密，而且非主人永远盖不回来（桌面端调用 actorOpenid 为空 ⇒ isOwner 恒为 false）。
   * 称呼类词本身不是隐私；真要发私密内容，靠的是「自拍/合照/照片」这些强词。
   */
  weakKeywords: ['家人', '爸妈', '爸爸', '妈妈', '孩子', '小朋友', '学校', '家里'],
};

/** 合并 privacy 配置（非法值回落到默认） */
export function privacyConfigOf(cfg) {
  const raw = cfg && typeof cfg === 'object' ? cfg.privacy : null;
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...PRIVACY_DEFAULTS, ...p };
  merged.keywords = Array.isArray(p.keywords)
    ? p.keywords.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [...PRIVACY_DEFAULTS.keywords];
  merged.weakKeywords = Array.isArray(p.weakKeywords)
    ? p.weakKeywords.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [...PRIVACY_DEFAULTS.weakKeywords];
  merged.defaultVisibility = ['auto', 'private', 'public'].includes(merged.defaultVisibility)
    ? merged.defaultVisibility
    : 'auto';
  return merged;
}

/** 私密媒体根：<dataRoot>/.qqbot/private */
export function privacyRootOf(dataRoot) {
  const root = String(dataRoot || '').trim();
  return root ? join(root, '.qqbot', 'private') : '';
}

/** 私密出图目录：<dataRoot>/.qqbot/private/draw/<yyyy-MM>（按月分，便于清理） */
export function privateDrawDirOf(dataRoot, now = new Date()) {
  const root = privacyRootOf(dataRoot);
  if (!root) return '';
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  return join(root, 'draw', ym);
}

/** p 是否在私密媒体根之内（realpath 之前先做字面解析；发送咽喉那边会再 realpath 一次） */
export function isPrivateMediaPath(dataRoot, p) {
  const root = privacyRootOf(dataRoot);
  if (!root || !p) return false;
  try {
    const rel = relative(resolve(root), resolve(String(p)));
    return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
  } catch { return false; }
}

/**
 * 把名单里存的任意写法归一成裸 id。
 * 设置界面写的是 `c2c:<openid>` / `group:<gid>`，手工编辑可能是裸 id，
 * 还可能带空格、全角冒号、@ 前缀、BOM。以前只剥了 group: 前缀，
 * ⇒ 从界面加的特别关心（存成 c2c:xxx）永远匹配不上，静默失效。
 */
export function normalizeId(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  // 去掉 BOM / @ 前缀
  s = s.replace(/^﻿/, '').trim();
  s = s.replace(/^@+/, '').trim();
  // 只剥已知的会话标签前缀（含全角冒号、大小写混写）
  // 注意：别用宽松正则，否则 996A... 这种 id 会被当成前缀吃掉
  s = s.replace(/^(c2c|group|user|private|guild|channel)\s*[:：]\s*/i, '');
  s = s.replace(/^@+/, '').trim();
  return s;
}

/** openid 形态：QQ 的 openid 是 32 位十六进制；也认 28 位以上的长 token */
export function looksLikeOpenid(id) {
  const s = String(id || '');
  if (!s) return false;
  if (/^[0-9A-Fa-f]{32}$/.test(s)) return true;
  return s.length >= 20 && /^[0-9A-Za-z_-]+$/.test(s);
}

/**
 * 读特别关心名单。
 * 返回 { people, groups, invalid }：
 *   people/groups 已归一化，直接可比；
 *   invalid 是"看起来不像 id 的条目"（比如误填的 QQ 号、昵称），用于提示，不参与判定。
 */
export function careListsOf(dataRoot) {
  const root = String(dataRoot || '').trim();
  const out = { people: [], groups: [], invalid: [] };
  if (!root) return out;
  const raw = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);
  try {
    const p = join(root, '.qqbot-extensions', 'data', 'group-tiers.json');
    if (!existsSync(p)) return out;
    const j = JSON.parse(String(readFileSync(p, 'utf8')).replace(/^﻿/, ''));
    const peopleRaw = raw(j?.priorityPeople);
    out.people = peopleRaw.map(normalizeId).filter(Boolean);
    out.groups = raw(j?.priority).map(normalizeId).filter(Boolean);
    // 只做体检提示：格式不像 openid 的条目根本匹配不上，得让人知道
    out.invalid = peopleRaw
      .map((x) => ({ raw: x, id: normalizeId(x) }))
      .filter((x) => x.id && !looksLikeOpenid(x.id));
  } catch { /* 读不到就是空名单 */ }
  return out;
}

/**
 * 从工具/命令的 env 里认出"是谁在要"。三个来源互为兜底：
 *   env.caps.user.openid（命令/会话内工具）→ env.replyTarget / env.caps.peer → env.actorOpenid
 */
export function viewerOf(env, dataRoot) {
  const caps = (env && env.caps) || {};
  const user = caps.user || {};
  const rt = (env && env.replyTarget) || {};
  const peer = caps.peer || {};
  const scope = String(peer.scope || rt.scope || caps.scope || (env && env.scope) || '').trim();
  const peerId = String(peer.peerId || rt.targetId || caps.peerId || (env && env.peerId) || '').trim();
  const openid = String(user.openid || (env && env.actorOpenid) || '').trim();
  const owners = Array.isArray(caps.owners) ? caps.owners.map(String) : [];
  const lists = careListsOf(dataRoot);
  const isOwner = user.isOwner === true || (!!openid && owners.includes(openid));
  const isCare = !!openid && lists.people.includes(openid);
  return {
    openid,
    scope,
    peerId,
    owners,
    isOwner,
    isCare,
    /**
     * 有没有会话上下文（没有 = 本地 web/内部会话，不对外发，不与群友混淆）。
     * 注意：群里 scope='group' 恒有值 ⇒ 群聊里 known 恒 true，**它不代表「认得出是谁」**。
     * 要判断认不认得出人，用 hasIdentity。
     */
    known: !!openid || !!scope,
    /** 认不认得出具体是谁（openid 读到了才算）。私密媒体的投递全靠它。 */
    hasIdentity: !!openid,
    /** 特别关心群（仅用于展示/策略，不代表群里每个人都能看私密图） */
    isPriorityGroup: scope === 'group' && lists.groups.includes(peerId),
  };
}

/** 私密图查看资格：只有主人 + 特别关心的人 */
export function canSeePrivate(viewer) {
  return !!viewer && (viewer.isOwner === true || viewer.isCare === true);
}

export function promptLooksPrivate(prompt, cfg) {
  const text = String(prompt || '');
  if (!text) return false;
  const { keywords } = privacyConfigOf(cfg);
  return keywords.some((k) => k && text.includes(k));
}

/**
 * 判定这一张图是不是私密。
 *
 * 优先级（2026-12-19 重排，名单优先）：
 *   隐私总开关 > 显式 private > 名单内显式 public（真隐私词仍拦） > 关键词兜底 > 名单外显式 public > 默认档
 *
 * 「名单」= owners（主人）+ group-tiers.json 的 priorityPeople。
 * 关键词只用来拦名单外的人，防止提示注入把隐私图"公开化"；它不该反过来挡住名单里的人。
 */
export function decideVisibility({ argsPrivacy, prompt, cfg, viewer }) {
  const policy = privacyConfigOf(cfg);
  if (policy.enabled === false) return { private: false, reason: 'privacy-off', policy };
  const asked = String(argsPrivacy || '').trim().toLowerCase();

  // ── 谁在要：名单优先（2026-12-19 重排）──────────────────────────────
  // 特别关心名单（group-tiers.json 的 priorityPeople）+ 主人，才是权限的核心。
  // 关键词只是给"名单外的人"兜底的，不能反过来把名单里的人挡在外面。
  // 以前是关键词一命中就私密、只有 isOwner 能盖回来 ⇒ isCare 形同虚设。
  const trusted = canSeePrivate(viewer);

  // ① 本人 / 名单里的人要私密 ⇒ 无条件私密（自己的东西自己收好）
  if (asked === 'private' || asked === 'care') return { private: true, reason: 'requested', policy };

  // ② 本人 / 名单里的人要公开 ⇒ 放行
  //    但"本人照片/自拍/合照"这类真隐私，仍只许放到私聊，不在群里铺开
  if (trusted && asked === 'public') {
    const sensitive2 = promptLooksPrivate(prompt, cfg);
    if (sensitive2 && !policy.allowTrustedPublicSensitive) {
      return { private: true, reason: 'keyword-trusted', policy };
    }
    return { private: false, reason: 'requested-public', policy };
  }

  // ③ 名单外的人：关键词兜底 —— 命中就私密，别再想盖
  if (promptLooksPrivate(prompt, cfg)) return { private: true, reason: 'keyword', policy };

  // ④ 名单外的人显式 public ⇒ 可以公开（没有敏感词才走到这）
  if (asked === 'public') return { private: false, reason: 'requested-public', policy };

  // ⑤ 谁都没说 ⇒ 按默认档
  if (policy.defaultVisibility === 'private') return { private: true, reason: 'default-private', policy };
  return { private: false, reason: 'default-public', policy };
}

/** 私密图应该发给谁：就是提出请求的特别关心的人（c2c） */
export function privateTargetOf(viewer) {
  const openid = String((viewer && viewer.openid) || '').trim();
  return openid ? { scope: 'c2c', targetId: openid } : null;
}

/** 某个发送目标能不能收私密媒体（只允许 主人 / 特别关心的人 的 c2c） */
export function targetAllowsPrivate(dataRoot, target, owners = []) {
  const scope = String((target && target.scope) || '').trim();
  const id = String((target && (target.targetId ?? target.peerId ?? target.openid)) || '').trim();
  if (scope !== 'c2c' || !id) return false;
  if (Array.isArray(owners) && owners.map(String).includes(id)) return true;
  return careListsOf(dataRoot).people.includes(id);
}

/** 建私密目录（确保存在） */
export function ensureDir(dir) {
  try { mkdirSync(dir, { recursive: true }); } catch { /* 调用方会再判错 */ }
  return dir;
}

export default {
  normalizeId,
  looksLikeOpenid,
  privacyConfigOf,
  privacyRootOf,
  privateDrawDirOf,
  isPrivateMediaPath,
  careListsOf,
  viewerOf,
  canSeePrivate,
  promptLooksPrivate,
  decideVisibility,
  privateTargetOf,
  targetAllowsPrivate,
  ensureDir,
  PRIVACY_DEFAULTS,
};
