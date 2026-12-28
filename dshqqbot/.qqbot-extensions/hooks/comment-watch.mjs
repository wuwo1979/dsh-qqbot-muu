import * as Ops from '../lib/bili-ops.mjs';
import * as CW from '../lib/comment-watch.mjs';
import {mkdirSync,writeFileSync,renameSync,readFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

// v40：评论 hook 自身这一代内容标识（与 dist/shared/version-build.js 的 commentHook 算法/路径一致）
const __extDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const __hookFiles = ['hooks/comment-watch.mjs', 'lib/comment-watch.mjs', 'lib/platforms/douyin.mjs', 'lib/platforms/pacing.mjs'];
export const LOADED_HOOK_BUILD = (() => {
  const h = createHash('sha256');
  for (const rel of __hookFiles) {
    let digest = 'missing';
    try { digest = createHash('sha256').update(readFileSync(join(__extDir, rel))).digest('hex'); } catch { /* missing */ }
    h.update(rel + '\0' + digest + '\n');
  }
  return h.digest('hex').slice(0, 16);
})();
const __hookLoadGen = (() => {
  try { return (globalThis.__qqbotCommentHookLoadGen = (Number(globalThis.__qqbotCommentHookLoadGen) || 0) + 1); } catch { return 1; }
})();
const __hookLoadedAt = Date.now();
try {
  globalThis.__qqbotCommentHookLoaded = { buildId: LOADED_HOOK_BUILD, loadedAt: __hookLoadedAt, gen: __hookLoadGen, pid: process.pid };
} catch { /* ignore */ }
const __hookEvidenceWritten = new Set();
function writeHookLoadEvidence(root, force = false) {
  if (!root) return;
  const k = String(root);
  if (__hookEvidenceWritten.has(k) && !force) return;
  try {
    const dir = join(root, 'data', 'comment-watch');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'hook-load.json'), tmp = f + '.' + process.pid + '.tmp';
    let tasks = [];
    try { tasks = activePatrolTasks(root).map((e) => e.platform).sort(); } catch { /* ignore */ }
    writeFileSync(tmp, JSON.stringify({ buildId: LOADED_HOOK_BUILD, loadedAt: __hookLoadedAt, gen: __hookLoadGen, pid: process.pid, tasks, activeTaskCount: tasks.length }));
    renameSync(tmp, f);
    __hookEvidenceWritten.add(k);
  } catch { /* 证据写盘失败不影响巡检 */ }
}

function mode(cfg,id) {
  const bili=id==='bili';
  const x=(bili?cfg.commentReply:cfg.douyinPatrol)||{};
  const ack=x.autoAck===true;
  const enabled=(bili?x.enabled!==false:x.enabled===true) && (cfg.enabled!==false || ack);
  const auto=enabled && x.auto===true && (ack || process.env.QQBOT_ALLOW_PUBLIC_REPLY==='1');
  return {enabled,auto,via:x.via==='cloud'?'cloud':'local',limit:x.limit,
    cap:Math.max(1,Math.min(5,Number(bili?x.maxReply:x.maxNew)||3))};
}

