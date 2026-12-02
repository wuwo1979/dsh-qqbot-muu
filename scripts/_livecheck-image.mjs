// 临时实测脚本（2026-11-26）：真跑 local_image（sd_server 7861 自动拉起）
import { configureLocalModels, localImage } from '../dist/features/local-models.js';

configureLocalModels({ enabled: true, image: true, imageBackend: 'sdserver', sdWidth: 768, sdHeight: 768, sdSteps: 24 });
const prompt = process.argv[2] || 'a cute blue whale girl maid with a whale tail, deep sea, soft light, masterpiece';
const t0 = Date.now();
const r = await localImage(prompt, {
    width: 768, height: 768, steps: 24,
    outDir: 'F:/qqbot/out/image',
    outPath: process.argv[3] || '',
    timeoutMs: 420000,
});
console.log(JSON.stringify({
    prompt,
    ok: r.ok,
    code: r.code || null,
    error: r.error || null,
    backend: r.backend,
    path: r.path || null,
    bytes: r.bytes || null,
    width: r.width || null,
    height: r.height || null,
    seed: r.seed || null,
    steps: r.steps || null,
    drawMs: r.drawMs || null,
    loadMs: r.loadMs || null,
    ms: r.ms || null,
    vramFreeMb: r.vramFreeMb ?? null,
    note: r.note || null,
    tried: r.tried || null,
    wallMs: Date.now() - t0,
}, null, 2));
if (!r.ok) process.exitCode = 3;
