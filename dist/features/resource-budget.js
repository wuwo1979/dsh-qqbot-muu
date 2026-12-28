import { availableParallelism, totalmem } from 'node:os';
import { readFileSync } from 'node:fs';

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
        media:0, downloads:[], preparing:new Set(), pending:[], active:new Map(), waiting:[], disposed:new WeakSet(), shed:0,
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
        const lease={owner,record,agent};
        shared.active.set(owner,lease);
        job.resolve(lease);
    }
}
export function reserveTurn(record,agent,direct=false) {
    const owner=record || agent;
    for (const lease of shared.active.values()) {
        if (lease.started && lease.record && lease.record.turnActive===false) releaseTurn(lease.owner,lease);
    }
    if (shared.disposed.has(owner) || shared.waiting.length>=shared.auto.backlog+(direct?budget.prep:0)) return Promise.resolve(null);
    return new Promise(resolve=>{
        shared.waiting.push({owner,record,agent,resolve});
        pumpTurns();
    });
}
export function releaseTurn(owner,lease) {
    const current=shared.active.get(owner);
    if (!current || (lease && current!==lease)) return;
    clearTimeout(current.timer);
    shared.active.delete(owner);
    pumpTurns();
}
export function retireRecord(record) {
    shared.disposed.add(record);
    for (const job of shared.waiting.filter(x=>x.owner===record)) job.resolve(null);
    shared.waiting=shared.waiting.filter(x=>x.owner!==record);
    releaseTurn(record);
}
export function retired(record) {return shared.disposed.has(record);}

// Cancel completion is confirmed only by the host itself: a resolved cancel promise, whenIdle(),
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
    let result;
    try {
        if (typeof lease.agent?.cancel!=='function') throw Error('宿主 agent 没有 cancel');
        result=lease.agent.cancel({kind:'user'});
    } catch(error) {
        lease.cancelFailed=true;
        logger?.warn?.(`[resource] 取消回合失败，名额保留到宿主确认结束：${error instanceof Error ? error.message : String(error)}`);
    }
    if (result && typeof result.then==='function') {
        Promise.resolve(result).then(()=>settleCancelledLease(lease),error=>{
            logger?.warn?.(`[resource] 异步取消失败，名额保留到宿主确认结束：${error instanceof Error ? error.message : String(error)}`);
        });
    }
    if (typeof lease.agent?.whenIdle==='function') {
        Promise.resolve().then(()=>lease.agent.whenIdle()).then(()=>settleCancelledLease(lease),()=>{
            logger?.warn?.('[resource] 无法确认取消后的空闲状态，名额保留到真实 turn/end');
        });
    }
    return lease;
}

/**
 * 资源告急时的软救援：先让等待中的回合失败返回（不再顶上来），再请求取消正在跑的回合。
 * 取消请求不是结束证明：名额保留到宿主确认空闲或真实 turn/end，失败/抛错也同样保留。
 * 调用方（self-guard）只在内存/事件循环达到阈值时使用；正常回合结束不经过这里。
 */
export function shedActiveTurns(reason, logger) {
    for (const job of shared.waiting.splice(0)) job.resolve(null);
    const leases=[...shared.active.values()];
    let queued=0;
    for (const lease of leases) {
        if (!lease.started) { releaseTurn(lease.owner,lease); continue; }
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
    const fail=()=>{
        if (shared.active.get(owner)!==lease) return;
        if(record) {record.turnActive=false;record.turnStartedAt=undefined;}
        releaseTurn(owner,lease);
    };
    lease.started=true;
    if(record) {record.turnActive=true;record.turnStartedAt=Date.now();}
    let pending;
    try {
        const sent=agent.followup(message);
        // Native DSH followup is synchronous void. A wrapper/alternate host may return a Promise:
        // keep it observable by the caller so a queued batch can be restored and retried.
        if (sent && typeof sent.then==='function') pending=Promise.resolve(sent);
    } catch(error) {fail();throw error;}
    pending?.then(undefined,()=>{fail();logger?.warn?.('[resource] 宿主异步拒绝回合');});
    if (shared.active.get(owner)!==lease) return;
    // Some auxiliary agents have no event subscription. Never infer idle from elapsed time alone.
    const probe=()=>{
        if (shared.active.get(owner)!==lease) return;
        if (record && !record.turnActive) return fail();
        if (typeof agent.whenIdle!=='function') {
            if (!record) return fail();
            return later(30000);
        }
        Promise.resolve().then(()=>agent.whenIdle()).then(idle=>{
            if(idle!==false) fail(); else later(30000);
        },()=>later(30000));
    };
    function later(ms) {
        if(shared.active.get(owner)!==lease) return;
        lease.timer=setTimeout(probe,ms);
        lease.timer.unref?.();
    }
    later(record ? 30000 : 250);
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
