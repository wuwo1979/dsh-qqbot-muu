/**
 * local-models.js — 本地模型能力层（2026-11-25 主人任务）
 *
 * 目标：把本机已有的本地能力接成 QQ 工具，且**默认全关**（主人要求「检测到需要再启用」）。
 *   ASR/OCR/TTS/LLM → localai 8188（/asr /ocr /tts /llm；/tts 由另一路在加，没上线时给结构化错误）
 *   图像生成        → 依次探 8188/8189/7860：ComfyUI /prompt 或 SD WebUI /sdapi/v1/txt2img
 *   LLM 兜底        → Strata 8080/v1/chat/completions（enable_thinking=false）→ ollama 11434/api/generate
 *
 * 设计约束：
 *  - 本文件**不 import 宿主包**（@deepseek-ai/dsh-tools 等），保证 `node --check` /
 *    `node scripts/selftest-local-models.mjs` 能直接 import 做纯 node 自测。
 *    工具定义由 buildLocalModelTools(defineTool) 在 channel-tools 里装配。
 *  - 所有能力：绝不抛异常，失败返回 { ok:false, code, error, ... }。
 *  - 所有网络调用都有超时（默认 60s；图像/视频 300s），超时单独返回 code='timeout'。
 *  - 开关关着 → 直接返回 code='disabled' / 'disabled_capability'，并附「在哪开」。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { DEFAULT_TOOLKIT_PYTHON } from '../config.js';
import { execFileSync, spawn } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';

// 包根/真仓库根/产出根统一由 shared/paths.js 提供（2026-12-04 路径中心化）
import { PKG_ROOT, REPO_ROOT, OUT_ROOT } from '../shared/paths.js';
const pyPick = (cands) => cands.find((p) => p === 'python' || existsSync(p)) || 'python';
/**
 * 统一产出根（2026-11-28 主人要求）：**任何形式产出的图/视频/音频/文本只落 out/ 一处**，
 * 不再 media/outbox、data/out、media/sing 各占一块。定义已上移到 shared/paths.js。
 */
function ymNow() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
/** 某类产物的当月目录（kind: image / video / audio / text） */
export function outDirFor(kind) {
    const k = String(kind || 'misc').trim() || 'misc';
    return join(OUT_ROOT, k, ymNow());
}
const DEFAULT_OUT_DIR = outDirFor('image');
/** 设置页分组名（错误信息里指路用，改标题时同步这里） */
export const SETTINGS_HINT = '设置页 → 「⑫ 本地模型」→ 打开总开关和对应能力开关，保存后重启 qqbot';

/**
 * 网关鉴权 key（2026-11-29 安全）：包里不再写死凭证。
 * 取值顺序：设置页填的 > 环境变量 QQBOT_GATEWAY_KEY > 本机 services/gateway/clients.json 第一个 key > 空。
 * 本机（有 gateway/clients.json）行为与以前一致；换台没网关的机器则不带鉴权头，不会误用别人的 key。
 */
let _gwKeyCache = null;
export function resolveGatewayKey(cfg) {
    const own = String((cfg && cfg.gatewayKey) || '').trim();
    if (own) return own;
    if (_gwKeyCache !== null) return _gwKeyCache;
    const env = String(process.env.QQBOT_GATEWAY_KEY || '').trim();
    if (env) { _gwKeyCache = env; return env; }
    for (const p of [join(PKG_ROOT, 'services', 'gateway', 'clients.json'), join(process.cwd(), 'services', 'gateway', 'clients.json')]) {
        try {
            const j = JSON.parse(readFileSync(p, 'utf8'));
            const first = j && j.clients && Object.values(j.clients)[0];
            if (first && first.key) { _gwKeyCache = String(first.key); return _gwKeyCache; }
        } catch { /* 试下一个位置 */ }
    }
    _gwKeyCache = '';
    return '';
}

export const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    asr: false,
    ocr: false,
    tts: false,
    llm: true,
    image: false,
    localaiUrl: 'http://127.0.0.1:8188',
    ollamaUrl: 'http://127.0.0.1:11434',
    strataUrl: 'http://127.0.0.1:8080/v1',
    strataModel: 'qwen4-35b-a3b-ud-fast',
    // 被调用时自己不在（白天空闲卸载过）→ 用这个脚本拉起，再重试一次。
    // 2026-12-05 修：之前 dsh 直接报 Connection error，就是因为没人负责"叫醒"。
    strataStartCmd: join(REPO_ROOT, 'services', 'compute', 'start_strata_qwen4_ud_fast.bat'),
    gatewayUrl: 'http://127.0.0.1:8090/v1',
    // 2026-11-29 安全：不再把本地网关的 key 写死在包里（发布闸门会把它当成泄漏的云密钥）。
    //   留空 = 运行时自动读 QQBOT_GATEWAY_KEY 环境变量，或本机 services/gateway/clients.json
    //   的第一个 key —— 本机行为与以前完全一致，但包里不再携带凭证。
    gatewayKey: '',
    gatewayModel: '',
    llmBackend: 'auto',
    llmTimeoutMs: 120000,
    imagePorts: '8188,8189,7860',
    comfyCheckpoint: 'v1-5-pruned-emaonly.safetensors',
    imageBackend: 'auto',
    toolkitPython: DEFAULT_TOOLKIT_PYTHON,
    toolkitScript: join(REPO_ROOT, 'scripts', 'ai-toolkit.py'),
    toolkitUrl: 'http://127.0.0.1:8195',
    toolkitImageModel: 'krea',
    toolkitTimeoutMs: 900000,
    sdServerUrl: 'http://127.0.0.1:7861',
    sdPython: pyPick([join(REPO_ROOT, '.venv-draw', 'Scripts', 'python.exe'), 'python']),
    sdScript: join(REPO_ROOT, 'qqbot-mod', 'scripts', 'sd_server.py'),
    sdModel: join(REPO_ROOT, '.models', 'counterfeit3', 'Counterfeit-V3.0_fix_fp16.safetensors'),
    sdWidth: 768,
    sdHeight: 768,
    sdSteps: 24,
    sdBootWaitMs: 180000,
    sdPort: 7861,
    computeUrl: 'http://127.0.0.1:8199',
    imageNeedVramMb: 7000,
    ttsNeedVramMb: 7000,
    ttsIdleUnload: false,
    timeoutMs: 60000,
    strataBootWaitMs: 180000,
    llmModel: 'muu-8b-v7-q4:latest',
    heavyTimeoutMs: 300000,
    vramGuardNote: '显存守卫：Strata 35B 常驻约占 20.5G；TTS 约 5.2G、SD 约 3-6G，冲突时先 /tts/unload?kill=1 或停 strata，别和 35B 抢卡',
});

const CAP_LABEL = {
    asr: '语音转文字(ASR)',
    ocr: '图片识别(OCR)',
    tts: '语音合成(TTS)',
    llm: '本地大模型(LLM)',
    image: '文生图(Image)',
};

let CFG = { ...DEFAULT_CONFIG };

/** 数值型配置键（设置页可能传字符串，统一转正数） */
const NUMERIC_KEYS = new Set([
    'timeoutMs',
    'heavyTimeoutMs',
    'llmTimeoutMs',
    'sdWidth',
    'sdHeight',
    'sdSteps',
    'sdBootWaitMs',
    'sdPort',
    'imageNeedVramMb',
    'ttsNeedVramMb',
    'toolkitTimeoutMs',
]);

/** 配置写入（bootstrap 启动时调一次；设置页保存后宿主 remount 会再调） */
export function configureLocalModels(partial) {
    const p = partial && typeof partial === 'object' ? partial : {};
    const next = { ...DEFAULT_CONFIG };
    for (const k of Object.keys(DEFAULT_CONFIG)) {
        if (p[k] === undefined || p[k] === null) continue;
        if (NUMERIC_KEYS.has(k)) {
            const n = Number(p[k]);
            if (Number.isFinite(n) && n > 0) next[k] = n;
            continue;
        }
        if (typeof DEFAULT_CONFIG[k] === 'boolean') {
            next[k] = p[k] === true || p[k] === 'true' || p[k] === 1;
            continue;
        }
        next[k] = String(p[k]);
    }
    // URL 末尾去掉 '/'，拼接时统一 `${base}/path`
    for (const k of ['localaiUrl', 'ollamaUrl', 'strataUrl', 'gatewayUrl', 'sdServerUrl', 'computeUrl', 'toolkitUrl']) next[k] = next[k].replace(/\/+$/, '');
    if (!next.strataUrl.endsWith('/v1')) {
        // 允许只填 http://127.0.0.1:8080，自动补 /v1
        next.strataUrl = next.strataUrl + '/v1';
    }
    if (!next.gatewayUrl.endsWith('/v1')) {
        // 允许只填 http://127.0.0.1:8090，自动补 /v1
        next.gatewayUrl = next.gatewayUrl + '/v1';
    }
    const be = String(next.llmBackend || 'auto').toLowerCase();
    next.llmBackend = ['auto', 'localai', 'strata', 'gateway', 'ollama'].includes(be) ? be : 'auto';
    const ib = String(next.imageBackend || 'auto').toLowerCase();
    next.imageBackend = ['toolkit', 'sdserver', 'auto', 'sdwebui', 'comfyui'].includes(ib) ? ib : 'auto';
    CFG = next;
    return { ...CFG };
}

export function getLocalModelsConfig() {
    return { ...CFG };
}

function err(code, error, extra) {
    return { ok: false, code, error, ...(extra || {}) };
}

/** 开关裁决：总开关 → 分开关 */
export function localCapabilityState(cap) {
    if (CFG.enabled !== true) {
        return err('disabled', `本地模型总开关关着（localModels.enabled=false）。${SETTINGS_HINT}`);
    }
    if (cap && CFG[cap] !== true) {
        return err('disabled_capability', `「${CAP_LABEL[cap] || cap}」分开关关着（localModels.${cap}=false）。${SETTINGS_HINT}`);
    }
    return { ok: true };
}