// 每个平台独立计时、独立留最近一次结果。只保存统计，禁止把原始评论和接口响应写进状态。
export async function cycle(root,id,{load=Ops.loadOpsConfig,cw=CW,alive=()=>true,logger}={}) {
  writeHookLoadEvidence(root);
  const m=mode(load(root),id);
  if (!alive() || !m.enabled) return;
  const active=()=>alive() && JSON.stringify(mode(load(root),id))===JSON.stringify(m);
  const status={auto:m.auto,state:'ok',checked:0,sent:0,drafts:0,errors:0,reason:'',accountTag:'',checks:null,groups:[]};
  const opts={active,auto:m.auto,via:m.via,maxAgeHours:m.auto?48:0};
  const genAtStart = typeof cw.authGeneration==='function' ? cw.authGeneration(root) : 0;
  const mergeChecks = (a, b) => {
    if (!b) return a;
    if (!a) return { ...b };
    return {
      selfCheck: a.selfCheck === true || b.selfCheck === true ? true : (a.selfCheck === false || b.selfCheck === false ? false : (a.selfCheck ?? b.selfCheck ?? null)),
      read: !!(a.read || b.read),
      write: typeof b.write === 'boolean' ? b.write : (typeof a.write === 'boolean' ? a.write : null),
      accountTag: a.accountTag || b.accountTag || '',
    };
  };
  let remaining=m.cap;
  let needLogin=false, paused=false;
  const groups = id==='bili'?['bili']:['2','601'];
  for (const group of groups) {
    if (remaining<=0 || !active() || needLogin || paused) break;
    let r;
    try {
      r = id==='bili'?await cw.biliCheck(root,{...opts,maxReply:m.cap,limit:m.limit}):
        await cw.douyinPatrol(root,{...opts,group,maxNew:remaining});
    } catch {
      status.errors++;
      status.state = 'failed';
      status.reason = status.reason || 'exception';
      if (id==='bili') break;
      continue;
    }
    r = r || {};
    const items = r.results || [];
    status.groups.push({
      group: String(group), ok: !!r.ok, checked: Number(r.checked||0),
      sent: Number(id==='bili' ? (r.replied||r.sent||0) : (r.sent||0)),
      drafted: Number(id==='bili' ? items.filter((x)=>x.drafted).length : (r.drafted||0)),
      reason: String(r.reason||''), error: r.ok ? '' : String(r.error||''),
    });
    remaining -= items.length;
    status.checked += Number(r.checked||0);
    if (id==='bili') {
      status.sent += Number(r.replied||r.sent||0);
      status.drafts += items.filter((x)=>x.drafted).length;
    } else {
      // 只按实际持久化成功的草稿计数
      status.sent += Number(r.sent||0);
      status.drafts += Number(r.drafted||0);
    }
    status.errors += items.filter((x)=>x.error).length + (r.ok ? 0 : 1);
    if (r.accountTag && !status.accountTag) status.accountTag = String(r.accountTag);
    if (r.checks) status.checks = mergeChecks(status.checks, r.checks);
    const reasons = [r.reason, ...items.map((x)=>x.reason)].filter(Boolean).map(String);
    const loginReasons = ['not_logged_in','missing_credential'];
    const loginHit = !!(r.needLogin || items.some((x)=>x.needLogin) || reasons.some((x)=>loginReasons.includes(x)));
    if (loginHit) {
      needLogin = true;
      status.state = 'login_required';
      status.reason = loginReasons.includes(String(r.reason)) ? String(r.reason) : (reasons.find((x)=>loginReasons.includes(x)) || 'not_logged_in');
      break;
    }
    if (r.paused) {
      paused = true;
      status.state = 'paused';
      status.reason = String(r.reason || reasons.find((x)=>!['ok','model_failed','missing_receipt'].includes(x)) || 'paused');
      break;
    }
    if (status.errors) status.state = 'partial';
    if (!r.ok) {
      if (!status.reason) status.reason = String(r.reason || '');
      if (id==='bili') { status.state = 'read_failed'; break; }
      // 一个互动组失败不抹掉另一组的成功：继续下一组；最终有成功则保留 partial
      if (!status.sent && !status.drafts) status.state = 'read_failed';
      continue;
    }
  }
  if (!active()) return;
  if (typeof cw.authGeneration==='function' && cw.authGeneration(root) !== genAtStart) return; // 旧任务迟到，不覆盖新授权结果
  status.needLogin = needLogin;
  status.paused = paused;
  status.checkedAt=Date.now();
  const dir=join(root,'data','comment-watch'), file=join(dir,id+'.json');
  mkdirSync(dir,{recursive:true});
  const tmp=file+'.'+process.pid+'.tmp';
  writeFileSync(tmp,JSON.stringify(status));renameSync(tmp,file);
  logger?.[status.state==='ok'?'info':'warn']?.('[comment-watch] '+id+' '+JSON.stringify(status));
  return status;
}

// v40：进程级唯一巡检任务表。重复 apply / 热重载 / 多实例共享同一数据根时，
// 新任务接管前先取消旧计时器，保证每个数据根（账号）每平台只有一只计时器。
const TASK_REG = Symbol.for('qqbot.commentWatch.tasks');
function taskRegistry() {
  if (!globalThis[TASK_REG] || typeof globalThis[TASK_REG].get !== 'function') globalThis[TASK_REG] = new Map();
  return globalThis[TASK_REG];
}
export function activePatrolTasks(root) {
  const reg = taskRegistry();
  const want = root ? String(root) : '';
  return [...reg.values()].filter((e) => !want || e.root === want).map((e) => ({ key: e.key, platform: e.platform, root: e.root, pid: e.pid, gen: e.gen, startedAt: e.startedAt }));
}

export async function run(env={}) {
  const root=env.caps?.dataRoot || env.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT;
  if (!root) return {skipped:'no-data-root'};
  writeHookLoadEvidence(root);
  let stopped=false;
  const reg = taskRegistry();
  const timers=new Map();
  const myEntries=[];
  function schedule(id,delay) {
    const key = String(root) + '|' + id;
    const old = reg.get(key); // 旧代/旧实例计时器先释放（只取消旧条目自身）
    if (old) {
      try { if (typeof old.cancel === 'function') old.cancel(); else { clearTimeout(old.timer); reg.delete(key); } } catch { /* ignore */ }
    }
    let timer=null, cancelled=false;
    const entry = {
      key, platform:id, root:String(root), pid:process.pid, gen:__hookLoadGen, startedAt:Date.now(),
      get timer(){ return timer },
      cancel(){ cancelled=true; if(timer){clearTimeout(timer);timer=null} timers.delete(id); if(reg.get(key)===entry) reg.delete(key); },
      arm(d){
        if (stopped || cancelled) return;
        timer=setTimeout(async()=>{
          timer=null;
          if (stopped || cancelled) return;
          try { await cycle(root,id,{alive:()=>!stopped&&!cancelled,logger:env.logger}); }
          catch { env.logger?.warn?.('[comment-watch] '+id+' 巡检或状态写入失败'); }
          finally { if (!stopped && !cancelled) entry.arm((id==='bili'?30:45)*60000); }
        },d);
        timer.unref?.(); timers.set(id,timer);
      },
    };
    myEntries.push(entry);
    reg.set(key, entry); entry.arm(delay); return entry;
  }
  for (const id of ['bili','douyin']) schedule(id,120000);
  writeHookLoadEvidence(root, true); // 记录本代实际登记的巡检任务（每平台仅 1 只）
  const dispose=()=>{
    if (stopped) return;
    stopped=true;
    for (const e of myEntries) { try { e.cancel(); } catch { /* ignore */ } }
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };
  env.registerDispose?.(dispose);
  return {started:true};
}
export default run;
