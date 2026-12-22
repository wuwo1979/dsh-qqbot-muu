/**
 * voice-queue.mjs —— 语音发件箱
 *
 * ★ 为什么需要它（真机 bug）：
 *   `tools/voice.mjs` 里直接调 `globalThis[Symbol.for('im-qqbot.outbound')].sendMedia()`，
 *   而那条通道靠**模块内的 lastCtx** 拿 sender/target。工具是在"回合进行中"被调用的，
 *   此时这一回合的出站链可能还没跑过（尤其重启后第一条消息）⇒ lastCtx === null
 *   ⇒ sendMedia 返回 false ⇒ 她只能回一句"语音发送失败（可能没有可回复的会话）"。
 *
 *   正确做法：工具只**排进发件箱**，由出站扩展在 `phase === 'turnEnd'` 时用
 *   **当前回合作主的 ctx**（自带 sender/target）补发。
 *
 * ★ 2026-12-19 修复「跨会话串台」（U2 离线实验实证）：
 *   旧版队列文件是**全局一个** `{dataRoot}/.qqbot/voice-queue.json`，条目里只有
 *   `{path,text,voice,bytes,ts}`，**不带任何会话标识**；而 `outbox.mjs` 取出全部
 *   条目后，用**当前回合**的 `ctx.sendMedia()` 逐条补发。后果（已用假数据根复现）：
 *     · A 群那条语音直发失败留在队列 → B 群的下一个 turnEnd 先跑到
 *       ⇒ **A 群的语音被发进 B 群**（把私聊内容发到群里，属于越权外泄）；
 *     · 与此同时 A 群自己那次 `drain()` 拿到空数组 ⇒ **A 群的语音永久丢失**。
 *   修法：条目带上 `scope`（会话指纹），`drain(dataRoot, scope)` 只取本会话的，
 *   别家的一条都不碰。**兼容老数据**：没有 `scope` 的旧条目一律视为
 *   `LEGACY_SCOPE`，既不会被任何会话误发，也不会阻塞新条目（有 TTL 兜底）。
 *
 * 文件：`{dataRoot}/.qqbot/voice-queue.json`（数组，最多 6 条/会话，超 10 分钟自动丢弃）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_ITEMS = 6;
const MAX_AGE_MS = 10 * 60 * 1000;
/** 老条目（没有 scope 字段）的归属：谁都不认领，只等 TTL 作废。 */
export const LEGACY_SCOPE = '__legacy__';

export function queueFile(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot', 'voice-queue.json');
}

function readRaw(dataRoot) {
  try {
    const p = queueFile(dataRoot);
    if (!existsSync(p)) return [];
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}

function writeRaw(dataRoot, arr) {
  const p = queueFile(dataRoot);
  mkdirSync(dirname(p), { recursive: true });
  // ★ 原子替换：先写同目录临时文件再 rename。
  //   直接 writeFileSync 到目标文件时，写到一半崩溃会留下**半截 JSON**，
  //   而 readRaw 的 catch 把它当成 [] ⇒ 队列里的语音**全部静默消失**。
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(arr, null, 0), 'utf8');
    renameSync(tmp, p);
    return true;
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* noop */ }
    throw e;
  }
}

function fresh(items) {
  const now = Date.now();
  return items.filter((it) => it && it.path && Number(now - Number(it.ts || 0)) < MAX_AGE_MS);
}

/**
 * 会话指纹：同一个会话（群 / 私聊 / 频道）必须得到稳定且互不相同的值。
 * 拿不到任何身份时返回空串 —— 调用方据此**拒绝入队**，宁可不发也不能发错地方。
 *
 * 实测来源（`dist/features/ext-capabilities.js`）：
 *   · `caps.peer = { scope, peerId }`     （:329，主要来源）
 *   · `caps.reply = { scope, targetId, ..}`（:258-259）
 *   · `caps.user.openid`                  （:324）
 *   `caps` **没有**顶层 sessionId，也没有 sender/replyTarget 透出 —— 别按老习惯取。
 */