export function listImagePorts() {
    const raw = Array.isArray(CFG.imagePorts) ? CFG.imagePorts.join(',') : String(CFG.imagePorts || '');
    const ports = raw.split(/[,\s]+/).map((s) => parseInt(s, 10)).filter((n) => Number.isFinite(n) && n > 0);
    return ports.length > 0 ? ports : [8188, 8189, 7860];
}

function absPath(p) {
    const s = String(p || '').trim();
    if (!s) return '';
    return isAbsolute(s) ? s : resolve(PKG_ROOT, s);
}

function ensureFile(p) {
    const f = absPath(p);
    if (!f) return err('bad_arg', '缺少文件路径');
    if (!existsSync(f)) return err('bad_arg', `文件不存在：${f}`);
    try {
        if (!statSync(f).isFile()) return err('bad_arg', `不是文件：${f}`);
    } catch (e) {
        return err('bad_arg', `读不到文件：${f}（${e instanceof Error ? e.message : String(e)}）`);
    }
    return { ok: true, path: f };
}

function ensureOutDir(dir, kind) {
    const d = dir ? absPath(dir) : (kind ? outDirFor(kind) : DEFAULT_OUT_DIR);
    try {
        mkdirSync(d, { recursive: true });
    } catch { /* 目录可能已存在/只读，写的时候会报 */ }
    return d;
}

function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 统一请求：超时 + 结构化错误。
 * @returns {Promise<{ok:true,ms:number,res?:Response,json?:any,buffer?:Buffer,contentType?:string}|{ok:false,code:string,error:string,url:string,ms:number}>}
 */
async function request(url, opts = {}) {
    const { method = 'GET', body, headers, timeoutMs = CFG.timeoutMs, as = 'json' } = opts;
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
        try {
            ctrl.abort(new Error('timeout'));
        } catch { /* ignore */ }
    }, Math.max(500, Number(timeoutMs) || CFG.timeoutMs));
    try {
        const res = await fetch(url, { method, headers, body, signal: ctrl.signal });
        const ms = Date.now() - started;
        if (as === 'buffer') {
            const buf = Buffer.from(await res.arrayBuffer());
            if (!res.ok) {
                return err('http_error', `${method} ${url} → HTTP ${res.status}`, { status: res.status, url, ms, bodyText: buf.toString('utf8').slice(0, 300) });
            }
            return { ok: true, ms, res, buffer: buf, contentType: String(res.headers.get('content-type') || '') };
        }
        const text = await res.text();
        let json;
        try {
            json = text ? JSON.parse(text) : undefined;
        } catch { /* 非 JSON */ }
        if (!res.ok) {
            return err('http_error', `${method} ${url} → HTTP ${res.status}`, { status: res.status, url, ms, bodyText: text.slice(0, 300) });
        }
        if (json === undefined) {
            return err('bad_response', `${method} ${url} 返回的不是 JSON`, { url, ms, bodyText: text.slice(0, 300) });
        }
        return { ok: true, ms, res, json };
    } catch (e) {
        const ms = Date.now() - started;
        const msg = e instanceof Error ? e.message : String(e);
        const isTimeout = e?.name === 'AbortError' || /abort|timeout/i.test(msg);
        if (isTimeout) {
            return err('timeout', `${method} ${url} 超时（>${timeoutMs}ms）`, { url, ms, timeoutMs });
        }
        return err('endpoint_unreachable', `${method} ${url} 连不上：${msg}`, { url, ms });
    } finally {
        clearTimeout(timer);
    }
}

function jsonBody(obj) {
    return {
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify(obj), 'utf8'),
    };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

// ─────────────────────────────────────────────────────────────
// 0. 显存 / 算力面板 / SD 服务 小工具
// ─────────────────────────────────────────────────────────────

/** 从 nvidia-smi 的 `memory.free` 输出里取第一个数字（MiB）；解析不了返回 null */
export function parseVramFreeMb(text) {
    const m = String(text || '').match(/(\d+(?:\.\d+)?)/);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) ? Math.round(n) : null;
}

/** 读当前空闲显存（MiB）；没有 nvidia-smi 时返回 null（调用方按「未知」处理） */
export function readFreeVramMb() {
    // 自测/演示用：QQBOT_FAKE_VRAM_FREE_MB=100 可伪造「卡快满了」，不影响真实环境
    const fake = process.env.QQBOT_FAKE_VRAM_FREE_MB;
    if (fake !== undefined && String(fake).trim() !== '') {
        const n = Number(fake);
        return Number.isFinite(n) ? Math.round(n) : null;
    }
    try {
        const out = execFileSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true,
        });
        return parseVramFreeMb(out);
    } catch {
        return null;
    }
}

/** 调算力面板：POST /api/backend/{name}/{start|stop|release} */
export async function computeBackendAction(name, action, opts = {}) {
    const url = `${CFG.computeUrl}/api/backend/${encodeURIComponent(name)}/${encodeURIComponent(action)}`;
    const r = await request(url, { method: 'POST', timeoutMs: Number(opts.timeoutMs) || 15000 });
    if (!r.ok) return { ...r, action: `${name}:${action}` };
    return { ok: true, action: `${name}:${action}`, json: r.json, ms: r.ms };
}

/** POST /tts/unload?kill=1 —— 杀掉 8189 worker，把 5.2G 显存还回去 */
export async function unloadTtsWorker() {
    const url = `${CFG.localaiUrl}/tts/unload?kill=1`;
    const r = await request(url, { method: 'POST', timeoutMs: 15000 });
    if (!r.ok) return { ...r, backend: 'localai' };
    return { ok: true, backend: 'localai', json: r.json, ms: r.ms };
}

/**
 * 需要显存时腾退：先看空闲，不够就停 strata（算力面板），等最多 ~12s 再看一次。
 * @returns {{ok:true, freeMb:number|null, stopped:string[], tried:any[]}|{ok:false, code:string, error:string, freeMb:number|null, tried:any[]}}
 */
export async function ensureVram(needMb, opts = {}) {
    const need = Number(needMb) || 0;
    const tried = [];
    const stopped = [];
    let free = readFreeVramMb();
    const before = free;
    if (free === null || need <= 0 || free >= need) return { ok: true, freeMb: free, before, stopped, tried };
    const targets = Array.isArray(opts.stop) ? opts.stop : ['strata'];
    for (const name of targets) {
        const r = await computeBackendAction(name, 'stop');
        tried.push({ target: name, ok: r.ok, code: r.code, error: r.error });
        if (r.ok) stopped.push(name);
    }
    for (let i = 0; i < 12 && stopped.length > 0; i++) {
        await sleep(1000);
        free = readFreeVramMb();
        if (free === null || free >= need) break;
    }
    if (free !== null && free < need) {
        return {
            ok: false,
            code: 'vram_insufficient',
            error: `空闲显存 ${free}MB < 需要 ${need}MB（已尝试腾退：${stopped.join(',') || '无'}）`,
            freeMb: free,
            before,
            stopped,
            tried,
        };
    }
    return { ok: true, freeMb: free, before, stopped, tried };
}

/** 探 sd_server：GET /health → { ok, loaded, health } */
export async function probeSdServer(base) {
    const url = `${String(base || CFG.sdServerUrl).replace(/\/+$/, '')}/health`;
    const r = await request(url, { timeoutMs: 3000 });
    if (!r.ok) return { ok: false, code: r.code, error: r.error, url };
    const health = r.json || {};
    return { ok: true, loaded: health.loaded === true, health, ms: r.ms, url };
}

/** 等 sd_server 就绪（轮询 /health.loaded）；超时或加载报错返回结构化错误 */
export async function waitSdServer(deadlineMs) {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < Math.max(1000, Number(deadlineMs) || 1000)) {
        const p = await probeSdServer();
        last = p;
        if (!p.ok) {
            await sleep(1200);
            continue;
        }
        if (p.health?.error) return { ok: false, code: 'sd_load_failed', error: `sd_server 加载失败：${p.health.error}`, health: p.health, waitedMs: Date.now() - t0 };
        if (p.loaded) return { ok: true, health: p.health, waitedMs: Date.now() - t0 };
        await sleep(1200);
    }
    return { ok: false, code: 'sd_boot_timeout', error: `sd_server 在 ${deadlineMs}ms 内没就绪（最后：${last?.error || (last?.ok ? 'loaded=false' : '连不上')}）`, last };
}

/** 起 sd_server（detached，不阻塞 qqbot；日志丢弃，失败在 /health.error 里看） */
export function spawnSdServer() {
    const py = absPath(CFG.sdPython);
    const script = absPath(CFG.sdScript);
    const model = absPath(CFG.sdModel);
    if (!py || !existsSync(py)) return err('sd_python_missing', `sd_server 的 python 不存在：${py || '(空)'}`);
    if (!script || !existsSync(script)) return err('sd_script_missing', `sd_server 脚本不存在：${script || '(空)'}`);
    if (!model || !existsSync(model)) return err('sd_model_missing', `SD 权重不存在：${model || '(空)'}`);
    try {
        const child = spawn(py, [script, '--model', model, '--port', String(CFG.sdPort)], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: {
                ...process.env,
                HF_HOME: process.env.HF_HOME || join(REPO_ROOT, '.hf'),
                HF_HUB_OFFLINE: '1',
                TRANSFORMERS_OFFLINE: '1',
                PYTHONIOENCODING: 'utf-8',
            },
        });
        child.unref();
        return { ok: true, pid: child.pid, python: py, script, model, port: CFG.sdPort };
    } catch (e) {
        return err('sd_spawn_failed', `起 sd_server 失败：${e instanceof Error ? e.message : String(e)}`);
    }
}

