// In-process pressure monitoring + IPC supervisor for standalone Node hosts.
// Electron and externally embedded hosts never get relaunched as generic Node scripts.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import { totalmem, tmpdir } from 'node:os';
import { appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fork } from 'node:child_process';
import { guardStateFile, takeRestart } from './guard-worker.js';
import { shedActiveTurns, pauseDispatch, setResourceGuardEnabled } from './resource-budget.js';

function envNum(name, def, min = 1) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= min ? n : def;
}
function defaultLogFile() {
    return process.env.QQBOT_GUARD_LOG || join(process.env.QQBOT_LOG_DIR || join(tmpdir(), 'qqbot-logs'), 'self-guard.log');
}
function appendLog(text) {
    try {
        const f = defaultLogFile();
        mkdirSync(dirname(f), { recursive: true });
        appendFileSync(f, `${new Date().toISOString()} ${text}\n`);
    }
    catch { /* 日志失败不影响自救 */ }
}

const G = globalThis[Symbol.for('qqbot.self-guard.v1')] ??= {
    running: false, enabled: false, timer: null, hd: null, logger: null, hooks: null, allowExternal: false,
    tickMs: 5000, stallMs: 20000, memRatio: 0.88, heapRatio: 0.9, hardTicks: 3,
    lastTick: 0, lagMs: 0, metrics: null, criticalTicks: 0, stallHits: 0, lastStallAt: 0,
    rescues: 0, restarts: 0, lastAction: '', lastActionAt: 0, cooldownUntil: 0, lastRefusalLog: 0,
    externalPid: 0, externalAt: 0, heartbeatFile: '',
    pendingRestart: null, guardianRetryAt: 0, guardianFailures: 0,
};

function readMetrics(lagMs) {
    const mem = process.memoryUsage();
    const heap = getHeapStatistics();
    const constrained = typeof process.constrainedMemory === 'function' ? (process.constrainedMemory() || Infinity) : Infinity;
    const memLimit = Math.min(totalmem(), constrained);
    return { rss: mem.rss, heapUsed: mem.heapUsed, heapLimit: heap.heap_size_limit, memLimit, lagMs };
}


function signal(message) {
    if(!G.child?.connected) return false;
    try {G.child.send(message,()=>{});return true} catch {return false}
}
function writeHeartbeat() {
    G.heartbeatAt=Date.now();
    signal('beat');
}
function killExternalGuardian() {
    const child=G.child;
    if(!child)return;
    signal('stop');
    G.child=null;
    G.externalPid=0;
    G.ready=false;
    G.pendingRestart=null;
}
function ensureExternalGuardian() {
    const entry=process.argv[1];
    const managed=process.env.QQBOT_GUARD_MODE==='supervised';
    const electron=!!process.versions.electron;
    const embedded=!!process.send;
    const now=Date.now();
    if(G.child || G.guardianRetryAt>now) return;
    if(process.execArgv.some(x=>/^(-e|--eval|--test)/.test(x)) ||
       (!managed && (process.env.INVOCATION_ID || process.env.pm_id || process.pid===1))) return;
    // Electron packaged apps do not always expose an existing script as argv[1]; the executable
    // plus its current arguments is still a valid restart target. Embedded hosts can opt in
    // explicitly when argv[1] is a restartable entry script.
    if(!electron && (embedded && process.env.QQBOT_GUARD_EMBEDDED!=='1' || !entry || !existsSync(entry))) return;
    try {
        const env={...process.env};
        if(electron) env.ELECTRON_RUN_AS_NODE='1';
        const child=fork(new URL('./guard-worker.js',import.meta.url),['--qqbot-guardian'],{
            execPath:process.execPath,
            execArgv:[],env,stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,detached:true
        });
        G.child=child;
        G.externalPid=child.pid || 0;
        G.ready=false;
        G.guardianStartAt=Date.now();
        const sendInit=()=>signal({pid:process.pid,args:[...process.execArgv,...process.argv.slice(1)],cwd:process.cwd(),
            electronAsNode:process.env.ELECTRON_RUN_AS_NODE==='1',
            staleMs:Math.max(3*G.tickMs,envNum('QQBOT_GUARD_STALE_MS',120000,1000)),stateFile:guardStateFile(),managed});
        const clear=(failed)=>{if(G.child===child){
            G.child=null;G.externalPid=0;G.ready=false;
            G.guardianFailures=Math.min(6,(G.guardianFailures||0)+1);
            G.guardianRetryAt=Date.now()+Math.min(60000,5000*2**Math.max(0,G.guardianFailures-1));
        }};
        child.once('exit',()=>clear(true));
        child.once('error',()=>clear(true));
        child.on('message',m=>{
            if(G.child!==child)return;
            if(m?.needInit) sendInit();
            if(m.ready) {G.ready=true;G.guardianFailures=0;G.guardianRetryAt=0;flushPendingRestart();}
            if(m.ping) writeHeartbeat();
            if(m.cooldown) {G.cooldownUntil=m.cooldown;G.lastAction='restart-suppressed';G.pendingRestart=null;}
        });
        sendInit();
        child.unref();
        child.channel?.unref();
    }catch(error){G.guardianRetryAt=now+5000;G.externalPid=0;appendLog(`[self-guard] guardian start failed: ${error instanceof Error?error.message:String(error)}`);}
}