export function scopeOf(src) {
  const s = src && typeof src === 'object' ? src : {};
  // ★ 2026-12-20 U2-VOICE 修复：必须带**账号维度**。
  //   旧版只拼 `scope:peerId` ⇒ 两个账号共用 dataRoot 时（A 群 id 恰好都叫 "fake"），
  //   A 入队的语音会被 B 的 turnEnd 取走并**用 B 的通道发出去**。
  //   账号来源按可信度取：ns（命名空间）> accountId > botId > 实例 id。
  //   取不到就只能拼 "?"，但**不同账号绝不会再撞成同一个键**（各自拿到的 ? 仍是同一个
  //   串，所以这里改用""，交给调用方 fail-closed，而不是伪造一个共同归属）。
  const who = ['ns', 'accountId', 'account', 'botId', 'selfId', 'instanceId']
    .map((k) => String(s[k] || '').trim())
    .find(Boolean) || '';
  const tag = (base) => (who ? `${who}|${base}` : base);

  // ① 出站 ctx.target = { scope, targetId, msgId }（makeOutboundCtx:192 原样透传）
  //    以及 caps.peer / caps.reply（ext-capabilities.js:329 / :258-259）
  for (const k of ['target', 'peer', 'reply']) {
    const p = s[k];
    if (p && typeof p === 'object') {
      const sc = String(p.scope || '').trim();
      const id = String(p.targetId || p.peerId || '').trim();
      if (sc && id) {
        // 条目自身也可能带账号（peer.accountId），优先于外层
        const inner = ['ns', 'accountId', 'account', 'botId', 'selfId']
          .map((kk) => String(p[kk] || '').trim())
          .find(Boolean) || who;
        // ★ 外层账号也必须生效：`{ns:'A', target:{scope:'group',targetId:'fake'}}`
        //   这种形态账号在**外层**，旧写法只看 p 内部会漏掉 → 退回 group:fake 又撞键。
        return inner ? `${inner}|${sc}:${id}` : `${sc}:${id}`;
      }
    }
  }
  // ② 宿主直接给的会话键
  for (const k of ['sessionId', 'sessionKey', 'conversationId', 'chatKey', 'targetKey']) {
    const v = String(s[k] || '').trim();
    if (v) return tag(v);
  }
  // ③ 退而求其次：sender + target 组合
  const sender = String(s.sender || s.senderId || s.userId || s.actorOpenid || '').trim();
  const target = String(s.target || s.targetId || s.groupId || s.channelId || '').trim();
  if (target) return tag(`${sender}@${target}`);
  if (sender) return tag(`${sender}@dm`);
  return '';
}

