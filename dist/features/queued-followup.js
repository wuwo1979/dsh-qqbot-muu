import {budget,reserveTurn,submitTurn,releaseTurn,retired} from './resource-budget.js';
/**
 * queued-followup.js — 跨入口「排队消息合并」（2026-12-13）
 *
 * 背景（群聊里 AI 间互查出来的真问题）：
 *   QQ 入站有自己的 debounce 窗口，但**其它入口**都是直接 `agent.followup()`：
 *     · 群管事件 / 轮询 → group-hub.wakeSessionAgent
 *     · 定时任务 / 主动问候 → session-manager.injectToPeer
 *     · 扩展的 appendWake / 跨会话投递 → ext-capabilities
 *     · 提问卡片回执 → qq-user-questions
 *   宿主在「回回合正在进行」时会把每个 followup 都排进队列，回合结束后**逐条**开新回合 ——
 *   于是同一件事被回好几次，用户看到的就是「排队消息堆积 + 一个问题回两次」。
 *
 * 这个模块把「同会话的待发消息」合成一条：
 *   · 短窗口（默认 700ms）内进来的多条 → 按顺序拼成一条 followup；
 *   · 回合还在跑 → 不硬塞，等回合结束（有 record.turnActive / agent.whenIdle 两种判据）；
 *   · 忙碌超过 90 秒只告警，继续合并到 turn/end；
 *   · 相同正文在去重窗口（默认 30s）内只发一次（定时/跨会话重复触发不会叠）。
 *
 * 纪律：
 *   · 永不抛出（发送失败只 warn，消息放回队首，不丢）；
 *   · 定时器 unref，不拖住进程退出；
 *   · 不接管 QQ 真人入站（那条链有 debounce + inbound-dedupe，语义不同）。
 */
/**
 * `@deepseek-ai/dsh-llm` 是宿主的 peer 依赖，插件仓库本身不装它（npm 包里也不该带）。
 * 所以这里用**动态 import**：运行时由宿主解析；自测脚本可以传 `makeMessage` 工厂，完全绕开宿主。
 */
let _createUserMessage;
async function loadCreateUserMessage() {
    if (!_createUserMessage) {
        const m = await import('@deepseek-ai/dsh-llm');
        _createUserMessage = m.createUserMessage;
    }
    return _createUserMessage;
}
/** 攒批窗口：多条排队消息在这段时间内到达就合成一条 */
const DEFAULT_WINDOW_MS = 700;
/** 去重窗口：同一段正文在这段时间内只发一次 */
const DEFAULT_DEDUPE_MS = 30_000;
/** 忙碌告警周期，不是强制发送期限 */
const DEFAULT_MAX_WAIT_MS = 90_000;
/** 忙/失败后的重试间隔 */
const RETRY_MS = 1200;
/** 单条正文上限，避免把整段上下文塞进队列 */
import { mergedMessages, validDelivery, deferBeforeDispatch } from './catchup.js';
const MAX_ITEM_CHARS = 4000;
/** 合并后正文上限 */
const MAX_MERGED_CHARS = 8000;
/** sessionKey -> { items, agent, record, timer, sending, firstAt, lastSentAt, seen, opts } */
const queues = new Map();

function normText(v) {
  return String(v ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function pruneSeen(q, now) {
  if (!q.seen || q.seen.size === 0)
    return;
  const ttl = Number(q.opts?.dedupeMs ?? DEFAULT_DEDUPE_MS);
  if (ttl <= 0) {
    q.seen.clear();
    return;
  }
  for (const [text, ts] of q.seen) {
    if (now - ts >= ttl)
      q.seen.delete(text);
  }
  // 条数封顶：极端刷屏时别让去重表无限长
  const cap=budget.small?64:500;
  if (q.seen.size >= cap) {
    const oldest = [...q.seen.entries()].sort((a, b) => a[1] - b[1]).slice(0, q.seen.size - Math.floor(cap*.8));
    for (const [text] of oldest)
      q.seen.delete(text);
  }
}

function schedule(q, key, delay) {
  if (q.timer)
    clearTimeout(q.timer);
  q.timer = setTimeout(() => {
    q.timer = null;
    void drain(key);
  }, Math.max(0, delay));
  q.timer.unref?.();
}

/** 探测 agent 是否空闲：true=空闲 / false=忙 / null=没有 whenIdle 能力（无法判断） */
function probeIdle(agent, waitMs) {
  if (typeof agent?.whenIdle !== 'function')
    return Promise.resolve(null);
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, waitMs));
    timer.unref?.();
  });
  const idle = Promise.resolve()
    .then(() => agent.whenIdle())
    .then(result => result !== false)
    .catch(() => false);
  return Promise.race([idle, timeout]).finally(() => {
    if (timer)
      clearTimeout(timer);
  });
}

