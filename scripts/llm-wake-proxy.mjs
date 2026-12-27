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
import { homedir } from 'node:os';
function pausedStrata(entry) {
  return (Number(entry?.port)===8180 || /strata/i.test(entry?.start||'')) && existsSync(join(homedir(),'.qqbot-strata-paused'));
}
function rejectPaused(entry,res) {
  if (!pausedStrata(entry)) return false;
  res.writeHead(503,{'content-type':'application/json'});
  res.end(JSON.stringify({ok:false,error:'strata_manually_paused'})); return true;
}
import http from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根：从脚本自身位置推出来（scripts/ 的上一级）。
// 以前这里写死 F:\qqbot\...，换个 checkout 目录（或别人 npm 装下来）就全指错地方。
const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.QQBOT_ROOT || join(SELF_DIR, '..');

const PORT = Number(process.env.WAKE_PORT || 8080);
// 同时监听多个端口：8080 是历史约定（dsh 的本地 provider、gateway、插件都指这里），
// 8081 是上一版给 dsh 填的地址。两个都开，客户端不用改配置。
const PORTS = String(process.env.WAKE_PORTS || `${PORT},8081`)
  .split(',')
  .map((s) => parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n) && n > 0);
const REGISTRY = process.env.MODELS_JSON || join(REPO_ROOT, 'services', 'compute', 'models.json');
const LOG = process.env.WAKE_LOG || join(REPO_ROOT, 'logs', 'wake-proxy.log');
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
    // 2026-12-20 修（Q2-FALLBACK-PORT）：原来写 8080 —— 那是唤醒代理【自己】监听的历史端口。
    // 后果有两层，第二层更糟：
    //   1) probe(8080) 探到自己，对根本没启动的引擎报"已就绪"；
    //   2) /health 这类没有专门分支的路径会「透传给 entry.port」，
    //      于是代理把请求转发给同一台机器上另一个代理实例，用户拿到别人的模型名。
    // 真实登记表（services/compute/models.json）和启动脚本（start_strata_*.bat）都是 8180。
    port: 8180,
    // 2026-12-20 修：FALLBACK 条目漏了 enabled，而 enabledModels() 用 filter(m => m.enabled)，
    // undefined 即被过滤 → 兜底表退化成空表（日志里那句"登记 0 个模型"），/v1/models 回 []，
    // 模型下拉框一个都选不到。文件里的条目经过归一化会补上 enabled，兜底这份是手写的，得自己写全。
    enabled: true,
    context: '32k',
    start: join(REPO_ROOT, 'services', 'compute', 'start_strata_qwen4.bat') + ' {context}',
    // 2026-12-19: strata 不在 PATH；版本目录会被升级删掉，所以运行时动态找最新版
    // 2026-12-20: 位置优先用环境变量 STRATA_HOME，再退回本机默认安装路径（只在 Win 上有意义）
    stop: (() => {
      try {
        const base = process.env.STRATA_HOME
          || join(process.env.LOCALAPPDATA || '', 'Strata', 'components', 'control');
        const vs = readdirSync(base).filter(v => existsSync(join(base, v, 'bin', 'strata.cmd')));
        vs.sort((a, b) => { const pa = a.split('.').map(Number), pb = b.split('.').map(Number); for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; } return 0; });
        if (vs.length) return join(base, vs[vs.length - 1], 'bin', 'strata.cmd') + ' launch --stop --preset qwen4-32k';
      } catch { /* ignore */ }
      return 'strata launch --stop --preset qwen4-32k';
    })(),
  }],
};

/**
 * 登记表里的 start/stop 可能是**仓库相对路径**（`services/compute/x.bat`）
 * 或 `<REPO>` 占位（`<REPO>\services\compute\x.bat`，见 models.example.json 的 _路径 说明）。
 *
 * 为什么不能直接 spawn 相对路径：run() 走 `spawn('cmd.exe', ['/c', cmd])`，
 * cmd 拿到的相对路径是按**本代理进程的 cwd** 解析的，而代理是被 `start-gateway.vbs`
 * 之类从任意目录拉起来的 —— cwd 不一定是仓库根，于是相对路径找不到。
 * 这里在加载时就把这两种写法钉成 REPO_ROOT 下的绝对路径，spawn 端不用改。
 * （以盘符/UNC/`%VAR%`/`{context}` 开头的原样保留：那是用户自己写死的绝对命令。）
 */