/** 从 PNG 的 IHDR 读宽高（不依赖图像库）；不是 PNG 返回 null */
export function pngSize(buf) {
    if (!buf || buf.length < 24) return null;
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < sig.length; i++) if (buf[i] !== sig[i]) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// ─────────────────────────────────────────────────────────────
// 1. ASR / OCR / TTS
// ─────────────────────────────────────────────────────────────

/** 语音转文字：localai POST /asr {path} */
export async function localAsr(file, opts = {}) {
    const gate = localCapabilityState('asr');
    if (!gate.ok) return gate;
    const f = ensureFile(file);
    if (!f.ok) return f;
    const url = `${CFG.localaiUrl}/asr`;
    const r = await request(url, {
        method: 'POST',
        ...jsonBody({ path: f.path, lang: opts.lang || 'zh' }),
        timeoutMs: opts.timeoutMs || CFG.timeoutMs,
    });
    if (!r.ok) return { ...r, backend: 'localai' };
    const j = r.json || {};
    return {
        ok: true,
        backend: 'localai',
        text: String(j.text ?? ''),
        lang: String(j.lang ?? opts.lang ?? ''),
        duration: Number(j.duration ?? 0),
        ms: r.ms,
    };
}

/** 图片 OCR：localai POST /ocr {path} */
export async function localOcr(file, opts = {}) {
    const gate = localCapabilityState('ocr');
    if (!gate.ok) return gate;
    const f = ensureFile(file);
    if (!f.ok) return f;
    const url = `${CFG.localaiUrl}/ocr`;
    const r = await request(url, {
        method: 'POST',
        ...jsonBody({ path: f.path }),
        timeoutMs: opts.timeoutMs || CFG.timeoutMs,
    });
    if (!r.ok) return { ...r, backend: 'localai' };
    const j = r.json || {};
    const lines = Array.isArray(j.lines) ? j.lines : [];
    const texts = lines.map((l) => (typeof l === 'string' ? l : String(l?.text ?? ''))).filter(Boolean);
    return {
        ok: true,
        backend: 'localai',
        text: texts.join('\n'),
        lines,
        count: lines.length,
        ms: r.ms,
    };
}

/**
 * 语音合成：localai POST /tts
 * body: {text, voice, speed, format:'wav'} → audio/* 二进制，或 JSON {path|url|base64}
 *
 * 显存策略（2026-11-26）：Strata 35B 常驻约 20.5G，8189 TTS worker 约 5.2G。
 *  1) 默认先 POST /tts/unload?kill=1 把旧 worker 杀掉（冷启动一次，避免叠加占卡）；
 *  2) 空闲显存 < ttsNeedVramMb 时，经算力面板停 strata（POST /api/backend/strata/stop）；
 *  3) 合成完若 ttsIdleUnload=true 再 kill 一次，把显存还给下一个后端。
 * 这些动作和数字写进返回的 note（policy 数组也回，便于排查）。
 */
export async function localTts(text, opts = {}) {
    const gate = localCapabilityState('tts');
    if (!gate.ok) return gate;
    const t = String(text || '').trim();
    if (!t) return err('bad_arg', 'text 不能为空');
    const url = `${CFG.localaiUrl}/tts`;
    const policy = [];
    const notes = [];
    const t0 = Date.now();

    // 1) 先杀旧 worker（默认开；opts.unloadFirst=false 可跳过，测试/热缓存用）
    if (opts.unloadFirst !== false) {
        const u = await unloadTtsWorker();
        if (u.ok) {
            const wasRunning = u.json?.running !== false;
            policy.push(wasRunning ? '先 /tts/unload?kill=1（旧 worker 在跑，先杀再加载）' : '/tts/unload?kill=1（worker 本来没跑）');
        } else {
            policy.push(`/tts/unload 失败（${u.code || 'error'}），继续尝试直接合成`);
        }
        await sleep(600);
    }

    // 2) 显存不够就停 strata（TTS 需要 ~5.2G，35B 至少占 20G）
    const vram = await ensureVram(CFG.ttsNeedVramMb, { stop: ['strata'] });
    if (!vram.ok) {
        return err('vram_insufficient', `${vram.error}；先关掉占显存的后端（或 POST http://127.0.0.1:8199/api/backend/strata/stop）再试`, {
            backend: 'localai',
            policy,
            vram,
        });
    }
    if (vram.stopped?.length) policy.push(`空闲显存 ${vram.before}MB → 停 ${vram.stopped.join(',')} 后 ${vram.freeMb}MB`);
    if (vram.freeMb !== null) notes.push(`TTS 前空闲显存 ${vram.freeMb}MB`);

    const payload = {
        text: t,
        voice: opts.voice || '',
        speed: Number(opts.speed ?? 1) || 1,
        format: opts.format || 'wav',
    };
    const r = await request(url, {
        method: 'POST',
        ...jsonBody(payload),
        timeoutMs: opts.timeoutMs || CFG.heavyTimeoutMs,
        as: 'buffer',
    });
    if (!r.ok) {
        if (r.code === 'http_error' && (r.status === 404 || r.status === 405)) {
            return {
                ...r,
                code: 'tts_unavailable',
                error: `localai ${url} 还没上线（HTTP ${r.status}）；等 /tts 接好后重试，或先用系统 SAPI 占位`,
                backend: 'localai',
                policy,
            };
        }
        return { ...r, backend: 'localai', policy };
    }
    const ct = String(r.contentType || '').toLowerCase();
    const h = r.res?.headers;
    const hdr = {
        elapsedMs: Number(h?.get('x-tts-elapsed-ms') || 0) || undefined,
        durationMs: Number(h?.get('x-tts-duration-ms') || 0) || undefined,
        vramAllocMb: Number(h?.get('x-tts-vram-alloc-mb') || 0) || undefined,
        vramPeakMb: Number(h?.get('x-tts-vram-peak-mb') || 0) || undefined,
    };
    if (hdr.vramPeakMb) policy.push(`TTS worker 显存峰值 ${hdr.vramPeakMb}MB（alloc ${hdr.vramAllocMb ?? '?'}MB）`);
    const outDir = ensureOutDir(opts.outDir, 'audio');
    const outPath = absPath(opts.outPath) || join(outDir, `tts-${stamp()}.wav`);
    try {
        mkdirSync(dirname(outPath), { recursive: true });
    } catch { /* ignore */ }

    let result;
    if (ct.includes('json')) {
        // 兼容：服务端可能返回 {path}/{url}/{base64}
        let j;
        try {
            j = JSON.parse(r.buffer.toString('utf8'));
        } catch {
            return err('bad_response', 'TTS 返回 JSON 解析失败', { backend: 'localai', policy });
        }
        if (j && typeof j.path === 'string' && existsSync(j.path)) {
            result = { ok: true, backend: 'localai', path: j.path, bytes: statSync(j.path).size, format: payload.format, ms: r.ms };
        } else {
            const b64 = j && (j.audio_base64 || j.base64 || j.audio);
            if (typeof b64 === 'string' && b64.length > 0) {
                try {
                    const buf = Buffer.from(b64, 'base64');
                    writeFileSync(outPath, buf);
                    result = { ok: true, backend: 'localai', path: outPath, bytes: buf.length, format: payload.format, ms: r.ms };
                } catch (e) {
                    return err('write_failed', `写 WAV 失败：${e instanceof Error ? e.message : String(e)}`, { backend: 'localai', policy });
                }
            } else {
                return err('bad_response', 'TTS 返回 JSON 但既没有 path 也没有 base64 音频', { backend: 'localai', policy });
            }
        }
    } else if (!r.buffer || r.buffer.length === 0) {
        return err('bad_response', 'TTS 返回空音频', { backend: 'localai', contentType: ct, policy });
    } else {
        try {
            writeFileSync(outPath, r.buffer);
        } catch (e) {
            return err('write_failed', `写 WAV 失败：${e instanceof Error ? e.message : String(e)}`, { backend: 'localai', policy });
        }
        result = {
            ok: true,
            backend: 'localai',
            path: outPath,
            bytes: r.buffer.length,
            format: ct.includes('mpeg') || ct.includes('mp3') ? 'mp3' : (ct.includes('wav') || ct.includes('wave') ? 'wav' : payload.format),
            contentType: ct,
            ms: r.ms,
        };
    }

    // 3) 用完卸载（可选）
    if (CFG.ttsIdleUnload === true) {
        const u = await unloadTtsWorker();
        policy.push(u.ok ? '合成后已 /tts/unload?kill=1 卸载（ttsIdleUnload=true）' : '合成后卸载失败，worker 仍占显存');
    } else {
        policy.push('合成后保留 worker（ttsIdleUnload=false）；要还显存就 POST /tts/unload?kill=1');
    }
    const note = `显存策略：${policy.join('；')}`;
    return {
        ...result,
        ms: Date.now() - t0,
        ttsMs: result.ms,
        policy,
        note,
        ...hdr,
        freeVramMb: readFreeVramMb(),
    };
}

// ─────────────────────────────────────────────────────────────
// 2. LLM（localai → strata → gateway → ollama）
// ─────────────────────────────────────────────────────────────

/** LLM 默认超时：首调/冷启（Strata 35B 要加载）可能 60s+，默认放宽到 llmTimeoutMs */
function llmTimeout(opts) {
    return Number(opts?.timeoutMs) || Number(CFG.llmTimeoutMs) || CFG.timeoutMs;
}

/**
 * 叫醒 Strata（Qwen4 常驻脚本）。
 *
 * 为什么需要：模型是"有需求才拉起、空闲就卸载"的（显存一共 22GB），
 * 但 dsh 的本地调用是直连 8080 的，服务被卸载后它就只会报 Connection error。
 * 这里在连接失败时拉一次启动脚本；3 分钟内只拉一次，避免每次失败都开一个进程。
 */
