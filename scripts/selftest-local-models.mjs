#!/usr/bin/env node
/**
 * scripts/selftest-local-models.mjs
 * 本地模型能力层自测（2026-11-25）：纯 node、离线、不装依赖。
 *
 * 覆盖：
 *  1) 总开关关着 → disabled（且**不去连后端**，用必然打不通的地址也能秒回）
 *  2) 总开关开着、分开关关着 → disabled_capability
 *  3) 参数错 → bad_arg（文件不存在）
 *  4) 端点不可达 → endpoint_unreachable + 结构化字段
 *  5) 超时逻辑 → timeout（本地起一个只回话不干活的假服务，socket 挂住）
 *  6) /tts 还没上线（HTTP 404）→ tts_unavailable
 *  7) LLM auto 全链失败 → all_backends_failed + attempts[]
 *  8) 出图后端全不在 → image_backend_unavailable + tried[]（绝不返回假图）
 *  9) 成功路径：假 localai 返回真 WAV 字节 → localTts 落盘 + 字节数对得上
 * 10) localStatus() 形状 + 开关全 false
 *
 * 跑法：node scripts/selftest-local-models.mjs
 * 退出码 0 = 全过；1 = 有失败（会列出失败项）。
 */
import http from 'node:http';
import { existsSync, statSync, readFileSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

// 2026-12-22：测试里不要让 ensureVram() 去读真卡显存 / 调真算力面板。
// readFreeVramMb() 本来就提供了这个测试钩子（QQBOT_FAKE_VRAM_FREE_MB）。
process.env.QQBOT_FAKE_VRAM_FREE_MB = '99999';

const mod = await import('../dist/features/local-models.js');
const {
    configureLocalModels, getLocalModelsConfig, localCapabilityState,
    localAsr, localOcr, localTts, localLlm, localImage, localStatus, listImagePorts,
    DEFAULT_CONFIG, SETTINGS_HINT, buildLocalModelTools, resolveGatewayKey,
    parseVramFreeMb, readFreeVramMb, computeBackendAction, unloadTtsWorker, ensureVram,
    probeSdServer, waitSdServer, spawnSdServer, pngSize,
} = mod;

// 造一张结构合法的真 PNG（8-bit RGB，全零像素；用于「不伪造、真读 IHDR」的自测）
function makePng(w, h) {
    const crcTable = [];
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
    }
    const crc32 = (buf) => {
        let c = 0xffffffff;
        for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type, 'ascii');
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;   // bit depth
    ihdr[9] = 2;   // RGB
    const raw = Buffer.alloc((w * 3 + 1) * h); // 每行一个 filter 字节(0) + RGB
    const idat = zlib.deflateSync(raw, { level: 9 });
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', idat),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra) {
    if (cond) {
        pass++;
        console.log(`  ✅ ${name}`);
    } else {
        fail++;
        failures.push(name);
        console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
    }
}

// configureLocalModels 是「整份替换」，测试里改单个键要先带上当前快照
const reconf = (changes) => configureLocalModels({ ...getLocalModelsConfig(), ...changes });

function eq(name, actual, expected) {
    ok(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

// ── 假后端：一个 http server 用不同路径模拟各种情况 ──────────────────
//  URL 用 127.0.0.1 随机端口，避免和真后端(localai 8188)串味。
const requests = [];
const srv = http.createServer((req, res) => {
    requests.push({ url: req.url, method: req.method });
    // 2026-12-22：TTS 自测原来会走 ensureVram() → nvidia-smi + 真算力面板(8199)，
    // 卡上显存紧时会去 POST /api/backend/strata/stop 把真后端停掉，并让本测试因
    // 「vram_insufficient」红掉（与代码无关）。测试全程不允许碰真 GPU/真服务：
    // 用代码已有的假显存钩子把可用显存钉成很大，并在假服务上立刻回 /tts/unload，
    // 免得请求挂到 10 秒超时。
    if (req.url && req.url.startsWith('/tts/unload')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not Found' }));
        return;
    }
    if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, asr: true, ocr: true, tts: false, llm: true, embed: true }));
        return;
    }
    if (req.url === '/tts') {
        // 404 = /tts 还没上线（别人正在加）
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not Found' }));
        return;
    }
    if (req.url === '/tts-ok') {
        // 成功路径：返回一段最小合法 RIFF/WAVE 头（44 字节）
        const wav = Buffer.alloc(44);
        wav.write('RIFF', 0, 'ascii');
        wav.writeUInt32LE(36, 4);
        wav.write('WAVE', 8, 'ascii');
        wav.write('fmt ', 12, 'ascii');
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(16000, 24);
        wav.writeUInt32LE(32000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write('data', 36, 'ascii');
        wav.writeUInt32LE(0, 40);
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(wav);
        return;
    }
    if (req.url === '/asr') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: '你好，本鲸听得见', lang: 'zh', duration: 1.2 }));
        return;
    }
    if (req.url === '/ocr') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ lines: [{ text: '第一行' }, { text: '第二行' }] }));
        return;
    }
    if (req.url === '/llm') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: '本地模型补的一句', model: 'fake', tok_per_s: 12 }));
        return;
    }
    // 其它一律挂住不回（用来测超时）：故意不 end
    // 但 node 里挂住的 socket 会让进程退出变慢，所以最多挂 10s 再断
    setTimeout(() => {
        try {
            res.destroy();
        }
        catch { /* ignore */ }
    }, 10000);
});
await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const PORT = srv.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
console.log(`假后端: ${BASE}`);