function flushPendingRestart() {
    if(!G.pendingRestart || !G.ready || G.hooks?.restart) return false;
    const now=Date.now();
    if(G.cooldownUntil && now<G.cooldownUntil) return false;
    const pending=G.pendingRestart;
    G.pendingRestart=null;
    if(!signal('restart')) {G.pendingRestart=pending;return false;}
    G.lastAction='restart-requested: '+pending.reason;
    G.lastActionAt=now;
    G.cooldownUntil=now+30000;
    return true;
}

function softRescue(reason) {
    G.rescues += 1;
    G.lastAction = `soft-rescue: ${reason}`;
    G.lastActionAt = Date.now();
    G.logger?.warn?.(`[self-guard] 软救援（第 ${G.rescues} 次）：${reason}`);
    appendLog(`[self-guard] soft-rescue #${G.rescues}: ${reason}`);
    try {
        if (G.hooks?.shed) G.hooks.shed(reason);
        else shedActiveTurns(reason, G.logger);
    }
    catch (e) { appendLog(`[self-guard] shed failed: ${e instanceof Error ? e.message : String(e)}`); }
}

function requestRestart(reason) {
    const now = Date.now();
    if (now < G.cooldownUntil) {
        if (now - G.lastRefusalLog > 60000) {
            G.lastRefusalLog = now;
            G.logger?.warn?.(`[self-guard] 重启冷却中（至 ${new Date(G.cooldownUntil).toLocaleString()}），暂不重启：${reason}`);
        }
        return false;
    }
    if (!G.hooks?.restart) {
        if(!G.ready || !signal('restart')){
            // 守护进程刚拉起/正在重启时不要丢弃恢复请求：就绪后自动补发，旧进程仍保持隔离。
            G.pendingRestart={reason,at:now};
            G.lastAction='restart-pending: '+reason;
            G.lastActionAt=now;
            return false;
        }
        G.pendingRestart=null;
        G.lastAction='restart-requested: '+reason;
        G.lastActionAt=now;
        G.cooldownUntil=now+30000;
        return true;
    }
    G.cooldownUntil=takeRestart(guardStateFile());
    if(G.cooldownUntil)return false;
    G.restarts++;
    G.lastAction='restart: '+reason;
    G.lastActionAt=now;
    stopSelfGuard();
    return G.hooks.restart(reason)!==false;
}

