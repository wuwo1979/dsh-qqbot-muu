// 临时实测脚本（2026-11-26）：真调 local_llm 的 strata / gateway 分支
import { configureLocalModels, localLlm } from '../dist/features/local-models.js';

configureLocalModels({
    enabled: true, llm: true,
    llmBackend: 'auto',
    gatewayUrl: 'http://127.0.0.1:8090/v1',
    // 2026-11-29 安全：不再硬编码 key；留空由 resolveGatewayKey 从 clients.json / 环境变量取
    gatewayKey: '',
    gatewayModel: '',
    llmTimeoutMs: 150000,
});

const which = process.argv[2] || 'strata';
const prompt = process.argv[3] || '用一句中文回答：深海鲸鱼娘此刻在想什么？';
const t0 = Date.now();
const r = await localLlm(prompt, { backend: which, maxTokens: 120, timeoutMs: 150000 });
const wall = Date.now() - t0;
const out = {
    backend: which,
    ok: r.ok,
    code: r.code || null,
    error: r.error || null,
    model: r.model || null,
    text: r.text || null,
    textLen: r.text ? r.text.length : 0,
    usage: r.usage || null,
    upstream: r.upstream || null,
    ms: r.ms || null,
    wallMs: wall,
    attempts: r.attempts || null,
};
console.log(JSON.stringify(out, null, 2));
if (!r.ok || !String(r.text || '').trim()) process.exitCode = 3;
