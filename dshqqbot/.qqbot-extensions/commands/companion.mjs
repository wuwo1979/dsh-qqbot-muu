/**
 * commands/companion.mjs — `/陪伴`：把手机可打开的「陪伴」限时链接发回给主人
 *
 * 用法（私聊主人）：
 *   /陪伴              陪伴首页（桌宠 / 面对面 / 面试练习 / 直播预演 / 日常）
 *   /陪伴 面对面       直接落在面对面闲聊页
 *   /陪伴 面试         直接落在面试练习页
 *   /陪伴 桌宠         直接落在桌宠页
 *   /陪伴 直播         直播预演
 *   /陪伴 日常         近期消息（默认关闭，点击后才读）
 *
 * 安全（重要）：
 *   · 只给主人本人；非主人一律拒绝，不泄露链接、端口或内网地址；
 *   · 只允许私聊：群聊里连主人也不发，避免限时链接被群成员截走 → 提示改私聊；
 *   · 链接只含 HMAC 签名令牌（kind/exp/nonce），不含 openid、密钥或绝对路径；
 *   · 不打印链接到日志（令牌等同临时凭据）。
 *
 * 失败时明确说原因和下一步（远程打开被关、服务没起、没有局域网地址），不静默失败。
 */
import { fileURLToPath } from 'node:url';
import { checkedMobileLink,sceneError } from '../lib/remote-open.mjs';

const ARG_KINDS = {
  '': 'companion',
  '陪伴': 'companion',
  '首页': 'companion',
  'companion': 'companion',
  'home': 'companion',
  '桌宠': 'pet',
  '宠物': 'pet',
  'pet': 'pet',
  '面对面': 'face',
  '闲聊': 'face',
  '聊天': 'face',
  'face': 'face',
  '面试': 'interview',
  '练习': 'interview',
  'interview': 'interview',
  '直播': 'live',
  '预演': 'live',
  'live': 'live',
  '日常': 'daily',
  '最近': 'daily',
  '近期消息': 'daily',
  'daily': 'daily',
};

function cn(v) { return v === undefined || v === null ? '' : String(v); }

/** 与其它命令同口径的数据根：caps.paths.dataRoot 优先，其次从模块位置反推 */
function dataRootOf(ctx) {
  try {
    const caps = ctx?.caps ?? ctx ?? {};
    const p = caps?.paths ?? {};
    const cand = p.dataRoot ?? caps.dataRoot ?? ctx?.dataRoot ?? '';
    if (cand) return String(cand);
  } catch { /* ignore */ }
  try {
    return fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]+$/, '');
  } catch { return ''; }
}

function isOwnerOf(ctx, actor) {
  const caps = ctx?.caps ?? {};
  const user = caps.user ?? {};
  if (user.isOwner === true) return true;
  if (!actor) return false;
  const tryList = (list) => Array.isArray(list) && list.map(String).includes(actor);
  if (tryList(caps.owners)) return true;
  if (ctx?.message?.isOwner === true) return true;
  try {
    // 兼容旧命令上下文：没有 caps 时从本机身份表兜底（动态导入，缺失不影响主流程）
    return false;
  } catch { return false; }
}

async function ownerFallback(root, actor) {
  if (!actor) return false;
  try {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const p = join(root, '.qqbot-extensions', 'data', 'ids.json');
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(j && j.owners) && j.owners.map((x) => String(x).toUpperCase()).includes(String(actor).toUpperCase());
  } catch { return false; }
}

function parseKind(raw) {
  const tail = cn(raw).replace(/^\/?\s*(?:手机陪伴|打开陪伴|陪伴|companion)\s*/i, '').trim().toLowerCase();
  if (!tail) return { kind: 'companion', recognized: true };
  if (Object.prototype.hasOwnProperty.call(ARG_KINDS, tail)) return { kind: ARG_KINDS[tail], recognized: true };
  // 允许「/陪伴 打开 面对面」这类多词
  for (const k of Object.keys(ARG_KINDS)) {
    if (k && tail.includes(k)) return { kind: ARG_KINDS[k], recognized: true };
  }
  return { kind: 'companion', recognized: false };
}

