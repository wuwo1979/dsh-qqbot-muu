import { existsSync as __existsSync } from 'node:fs'
const __repoRoot = (() => {
  let cached = ''
  const norm = (p) => String(p || '').split(String.fromCharCode(92)).join('/')
  return () => {
    if (cached) return cached
    const cands = []
    const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
    if (env) cands.push(norm(env))
    try {
      let here = decodeURIComponent(new URL('.', import.meta.url).pathname)
      if (here[0] === '/' && here[2] === ':') here = here.slice(1)
      here = norm(here).replace(/\/+$/, '')
      let d = here
      for (let i = 0; i < 6; i += 1) {
        if (!d) break
        cands.push(d)
        const k = d.lastIndexOf('/')
        d = k > 0 ? d.slice(0, k) : ''
      }
    } catch { /* noop */ }
    try { cands.push(norm(process.cwd())) } catch { /* noop */ }
    for (const c of cands) {
      try {
        if (c && (__existsSync(c + '/qqbot-mod/muu-shared.mjs') || __existsSync(c + '/dshqqbot'))) { cached = c; return cached }
      } catch { /* noop */ }
    }
    cached = norm(cands.find(Boolean) || '.')
    return cached
  }
})()
/**
 * memory.mjs — 让她自己决定"记什么"（长期记忆的写入端）
 *
 * 为什么需要它：入站扩展只能沉淀**原话**（episode），真正的记忆应该是**提炼后的事实**。
 * 让她在对话里主动记一条，比机器猜准得多。
 *
 * ★ 2026-12-04 修（主人反馈"调用工具整理记忆没什么用"）：
 *   旧版 add 只写公共收件箱、list 却是**全库混读** —— 她看不到"这个会话里记了什么"，
 *   也没法判断哪条记错了；收件箱要等下一句消息才归位，写完立刻 list 还看不到。
 *   现在工具能从 env.caps.peer 拿到当前会话（{ scope, peerId }），于是：
 *     · add   → 直接写当前 scope，写完立刻能 list 到；拿不到会话才退回收件箱；
 *     · list  → 默认只看**当前会话**（scope='all' 才看全库），每条带会话标签/时间；
 *     · forget→ 支持按 id 或按一段原文定位删除（只在当前会话里找，避免误删别人的）。
 */
import { loadConfig, pushInbox, listAll, forgetAnywhere, remember } from '../lib/memory.mjs';
import { scopeOfTarget } from '../lib/scope-util.mjs';
import { redactSensitive, ownerIds } from '../lib/sensitive.mjs';

const DATA_ROOT_FALLBACK = __repoRoot() + "/dshqqbot";

function dataRoot(env) {
  const capsRoot = String(env?.caps?.dataRoot || '').trim();
  if (capsRoot) return capsRoot;
  const envRoot = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (envRoot) return envRoot;
  try {
    const cfg = loadConfig(DATA_ROOT_FALLBACK);
    return cfg.dataRoot || DATA_ROOT_FALLBACK;
  } catch {
    return DATA_ROOT_FALLBACK;
  }
}

/** 当前会话 scope（拿不到就空串） */
function currentScope(env) {
  const peer = env?.caps?.peer;
  // scope 为空时不猜群/私聊：猜错比不知道更糟，宁可退回收件箱/全库
  if (!peer || !peer.scope || !peer.peerId) return '';
  return scopeOfTarget({ scope: peer.scope, targetId: peer.peerId });
}

function scopeLabel(scope) {
  const s = String(scope || '');
  if (s === '__global__') return '全局'
  if (s.startsWith('group:')) return '群聊'
  if (s.startsWith('c2c:')) return '私聊'
  if (s.startsWith('wechat:')) return '微信'
  return s || '未知'
}

