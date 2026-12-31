// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * tools/accounts.mjs —— 账号管理（B 站 + 抖音 一个入口）
 *
 * 定位（重要，别改错）：
 *   · B 站：能自动的照旧自动（扫码登录 / 投稿 / 评论），但一律过 pacing 闸门（随机间隔 + 日配额 + 风控冷却）。
 *   · 抖音：账号工具管登录/查询与单条回复。投稿只走 publish_center 的持久专窗、留痕授权和回读；
 *     旧「手动上传页」文案已作废，不再指导人手填稿。
 *
 * 主人 2026-10-27 的诉求：B 站被判定高危后先不管，改经营抖音；浮窗「B 站管理」→「账号管理」。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { repoRoot } from '../lib/repo-root.mjs'

const DATA_ROOT_FALLBACK = __repoRoot() + "/dshqqbot";

function dataRoot() {
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  try {
    const cfg = JSON.parse(readFileSync(join(DATA_ROOT_FALLBACK, 'memory-config.json'), 'utf8'));
    return cfg.dataRoot || DATA_ROOT_FALLBACK;
  } catch {
    return DATA_ROOT_FALLBACK;
  }
}

function libUrl(rel) {
  const root = dataRoot().replace(/\\/g, '/');
  return pathToFileURL(join(root, '.qqbot-extensions', 'lib', rel)).href;
}

async function platforms() {
  return import(libUrl('platforms/index.mjs'));
}

function fmtOne(p) {
  const st = p.loggedIn === true ? '✅ 已登录' : p.loggedIn === null ? '◐ 状态未知' : '○ 未登录';
  const who = p.nickname ? `（${p.nickname}${p.uid ? ' / ' + p.uid : ''}）` : '';
  const pace = p.paced && p.paced.counts
    ? Object.keys(p.paced.counts).filter((k) => !/At$/.test(k)).map((k) => `${k} ${p.paced.counts[k]}/${(p.paced.caps || {})[k] || 0}`).join(' · ')
    : '';
  return `${p.label || p.platform}：${st}${who}${p.hint ? '｜' + p.hint : ''}${pace ? '\n  今日：' + pace : ''}`;
}