function anchorPath(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return s;
  // 先把 <REPO> / ${REPO} / %REPO% 三种占位统一换成真仓库根
  const sub = s.replace(/<REPO>|\$\{REPO\}|%REPO%/gi, REPO_ROOT);
  // 只取命令第一个 token（可能带引号），后面的参数（含 {context}）保持不动
  const m = sub.match(/^("([^"]+)"|(\S+))(\s[\s\S]*)?$/);
  if (!m) return sub;
  const head = m[2] !== undefined ? m[2] : m[3];
  const tail = m[4] || '';
  if (/^([A-Za-z]:[\\/]|\\\\|%|\{)/.test(head)) return sub;
  // 形如 "strata launch ..." 这种靠 PATH 找的裸命令也放过（没有分隔符）
  if (!/[\\/]/.test(head)) return sub;
  return `"${join(REPO_ROOT, head)}"` + tail;
}

// For fixed-profile launchers a stale registry must not advertise more than
// --max-context. A user-selected smaller budget still takes precedence.
function profileContext(m) {
  const requested = String(m.context || '32k');
  const name = String(m.start || '').trim().replace(/^"|"$/g, '').split(/[\\/]/).pop().toLowerCase();
  const profile = new Map([
    ['start_strata_qwen4_ud_fast.bat', 'strata-qwen4-ud-fast.json'],
    ['start_strata_qwen4_ud.bat', 'strata-qwen4-ud-341k.json'],
    ['start_strata_uncensored.bat', 'strata-qwen36-uncensored.json'],
  ]).get(name);
  if (!profile) return requested;
  try {
    const { args } = JSON.parse(readFileSync(join(REPO_ROOT, 'services', 'compute', profile), 'utf8'));
    const pos = args.indexOf('--max-context');
    const cap = pos >= 0 ? Number(args[pos + 1]) : 0;
    if (Number.isSafeInteger(cap) && cap > 0 && cap < ctxTokens(requested)) return String(cap);
  } catch { log('无法读取本地上下文上限：' + profile); }
  return requested;
}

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
      // 2026-12-20：原来是 `|| 8080`。没写 port 的条目会静默指向代理自己的端口，
      // 和 FALLBACK 是同一个坑（透传给自己 / 探到自己）。缺 port 就该用推理端口 8180。
      port: Number(m.port) || 8180,
      context: profileContext(m),
      start: anchorPath(m.start),
      stop: anchorPath(m.stop),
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

// 2026-12-19 修（执行书 10 行「Q 先让 DSH 选得准」Q1）：
// 名字写错时必须明确说"不认识"，不能静默换成 default 继续跑。
// 原行为：只 log 一句就回落 → 调用方拿到 200 和一段正常回答，用户以为在用 A 模型，
// 其实跑的是 B。DSH 设置页里选了个没登记的条目就是这个现象（"选得不准且不报错"）。
//
// 返回约定：
//   对象 → 找到了（按 id 或别名）
//   null → want 非空且不认识（调用方必须回 400 unknown_model）
// want 为空（客户端没带 model）**仍然走默认模型**，这是正常契约，不是错误。
function byId(id) {
  const want = String(id || '').trim();
  if (!want) return REG.models.find((m) => m.id === REG.default) || REG.models[0] || null;
  const hit = REG.models.find((m) => m.id === want);
  if (hit) return hit;
  // dsh 的模型下拉框是它自己的固定清单（不读 /v1/models），条目名和真实模型 id 不一定一致，
  // 所以每张登记表可以写 aliases：客户端发这个名字，就路由到这个模型。
  const lw = want.toLowerCase();
  const alias = REG.models.find((m) => Array.isArray(m.aliases) && m.aliases.some((a) => String(a).toLowerCase() === lw));
  if (alias) return alias;
  log(`模型名 "${want}" 没有登记也没有别名 —— 拒绝（不再静默换成 ${REG.default}）`);
  return null;
}

// 名字不认识时的统一 400 回执：点名写错的那个、列出可用的名字，用户能直接对照改。
function unknownModelPayload(want) {
  const usable = [];
  for (const m of REG.models) {
    if (!m.enabled) continue;
    usable.push(m.id);
    for (const a of m.aliases || []) usable.push(a);
  }
  return {
    error: {
      type: 'unknown_model',
      message: `本地代理不认识模型名 "${want}"（不是登记 id，也不在任何 aliases 里）。`
        + `可用的名字：${usable.slice(0, 12).join(' / ')}${usable.length > 12 ? ` 等 ${usable.length} 个` : ''}。`
        + `默认模型是 ${REG.default}，但要用它得显式传这个名字。`,
      available: usable,
      default: REG.default,
    },
  };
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

function run(cmd, onFailure) {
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
    child.on('error', (e) => {
      onFailure?.();
      log('命令启动失败：' + String(e?.message || e));
    });
    child.once('exit', (code) => { if (code !== 0) onFailure?.(); });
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
  const p = join(REPO_ROOT, 'logs', 'vram.hold');
  try {
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (j && j.until && Date.now() < Number(j.until)) return j;
  } catch { /* 坏文件当作没锁 */ }
  return null;
}

/** 拉起某个模型；并发请求共用同一份等待 */
function wake(entry) {
  if (pausedStrata(entry)) return Promise.resolve(false);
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
    if (pausedStrata(entry)) return false;
    const cmd = entry.start.replace(/\{context\}/g, entry.context);
    log(`[${entry.id}] ${entry.port} 不在，拉起：${cmd}`);
    let launchFailed = false;
    if (!run(cmd, () => { launchFailed = true; })) return false;
    while (Date.now() - t0 < WAKE_TIMEOUT_MS) {
      if (await probe(entry.port)) {
        const s = Math.round((Date.now() - t0) / 1000);
        bootInfo.set(entry.id, { startedAt: t0, lastMs: Date.now() - t0, ok: true });
        log(`[${entry.id}] 就绪，用时 ${s}s（context=${entry.context}）`);
        return true;
      }
      if (launchFailed) {
        bootInfo.set(entry.id, { startedAt: t0, lastMs: Date.now() - t0, ok: false });
        log('[' + entry.id + '] 启动命令异常退出，停止等待，请检查启动日志');
        return false;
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

// ── 风扇：开始推理时「申请」升档（2026-12-19 改）────────────────────────
// 以前这里是 `--task --force`：每来一次真推理就无条件把风扇压到 task 档（GPU 56%），
// 哪怕只是问一句「在吗」、GPU 才 40 度 —— 主人原话「小任务、检测类任务也切过去，很吵」，
// 这条就是主要来源；`--force` 还顺手绕过了 auto-off 这道闸。
//
// 现在只发「申请」（--task，不带 --force）：意思是「允许升到 task」，
// 真正升不升由看门狗按 GPU 温度 + 持续负载决定，凉着就一直 daily。
// 申请 20 分钟自动过期，所以不会把机器永久允许到最猛那档。
// 注意别加 --force：它会绕过 auto-off，那是主人在改配置时唯一的安全闸。
// 2026-12-20：轮询风扇要的 Python 不能写死本机 conda 路径（换机器就是 ENOENT）。
//   优先级：QQBOT_PY 环境变量 → 仓库自带的 .venv-draw → PATH 上的 python。
//   都找不到就静默不调（ensureFanTask 里本来就有 existsSync 闸），不影响主流程。
const FAN_SCRIPT = process.env.QQBOT_FAN_SCRIPT || join(REPO_ROOT, 'scripts', 'fan-mode.py');
const FAN_PY = (() => {
  if (process.env.QQBOT_PY) return process.env.QQBOT_PY;
  const venv = [
    join(REPO_ROOT, '.venv-draw', 'Scripts', 'python.exe'),
    join(REPO_ROOT, '.venv-draw', 'bin', 'python'),
    join(REPO_ROOT, '.venv-ocr6', 'Scripts', 'python.exe'),
  ];
  for (const p of venv) { try { if (existsSync(p)) return p; } catch { /* ignore */ } }
  return 'python';
})();
let fanTouchedAt = 0;

function ensureFanTask(reason) {
  if (Date.now() - fanTouchedAt < 3 * 60_000) return;
  fanTouchedAt = Date.now();
  if (!existsSync(FAN_SCRIPT) || !existsSync(FAN_PY)) return;
  try {
    // 直接 spawn（不经 cmd）：路径里没有空格，走 cmd /c 反而会被引号规则打散，
    // 实测报「文件名、目录名或卷标语法不正确」并以 code=1 退出 —— 风扇就永远升不了档。
    const child = spawn(FAN_PY, [FAN_SCRIPT, '--task', '--minutes', '20', '--job', reason],
      { stdio: 'ignore', windowsHide: true });
    child.on('error', (e) => log(`[fan] 启动失败：${e instanceof Error ? e.message : String(e)}`));
    child.on('exit', (code) => { if (code) log(`[fan] fan-mode 退出 code=${code}`); });
    child.unref();
  } catch (e) {
    log(`[fan] 申请升档失败：${e instanceof Error ? e.message : String(e)}`);
  }
  log(`[fan] 开始推理（${reason}）→ 已申请升档（看不看温度由看门狗决定）`);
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
  // 2026-12-23：strata serve 的 /v1/models 回的是 profile 里的 model_name，
  // 登记表里 5 条 8180 条目名字各不同 → 谁都对不上，于是每个请求都先"停掉占卡的模型"，
  // 再冷启 2 分钟，引擎一辈子进不了 idle，显存也不归零。
  // 同一个端口的 strata 实例一律当成"同一个引擎"，只靠 idle_sec 到点卸载。
  if (ids.length && String(entry.start || '').includes('start_strata')) return;
  if (ids.length && !namesOf(entry).some((n) => ids.some((id) => sameModel(id, n)))) {
    const any = REG.models.some((m) => m.id !== entry.id && Number(m.port) === Number(entry.port) && namesOf(m).some((n) => ids.some((id) => sameModel(id, n))));
    if (any) return;
  }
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
          paused: pausedStrata(entry),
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
      const entry = (want ? byId(want) : null) || REG.models.find((m) => m.id === REG.default) || REG.models[0];
      // want 非空但 byId 回了 null = 名字不认识（2026-12-19 Q1）。预热接口也一样要拒绝，
      // 否则会去"预热"一个用户根本没选的模型，白占显存。
      if (want && !byId(want)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, ...unknownModelPayload(want) }));
        return;
      }
      if (!entry) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'no_model' }));
        return;
      }
      if (rejectPaused(entry,res)) return;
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
    // 名字写错必须在这里就断掉（2026-12-19 Q1）。以前是静默回落默认模型：
    // 用户以为在用 A，实际跑 B，而且返回体里看不出任何异常。
    let wantedName = '';
    if (body.length) {
      try {
        const j = JSON.parse(body.toString('utf8'));
        if (j && j.model) {
          wantedName = String(j.model);
          const picked = byId(j.model);
          if (!picked) {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(unknownModelPayload(wantedName)));
            return;
          }
          entry = picked;
        }
      } catch { /* 非 JSON / 流式体，用默认模型 */ }
    }

    if (rejectPaused(entry,res)) return;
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
    // 2026-12-19 修（Q1 连带）：名字解析出来之后，转发给上游的 body 里必须换成**真实 id**。
    // 原来是把客户端原始 body 原样透传 —— 别名（如「陪伴向 35B」）到了引擎那边照样是别名，
    // 引擎不认就只能报错或自己猜。既然代理已经解析出 entry，就别让上游再猜一次。
    if (wantedName && wantedName !== entry.id && outBody.length) {
      try {
        const j = JSON.parse(outBody.toString('utf8'));
        if (j && j.model !== undefined) {
          j.model = entry.id;
          outBody = Buffer.from(JSON.stringify(j), 'utf8');
        }
      } catch { /* 非 JSON（流式体等）保持原样 */ }
    }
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
    // 2026-12-19 修：原来写死探 8080。用 WAKE_PORT 起在别的端口（隔离测试/多实例）时，
    // 会因为"8080 上有一个"而误判成重复启动，直接 exit 3，测试根本起不来。
    // 改成探自己那组端口 —— 守卫的语义本来也是"我这组端口是否已被占用"。
    const r = await fetch(`http://127.0.0.1:${PORTS[0]}/wake/status`, { signal: AbortSignal.timeout(1200) });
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
