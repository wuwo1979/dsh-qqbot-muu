
// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
import { repoRoot } from '../lib/repo-root.mjs'
const __repoRoot = repoRoot
/**
 * commands/draw.mjs —— `/画 <描述>`：人给命令 → 直接出图 → 发出来
 *
 * 为什么要单独一个命令：聊天里说"画一张…"要靠模型决定调用 draw 工具，
 * 模型偶尔只回文字不调工具。`/画` 绕开这一步，直接走同一套出图 + 发送逻辑
 * （tools/draw.mjs），所以隐私判定 / 特别关心鉴权 / 长任务后台发送完全一致。
 *
 * 用法：
 *   /画 一只戴围巾的鲸鱼
 *   /画 一张我的自拍（涉及隐私 → 只私聊发给特别关心的人，普通用户会被拒）
 *
 * 鉴权：私密图只给 主人 + 特别关心的人（group-tiers.json 的 priorityPeople），
 *       群里由特别关心的人要图 → 一律私聊回本人，绝不发到群里。
 */
export default {
  name: ['画', '画图', 'draw'],
  description: '让本鲸按你说的画一张图并发出来（涉及隐私的只私聊发给特别关心的人）',
  usage: '/画 <想画什么>',

  async handler(ctx) {
    const prompt = String(ctx?.command?.raw ?? '').trim()
      .replace(/^\/?\s*(画图|画|draw)\s+/i, '')
      .trim();
    if (!prompt) {
      return { kind: 'text', content: '想画什么？说一句就行，比如 /画 一只戴围巾的鲸鱼。' };
    }

    const c = (ctx && ctx.caps) || {};
    const rt = (ctx && ctx.replyTarget) || {};
    const mc = (ctx && ctx.message) || {};
    const isGroup = mc.kind === 'group' || rt.scope === 'group';
    const scope = isGroup ? 'group' : 'c2c';
    const peerId = String(isGroup ? (mc.groupOpenid || rt.targetId || '') : (mc.senderId || rt.targetId || ''));
    const actor = String((c.user && c.user.openid) || mc.senderId || '');
    const root = String(c.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT || (__repoRoot() + '/dshqqbot'));

    // 命令经 SDK slash 从私聊进来时没有 caps：补一个"最小能力包"，
    // 让隐私判定拿到真实请求者；发送走 env.bot（SDK 的 sendImage）。
    const caps = {
      ...c,
      dataRoot: root,
      user: (c.user && c.user.openid) ? c.user : { openid: actor, isOwner: false },
      peer: (c.peer && c.peer.scope) ? c.peer : { scope, peerId },
      owners: Array.isArray(c.owners) ? c.owners : [],
    };

    let drawTool;
    try {
      drawTool = await import('../tools/draw.mjs');
    } catch (e) {
      return { kind: 'text', content: '画画模块没装好，本鲸这边卡了一下。' };
    }
    try {
      const r = await drawTool.run({ prompt, privacy: 'auto' }, {
        caps,
        replyTarget: rt,
        bot: ctx && ctx.bot,
        actorOpenid: actor,
        dataRoot: root,
      });
      if (r && r.ok) return { kind: 'text', content: String(r.msg || '画好啦。') };
      return { kind: 'text', content: String((r && (r.error || r.msg)) || '这张没画成，本鲸等下再试。') };
    } catch (e) {
      return { kind: 'text', content: '这张没画成，本鲸等下再试。' };
    }
  },
};