async function buildMessage(text, sourceKind, factory) {
  const create = typeof factory === 'function' ? factory : await loadCreateUserMessage();
  if (typeof create !== 'function')
    throw new Error('createUserMessage 不可用');
  return create({
    content: [{ type: 'text', text }],
    source: (sourceKind && sourceKind !== 'user' ? { kind: String(sourceKind) } : { kind: 'user' }),
  });
}

// 给每条消息保留首尾（纠正、取消往往在结尾），不要让前两条占满整个窗口。
function mergeTexts(items) {
  if (items.length === 1) return items[0].text;
  const intro = '[待回复消息，按时间先后] 请综合成一次回复，以后续更正或取消为准，避免分条重复回答。';
  let left = MAX_MERGED_CHARS - intro.length - items.length;
  const texts = items.map(item => item.text);
  const order = texts.map((_,i)=>i).sort((a,b)=>texts[a].length-texts[b].length);
  for (const [pos,i] of order.entries()) {
    const budget = Math.floor(left/(items.length-pos));
    if (texts[i].length > budget) {
      const tail = Math.floor((budget-1)*.6);
      texts[i] = texts[i].slice(0,budget-tail-1)+'…'+texts[i].slice(-tail);
    }
    left -= texts[i].length;
  }
  return [intro,...texts].join('\n');
}

async function drain(key) {
  const q = queues.get(key);
  if (!q || q.sending)
    return;
  if (retired(q.record)) {
    clearTimeout(q.timer);
    queues.delete(key);
    return;
  }
  q.sending = true;
  try {
    while (q.items.length > 0) {
      const agent = q.agent;
      if (!agent || typeof agent.followup !== 'function') {
        // agent 已失效（会话被回收/重启）：把消息丢掉没有意义，留在队里等下一次同 key 的
        // queueFollowup 带来新 agent；但也不想无限占内存 —— 清掉并留 warn。
        const dropped = q.items.length;
        q.items.length = 0;
        if (q.record)
          q.record.queuedFollowupPending = false;
        if (q.record)
          q.record.queuedFollowupKey = undefined;
        q.opts?.logger?.warn?.(`[queued-followup] agent 不可用，丢弃 ${dropped} 条排队消息 key=${key}`);
        break;
      }
      const rec = q.record;
      let busy = rec ? rec.turnActive === true : false;
      if (!busy && !rec) {
        const idle = await probeIdle(agent, 250);
        // 250ms 内没等到空闲 → 当作忙；没 whenIdle 能力（null）→ 只能直接发
        if (idle === false)
          busy = true;
        else if (idle === null && typeof agent.whenIdle === 'function')
          busy = true;
      }
      if (busy) {
        const waited = Date.now() - (q.firstAt || Date.now());
        const maxWait = Math.max(RETRY_MS, Number(q.opts?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS));
        if (waited >= maxWait && Date.now()-(q.warnAt||0)>=maxWait) {
          q.warnAt=Date.now();
          if (rec && typeof agent.whenIdle==='function') {
            const stamp=rec.lastInboundAt, sid=rec.sessionId, target=rec.replyTarget;
            const idle=await probeIdle(agent,300);
            if (idle===true && rec===q.record && q.agent===agent && queues.get(key)===q &&
                rec.sessionId===sid && rec.lastInboundAt===stamp && rec.replyTarget===target) {
              rec.turnActive=false;
              releaseTurn(rec);
              continue;
            }
          }
          q.opts?.logger?.warn?.(`[queued-followup] 回合仍忙，继续合并，未提交宿主 n=${q.items.length}`);
        }
        schedule(q,key,RETRY_MS);
        return;
      }
      // 极端刷屏仍需给每一项留出有效内容。剩余项等本轮结束。
      // Wait before taking the batch so messages arriving under load still merge.
      const lease=await reserveTurn(rec,agent);
      if (!lease || rec?.turnActive || q.agent!==agent || q.record!==rec || queues.get(key)!==q) {
        if (lease) releaseTurn(lease.owner,lease);
        if (queues.get(key)===q) {
          if (retired(q.record)) queues.delete(key);
          else schedule(q,key,RETRY_MS);
        }
        return;
      }
      const items = q.items.splice(0, 80);
      const text = mergeTexts(items);
      const oldTarget = rec?.replyTarget, oldRetry = rec?.retryCatchup;
      try {
        const options=q.opts;
        const retry=items.length===1 && options.sourceKind==='catchup' ? options.retryCatchup : undefined;
        const message = await buildMessage(text, options.sourceKind, options.makeMessage);
        if(retry?.delivery && (!validDelivery(retry.delivery) || q.items.length)){
          releaseTurn(lease.owner,lease);
          deferBeforeDispatch(retry.delivery);
          continue;
        }
        if (rec?.turnActive || q.agent!==agent || q.record!==rec || queues.get(key)!==q) {
          releaseTurn(lease.owner,lease);
          q.items.unshift(...items);
          if (queues.get(key)===q) schedule(q,key,RETRY_MS);
          return;
        }
        if (rec) {
          rec.retryCatchup=retry;
          const targets=items.flatMap(x=>x.targets || [x.target]).filter(Boolean);
          const last=targets.at(-1);
          if (last) {
            const ids=targets.filter(t=>t.scope===last.scope && t.targetId===last.targetId).map(t=>t.msgId).filter(Boolean);
            rec.replyTarget={...last,[mergedMessages]:[...new Set(ids)]};
          }
        }
        const pending=submitTurn(lease,message,q.opts?.logger);
        // A host may report admission asynchronously. Do not claim "sent" or clear the debounce
        // marker until it accepts; a rejection enters this same catch and restores the batch.
        if (pending) await pending;
        if (rec) {
          // 与真人入站同语义：发出去即算回合开始，debounce 见忙会继续攒消息
          rec.queuedFollowupPending = q.items.length>0;
          rec.queuedFollowupKey = q.items.length ? key : undefined;

          rec.lastInboundAt = Date.now();
        }
        q.firstAt = q.items.length ? Date.now() : 0;
        q.warnAt = 0;
        q.lastSentAt = Date.now();
        q.opts?.logger?.info?.(`[queued-followup] 已合并发送 key=${key} n=${items.length} chars=${text.length}`);
      }
      catch (err) {
        releaseTurn(lease.owner,lease);
        if (rec) {rec.replyTarget=oldTarget; rec.retryCatchup=oldRetry}
        // 发送失败：放回队首，等重试（消息不丢）
        q.items.unshift(...items);
        q.opts?.logger?.warn?.(`[queued-followup] followup 失败，稍后重试 key=${key}: ${err instanceof Error ? err.message : String(err)}`);
        schedule(q, key, RETRY_MS);
        return;
      }
      // 一次只发一条：这一条发出去后回合就忙了，后面的等回合结束再合并成下一条
      break;
    }
    // 发送期间又进来新消息 → 安排下一轮（回合忙会自然延后）
    if (q.items.length > 0)
      schedule(q, key, RETRY_MS);
    else if (q.record?.queuedFollowupPending)
      q.record.queuedFollowupPending = false;
    if (q.record && !q.record.queuedFollowupPending)
      q.record.queuedFollowupKey = undefined;
  }
  finally {
    q.sending = false;
    if (queues.get(key)===q && !q.items.length) {
      clearTimeout(q.timer);
      const ttl=Math.max(0,Number(q.opts?.dedupeMs ?? DEFAULT_DEDUPE_MS));
      q.timer=setTimeout(()=>{
        if (queues.get(key)===q && !q.items.length && !q.sending) queues.delete(key);
      },ttl);
      q.timer.unref?.();
    }
  }
}

