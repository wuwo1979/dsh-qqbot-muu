import { availableParallelism, totalmem } from 'node:os';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

// Per-process, shared by all bot instances, including a second copy loaded by hot update.
export function limitsFor(cpu, bytes, override) {
    const small = cpu <= 2 || bytes <= 2.5 * 2**30;
    const auto = small ? 1 : Math.min(6, Math.max(1, Math.floor(cpu/2)), Math.max(1,Math.floor(bytes/2**31)));
    const turns = /^[1-9]$|^1[0-6]$/.test(String(override)) ? Number(override) : auto;
    return { small, turns, prep:small ? 1 : Math.min(4,turns), backlog:small ? 32 : 128 };
}

function detect() {
    let cpu = availableParallelism();
    let mem = process.constrainedMemory?.() || Infinity;
    if (process.platform==='linux') {
        // availableParallelism can see the host CPU set even with a smaller CFS quota.
        const read = path => { try { return readFileSync('/sys/fs/cgroup/'+path,'utf8').trim(); } catch { return ''; } };
        const cap=Number(read('memory.max') || read('memory/memory.limit_in_bytes'));
        if (cap>0) mem=Math.min(cap,mem);
        const [quota,period] = read('cpu.max').split(/\s+/);
        const ratio = Number(quota)/Number(period) || Number(read('cpu/cpu.cfs_quota_us'))/Number(read('cpu/cpu.cfs_period_us'));
        if (ratio>0) cpu=Math.min(cpu,Math.max(1,Math.ceil(ratio)));
    }
    return {cpu, bytes:Math.min(totalmem(),mem)};
}

// 关闭保护时仍是有限数：避免 Infinity 进入 Math/切片运算出现 NaN。
const UNLIMITED = 1e9;
const shared = globalThis[Symbol.for('qqbot.resource-budget.v1')] ??= (() => {
    const hardware = detect();
    const auto = limitsFor(hardware.cpu,hardware.bytes);
    const enabled = String(process.env.QQBOT_RESOURCE_GUARD ?? '') !== '0';
    const limits = { small:auto.small, turns:auto.turns, prep:auto.prep, backlog:auto.backlog };
    if (!enabled) Object.assign(limits,{turns:UNLIMITED,prep:UNLIMITED,backlog:UNLIMITED});
    return {
        hardware, auto, enabled, limits,
        media:0, downloads:[], preparing:new Set(), pending:[], active:new Map(), waiting:[], disposed:new WeakSet(), shed:0, blocked:new Map(),
    };
})();
export const budget = shared.limits;
// A hot reload may still have leases in the original shared object.
if (!shared.hardware) {
    shared.hardware = detect();
    shared.auto = limitsFor(shared.hardware.cpu,shared.hardware.bytes);
}
export function envTurnLimit() {
    const raw = process.env.QQBOT_TURN_CONCURRENCY;
    return /^(?:[1-9]|1[0-6])$/.test(raw) ? Number(raw) : 0;
}
export function loadState() {
    return {preparing:shared.preparing.size,pending:shared.pending.length,active:shared.active.size,waiting:shared.waiting.length};
}
export function blockedTurns() { return [...shared.blocked.values()].map(({lease,...x})=>({...x})); }
export function noteTurnProgress(owner) {
    const lease=shared.active.get(owner);
    if (lease) lease.lastProgressAt=Date.now();
}
export function resourceGuardEnabled() {return shared.enabled;}
export function setResourceGuardEnabled(enabled, requested = shared.requested || 0) {
    shared.enabled = enabled !== false && process.env.QQBOT_RESOURCE_GUARD !== '0';
    shared.requested = requested;
    const env = envTurnLimit();
    shared.source = !shared.enabled ? 'disabled' : env ? 'env' : requested ? 'settings' : 'auto';
    const {cpu, bytes} = shared.hardware;
    Object.assign(budget, shared.enabled ? limitsFor(cpu,bytes,env || requested)
        : {turns:UNLIMITED,prep:UNLIMITED,backlog:UNLIMITED});
    if (!(shared.pausedUntil>Date.now())) pumpDownloads();
    pumpPrep();
    pumpTurns();
    return shared.enabled;
}
function pumpDownloads() {
    while (shared.downloads.length && shared.media < budget.prep) { shared.media++; shared.downloads.shift()(); }
}
if (!shared.source) setResourceGuardEnabled(shared.enabled);
export function resourceGuardStatus() {
    return { enabled:shared.enabled, source:shared.source, hardware:{...shared.hardware}, limits:{...shared.limits}, auto:{...shared.auto}, pausedUntil:shared.pausedUntil||0, state:loadState(), shed:shared.shed };
}
export function prepFull() {return shared.pending.length >= shared.auto.backlog;}
export function pauseDispatch(ms) {
    clearTimeout(shared.resume);
    shared.pausedUntil=ms>0 ? Date.now()+ms : 0;
    if(ms>0) {
        shared.resume=setTimeout(()=>pauseDispatch(0),ms);
        shared.resume.unref?.();
        return;
    }
    pumpDownloads();
    pumpPrep();
    pumpTurns();
}
function pumpPrep() {
    if (shared.pausedUntil>Date.now()) return;
    while (shared.preparing.size < budget.prep) {
        const i=shared.pending.findIndex(x=>!shared.preparing.has(x.key));
        if (i<0) return;
        const [job]=shared.pending.splice(i,1);
        shared.preparing.add(job.key);
        Promise.resolve().then(job.work).then(job.resolve,job.reject).finally(()=>{
            shared.preparing.delete(job.key);
            pumpPrep();
        });
    }
}
export function prepareInbound(key,work) {
    if (prepFull()) return Promise.reject(Object.assign(new Error('入站等待队列已满'),{code:'QQBOT_BUSY'}));
    return new Promise((resolve,reject)=>{
        shared.pending.push({key,work,resolve,reject});
        pumpPrep();
    });
}

