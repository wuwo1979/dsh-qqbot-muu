import { workKey, actorKey, beginWork, interruptWork } from './work-goals.js';
import {budget,reserveTurn,submitTurn,releaseTurn,retired,leaseActive} from './resource-budget.js';
import { recordIntentState } from './intent-delivery.js';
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
import { mkdirSync, writeFileSync, renameSync, readFileSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
globalThis[Symbol.for('qqbot.intent-record.v1')] ??= recordIntentState;
const MAX_ITEM_CHARS = 4000;
/** 合并后正文上限 */
const MAX_MERGED_CHARS = 8000;
/** sessionKey -> { items, agent, record, timer, sending, firstAt, lastSentAt, seen, opts } */
const queues = new Map();

function queueRoot(q) {
  return String(q?.opts?.dataRoot || q?.items?.[0]?.meta?.ledger?.dataRoot || q?.record?.dataRoot || '');
}
function queueFile(root, key) {
  return join(root, '.qqbot', 'queued', createHash('sha256').update(String(key)).digest('hex').slice(0, 24) + '.json');
}
function serializeItem(item) {
  return {
    text: item.text,
    target: item.target,
    meta: item.meta,
    options: { sourceKind: item.options?.sourceKind },
  };
}
/** 同步落盘：未提交队列与“已交给宿主但未确认完成”的在途标记，重启后不丢、不重放未知写。 */
function persistQueue(q, key, inflight) {
  const root = queueRoot(q);
  if (!root) return;
  try {
    const dir = join(root, '.qqbot', 'queued');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = queueFile(root, key);
    const data = {
      v: 1, key, savedAt: Date.now(),
      items: (q?.items || []).map(serializeItem),
      inflight: inflight ? { state: inflight.state || 'submitting', at: Date.now(), items: (inflight.items || []).map(serializeItem) } : undefined,
    };
    if (!data.items.length && !data.inflight) { try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } return; }
    const temp = file + '.' + process.pid + '.tmp';
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    renameSync(temp, file);
  } catch { /* 持久化失败不阻塞主投递；内存队列仍保留 */ }
}
function reportOrphanInflight(inflight) {
  for (const raw of inflight?.items || []) {
    const meta = raw.meta || {};
    const ledger = meta.ledger || {};
    const ids = (meta.originals || []).map(o => o.msgId).filter(Boolean);
    if (ledger.dataRoot && ledger.appId && ids.length) {
      try {
        recordIntentState({ dataRoot: ledger.dataRoot, appId: ledger.appId, scope: meta.scope, peerId: meta.peerId, ids, state: 'pending_review', reason: 'restart-inflight-unknown' });
      } catch { /* ignore */ }
    }
  }
}
function loadPersistedQueue(q, key) {
  const root = queueRoot(q);
  if (!root) return 0;
  const file = queueFile(root, key);
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch { return 0; }
  if (!data || data.v !== 1 || data.key !== key) return 0;
  reportOrphanInflight(data.inflight);
  let added = 0;
  for (const raw of data.items || []) {
    if (!raw || typeof raw.text !== 'string') continue;
    if (q.items.some(x => x.text === raw.text && x.target?.msgId === raw.target?.msgId)) continue;
    q.items.push({ text: raw.text, target: raw.target, meta: raw.meta, options: raw.options || {} });
    added++;
  }
  try { unlinkSync(file); } catch {}
  if (added) { q.firstAt = q.firstAt || data.savedAt || Date.now(); persistQueue(q, key, q.inflight); }
  return added;
}

/** 仅当在途许可已经释放（真实 turn/end、宿主空闲确认或受控取消结算）才清除 inflight 文件标记。 */
function settleInflight(q) {
  const inf = q?.inflight;
  if (!inf) return false;
  const owner = inf.owner || q.record || q.agent;
  if (inf.lease && leaseActive(owner, inf.lease)) return false;
  q.inflight = null;
  return true;
}