/** 排一条语音进发件箱；返回排完后的条数。必须给 scope，否则拒绝。 */
export function enqueue(dataRoot, item = {}, scope = '') {
  const path = String(item.path || '').trim();
  if (!path) return { ok: false, msg: 'path 为空' };
  const sc = String(scope || item.scope || '').trim();
  if (!sc) return { ok: false, msg: '缺少会话标识，拒绝入队（宁可漏发也不能发错会话）' };
  // ★ 只读一次。旧版读了两次（第 100 行和第 111 行各一次），
  //   两次之间别人新入队的条目会在第二次读里被当成 "others" 原样带回，
  //   但如果第一次读之后文件被截断/替换，两次的服务视图不一致 ⇒ 可能覆盖掉别人刚写的。
  const snapshot = fresh(readRaw(dataRoot));
  const items = snapshot.filter((it) => String(it.scope || LEGACY_SCOPE) === sc);
  items.push({
    path,
    text: String(item.text || '').slice(0, 200),
    voice: String(item.voice || ''),
    bytes: Number(item.bytes || 0),
    scope: sc,
    ts: Date.now(),
  });
  while (items.length > MAX_ITEMS) items.shift();
  // 别的会话的条目原样留着（别家的事别家收）
  const others = snapshot.filter((it) => String(it.scope || LEGACY_SCOPE) !== sc);
  try {
    writeRaw(dataRoot, others.concat(items));
  } catch (e) {
    return { ok: false, msg: `入队写盘失败: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { ok: true, n: items.length };
}

/**
 * 取走**本会话**全部待发（并清空本会话的），别家的一条不碰。
 * 不给 scope ⇒ 返回空数组（不回退成"全取"，那正是串台的成因）。
 *
 * ★ 2026-12-20 U2-VOICE：**别再用它做"取出即发送"**。
 *   它取走的同时就写盘清空，而 outbox 是在 `await next()` **之前**调它的 ⇒
 *   正文发送抛错/超时、或 sendMedia 抛错时，这几条语音**既没发出去、也不在队列里了**
 *   （旧 outbox 还 `catch` 掉异常，连日志都只是一行 warn）。发件箱从此改成
 *   「先 claim 打标记 → 发成功再 ack / 失败再 release」。drain 保留给纯管理场景（清空/调试）。
 */
export function drain(dataRoot, scope = '') {
  const sc = String(scope || '').trim();
  if (!sc) return [];
  const all = fresh(readRaw(dataRoot));
  const mine = all.filter((it) => String(it.scope || '') === sc);
  if (!mine.length) {
    // 没有本会话的，但要顺手把过期条目清掉（别无限堆）
    const nowAll = readRaw(dataRoot);
    if (all.length !== nowAll.length) { try { writeRaw(dataRoot, all) } catch { /* noop */ } }
    return [];
  }
  const rest = all.filter((it) => String(it.scope || '') !== sc);
  // ★ 写盘失败**不能**假装取走了：那样条目还在文件里，调用方却以为已清空 ⇒ 会双发。
  //   写不进去就如实抛错，让调用方知道"没取到"。
  writeRaw(dataRoot, rest);
  return mine;
}

/**
 * claim：把本会话的待发条目**打上领取标记**并返回，但**不从队列删除**。
 * 只有 ack() 成功才算发完；release() 把标记清掉，条目回到可发状态。
 *
 * 为什么要"标记"而不是"取出"：发出去之后才失败（超时/对端拒收后进程崩）
 * 属于**状态未知**，既不能盲目重发（会双发），也不能当没发生（会丢件）。
 * 标记里带时间戳，超过 CLAIM_TTL 的标记视为"上次那进程已经死了"，允许别人再领。
 */
const CLAIM_TTL_MS = 90 * 1000;

export function claim(dataRoot, scope = '') {
  const sc = String(scope || '').trim();
  if (!sc) return { ok: false, items: [], msg: '缺少会话标识' };
  const all = fresh(readRaw(dataRoot));
  const now = Date.now();
  const mine = [];
  const marked = all.map((it) => {
    if (String(it.scope || '') !== sc) return it;
    const at = Number(it.claimAt || 0);
    // 已被别人领取且还没过期 ⇒ 跳过（避免 send 与 turnEnd 两个钩子同时领同一条）
    if (at && now - at < CLAIM_TTL_MS) return it;
    const next = { ...it, claimAt: now };
    mine.push(next);
    return next;
  });
  if (!mine.length) return { ok: true, items: [] };
  try {
    writeRaw(dataRoot, marked);
  } catch (e) {
    // 打标记失败 ⇒ 说明没领到，绝不返回"待发"（否则调用方会发，而队列里还留着 ⇒ 双发）
    return { ok: false, items: [], msg: `领取标记写盘失败: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { ok: true, items: mine };
}

/** 发送确认：把这些条目从队列里真正删掉。返回是否写盘成功。 */
export function ack(dataRoot, items = []) {
  const paths = new Set((Array.isArray(items) ? items : []).map((it) => String(it?.path || '')));
  if (!paths.size) return { ok: true, removed: 0 };
  const all = fresh(readRaw(dataRoot));
  // 按 path + ts 双键匹配，避免同名路径的两条被一起删掉
  const key = (it) => `${String(it?.path || '')}#${String(it?.ts || '')}`;
  const dead = new Set((Array.isArray(items) ? items : []).map(key));
  const rest = all.filter((it) => !dead.has(key(it)));
  const removed = all.length - rest.length;
  try {
    writeRaw(dataRoot, rest);
    return { ok: true, removed };
  } catch (e) {
    // 写盘失败：条目还在，下次 claim 会重新领到 ⇒ 可能双发，但**不丢件**。
    // 调用方据此记日志（宁可重发也不要静默消失）。
    return { ok: false, removed: 0, msg: e instanceof Error ? e.message : String(e) };
  }
}

/** 释放领取标记：明确失败（确定没发出去）时把条目放回可发状态。 */
export function release(dataRoot, items = []) {
  const key = (it) => `${String(it?.path || '')}#${String(it?.ts || '')}`;
  const back = new Set((Array.isArray(items) ? items : []).map(key));
  if (!back.size) return { ok: true };
  const all = fresh(readRaw(dataRoot));
  let changed = false;
  const rest = all.map((it) => {
    if (!back.has(key(it))) return it;
    changed = true;
    const { claimAt, ...released } = it;
    return released;
  });
  if (!changed) return { ok: true };
  try {
    writeRaw(dataRoot, rest);
    return { ok: true };
  } catch (e) {
    return { ok: false, msg: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 只看不取。
 *   pending(root, scope)  → 本会话条目数组（老签名，保持不变）
 *   pending(root)         → **所有会话**的条目数组（管理视角）
 *
 * ★ 2026-12-20 U2-VOICE：旧版 `pending(root)` 不带 scope 直接返回 []，
 *   而 `tools/voice.mjs` 的 `action=status` 恰好就是 `pending(root)` ⇒
 *   **队列里明明有 3 条，status 永远显示 0 条**。
 *   不带 scope = 管理员视角（看全部），不是"没有身份"。
 */
export function pending(dataRoot, scope = '') {
  const sc = String(scope || '').trim();
  const all = fresh(readRaw(dataRoot));
  if (!sc) return all;
  return all.filter((it) => String(it.scope || '') === sc);
}

/**
 * 当前**有权查看**的待发摘要：没有身份就返回明确原因，不返回"0 条"冒充健康。
 * tools/voice.mjs 的 status 用它，避免"看不到"被读成"没有"。
 */
export function pendingReport(dataRoot, scope = '') {
  const sc = String(scope || '').trim();
  if (!sc) {
    const all = pending(dataRoot);
    return {
      ok: true, identified: false, n: all.length, items: all,
      note: '未拿到会话身份：下面是**全部会话**的待发（管理视角，不能据此判断"本会话没有"）',
    };
  }
  const items = pending(dataRoot, sc);
  return { ok: true, identified: true, scope: sc, n: items.length, items };
}