/**
 * 排队/合并一条 followup。
 *
 * @param {object} opts
 * @param {any} opts.agent       目标 agent（必须有 followup）
 * @param {any} [opts.record]    本插件会话 record（有 turnActive / lastInboundAt）；没有也能用
 * @param {string} [opts.key]    会话键（默认 record.sessionKey / agent.session.id / agent.id）
 * @param {string} opts.text     正文
 * @param {object} [opts.logger]
 * @param {number} [opts.windowMs]   攒批窗口（默认 700ms）
 * @param {number} [opts.dedupeMs]   相同正文去重窗口（默认 30s，0=不去重）
 * @param {number} [opts.maxWaitMs]  回合忙时告警间隔（默认 90s）
 * @param {Function} [opts.makeMessage] 建 UserMessage 的工厂（默认动态 import 宿主的 createUserMessage）
 * @returns {'queued'|'dup'|'no-followup'|'no-key'|'overloaded'}
 */
export function queueFollowup(opts = {}) {
  const agent = opts.agent;
  const text = normText(opts.text);
  if (!agent || typeof agent.followup !== 'function')
    return 'no-followup';
  if (!text)
    return 'queued';
  const record = opts.record;
  if (retired(record)) return 'no-followup';
  const key = String(opts.key || record?.sessionKey || agent?.session?.id || agent?.id || '');
  if (!key)
    return 'no-key';
  const now = Date.now();
  let q = queues.get(key);
  if (!q && queues.size >= budget.backlog*2) {
    for (const [id,old] of queues) {
      if (!old.sending && !old.items.length) {
        clearTimeout(old.timer);
        queues.delete(id);
      }
    }
    if (queues.size >= budget.backlog*2) {
      opts.logger?.warn?.('[resource] 待发会话已满，拒绝新增会话');
      return 'overloaded';
    }
  }
  if (!q) {
    q = {
      items: [], agent, record, timer: null, sending: false,
      firstAt: 0, lastSentAt: 0, seen: new Map(), opts,
    };
    queues.set(key, q);
  }
  // 同一会话可能换了 agent 实例（热重载/自愈）→ 以最新一次调用为准
  q.agent = agent;
  q.record = record ?? q.record;
  if(opts.retryCatchup?.delivery && (q.items.length || q.sending)) return 'dup';
  if(q.items.length && q.opts?.retryCatchup?.delivery){
    deferBeforeDispatch(q.opts.retryCatchup.delivery);
    q.items.length=0;
  }
  q.opts = { ...opts, text:undefined };
  pruneSeen(q, now);
  const dedupeMs = opts.retryCatchup?.delivery ? 0 : Number(q.opts?.dedupeMs ?? DEFAULT_DEDUPE_MS);
  const itemText = text.length > MAX_ITEM_CHARS ? text.slice(0, 1999) + '…' + text.slice(-2000) : text;
  if (dedupeMs > 0) {
    const hit = q.seen.get(itemText);
    if (typeof hit === 'number' && now - hit < dedupeMs) {
      q.opts?.logger?.debug?.(`[queued-followup] 去重丢弃 key=${key}: ${text.slice(0, 30)}`);
      return 'dup';
    }
  }
  if (dedupeMs > 0)
    q.seen.set(itemText, now);
  // 已在队列里的一模一样正文不再塞第二份：dedupeMs 只拦“发出去之后”的重复，
  // 这条拦“还没发出去就被重复入队”（多入口/重试帧进来时常见）。
  if (q.items.some(x=>opts.replyTarget?.msgId ? x.target?.msgId===opts.replyTarget.msgId : x.text===itemText)) {
    q.opts?.logger?.debug?.(`[queued-followup] 队列内同文去重 key=${key}: ${text.slice(0, 30)}`);
    return 'dup';
  }
  if (q.items.length>=80) {
    // Preserve bounded context and all delivery ids while compacting a burst.
    const first=q.items.splice(0,40);
    q.items.unshift({text:mergeTexts(first),target:first.at(-1).target,
      targets:first.flatMap(x=>x.targets || [x.target]).filter(Boolean).slice(-160)});
  }
  q.items.push({text:itemText,target:opts.replyTarget});
  if (!q.firstAt)
    q.firstAt = now;
  // ★ 不直接置 turnActive：那会让 drain 自己以为回合已经开始，永远等不到 turn/end。
  //   用一个独立的「有排队待发」标记让 debounce 先别派发新回合，drain 自身忽略它即可。
  if (record)
    record.queuedFollowupPending = true;
  if (record)
    record.queuedFollowupKey = key;
  const windowMs = Math.max(0, Number(q.opts?.windowMs ?? DEFAULT_WINDOW_MS));
  schedule(q, key, windowMs);
  return 'queued';
}