async function run(args = {}) {
  const root = dataRoot();
  const action = String(args.action || 'status');
  try {
    const P = await platforms();
    if (action === 'status') {
      const o = await P.overview(root);
      const lines = (o.platforms || []).map(fmtOne);
      return { ok: true, msg: lines.join('\n') || '没有平台', platforms: o.platforms };
    }
    if (action === 'douyin' || action === 'douyin-login') {
      const d = await P.detail(root, 'douyin');
      const lg = d.login || {};
      return {
        ok: true,
        status: d.status,
        url: lg.url,
        creatorUrl: lg.creatorUrl,
        uploadUrl: lg.uploadUrl,
        msg: [
          `扫码打开官方登录页：${lg.url}`,
          ...(lg.howto || []).map((s, i) => `${i + 1}. ${s}`),
          '',
          `说明：${lg.why || ''}`,
        ].join('\n'),
      };
    }
    if (action === 'douyin-cookie') {
      const raw = String(args.cookie || args.text || '').trim();
      if (!raw) return { ok: false, msg: '要用 douyin-cookie 就把 Cookie 整行放进 cookie 参数' };
      const mod = await import(libUrl('platforms/douyin.mjs'));
      const r = mod.saveCookie(root, raw, String(args.note || ''));
      return { ok: !!r.ok, msg: r.ok ? `已保存抖音 Cookie（${r.bytes} 字节${r.hasSid ? '，含会话' : '，但没看到 sessionid，可能不全'}）` : `保存失败：${r.error}` };
    }
    if (action === 'douyin-upload') {
      const path = String(args.path || args.file || '').trim();
      return {
        ok: false,
        code: 'use_publish_center',
        msg: '这个手动上传入口已停用。先 publish_center inspect 复用旧任务，再按《抖音发布评论与封面-操作手册》走 diagnose/prepare（真正上传并选封面），不要另开网页重传。' + (path ? ' 成片：' + path : ''),
      };
    }
    if (action === 'douyin-comments') {
      const mod = await import(libUrl('platforms/douyin.mjs'));
      const raw = String(args.link || args.awemeId || args.url || '').trim();
      if (!raw) return { ok: false, msg: '要读哪条视频的评论？给抖音链接或 awemeId' };
      const pv = await mod.parseVideoLink(raw);
      if (!pv || !pv.ok) return { ok: false, msg: '认不出这个链接：' + String((pv && pv.error) || raw).slice(0, 80) };
      const limit = Math.max(5, Math.min(50, Number(args.limit || 20) || 20));
      const cl = await mod.commentList(root, pv.awemeId, { count: limit });
      if (!cl.ok) return { ok: false, code: cl.needLogin === true || ['not_logged_in','missing_credential'].includes(cl.reason) ? 'login_required' : (cl.reason || 'comments_read_failed'), msg: '没读到评论：' + String(cl.error || '未确认登录状态'), detail: cl };
      let accountKey = '';
      try { const id = mod.accountIdentityOf(mod.loadCookie(root)); if (id && id.known && id.key) accountKey = String(id.key); } catch { /* 身份未知：只看无归属旧稿 */ }
      const ledger = (mod.replyList(root, { all: true })?.replies || []).filter((x) => {
        if (!x || String(x.awemeId) !== String(pv.awemeId)) return false;
        // 切换账号/身份未知时不展示其他账号的回执或草稿，避免把旧账号的已发误当成当前账号已回。
        return accountKey ? (!x.accountKey || x.accountKey === accountKey) : !x.accountKey;
      });
      // 按最终目标 cid 对齐：楼中楼草稿的 cid 存的是楼根，真正目标是 replyToReplyId，不能只比 cid 字段。
      const targetOf = (x) => String(x.replyToReplyId || x.cid || '');
      const rows = (cl.comments || []).map((c) => {
        const d = ledger.find((x) => targetOf(x) === String(c.cid));
        return { ...c, replyState: d?.status || 'not_replied', receipt: d?.status === 'sent' ? String(d.receipt || '') : '', draftId: d?.id || '' };
      });
      const lines = rows.map((c) => `[${c.cid}] ${c.nickname || '匿名'}：${c.text.replace(/\s+/g, ' ').slice(0, 90)}（回复数 ${c.replies}｜${c.replyState}）`);
      return { ok: true, awemeId: pv.awemeId, total: cl.total, rows, msg: (lines.length ? lines.join('\n') : '这条视频还没有可见评论') + '\n只读列表；回复时把方括号里的 cid 作为 replyId，并等那句明确确认。' };
    }
    if (action === 'douyin-like') {
      const mod = await import(libUrl('platforms/douyin.mjs'));
      const raw = String(args.link || args.url || args.awemeId || '').trim();
      if (!raw) return { ok: false, msg: 'douyin-like 需要抖音视频链接（分享短链或 https://www.douyin.com/video/7xxx 都行）' };
      const pv = await mod.parseVideoLink(raw);
      if (!pv || !pv.ok) return { ok: false, msg: '认不出这个链接：' + String((pv && pv.error) || raw).slice(0, 80) };
      const off = ['off', '0', '取消', 'unlike'].includes(String(args.like || '').toLowerCase());
      const r = await mod.diggVideo(root, { awemeId: pv.awemeId, like: !off });
      if (!r.ok) return { ok: false, msg: r.error || '点赞失败', detail: r };
      return { ok: true, msg: `${r.msg}（${pv.awemeId}）`, detail: r };
    }
    if (action === 'douyin-follows') {
      const mod = await import(libUrl('platforms/douyin.mjs'));
      const r = await mod.followingList(root, { count: Number(args.limit || 20) || 20 });
      if (!r.ok) return { ok: false, msg: r.error || '拉关注列表失败', detail: r };
      const lines = r.users.map((u, i) => `${i + 1}. ${u.nickname || '（没名字）'}${u.uniqueId ? `（抖音号 ${u.uniqueId}）` : ''}`);
      return {
        ok: true,
        total: r.total,
        users: r.users,
        msg: r.users.length ? `关注/互关 ${r.users.length} 人：\n${lines.join('\n')}` : (r.note || '平台没给关注列表'),
      };
    }
    if (action === 'douyin-comment') {
      const mod = await import(libUrl('platforms/douyin.mjs'));
      const text = String(args.text || args.message || '').trim();
      if (!text) return { ok: false, msg: '要发什么？把评论内容放进 text' };
      const raw = String(args.link || args.awemeId || '').trim();
      if (!raw) return { ok: false, msg: '要发到哪个视频？给我抖音链接或 awemeId' };
      const pv = await mod.parseVideoLink(raw);
      if (!pv || !pv.ok) return { ok: false, msg: '认不出这个链接：' + String((pv && pv.error) || raw).slice(0, 80) };
      if (args.confirm !== true && String(args.confirm || '') !== 'true') {
        return { ok: false, needConfirm: true, msg: `这条会真发到抖音（${pv.awemeId}）：\n「${text}」\n确认发就把 confirm 设成 true 再调一次` };
      }
      if (!String(args.replyId || args.cid || '').trim()) return { ok: false, code: 'reply_target_required', msg: '回复评论必须给目标评论 cid（replyId）；先用评论列表只读找到它，不另发顶层评论。' };
      const cw = await import(libUrl('comment-watch.mjs'));
      const r = await cw.replyDouyinOnce(root, {
        awemeId: pv.awemeId, text,
        replyId: String(args.replyId || args.cid || ''),
        replyToReplyId: String(args.replyToReplyId || ''),
      });
      if (!r.ok) {
        const why = r.retainedReservation || r.code === 'reply_already_reserved' ? '这条可能已发出，已保留占位，先只读核对，别重发' : String(r.error || '没有发出');
        return { ok: false, code: r.code || 'reply_failed', msg: '没确认发出：' + why, detail: r };
      }
      return { ok: true, cid: r.cid, awemeId: r.awemeId, idempotent: !!r.idempotent, msg: r.idempotent ? `这条评论已有回执，没重发（cid ${r.cid || '已有'}）` : `回复已送出，平台回执 cid ${r.cid || '?'}` };
    }
    if (action === 'bili') {
      const d = await P.detail(root, 'bili');
      return { ok: true, status: d.status, qr: d.qr, msg: fmtOne(d.status) + (d.status?.loggedIn ? '' : '\n要重新登录：扫码后点「我已确认」') };
    }
    return { ok: false, msg: `未知 action：${action}（可用 status / douyin / douyin-cookie / douyin-upload / bili）` };
  } catch (e) {
    return { ok: false, msg: `账号工具出错：${String((e && e.message) || e)}` };
  }
}