let _strataWakeAt = 0;
import { homedir as localHome } from 'node:os';
async function wakeStrata() {
    if (existsSync(join(localHome(), '.qqbot-strata-paused'))) return false;
    const cmd = String(CFG.strataStartCmd || '').trim();
    if (!cmd) return false;
    const now = Date.now();
    if (now - _strataWakeAt < 180000) return false;
    _strataWakeAt = now;
    try {
        // 不能 detached + start：Windows 上 detached 子进程会拥有自己的控制台，
        // windowsHide 压不住，任务栏会弹黑窗（2026-12-05 wake-proxy 已踩过同一坑）。
        spawn('cmd.exe', ['/c', cmd], {
            stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
        }).unref();
        return true;
    } catch {
        return false;
    }
}

/**
 * 等 Strata 真正可推理（冷启实测：fast 档约 110s，compact 约 45s）。
 * 不能用 /v1/models：该路径由 8080 代理自己应答，引擎没加载完也返回 200，
 * 会被误判成就绪，导致「本地失败回落云，引擎却在后台起来空转」。
 * 这里发一次 max_tokens=1 的真实推理，能返回内容才算就绪。
 */
async function waitStrata(maxMs) {
    const t0 = Date.now();
    const budget = Math.max(5000, Number(maxMs) || 180000);
    while (Date.now() - t0 < budget) {
        const r = await request(`${CFG.strataUrl}/chat/completions`, {
            method: 'POST',
            ...jsonBody({
                model: String(CFG.strataModel),
                messages: [{ role: 'user', content: 'ping' }],
                max_tokens: 1,
                stream: false,
                enable_thinking: false,
                chat_template_kwargs: { enable_thinking: false },
            }),
            timeoutMs: 10000,
        });
        // 8080 在引擎加载期间会回 200 + 错误体，光看 ok 会再次误判；
        // 必须拿到 choices[0].message 才算真正能推理。
        const msg = r.json?.choices?.[0]?.message;
        if (r.ok && msg && typeof msg.content === 'string') return { ok: true, ms: Date.now() - t0 };
        await new Promise((res) => setTimeout(res, 3000));
    }
    return { ok: false, ms: Date.now() - t0 };
}

async function llmLocalai(prompt, opts) {
    const body = { prompt, max_tokens: Number(opts.maxTokens ?? 512) };
    if (opts.model) body.model = opts.model;
    const r = await request(`${CFG.localaiUrl}/llm`, {
        method: 'POST', ...jsonBody(body), timeoutMs: llmTimeout(opts),
    });
    if (!r.ok) return { ...r, backend: 'localai' };
    const j = r.json || {};
    const text = String(j.text ?? '');
    if (!text.trim()) return err('empty_content', 'localai /llm 返回空文本', { backend: 'localai', ms: r.ms });
    return { ok: true, backend: 'localai', model: String(j.model ?? opts.model ?? ''), text, tok_per_s: j.tok_per_s, ms: r.ms };
}

async function llmStrata(prompt, opts) {
    const model = opts.model || CFG.strataModel;
    const body = {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: Number(opts.maxTokens ?? 512),
        temperature: Number(opts.temperature ?? 0.7),
        stream: false,
        // Strata/qwen3 必须关思考，否则 content 为空、思维链跑到 reasoning_content
        enable_thinking: false,
        chat_template_kwargs: { enable_thinking: false },
    };
    const ask = () => request(`${CFG.strataUrl}/chat/completions`, {
        method: 'POST', ...jsonBody(body), timeoutMs: llmTimeout(opts),
    });
    let r = await ask();
    let bootMs = 0;
    // 2026-12-09 阶段 0：**默认不再"调用失败就冷启 20G 引擎"**。
    //   老行为：连不上 → wakeStrata() → waitStrata(180s)，于是云端调一次 local_llm
    //   就可能白等 3 分钟，或在宿主工具超时后"云端自己答一遍 + 本地稍后再做一遍"
    //   （doc: docs/arch-v3/00-stage0-audit.md §3.8④）。
    //   现在只有显式 allowColdStart:true（=调用方明确要求付冷启成本）才允许拉起，
    //   否则直接返回连接失败，由调用方（云端）自己决定怎么办。
    if (!r.ok && opts.allowColdStart === true && (await wakeStrata())) {
        const w = await waitStrata(Number(CFG.strataBootWaitMs) || 180000);
        bootMs = w.ms;
        if (w.ok) r = await ask();
    }
    if (!r.ok) return { ...r, backend: 'strata', model, bootMs };
    const j = r.json || {};
    const msg = j?.choices?.[0]?.message || {};
    const text = String(msg.content ?? '');
    if (!text.trim()) {
        return err('empty_content', `Strata 返回空 content（enable_thinking=false 没生效？reasoning_content=${String(msg.reasoning_content ?? '').slice(0, 80)}）`, {
            backend: 'strata', model, ms: r.ms, usage: j.usage,
        });
    }
    return { ok: true, backend: 'strata', model, text, usage: j.usage, ms: r.ms, bootMs };
}

/** 网关 8090：OpenAI 兼容聚合（local-first + 配额），模型名默认 local-auto */
async function llmGateway(prompt, opts) {
    const model = opts.model || CFG.gatewayModel || 'local-auto';
    const body = {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: Number(opts.maxTokens ?? 512),
        temperature: Number(opts.temperature ?? 0.7),
        stream: false,
    };
    const jb = jsonBody(body);
    const gwKey = resolveGatewayKey(CFG);
    if (gwKey) jb.headers.authorization = `Bearer ${gwKey}`;
    const r = await request(`${CFG.gatewayUrl}/chat/completions`, {
        method: 'POST', ...jb, timeoutMs: llmTimeout(opts),
    });
    if (!r.ok) return { ...r, backend: 'gateway', model };
    const j = r.json || {};
    const text = String(j?.choices?.[0]?.message?.content ?? '');
    if (!text.trim()) return err('empty_content', '网关返回空 content', { backend: 'gateway', model, ms: r.ms, usage: j.usage });
    return { ok: true, backend: 'gateway', model, text, usage: j.usage, ms: r.ms, upstream: j?.model };
}

async function llmOllama(prompt, opts) {
    const model = opts.model || CFG.llmModel;
    if (!model) return err('bad_arg', 'ollama 需要指定模型（localModels.llmModel 或调用参数 model）', { backend: 'ollama' });
    const body = { model, prompt, stream: false, think: false, options: { num_predict: Number(opts.maxTokens ?? 512), repeat_penalty: 1.15 } };
    const r = await request(`${CFG.ollamaUrl}/api/generate`, {
        method: 'POST', ...jsonBody(body), timeoutMs: llmTimeout(opts),
    });
    if (!r.ok) return { ...r, backend: 'ollama' };
    const j = r.json || {};
    const raw = String(j.response ?? '');
    // 8B 陪伴模型会先吐 <think>…</think>，不剥掉会把思考过程当回答发出去
    let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    // 未闭合的 <think> 说明思维链吃光了 token、还没开始回答，按失败处理让它降级
    if (/^<think>/i.test(text)) text = '';
    if (!text) return err('empty_content', 'ollama 返回空文本（think 未闭合或只输出了思维链）', { backend: 'ollama', model, ms: r.ms, raw: raw.slice(0, 120) });
    return { ok: true, backend: 'ollama', model, text, ms: r.ms };
}

/**
 * 本地大模型：backend = auto | localai | strata | gateway | ollama
 * auto 链：localai → strata（35B，自动关思考）→ gateway（8090 + key）→ ollama。
 * 全部失败时返回最后一次错误 + attempts。
 */
export async function localLlm(prompt, opts = {}) {
    const gate = localCapabilityState('llm');
    if (!gate.ok) return gate;
    const p = String(prompt || '').trim();
    if (!p) return err('bad_arg', 'prompt 不能为空');
    const backend = String(opts.backend || CFG.llmBackend || 'auto').toLowerCase();
    // 交互链路优先 8B：22G 卡上 35B 会溢出换页（实测 1~2 token 要 58~118s），
    // 8B 实测 87 tok/s、显存 6G，才扛得住聊天/定时问候。35B 留给能等的批量任务。
    const chain = backend === 'auto' ? ['ollama', 'localai', 'strata', 'gateway'] : [backend];
    const attempts = [];
    for (const b of chain) {
        let r;
        if (b === 'localai') r = await llmLocalai(p, opts);
        else if (b === 'strata') r = await llmStrata(p, opts);
        else if (b === 'gateway') r = await llmGateway(p, opts);
        else if (b === 'ollama') r = await llmOllama(p, opts);
        else return err('bad_arg', `未知 backend：${b}（可选 auto/localai/strata/gateway/ollama）`);
        if (r.ok) return { ...r, attempts };
        attempts.push({ backend: b, code: r.code, error: r.error });
    }
    const last = attempts[attempts.length - 1] || {};
    // 统一回 all_backends_failed（把最后一条的 code 放 lastCode，方便上层判因但不必穷举）
    return err(
        'all_backends_failed',
        `本地 LLM 全部失败：${attempts.map((a) => `${a.backend}=${a.code}`).join(' / ')}`,
        { attempts, lastCode: last.code, lastError: last.error },
    );
}

// ─────────────────────────────────────────────────────────────
// 3. 文生图（ComfyUI 8188/8189/7860，或 SD WebUI /sdapi/v1/txt2img）
// ─────────────────────────────────────────────────────────────

function comfyWorkflow(prompt, o) {
    const ckpt = o.checkpoint || CFG.comfyCheckpoint;
    return {
        '3': {
            class_type: 'KSampler',
            inputs: {
                seed: Number(o.seed ?? Math.floor(Math.random() * 1e9)),
                steps: Number(o.steps ?? 20),
                cfg: Number(o.cfg ?? 7),
                sampler_name: 'euler',
                scheduler: 'normal',
                denoise: 1,
                model: ['4', 0],
                positive: ['6', 0],
                negative: ['7', 0],
                latent_image: ['5', 0],
            },
        },
        '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
        '5': { class_type: 'EmptyLatentImage', inputs: { width: Number(o.width ?? 512), height: Number(o.height ?? 512), batch_size: 1 } },
        '6': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['4', 1] } },
        '7': { class_type: 'CLIPTextEncode', inputs: { text: String(o.negative ?? 'lowres, blurry, watermark'), clip: ['4', 1] } },
        '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
        '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'qqbot_local', images: ['8', 0] } },
    };
}

