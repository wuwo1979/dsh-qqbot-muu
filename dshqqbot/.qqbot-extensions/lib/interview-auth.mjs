/**
 * lib/interview-auth.mjs — 面试室的「谁在操作」与「能发给谁」（2026-12-25）
 *
 * 为什么要有这个文件
 * ─────────────────────────────────────────────────────────────
 * 改造前面板有 21 条路由，**没有一条做归属校验**；review/dm 只校验 openid 是不是
 * 32 位十六进制，于是任何人只要知道 sid 就能：读别人的会话、替别人答题、结束别人的
 * 练习，甚至把别人的复盘发到任意一个 openid。执行书 v11 L32 的要求是：
 *
 *   「sid、任意 32 位字符串及浏览器记忆均不构成发送授权。只有本人私聊可绑定本人复盘，
 *     界面显示脱敏目标及即将分享的内容供确认。无法核实则禁用并给本地查看或复制，
 *     旧的全局 openid 不得静默复用。缺 actor 时不能依赖仅在两边都有值才比较的逻辑
 *     放行有主会话。」
 *
 * 所以这里提供三样东西，全部**服务端判定**，前端传来的值一律只当"主张"看待：
 *
 *   1. 本地主体（local principal）
 *      网页不是 QQ 客户端，没有可信的 openid。第一次打开页面时服务端签发一个随机
 *      principal（32 字节随机数，落盘保存，带签发时间），页面只拿到 token；
 *      服务端把 token 映射回 principal。这样"谁"是服务端认的，不是页面自己说的。
 *
 *   2. 归属绑定（owner）
 *      开局时把 principal 写进会话的 owner 字段。此后所有写操作都要带着同一个
 *      token，服务端比对 principal，不比对谁也证明不了的 sid。
 *
 *   3. 接收目标（recipient）
 *      复盘只能发到「属于这个 principal 的私聊」。私聊关系来自本机身份表
 *      （DATA_ROOT/.qqbot-extensions/data/ids.json 的 owners），也就是这台机器
 *      真正认的人。页面不许指定任意 openid；它只能从服务端给出的候选里挑一个。
 *      核实不了（身份表空 / 表里没有这个主体）就关掉发送，只让本地看或复制。
 *
 * 设计上的几个刻意的选择
 * ─────────────────────────────────────────────────────────────
 * · token 只存在服务端内存 + 落盘映射，页面 localStorage 里的东西被换掉也没用：
 *   换掉的只是"主张"，服务端查不到就是无效。
 * · 比较一律用**完整相等**并且**先判空**：缺 actor 时直接拒绝，绝不因为
 *   "两边都有值才比"而放行 —— 那正是 endSession 原来的漏洞。
 * · principal 用 crypto 随机，不用时间戳/自增，避免同机另一个进程猜出来。
 * · 过期：默认 30 天，超期要重新签发；签发记录里带 createdAt 便于排查。
 * · 不记录 openid 明文到日志，日志只打 principal 前 8 位。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const PRINCIPAL_TTL_MS = 30 * 24 * 3600 * 1000;
const FILE_NAME = 'interview-principals.json';

/** 数据根下这份凭据表的路径 */
export function principalsFileOf(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot', FILE_NAME);
}

function str(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }

/** 原子写：先写临时文件再 rename，读到一半的文件不会把表弄坏 */
function writeAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  renameSync(tmp, file);
}

/**
 * 读凭据表。返回 { ok, tokens: { token: { principal, createdAt } } }
 * 文件坏了 → ok:false，调用方据此拒绝签发（宁可让人重开，也不覆盖别人的表）。
 */
export function readPrincipals(dataRoot) {
  const file = principalsFileOf(dataRoot);
  if (!existsSync(file)) return { ok: true, tokens: {}, file };
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const tokens = j && typeof j.tokens === 'object' && j.tokens ? j.tokens : {};
    const clean = {};
    for (const [k, v] of Object.entries(tokens)) {
      if (!v || typeof v !== 'object') continue;
      const principal = str(v.principal);
      if (!/^[a-f0-9]{32}$/.test(principal)) continue;
      clean[k] = { principal, createdAt: Number(v.createdAt) || 0 };
    }
    return { ok: true, tokens: clean, file };
  } catch {
    return { ok: false, tokens: {}, file, reason: 'bad-json' };
  }
}

