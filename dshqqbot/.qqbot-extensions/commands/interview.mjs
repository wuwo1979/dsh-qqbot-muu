/**
 * 面试.mjs —— QQ 聊天里的模拟面试官（2026-11-10，v0.1.6 新增）
 *
 * 为什么是「命令 + 文本」而不是「拦截普通聊天」：
 *   入站扩展只有「改写 / 消灭」两种手段，**没有"直接回一句"的能力**（见 dist/features/ext-inbound.js 的动作表）。
 *   靠改写喂给模型去演面试官，既烧 token 又会跑题；聊天记录里还会留下"用户在答题"的半截对话。
 *   ⇒ 做成显式命令：练习时你自己输入 /答，面试内容不进群历史、不进模型上下文。
 *
 * 隐私（重要）：
 *   · 题目、你的回答、评分 **只落本机** `secrets/interview/sessions/<sid>/`；
 *   · 命令回复里**不出现任何绝对路径**，只说"记在本机"；
 *   · 保留策略由 `secrets/interview/config.json` 的 privacy/retention 控制（默认 14 天后归档）。
 *
 * 命令：
 *   /面试              开一场（回开场白 + 规则）
 *   /面试开始 或 /下一题 出题 / 下一题
 *   /答 <你的回答>      作答（支持追问）
 *   /面试点评          看当前进度与评分
 *   /面试结束          收摊 + 结语
 *
 * ⚠️ 文件名/命令名别和宿主的 `/bot-restart` 之类撞车（撞了会 duplicate name 把网关炸掉）。
 */
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;

function cn(v) { return v === undefined || v === null ? '' : String(v); }

/** 扩展数据根（与其它命令同口径：caps.paths.dataRoot → 本文件上两级） */
function dataRootOf(ctx) {
  try {
    const caps = ctx?.caps ?? ctx ?? {};
    const p = caps?.paths ?? {};
    const cand = p.dataRoot ?? caps.dataRoot ?? ctx?.dataRoot ?? '';
    if (cand) return String(cand);
  } catch { /* ignore */ }
  try {
    return decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/[\\/]+$/, '');
  } catch { return ''; }
}

/** 会话标识：谁在哪个会话里练（私聊=人，群聊=群） */
/**
 * 会话归属键 = 作用域 + 发起人。
 *
 * 以前只用了 `scope:群号`，**没带 senderId** —— 同群两个人的练习共用一个键：
 *   A 开了一场，B 发 /面试结束 就把 A 的会话收掉了，A 再 /答 就提示"先开一场"；
 *   反过来 B 发 /面试 也会拿到 A 的进度。这是隐私问题，不只是体验问题。
 * 现在任何"结束/点评/作答"都必须由**开这一场的人**来触发。2026-12-24 修。
 */
function whoOf(ctx) {
  const mc = ctx?.message ?? {};
  const rt = ctx?.replyTarget ?? {};
  const pe = ctx?.peer ?? {};
  const scope = cn(rt.scope || ctx?.scope || pe.scope || mc.kind || ((mc.groupOpenid || pe.groupId || pe.peerId) ? 'group' : 'c2c')) || 'c2c';
  const target = cn(mc.groupOpenid || rt.targetId || pe.groupId || mc.senderId || pe.openid || 'unknown');
  const sender = cn(mc.senderId || pe.openid || rt.senderId || 'unknown');
  // 同一台机器跑两个 bot 时，只按「作用域+发起人」建键会让两个 bot 共用一条记录：
  // A 开的那场 B 也能结束。机器维度必须一起进键。2026-12-24 修。
  const acct = cn(ctx?.accountId || ctx?.appId || '');
  return `${acct}${acct ? '|' : ''}${scope}:${target}:${sender}`;
}

/** 从上下文里取出"谁"：用于归属校验的 {accountId, senderId} */
function actorOf(ctx) {
  const mc = ctx?.message ?? {};
  const pe = ctx?.peer ?? {};
  return {
    accountId: cn(ctx?.accountId || ctx?.appId || ''),
    senderId: cn(mc.senderId || pe.openid || ''),
  };
}

/** 进行中的面试（文件落盘：命令可能被实例化成两份模块，模块变量不可信） */
async function activeFile(root) {
  const { join } = await import('node:path');
  return join(root, '.qqbot', 'interview-active.json');
}