function tick() {
    if (!G.running) return;
    const now = Date.now();
    let lag = Math.max(0, now - G.lastTick - G.tickMs);
    G.lastTick = now;
    if (G.hd) {
        const mx = G.hd.max;
        if (Number.isFinite(mx)) lag = Math.max(lag, mx / 1e6);
        try { G.hd.reset(); } catch { /* ignore */ }
    }
    G.lagMs = Math.round(lag);
    writeHeartbeat();
    if (G.child && !G.ready && G.guardianStartAt && now - G.guardianStartAt > 10000) {
        try { G.child.kill(); } catch { /* ignore */ }
        try { G.child.disconnect?.(); } catch { /* ignore */ }
        G.child = null; G.externalPid = 0; G.ready = false;
        G.guardianRetryAt = now + 5000;
    }
    if (G.allowExternal && !G.child && process.env.QQBOT_GUARD_EXTERNAL!=='0' &&
        now >= (G.guardianRetryAt || 0) && now-(G.lastAttempt||0)>5000) {
        G.lastAttempt=now;
        ensureExternalGuardian();
    }
    let m = null;
    try { m = G.hooks?.metrics ? G.hooks.metrics(lag) : readMetrics(lag); } catch { m = null; }
    if (!m) return;
    G.metrics = { ...m, at: now };
    const memRatio = m.memLimit > 0 && Number.isFinite(m.memLimit) ? m.rss / m.memLimit : 0;
    const heapRatio = m.heapLimit > 0 ? m.heapUsed / m.heapLimit : 0;
    const stall = lag >= G.stallMs;
    const memHigh = memRatio >= G.memRatio || heapRatio >= G.heapRatio;
    // 事件循环卡顿按“事件”累计：单次长阻塞结束后循环往往立即恢复，用连续 tick 计数永远到不了阈值。
    // 120s 内没有新的卡顿就清零；内存吃紧则按连续 tick 计数（不救援就不会自己降下来）。
    const STALL_WINDOW_MS = 120000;
    if (stall) {
        if (now - G.lastStallAt > STALL_WINDOW_MS) G.stallHits = 0;
        G.stallHits += 1;
        G.lastStallAt = now;
    }
    else if (now - G.lastStallAt > STALL_WINDOW_MS) G.stallHits = 0;
    if (memHigh) G.criticalTicks += 1; else G.criticalTicks = 0;
    if (!stall && !memHigh) {if(!G.stallHits)G.rescued=false;return;}
    if (!G.hooks) pauseDispatch(Math.min(30000,G.tickMs*2));
    const mb = (n) => (Number(n) / 1048576).toFixed(0);
    const reason = stall
        ? `事件循环卡顿 ${Math.round(lag)}ms`
        : `内存吃紧 rss=${mb(m.rss)}MB/${mb(m.memLimit)}MB heap=${(heapRatio * 100).toFixed(0)}%`;

    // The first pressure sample pauses new work. Only persistent pressure cancels existing work.
    const hits=Math.max(G.criticalTicks,G.stallHits);
    if(hits===Math.min(2,G.hardTicks) && !G.rescued) {
        G.rescued=true;
        softRescue(reason);
    }
    if (G.stallHits >= G.hardTicks || G.criticalTicks >= G.hardTicks) void requestRestart(reason);
}

export function startSelfGuard() {
    if (G.running) return;
    G.running = true;
    G.tickMs = Math.max(10, envNum('QQBOT_GUARD_TICK_MS', 5000, 10));
    G.stallMs = envNum('QQBOT_GUARD_STALL_MS', 20000, 10);
    G.memRatio = envNum('QQBOT_GUARD_MEM_RATIO', 0.88, 0.1);
    G.heapRatio = envNum('QQBOT_GUARD_HEAP_RATIO', 0.9, 0.1);
    G.hardTicks = Math.max(1, Math.floor(envNum('QQBOT_GUARD_HARD_TICKS', 3, 1)));
    G.rescued=false;
    G.lastTick = Date.now();
    G.criticalTicks = 0;
    G.stallHits = 0;
    G.lastStallAt = 0;
    try {
        G.hd = monitorEventLoopDelay({ resolution: 20 });
        G.hd.enable();
    }
    catch { G.hd = null; }
    G.lastAttempt=Date.now();
    writeHeartbeat();
    G.timer = setInterval(tick, G.tickMs);
    G.timer.unref?.();
    if (G.allowExternal && process.env.QQBOT_GUARD_EXTERNAL !== '0') ensureExternalGuardian();
    appendLog(`[self-guard] started pid=${process.pid} tick=${G.tickMs}ms stall=${G.stallMs}ms hardTicks=${G.hardTicks}`);
}

export function stopSelfGuard() {
    G.running = false;
    if (G.timer) { clearInterval(G.timer); G.timer = null; }
    try { G.hd?.disable?.(); } catch { /* ignore */ }
    G.hd = null;
    killExternalGuardian();
    if(!G.hooks) pauseDispatch(0);
}

/**
 * 由插件入口在配置加载/设置热更新时调用。
 * opts: { enabled, logger, external, hooks } —— hooks 仅测试注入 { metrics, shed, restart }。
 */