function pumpTurns() {
    if (shared.pausedUntil>Date.now()) return;
    while (shared.active.size < budget.turns) {
        const i=shared.waiting.findIndex(x=>!shared.active.has(x.owner));
        if (i<0) return;
        const [job]=shared.waiting.splice(i,1);
        const {owner,record,agent}=job;
        if (shared.disposed.has(owner) || (record?.agent && record.agent!==agent)) {
            job.resolve(null);
            continue;
        }
        const lease={owner,record,agent,gen:(shared.leaseSeq=(shared.leaseSeq||0)+1)};
        shared.active.set(owner,lease);
        job.resolve(lease);
    }
}
export function reserveTurn(record,agent,direct=false) {
    const owner=record || agent;

    if (shared.disposed.has(owner) || shared.waiting.length>=shared.auto.backlog+(direct?budget.prep:0)) return Promise.resolve(null);
    return new Promise(resolve=>{
        shared.waiting.push({owner,record,agent,resolve,direct});
        pumpTurns();
    });
}
export function leaseActive(owner,lease) {
    return !!lease && shared.active.get(owner)===lease;
}
export function releaseTurn(owner,lease) {
    const current=shared.active.get(owner);
    if (!current || (lease && current!==lease)) return;
    clearTimeout(current.timer);
    current.onSettled?.();
    if (current.record?.activeLease === current) delete current.record.activeLease;
    shared.active.delete(owner);
    shared.blocked.delete(owner);
    pumpTurns();
}
export function retireRecord(record) {
    shared.disposed.add(record);
    for (const job of shared.waiting.filter(x=>x.owner===record)) job.resolve(null);
    shared.waiting=shared.waiting.filter(x=>x.owner!==record);
    const lease=shared.active.get(record);
    if (lease?.started) cancelActiveTurn(record);
    else releaseTurn(record);
    return lease;
}
export function retired(record) {return shared.disposed.has(record);}

