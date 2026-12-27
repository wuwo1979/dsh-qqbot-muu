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
    return limitsFor(cpu,Math.min(totalmem(),mem),process.env.QQBOT_TURN_CONCURRENCY);
}

// 关闭保护时仍是有限数：避免 Infinity 进入 Math/切片运算出现 NaN。
const UNLIMITED = 1e9;
const shared = globalThis[Symbol.for('qqbot.resource-budget.v1')] ??= (() => {
    const auto = detect();
    const enabled = String(process.env.QQBOT_RESOURCE_GUARD ?? '') !== '0';
    const limits = { small:auto.small, turns:auto.turns, prep:auto.prep, backlog:auto.backlog };
    if (!enabled) Object.assign(limits,{turns:UNLIMITED,prep:UNLIMITED,backlog:UNLIMITED});
    return {
        auto, enabled, limits,
        media:0, downloads:[], preparing:new Set(), pending:[], active:new Map(), waiting:[], disposed:new WeakSet(), shed:0,
    };
})();
export const budget = shared.limits;
export function loadState() {
    return {preparing:shared.preparing.size,pending:shared.pending.length,active:shared.active.size,waiting:shared.waiting.length};
}
export function resourceGuardEnabled() {return shared.enabled;}
/** 浮窗开关/配置热更新：关=不作并发限制（保留已入队任务并立即放行），开=恢复按硬件自动算出的上限。 */
export function setResourceGuardEnabled(enabled) {
    const on = enabled !== false && process.env.QQBOT_RESOURCE_GUARD !== '0';
    if (shared.enabled === on) return shared.enabled;
    shared.enabled = on;
    if (on) Object.assign(shared.limits, { turns:shared.auto.turns, prep:shared.auto.prep, backlog:shared.auto.backlog, small:shared.auto.small });
    else Object.assign(shared.limits, { turns:UNLIMITED, prep:UNLIMITED, backlog:UNLIMITED });
    // 关掉限制或提高名额后，被限额挡住的任务立即放行。
    while (shared.downloads.length && shared.media < budget.prep) { shared.media++; shared.downloads.shift()(); }
    pumpPrep();
    pumpTurns();
    return shared.enabled;
}
export function resourceGuardStatus() {
    return { enabled:shared.enabled, limits:{...shared.limits}, auto:{...shared.auto}, pausedUntil:shared.pausedUntil||0, state:loadState(), shed:shared.shed };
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

/**
 * 资源告急时的软救援：先让等待中的回合失败返回（不再顶上来），再取消正在跑的回合并归还名额。
 * 调用方（self-guard）只在内存/事件循环达到阈值时使用；正常回合结束不经过这里。
 */
export function shedActiveTurns(reason, logger) {
    for (const job of shared.waiting.splice(0)) job.resolve(null);
    const leases=[...shared.active.values()];
    for (const lease of leases) {
        try {lease.agent?.cancel?.({kind:'user'});} catch { /* 取消失败也要归还名额 */ }
        if (lease.record) {lease.record.turnActive=false;lease.record.turnStartedAt=undefined;}
        releaseTurn(lease.owner,lease);
    }
    if (leases.length) {
        shared.shed += leases.length;
        logger?.warn?.(`[resource] 资源吃紧，已取消 ${leases.length} 个进行中的回合（${reason || 'memory/loop'}）`);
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
    try {
        const sent=agent.followup(message);
        sent?.catch?.(()=>{fail();logger?.warn?.('[resource] 宿主异步拒绝回合');});
    } catch(error) {fail();throw error;}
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
        const next=shared.media<=budget.prep && shared.downloads.shift();
        if(next) next();
        else shared.media--;
    }
}