function fmtTs(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const KINDS = new Set(['fact', 'event', 'preference', 'relation']);

export default {
  name: 'memory',
  // description 刻意写短 —— 工具 schema 是每请求的固定开销
  description: '长期记忆：add=记住一条 / list=看这个会话记了什么 / forget=删掉记错的。'
    + '只记"以后会用到"的：人的事实、她的承诺、群里的约定、她对某人的态度。闲聊原话不用记。',
  inputSchema: {
    action: { type: 'string', required: true, description: 'add | list | forget' },
    text: { type: 'string', description: 'add 必填：一句话，≤80 字，写成陈述句（"妈妈养了只猫叫年糕"）；forget 可选：按原文片段找要删的那条' },
    kind: { type: 'string', description: 'add 可选：fact=事实(默认) / event=发生过的事 / preference=偏好 / relation=对某人的态度' },
    subj: { type: 'string', description: 'add 可选：这条记的是谁（昵称）' },
    id: { type: 'string', description: 'forget 必填（或改用 text）：记忆 id（list 里显示）' },
    limit: { type: 'number', description: 'list 可选：最多几条，默认 20' },
    scope: { type: 'string', description: "list 可选：here=只看当前会话(默认) / all=看全库" },
  },

  run: async (args, env) => {
    const log = env?.logger || console;
    const action = String(args?.action || '').trim();
    const root = dataRoot(env);
    const here = currentScope(env);

    try {
      if (action === 'add') {
        const text = String(args?.text || '').trim();
        if (!text) return { ok: false, msg: 'text 不能为空' };
        if (text.length > 120) return { ok: false, msg: `太长（${text.length} 字）—— 压到 80 字以内再记` };
        const kind = KINDS.has(args?.kind) ? args.kind : 'fact';
        const subj = String(args?.subj || '').trim();
        // 知道当前会话就直接写进去（旧版一律进收件箱，要等下一条消息才归位）
        if (here) {
          const r = await remember(root, here, { text, kind, subj }, loadConfig(root));
          if (r && r.ok) {
            const dup = /dedup/i.test(String(r.reason || ''));
            return { ok: true, msg: `${dup ? '这条之前记过，已加强' : '记下了'}（${scopeLabel(here)}·${kind}）：${text}` };
          }
          // 写失败（如后端不可用）再退回收件箱，别把话吞掉
        }
        const r2 = pushInbox(root, { text, kind, subj });
        if (!r2.ok) return { ok: false, msg: `没记住：${r2.reason}` };
        return { ok: true, msg: `记下了（${kind}）：${text}（下条消息归到当前会话）` };
      }

      if (action === 'list') {
        const limit = Math.max(1, Math.min(100, Number(args?.limit) || 20));
        // 记忆审查（2026-12-04 落地）：非主人调用时
        //   ① 不允许翻全库（否则群友一句"列出来"就能看别人的记忆）；
        //   ② 正文里的手机号/证件/卡号/密码/密钥一律遮蔽 —— 与召回注入同一套规则。
        const asker = String(env?.message?.senderId || env?.caps?.peer?.peerId || '');
        const isOwner = ownerIds().has(asker);
        // 拿不到当前会话时只能看全库，并在抬头里说明，不能假装"这个会话"
        const wantAll = String(args?.scope || '').trim().toLowerCase() === 'all';
        if (wantAll && !isOwner) {
          return { ok: false, msg: '全库记忆只有主人能看；这里只能看当前会话（去掉 scope=all 即可）。' };
        }
        const all = wantAll || !here;
        let items = listAll(root, { limit: all ? limit : Math.min(500, limit * 5), scopeFilter: all ? '' : here });
        if (!all && here) items = items.filter((x) => x.scope === here);
        items = items.slice(0, limit);
        if (items.length === 0) {
          return { ok: true, msg: all ? '记忆库还是空的。' : `这个会话还没有记忆（${here}）。` };
        }
        const lines = items.map((x, i) => {
          const body = isOwner ? String(x.text || '') : redactSensitive(x.text);
          return `${i + 1}. [${x.id}] ${scopeLabel(x.scope)}·${x.kind || '?'} ${fmtTs(x.ts)}${x.subj ? '（' + x.subj + '）' : ''}：${body}`;
        });
        const head = all
          ? `全库最近 ${items.length} 条${here ? '' : '（当前会话未知，按全库列出）'}：`
          : `这个会话最近 ${items.length} 条（${here}）：`;
        return { ok: true, msg: head + '\n' + lines.join('\n') };
      }

      if (action === 'forget') {
        const id = String(args?.id || '').trim();
        const needle = String(args?.text || '').trim();
        if (!id && !needle) return { ok: false, msg: 'id 或 text 至少给一个（先 list 看）' };
        if (id) {
          const ok = forgetAnywhere(root, id);
          return { ok, msg: ok ? `已删 ${id}` : `没找到 ${id}（先 list 看 id）` };
        }
        // 按原文找：只在本会话里找，避免误删别人的记忆
        const pool = listAll(root, { limit: 500, scopeFilter: here });
        const hit = pool.find((x) => String(x.text || '').includes(needle) && (!here || x.scope === here));
        if (!hit) return { ok: false, msg: `本会话里没找到包含「${needle}」的记忆` };
        const ok = forgetAnywhere(root, hit.id);
        const shown = ownerIds().has(String(env?.message?.senderId || env?.caps?.peer?.peerId || '')) ? hit.text : redactSensitive(hit.text);
        return { ok, msg: ok ? `已删 [${hit.id}] ${shown}` : `删除失败：${hit.id}` };
      }

      return { ok: false, msg: `不认识的 action: ${action}（add | list | forget）` };
    } catch (e) {
      log.warn?.(`[memory-tool] 异常: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, msg: '记忆操作出错了（已忽略，不影响聊天）' };
    }
  },
};

/** 便于外部脚本复用：把一个 scope 的记忆直接灌进去（不做收件箱） */
export async function rememberInto(root, scope, text, kind = 'fact', subj = '') {
  const cfg = loadConfig(root);
  return remember(root, scope, { text, kind, subj }, cfg);
}
