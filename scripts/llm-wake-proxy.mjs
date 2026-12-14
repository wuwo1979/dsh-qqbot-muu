/**
 * llm-wake-proxy.mjs — 本地模型的"模型登记 + 叫醒 + 空闲卸载"代理（0 显存）
 *
 * 为什么要有它：
 *   Qwen4 一装进显存就吃 15GB，不装又会像 dsh 那样直接 Connection error。
 *   所以在 dsh 和真模型之间放一个十几 MB 的 Node 代理（0 显存、约 40MB 内存）：
 *     · /v1/models 由代理自己回答 —— dsh 的模型下拉框能立刻列出**所有**登记的模型，
 *       一个字节的权重都不用读进显存
 *     · 请求进来时，按请求里的 model 名找到对应服务；端口没起就先拉起，等它就绪再转发
 *       （换模型时先把正在占卡的那个 stop 掉，22GB 卡放不下两个）
 *     · 每个模型单独记空闲时间：超过 idle_sec 没人用 → 执行它的 stop 命令，显存归零
 *
 * 模型清单：services/compute/models.json
 *   · id       dsh 下拉框里显示的名字
 *   · context  上下文长度（8k/32k/64k/128k 或 8192 这种数字）；改这里就是改上下文
 *   · start    拉起命令，{context} 会被替换成 context（脚本里通常当 %1 用）
 *   · stop     卸载命令；留空 = 只能靠调用方自己停
 *   · port     这个服务监听的本机端口（健康检查打 /v1/models）
 *   · graveyard kind=chat/image/video 只是标注，方便以后接生图/视频模型
 *
 * dsh 里填一个固定地址：http://127.0.0.1:8081/v1（模型名从下拉框里选）。
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const PORT = Number(process.env.WAKE_PORT || 8080);
// 同时监听多个端口：8080 是历史约定（dsh 的本地 provider、gateway、插件都指这里），
// 8081 是上一版给 dsh 填的地址。两个都开，客户端不用改配置。
const PORTS = String(process.env.WAKE_PORTS || `${PORT},8081`)
  .split(',')
  .map((s) => parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n) && n > 0);
const REGISTRY = process.env.MODELS_JSON || 'F:\\qqbot\\services\\compute\\models.json';
const LOG = process.env.WAKE_LOG || 'F:\\qqbot\\logs\\wake-proxy.log';
const WAKE_TIMEOUT_MS = Number(process.env.WAKE_TIMEOUT_MS || 240_000);

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, line);
  } catch { /* 日志失败不影响主流程 */ }
}

// 这个进程是"总开关"：它一死，网关和引擎会跟着一起死（都是它的子进程），
// dsh 立刻回到 Connection error。所以任何未捕获异常都只记日志、绝不让进程退出。
// 实测诱因：在 dsh 里中断/重发生成时，SSE 流被客户端掐断，写已关闭的响应会抛错。
process.on('uncaughtException', (e) => log(`未捕获异常（已忽略，保持常驻）：${e && e.stack ? e.stack : e}`));
process.on('unhandledRejection', (e) => log(`未处理的 Promise 拒绝（已忽略）：${e && e.stack ? e.stack : e}`));

// ── 模型登记表 ────────────────────────────────────────────────
/** 兜底登记表：models.json 不存在时也要能用（和文件里的默认值保持一致） */
const FALLBACK = {
  idle_sec: Number(process.env.IDLE_SEC || 300),
  default: 'qwen4-35b-a3b-compact',
  models: [{
    id: 'qwen4-35b-a3b-compact',
    kind: 'chat',
    port: 8080,
    context: '32k',
    start: 'F:\\qqbot\\services\\compute\\start_strata_qwen4.bat {context}',
    stop: 'C:\\Users\\Administrator\\AppData\\Local\\Strata\\components\\control\\0.1.74.4\\bin\\strata.cmd launch --stop --preset qwen4-32k',
  }],
};

