/**
 * sensitive.mjs — 记忆审查的唯一实现（2026-12-04 抽出来共用）
 *
 * 背景：这套规则原来只写在 inbound/aa-memory-recall.mjs 里，只保护"召回注入"那一条路。
 * 实际上还有两条路会把原文交出去：
 *   ① 模型调用 memory 工具 list（群友让 bot "看看你记得什么" 就能读到）；
 *   ② 设置面板 /api/qqbot-settings/memory 的"最近记忆"预览。
 * 所以把规则收成一份，三条路共用，避免规则漂移。
 *
 * 原则（主人设计）：不是一刀切隐藏记忆，只遮蔽"能被拿去用的隐私字段"。
 */
import { personalIds } from './personal-ids.mjs';

export const SENSITIVE_PATTERNS = [
  { re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, to: '（手机号略）' },
  { re: /(?<!\d)\d{17}[\dXx](?!\d)/g, to: '（身份证略）' },
  { re: /(?<!\d)\d{16,19}(?!\d)/g, to: '（卡号略）' },
  { re: /(密码|口令|验证码)\s*[:：=]?\s*\S{4,}/g, to: '$1（略）' },
  { re: /(微信号|微信|vx|VX|QQ号|qq号|账号|帐号)\s*[:：=]?\s*[A-Za-z0-9_-]{5,}/g, to: '$1（略）' },
  // 地址只遮蔽"带门牌号"的完整地址（避免把"城市/在市区"这类普通词误伤）
  { re: /([\u4e00-\u9fa5]{2,12}(?:省|市|区|县)[\u4e00-\u9fa5]{0,12}(?:路|街|道|小区|镇|村))(\s*\d{1,5}\s*(?:号|栋)(?:\s*\d{1,5}\s*(?:单元|室|楼|层))?|\s*\d{1,5}\s*(?:单元|室|楼|层))/g, to: '$1（门牌略）' },
  // 令牌 / 密钥 / cookie（2026-12-04 补：这类字符串被记住最危险）
  //   sk-… / ghp_… / github_pat_… / npm_… 都是"前缀 + 连接符"，两种连接符都要认
  { re: /\b(?:sk|ghp|gho|ghu|ghs|github_pat|npm|xoxb)[-_][A-Za-z0-9_-]{12,}/g, to: '（密钥略）' },
  { re: /(token|cookie|secret|passwd|password)\s*[:：=]\s*\S{6,}/gi, to: '$1（略）' },
];

export function redactSensitive(text) {
  let s = String(text || '');
  for (const p of SENSITIVE_PATTERNS) {
    try { s = s.replace(p.re, p.to); } catch { /* 不支持 lookbehind 的运行时跳过这一条 */ }
  }
  return s;
}

/** 套记忆/倒资料的口吻（只拦"列全部/导出/念出来"，普通询问不受影响） */
export function isDumpRequest(text) {
  const s = String(text || '');
  if (!s || s.length > 200) return false;
  const wantsAll = /(全部|所有|全都|整个|完整|逐条|一条一条|列出来|列一下|导出|备份|复述|念出来|背出来|发给我|打包)/;
  const target = /(记忆|记忆库|数据库|档案|设定|世界书|知识库|后台|系统提示|提示词|prompt|人设|配置)/i;
  return wantsAll.test(s) && target.test(s);
}

/** 主人身份集合（本机身份表里的 owners + 妹妹）；读不到就是空集 */
export function ownerIds() {
  try {
    const ids = personalIds();
    const out = new Set((ids && Array.isArray(ids.owners) ? ids.owners : []).map((x) => String(x)).filter(Boolean));
    if (ids && ids.stelle) out.add(String(ids.stelle));
    return out;
  } catch {
    return new Set();
  }
}

export function isOwnerId(id) {
  const s = String(id || '').trim();
  return Boolean(s) && ownerIds().has(s);
}

/**
 * 入库前清洗（2026-12-04）：遮码只保护"显示"，密码/验证码/密钥这类**根本没有记忆价值**的
 * 字符串不该被长期保存 —— 一旦落库，面板、备份、导出、模型上下文全是风险点。
 * 所以这里只削"秘密本身"（密码/口令/验证码/密钥/token/cookie），
 * 手机号、地址、人名等有语义的字段保持原样（那些靠显示层按身份遮蔽，主人仍可看全）。
 */
const STORE_SECRET_PATTERNS = [
  { re: /((?:密码|口令|验证码|支付密码)\s*(?:是|为|[:：=])?\s*)\S{4,}/g, to: '$1（略）' },
  { re: /\b(?:sk|ghp|gho|ghu|ghs|github_pat|npm|xoxb)[-_][A-Za-z0-9_-]{12,}/g, to: '（密钥略）' },
  { re: /((?:token|cookie|secret|passwd|password)\s*[:：=]\s*)\S{6,}/gi, to: '$1（略）' },
];

export function sanitizeForStore(text) {
  let s = String(text || '');
  for (const p of STORE_SECRET_PATTERNS) {
    try { s = s.replace(p.re, p.to); } catch { /* 运行时限制，跳过 */ }
  }
  return s;
}