// Only an idle confirmation or a real turn/end settles cancellation,
// or the real turn/end release. A returned void is not proof; the installed DSH loop aborts its
// signal synchronously but finishes the old step and emits turn/end asynchronously.
function settleCancelledLease(lease) {
    if (shared.active.get(lease.owner)!==lease) return false;
    if (lease.record && lease.record.agent===lease.agent) {
        lease.record.turnActive=false;
        lease.record.turnStartedAt=undefined;
    }
    return releaseTurn(lease.owner,lease);
}
export function cancelActiveTurn(owner, logger) {
    const lease=shared.active.get(owner);
    if (!lease || !lease.started) return null;
    if (lease.cancelRequested) return lease;
    lease.cancelRequested=true;
    lease.cancelRequestedAt=Date.now();
    lease.cancelAttempts=1;
    requestCancel(lease, logger);
    probeCancelledLease(lease, logger);
    return lease;
}
function probeCancelledLease(lease, logger) {
    if (typeof lease.agent?.whenIdle==='function') {
        Promise.resolve().then(()=>shared.active.get(lease.owner)===lease ? lease.agent.whenIdle() : false).then(idle=>{ if(idle!==false) settleCancelledLease(lease); },()=>{
            logger?.warn?.('[resource] 无法确认取消后的空闲状态，名额保留到真实 turn/end');
        });
    }
}
function requestCancel(lease, logger) {
    let result;
    try {
        if (typeof lease.agent?.cancel!=='function') throw Error('宿主 agent 没有 cancel');
        result=lease.agent.cancel({kind:'user'});
    } catch(error) {
        lease.cancelFailed=true;
        lease.lastCancelError=error instanceof Error ? error.message : String(error);
        logger?.warn?.(`[resource] 取消回合失败，名额保留到宿主确认结束：${lease.lastCancelError}`);
        return false;
    }
    lease.cancelFailed=false;
    if (result && typeof result.then==='function') {
        Promise.resolve(result).then(()=>{ lease.cancelRejected=false; },error=>{
            lease.cancelFailed=true;
            lease.cancelRejected=true;
            lease.lastCancelError=error instanceof Error ? error.message : String(error);
            logger?.warn?.(`[resource] 异步取消失败，名额保留到宿主确认结束：${lease.lastCancelError}`);
        });
    }
    return true;
}

/** 预算内只重试一次。取消被接受不代表旧执行者已停止。 */
export function retryCancelActiveTurn(owner, logger) {
    const lease=shared.active.get(owner);
    if (!lease || !lease.started || !lease.cancelRequested) return false;
    if (lease.cancelAttempts >= 2) return false;
    lease.cancelAttempts=(lease.cancelAttempts||0)+1;
    lease.lastCancelAt=Date.now();
    requestCancel(lease, logger);
    probeCancelledLease(lease, logger);
    return true;
}

function persistQuarantine(info, dataRoot) {
    try {
        const dir=join(dataRoot || join(process.cwd(),'.qqbot'), '.qqbot', 'recovery');
        mkdirSync(dir,{recursive:true,mode:0o700});
        const file=join(dir, 'blocked-'+String(process.pid)+'-'+String(info.at)+'.json');
        const temp=file+'.tmp';
        writeFileSync(temp, JSON.stringify(info,null,2), {mode:0o600});
        renameSync(temp,file);
        return file;
    } catch { return ''; }
}

/**
 * 连续无进展且取消未决超过预算后的受控升级：
 * 1) 持久化并隔离在途项（未知副作用一律转待核对，绝不重发）；
 * 2) 报告具体阻塞；
 * 3) 交给独立守护/受控恢复。只有恢复方明确确认旧执行者已停止时才释放许可。
 */