function normText(v) {
  return String(v ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function originalsOfTarget(target) {
  const list = Array.isArray(target?.originals) ? target.originals : [];
  if (list.length) {
    return list.map(o => ({
      msgId: String(o?.msgId ?? o?.messageId ?? ''),
      scope: String(o?.scope ?? target?.scope ?? ''),
      targetId: String(o?.targetId ?? target?.targetId ?? ''),
      requester: String(o?.requester ?? o?.senderId ?? ''),
      senderId: String(o?.senderId ?? o?.requester ?? ''),
      senderName: String(o?.senderName ?? ''),
      wasMentioned: o?.wasMentioned === true,
      traceId: String(o?.traceId ?? ''),
      role: String(o?.role ?? 'current'),
    })).filter(o => o.msgId);
  }
  const id = String(target?.msgId ?? '').trim();
  if (!id) return [];
  return [{
    msgId: id,
    scope: String(target?.scope ?? ''),
    targetId: String(target?.targetId ?? ''),
    requester: String(target?.requester ?? target?.[actorKey] ?? target?.senderId ?? ''),
    senderId: String(target?.senderId ?? target?.[actorKey] ?? ''),
    traceId: String(target?.traceId ?? ''),
    role: 'current',
  }];
}

/** 入队时固化合并边界元数据：账号/会话/请求者/任务目标/回执要求。 */
function metaOf(opts) {
  const rt = opts.replyTarget;
  const rec = opts.record;
  const work = rt?.[workKey] || null;
  const sourceKind = String(opts.sourceKind || 'user');
  const appId = String(opts.appId ?? rt?.appId ?? rec?.appId ?? rec?.config?.appId ?? '');
  const scope = String(rt?.scope ?? rec?.scope ?? '');
  const peerId = String(rt?.targetId ?? rec?.peerId ?? '');
  const requester = rt
    ? String(rt[actorKey] ?? rt.requester ?? rt.senderId ?? '')
    : String(opts.requester ?? opts.senderId ?? ('system:' + sourceKind));
  return {
    appId, scope, peerId, requester, sourceKind,
    taskId: String(opts.taskId ?? opts.intentId ?? rt?.taskId ?? rt?.intentId ?? ''),
    workId: work ? String(work.run ?? work.id ?? 'work') : '',
    retryDelivery: !!opts.retryCatchup?.delivery,
    catchup: sourceKind === 'catchup' || !!opts.retryCatchup,
    originals: originalsOfTarget(rt),
    ledger: { dataRoot: String(opts.dataRoot ?? ''), appId },
  };
}

/**
 * 只有同账号、同会话、同一请求者、围绕同一目标/任务的连续补充/纠正才可合。
 * 不能确定可合并时一律分开排队；带 workKey 的工具任务与补答重试批次永远单独成批。
 */
function mergeCompatible(a, b) {
  const ma = a?.meta, mb = b?.meta;
  if (!ma || !mb) return false;
  if (ma.workId || mb.workId) return false;
  if (ma.retryDelivery || mb.retryDelivery || ma.catchup || mb.catchup) return false;
  if (ma.sourceKind !== mb.sourceKind) return false;
  if (ma.appId !== mb.appId) return false;
  if (ma.scope !== mb.scope || ma.peerId !== mb.peerId) return false;
  if (ma.requester !== mb.requester) return false;
  // 空 taskId 不能视为"同一目标"：没有明确任务归属的独立请求必须分别交付。
  if (!ma.taskId || !mb.taskId || ma.taskId !== mb.taskId) return false;
  return true;
}

function reportItemState(item, state, reason) {
  const ledger = item?.meta?.ledger;
  if (!ledger?.dataRoot || !ledger?.appId) return;
  const ids = (item.meta.originals || []).map(o => o.msgId).filter(Boolean);
  if (!ids.length) return;
  try {
    recordIntentState({
      dataRoot: ledger.dataRoot, appId: ledger.appId,
      scope: item.meta.scope, peerId: item.meta.peerId, ids, state, reason,
    });
  } catch { /* 台账失败不影响投递 */ }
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
    void drain(key).catch(()=>{
      q.opts?.logger?.warn?.('[queued-followup] 调度异常，等待重试');
      if (queues.get(key)===q && q.items.length) schedule(q,key,RETRY_MS);
    });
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
    if(q.items.length) {
      q.opts?.logger?.warn?.('[queued-followup] 会话释放，未提交消息已保留待恢复 n='+q.items.length);
      persistQueue(q, key, q.inflight);
    }
    clearTimeout(q.timer);
    queues.delete(key);
    return;
  }
  q.sending = true;
  try {
    settleInflight(q);
    while (q.items.length > 0) {
      const agent = q.agent;
      if (!agent || typeof agent.followup !== 'function') {
        // agent 暂时不可用（热重载/会话回收）：保留磁盘与内存队列，等后续同 key 调用带来新 agent。
        if (q.record) q.record.queuedFollowupPending = true;
        if (q.record) q.record.queuedFollowupKey = key;
        q.opts?.logger?.warn?.(`[queued-followup] agent 暂不可用，保留 ${q.items.length} 条排队消息 key=${key}`);
        schedule(q,key,Math.max(RETRY_MS,5000));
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
          // 忙碌超时不再把 turnActive 强制清零/直接释放许可：取消未决由回合看门狗按预算升级为隔离+受控恢复。
          q.opts?.logger?.warn?.(`[queued-followup] 回合仍忙，继续合并，未提交宿主 n=${q.items.length}`);
        }
        schedule(q,key,RETRY_MS);
        return;
      }
      // 极端刷屏仍需给每一项留出有效内容。剩余项等本轮结束。
      // Wait before taking the batch so messages arriving under load still merge.
      // 旧式/无空闲探测的 agent 只能靠显式 turnActive=false 表示回合结束；
      // 此时清掉上一回合可能残留的许可（真实宿主有 whenIdle，不走这条）。
      if (rec && rec.turnActive !== true && typeof agent.whenIdle !== 'function') {
        releaseTurn(rec);
      }
      const lease=await reserveTurn(rec,agent);
      if (!lease || rec?.turnActive || q.agent!==agent || q.record!==rec || queues.get(key)!==q) {
        if (lease) releaseTurn(lease.owner,lease);
        if (queues.get(key)===q) {
          if (retired(q.record)) queues.delete(key);
          else schedule(q,key,RETRY_MS);
        }
        return;
      }
      // Tool evidence belongs to exactly one requester, never a merged batch.
      // 只有同账号/同会话/同请求者/同任务目标的连续补充才合并；其余边界处切开。
      const first=q.items[0];
      const fallbackMeta=item=>metaOf({...(item.options||{}),replyTarget:item.target,record:q.record,appId:q.opts?.appId,dataRoot:q.opts?.dataRoot});
      if (first && !first.meta) first.meta=fallbackMeta(first);
      let take=1;
      if (first && !first.meta?.workId && !first.meta?.retryDelivery && !first.meta?.catchup) {
        while (take < q.items.length && take < 80) {
          const next=q.items[take];
          if (!next.meta) next.meta=fallbackMeta(next);
          if (!mergeCompatible(first, next)) break;
          take++;
        }
      }
      const items = q.items.splice(0, take);
      const text = mergeTexts(items);
      // 交给宿主前先落盘：未提交的在 q.items，正在提交的标为 inflight。重启恢复时 inflight 只转待核对，绝不重发未知副作用。
      persistQueue(q, key, { state: 'submitting', items });
      const oldTarget = rec?.replyTarget, oldRetry = rec?.retryCatchup;
      try {
        const options=items.at(-1).options || q.opts;
        const retry=items.length===1 && options.sourceKind==='catchup' ? options.retryCatchup : undefined;
        const message = await buildMessage(text, options.sourceKind, options.makeMessage || q.opts?.makeMessage);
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
          if (!beginWork(rec,last)) {
            releaseTurn(lease.owner,lease);
            rec.queuedFollowupPending=q.items.length>0;
            if(q.items.length) schedule(q,key,RETRY_MS);
            return;
          }
          if (last) {
            const originals=[];
            for (const item of items) {
              const list=item.meta?.originals?.length ? item.meta.originals : originalsOfTarget(item.target);
              for (const o of list) if (o.msgId && !originals.some(x=>x.msgId===o.msgId)) originals.push(o);
            }
            // 兜底保留旧 target 归属（无 originals 元数据的旧调用）。
            for (const t of targets) {
              const mid=String(t?.msgId ?? '');
              if (mid && !originals.some(x=>x.msgId===mid))
                originals.push({msgId:mid,scope:String(t.scope??''),targetId:String(t.targetId??''),requester:String(t.requester??t[actorKey]??''),traceId:String(t.traceId??''),role:'current'});
            }
            rec.replyTarget={...last,originals,[mergedMessages]:[...new Set(originals.map(o=>o.msgId).filter(Boolean))]};
          }
        }
        lease.inflightItems = items;
        lease.inflightPreview = text;
        lease.dataRoot = queueRoot(q);
        const pending=submitTurn(lease,message,q.opts?.logger);
        q.inflight={state:'inflight',items,lease,owner:lease.owner,at:Date.now()};
        // A host may report admission asynchronously. Do not claim "sent" or clear the debounce
        // marker until it accepts; a rejection enters this same catch and restores the batch.
        if (pending) await pending;
        // 提交后到 turn/end 之间崩溃仍必须能从磁盘识别为在途（重启后转待核对，不重发）。
        settleInflight(q);
        persistQueue(q, key, q.inflight);
        for (const item of items) reportItemState(item,'submitted','host_accepted');
        if (rec) {
          // 与真人入站同语义：发出去即算回合开始，debounce 见忙会继续攒消息
          rec.queuedFollowupPending = q.items.length>0;
          rec.queuedFollowupKey = (q.items.length || q.inflight) ? key : undefined;

          rec.lastInboundAt = Date.now();
        }
        q.firstAt = q.items.length ? Date.now() : 0;
        q.warnAt = 0;
        q.lastSentAt = Date.now();
        q.opts?.logger?.info?.(`[queued-followup] 已合并发送 key=${key} n=${items.length} chars=${text.length}`);
      }
      catch (err) {
        if (q.inflight?.lease===lease) q.inflight=null;
        releaseTurn(lease.owner,lease);
        if (rec) {rec.replyTarget=oldTarget; rec.retryCatchup=oldRetry}
        if (err?.code === 'QQBOT_NO_IDLE_CAPABILITY') {
          // 辅助宿主既没有结束订阅也没有空闲确认：拒绝受理并保留待核对，不假装已执行。
          q.opts?.logger?.warn?.('[queued-followup] 宿主缺少结束确认能力，拒绝受理并转待核对 n=' + items.length);
          for (const item of items) {
            q.seen.delete(item.text);
            reportItemState(item, 'pending_review', 'host-missing-idle-confirmation');
            item.onRejected?.();
          }
          if (rec) {
            rec.queuedFollowupPending = q.items.length > 0;
            if (!q.items.length) rec.queuedFollowupKey = undefined;
          }
          if (q.items.length) schedule(q, key, RETRY_MS);
          return;
        }
        const work=items[0].target?.[workKey];
        if (work) {
          reportItemState(items[0],'pending_review','work-submit-failed-no-retry');
          interruptWork(work,'队列提交失败，未重试');
          if(rec) {delete rec[workKey];rec.queuedFollowupPending=q.items.length>0;}
          if(q.items.length) schedule(q,key,RETRY_MS);
          return;
        }
        // Bound retries per message. A failing first batch must not starve new arrivals.
        for(const item of items) item.failures=(item.failures||0)+1;
        const retryable=items.filter(item=>item.failures<3);
        if (retryable.length!==items.length) {
          q.opts?.logger?.warn?.('[queued-followup] 三次提交失败，转待核对 n='+(items.length-retryable.length));
          for(const item of items)if(item.failures>=3){
            q.seen.delete(item.text);
            reportItemState(item,'failed','queue-submit-failed');
            item.onRejected?.();
          }
          if (rec) {
            rec.queuedSubmitFailures=(rec.queuedSubmitFailures||0)+items.length-retryable.length;
            rec.queuedFollowupPending=!!(q.items.length+retryable.length);
          }
        }
        q.items.unshift(...retryable);
        if (!q.items.length) {if(rec)rec.queuedFollowupKey=undefined;return;}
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
    if (q.record && !q.record.queuedFollowupPending && !q.inflight)
      q.record.queuedFollowupKey = undefined;
  }
  finally {
    q.sending = false;
    if (queues.get(key)===q) persistQueue(q, key, q.inflight);
    if (queues.get(key)===q && !q.items.length && !q.inflight) {
      clearTimeout(q.timer);
      const ttl=Math.max(0,Number(q.opts?.dedupeMs ?? DEFAULT_DEDUPE_MS));
      q.timer=setTimeout(()=>{
        if (queues.get(key)===q && !q.items.length && !q.sending && !q.inflight) queues.delete(key);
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
  let restored = 0;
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
      items: [], agent, record, timer: null, sending: false, inflight: null,
      firstAt: 0, lastSentAt: 0, seen: new Map(), opts,
    };
    queues.set(key, q);
  }
  // 同一会话可能换了 agent 实例（热重载/自愈）→ 以最新一次调用为准
  q.agent = agent;
  q.record = record ?? q.record;
  if (!q._persistLoaded) {
    q._persistLoaded = true;
    restored = loadPersistedQueue(q, key);
    if (restored) opts.logger?.warn?.(`[queued-followup] 已恢复重启前未提交的排队消息 n=${restored} key=${key}`);
  }
  if(opts.retryCatchup?.delivery && (q.items.length || q.sending)) return 'dup';
  if(q.items.length && q.opts?.retryCatchup?.delivery){
    deferBeforeDispatch(q.opts.retryCatchup.delivery);
    q.items.length=0;
  }
  if (q.items.length>=80 && (opts.replyTarget?.[workKey] || q.items.some(x=>x.target?.[workKey]))) return 'overloaded';
  q.opts = { ...opts, text:undefined, compactText:undefined };
  pruneSeen(q, now);
  const dedupeMs = opts.retryCatchup?.delivery ? 0 : Number(q.opts?.dedupeMs ?? DEFAULT_DEDUPE_MS);
  // 同一批保留首条完整上下文，后续只追加带消息号、发言人、引用的正文。
  const body = (!opts.replyTarget?.[workKey] && q.items.length && !q.items.at(-1).target?.[workKey] && normText(opts.compactText)) || text;
  const itemText = body.length > MAX_ITEM_CHARS ? body.slice(0, 1999) + '…' + body.slice(-2000) : body;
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
  if (q.items.some(x=>opts.replyTarget?.[workKey]
      ? x.target?.[workKey]?.run===opts.replyTarget[workKey].run
      : !x.target?.[workKey] && (opts.replyTarget?.msgId ? x.target?.msgId===opts.replyTarget.msgId : x.text===itemText))) {
    q.opts?.logger?.debug?.(`[queued-followup] 队列内同文去重 key=${key}: ${text.slice(0, 30)}`);
    return 'dup';
  }
  if (q.items.length>=80) {
    q.seen.delete(itemText);
    opts.logger?.warn?.('[queued-followup] 单会话已满，拒绝新增消息，保留原队列');
    return 'overloaded';
  }
  q.items.push({
    text:itemText, onRejected:opts.onRejected, target:opts.replyTarget,
    meta:metaOf(opts),
    options:{sourceKind:opts.sourceKind,makeMessage:opts.makeMessage,retryCatchup:opts.retryCatchup},
  });
  if (!q.firstAt)
    q.firstAt = now;
  persistQueue(q, key, q.inflight);
  // ★ 不直接置 turnActive：那会让 drain 自己以为回合已经开始，永远等不到 turn/end。
  //   用一个独立的「有排队待发」标记让 debounce 先别派发新回合，drain 自身忽略它即可。
  if (record)
    record.queuedFollowupPending = true;
  if (record)
    record.queuedFollowupKey = key;
  const windowMs = Math.max(0, Number(q.opts?.windowMs ?? DEFAULT_WINDOW_MS));
  if (!q.timer || q.items.length===1) schedule(q, key, windowMs);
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

/**
 * 取出某会话尚未提交的排队项（换档/溢出恢复时用于转交新会话或持久化待核对）。
 * 返回的项保持原始 target/options/meta，不丢正文、不改归属。
 */
export function takeQueuedItems(record) {
  const taken = [];
  for (const [key, q] of queues) {
    if (q.record !== record) continue;
    clearTimeout(q.timer);
    q.timer = null;
    for (const item of q.items) taken.push(item);
    q.items.length = 0;
    queues.delete(key);
  }
  if (taken.length) {
    record.queuedFollowupKey = undefined;
    record.queuedFollowupPending = false;
  }
  return taken;
}
/** 把取出的排队项重新挂到新会话记录上并继续调度（恰好执行一次）。 */
export function restoreQueuedItems(record, items, opts = {}) {
  if (!record || !Array.isArray(items) || !items.length) return 0;
  const key = String(opts.key || record.queuedFollowupKey || record.sessionId || record.sessionKey || '');
  if (!key) return 0;
  let q = queues.get(key);
  if (!q) {
    q = { items: [], agent: record.agent, record, timer: null, sending: false, inflight: null, firstAt: Date.now(), lastSentAt: 0, seen: new Map(), opts: { ...opts, logger: opts.logger } };
    queues.set(key, q);
  }
  q.agent = record.agent;
  q.record = record;
  q.items.push(...items);
  record.queuedFollowupPending = true;
  record.queuedFollowupKey = key;
  schedule(q, key, 0);
  return items.length;
}

// 仅清当前记录所属队列，避免旧定时器继续持有 agent 或向新会话投递旧消息。
export function detachQueuedRecord(record) {
  for (const [key,q] of queues) {
    if (q.record!==record) continue;
    if (q.items.length) persistQueue(q, key, q.inflight);
    for(const item of q.items) {
      try { interruptWork(item.target?.[workKey],'会话已轮换，等待确认继续'); } catch {}
    }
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

/**
 * 进程重启/热重载后扫描磁盘队列：未提交项自动重新挂到会话并继续投递；
 * 已提交未确认结束的 inflight 只转待核对，绝不重发。无需等待下一条新入站消息。
 */
export async function resumePersistedQueues({ dataRoot, appId, manager, logger, makeMessage } = {}) {
  const out = { files: 0, restored: 0, pendingReview: 0 };
  if (!dataRoot || !manager || typeof manager.getOrCreate !== 'function') return out;
  const dir = join(dataRoot, '.qqbot', 'queued');
  let names = [];
  try { names = readdirSync(dir).filter(n => n.endsWith('.json')).sort(); } catch { return out; }
  for (const name of names) {
    const file = join(dir, name);
    let data;
    try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!data || data.v !== 1) continue;
    const rawItems = (data.items || []).filter(raw => raw && typeof raw.text === 'string');
    const inflightItems = (data.inflight?.items || []).filter(raw => raw && typeof raw.text === 'string');
    const fileApp = String(rawItems[0]?.meta?.appId || inflightItems[0]?.meta?.appId || '');
    if (appId && fileApp && String(appId) !== fileApp) continue;
    const items = appId ? rawItems.filter(raw => !raw.meta?.appId || String(raw.meta.appId) === String(appId)) : rawItems;
    out.files++;
    if (inflightItems.length) {
      reportOrphanInflight({ items: inflightItems });
      out.pendingReview += inflightItems.length;
    }
    if (!items.length) {
      try { unlinkSync(file); } catch { /* ignore */ }
      continue;
    }
    const first = items[0];
    const meta = first.meta || {};
    const scope = String(meta.scope || first.target?.scope || '');
    const peerId = String(meta.peerId || first.target?.targetId || '');
    if (!scope || !peerId) {
      logger?.warn?.(`[queued-followup] 恢复跳过缺少会话归属的文件 ${name}`);
      continue;
    }
    const replyTarget = first.target && typeof first.target === 'object'
      ? first.target
      : { scope, targetId: peerId, msgId: meta.originals?.[0]?.msgId || '' };
    let record;
    try {
      record = await manager.getOrCreate(scope, peerId, String(meta.requester || ''), replyTarget, {});
    } catch (error) {
      logger?.warn?.(`[queued-followup] 恢复会话失败 key=${scope}:${peerId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!record?.agent || typeof record.agent.followup !== 'function') {
      logger?.warn?.(`[queued-followup] 恢复时会话不可用 key=${scope}:${peerId}`);
      continue;
    }
    const key = String(record.sessionId || record.sessionKey || data.key || '');
    if (!key) continue;
    let q = queues.get(key);
    if (!q) {
      q = {
        items: [], agent: record.agent, record, timer: null, sending: false, inflight: null,
        firstAt: Number(data.savedAt) || Date.now(), lastSentAt: 0, seen: new Map(),
        opts: { dataRoot, appId, logger, makeMessage, windowMs: 0, dedupeMs: 0 },
      };
      q._persistLoaded = true;
      queues.set(key, q);
    } else {
      q.agent = record.agent;
      q.record = record;
    }
    let added = 0;
    for (const raw of items) {
      if (q.items.some(x => x.text === raw.text && x.target?.msgId === raw.target?.msgId)) continue;
      q.items.push({ text: raw.text, target: raw.target, meta: raw.meta, options: raw.options || {} });
      added++;
    }
    const targetFile = queueFile(dataRoot, key);
    if (added) {
      record.queuedFollowupPending = true;
      record.queuedFollowupKey = key;
      persistQueue(q, key, q.inflight);
      if (targetFile !== file) { try { unlinkSync(file); } catch { /* ignore */ } }
      schedule(q, key, 0);
      out.restored += added;
      logger?.warn?.(`[queued-followup] 启动恢复未提交排队消息 n=${added} key=${key}`);
    } else if (targetFile !== file) {
      try { unlinkSync(file); } catch { /* ignore */ }
    }
  }
  return out;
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