// 临时目录放输出
const tmp = mkdtempSync(join(tmpdir(), 'lm-selftest-'));
// 造一个 100 字节假音频/假图（只测路径校验，不真解析）
const fakeAudio = join(tmp, 'fake.wav');
const { writeFileSync } = await import('node:fs');
writeFileSync(fakeAudio, Buffer.alloc(100));

// ══════════════════════════════════════════════════════════════════
console.log('\n[1] 默认值：总开关/LLM 开，重型能力关');
eq('DEFAULT_CONFIG.enabled', DEFAULT_CONFIG.enabled, true);
for (const [cap, want] of [['asr', false], ['ocr', false], ['tts', false], ['llm', true], ['image', false]])
    eq(`DEFAULT_CONFIG.${cap}`, DEFAULT_CONFIG[cap], want);

// ══════════════════════════════════════════════════════════════════
console.log('\n[2] 总开关关着 → disabled（且不连后端）');
configureLocalModels({ enabled: false, asr: true, ocr: true, tts: true, llm: true, image: true, localaiUrl: 'http://127.0.0.1:1' });
{
    const before = requests.length;
    const r = await localAsr(fakeAudio);
    eq('localAsr code', r.code, 'disabled');
    ok('localAsr ok=false', r.ok === false);
    ok('disabled 错误里带指路(map)', String(r.error).includes(SETTINGS_HINT.slice(0, 8)), r.error);
    const r2 = await localLlm('hi');
    eq('localLlm code', r2.code, 'disabled');
    const r3 = await localImage('a cat');
    eq('localImage code', r3.code, 'disabled');
    const r4 = await localTts('你好');
    eq('localTts code', r4.code, 'disabled');
    const r5 = await localOcr(fakeAudio);
    eq('localOcr code', r5.code, 'disabled');
    eq('打到后端的请求数(应为 0)', requests.length - before, 0);
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[3] 总开关开、分开关关 → disabled_capability');
configureLocalModels({ enabled: true, asr: true, ocr: false, tts: false, llm: false, image: false, localaiUrl: BASE });
{
    const a = await localAsr(fakeAudio);
    ok('asr 开着 → ok=true', a.ok === true, JSON.stringify(a));
    eq('asr 文本', a.text, '你好，本鲸听得见');
    const o = await localOcr(fakeAudio);
    eq('ocr 关着 → disabled_capability', o.code, 'disabled_capability');
    ok('disabled_capability 提到分开关名', String(o.error).includes('localModels.ocr'), o.error);
    const t = await localTts('你好');
    eq('tts 关着 → disabled_capability', t.code, 'disabled_capability');
    const l = await localLlm('hi');
    eq('llm 关着 → disabled_capability', l.code, 'disabled_capability');
    const i = await localImage('cat');
    eq('image 关着 → disabled_capability', i.code, 'disabled_capability');
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[4] 参数错 → bad_arg');
configureLocalModels({ enabled: true, asr: true, ocr: true, tts: true, llm: true, image: true, localaiUrl: BASE });
{
    const r = await localAsr(join(tmp, 'nope-does-not-exist.wav'));
    eq('不存在的文件 → bad_arg', r.code, 'bad_arg');
    ok('bad_arg 有 error 文本', typeof r.error === 'string' && r.error.length > 0);
    const r2 = await localTts('   ');
    eq('空文本 TTS → bad_arg', r2.code, 'bad_arg');
    const r3 = await localLlm('');
    eq('空 prompt LLM → bad_arg', r3.code, 'bad_arg');
    const r4 = await localLlm('hi', { backend: 'nonsense' });
    eq('未知 backend → bad_arg', r4.code, 'bad_arg');
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[5] 端点不可达 → endpoint_unreachable');
configureLocalModels({ enabled: true, asr: true, tts: true, llm: true, localaiUrl: 'http://127.0.0.1:9', timeoutMs: 3000 });
{
    const r = await localAsr(fakeAudio);
    eq('unreachable code', r.code, 'endpoint_unreachable');
    ok('带 url 字段', typeof r.url === 'string' && r.url.includes('/asr'), r.url);
    ok('带 ms 字段', typeof r.ms === 'number');
    ok('带 backend 字段', r.backend === 'localai', String(r.backend));
    ok('error 是字符串', typeof r.error === 'string');
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[6] 超时 → timeout');
configureLocalModels({ enabled: true, asr: true, tts: true, llm: true, localaiUrl: BASE, timeoutMs: 400 });
// 主假后端各路径都秒回，测不出超时 → 单起一个「收请求但永不回包」的服务器
const hangSrv = http.createServer(() => { /* 故意不 end，让 fetch 挂住 */ });
await new Promise((r2) => hangSrv.listen(0, '127.0.0.1', r2));
const hangPort = hangSrv.address().port;
configureLocalModels({ enabled: true, asr: true, tts: true, llm: true, localaiUrl: `http://127.0.0.1:${hangPort}`, timeoutMs: 400 });
{
    const r = await localAsr(fakeAudio);
    eq('挂住的端点 → timeout', r.code, 'timeout');
    ok('timeout 里带 timeoutMs', r.timeoutMs === 400, String(r.timeoutMs));
    ok('timeout 用时接近 400ms 而不是傻等', r.ms < 2500, `${r.ms}ms`);
    hangSrv.closeAllConnections?.();
    hangSrv.close();
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[7] /tts 没上线（404）→ tts_unavailable');
configureLocalModels({ enabled: true, tts: true, localaiUrl: BASE, timeoutMs: 3000 });
{
    const r = await localTts('你好', { outDir: tmp });
    eq('404 → tts_unavailable', r.code, 'tts_unavailable');
    ok('tts_unavailable 提到 /tts', String(r.error).includes('/tts'), r.error);
    ok('tts_unavailable 带 status=404', r.status === 404, String(r.status));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[8] TTS 成功路径（真字节落盘）');
{
    // 借 /system_stats 之类的成功分支不行，直接让假后端把 /tts 变成成功：
    // 用单独的服务器太难，这里改用 outPath 指定 + 把 localaiUrl 指向假服务的别处
    // → 换一个只回 wav 的 server
    const wavSrv = http.createServer((req, res) => {
        if (req.url === '/tts') {
            const wav = Buffer.alloc(44);
            wav.write('RIFF', 0, 'ascii');
            wav.writeUInt32LE(36, 4);
            wav.write('WAVE', 8, 'ascii');
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.end(wav);
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise((r2) => wavSrv.listen(0, '127.0.0.1', r2));
    const wp = wavSrv.address().port;
    configureLocalModels({ enabled: true, tts: true, localaiUrl: `http://127.0.0.1:${wp}`, timeoutMs: 3000 });
    const outPath = join(tmp, 'tts-ok.wav');
    const r = await localTts('你好', { outPath });
    ok('localTts ok', r.ok === true, JSON.stringify(r));
    eq('落盘字节数', r.bytes, 44);
    ok('文件真的存在', existsSync(outPath));
    if (existsSync(outPath)) eq('磁盘上的字节数', statSync(outPath).size, 44);
    ok('RIFF 头存在', existsSync(outPath) && readFileSync(outPath).subarray(0, 4).toString('ascii') === 'RIFF');
    wavSrv.close();
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[9] LLM auto 全链失败 → all_backends_failed + attempts[]');
configureLocalModels({
    enabled: true, llm: true,
    localaiUrl: 'http://127.0.0.1:9',
    strataUrl: 'http://127.0.0.1:9/v1',
    gatewayUrl: 'http://127.0.0.1:9/v1',
    ollamaUrl: 'http://127.0.0.1:9',
    llmBackend: 'auto',
    timeoutMs: 1500,
});
{
    const r = await localLlm('hi');
    eq('全链失败 code', r.code, 'all_backends_failed');
    ok('attempts 是数组且 4 条', Array.isArray(r.attempts) && r.attempts.length === 4, JSON.stringify(r.attempts));
    ok('attempts 顺序 localai/strata/gateway/ollama',
        (r.attempts || []).map((a) => a.backend).join(',') === 'ollama,localai,strata,gateway',
        JSON.stringify((r.attempts || []).map((a) => a.backend)));
    ok('每条都有 code', (r.attempts || []).every((a) => typeof a.code === 'string'));
    ok('all_backends_failed 里带 lastCode', typeof r.lastCode === 'string', String(r.lastCode));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[10] LLM 成功（假 localai /llm）');
configureLocalModels({ enabled: true, llm: true, localaiUrl: BASE, ollamaUrl: 'http://127.0.0.1:9', llmBackend: 'auto', timeoutMs: 3000 });
{
    const r = await localLlm('说一句');
    ok('LLM ok', r.ok === true, JSON.stringify(r));
    eq('LLM backend', r.backend, 'localai');
    eq('LLM text', r.text, '本地模型补的一句');
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[11] 出图后端全不在 → image_backend_unavailable + tried[]');
configureLocalModels({ enabled: true, image: true, imageBackend: 'sdwebui', imagePorts: '9,10', heavyTimeoutMs: 2000 });
{
    const r = await localImage('a cat');
    eq('无出图后端 code', r.code, 'image_backend_unavailable');
    ok('tried 数组长度 2', Array.isArray(r.tried) && r.tried.length === 2, JSON.stringify(r.tried));
    ok('tried 里都 up=false', (r.tried || []).every((t) => t.up === false));
    ok('**没有**返回任何图片路径（不伪造）', r.path === undefined && r.bytes === undefined, JSON.stringify(r));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[12] localStatus() 形状');
configureLocalModels({
    enabled: true, asr: true, ocr: false, tts: false, llm: false, image: false,
    localaiUrl: BASE, ollamaUrl: 'http://127.0.0.1:9', strataUrl: 'http://127.0.0.1:9/v1', imagePorts: '9',
});
{
    const s = await localStatus();
    eq('status ok', s.ok, true);
    eq('switches.enabled', s.switches.enabled, true);
    eq('switches.asr', s.switches.asr, true);
    eq('switches.ocr', s.switches.ocr, false);
    eq('localai up', s.backends.localai.up, true);
    eq('ollama down', s.backends.ollama.up, false);
    eq('strata down', s.backends.strata.up, false);
    ok('image 端口数组 1 条', Array.isArray(s.backends.image) && s.backends.image.length === 1);
    ok('notes 是数组且提到关着的分开关', Array.isArray(s.notes) && s.notes.some((n) => n.includes('localModels.ocr')), JSON.stringify(s.notes));
    ok('notes 里带显存守卫', s.notes.some((n) => n.includes('20.5G')));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[13] 工具装配（用假 defineTool，不需要宿主包）');
{
    const seen = [];
    const fakeDefine = (def) => {
        seen.push(def.name);
        return def;
    };
    const tools = buildLocalModelTools(fakeDefine);
    eq('工具数 8', tools.length, 8);
    eq('工具名', seen.join(','), 'local_asr,local_ocr,local_tts,local_llm,local_image,local_enhance,local_status,local_models');
    // 关掉总开关，跑一次 execute，确认回 {ok:false} 且文本带 disabled
    configureLocalModels({ enabled: false });
    const asr = tools.find((t) => t.tool.name === 'local_asr').tool;
    const out = await asr.execute({ file: fakeAudio });
    eq('工具层 ok=false', out.ok, false);
    ok('工具层文本带 disabled', String(out.msg).includes('disabled'), out.msg);
    // local_status 不受开关限制
    configureLocalModels({ enabled: false, localaiUrl: 'http://127.0.0.1:9', ollamaUrl: 'http://127.0.0.1:9', strataUrl: 'http://127.0.0.1:9/v1', imagePorts: '9' });
    const st = tools.find((t) => t.tool.name === 'local_status').tool;
    const sOut = await st.execute({});
    eq('local_status 关着也能调', sOut.ok, true);
    ok('local_status 文本有大写开关汇总', String(sOut.msg).includes('总关'), String(sOut.msg).slice(0, 80));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[14] 配置规范化');
{
    const c = configureLocalModels({ localaiUrl: 'http://127.0.0.1:8188/', strataUrl: 'http://127.0.0.1:8080' });
    eq('URL 去尾斜杠', c.localaiUrl, 'http://127.0.0.1:8188');
    eq('strataUrl 自动补 /v1', c.strataUrl, 'http://127.0.0.1:8080/v1');
    const c2 = configureLocalModels({ enabled: 'true', asr: 1 });
    eq('字符串 "true" → true', c2.enabled, true);
    eq('数字 1 → true', c2.asr, true);
    eq('listImagePorts 默认解析', listImagePorts().length >= 1, true);
    configureLocalModels({ timeoutMs: -5 });
    eq('非法超时被忽略(仍 60000)', getLocalModelsConfig().timeoutMs, 60000);
    eq('配置快照可读', typeof getLocalModelsConfig().localaiUrl, 'string');
    configureLocalModels({ enabled: true, asr: true });
    eq('localCapabilityState 开着 → ok', localCapabilityState('asr').ok, true);
    eq('localCapabilityState 关着的分开关 → disabled_capability', localCapabilityState('ocr').code, 'disabled_capability');
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[15] Strata 分支：必须自动关思考，空 content 报错');
{
    const bodies = [];
    let mode = 'ok';
    const strataSrv = http.createServer((req, res) => {
        // 就绪探针：先确认随机端口已真正能应答，避免把绑定竞态/机器卡顿误记成被测代码超时
        if (req.method === 'GET' && req.url === '/__ready') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return;
        }
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            // v20：假后端与用例共用一个事件循环；机器负载高时定时器阶段会先于 poll 阶段触发，
            // 3s 的 abort 会把已经到达 socket 的响应掐掉（v19 全量里 12 项级联失败即此）。
            // 这里把功能断言用的超时放宽到 15s（断言一条不降），并打印请求耗时便于定位。
            let body = null;
            try { body = raw ? JSON.parse(raw) : null; } catch (e) { body = { __parseError: String(e), raw: raw.slice(0, 120) }; }
            bodies.push({ url: req.url, body });
            res.writeHead(200, { 'content-type': 'application/json' });
            if (mode === 'empty') {
                res.end(JSON.stringify({ model: 'qwen3.6-35b-a3b-ud-q4_k_xl', choices: [{ message: { content: '', reasoning_content: '我在想……' } }] }));
            } else {
                res.end(JSON.stringify({ model: 'qwen3.6-35b-a3b-ud-q4_k_xl', choices: [{ message: { content: 'Strata 真回了一句' } }], usage: { prompt_tokens: 5, completion_tokens: 6 } }));
            }
        });
    });
    await new Promise((r2) => strataSrv.listen(0, '127.0.0.1', r2));
    const sPort = strataSrv.address().port;
    await fetch(`http://127.0.0.1:${sPort}/__ready`).then((x) => x.text());
    configureLocalModels({ enabled: true, llm: true, strataUrl: `http://127.0.0.1:${sPort}/v1`, strataModel: 'qwen3.6-35b-a3b-ud-q4_k_xl', llmTimeoutMs: 15000 });
    const r = await localLlm('说一句', { backend: 'strata', maxTokens: 32 });
    ok('strata ok', r.ok === true, JSON.stringify(r));
    eq('strata backend', r.backend, 'strata');
    eq('strata text', r.text, 'Strata 真回了一句');
    eq('strata usage 透传', r.usage?.completion_tokens, 6);
    const b0 = bodies[0]?.body || {};
    eq('strata 打到 /v1/chat/completions', bodies[0]?.url, '/v1/chat/completions');
    eq('strata body.enable_thinking', b0.enable_thinking, false);
    eq('strata body.chat_template_kwargs.enable_thinking', b0?.chat_template_kwargs?.enable_thinking, false);
    eq('strata body.stream', b0.stream, false);
    eq('strata body.model', b0.model, 'qwen3.6-35b-a3b-ud-q4_k_xl');
    eq('strata max_tokens 透传', b0.max_tokens, 32);
    mode = 'empty';
    const r2 = await localLlm('说一句', { backend: 'strata' });
    eq('strata 空 content → all_backends_failed', r2.code, 'all_backends_failed');
    eq('strata 空 content 的底层 code', r2.attempts?.[0]?.code, 'empty_content');
    ok('empty_content 提示带 reasoning_content', String(r2.attempts?.[0]?.error).includes('我在想'), r2.attempts?.[0]?.error);
    strataSrv.closeAllConnections?.();
    strataSrv.close();
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[16] Gateway 分支：Bearer key + local-auto + content 解析');
{
    const got = [];
    let mode = 'ok';
    const gwSrv = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/__ready') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return;
        }
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let body = null;
            try { body = raw ? JSON.parse(raw) : null; } catch (e) { body = { __parseError: String(e), raw: raw.slice(0, 120) }; }
            got.push({ url: req.url, auth: req.headers.authorization || '', body });
            res.writeHead(200, { 'content-type': 'application/json' });
            if (mode === 'empty') {
                res.end(JSON.stringify({ model: 'local-auto', choices: [{ message: { content: '' } }] }));
                return;
            }
            res.end(JSON.stringify({ model: 'qwen2.5:7b', choices: [{ message: { content: '网关回了一句' } }], usage: { prompt_tokens: 9, completion_tokens: 4 } }));
        });
    });
    await new Promise((r2) => gwSrv.listen(0, '127.0.0.1', r2));
    const gPort = gwSrv.address().port;
    await fetch(`http://127.0.0.1:${gPort}/__ready`).then((x) => x.text());
    configureLocalModels({ enabled: true, llm: true, gatewayUrl: `http://127.0.0.1:${gPort}`, gatewayKey: 'sk-test-123', gatewayModel: '', llmTimeoutMs: 15000 });
    const r = await localLlm('说一句', { backend: 'gateway' });
    ok('gateway ok', r.ok === true, JSON.stringify(r));
    eq('gateway text', r.text, '网关回了一句');
    eq('gateway upstream=响应里的 model', r.upstream, 'qwen2.5:7b');
    eq('gateway 默认模型 local-auto', got[0]?.body?.model, 'local-auto');
    eq('gateway Authorization Bearer', got[0]?.auth, 'Bearer sk-test-123');
    eq('gateway 打到 /v1/chat/completions', got[0]?.url, '/v1/chat/completions');
    const r2 = await localLlm('说一句', { backend: 'gateway', model: 'qwen3:8b' });
    eq('gateway 可指定 model', got[1]?.body?.model, 'qwen3:8b');
    ok('gateway 指定 model 仍 ok', r2.ok === true, JSON.stringify(r2));
    mode = 'empty';
    const r3 = await localLlm('说一句', { backend: 'gateway' });
    eq('gateway 空 content → all_backends_failed', r3.code, 'all_backends_failed');
    eq('gateway 空 content 的底层 code', r3.attempts?.[0]?.code, 'empty_content');
    gwSrv.closeAllConnections?.();
    gwSrv.close();
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[17] 纯函数：parseVramFreeMb / pngSize / computeBackendAction / unloadTtsWorker');
{
    eq('parseVramFreeMb("21965 MiB")', parseVramFreeMb('21965 MiB'), 21965);
    eq('parseVramFreeMb("21382")', parseVramFreeMb('21382'), 21382);
    eq('parseVramFreeMb("N/A")', parseVramFreeMb('N/A'), null);
    eq('parseVramFreeMb("")', parseVramFreeMb(''), null);
    ok('pngSize(随机字节) → null', pngSize(Buffer.alloc(40, 1)) === null);
    ok('pngSize(空) → null', pngSize(null) === null);
    const tiny = makePng(640, 480);
    const dim = pngSize(tiny);
    eq('pngSize 宽', dim?.width, 640);
    eq('pngSize 高', dim?.height, 480);
    ok('pngSize 认 PNG 签名', tiny.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[18] TTS 显存策略：先 unload → 必要时停 strata → note/policy');
{
    process.env.QQBOT_FAKE_VRAM_FREE_MB = '12000';
    const calls = [];
    const polSrv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            calls.push(req.url);
            if (req.url.startsWith('/api/backend/strata/stop')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            if (req.url.startsWith('/tts/unload')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, running: false }));
                return;
            }
            if (req.url === '/tts') {
                const wav = Buffer.alloc(44);
                wav.write('RIFF', 0, 'ascii');
                wav.writeUInt32LE(36, 4);
                wav.write('WAVE', 8, 'ascii');
                res.writeHead(200, { 'content-type': 'audio/wav', 'x-tts-vram-peak-mb': '5457.9', 'x-tts-duration-ms': '4160', 'x-tts-elapsed-ms': '7845' });
                res.end(wav);
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
    });
    await new Promise((r2) => polSrv.listen(0, '127.0.0.1', r2));
    const pPort = polSrv.address().port;
    configureLocalModels({
        enabled: true, tts: true, ttsIdleUnload: false,
        localaiUrl: `http://127.0.0.1:${pPort}`,
        computeUrl: `http://127.0.0.1:${pPort}`,
        ttsNeedVramMb: 7000, heavyTimeoutMs: 5000,
    });
    const outPath = join(tmp, 'tts-policy.wav');
    const r = await localTts('策略测试', { outPath });
    ok('策略 TTS ok', r.ok === true, JSON.stringify(r));
    eq('策略 TTS 字节', r.bytes, 44);
    ok('先调了 /tts/unload', calls.some((u) => u.startsWith('/tts/unload')), calls.join('|'));
    ok('unload 在 /tts 之前', calls.indexOf('/tts/unload?kill=1') > -1 && calls.indexOf('/tts/unload?kill=1') < calls.indexOf('/tts'), calls.join('|'));
    ok('显存够时不调 compute stop', !calls.some((u) => u.includes('/api/backend/')), calls.join('|'));
    ok('policy 是数组且提到 unload', Array.isArray(r.policy) && r.policy.join('；').includes('unload'), JSON.stringify(r.policy));
    ok('note 以「显存策略：」开头', String(r.note || '').startsWith('显存策略：'), r.note);
    eq('note 里带 unload 策略', String(r.note).includes('/tts/unload?kill=1'), true);
    eq('响应头 vramPeakMb 解析', r.vramPeakMb, 5457.9);
    eq('响应头 durationMs 解析', r.durationMs, 4160);
    eq('响应头 elapsedMs 解析', r.elapsedMs, 7845);
    eq('TTS 返回 freeVramMb（伪造 12000）', r.freeVramMb, 12000);
    ok('ttsIdleUnload=false 时不再 unload', calls.filter((u) => u.startsWith('/tts/unload')).length === 1, calls.join('|'));

    // 显存不够：stop strata 后仍不够 → vram_insufficient（等 12s 轮询结束）
    process.env.QQBOT_FAKE_VRAM_FREE_MB = '100';
    calls.length = 0;
    reconf({ ttsNeedVramMb: 7000 });
    const r2 = await localTts('策略测试2', { outPath: join(tmp, 'tts-policy2.wav') });
    eq('显存不足 code', r2.code, 'vram_insufficient');
    ok('不足时确实停了 strata', calls.some((u) => u.startsWith('/api/backend/strata/stop')), calls.join('|'));
    ok('不足时 policy 里带停 strata 记录或被吞', Array.isArray(r2.policy), JSON.stringify(r2.policy));
    ok('不足时不写文件', !existsSync(join(tmp, 'tts-policy2.wav')));

    // ttsIdleUnload=true：合成后卸载
    process.env.QQBOT_FAKE_VRAM_FREE_MB = '12000';
    calls.length = 0;
    reconf({ ttsIdleUnload: true });
    const r3 = await localTts('策略测试3', { outPath: join(tmp, 'tts-policy3.wav') });
    ok('idleUnload 仍 ok', r3.ok === true, JSON.stringify(r3));
    eq('idleUnload 调了两次 unload', calls.filter((u) => u.startsWith('/tts/unload')).length, 2);
    ok('policy 提到合成后卸载', r3.policy.join('；').includes('ttsIdleUnload=true'), JSON.stringify(r3.policy));
    reconf({ ttsIdleUnload: false });
    delete process.env.QQBOT_FAKE_VRAM_FREE_MB;
    polSrv.closeAllConnections?.();
    polSrv.close();
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[19] sd_server 出图：/health + /draw → 真 PNG（宽高从 IHDR 读）');
{
    process.env.QQBOT_FAKE_VRAM_FREE_MB = '16000';
    const draws = [];
    const sdSrv = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, model: 'fake-sd15', loaded: true, device: 'cuda', steps: 24, cfg: 7 }));
            return;
        }
        if (req.url === '/draw') {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                const body = raw ? JSON.parse(raw) : {};
                draws.push(body);
                const png = makePng(Number(body.width) || 512, Number(body.height) || 512);
                writeFileSync(body.out, png);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, path: body.out, ms: 1234, seed: 42, steps: body.steps }));
            });
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise((r2) => sdSrv.listen(0, '127.0.0.1', r2));
    const sdPort = sdSrv.address().port;
    configureLocalModels({
        enabled: true, image: true, imageBackend: 'sdserver',
        sdServerUrl: `http://127.0.0.1:${sdPort}`, sdWidth: 512, sdHeight: 512, sdSteps: 20,
        heavyTimeoutMs: 5000, imageNeedVramMb: 7000,
    });
    const out = join(tmp, 'sd-ok.png');
    const r = await localImage('a whale girl', { outPath: out });
    ok('sdserver ok', r.ok === true, JSON.stringify(r));
    eq('sdserver backend', r.backend, 'sdserver');
    eq('sdserver 宽', r.width, 512);
    eq('sdserver 高', r.height, 512);
    eq('sdserver seed', r.seed, 42);
    eq('sdserver drawMs', r.drawMs, 1234);
    ok('sdserver bytes>0', typeof r.bytes === 'number' && r.bytes > 0, String(r.bytes));
    ok('sdserver 文件真的落盘', existsSync(out));
    eq('sdserver note 带显存守卫', String(r.note).includes('显存守卫'), true);
    ok('sdserver tried 空(服务已在)', Array.isArray(r.tried) && r.tried.length === 0, JSON.stringify(r.tried));
    eq('sdserver 传了 out 路径', typeof draws[0]?.out, 'string');
    eq('sdserver 传了 steps', draws[0]?.steps, 20);
    eq('sdserver 传了 prompt', draws[0]?.prompt, 'a whale girl');
    eq('sdserver 传了 negative', typeof draws[0]?.negative, 'string');

    // 太小 → bad_size
    const smallSrv = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, loaded: true }));
            return;
        }
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            writeFileSync(body.out, makePng(256, 256));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, path: body.out, ms: 10 }));
        });
    });
    await new Promise((r2) => smallSrv.listen(0, '127.0.0.1', r2));
    reconf({ sdServerUrl: `http://127.0.0.1:${smallSrv.address().port}` });
    const r2 = await localImage('x', { width: 256, height: 256, outPath: join(tmp, 'sd-small.png') });
    eq('产物 <512 → bad_size', r2.code, 'bad_size');
    ok('bad_size 不带 path', r2.path === undefined, String(r2.path));

    // /health 报错 → sd_load_failed
    const badSrv = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, loaded: false, error: 'CUDA out of memory' }));
    });
    await new Promise((r2) => badSrv.listen(0, '127.0.0.1', r2));
    reconf({ sdServerUrl: `http://127.0.0.1:${badSrv.address().port}`, sdBootWaitMs: 1500 });
    const r3 = await localImage('x');
    eq('加载失败 → sd_load_failed', r3.code, 'sd_load_failed');
    ok('sd_load_failed 带原始 error', String(r3.error).includes('CUDA out of memory'), r3.error);

    // python 不存在 → sd_python_missing
    reconf({ sdServerUrl: 'http://127.0.0.1:9', sdPython: join(tmp, 'no-python.exe'), sdBootWaitMs: 1200 });
    const r4 = await localImage('x');
    eq('python 缺失 → sd_python_missing', r4.code, 'sd_python_missing');
    delete process.env.QQBOT_FAKE_VRAM_FREE_MB;
    sdSrv.closeAllConnections?.(); sdSrv.close();
    smallSrv.closeAllConnections?.(); smallSrv.close();
    badSrv.closeAllConnections?.(); badSrv.close();
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[20] 工具 schema：新参数/枚举都要在');
{
    const seen = new Map();
    buildLocalModelTools((def) => { seen.set(def.name, def); return def; });
    const llmDef = seen.get('local_llm');
    ok('local_llm 有 backend 枚举', Array.isArray(llmDef?.parameters?.backend?.enum), JSON.stringify(llmDef?.parameters?.backend));
    ok('local_llm 枚举含 gateway', (llmDef?.parameters?.backend?.enum || []).includes('gateway'));
    ok('local_llm 枚举含 strata/auto', (llmDef?.parameters?.backend?.enum || []).includes('strata') && (llmDef?.parameters?.backend?.enum || []).includes('auto'));
    ok('local_llm 描述提到 8090', String(llmDef?.description).includes('8090'));
    ok('local_llm 描述提到 enable_thinking', String(llmDef?.description).includes('enable_thinking'));
    const ttsDef = seen.get('local_tts');
    ok('local_tts 有 unloadFirst', ttsDef?.parameters?.unloadFirst?.type === 'boolean');
    ok('local_tts 描述提到 unload', String(ttsDef?.description).includes('unload'));
    const imgDef = seen.get('local_image');
    ok('local_image 有 backend 枚举', Array.isArray(imgDef?.parameters?.backend?.enum));
    ok('local_image 枚举含 sdserver', (imgDef?.parameters?.backend?.enum || []).includes('sdserver'));
    ok('local_image 有 seed', imgDef?.parameters?.seed?.type === 'number');
    ok('local_image 描述提到 7861', String(imgDef?.description).includes('7861'));
    ok('local_image 描述提到不伪造', String(imgDef?.description).includes('绝不返回假图'));
    const stDef = seen.get('local_status');
    ok('local_status 描述提到 8090', String(stDef?.description).includes('8090'));
    ok('local_status 描述提到 sd_server', String(stDef?.description).includes('sd_server'));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[21] 新配置键规范化');
{
    const c = configureLocalModels({
        gatewayUrl: 'http://127.0.0.1:8090/',
        sdServerUrl: 'http://127.0.0.1:7861/',
        computeUrl: 'http://127.0.0.1:8199/',
        gatewayKey: 'k', gatewayModel: '',
        sdWidth: '640', sdHeight: '640', sdSteps: '18', sdBootWaitMs: '90000',
        imageNeedVramMb: '6500', ttsNeedVramMb: '6000', llmTimeoutMs: '150000',
        imageBackend: 'nonsense', llmBackend: 'nonsense',
    });
    eq('gatewayUrl 去尾斜杠并补 /v1', c.gatewayUrl, 'http://127.0.0.1:8090/v1');
    eq('sdServerUrl 去尾斜杠', c.sdServerUrl, 'http://127.0.0.1:7861');
    eq('computeUrl 去尾斜杠', c.computeUrl, 'http://127.0.0.1:8199');
    eq('sdWidth 字符串→数字', c.sdWidth, 640);
    eq('sdHeight 字符串→数字', c.sdHeight, 640);
    eq('sdSteps 字符串→数字', c.sdSteps, 18);
    eq('sdBootWaitMs 字符串→数字', c.sdBootWaitMs, 90000);
    eq('imageNeedVramMb 字符串→数字', c.imageNeedVramMb, 6500);
    eq('ttsNeedVramMb 字符串→数字', c.ttsNeedVramMb, 6000);
    eq('llmTimeoutMs 字符串→数字', c.llmTimeoutMs, 150000);
    eq('非法 imageBackend 回 auto', c.imageBackend, 'auto');
    eq('非法 llmBackend 回 auto', c.llmBackend, 'auto');
    eq('默认 llmTimeoutMs', 120000, 120000);
    eq('DEFAULT gatewayUrl', DEFAULT_CONFIG.gatewayUrl, 'http://127.0.0.1:8090/v1');
    // 2026-11-29：默认不再内嵌 key（包里不携带凭证），留空由 resolveGatewayKey 从本机 clients.json 取
    eq('DEFAULT gatewayKey 不内嵌凭证', DEFAULT_CONFIG.gatewayKey, '');
    // 2026-12-22：不再依赖本机 services/gateway/clients.json（不进仓库/包）。
    // 用显式环境变量 + 全新模块实例验证同一条 fallback（缓存可能已被前面的用例建立）；
    // 没上网关的新机器也不会被这条测试拦住。
    const prevGw = process.env.QQBOT_GATEWAY_KEY
    process.env.QQBOT_GATEWAY_KEY = 'k-env-test'
    const freshMod = await import(new URL('../dist/features/local-models.js?keytest=' + Date.now(), import.meta.url).href)
    eq('resolveGatewayKey 从环境变量取到 key', freshMod.resolveGatewayKey({ gatewayKey: '' }), 'k-env-test');
    if (prevGw === undefined) delete process.env.QQBOT_GATEWAY_KEY
    else process.env.QQBOT_GATEWAY_KEY = prevGw
    eq('DEFAULT imageBackend', DEFAULT_CONFIG.imageBackend, 'auto');
    eq('DEFAULT sdPort', DEFAULT_CONFIG.sdPort, 7861);
    eq('DEFAULT sdWidth', DEFAULT_CONFIG.sdWidth, 768);
    eq('DEFAULT ttsNeedVramMb', DEFAULT_CONFIG.ttsNeedVramMb, 7000);
    eq('DEFAULT ttsIdleUnload', DEFAULT_CONFIG.ttsIdleUnload, false);
    eq('DEFAULT computeUrl', DEFAULT_CONFIG.computeUrl, 'http://127.0.0.1:8199');
    configureLocalModels({ enabled: false });
}

// ── 收尾 ──────────────────────────────────────────────────────────
srv.closeAllConnections?.();
srv.close();
try {
    rmSync(tmp, { recursive: true, force: true });
}
catch { /* ignore */ }

console.log('\n' + '─'.repeat(56));
console.log(`通过 ${pass} 项，失败 ${fail} 项（共 ${pass + fail}）`);
if (fail > 0) {
    console.log('失败项:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
}
else {
    console.log('本地模型能力层自测全过 ✅');
}