export function configureSelfGuard(opts = {}) {
    if (opts.logger) G.logger = opts.logger;
    if (opts.hooks) G.hooks = opts.hooks;
    if (opts.reset) { // 仅测试用：清掉上一轮场景留下的冷却/卡顿计数
        G.cooldownUntil = 0; G.stallHits = 0; G.criticalTicks = 0; G.lastStallAt = 0; G.lastRefusalLog = 0;
    }
    if (opts.external !== undefined) G.allowExternal = !!opts.external;
    const forcedOff = String(process.env.QQBOT_SELF_HEAL ?? '') === '0';
    if (opts.enabled === false || forcedOff) {
        G.enabled = false;
        stopSelfGuard();
        return false;
    }
    G.enabled = true;
    if (!G.running) startSelfGuard();
    else if (!G.allowExternal || process.env.QQBOT_GUARD_EXTERNAL==='0') killExternalGuardian();
    else ensureExternalGuardian();
    return true;
}

// 受控恢复入口：回合级卡死无法通过取消确认结束时，交给独立守护重启宿主进程。
// 返回 queued 仅表示重启请求已被守护接受；旧进程在被 SIGKILL 前不会释放任何许可。
globalThis[Symbol.for('qqbot.turn-recovery.v1')] = (info) => {
    const reason = `turn-stalled:${info?.reason || 'unknown'} owner=${info?.owner || ''}`;
    try {
        if (G.enabled) {
            if (!G.ready && G.allowExternal && process.env.QQBOT_GUARD_EXTERNAL !== '0') {
                G.lastAttempt = 0;
                ensureExternalGuardian();
            }
            const ok = requestRestart(reason);
            return { queued: !!ok, guardian: !!G.externalPid, ready: !!G.ready };
        }
        if (G.hooks?.restart) {
            const ok = requestRestart(reason);
            return { queued: !!ok, stopped: false };
        }
    } catch (error) {
        appendLog(`[self-guard] turn recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { queued: false };
};
export function selfGuardStatus() {
    const m = G.metrics || {};
    // OS 高水位也包含两次 5 秒采样之间的短时突增，范围是整个宿主。
    let peakRss=0, currentRss=0;
    try { peakRss=process.resourceUsage().maxRSS*1024; } catch {}
    try { currentRss=process.memoryUsage.rss(); } catch {}
    const heartbeatAt=G.heartbeatAt||0;
    const externalAlive=!!(G.ready && G.child?.connected);
    return {
        enabled: G.enabled, running: G.running, tickMs: G.tickMs, stallMs: G.stallMs, hardTicks: G.hardTicks,
        currentRss, peakRss, lagMs: G.lagMs, rss: m.rss || 0, heapUsed: m.heapUsed || 0, heapLimit: m.heapLimit || 0, memLimit: m.memLimit || 0,
        criticalTicks: G.criticalTicks, stallHits: G.stallHits, rescues: G.rescues, restarts: G.restarts,
        lastAction: G.lastAction, lastActionAt: G.lastActionAt, cooldownUntil: G.cooldownUntil,
        externalPid: G.externalPid, externalAlive, heartbeatAt,
    };
}

// A process has one queue and one watchdog. A new generation supersedes the same namespace.
const owners=globalThis[Symbol.for('qqbot.guard-owners.v1')] ??= new Map();
export function protectionFor(config) {
    const token = owners.get(config.settingsNs?.trim() || 'im-qqbot');
    return token?.config === config ? token : undefined;
}
export function bindProtection(ns,logger,paths) {
    const token={};
    const sync=()=>{
        const live=[...owners.values()];
        const overrides = live.filter(x=>x.guard).map(x=>x.config?.turnConcurrency)
            .filter(n=>Number.isInteger(n) && n>=1 && n<=16);
        setResourceGuardEnabled(!live.length || live.some(x=>x.guard), overrides.length ? Math.min(...overrides) : 0);
        configureSelfGuard({enabled:live.some(x=>x.heal),external:true,logger:live.at(-1)?.logger||logger});
    };
    owners.set(ns,token);
    return {
        update(cfg) {
            if(owners.get(ns)!==token)return;
            Object.assign(token,{config:cfg,paths,sync,guard:cfg.resourceGuard!==false,heal:cfg.selfHeal!==false,logger});
            sync();
        },
        dispose() {
            if(owners.get(ns)!==token)return;
            owners.delete(ns);
            sync();
        }
    };
}