/**
 * 签发一个新主体。返回 { ok, token, principal, createdAt }
 * 清理：顺手把过期的丢掉（同一份表里）。
 */
export function issuePrincipal(dataRoot, now = Date.now()) {
  const cur = readPrincipals(dataRoot);
  if (!cur.ok) {
    return { ok: false, message: '身份凭据表损坏，为免覆盖别人的凭据这次没有写入。把 .qqbot/interview-principals.json 修好或移走再试。' };
  }
  const tokens = {};
  for (const [k, v] of Object.entries(cur.tokens)) {
    if (now - v.createdAt < PRINCIPAL_TTL_MS) tokens[k] = v;
  }
  const token = randomBytes(24).toString('hex');       // 48 位十六进制，页面存它
  const principal = randomBytes(16).toString('hex');   // 32 位十六进制，服务端认它
  tokens[token] = { principal, createdAt: now };
  try {
    writeAtomic(cur.file, { version: 1, tokens });
  } catch (e) {
    return { ok: false, message: `身份凭据写不进去：${String((e && e.message) || e)}` };
  }
  return { ok: true, token, principal, createdAt: now };
}

/**
 * 把页面递来的 token 解析成主体。**这是唯一入口**：任何路由想知道"谁在操作"
 * 都走这里，不要各自再写一套。
 * 返回 { ok, principal } 或 { ok:false, reason }
 */
export function resolvePrincipal(dataRoot, token, now = Date.now()) {
  const t = str(token).trim();
  if (!t) return { ok: false, reason: 'no-token' };
  const cur = readPrincipals(dataRoot);
  if (!cur.ok) return { ok: false, reason: 'bad-store' };
  const hit = Object.prototype.hasOwnProperty.call(cur.tokens, t) ? cur.tokens[t] : null;
  if (!hit) return { ok: false, reason: 'unknown-token' };
  if (now - hit.createdAt >= PRINCIPAL_TTL_MS) return { ok: false, reason: 'expired' };
  // 主体来自服务端自己写的表，格式在上面读表时已校验（32 位小写十六进制）
  return { ok: true, principal: hit.principal };
}

/**
 * 归属校验 —— P0-A 的核心。
 *
 * 规则（刻意写死，不留"两边都有值才比"的口子）：
 *   · 会话有 owner，但没有 actor        → 拒绝（不能因为缺演员就放行）
 *   · 会话有 owner.principal，actor 不同 → 拒绝
 *   · 会话没有 owner（老会话/命令侧开的） → 只有 actor 也缺时才允许，
 *     否则按"野生会话"处理：允许本机操作，但不允许走外发（见 canSendReview）
 *
 * 返回 { ok, reason }
 */
export function checkOwner(session, actorPrincipal) {
  const owner = session && session.owner && typeof session.owner === 'object' ? session.owner : null;
  const principal = owner ? str(owner.principal) : '';
  const actor = str(actorPrincipal);
  if (!principal) {
    // 没记主人：允许本机继续用（否则老会话全废），但不算"这个人拥有它"
    return { ok: true, wild: true };
  }
  if (!actor) return { ok: false, reason: 'no-actor', message: '这场不是你开的，不能操作' };
  if (actor !== principal) return { ok: false, reason: 'not-owner', message: '这场不是你开的，不能操作' };
  return { ok: true, wild: false };
}

/**
 * 本机认的人（可以收私聊的候选）。来自身份表 owners。
 * 读不到 → 空数组（调用方据此关掉发送入口，绝不猜）。
 */
export function knownRecipients(dataRoot) {
  const paths = [
    join(String(dataRoot || '.'), '.qqbot-extensions', 'data', 'ids.json'),
    join(String(dataRoot || '.'), 'ids.json'),
  ];
  for (const p of paths) {
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      if (!j || typeof j !== 'object') continue;
      const owners = Array.isArray(j.owners) ? j.owners : [];
      const out = owners
        .map((x) => str(x).trim().toUpperCase())
        .filter((x) => /^[0-9A-F]{32}$/.test(x));
      return [...new Set(out)];
    } catch { /* 没这份文件很正常 */ }
  }
  return [];
}

