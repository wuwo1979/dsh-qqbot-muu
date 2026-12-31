/**
 * local-exec.mjs — 本地执行器（云端唯一决策，本地受控执行）
 *
 * 为什么需要这一层（2026-12-09 阶段 0）：
 *   以前"本地算力"有 5 个入口各自启停模型（见 docs/arch-v3/00-stage0-audit.md），
 *   任何一个探测动作都可能把 20GB 的 Strata 点着，于是出现
 *   「云端答完 → 本地冷启 68s → 本地把同一件事又做一遍」。
 *
 * 这一层只做四件事，别的什么都不做：
 *   1. 身份：每次调用都有 turn_id / request_id / task_id / execution_id，全部落 turn-trace.jsonl；
 *   2. 幂等：同一个 task_id 只执行一次，重复提交返回上一次的状态（不重复推理）；
 *   3. 授权：本地 LLM 走 compute manager 的 ensure+lease，出图/出片走 /api/job/acquire；
 *      manager 不在 → fail-closed（不跑），绝不自作主张起模型；
 *   4. 冷启判断：模型凉着 → 只有调用方明确要求"等结果"，才允许付冷启成本。
 *
 * 纪律：
 *   · 只有 state === 'completed' 才算成功；accepted / running 一律不是成功；
 *   · 本地只回工具结果，不产出面向用户的话术（唯一最终回答者永远是云端）；
 *   · 任何异常都转成 state='failed' 并带 error，不抛给宿主。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PANEL = process.env.COMPUTE_PANEL || 'http://127.0.0.1:8199';
const PROXY = process.env.STRATA_PROXY || 'http://127.0.0.1:8080';
const ENGINE = process.env.STRATA_ENGINE || 'http://127.0.0.1:8180';
const __dir = dirname(fileURLToPath(import.meta.url));
/** 仓库根：优先环境变量/指针文件，其次扩展所在仓库（lib → .qqbot-extensions → dshqqbot → 根）。 */
function findRepoRoot() {
  const cands = [process.env.QQBOT_REPO_ROOT, process.env.QQBOT_ROOT, resolve(__dir, '../../..'), process.cwd()].filter(Boolean);
  for (const c of cands) {
    try {
      const j = JSON.parse(readFileSync(join(c, 'config', 'repo-root.json'), 'utf8'));
      if (j?.root && existsSync(String(j.root))) return String(j.root);
    } catch { /* 没有指针 */ }
  }
  for (const c of cands) {
    if (existsSync(join(c, 'scripts', 'ai-toolkit.py'))) return c;
  }
  return resolve(__dir, '../../..');
}
const REPO = findRepoRoot();
const TRACE = process.env.QQBOT_TRACE_LOG || join(REPO, 'logs', 'turn-trace.jsonl');
function pickPython() {
  const env = String(process.env.QQBOT_PY || '').trim();
  if (env) return env;
  for (const root of [process.env.QQBOT_REPO_ROOT, process.env.QQBOT_ROOT, REPO].filter(Boolean)) {
    try {
      const j = JSON.parse(readFileSync(join(root, 'config', 'local-python.json'), 'utf8'));
      for (const c of (Array.isArray(j?.candidates) ? j.candidates : [])) {
        if (typeof c === 'string' && c && existsSync(c)) return c;
      }
    } catch { /* 没配置 */ }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}
const PY = pickPython();
const TOOLKIT = process.env.QQBOT_TOOLKIT || join(REPO, 'scripts', 'ai-toolkit.py');

/** 实测冷启（qwen4-35b-a3b-ud-fast，2026-12-08：45~70s）；判断"值不值得等"用它 */
export const COLD_START_EST_MS = 70_000;
/** 一次本地推理的兜底上限 */
const DEFAULT_TASK_TIMEOUT_MS = 240_000;

// ---------------------------------------------------------------------------
// 身份 / trace
// ---------------------------------------------------------------------------
let _seq = 0;

export function newId(prefix = 'id') {
  _seq = (_seq + 1) % 100000;
  const r = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${_seq.toString(36)}${r}`;
}

export function trace(rec = {}) {
  try {
    const line = JSON.stringify({ ts: Date.now(), iso: new Date().toISOString(), ...rec }) + '\n';
    mkdirSync(dirname(TRACE), { recursive: true });
    appendFileSync(TRACE, line, 'utf8');
  } catch { /* trace 失败不能影响主流程 */ }
  return rec;
}

export function resolveDataRoot(x) {
  // 2026-12-22（K2）：和 draw-core.dataRootOf 同一优先级 —— 实例显式给的根优先，
  // 进程级 QQBOT_MEMORY_DATA_ROOT 只能兜底。旧顺序(env 在前)会让同一进程里两个入口写不同根。
  if (typeof x === 'string' && x) return x;
  if (x && typeof x.dataRoot === 'string' && x.dataRoot) return x.dataRoot;
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (env) return env;
  return join(REPO, 'dshqqbot');
}

// ---------------------------------------------------------------------------
// 任务登记表（幂等 + 断点续查）
// ---------------------------------------------------------------------------
const MAX_TASKS = 200;

function tasksPath(dataRoot) {
  return join(String(dataRoot), '.qqbot', 'local-tasks.json');
}

function readTasks(dataRoot) {
  try {
    const j = JSON.parse(readFileSync(tasksPath(dataRoot), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function writeTasks(dataRoot, all) {
  try {
    const keys = Object.keys(all);
    if (keys.length > MAX_TASKS) {
      keys
        .sort((a, b) => Number(all[b]?.updated_at || 0) - Number(all[a]?.updated_at || 0))
        .slice(MAX_TASKS)
        .forEach((k) => { delete all[k]; });
    }
    const p = tasksPath(dataRoot);
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
    renameSync(tmp, p);
  } catch { /* 登记表坏了就退化成"不幂等"，不影响执行 */ }
}

export function getTask(dataRoot, taskId) {
  if (!taskId) return null;
  return readTasks(dataRoot)[String(taskId)] || null;
}

export function saveTask(dataRoot, rec) {
  if (!rec || !rec.task_id) return null;
  const all = readTasks(dataRoot);
  all[rec.task_id] = { ...rec, updated_at: Date.now() };
  writeTasks(dataRoot, all);
  return all[rec.task_id];
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------
function localEndpoint(input) {
  try {
    const u = new URL(input);
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', '[::1]'].includes(u.hostname) && !u.username && !u.password;
  } catch { return false; }
}

async function httpJson(url, { method = 'GET', body = null, timeoutMs = 5000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), Math.max(200, timeoutMs));
  try {
    if (process.env.QQBOT_PAIR_CONFIG && !localEndpoint(url)) throw Error('配对模式仅允许回环地址');
    const init = { method, signal: ac.signal, headers: {}, ...(process.env.QQBOT_PAIR_CONFIG ? {redirect:'error'} : {}) };
    if (body !== null) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const txt = await res.text();
    let json = null;
    try { json = txt ? JSON.parse(txt) : null; } catch { /* 非 JSON */ }
    return { ok: res.ok, status: res.status, json, text: txt };
  } catch (e) {
    return { ok: false, status: 0, json: null, text: '', error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(t);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// ---------------------------------------------------------------------------
// 资源：模型冷热 + GPU 授权
// ---------------------------------------------------------------------------

/**
 * 只看引擎端口（8180）——**不能**看 8080：8090/8080 代理自己会回 200，
 * 会把"没加载完"误判成"就绪"（audit 3.2）。
 */
export async function probeWarm(timeoutMs = 1500) {
  const r = await httpJson(`${ENGINE}/v1/models`, { timeoutMs });
  const ids = Array.isArray(r.json?.data) ? r.json.data.map((m) => String(m?.id || '')).filter(Boolean) : [];
  return { warm: r.ok && ids.length > 0, models: ids, error: r.error || (r.ok ? '' : `HTTP ${r.status}`) };
}

async function waitWarm(deadlineAt) {
  const t0 = Date.now();
  for (;;) {
    if (Date.now() >= deadlineAt) return { ok:false, ms:Date.now()-t0, error:'cold-start-timeout' };
    const p = await probeWarm(Math.min(1500,deadlineAt-Date.now()));
    if (p.warm) return { ok: true, ms: Date.now() - t0 };
    if (Date.now() > deadlineAt) return { ok: false, ms: Date.now() - t0, error: 'cold-start-timeout' };
    await sleep(Math.min(2000, Math.max(0,deadlineAt-Date.now())));
  }
}

/** 向 compute manager 申请 LLM 资源：ensure（没起就起）+ 租约（防止被人当闲置回收） */
export async function leaseLlm({ needGb = 16.0, waitMs = 120_000 } = {}) {
  if ((await import('./strata-control.mjs')).paused()) return {ok:false,error:'Strata 已手动暂停'};
  const ens = await httpJson(`${PANEL}/api/ensure/strata`, {
    method: 'POST', body: { need_gb: needGb, timeout: Math.ceil(waitMs / 1000) }, timeoutMs: waitMs,
  });
  if (!ens.ok) {
    return { ok: false, error: ens.json?.error?.message || ens.error || `ensure 失败 HTTP ${ens.status}` };
  }
  const lea = await httpJson(`${PANEL}/api/lease/strata`, { method: 'POST', body: {}, timeoutMs: 5000 });
  if (!lea.ok || !lea.json?.token) {
    return { ok: false, error: lea.json?.error?.message || lea.error || 'lease 失败（拿不到 token）' };
  }
  return { ok: true, leaseId: String(lea.json.token), already: !!ens.json?.already };
}

export async function releaseLlm(leaseId, reason = 'local-exec') {
  if (!leaseId) return { ok: true, skipped: true };
  const r = await httpJson(`${PANEL}/api/lease/${encodeURIComponent(leaseId)}`, {
    method: 'DELETE', timeoutMs: 8000,
  });
  // DELETE 路由可能带 query，兜底再试一次
  if (!r.ok) {
    await httpJson(`${PANEL}/api/lease/${encodeURIComponent(leaseId)}?reason=${encodeURIComponent(reason)}`, {
      method: 'DELETE', timeoutMs: 8000,
    });
  }
  return { ok: r.ok, status: r.status, error: r.error };
}

/** 出图/出片：必须先拿 job 凭证（manager 会腾退 LLM、拉起 comfyui、写 vram.hold） */
export async function acquireJob(kind, { ttlS = 2400 } = {}) {
  const r = await httpJson(`${PANEL}/api/job/acquire`, {
    method: 'POST', body: { kind, backend: 'comfyui', ttl_s: ttlS }, timeoutMs: 180_000,
  });
  if (!r.ok || !r.json?.token) {
    return { ok: false, error: r.json?.error?.message || r.error || `acquire 失败 HTTP ${r.status}`, raw: r.json };
  }
  return { ok: true, leaseId: String(r.json.token), plan: r.json.plan, job: r.json.job };
}

export async function releaseJob(leaseId, reason = 'local-exec') {
  if (!leaseId) return { ok: true, skipped: true };
  const r = await httpJson(`${PANEL}/api/job/release`, {
    method: 'POST', body: { token: leaseId, reason }, timeoutMs: 60_000,
  });
  return { ok: r.ok, status: r.status, error: r.error };
}

// ---------------------------------------------------------------------------
// 本地文本执行
// ---------------------------------------------------------------------------
async function chatStrata({ model, prompt, maxTokens = 512, temperature = 0.6, timeoutMs = 120_000, system = '' }) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt || '') });
  const body = {
    model: String(model || 'qwen4-35b-a3b-ud-fast'),
    messages,
    max_tokens: Number(maxTokens) || 512,
    temperature: Number(temperature),
    stream: false,
    enable_thinking: false,
    chat_template_kwargs: { enable_thinking: false },
  };
  const r = await httpJson(`${PROXY}/v1/chat/completions`, { method: 'POST', body, timeoutMs });
  if (!r.ok) return { ok: false, error: r.json?.error?.message || r.error || `HTTP ${r.status}` };
  const msg = r.json?.choices?.[0]?.message || {};
  const text = String(msg.content ?? '').trim();
  if (!text) return { ok: false, error: 'empty_content' };
  return { ok: true, text, usage: r.json?.usage || null };
}

/**
 * 云端把一段文本子任务交给本地模型。
 *
 * @param {object} p
 * @param {string} p.turnId
 * @param {string} [p.taskId]        幂等键；缺省自动生成
 * @param {string} p.description     任务说明（写进 trace，便于追"为什么调"）
 * @param {string} p.input           真正的输入文本
 * @param {string} [p.system]
 * @param {number} [p.deadlineMs]    调用方能等多久（默认 240s）
 * @param {boolean} [p.waitForCompletion=true]
 * @param {string} [p.expectedSchema] 'json' 时尝试把结果解析成对象
 * @param {string} [p.parentTaskId]
 * @param {string} [p.taskSource]    cloud-tool / outbound-hook / manual
 * @param {string} [p.model]
 * @param {string} [p.dataRoot]
 */
export async function executeLocalLlm(p = {}) {
  const dataRoot = resolveDataRoot(p.dataRoot);
  const turnId = String(p.turnId || newId('turn'));
  const taskId = String(p.taskId || newId('task'));
  const requestId = newId('req');
  const source = String(p.taskSource || 'cloud-tool');
  const deadlineMs = Math.max(5000, Number(p.deadlineMs) || DEFAULT_TASK_TIMEOUT_MS);
  const wait = p.waitForCompletion !== false;
  const desc = String(p.description || 'local text task').slice(0, 500);

  // 1) 幂等：同一个 task_id 不重复推理（无论上次是 accepted / running / 终态）
  const prev = getTask(dataRoot, taskId);
  if (prev && prev.state) {
    trace({ event: 'dedupe', turn_id: turnId, task_id: taskId, request_id: requestId,
      task_source: source, state: prev.state, model_provider: prev.model_provider || 'strata' });
    return { ...prev, duplicate: true, msg: `同一 task_id 已提交过（${prev.state}），未重复执行；要重跑请换 task_id` };
  }

  const base = {
    state: 'accepted', task_id: taskId, turn_id: turnId, request_id: requestId,
    parent_task_id: p.parentTaskId || '', task_source: source, description: desc,
    model_provider: 'strata', model_id: String(p.model || 'qwen4-35b-a3b-ud-fast'),
    lease_id: '', execution_id: '', created_at: Date.now(),
  };
  trace({ event: 'accept', ...base });

  const t0 = Date.now();
  const deadlineAt = t0 + deadlineMs;

  // 2) 冷热判断（只读，绝不会因为探测而拉起模型）
  if (process.env.QQBOT_PAIR_CONFIG && ![ENGINE,PROXY,PANEL].every(localEndpoint)) {
    const rec = saveTask(dataRoot,{...base,state:'failed',started:false,error:'配对模式仅允许本机模型和资源管理服务'});
    return {...rec,ok:false,msg:rec.error};
  }
  const warm0 = await probeWarm();
  base.warm_at_accept = warm0.warm;

  if (!warm0.warm) {
    if (!wait) {
      // 明确要求"不等"：不付冷启成本，如实回 accepted（不是成功）
      const rec = saveTask(dataRoot, {
        ...base, state: 'accepted', started: false,
        eta_ms: COLD_START_EST_MS,
        note: '本地模型未加载；调用方未要求等待，未启动冷启（避免 68s 白等）',
      });
      trace({ event: 'cold-denied', ...rec });
      return { ...rec, ok: false, msg: '本地模型冷着；未要求 wait_for_completion，已跳过冷启（任务未执行）' };
    }
    if (deadlineAt-Date.now() < COLD_START_EST_MS + 20_000) {
      const rec = saveTask(dataRoot, {
        ...base, state: 'accepted', started: false, eta_ms: COLD_START_EST_MS,
        note: `deadline ${deadlineMs}ms 覆盖不了冷启 ${COLD_START_EST_MS}ms + 执行`,
      });
      trace({ event: 'cold-deadline', ...rec });
      return { ...rec, ok: false, msg: '截止时间不足以覆盖冷启 + 执行，未启动（任务未执行）' };
    }
    // 3) 冷启：只有明确要求等待 + 时间够，才向 manager 申请授权
    const lea = await leaseLlm({ waitMs: Math.min(deadlineAt-Date.now()-5000, 180_000) });
    if (!lea.ok) {
      const rec = saveTask(dataRoot, { ...base, state: 'failed', error: `GPU 授权失败：${lea.error}` });
      trace({ event: 'lease-failed', ...rec });
      return { ...rec, ok: false, msg: `GPU 授权失败，未执行：${lea.error}` };
    }
    base.lease_id = lea.leaseId;
    trace({ event: 'lease', ...base, already: lea.already });

    const w = await waitWarm(deadlineAt);
    if (!w.ok) {
      await releaseLlm(lea.leaseId, 'cold-timeout');
      const rec = saveTask(dataRoot, { ...base, state: 'cancelled', error: 'cold-start-timeout',
        timings: { boot_ms: w.ms, total_ms: Date.now() - t0 } });
      trace({ event: 'cold-timeout', ...rec });
      return { ...rec, ok: false, msg: `冷启超时（${Math.round(w.ms / 1000)}s），任务未完成` };
    }
    // 冷启耗时要把 ensure() 阻塞的那段也算进来（实测 manager.start 会一直等到 ready）
    base.boot_ms = Date.now() - t0;
  }

  const running = saveTask(dataRoot, { ...base, state: 'running', started_at: Date.now() });
  trace({ event: 'run', ...running });

  const execId = newId('exec');
  const remaining = deadlineAt-Date.now();
  const r = remaining < 200 ? {ok:false,error:'deadline'} : await chatStrata({
    model: base.model_id,
    prompt: String(p.input || ''),
    system: String(p.system || ''),
    maxTokens: p.maxTokens,
    temperature: p.temperature,
    timeoutMs: Math.min(remaining, 300_000),
  });

  // 4) 归还 LLM 租约（不卸模型：空闲由 manager / 策略决定，避免刚用完就被杀）
  if (base.lease_id) {
    const rel = await releaseLlm(base.lease_id, 'local-exec-done');
    trace({ event: 'lease-release', turn_id: turnId, task_id: taskId, lease_id: base.lease_id, ok: rel.ok });
  }

  const totalMs = Date.now() - t0;
  if (!r.ok) {
    const rec = saveTask(dataRoot, {
      ...base, state: 'failed', execution_id: execId, error: r.error,
      timings: { total_ms: totalMs }, finished_at: Date.now(),
    });
    trace({ event: 'failed', ...rec });
    return { ...rec, ok: false, msg: `本地执行失败：${r.error}` };
  }

  let parsed = null;
  if (String(p.expectedSchema || '').toLowerCase() === 'json') {
    try { parsed = JSON.parse(r.text); } catch {
      const rec = saveTask(dataRoot,{...base,state:'failed',execution_id:execId,error:'invalid-json',finished_at:Date.now()});
      trace({event:'invalid-json',task_id:taskId,turn_id:turnId});
      return {...rec,ok:false,msg:'本地模型返回的内容不是有效 JSON'};
    }
  }

  const rec = saveTask(dataRoot, {
    ...base, state: 'completed', execution_id: execId, result: r.text,
    result_json: parsed, usage: r.usage,
    timings: { boot_ms: base.boot_ms || 0, total_ms: totalMs }, finished_at: Date.now(),
  });
  trace({ event: 'completed', ...rec, output_chars: r.text.length });
  return { ...rec, ok: true, msg: `本地执行完成（${totalMs}ms${base.boot_ms ? `，含冷启 ${base.boot_ms}ms` : ''}）` };
}

// ---------------------------------------------------------------------------
// 图片 / 视频执行（ComfyUI）
// ---------------------------------------------------------------------------
function runPy(args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let errOut = '';
    let child;
    try {
      child = spawn(PY, [TOOLKIT, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, error: e instanceof Error ? e.message : String(e), stdout: '', stderr: '' });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve({ ok: false, error: 'timeout', stdout: out, stderr: errOut });
    }, Math.max(10_000, timeoutMs));
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { errOut += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message, stdout: out, stderr: errOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout: out, stderr: errOut, error: code === 0 ? '' : `exit ${code}` });
    });
  });
}

function lastJson(text) {
  const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try { return JSON.parse(lines[i]); } catch { /* 继续往前找 */ }
  }
  try { return JSON.parse(String(text || '').trim()); } catch { return null; }
}

/**
 * 云端提交图像/视频生成。
 * @param {'image'|'video'} kind
 */
export async function executeComfy(kind, p = {}) {
  const k = kind === 'video' ? 'video' : 'image';
  const dataRoot = resolveDataRoot(p.dataRoot);
  const turnId = String(p.turnId || newId('turn'));
  const taskId = String(p.taskId || newId(`task_${k}`));
  const requestId = newId('req');
  const source = String(p.taskSource || 'cloud-tool');
  const deadlineMs = Math.max(30_000, Number(p.deadlineMs) || (k === 'video' ? 1_800_000 : 900_000));
  const prev = getTask(dataRoot, taskId);
  if (prev && prev.state) {
    trace({ event: 'dedupe', turn_id: turnId, task_id: taskId, request_id: requestId, task_source: source, state: prev.state });
    return { ...prev, duplicate: true, msg: `同一 task_id 已提交过（${prev.state}），未重复提交；要重跑请换 task_id` };
  }

  const base = {
    state: 'accepted', kind: k, task_id: taskId, turn_id: turnId, request_id: requestId,
    parent_task_id: p.parentTaskId || '', task_source: source,
    model_provider: 'comfyui', model_id: String(p.model || (k === 'video' ? 'wan2.2-ti2v-5b' : 'krea')),
    lease_id: '', execution_id: '', created_at: Date.now(),
  };
  trace({ event: 'accept', ...base, prompt_chars: String(p.prompt || '').length });

  // 1) 必须先拿 GPU 凭证 —— 拿不到就 fail-closed，绝不直接打 8191
  const job = await acquireJob(k, { ttlS: Math.ceil(deadlineMs / 1000) + 600 });
  if (!job.ok) {
    const rec = saveTask(dataRoot, { ...base, state: 'failed', error: `GPU 授权失败：${job.error}` });
    trace({ event: 'lease-denied', ...rec });
    return { ...rec, ok: false, msg: `GPU 授权失败，未提交生成：${job.error}` };
  }
  base.lease_id = job.leaseId;
  const leaseStart = Date.now();
  trace({ event: 'lease', ...base, need_gb: job.plan?.need_gb, budget_key: job.plan?.budget_key });

  const running = saveTask(dataRoot, { ...base, state: 'running', started_at: Date.now() });
  trace({ event: 'run', ...running });

  const args = ['--json', k];
  if (p.prompt) args.push('-p', String(p.prompt));
  if (p.out) args.push('-o', String(p.out));
  if (p.width) args.push('--w', String(Math.round(Number(p.width))));
  if (p.height) args.push('--h', String(Math.round(Number(p.height))));
  if (p.steps) args.push('--steps', String(Math.round(Number(p.steps))));
  if (p.seed !== undefined && p.seed !== null && p.seed !== '') args.push('--seed', String(Math.round(Number(p.seed))));
  if (k === 'video' && p.frames) args.push('--frames', String(Math.round(Number(p.frames))));
  if (p.model) args.push('--model', String(p.model));

  const execId = newId('exec');
  const r = await runPy(args, deadlineMs);
  const parsed = lastJson(r.stdout) || lastJson(r.stderr);

  // 2) 无论成败都要归还凭证（失败也要，否则 GPU 一直被占着）
  const rel = await releaseJob(job.leaseId, `${k}-${r.ok ? 'done' : 'failed'}`);
  trace({ event: 'lease-release', turn_id: turnId, task_id: taskId, lease_id: job.leaseId, ok: rel.ok });

  const totalMs = Date.now() - leaseStart;
  if (!r.ok || !parsed || parsed.ok !== true) {
    const rec = saveTask(dataRoot, {
      ...base, state: 'failed', execution_id: execId,
      error: String(parsed?.error || r.error || 'executor-failed'),
      timings: { total_ms: totalMs }, finished_at: Date.now(),
    });
    trace({ event: 'failed', ...rec, stderr: String(r.stderr || '').slice(-500) });
    return { ...rec, ok: false, msg: `${k} 生成失败：${rec.error}` };
  }

  const rec = saveTask(dataRoot, {
    ...base, state: 'completed', execution_id: execId,
    path: String(parsed.path || parsed.out || ''), width: parsed.width || null, height: parsed.height || null,
    bytes: parsed.bytes || null, timings: { total_ms: totalMs }, result_json: parsed, finished_at: Date.now(),
  });
  trace({ event: 'completed', ...rec });
  return { ...rec, ok: true, msg: `${k} 生成完成（${totalMs}ms）→ ${rec.path || '(见 result_json)'}` };
}

export default {
  newId, trace, probeWarm, leaseLlm, releaseLlm, acquireJob, releaseJob,
  executeLocalLlm, executeComfy, getTask, saveTask, resolveDataRoot, COLD_START_EST_MS,
};