async function readActive(root) {
  try {
    const { readFileSync } = await import('node:fs');
    const j = JSON.parse(readFileSync(await activeFile(root), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

async function writeActive(root, all) {
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    const f = await activeFile(root);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(all, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

/**
 * 「刚收摊的那一场」单独存。
 * /面试结束 说好了可以发 /面试点评 看总评，所以得记住是谁的哪一场；
 * 但如果把这条记进活跃表，活跃表里就混着死会话，/面试 也会撞上它。
 * 分开放：活跃表只管在练的，这个文件只管"最近一次收摊"给点评兜底。2026-12-24 修。
 */
async function lastFile(root) {
  const { join } = await import('node:path');
  return join(root, '.qqbot', 'interview-last.json');
}

async function readLast(root) {
  try {
    const { readFileSync } = await import('node:fs');
    const j = JSON.parse(readFileSync(await lastFile(root), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

async function writeLast(root, all) {
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    const f = await lastFile(root);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(all, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

/**
 * 读-改-写串行化。两个人同时发 /面试 时，各自 readActive 拿到同一份旧表、
 * 各自塞进自己那条再写回，后写的把先写的顶掉 —— 活跃表里就只剩一条。
 * 落盘文件是全局的，所以锁也要按文件（root）串行。2026-12-24 修。
 */
const ACTIVE_LOCKS = new Map();
async function withActiveLock(root, fn) {
  const key = String(root || '');
  const prev = ACTIVE_LOCKS.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  ACTIVE_LOCKS.set(key, prev.then(() => mine));
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (ACTIVE_LOCKS.get(key) === mine) ACTIVE_LOCKS.delete(key);
  }
}

/** 在锁内读表、改表、写回；fn 返回 false 表示不用写。 */
async function mutateActive(root, fn) {
  return withActiveLock(root, async () => {
    const all = await readActive(root);
    const out = await fn(all);
    if (out !== false) {
      try { await writeActive(root, all); } catch { /* 写不进去由调用方决定提示 */ }
    }
    return out;
  });
}

/** 把 publicState 渲染成一条 QQ 文本（不打印路径、不打印分数表以外的内部字段） */
function render(st, fallback = '') {
  const say = cn(st?.say).trim();
  if (st?.stage === 'ended') {
    // 面试核心的结束语是给**网页通话窗口**写的（"复盘放在通话窗口里了"），
    // QQ 里没有那个窗口 ⇒ 自己给一句，别让用户去找不存在的东西。
    return [say && !/复盘|通话窗口|重新开始/.test(say) ? say : '这场就到这里，辛苦啦。', '', '想再练一轮发 `/面试`；看总评发 `/面试点评`（这场已结束也能看）。'].join('\n');
  }
  const q = st?.question;
  if (say) {
    const lines = [say];
    // say 里没有题目正文时才补（有的模板把题目直接写进 say）
    if (q?.text && !say.includes(cn(q.text).slice(0, 12))) {
      lines.push('');
      lines.push(`📌 ${cn(q.text)}`);
    }
    if (q) lines.push('', '答题发 `/答 你的回答`，跳过发 `/下一题`。');
    else if (st?.stage === 'opening') lines.push('', '说 `/面试开始` 我们就开始。');
    return lines.join('\n');
  }
  if (q?.text)
    return [`📌 ${cn(q.text)}`, '', '答题发 `/答 你的回答`。'].join('\n');
  return fallback;
}

export default {
  // '面试开始' 必须在这里：下面 /面试点评 的空进度分支会提示"发 `/面试开始` 出第一题"，
  //   之前没注册这个别名，用户照提示发出去命令根本不认（文案与实现不一致）。2026-12-24 修。
  name: ['面试', '面试开始', 'interview', '答', '下一题', '面试结束', '面试点评'],
  description: '模拟面试官：/面试 或 /面试开始 开场，/答 作答，/下一题 跳过，/面试点评 看评分，/面试结束 收摊',
  usage: '/面试 | /面试开始 | /答 <回答> | /下一题 | /面试点评 | /面试结束',

  async handler(ctx) {
    const cmd = cn(ctx?.command?.name || '').toLowerCase();
    const raw = cn(ctx?.command?.raw).trim();
    const root = dataRootOf(ctx);
    if (!root)
      return { kind: 'text', content: '呜…本鲸找不到自己的数据目录，这场先欠着。' };

    // 模块开关（设置页 ⑬ 写 .qqbot/modules.state.json）：关掉面试就**不许再建会话**。
    //   以前这里是真空的 —— 关掉只在 UI 上变灰，命令行照样开会话、照样落盘。
    //   判定口径统一走 lib/module-gate.mjs（与 settings-host.js 一致，避免设置页显示与实际不一致）。
    //   开关读不出来时 module-gate 自己按 effect 分级（interview=content → 保守拒绝）。2026-12-24 修。
    try {
      const gate = await import('../lib/module-gate.mjs');
      const opts = { dataRoot: root };
      if (!gate.isModuleOn('interview', opts))
        return { kind: 'text', content: gate.closedMessage('interview', opts) || '面试模块现在是关着的。' };
    }
    catch { /* 闸门模块自身坏了不连坐：面试是本地、不外发的功能，退回"放行"而不是把功能锁死 */ }

    let core;
    try {
      core = await import('../lib/interview-core.mjs');
    }
    catch (err) {
      return { kind: 'text', content: `呜…面试模块没装好（${err instanceof Error ? err.message : String(err)}）。` };
    }

    // 从这里开始要读改活跃表，整段串行（并发两人同时 /面试 时不会互相顶掉）
    return withActiveLock(root, async () => {
    const who = whoOf(ctx);
    const all = await readActive(root);
    // 兼容旧格式：升级前 key 是 `scope:target`（不含发起人）。那时同群两个人共用一条记录，
    //   谁是主人已经查不出来了 —— 所以**不自动认领**，直接按"无主"处理，让本人重开一场。
    //   老逻辑会把旧键整个认领给"下一个发话的人"，等于同群谁先说一句就接管了别人在练的场。2026-12-24 修。
    // 新键格式 `${acct}|${scope}:${target}:${sender}`；旧键格式 `${scope}:${target}`（两段，无账号）。
    //   先把账号前缀切掉，再看剩下几段：3 段=新键，2 段=旧键。
    const legacyKey = (() => {
      const noAcct = who.includes('|') ? who.slice(who.indexOf('|') + 1) : who;
      const parts = noAcct.split(':');
      return parts.length === 3 ? `${parts[0]}:${parts[1]}` : '';
    })();
    if (legacyKey && all[legacyKey]) {
      const legacy = all[legacyKey];
      const tracked = legacy && legacy.sid ? core.loadSession(root, legacy.sid) : null;
      const owner = tracked && tracked.owner && typeof tracked.owner === 'object' ? tracked.owner : null;
      const me = actorOf(ctx);
      // 只有会话里确实记着"就是我开的"才敢接过来；记不住主人就丢掉这条旧记录
      if (owner && owner.senderId && owner.senderId === me.senderId && (!owner.accountId || owner.accountId === me.accountId)) {
        if (!all[who]) all[who] = legacy;
        delete all[legacyKey];
        try { await writeActive(root, all); } catch { /* 迁移失败不影响本次使用 */ }
      } else {
        delete all[legacyKey];
        try { await writeActive(root, all); } catch { /* 清掉旧的也没事 */ }
      }
    }
    const cur0 = all[who] && Number(all[who].at || 0) + SESSION_TTL_MS > Date.now() ? all[who] : null;
    const cur = cur0;

    // ── 结束 ──
    if (cmd === '面试结束') {
      if (!cur) return { kind: 'text', content: '这会儿没有在练的面试。发 `/面试` 开一场？' };
      try {
        const st = core.endSession(root, cur.sid, { actor: actorOf(ctx) });
        // 活跃表里删掉（它不再"在练"），另外记一笔"最近收摊的"给 /面试点评 兜底：
        //   render 里答应过"发 /面试点评 看总评"，删干净就兑现不了。2026-12-24 修。
        delete all[who];
        await writeActive(root, all);
        const last = await readLast(root);
        last[who] = { sid: cur.sid, at: Date.now() };
        await writeLast(root, last);
        return { kind: 'text', content: render(st) };
      }
      catch (err) {
        return { kind: 'text', content: `收摊没成功：${err instanceof Error ? err.message : String(err)}` };
      }
    }

    // ── 点评 / 进度 ──
    if (cmd === '面试点评') {
      // 优先看在练的；没有就看"最近收摊的"那一场
      const lastMap = cur0 ? null : await readLast(root);
      const target = cur0 || (lastMap && Number(lastMap[who]?.at || 0) + SESSION_TTL_MS > Date.now() ? lastMap[who] : null);
      if (!target) return { kind: 'text', content: '这场还没开。发 `/面试` 我当面试官。' };
      try {
        const s = core.loadSession(root, target.sid);
        if (!s) return { kind: 'text', content: '这场没读到（可能设了不留会话日志）。' };
        const done = Array.isArray(s.answers) ? s.answers.filter((a) => a && a.chunks && a.chunks.length) : [];
        const lines = [`已答 ${done.length} 题 · 当前阶段：${s.stage === 'asking' ? '提问中' : s.stage === 'followup' ? '追问中' : s.stage === 'ended' ? '已结束' : '开场'}`];
        for (const a of done.slice(-5)) {
          const score = Number(a.score);
          lines.push(`· ${cn(a.categoryName || a.categoryId)} ${Number.isFinite(score) ? `— ${score} 分` : ''}${cn(a.comment) ? `：${cn(a.comment)}` : ''}`.trim());
        }
        if (!done.length) lines.push('还没答，发 `/面试开始` 出第一题。');
        return { kind: 'text', content: lines.join('\n') };
      }
      catch (err) {
        return { kind: 'text', content: `没读到进度：${err instanceof Error ? err.message : String(err)}` };
      }
    }

    // ── 作答 ──
    if (cmd === '答') {
      if (!cur) return { kind: 'text', content: '先发 `/面试` 开一场，再 `/答 ...` 才有题目。' };
      if (!raw) return { kind: 'text', content: '要答什么呀？`/答 你的回答`。' };
      try {
        const st = await core.submitAnswer(root, cur.sid, raw);
        all[who] = { sid: cur.sid, at: Date.now() };
        await writeActive(root, all);
        return { kind: 'text', content: render(st) };
      }
      catch (err) {
        return { kind: 'text', content: `这句没记上：${err instanceof Error ? err.message : String(err)}` };
      }
    }

    // ── 出题 / 下一题 ──
    if (cmd === '下一题') {
      if (!cur) return { kind: 'text', content: '先发 `/面试` 开一场。' };
      try {
        const st = core.proceed(root, cur.sid);
        all[who] = { sid: cur.sid, at: Date.now() };
        await writeActive(root, all);
        if (st.stage === 'ended') {
          delete all[who];
          await writeActive(root, all);
        }
        return { kind: 'text', content: render(st) };
      }
      catch (err) {
        return { kind: 'text', content: `出题卡住了：${err instanceof Error ? err.message : String(err)}` };
      }
    }

    // ── /面试：开场（有进行中的就报进度，绝不推进）──
    //   老写法这里调 proceed()，重复发一次 /面试 就把第 1 题顶成第 2 题，
    //   练习的人只是想把窗口叫回来，题目却被跳了。2026-12-24 修。
    if (cur) {
      try {
        const now = core.getState(root, cur.sid);
        // 「/面试开始」的语义是"出第一题"：只在还没出题（opening）时推进，其余阶段绝不重复推进
        const wantStart = cmd === '面试开始' || /^开始/.test(raw);
        if (wantStart && now.stage === 'opening') {
          const st = core.proceed(root, cur.sid);
          all[who] = { sid: cur.sid, at: Date.now() };
          await writeActive(root, all);
          return { kind: 'text', content: render(st) };
        }
        all[who] = { sid: cur.sid, at: Date.now() };
        await writeActive(root, all);
        const head = now.stage === 'asking' || now.stage === 'followup'
          ? `已经在练了，第 ${(now.question && now.question.index) || '?'} 题接着答就好。答完发 \`/答 你的回答\`，跳过发 \`/下一题\`。`
          : '已经在练了，接着来就好。';
        return { kind: 'text', content: render(now, head) };
      }
      catch { /* 会话坏了就重开 */ }
    }

    try {
      // 可选模式：/面试 教资 | /面试 英语 | /面试 quiz …
      const want = raw.split(/\s+/)[0] || '';
      const st = core.createSession(root, want ? { mode: want, owner: actorOf(ctx) } : { owner: actorOf(ctx) });
      all[who] = { sid: st.sid, at: Date.now() };
      const saved = await writeActive(root, all);
      const tail = saved ? '' : '\n（进度存不下来，这一场只在本轮有效）';
      return { kind: 'text', content: render(st) + tail };
    }
    catch (err) {
      return { kind: 'text', content: `开场失败：${err instanceof Error ? err.message : String(err)}` };
    }
    }); // end withActiveLock
  },
};