/** 脱敏显示：ABCD…WXYZ 这种，够人认出是自己，又不会整串进日志/截图 */
export function maskOpenid(openid) {
  const s = str(openid).toUpperCase();
  if (s.length < 12) return s ? '****' : '';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * 复盘能不能发到这个目标。全部条件必须同时成立：
 *   1. 会话确实是这个主体开的（非野生）
 *   2. 目标在这台机器认得的私聊名单里
 * 返回 { ok, reason, message }
 */
export function canSendReview(session, actorPrincipal, targetOpenid, dataRoot) {
  const own = checkOwner(session, actorPrincipal);
  if (!own.ok) return { ok: false, reason: own.reason, message: own.message };
  if (own.wild) {
    return { ok: false, reason: 'no-owner-record',
      message: '这场没记录主人（可能是以前开的），为免发错人，只能在本页查看或复制。' };
  }
  const target = str(targetOpenid).trim().toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(target)) return { ok: false, reason: 'bad-target', message: '收件对象不合法' };
  const known = knownRecipients(dataRoot);
  if (!known.length) {
    return { ok: false, reason: 'no-identity-table',
      message: '本机身份表里还没有可收私聊的人，先到设置页补上身份，再来分享。' };
  }
  if (!known.includes(target)) {
    return { ok: false, reason: 'not-known', message: '这个收件人不在本机身份表里，不能发。' };
  }
  const bound = identityFor(dataRoot, actorPrincipal);
  if (bound !== target) {
    return { ok: false, reason: 'not-bound-principal',
      message: '这个收件人不是服务端为本主体绑定的本人，不能发。' };
  }
  return { ok: true };
}

/**
 * 收件人的不透明引用（2026-12-25 · 执行书 v12 B）。
 *
 * 为什么要它：/whoami 以前把原始 openid 整串交给页面。那一串进了页面源码、
 *   浏览器历史、截图、开发者工具，就等于把"能定位到人的永久账号"到处撒。
 *   现在页面只拿 ref（形如 r1-<16位hex>），真正 openid 留在服务端。
 *
 * 怎么保证不被伪造成别人：ref 是用身份表里的 openid 现算的短指纹，
 *   解析时**只查表、不做反向解码** —— 传进来什么 ref，就把表里每条算一遍比对，
 *   对不上就是未知收件人。所以 ref 猜到也换不出表外的 openid。
 *   而且发信那一步 canSendReview 还会再查一次名单，双保险。
 */
const REF_SALT = 'qqbot.interview.recipient.v1';
function refOf(openid) {
  const s = str(openid).trim().toUpperCase();
  if (!s) return '';
  const h = createHash('sha256').update(`${REF_SALT}:${s}`).digest('hex');
  return `r1-${h.slice(0, 16)}`;
}

/**
 * 把 ref 解析回 openid。只认表里存在的；解析不出返回 ''（调用方按非法目标拒绝）。
 */
export function resolveRecipientRef(dataRoot, ref) {
  const r = str(ref).trim().toLowerCase();
  if (!r) return '';
  const known = knownRecipients(dataRoot);
  for (const o of known) {
    if (refOf(o).toLowerCase() === r) return o;
  }
  return '';
}

/** 供页面展示的收件人清单：只有 ref 和脱敏名，不带原始 openid */
export function listRecipientRefs(dataRoot) {
  return knownRecipients(dataRoot).map((o) => ({
    ref: refOf(o),
    masked: maskOpenid(o),
  }));
}

/** 单个 openid 的不透明引用（供服务端生成 boundRef） */
export function recipientRefOf(openid) {
  return refOf(openid);
}

/**
 * 服务端把主体绑定到「本人」：只认身份表里的显式 bindings[principal]；
 * 表里只有一个可收件人时，本机唯一主人无歧义，可视为已绑定。
 * 多个可收件人且没有显式绑定 → 返回空串，禁止外发（不让浏览器挑别人）。
 */
export function identityFor(dataRoot, principal) {
  const p = str(principal).trim();
  if (!p) return '';
  const known = knownRecipients(dataRoot);
  if (!known.length) return '';
  const paths = [
    join(String(dataRoot || '.'), '.qqbot-extensions', 'data', 'ids.json'),
    join(String(dataRoot || '.'), 'ids.json'),
  ];
  for (const f of paths) {
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      if (!j || typeof j !== 'object') continue;
      const b = j.bindings && typeof j.bindings === 'object' ? j.bindings : {};
      const bound = str(b[p]).trim().toUpperCase();
      if (/^[0-9A-F]{32}$/.test(bound) && known.includes(bound)) return bound;
      break;
    } catch { /* 继续找 */ }
  }
  return known.length === 1 ? known[0] : '';
}