export const name = 'accounts';
export const expose = 'all';
export const description =
  '账号与互动入口：status 看登录态；douyin 给官方登录说明；douyin-cookie 存 Cookie；douyin-like 点赞；' +
  'douyin-follows 看互关；douyin-comments 只读列出视频评论和评论 cid；douyin-comment 回复指定评论（必须 replyId，confirm:true 才真发，同一目标有台账防重只回一次，结果不明保留待核对）；bili 看状态。' +
  'douyin-upload 旧手动入口已停用，投稿只走 publish_center 的持久专窗与真实回执。' +
  '所有写操作都过 pacing（随机 45s~4min、日配额、风控冷却），不做批量刷的行为。';
export const inputSchema = {
  action: { type: 'string', required: true, description: 'status | douyin | douyin-cookie | douyin-like | douyin-follows | douyin-comments | douyin-comment | bili；douyin-upload 已停用' },
  link: { type: 'string', description: 'douyin-like / douyin-comments / douyin-comment 用：抖音视频链接（v.douyin.com 短链 / douyin.com/video/<id> / 纯数字 id）' },
  awemeId: { type: 'string', description: 'douyin-like / douyin-comments / douyin-comment 可选：直接给视频 ID（给了就不用 link）' },
  like: { type: 'string', description: 'douyin-like 可选：on（默认）或 off（取消赞）' },
  text: { type: 'string', description: 'douyin-comment 必填：回复内容（≤200 字）' },
  replyId: { type: 'string', description: 'douyin-comment 必填：要回复的目标评论 cid（顶层评论或楼中楼根评论）' },
  replyToReplyId: { type: 'string', description: 'douyin-comment 可选：仅楼中楼需要，被回复的具体回复 cid' },
  limit: { type: 'integer', description: 'douyin-comments 可选：读取评论条数 5~50，默认 20' },
  confirm: { type: 'boolean', description: 'douyin-comment 必填：确认真发就传 true' },
  cookie: { type: 'string', description: 'douyin-cookie 必填：浏览器里 Cookie 那一整行' },
  note: { type: 'string', description: 'douyin-cookie 可选：备注' },
  path: { type: 'string', description: 'douyin-upload 已停用，仅兼容旧调用；路径只用于提示，不会上传' },
};
export { run };