export function quarantineStalledTurn(owner, reason, logger, opts={}) {
    const lease=shared.active.get(owner);
    if (!lease || !lease.started) return null;
    const record=lease.record;
    const existing=shared.blocked.get(owner);
    if (existing && existing.lease===lease) {
        // 冷却后再次尝试恢复（守护可能仍未就绪）。
        const now=Date.now();
        if (now-(existing.lastRecoveryAt||0)<Math.max(1000,Number(opts.retryMs)||5000)) return existing;
        existing.lastRecoveryAt=now;
        invokeRecovery(existing, lease, logger);
        return existing;
    }
    const now=Date.now();
    const originals=(record?.replyTarget?.originals || []).map(o=>({msgId:String(o?.msgId||''),scope:String(o?.scope||''),targetId:String(o?.targetId||''),requester:String(o?.requester||o?.senderId||'')})).filter(o=>o.msgId);
    const info={
        pid:process.pid, owner:String(owner?.sessionKey || owner?.sessionId || owner?.id || record?.sessionKey || 'unknown'),
        sessionKey:record?.sessionKey||'', sessionId:record?.sessionId||'', reason,
        blocker:{ cancelRequested:!!lease.cancelRequested, cancelAttempts:lease.cancelAttempts||0,
            cancelFailed:!!lease.cancelFailed, lastCancelError:lease.lastCancelError||'',
            startedAt:lease.record?.turnStartedAt||0, noProgressMs:Number(opts.noProgressMs)||0,
            toolPending:Number(opts.toolPending)||0 },
        originals, workId:String(record?.replyTarget?.workKey || ''),
        messagePreview:String(lease.inflightPreview||'').slice(0,240),
        unknownSideEffects:true, at:now, lastRecoveryAt:0, recovery:'pending',
    };
    try { lease.onQuarantine?.(info); } catch {}
    if (lease.inflightItems) for (const item of lease.inflightItems) {
        const ledger=item?.meta?.ledger;
        if (ledger?.dataRoot && ledger?.appId) {
            try {
                const ids=(item.meta.originals||[]).map(o=>o.msgId).filter(Boolean);
                if (ids.length) {
                    const mod=globalThis[Symbol.for('qqbot.intent-record.v1')];
                    if (typeof mod==='function') mod({dataRoot:ledger.dataRoot,appId:ledger.appId,scope:item.meta.scope,peerId:item.meta.peerId,ids,state:'pending_review',reason:'stalled-'+reason});
                }
            } catch {}
        }
    }
    info.file=persistQuarantine(info, opts.dataRoot || lease.dataRoot || record?.dataRoot);
    shared.blocked.set(owner, info);
    info.lease=lease;
    logger?.warn?.(`[resource] 回合卡死且取消未决（${reason}）：已保存在途项并隔离，等待受控恢复确认旧执行者停止 owner=${info.owner} file=${info.file}`);
    if (opts.report !== false) invokeRecovery(info, lease, logger);
    return info;
}

function invokeRecovery(info, lease, logger) {
    info.lastRecoveryAt=Date.now();
    const handler=globalThis[Symbol.for('qqbot.turn-recovery.v1')];
    if (typeof handler!=='function') {
        logger?.warn?.(`[resource] 受控恢复不可用（无独立守护/恢复配置），保持隔离不释放许可 owner=${info.owner}`);
        info.recovery='unavailable';
        return;
    }
    let result;
    try { result=handler(info); }
    catch (error) {
        info.recovery='error';
        logger?.warn?.(`[resource] 受控恢复调用失败：${error instanceof Error ? error.message : String(error)}`);
        return;
    }
    Promise.resolve(result).then(value=>{
        // 独立守护杀进程重启时这里不会继续；测试/宿主明确回报旧执行者已停止时才能结算。
        if (value && (value===true || value.stopped===true)) {
            info.recovery='restarted';
            info.stoppedAt=Date.now();
            if (shared.active.get(lease.owner)===lease) {
                if (lease.record && lease.record.agent===lease.agent) { lease.record.turnActive=false; lease.record.turnStartedAt=undefined; }
                releaseTurn(lease.owner,lease);
            }
            logger?.warn?.(`[resource] 受控恢复已确认旧执行者停止，释放许可并继续后续队列 owner=${info.owner}`);
        } else {
            info.recovery=value && value.queued ? 'scheduled' : 'blocked';
            logger?.warn?.(`[resource] 恢复请求未获得旧执行者已停止的证据，保持隔离 owner=${info.owner}`);
        }
    },error=>{
        info.recovery='error';
        logger?.warn?.(`[resource] 受控恢复失败：${error instanceof Error ? error.message : String(error)}`);
    });
}

/**
 * 资源告急时的软救援：先让等待中的回合失败返回（不再顶上来），再请求取消正在跑的回合。
 * 取消请求不是结束证明：名额保留到宿主确认空闲或真实 turn/end，失败/抛错也同样保留。
 * 调用方（self-guard）只在内存/事件循环达到阈值时使用；正常回合结束不经过这里。
 */