async function probeComfy(base) {
    const r = await request(`${base}/system_stats`, { timeoutMs: 2500 });
    return r.ok && r.json && (r.json.system || r.json.devices);
}

async function probeSdWebui(base) {
    const r = await request(`${base}/sdapi/v1/sd-models`, { timeoutMs: 2500 });
    return r.ok && Array.isArray(r.json);
}

async function imageViaSdWebui(base, prompt, o, heavy) {
    const body = {
        prompt,
        negative_prompt: String(o.negative ?? ''),
        steps: Number(o.steps ?? 20),
        width: Number(o.width ?? 512),
        height: Number(o.height ?? 512),
        cfg_scale: Number(o.cfg ?? 7),
        sampler_name: 'Euler a',
    };
    const r = await request(`${base}/sdapi/v1/txt2img`, { method: 'POST', ...jsonBody(body), timeoutMs: heavy, as: 'json' });
    if (!r.ok) return { ...r, backend: 'sdwebui', base };
    const b64 = r.json?.images?.[0];
    if (!b64) return err('bad_response', 'SD WebUI 没返回图片', { backend: 'sdwebui', base });
    const outDir = ensureOutDir(o.outDir, 'image');
    const outPath = absPath(o.outPath) || join(outDir, `img-${stamp()}.png`);
    try {
        const buf = Buffer.from(String(b64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
        writeFileSync(outPath, buf);
        return { ok: true, backend: 'sdwebui', base, path: outPath, bytes: buf.length, ms: r.ms };
    } catch (e) {
        return err('write_failed', `写 PNG 失败：${e instanceof Error ? e.message : String(e)}`, { backend: 'sdwebui', base });
    }
}

async function imageViaComfy(base, prompt, o, heavy) {
    const body = { prompt: comfyWorkflow(prompt, o), client_id: `qqbot-${Date.now()}` };
    const created = await request(`${base}/prompt`, { method: 'POST', ...jsonBody(body), timeoutMs: 15000 });
    if (!created.ok) return { ...created, backend: 'comfy', base };
    const pid = created.json?.prompt_id;
    if (!pid) return err('bad_response', 'ComfyUI 没返回 prompt_id', { backend: 'comfy', base });
    const deadline = Date.now() + heavy;
    let img;
    while (Date.now() < deadline) {
        const h = await request(`${base}/history/${pid}`, { timeoutMs: 5000 });
        if (h.ok && h.json && h.json[pid]) {
            const outs = h.json[pid].outputs || {};
            for (const node of Object.keys(outs)) {
                const arr = outs[node]?.images;
                if (Array.isArray(arr) && arr[0]?.filename) {
                    img = arr[0];
                    break;
                }
            }
            if (img) break;
        }
        await new Promise((r) => setTimeout(r, 800));
    }
    if (!img) return err('timeout', `ComfyUI 出图超时（>${heavy}ms）`, { backend: 'comfy', base, promptId: pid });
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const got = await request(`${base}/view?${q.toString()}`, { timeoutMs: heavy, as: 'buffer' });
    if (!got.ok) return { ...got, backend: 'comfy', base };
    const outDir = ensureOutDir(o.outDir, 'image');
    const outPath = absPath(o.outPath) || join(outDir, `img-${stamp()}.png`);
    try {
        writeFileSync(outPath, got.buffer);
        return { ok: true, backend: 'comfy', base, path: outPath, bytes: got.buffer.length, promptId: pid, ms: got.ms };
    } catch (e) {
        return err('write_failed', `写 PNG 失败：${e instanceof Error ? e.message : String(e)}`, { backend: 'comfy', base });
    }
}

/**
 * 跑一次「只打一行 JSON」的 CLI，返回 { ok, json, ms }。
 * 工具箱（ai-toolkit.py）的契约就是最后一行 JSON + 退出码，这里只负责超时和取行。
 */
function runJsonCli(file, args, timeoutMs) {
    return new Promise((done) => {
        const t0 = Date.now();
        let out = '';
        let errOut = '';
        let child;
        try {
            child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            done(err('spawn_failed', `起不来 ${file}：${e instanceof Error ? e.message : String(e)}`, { ms: 0 }));
            return;
        }
        const timer = setTimeout(() => {
            try { child.kill(); } catch { /* 已退出 */ }
            done(err('timeout', `工具箱超过 ${timeoutMs}ms 没回话`, { ms: Date.now() - t0 }));
        }, timeoutMs);
        child.stdout.on('data', (b) => { out += b.toString('utf8'); });
        child.stderr.on('data', (b) => { errOut += b.toString('utf8'); });
        child.on('error', (e) => {
            clearTimeout(timer);
            done(err('spawn_failed', `工具箱进程异常：${e instanceof Error ? e.message : String(e)}`, { ms: Date.now() - t0 }));
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            const line = out.split(/\r?\n/).reverse().find((s) => s.trim().startsWith('{'));
            let json = null;
            if (line) {
                try { json = JSON.parse(line); } catch { json = null; }
            }
            const ms = Date.now() - t0;
            if (!json) {
                done(err('bad_response', `工具箱没返回 JSON（rc=${code}）：${(errOut || out).trim().slice(-300) || '无输出'}`, { ms, rc: code }));
                return;
            }
            done({ ok: true, json, ms });
        });
    });
}

/**
 * 走统一工具箱 scripts/ai-toolkit.py（FLUX.1 dev/krea 的 Q8 档，画质优先）。
 * 契约写在 ai-toolkit.py 顶部：CLI 只打一行 JSON，退出码 0/2/3/4。
 * 这条路径和 dsh / workbuddy 用的是同一套，qqbot 不自己拼 ComfyUI workflow，避免两边漂移。
 */
async function imageViaToolkit(prompt, o, heavy) {
    const py = absPath(CFG.toolkitPython);
    const script = absPath(CFG.toolkitScript);
    if (!py || !existsSync(py)) {
        return err('toolkit_missing', `ai-toolkit 的 Python 不存在：${py || '(toolkitPython 没配)'}`, { toolkitPython: py });
    }
    if (!script || !existsSync(script)) {
        return err('toolkit_missing', `ai-toolkit 脚本不存在：${script || '(toolkitScript 没配)'}`, { toolkitScript: script });
    }
    const want = String(o.model || CFG.toolkitImageModel || 'krea');
    const model = ['schnell', 'dev', 'dev8', 'krea', 'qwen'].includes(want) ? want : 'krea';
    const outPath = absPath(o.outPath) || join(ensureOutDir(o.outDir, 'image'), `img-${stamp()}.png`);
    const args = [script, 'image', '-p', prompt, '--model', model, '--out', outPath, '--start', '--json'];
    if (Number(o.width) > 0) args.push('--w', String(Math.round(Number(o.width))));
    if (Number(o.height) > 0) args.push('--h', String(Math.round(Number(o.height))));
    if (Number(o.steps) > 0) args.push('--steps', String(Math.round(Number(o.steps))));
    if (Number(o.seed) > 0) args.push('--seed', String(Math.round(Number(o.seed))));
    const r = await runJsonCli(py, args, Math.max(heavy, Number(CFG.toolkitTimeoutMs) || 0));
    if (!r.ok) return { ...r, backend: 'toolkit', model };
    const j = r.json;
    if (j.ok !== true) {
        return err('toolkit_failed', String(j.error || 'ai-toolkit 返回 ok=false'), {
            backend: 'toolkit', model, toolkitCode: j.code, hint: j.hint,
        });
    }
    const path = (j.files || [])[0];
    if (!path || !existsSync(path)) {
        return err('bad_response', 'ai-toolkit 说成功但没落盘 PNG', { backend: 'toolkit', model, raw: j });
    }
    let bytes = 0;
    try { bytes = statSync(path).size; } catch { /* 读不到大小不影响出图 */ }
    return {
        ok: true,
        backend: 'toolkit',
        model,
        path,
        bytes,
        width: j.width,
        height: j.height,
        steps: j.steps,
        seed: j.seed,
        ms: j.seconds ? Math.round(Number(j.seconds) * 1000) : r.ms,
    };
}

/** 复用仓库 draw 那套 sd_server（7861，diffusers + Counterfeit-V3）：探活 → 按需起 → /draw → 校验 PNG */
async function imageViaSdServer(prompt, o, heavy) {
    const t0 = Date.now();
    const tried = [];
    const clamp = (n, d) => Math.max(512, Math.min(1024, Math.round(Number(n) || d)));
    const width = clamp(o.width, CFG.sdWidth);
    const height = clamp(o.height, CFG.sdHeight);

    let probe = await probeSdServer();
    let spawned = null;
    let loadMs = 0;
    if (!probe.ok || !probe.loaded) {
        // 没起（或正在起）→ 先算显存。已 loaded 的服务占着卡，跳过守卫。
        if (!probe.ok) {
            const vram = await ensureVram(CFG.imageNeedVramMb, { stop: ['strata'] });
            tried.push({ step: 'vram', ok: vram.ok, freeMb: vram.freeMb, before: vram.before, stopped: vram.stopped, code: vram.code });
            if (!vram.ok) {
                return err('vram_insufficient', `${vram.error}；先 POST http://127.0.0.1:8199/api/backend/strata/stop 或关掉占卡进程再试`, {
                    backend: 'sdserver', tried,
                });
            }
            spawned = spawnSdServer();
            if (!spawned.ok) return { ...spawned, backend: 'sdserver', tried };
            tried.push({ step: 'spawn', ok: true, pid: spawned.pid, port: spawned.port });
        }
        const waited = await waitSdServer(Number(o.bootWaitMs) || CFG.sdBootWaitMs);
        loadMs = waited.waitedMs || (Date.now() - t0);
        tried.push({ step: 'boot', ok: waited.ok, waitedMs: loadMs, code: waited.code, error: waited.error });
        if (!waited.ok) return { ...waited, backend: 'sdserver', tried };
        probe = { ok: true, loaded: true, health: waited.health };
    }

    const outDir = ensureOutDir(o.outDir, 'image');
    const outPath = absPath(o.outPath) || join(outDir, `sd-${stamp()}.png`);
    try {
        mkdirSync(dirname(outPath), { recursive: true });
    } catch { /* ignore */ }
    const body = {
        prompt,
        negative: String(o.negative ?? 'lowres, bad anatomy, bad hands, text, watermark, blurry'),
        width,
        height,
        steps: Math.max(4, Math.min(40, Number(o.steps) || CFG.sdSteps)),
        cfg: Number(o.cfg ?? 7),
        seed: Number(o.seed || 0),
        out: outPath,
    };
    const r = await request(`${CFG.sdServerUrl}/draw`, {
        method: 'POST', ...jsonBody(body), timeoutMs: heavy,
    });
    if (!r.ok) return { ...r, backend: 'sdserver', tried };
    const j = r.json || {};
    const gotPath = absPath(j.path) || outPath;
    if (!existsSync(gotPath)) return err('bad_response', `sd_server 说画好了但文件不存在：${gotPath}`, { backend: 'sdserver', tried });
    const buf = readFileSync(gotPath);
    const dim = pngSize(buf);
    if (!dim) return err('bad_response', `产物不是合法 PNG：${gotPath}`, { backend: 'sdserver', tried });
    if (dim.width < 512 || dim.height < 512) {
        return err('bad_size', `产物尺寸 ${dim.width}x${dim.height} < 512x512，不符合要求`, { backend: 'sdserver', tried });
    }
    const totalMs = Date.now() - t0;
    const note = `sd_server 复用 draw 的 SD1.5 路径（${CFG.sdModel}）；显存守卫：起服务前空闲 ${CFG.imageNeedVramMb}MB 才出图，必要时停 strata 且不自动拉起`;
    return {
        ok: true,
        backend: 'sdserver',
        base: CFG.sdServerUrl,
        path: gotPath,
        bytes: buf.length,
        width: dim.width,
        height: dim.height,
        seed: j.seed,
        steps: j.steps,
        ms: totalMs,
        drawMs: Number(j.ms) || r.ms,
        loadMs,
        health: probe.health,
        vramFreeMb: readFreeVramMb(),
        note,
        tried,
    };
}

/**
 * 文生图：imageBackend = toolkit（默认首选，走 scripts/ai-toolkit.py 的 FLUX Q8 画质档）
 *                     | auto（toolkit → sdserver → 旧端口，逐级退化）
 *                     | sdserver（7861 Counterfeit SD1.5）| sdwebui | comfyui（扫 imagePorts）。
 * 全都不在/显存不够 → 结构化错误，绝不返回假图。
 */
export async function localImage(prompt, opts = {}) {
    const gate = localCapabilityState('image');
    if (!gate.ok) return gate;
    const p = String(prompt || '').trim();
    if (!p) return err('bad_arg', 'prompt 不能为空');
    const heavy = Number(opts.timeoutMs || CFG.heavyTimeoutMs);
    const mode = String(opts.backend || CFG.imageBackend || 'auto').toLowerCase();

    let toolkitErr = null;
    if (mode === 'toolkit' || mode === 'auto') {
        const r = await imageViaToolkit(p, opts, heavy);
        if (r.ok || mode === 'toolkit') return r;
        toolkitErr = r;
    }

    if (mode === 'sdserver' || mode === 'auto') {
        const r = await imageViaSdServer(p, opts, heavy);
        if (r.ok || mode === 'sdserver') return r;
        // auto：sdserver 不成再扫旧端口
        const legacy = await imageViaPorts(p, opts, heavy);
        return { ...legacy, triedSdServer: r, ...(toolkitErr ? { triedToolkit: toolkitErr } : {}) };
    }
    const legacy = await imageViaPorts(p, opts, heavy);
    return toolkitErr ? { ...legacy, triedToolkit: toolkitErr } : legacy;
}

async function imageViaPorts(prompt, opts, heavy) {
    const tried = [];
    for (const port of listImagePorts()) {
        const base = `http://127.0.0.1:${port}`;
        if (await probeSdWebui(base)) {
            tried.push({ base, kind: 'sdwebui', up: true });
            const r = await imageViaSdWebui(base, prompt, opts, heavy);
            if (r.ok) return { ...r, tried };
            tried[tried.length - 1].error = r.error;
            continue;
        }
        if (await probeComfy(base)) {
            tried.push({ base, kind: 'comfy', up: true });
            const r = await imageViaComfy(base, prompt, opts, heavy);
            if (r.ok) return { ...r, tried };
            tried[tried.length - 1].error = r.error;
            continue;
        }
        tried.push({ base, kind: 'none', up: false });
    }
    return err(
        'image_backend_unavailable',
        `没有可用的文生图后端（试过 ${tried.map((t) => t.base).join(' / ')}）：8188 被 localai 占着，ComfyUI/SD WebUI 都没起`,
        { tried },
    );
}

// ─────────────────────────────────────────────────────────────
// 4. 统一模型注册表（.models 全量：语言/图/视频/音频一个入口）
// ─────────────────────────────────────────────────────────────

/** 注册表缓存（scripts/model-registry.py / ai-toolkit 写，按 mtime 判新旧） */
const REGISTRY_CACHE = join(PKG_ROOT, 'config', 'models.registry.json');
const REGISTRY_MAX_AGE_MS = 10 * 60 * 1000;

function readRegistryCache() {
    try {
        const st = statSync(REGISTRY_CACHE);
        const j = JSON.parse(readFileSync(REGISTRY_CACHE, 'utf8'));
        if (!j || !Array.isArray(j.models)) return null;
        return { ...j, ageMs: Date.now() - st.mtimeMs, source: 'cache' };
    } catch {
        return null;
    }
}

/**
 * 列出本机全部模型（统一注册表）。
 * 顺序：内存/文件缓存 → ai-toolkit 8195 /models（现场扫，会顺手刷新缓存）→ 旧缓存兜底。
 * 断网、ai-toolkit 没起都**不抛异常**，最多回一份带 stale 标记的旧数据。
 * @param {{kind?:string, repair?:boolean, maxAgeMs?:number}} [opts]
 */
export async function listModels(opts = {}) {
    const kind = String(opts.kind || '').toLowerCase();
    const maxAge = Number(opts.maxAgeMs ?? REGISTRY_MAX_AGE_MS);
    const pick = (data) => {
        if (!kind) return data;
        const models = (data.models || []).filter((m) => String(m.kind || '').toLowerCase() === kind);
        const counts = {};
        for (const m of models) counts[m.kind] = (counts[m.kind] || 0) + 1;
        return { ...data, models, counts, total_gb: Math.round(models.reduce((s, m) => s + (Number(m.size_gb) || 0), 0) * 100) / 100 };
    };
    const cached = readRegistryCache();
    if (cached && !opts.repair && cached.ageMs < maxAge) return { ok: true, ...pick(cached) };
    const r = await request(`${CFG.toolkitUrl}/models${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`, { timeoutMs: 30000 });
    if (r.ok && r.json && Array.isArray(r.json.models)) {
        return { ok: true, ...pick(r.json), source: 'toolkit', ms: r.ms };
    }
    if (cached) {
        return {
            ok: true,
            ...pick(cached),
            stale: true,
            note: `这份是 ${Math.round(cached.ageMs / 60000)} 分钟前的缓存；ai-toolkit ${CFG.toolkitUrl} 没起（${r.code}），`
                + '要看最新的就 `python scripts/ai-toolkit.py serve --port 8195` 或 `python scripts/model-registry.py --write`',
        };
    }
    return err(
        'registry_unavailable',
        `拿不到模型注册表：${r.code || 'unknown'}（缓存 ${REGISTRY_CACHE} 也不存在）`,
        { hint: 'python scripts/model-registry.py --write 生成缓存，或起 ai-toolkit serve --port 8195', url: `${CFG.toolkitUrl}/models` },
    );
}

/** 从注册表里挑出某一类可选模型名（设置页/工具用；纯本地，不发网络）
 *  2026-11-28：默认**跳过被停用的模型**（config/models.enabled.json 里记着的那批），
 *  这样「模型库」里点停用 = 本工具的下拉和 local_models 的推荐也不会再挑它。 */
export function registryIds(kind, data, opts = {}) {
    const ms = (data && data.models) || [];
    return ms
        .filter((m) => (!kind || m.kind === kind) && (opts.includeDisabled === true || m.enabled !== false))
        .map((m) => m.id).filter(Boolean);
}

// ─────────────────────────────────────────────────────────────
// 5. 健康汇总
// ─────────────────────────────────────────────────────────────

/** 三个后端 + 图像端口的健康汇总（开关状态一并回，方便她给主人报） */
export async function localStatus() {
    const out = {
        ok: true,
        switches: {
            enabled: CFG.enabled === true,
            asr: CFG.asr === true,
            ocr: CFG.ocr === true,
            tts: CFG.tts === true,
            llm: CFG.llm === true,
            image: CFG.image === true,
        },
        endpoints: {
            localai: CFG.localaiUrl,
            ollama: CFG.ollamaUrl,
            strata: CFG.strataUrl,
            gateway: CFG.gatewayUrl,
            sdserver: CFG.sdServerUrl,
            imagePorts: listImagePorts(),
        },
        vramFreeMb: readFreeVramMb(),
        backends: {},
        notes: [],
    };
    // localai
    const la = await request(`${CFG.localaiUrl}/health`, { timeoutMs: 3000 });
    out.backends.localai = la.ok
        ? { up: true, health: la.json, ms: la.ms }
        : { up: false, code: la.code, error: la.error };
    // ollama
    const ol = await request(`${CFG.ollamaUrl}/api/tags`, { timeoutMs: 3000 });
    out.backends.ollama = ol.ok
        ? { up: true, models: (ol.json?.models || []).map((m) => m.name).slice(0, 10), count: (ol.json?.models || []).length, ms: ol.ms }
        : { up: false, code: ol.code, error: ol.error };
    // strata
    const st = await request(`${CFG.strataUrl}/models`, { timeoutMs: 3000 });
    out.backends.strata = st.ok
        ? { up: true, models: (st.json?.data || []).map((m) => m.id).slice(0, 10), ms: st.ms }
        : { up: false, code: st.code, error: st.error };
    // gateway 8090
    const gwKey = resolveGatewayKey(CFG);
    const gw = await request(`${CFG.gatewayUrl}/models`, {
        timeoutMs: 3000,
        headers: gwKey ? { authorization: `Bearer ${gwKey}` } : undefined,
    });
    out.backends.gateway = gw.ok
        ? { up: true, models: (gw.json?.data || []).map((m) => m.id).slice(0, 10), ms: gw.ms }
        : { up: false, code: gw.code, error: gw.error };
    // sd_server 7861（draw 复用的那套）
    const sd = await probeSdServer();
    out.backends.sdserver = sd.ok
        ? { up: true, loaded: sd.loaded === true, model: sd.health?.model, device: sd.health?.device, ms: sd.ms }
        : { up: false, code: sd.code, error: sd.error };
    // image ports
    const img = [];
    for (const port of listImagePorts()) {
        const base = `http://127.0.0.1:${port}`;
        const sd = await probeSdWebui(base);
        if (sd) {
            img.push({ base, kind: 'sdwebui', up: true });
            continue;
        }
        const cf = await probeComfy(base);
        img.push({ base, kind: cf ? 'comfy' : 'none', up: !!cf });
    }
    out.backends.image = img;
    if (!out.switches.enabled) out.notes.push('总开关关着：所有 local_* 工具都会直接返回 disabled。' + SETTINGS_HINT);
    if (out.switches.enabled) {
        for (const cap of Object.keys(CAP_LABEL)) {
            if (!out.switches[cap]) out.notes.push(`「${CAP_LABEL[cap]}」分开关关着（localModels.${cap}）`);
        }
    }
    if (out.backends.localai.up && out.backends.localai.health?.tts === false) {
        out.notes.push('localai /tts 未就绪（/health 里 tts=false）');
    }
    if (!out.backends.gateway.up) out.notes.push(`网关 8090 没起：先在 ${join(REPO_ROOT, 'services', 'gateway')} 运行 python app.py`);
    if (!out.backends.sdserver.up) out.notes.push('sd_server 7861 没起：local_image 会自动起（首次加载约 30-90s）');
    if (out.vramFreeMb !== null && out.vramFreeMb < 6000) out.notes.push(`当前空闲显存只有 ${out.vramFreeMb}MB，出图/TTS 前可能要先腾卡`);
    // 统一注册表：让"本机到底有哪些模型"有唯一答案（语言/图/视频/音频）
    const reg = await listModels({});
    out.models = reg.ok
        ? {
            counts: reg.counts,
            total_gb: reg.total_gb,
            source: reg.source,
            stale: !!reg.stale,
            llm: registryIds('llm', reg).slice(0, 20),
            image: registryIds('image', reg).slice(0, 20),
            video: registryIds('video', reg).slice(0, 20),
            audio: registryIds('audio', reg).slice(0, 20),
        }
        : { error: reg.error, code: reg.code };
    if (reg.ok && reg.stale) out.notes.push(`模型注册表是旧缓存（${reg.note || ''}）`);

    out.notes.push(CFG.vramGuardNote);
    return out;
}

// ─────────────────────────────────────────────────────────────
// 5. QQ 工具装配（由 channel-tools.js 传入宿主 defineTool）
// ─────────────────────────────────────────────────────────────

/**
 * 把能力层装成 QQ 工具。**本文件不 import defineTool**，只接收宿主注入的工厂，
 * 这样 `node --check` 与纯 node 自测都不需要宿主依赖。
 * @param {(def:any)=>any} defineTool 宿主 @deepseek-ai/dsh-tools 的 defineTool
 * @param {{managersOf?:()=>any[]}} [opts]
 * @returns {any[]} tools（形如 { tool, label }，与 channel-tools 的 toolDefs 兼容）
 */
export function buildLocalModelTools(defineTool, opts = {}) {
    const simple = (name, description, parameters, run) => defineTool({
        name,
        description,
        parameters,
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args) {
            try {
                const r = await run(args || {});
                if (r && r.ok === true) return { ok: true, msg: r.msg ?? '完成' };
                const code = r?.code ? `[${r.code}] ` : '';
                return { ok: false, msg: `${code}${r?.error || r?.msg || '未知错误'}` };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });

    const DISABLED_NOTE = '（总开关或该能力开关关着时直接返回 disabled，不会去连后端）';

    const asrTool = simple(
        'local_asr',
        '本地语音转文字（faster-whisper，走 localai 8188 /asr）。需要本机存在音频文件，返回识别文本。' + DISABLED_NOTE +
        '\n开关: localModels.enabled + localModels.asr',
        {
            file: { type: 'string', required: true, description: '音频文件绝对路径（wav/mp3/m4a 等，本机）' },
            lang: { type: 'string', description: '语言，默认 zh' },
            timeoutMs: { type: 'number', description: '超时毫秒（默认 60000）' },
        },
        async (a) => {
            const r = await localAsr(a.file, { lang: a.lang, timeoutMs: a.timeoutMs });
            if (!r.ok) return r;
            return { ok: true, msg: r.text ? r.text : '（识别成功但没听出文字）', backend: r.backend, path: r.path };
        },
    );

    const ocrTool = simple(
        'local_ocr',
        '本地图片 OCR（PaddleOCR，走 localai 8188 /ocr）。需要本机图片文件，返回逐行文字。' + DISABLED_NOTE +
        '\n开关: localModels.enabled + localModels.ocr',
        {
            file: { type: 'string', required: true, description: '图片文件绝对路径（png/jpg 等）' },
            timeoutMs: { type: 'number', description: '超时毫秒（默认 60000）' },
        },
        async (a) => {
            const r = await localOcr(a.file, { timeoutMs: a.timeoutMs });
            if (!r.ok) return r;
            return { ok: true, msg: r.text ? r.text : '（没识别到文字）', count: r.count };
        },
    );

    const ttsTool = simple(
        'local_tts',
        '本地语音合成（走 localai 8188 /tts，返回 wav 文件路径）。显存策略：默认先 /tts/unload?kill=1 杀旧 worker，空闲显存不够会先停 strata，再合成；note 里写清做了什么。' + DISABLED_NOTE +
        '\n开关: localModels.enabled + localModels.tts',
        {
            text: { type: 'string', required: true, description: '要读的文字（≤1000 字）' },
            voice: { type: 'string', description: '音色 id（可选，留空用后端默认）' },
            speed: { type: 'number', description: '语速倍率，默认 1' },
            unloadFirst: { type: 'boolean', description: '合成前先 kill 旧 worker（默认 true；false=热缓存直出）' },
            timeoutMs: { type: 'number', description: '超时毫秒（默认 300000，冷启动要加载模型）' },
        },
        async (a) => {
            const text = String(a.text || '').slice(0, 1000);
            const r = await localTts(text, { voice: a.voice, speed: a.speed, timeoutMs: a.timeoutMs, unloadFirst: a.unloadFirst });
            if (!r.ok) return r;
            return { ok: true, msg: `已合成 ${r.bytes} 字节 ${r.format} → ${r.path}\n${r.note || ''}`, path: r.path, note: r.note };
        },
    );

    const llmTool = simple(
        'local_llm',
        '本地大模型补一句/扩写/翻译。backend：auto（localai → strata 35B → 网关 8090 → ollama）/ localai / strata / gateway / ollama。' +
        'Strata 会自动带 enable_thinking=false；网关走 8090 + key。' +
        '**注意**：Strata 35B 常驻约 20.5G 显存，冷启可能 60s+。' + DISABLED_NOTE +
        '\n开关: localModels.enabled + localModels.llm',
        {
            prompt: { type: 'string', required: true, description: '提示词' },
            backend: { type: 'string', enum: ['auto', 'localai', 'strata', 'gateway', 'ollama'], description: '指定后端（默认 auto 依次试）' },
            model: { type: 'string', description: '指定模型名（ollama 必填；gateway 默认 local-auto；留空用配置）' },
            maxTokens: { type: 'number', description: '最多生成 token，默认 512' },
            timeoutMs: { type: 'number', description: '超时毫秒（默认 120000）' },
            allow_cold_start: { type: 'boolean', description: '默认 false：本地模型凉着就直接返回失败，不自作主张冷启（冷启约 70s）。只有明确要等本地算力时才传 true' },
        },
        async (a) => {
            const r = await localLlm(a.prompt, {
                backend: a.backend, model: a.model, maxTokens: a.maxTokens, timeoutMs: a.timeoutMs,
                allowColdStart: a.allow_cold_start === true,
            });
            if (!r.ok) return r;
            const txt = String(r.text || '').trim();
            return { ok: true, msg: `[${r.backend}${r.model ? `/${r.model}` : ''} ${r.ms}ms] ${txt || '（空回复）'}` };
        },
    );

    const imageTool = simple(
        'local_image',
        '本地文生图（默认走统一工具箱 scripts/ai-toolkit.py 的 FLUX.1 画质档：dev8=Q8/24步、krea=Q8/28步；' +
        '退化链 toolbox → sd_server 7861 → 8188/8189/7860）。' +
        '真出 PNG 到 out/image/<yyyy-MM>/，返回路径+尺寸+耗时；显存不够会先停 strata 且不自动重启，**绝不返回假图**。' + DISABLED_NOTE +
        '\n开关: localModels.enabled + localModels.image',
        {
            prompt: { type: 'string', required: true, description: '画面描述（qwen 档中文提示词原生支持，效果最好；FLUX 档英文更好）' },
            width: { type: 'number', description: '宽（默认按档位：schnell 1024 / dev8·krea 1216 / qwen 1024）' },
            height: { type: 'number', description: '高（默认按档位：schnell 1024 / dev8·krea 832 / qwen 1024）' },
            steps: { type: 'number', description: '步数（不填用档位默认：schnell 4 / dev8 24 / krea 28 / qwen 20）' },
            negative: { type: 'string', description: '负向提示词（qwen 档一般留空）' },
            model: { type: 'string', enum: ['schnell', 'dev', 'dev8', 'krea', 'qwen'], description: '画质档：schnell 最快 / dev8·krea FLUX 最高画质 / qwen=Qwen-Image-2512（中文、画内文字、审美最强，约 12G 权重）' },
            backend: { type: 'string', enum: ['toolkit', 'auto', 'sdserver', 'sdwebui', 'comfyui'], description: '出图后端，默认 auto（toolkit 优先）' },
            seed: { type: 'number', description: '随机种子（0=随机）' },
            timeoutMs: { type: 'number', description: '超时毫秒（默认 300000；画质档冷启要等 ComfyUI）' },
        },
        async (a) => {
            const r = await localImage(a.prompt, {
                width: a.width, height: a.height, steps: a.steps, negative: a.negative,
                model: a.model, backend: a.backend, seed: a.seed, timeoutMs: a.timeoutMs,
            });
            if (!r.ok) return r;
            return {
                ok: true,
                msg: `已出图（${r.backend}${r.model ? `/${r.model}` : ''}）${r.width}x${r.height} ${r.bytes} 字节 ${r.ms}ms → ${r.path}`,
                path: r.path,
                width: r.width,
                height: r.height,
                bytes: r.bytes,
                ms: r.ms,
            };
        },
    );

    const enhanceTool = simple(
        'local_enhance',
        '对已经生成/已有的图片、视频、音频做「修复增强」：图片=去噪+局部对比+锐化（可选 2x 放大）；' +
        '视频=时域去噪+锐化+响度归一；音频=高通+响度归一。参数写死在 scripts/media-enhance.py（可复现），' +
        '产物落 out/<kind>/<yyyy-MM>/enhanced/，同目录有 -report.json 记录前后指标。' + DISABLED_NOTE +
        '\n开关: localModels.enabled + localModels.image',
        {
            input: { type: 'string', required: true, description: '本机文件绝对路径（png/jpg/mp4/wav…）' },
            kind: { type: 'string', enum: ['image', 'video', 'audio'], description: '输入类型（留空按扩展名猜）' },
            preset: { type: 'string', enum: ['light', 'photo', 'anime'], description: '图片预设：light=不改尺寸只压噪点（默认）；photo/anime=2x 放大' },
            scale: { type: 'number', description: '放大倍数（0=用预设默认，1=不放大）' },
            timeoutMs: { type: 'number', description: '超时毫秒（默认 600000）' },
        },
        async (a) => {
            const py = absPath(CFG.toolkitPython);
            const script = absPath(CFG.toolkitScript);
            if (!py || !existsSync(py)) return err('toolkit_missing', `ai-toolkit 的 Python 不存在：${py || '(toolkitPython 没配)'}`);
            if (!script || !existsSync(script)) return err('toolkit_missing', `ai-toolkit 脚本不存在：${script || '(toolkitScript 没配)'}`);
            const input = String(a.input || '').trim();
            if (!input || !existsSync(input)) return err('bad_input', `输入不存在：${input}`);
            const kind = a.kind || (/\.(mp4|mov|mkv|webm|avi)$/i.test(input) ? 'video'
                : /\.(wav|mp3|flac|ogg|opus)$/i.test(input) ? 'audio' : 'image');
            const args = [script, 'enhance', '--kind', kind, '-i', input, '--json'];
            if (kind === 'image' && a.preset) args.push('--preset', String(a.preset));
            if (a.scale) args.push('--scale', String(Math.round(Number(a.scale))));
            const r = await runJsonCli(py, args, Math.max(30000, Number(a.timeoutMs) || 600000));
            if (!r.ok) return r;
            const j = r.json;
            if (j.ok !== true) return err('enhance_failed', String(j.error || 'media-enhance 返回 ok=false'));
            const g = j.gain || {};
            const line = kind === 'image'
                ? `锐度 x${g.sharpness_x ?? '?'} · 噪点 x${g.noise_x ?? '?'}（>1 表示更干净）`
                : `响度 ${j.loudness_before ?? '?'} → ${j.loudness_after ?? '?'} LUFS`;
            return {
                ok: true,
                msg: `已修复（${kind}/${j.preset || '默认'}）${line}\n产物: ${j.output}\n对比/报告: ${j.compare || j.report || '-'}`,
            };
        },
    );

    const statusTool = simple(
        'local_status',
        '本地模型总检：返回总开关+五个分开关、localai/ollama/Strata/网关 8090/sd_server 健康、图像端口占用、空闲显存、以及显存守卫提示。' +
        '主人问「本地模型能不能用」「显示卡能不能出图」时先调这个。**不受开关限制**（只读探测）。',
        {},
        async () => {
            const s = await localStatus();
            const on = (b) => (b?.up ? 'up' : 'down');
            const sw = s.switches;
            const lines = [
                `开关: 总${sw.enabled ? '开' : '关'} · asr${sw.asr ? '开' : '关'} · ocr${sw.ocr ? '开' : '关'} · tts${sw.tts ? '开' : '关'} · llm${sw.llm ? '开' : '关'} · image${sw.image ? '开' : '关'}`,
                `localai 8188: ${on(s.backends.localai)}${s.backends.localai.up ? `（asr=${s.backends.localai.health?.asr ?? '?'}, ocr=${s.backends.localai.health?.ocr ?? '?'}, tts=${s.backends.localai.health?.tts ?? '未上线'}）` : ''}`,
                `ollama 11434: ${on(s.backends.ollama)}${s.backends.ollama.up ? `（${s.backends.ollama.count} 个模型）` : ''}`,
                `Strata 8080: ${on(s.backends.strata)}${s.backends.strata.up ? `（${(s.backends.strata.models || []).slice(0, 3).join(', ')}）` : ''}`,
                `网关 8090: ${on(s.backends.gateway)}${s.backends.gateway.up ? `（${(s.backends.gateway.models || []).slice(0, 3).join(', ')}）` : ''}`,
                `sd_server 7861: ${on(s.backends.sdserver)}${s.backends.sdserver.up ? `（loaded=${s.backends.sdserver.loaded}）` : ''}`,
                `空闲显存: ${s.vramFreeMb === null ? '未知' : `${s.vramFreeMb}MB`}`,
                `图像端口: ${(s.backends.image || []).map((i) => `${i.base.replace('http://127.0.0.1:', '')}:${i.kind}`).join(' · ')}`,
                ...(s.notes || []).map((n) => `· ${n}`),
            ];
            return { ok: true, msg: lines.join('\n') };
        },
    );

    const modelsTool = simple(
        'local_models',
        '列出本机**全部**可用模型（统一注册表）：语言/出图/生视频/音频，带 id、后端、大小、量化、真实路径，以及"新模型该放哪"。' +
        '主人问「本地有哪些模型」「能不能用某个模型」「我下的模型放哪」时调它。**不受开关限制**（只读扫描）。' +
        '想指定某个模型跑活时，把返回的 id 传给 local_llm / local_image 的 model 参数（或写进设置页对应栏位）。',
        {
            kind: { type: 'string', enum: ['llm', 'image', 'video', 'audio', 'ocr'], description: '只看某一类；不填=全部' },
            refresh: { type: 'boolean', description: '忽略 10 分钟缓存，现场重扫（默认 false）' },
        },
        async (a) => {
            const r = await listModels({ kind: a.kind, repair: a.refresh === true });
            if (!r.ok) return r;
            const ms = r.models || [];
            const offN = ms.filter((m) => m.enabled === false).length;
            const lines = [
                `共 ${ms.length} 个（${Object.entries(r.counts || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}），合计 ${r.total_gb}GB`
                    + (offN ? `；其中 ${offN} 个已停用（设置页最上面「🗂 模型库」可重新启用）` : ''),
                ...ms.slice(0, 60).map((m) => `· [${m.kind}${m.subkind ? '/' + m.subkind : ''}] ${m.display || m.id}${m.display && m.display !== m.id ? '（' + m.id + '）' : ''} — ${m.backend || '?'} ${m.size_gb}GB${m.quant ? ' ' + m.quant : ''}${m.enabled === false ? ' 【已停用】' : ''}`),
                ms.length > 60 ? `…（只列前 60 个，要全部就 kind 过滤）` : '',
                r.stale ? `⚠️ ${r.note || '数据是旧缓存'}` : '',
                '放新模型：.models/image|video|audio/{unet,checkpoints,clip,text_encoders,vae,loras} / llm/{ollama,gguf,strata}',
                `产物一律落 ${OUT_ROOT}\\{image,video,audio,text}\\<yyyy-MM>\\`,
            ].filter(Boolean);
            return { ok: true, msg: lines.join('\n'), counts: r.counts, total_gb: r.total_gb, source: r.source, models: ms.slice(0, 60) };
        },
    );

    return [asrTool, ocrTool, ttsTool, llmTool, imageTool, enhanceTool, statusTool, modelsTool].map((tool) => ({ tool }));
}