function humanTtl(ms) {
  const m = Math.max(1, Math.round(Number(ms || 0) / 60000));
  return m >= 60 ? `${(m / 60).toFixed(m % 60 === 0 ? 0 : 1)} 小时` : `${m} 分钟`;
}

const HUB_GUIDE = '页面里可切：🐋 桌宠 / 💬 面对面 / 🎓 面试练习 / 📺 直播预演 / 🗂 日常。';
const FAIL_GUIDE = '到电脑设置页 → 浮窗「🐋 陪伴」→「📱 手机打开」点一下生成；或先确认远程打开是开启状态。';

export default {
  name: ['陪伴', '手机陪伴', '打开陪伴', 'companion'],
  description: '把「陪伴」的限时手机链接发到私聊：/陪伴 [桌宠|面对面|面试|直播|日常]；仅主人私聊可用',
  usage: '/陪伴 [桌宠|面对面|面试|直播|日常]',

  async handler(ctx) {
    const mc = ctx?.message ?? {};
    const rt = ctx?.replyTarget ?? {};
    const isGroup = cn(mc.kind) === 'group' || cn(rt.scope) === 'group';

    // 群聊一律不发链接：避免群里任何人拿到可用凭据（即使发话人是主人）
    if (isGroup || mc.groupOpenid || (cn(mc.kind)!=='c2c' && cn(rt.scope)!=='c2c')) {
      return { kind: 'text', content: '🔒 陪伴链接只在私聊里发（群聊里发会被别人点开）。来私聊我发 `/陪伴` 就行。' };
    }

    const caps = ctx?.caps ?? {};
    const actor = cn((caps.user && caps.user.openid) || mc.senderId || (rt && rt.openid) || (ctx?.peer && ctx.peer.openid));
    const root = dataRootOf(ctx);
    const consistent = !!actor && (!mc.senderId || cn(mc.senderId)===actor);
    let owner = consistent && isOwnerOf(ctx, actor);
    if (!owner && consistent && root && !Array.isArray(caps.owners) && caps.user?.isOwner==null)
      owner = await ownerFallback(root, actor);
    if (!owner) {
      return { kind: 'text', content: '🔒 陪伴链接只发给主人本人。' };
    }
    if (!root) {
      return { kind: 'text', content: '呜…本鲸找不到自己的数据目录，暂时生成不了手机链接。' };
    }

    const parsed = parseKind(ctx?.command?.raw);
    try {
      const { createModuleGate } = await import('../lib/module-gate.mjs');
      const g = createModuleGate({ dataRoot: root });
      const issue=sceneError(parsed.kind,{pet:g.isOn('pet'),interview:g.isOn('interview'),live:g.isOn('live')});
      if(issue) return {kind:'text',content:issue};
    } catch { return {kind:'text',content:'无法确认模块状态，请到电脑端刷新陪伴面板。'} }

    const link = await checkedMobileLink(root, { kind: parsed.kind });
    if (!link.ok) {
      return { kind: 'text', content: '📱 暂时给不了手机链接：' + (link.message || link.reason || '原因未知') + '\n' + FAIL_GUIDE };
    }
    const mins = humanTtl(link.ttlMs);
    const lines = [
      `🌊 陪伴 · ${link.label}（手机可直接打开）`,
      link.url,
      '',
      `⏳ 链接 ${mins} 内有效，持有链接即可访问，请勿转发。过期后私聊再发 /陪伴。`,
      parsed.kind === 'companion' ? HUB_GUIDE : '进页面后需要别的场景，回陪伴首页或再发 /陪伴。',
      link.viaHttps?'已使用电脑配置的 HTTPS 地址。若 QQ 内无法打开摄像头，请用系统浏览器。':'📶 请连接电脑所在的 Wi-Fi；手机语音和摄像头可能需要 HTTPS 与系统浏览器。',
    ];
    if (!parsed.recognized) lines.push('（没认出后面的场景词，已发陪伴首页；可用：桌宠 / 面对面 / 面试 / 直播 / 日常）');
    return { kind: 'text', content: lines.join('\n') };
  },
};