export function shedActiveTurns(reason, logger) {
    // A queued followup owns its batch and requeues on null. Direct admission has no such fallback.
    shared.waiting=shared.waiting.filter(job=>{
        if(job.direct) return true;
        job.resolve(null);
        return false;
    });
    const leases=[...shared.active.values()];
    let queued=0;
    for (const lease of leases) {
        if (!lease.started) continue;
        cancelActiveTurn(lease.owner,logger);
        queued++;
    }
    if (queued) {
        shared.shed += queued;
        logger?.warn?.(`[resource] 资源吃紧，已请求取消 ${queued} 个进行中的回合；确认结束前保留名额（${reason || 'memory/loop'}）`);
    }
    return leases.length;
}

// followup() returns on enqueue. A real turn/end, watchdog, or confirmed idle releases capacity.
export function submitTurn(lease,message,logger) {
    const {owner,agent,record}=lease;
    if (shared.active.get(owner)!==lease || (record?.agent && record.agent!==agent)) throw Error('回合已失效');
    // 辅助宿主既无结束订阅(record)也无 whenIdle：无法可靠确认回合结束，拒绝受理而不是超时后提前放行。
    if (!record && typeof agent?.whenIdle !== 'function') {
        releaseTurn(owner,lease);
        throw Object.assign(new Error('宿主缺少结束订阅与空闲确认能力，拒绝受理'),{code:'QQBOT_NO_IDLE_CAPABILITY'});
    }
    const fail=()=>{
        if (shared.active.get(owner)!==lease) return;
        if(record) {record.turnActive=false;record.turnStartedAt=undefined;}
        releaseTurn(owner,lease);
    };
    lease.started=true;
    if(record) {record.turnActive=true;record.turnStartedAt=Date.now();record.turnProgress=0;record.turnId=undefined;record.activeLease=lease;}
    let pending;
    try {
        const sent=agent.followup(message);
        // Native DSH followup is synchronous void. A wrapper/alternate host may return a Promise:
        // keep it observable by the caller so a queued batch can be restored and retried.
        if (sent && typeof sent.then==='function') pending=Promise.resolve(sent);
    } catch(error) {fail();throw error;}
    if(pending) {
        // A terminal event can precede a wrapper's admission promise. A late rejection
        // must never undo the next turn, or cause an already finished batch to retry.
        const admission=pending;
        pending=new Promise((resolve,reject)=>{
            lease.onSettled=resolve;
            admission.then(resolve,reject);
        });
    }
    pending?.then(undefined,()=>{fail();logger?.warn?.('[resource] 宿主异步拒绝回合');});
    if (shared.active.get(owner)!==lease) return;
    // 有结束订阅的宿主靠 turn/end 释放；无订阅且无 whenIdle 的宿主已在入口拒绝受理。
    const probe=()=>{
        if (shared.active.get(owner)!==lease) return;
        if (typeof agent.whenIdle!=='function') {
            if (!record) return fail();
            return later(30000);
        }
        Promise.resolve().then(()=>agent.whenIdle()).then(idle=>{
            if(idle!==false) fail(); else later(lease.cancelRequested?2000:30000);
        },()=>later(30000));
    };
    function later(ms) {
        if(shared.active.get(owner)!==lease) return;
        lease.timer=setTimeout(probe,ms);
        lease.timer.unref?.();
    }
    later(record ? 30000 : 5000);
    return pending;
}

// Attachment traffic has its own lane. Never hold a download permit across middleware next().
export async function withDownload(work) {
    if (shared.pausedUntil>Date.now()) throw Object.assign(new Error('资源保护暂停下载'),{code:'QQBOT_MEDIA_BUSY'});
    if (shared.media >= budget.prep) {
        if (shared.downloads.length>=shared.auto.backlog)
            throw Object.assign(new Error('附件等待队列已满'),{code:'QQBOT_MEDIA_BUSY'});
        await new Promise(resolve=>shared.downloads.push(resolve));
    } else shared.media++;
    try {return await work();}
    finally {
        const next=!(shared.pausedUntil>Date.now()) && shared.media<=budget.prep && shared.downloads.shift();
        if(next) next();
        else shared.media--;
    }
}