function loadRegistry() {
  try {
    if (!existsSync(REGISTRY)) return FALLBACK;
    const j = JSON.parse(readFileSync(REGISTRY, 'utf8'));
    const list = Array.isArray(j?.models) ? j.models.filter((m) => m && m.id) : [];
    if (list.length === 0) return FALLBACK;
    const idle = Number(j.idle_sec ?? process.env.IDLE_SEC ?? FALLBACK.idle_sec);
    const models = list.map((m) => ({
      id: String(m.id),
      kind: String(m.kind || 'chat'),
      port: Number(m.port) || 8080,
      context: String(m.context || '32k'),
      start: String(m.start || '').trim(),
      stop: String(m.stop || '').trim(),
      enabled: m.enabled !== false,
      // 2026-12-08 修：这两项以前在归一化时被丢掉：
      //   aliases 丢了 → byId() 里的别名路由永远匹配不到，dsh 下拉框里的中文名/别名全落到默认模型；
      //   engine_name 丢了 → 引擎自报的 id 和登记 id 不一致时判定成"端口上是别的模型"。
      aliases: Array.isArray(m.aliases) ? m.aliases.map((a) => String(a)) : [],
      engine_name: String(m.engine_name || '').trim(),
    }));
    return {
      idle_sec: Number.isFinite(idle) && idle > 0 ? idle : 300,
      default: String(j.default || models[0].id),
      models,
    };
  } catch (e) {
    log(`登记表读取失败，用兜底：${e instanceof Error ? e.message : String(e)}`);
    return FALLBACK;
  }
}

const REG = loadRegistry();
const IDLE_SEC = REG.idle_sec;
const lastUse = new Map();      // id -> 上次使用时间
const starting = new Map();     // id -> Promise
const bootInfo = new Map();     // id -> { startedAt, lastMs, ok }：冷启实测耗时，用于算 ETA
let lastStopAt = new Map();     // id -> 上次卸载时间

function ctxTokens(ctx) {
  const s = String(ctx || '').trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)k$/);
  if (m) return Math.round(Number(m[1]) * 1024);
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : 32768;
}

function byId(id) {
  const want = String(id || '').trim();
  const hit = REG.models.find((m) => m.id === want);
  if (hit) return hit;
  // dsh 的模型下拉框是它自己的固定清单（不读 /v1/models），条目名和真实模型 id 不一定一致，
  // 所以每张登记表可以写 aliases：客户端发这个名字，就路由到这个模型。
  const lw = want.toLowerCase();
  const alias = REG.models.find((m) => Array.isArray(m.aliases) && m.aliases.some((a) => String(a).toLowerCase() === lw));
  if (alias) return alias;
  if (want) log(`模型名 "${want}" 没有登记也没有别名，按默认模型 ${REG.default} 处理`);
  return REG.models.find((m) => m.id === REG.default) || REG.models[0];
}

function enabledModels() {
  return REG.models.filter((m) => m.enabled);
}

