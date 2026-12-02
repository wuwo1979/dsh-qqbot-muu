// 临时实测脚本（2026-11-26）：真跑 local_tts（含显存冲突策略）→ local_asr 回读
import { configureLocalModels, getLocalModelsConfig, localTts, localAsr } from '../dist/features/local-models.js';

configureLocalModels({ enabled: true, tts: true, asr: true, ttsIdleUnload: false, ttsNeedVramMb: 7000 });
const cfg = getLocalModelsConfig();
const text = process.argv[2] || '小蓝在深海里吐了个泡泡，说今天也要好好吃饭。';
const t0 = Date.now();
const tts = await localTts(text, { timeoutMs: 300000, outPath: process.argv[3] || '', unloadFirst: process.argv[4] === 'keep' ? false : true });
const wall = Date.now() - t0;
const out = {
    input: text,
    ok: tts.ok,
    code: tts.code || null,
    error: tts.error || null,
    backend: tts.backend,
    path: tts.path || null,
    bytes: tts.bytes || null,
    format: tts.format || null,
    ms: tts.ms || null,
    ttsMs: tts.ttsMs || null,
    elapsedMs: tts.elapsedMs || null,
    durationMs: tts.durationMs || null,
    vramAllocMb: tts.vramAllocMb || null,
    vramPeakMb: tts.vramPeakMb || null,
    freeVramMb: tts.freeVramMb ?? null,
    policy: tts.policy || null,
    note: tts.note || null,
    wallMs: wall,
    endpoints: { localai: cfg.localaiUrl, compute: cfg.computeUrl },
};
if (tts.ok && tts.path) {
    const a0 = Date.now();
    const asr = await localAsr(tts.path, { lang: 'zh', timeoutMs: 180000 });
    out.asr = { ok: asr.ok, code: asr.code || null, text: asr.text || null, duration: asr.duration || null, ms: asr.ms || null, wallMs: Date.now() - a0 };
}
console.log(JSON.stringify(out, null, 2));
if (!tts.ok) process.exitCode = 3;