/** 立刻尝试发送（测试/需要即时性的场景用；正常路径不需要调） */
export function flushQueuedFollowup(key) {
  const k = String(key ?? '');
  if (!k)
    return Promise.resolve();
  return drain(k);
}

/** 当前排队条数（0=没有待发；drain 正在发送时也算 1，避免发送中的微任务间隙被当成空闲） */
export function pendingQueueSize(key) {
  const q = queues.get(String(key ?? ''));
  return q ? q.items.length + (q.sending ? 1 : 0) : 0;
}

/**
 * 入站侧判定：这条新消息该不该并进排队队列（而不是直接开新回合）。
 *
 * 不能只看 `turnActive`：turn/end 刚把它打回 false、队列还没 drain 的几百毫秒里，
 * 新消息如果直接 followup，会和队列里的旧消息拆成两个回合（2026-12-13 真机踩到）。
 * @param {any} record 会话 record
 * @param {string} key  与 queueFollowup 相同的会话键
 */
export function shouldQueueInbound(record, key) {
  if (record?.turnActive === true)
    return true;
  return pendingQueueSize(key) > 0;
}

// 仅清当前记录所属队列，避免旧定时器继续持有 agent 或向新会话投递旧消息。
export function detachQueuedRecord(record) {
  for (const [key,q] of queues) {
    if (q.record!==record) continue;
    clearTimeout(q.timer);
    queues.delete(key);
    if (q.items.length && q.opts?.retryCatchup?.delivery) {
      try { deferBeforeDispatch(q.opts.retryCatchup.delivery); }
      catch { q.opts.logger?.warn?.('[queued-followup] 释放会话时补答回退失败'); }
    }
  }
  record.queuedFollowupKey=undefined;
  record.queuedFollowupPending=false;
}

/** 清空内存状态（测试隔离用） */
export function resetQueuedFollowups() {
  for (const q of queues.values()) {
    releaseTurn(q.record || q.agent);
    if (q.timer)
      clearTimeout(q.timer);
  }
  queues.clear();
}