// ── 上游探测 / 转发 ───────────────────────────────────────────
function probe(port, path = '/v1/models') {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', timeout: 4000 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function run(cmd) {
  if (!cmd) return false;
  try {
    // windowsVerbatimArguments：把整条命令原样交给 cmd /c。
    // 用数组 spawn 时 Node 会给带空格的参数加引号，而 `start "" /min "<路径> 32k"` 会被当成
    // "一个文件名里带空格的可执行文件"，结果一声不响什么都不跑（2026-12-05 踩过）。
    // 2026-12-05 修：这里**不能加 detached**。Node 在 Windows 上让 detached 子进程
    // 「拥有自己的控制台窗口」，windowsHide 压不住它 —— 用户实测任务栏堆了一排 cmd 黑窗。
    // 去掉 detached 后 windowsHide 才真正生效（CREATE_NO_WINDOW），一个窗口都不弹。
    // 2026-12-08：加 exit/error 回执。以前子进程一声不响地失败，日志里只有一句"拉起"，
    // 然后一路等到 240s 超时，根本看不出是 bat 没跑、还是引擎起不来。
    const child = spawn('cmd.exe', ['/c', cmd], {
      stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
    });
    child.on('error', (e) => log(`命令启动失败：${e instanceof Error ? e.message : String(e)} :: ${cmd}`));
    child.on('exit', (code, signal) => log(`命令退出 code=${code} signal=${signal || '-'} :: ${cmd.slice(0, 120)}`));
    child.unref();
    return true;
  } catch (e) {
    log(`命令执行失败：${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** 显存租约：出图/唱歌/视频任务会写一个 hold 文件，期间不拉起大模型。
 *  22G 卡上 UD 版一个人就要 21G，和出图(9~12G)物理上不能共存；
 *  与其让两边都失败，不如让 LLM 让路（客户端回落云端），任务跑完再恢复。
 *  文件格式：{"until": <epoch_ms>, "reason": "episode2:images"}
 */
function vramHold() {
  const p = 'F:\\qqbot\\logs\\vram.hold';
  try {
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (j && j.until && Date.now() < Number(j.until)) return j;
  } catch { /* 坏文件当作没锁 */ }
  return null;
}

/** 拉起某个模型；并发请求共用同一份等待 */
function wake(entry) {
  if (starting.has(entry.id)) return starting.get(entry.id);
  const held = vramHold();
  if (held) {
    log(`[${entry.id}] 显存被任务占用（${held.reason}），本次不拉起，调用方回落云端`);
    return Promise.resolve(false);
  }
  bootInfo.set(entry.id, { startedAt: Date.now(), lastMs: bootInfo.get(entry.id)?.lastMs || 0, ok: null });
  const p = (async () => {
    const t0 = Date.now();
    // 2026-12-14：35B 需要约 19GB 主机内存存 experts；本地 TTS 的 GSV/Index 后端
    // 常驻时会把主机内存吃满，引擎报 "no host memory for the experts"。
    // 拉大模型前先让空闲的 TTS 后端退场；正在合成（inflight>0）就不打扰。
    if (/qwen4|qwen3\.6|qwen3\.8/i.test(entry.id)) {
      try {
        const base = 'http://127.0.0.1:9881';
        const h = await (await fetch(base + '/health', { signal: AbortSignal.timeout(1500) })).json();
        const busy = Object.values(h?.supervisor || {}).some((x) => x && Number(x.inflight) > 0);
        if (!busy) {
          for (const name of ['gsv', 'breeze', 'index']) {
            await fetch(base + '/admin/stop-backend', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name }), signal: AbortSignal.timeout(2000),
            }).catch(() => {});
          }
          log(`[${entry.id}] 已让空闲 TTS 后端退场，释放主机内存`);
        }
      } catch { /* TTS 没起就不管 */ }
    }
    const cmd = entry.start.replace(/\{context\}/g, entry.context);
    log(`[${entry.id}] ${entry.port} 不在，拉起：${cmd}`);
    if (!run(cmd)) return false;
    while (Date.now() - t0 < WAKE_TIMEOUT_MS) {
      if (await probe(entry.port)) {
        const s = Math.round((Date.now() - t0) / 1000);
        bootInfo.set(entry.id, { startedAt: t0, lastMs: Date.now() - t0, ok: true });
        log(`[${entry.id}] 就绪，用时 ${s}s（context=${entry.context}）`);
        return true;
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
    bootInfo.set(entry.id, { startedAt: t0, lastMs: Date.now() - t0, ok: false });
    log(`[${entry.id}] 等待超时 ${Math.round(WAKE_TIMEOUT_MS / 1000)}s，本次失败（调用方回落云端）`);
    return false;
  })().finally(() => starting.delete(entry.id));
  starting.set(entry.id, p);
  return p;
}

/** 卸载某个模型并等端口真的消失（换模型前必须先腾卡） */
async function shutdown(entry) {
  if (!entry.stop) return;
  const t0 = Date.now();
  lastStopAt.set(entry.id, Date.now());
  log(`[${entry.id}] 卸载（${entry.stop}）`);
  run(entry.stop);
  // 30s 足够：按端口 kill 的 stop 脚本 2s 内就释放监听。以前等 90s，
  // 而 preset 式 stop 对 serve 拉起的引擎根本无效，于是每次都白白等满 90s。
  while (Date.now() - t0 < 30_000) {
    if (!(await probe(entry.port))) {
      log(`[${entry.id}] 已卸载，显存释放`);
      lastUse.delete(entry.id);
      fanTouchedAt = 0;      // 模型卸了，下次再被叫醒时重新升档（见 ensureFanTask）
      return true;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  log(`[${entry.id}] 30s 内没停下来，继续下一步`);
  return false;
}

// ── 风扇：真正开始推理时切到 task 档（2026-12-12）──────────────────────
// 为什么放在这里：以前只有「启动 bat」会切档，可模型是常驻的（空闲 30 分钟才卸），
// 于是模型已经在显存里时来的后续请求根本不走启动脚本 —— GPU 满负载推理，
// 风扇还停在日常 22%（或上一次的旧档），热到降频，看起来就是"本地算力跑不满"。
// 这里在每次真正转发推理前补一刀：3 分钟内只动一次（已在 task 档时 fan-mode 自己也直接返回），
// 档位数值仍全部来自主人的配置文件。
const FAN_SCRIPT = process.env.QQBOT_FAN_SCRIPT || 'F:\\qqbot\\scripts\\fan-mode.py';
const FAN_PY = process.env.QQBOT_PY || 'E:\\Anaconda\\envs\\ai25\\python.exe';
let fanTouchedAt = 0;

function ensureFanTask(reason) {
  if (Date.now() - fanTouchedAt < 3 * 60_000) return;
  fanTouchedAt = Date.now();
  if (!existsSync(FAN_SCRIPT) || !existsSync(FAN_PY)) return;
  try {
    // 直接 spawn（不经 cmd）：路径里没有空格，走 cmd /c 反而会被引号规则打散，
    // 实测报「文件名、目录名或卷标语法不正确」并以 code=1 退出 —— 风扇就永远升不了档。
    const child = spawn(FAN_PY, [FAN_SCRIPT, '--task', '--force'], { stdio: 'ignore', windowsHide: true });
    child.on('error', (e) => log(`[fan] 启动失败：${e instanceof Error ? e.message : String(e)}`));
    child.on('exit', (code) => { if (code) log(`[fan] fan-mode 退出 code=${code}`); });
    child.unref();
  } catch (e) {
    log(`[fan] 切档失败：${e instanceof Error ? e.message : String(e)}`);
  }
  log(`[fan] 开始推理（${reason}）→ 已请求切 task 档`);
}

/** 端口上现在跑的是哪些模型 id（端口不通返回空数组） */
function upstreamModels(port) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/models', method: 'GET', timeout: 4000 }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(text);
          resolve(Array.isArray(j?.data) ? j.data.map((m) => String(m?.id || '')).filter(Boolean) : []);
        } catch { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.end();
  });
}

/** 名字算不算同一个模型（flash-next 的对外名是 qwen3.8-flash-next-coder-iq1_m 这种带后缀的） */
function sameModel(a, b) {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  if (!x || !y) return false;
  return x === y || y.startsWith(x) || x.startsWith(y);
}

/** 一个登记条目可能被上游报成好几个名字：登记 id、别名，以及引擎 profile 里的 model_name。
 *  对齐这三个才不会把"同一个引擎"误判成"换模型了"。 */
function namesOf(entry) {
  const out = [entry.id];
  for (const a of entry.aliases || []) out.push(String(a));
  if (entry.engine_name) out.push(String(entry.engine_name));
  return out;
}

/** 端口上跑的是不是就是这一条（任一对得上就算） */
function portHas(ids, entry) {
  const names = namesOf(entry);
  return ids.some((id) => names.some((n) => sameModel(id, n)));
}

/** 端口被别的模型占着（同端口只有一个模型能活）→ 先停它。
 *  2026-12-08 修：以前只要同端口就停，把"同一个引擎的另一个名字"也一起停掉，
 *  于是每个请求都要：等 90s 停不掉 → 冷启 24s → 首次推理 55s。
 *  日志实测（12-07 15:17:49 → 15:19:46）一条 22 字请求花了 117s。
 *  现在：共享同一条 start 命令、或名字能对上端口上现有模型的条目，一律视为同一个引擎，不动。
 */
async function freePort(entry) {
  const ids = await upstreamModels(entry.port);
  for (const other of enabledModels()) {
    if (other.id === entry.id || other.port !== entry.port) continue;
    if (other.start && entry.start && other.start === entry.start) continue;
    if (portHas(ids, other) || portHas(ids, entry)) continue;
    if (await probe(other.port)) await shutdown(other);
  }
}

function stopIdleTick() {
  for (const entry of enabledModels()) {
    const used = lastUse.get(entry.id) || 0;
    if (!used) continue;
    if ((Date.now() - used) / 1000 < IDLE_SEC) continue;
    if (Date.now() - (lastStopAt.get(entry.id) || 0) < 120_000) continue;
    shutdown(entry);
  }
}
setInterval(stopIdleTick, 30_000).unref();

// ── HTTP ─────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  // 客户端中途断开（dsh 里点"停止"或重发）会让 res/req 抛 EPIPE / ERR_STREAM_WRITE_AFTER_END，
  // 不接管就会把整个代理带崩 → 网关和引擎一起死 → dsh 回到 Connection error。
  req.on('error', () => {});
  res.on('error', () => {});
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
   try {
    const body = Buffer.concat(chunks);
    // 有些 Strata 模型（Qwen3.6 / Qwen4 系）默认会"先思考再回答"，
    // thinking 会把 max_tokens 全吃掉 → 正文为空。聊天场景统一关掉思考：
    // 客户端没显式要求就补 enable_thinking=false / reasoning_effort=off。
    let outBody = body;
    if (body.length && /\/chat\/completions/.test(String(req.url || ''))) {
      try {
        const j = JSON.parse(body.toString('utf8'));
        try {
          // 诊断用：看清客户端到底塞了多少东西进来（只在 /chat/completions 上打一行）
          const msgs = Array.isArray(j.messages) ? j.messages : [];
          const sysLen = msgs.filter((m) => m && m.role === 'system').map((m) => String(m.content || '').length).reduce((a, b) => a + b, 0);
          const userLen = msgs.filter((m) => m && m.role === 'user').map((m) => String(m.content || '').length).reduce((a, b) => a + b, 0);
          const toolLen = JSON.stringify(j.tools || []).length;
          if (!global.__loggedShape) { global.__loggedShape = true; }
          log(`[req] body=${body.length}B msgs=${msgs.length} sys=${sysLen}字 user=${userLen}字 tools=${toolLen}B`);
        } catch { /* ignore */ }
        if (j && j.enable_thinking === undefined && j.reasoning_effort === undefined && j.thinking === undefined) {
          // 思考 = 智力来源，不能一刀切关掉。
          // 只有"短回复"（max_tokens <= 256，群里寒暄那类）才关，否则 reasoning 会把额度吃光、正文为空；
          // 任务型请求（max_tokens 更大或没给）保持思考，复杂任务全靠它。
          const mt = Number(j.max_tokens || j.max_completion_tokens || 0);
          if (mt && mt <= 256) {
            // 短期闲话：关思考，否则额度全被 reasoning 吃掉、正文为空
            j.enable_thinking = false;
            j.reasoning_effort = 'off';
          } else if (!mt) {
            // 没给额度：给它 2048，让"思考 + 正文"都装得下（不给就会因额度太小而正文为空）
            j.max_tokens = 2048;
          } else if (mt < 2048) {
            // 额度太小：思考会先烧掉全部 token → 抬到 2048，输出上限不降、质量不降
            j.max_tokens = 2048;
          }
          outBody = Buffer.from(JSON.stringify(j), 'utf8');
        }
      } catch { /* 不是 JSON 就原样转发 */ }
    }
    const path = (req.url || '').split('?')[0];

    if (path === '/wake/status') {
      const items = [];
      for (const entry of enabledModels()) {
        const used = lastUse.get(entry.id) || 0;
        const up = await probe(entry.port);
        const b = bootInfo.get(entry.id);
        const warming = starting.has(entry.id);
        const etaMs = up ? 0 : warming
          ? Math.max(1000, (b?.lastMs || WAKE_TIMEOUT_MS) - (Date.now() - (b?.startedAt || Date.now())))
          : (b?.lastMs || 0);
        items.push({
          id: entry.id,
          port: entry.port,
          context: entry.context,
          up,
          state: up ? 'ready' : warming ? 'warming' : 'cold',
          etaMs,
          lastBootMs: b?.lastMs || null,
          idleSec: used ? Math.round((Date.now() - used) / 1000) : null,
        });
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ idle_sec: IDLE_SEC, models: items }));
      return;
    }

    // 预热：把「加载 21G 权重」从用户按下发送之后，提前到用户还在打字的时候。
    // 只触发、不等就绪（wake 内部有 starting 去重，重复调用安全），所以这个接口 1ms 返回。
    // 调用方：scripts/warm-on-focus.py（检测到 WorkBuddy 在前台就调一次）。
    if (path === '/wake/preload') {
      const q = new URL(req.url || '/', 'http://127.0.0.1');
      let want = q.searchParams.get('model') || '';
      if (!want && body.length) {
        try { want = JSON.parse(body.toString('utf8')).model || ''; } catch { /* 非 JSON 忽略 */ }
      }
      const entry = (want && byId(want)) || REG.models.find((m) => m.id === REG.default) || REG.models[0];
      if (!entry) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'no_model' }));
        return;
      }
      const up = await probe(entry.port);
      // 已经就绪：刷新 lastUse = 「人还在这里用」，不让它 30 分钟一到就卸掉。
      // 注意这不等于常驻：预热门只在「前台是 WorkBuddy 且 60s 内有键鼠输入」时才调这里，
      // 人一走开就不再刷新，30 分钟后照样卸载。
      if (up) {
        lastUse.set(entry.id, Date.now());
      } else {
        // 两段式预热：先等引擎起来，再打一条 1-token 请求把「首次推理惩罚」也吃掉。
        // 实测（2026-12-06）：端口 ready 只要 12s，但第一条真实请求要 55s（KV cache + kernel 首次编译），
        // 第二条就回到 0.25s。这 55s 如果留给用户，照样会被当成卡死。
        wake(entry)
          .then(async (ok) => {
            if (!ok) return;
            const t0 = Date.now();
            try {
              await fetch(`http://127.0.0.1:${entry.port}/v1/chat/completions`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  model: entry.id,
                  messages: [{ role: 'user', content: 'hi' }],
                  max_tokens: 1,
                  stream: false,
                }),
                signal: AbortSignal.timeout(180_000),
              });
              log(`[preload:${entry.id}] 热身完成，用时 ${Math.round((Date.now() - t0) / 1000)}s，首条真实请求不再吃首次惩罚`);
            } catch (e) {
              log(`[preload:${entry.id}] 热身失败（不影响后续）：${e?.message || e}`);
            }
          })
          .catch((e) => log(`[preload:${entry.id}] 失败 ${e?.message || e}`));
        log(`[preload:${entry.id}] 收到预热请求，开始冷启 + 热身（不阻塞调用方）`);
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, model: entry.id, already_up: up }));
      return;
    }

    // 模型清单：代理自己答，不读权重、不占显存
    if (path === '/v1/models') {
      const data = enabledModels().map((m) => ({
        id: m.id,
        object: 'model',
        owned_by: m.kind === 'chat' ? 'local' : `local-${m.kind}`,
        created: Math.floor(Date.now() / 1000),
        context_length: ctxTokens(m.context),
      }));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ object: 'list', data }));
      return;
    }

    let entry = REG.models.find((m) => m.id === REG.default) || REG.models[0];
    if (body.length) {
      try {
        const j = JSON.parse(body.toString('utf8'));
        if (j && j.model) entry = byId(j.model);
      } catch { /* 非 JSON / 流式体，用默认模型 */ }
    }

    // 端口活着 ≠ 上面就是我们想要的那个模型：同一端口只能驻一个模型，
    // 请求换了模型就得先把旧 model 停掉再拉新的（否则上游会回 404 unknown model）。
    const ids = await upstreamModels(entry.port);
    if (ids.length === 0) {
      await freePort(entry);
      // 2026-12-09 阶段 0（doc: docs/arch-v3/00-stage0-audit.md §3.2 / §3.10②）：
      // 老行为是「回 503 的同时后台 wake()」，于是云端答完 68s 后本地正好起来，
      // 用户看到"云端答完本地又跑一遍"。现在默认**不冷启**：
      // 只有调用方显式带 x-wake-allow: 1（=它真的愿意为这次请求等本地）才启动，
      // 其余一律只回 503 + eta，让调用方自己决定回落云端。
      const waitMode = String(req.headers['x-wake-wait'] || '') === '1';
      const allowWake = waitMode
        || String(req.headers['x-wake-allow'] || '') === '1'
        || new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('wake') === '1';
      if (!waitMode) {
        const b = bootInfo.get(entry.id);
        const eta = b?.lastMs || Number(process.env.WAKE_ETA_MS || 240_000);
        const startedNow = allowWake && !starting.has(entry.id);
        if (startedNow) wake(entry).catch(() => {});
        res.writeHead(503, {
          'content-type': 'application/json; charset=utf-8',
          'retry-after': String(Math.max(5, Math.ceil(eta / 1000))),
        });
        res.end(JSON.stringify({
          error: {
            message: `本地模型 ${entry.id} 未就绪（冷启约 ${Math.ceil(eta / 1000)}s）`
              + (startedNow ? '，已按 x-wake-allow 后台加载' : '；未授权冷启，请回落云端（需要启动请带 x-wake-allow: 1）'),
            type: startedNow ? 'local_warming' : 'local_not_started',
          },
          model: entry.id,
          state: startedNow ? 'warming' : 'cold',
          started: startedNow,
          eta_ms: eta,
        }));
        return;
      }
      if (!(await wake(entry))) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: `本地模型 ${entry.id} 启动失败或超时，请回落云端`, type: 'local_wake_failed' } }));
        return;
      }
    } else if (!portHas(ids, entry)) {
      log(`[${entry.id}] 端口上现在是 ${ids.join(',')}，先换下来再拉起`);
      await freePort(entry);
      if (!(await wake(entry))) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: `切换到 ${entry.id} 失败，请回落云端`, type: 'local_swap_failed' } }));
        return;
      }
    }
    lastUse.set(entry.id, Date.now());
    // 马上要真推理了：确保风扇在 task 档（常驻模型不会重跑启动 bat，这里是唯一入口）
    ensureFanTask(entry.id);

    const headers = { ...req.headers, host: `127.0.0.1:${entry.port}` };
    delete headers['content-length'];

    // 透传（含 SSE 流式）
    const up = http.request({
      host: '127.0.0.1', port: entry.port, path: req.url, method: req.method, headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', (e) => {
      log(`[${entry.id}] 转发失败：${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: '本地模型连接失败', type: 'local_upstream_error' } }));
    });
    if (outBody.length) up.write(outBody);
    up.end();
   } catch (e) {
    log(`处理请求失败：${e && e.stack ? e.stack : e}`);
    try {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'proxy error', type: 'proxy_error' } }));
    } catch { /* 响应已断，忽略 */ }
   }
  });
});

// ── 伴随服务（网关等）：代理启动时顺手拉起，掉线了也补起来 ──────────────
// 为什么放在这里：Windows 启动项里塞多个 vbs 不可靠（WSH 偶发不执行），
// 而代理本身是常驻的，让它负责"一个入口拉起所有 0 显存服务"最省事。
const SIDECARS = (() => {
  try {
    if (!existsSync(REGISTRY)) return [];
    const j = JSON.parse(readFileSync(REGISTRY, 'utf8'));
    const list = Array.isArray(j?.sidecars) ? j.sidecars : [];
    return list.filter((s) => s && s.port && s.start).map((s) => ({
      id: String(s.id || `sidecar-${s.port}`),
      port: Number(s.port),
      start: String(s.start),
    }));
  } catch { return []; }
})();

async function ensureSidecars() {
  for (const s of SIDECARS) {
    if (await probe(s.port, '/healthz')) continue;
    log(`[sidecar:${s.id}] ${s.port} 不在，拉起`);
    run(s.start);
  }
}
ensureSidecars();
setInterval(ensureSidecars, 120_000).unref();

// 代理重启时，显存里可能还躺着上一轮拉起、没人认领的模型（lastUse 丢了就永远不会卸）。
// 这里把"已经在跑且模型对得上"的实例接管过来，重新开始计空闲，照样到点卸载。
async function adoptRunning() {
  for (const entry of enabledModels()) {
    const ids = await upstreamModels(entry.port);
    if (ids.length && portHas(ids, entry)) {
      lastUse.set(entry.id, Date.now());
      log(`[${entry.id}] 接管已运行实例（${entry.port}），空闲 ${IDLE_SEC}s 后照样卸载`);
    }
  }
}
adoptRunning();

// 单实例守卫：计划任务看门狗每 3 分钟会执行一次本文件，已经在跑就必须安静退出，
// 否则每次都会撞 EADDRINUSE 刷一屏错误。
{
  let alive = false;
  try {
    const r = await fetch('http://127.0.0.1:8080/wake/status', { signal: AbortSignal.timeout(1200) });
    alive = r.ok;
  } catch { alive = false; }
  if (alive) {
    console.log('[wake-proxy] 已有实例在跑，本次退出');
    // 退出码 3：告诉守护循环"不是崩了，是重复启动"，让它慢点重试
    process.exit(3);
  }
}

server.listen(PORTS[0], '127.0.0.1', () => {
  log(`代理已启动：${PORTS.map((p) => `http://127.0.0.1:${p}/v1`).join(' / ')}，登记 ${enabledModels().length} 个模型，空闲 ${IDLE_SEC}s 卸载`);
  console.log(`[wake-proxy] ports=${PORTS.join(',')} models=${enabledModels().map((m) => `${m.id}@${m.port}`).join(', ')} idle=${IDLE_SEC}s`);
});
for (const extra of PORTS.slice(1)) {
  try {
    const s2 = http.createServer(server.listeners('request')[0]);
    s2.on('error', (e) => log(`端口 ${extra} 监听失败：${e instanceof Error ? e.message : String(e)}`));
    s2.listen(extra, '127.0.0.1');
  } catch (e) {
    log(`端口 ${extra} 启动失败：${e instanceof Error ? e.message : String(e)}`);
  }
}
