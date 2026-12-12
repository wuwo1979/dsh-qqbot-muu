#!/usr/bin/env node
/**
 * local-mcp.mjs — 把本地 Strata 算力包装成 MCP 工具，交给云端模型调用
 *
 * 为什么要有它：云端模型（dsh 里选的云 provider）没有任何通路能连到
 * 127.0.0.1，它只能调用被明确注册成「工具」的东西。把这个 server 注册进
 * dsh 的 MCP 之后，云模型就能主动把重活（分镜、文案、批量提示词）派给本地
 * 35B 去算，结果再回传给云模型继续往下写。
 *
 * 协议：MCP stdio（每行一条 JSON-RPC 2.0）。零依赖，Node 18+ 直接跑。
 * 上游：127.0.0.1:8081（叫醒代理）→ 8180（Strata 引擎，按需拉起）
 */
import { createInterface } from 'node:readline';

const UPSTREAM = String(process.env.LOCAL_UPSTREAM || 'http://127.0.0.1:8081/v1').replace(/\/+$/, '');
const DEFAULT_MODEL = String(process.env.LOCAL_MODEL || 'qwen4-35b-a3b-ud-q4_k_xl');
const TIMEOUT_MS = Number(process.env.LOCAL_TIMEOUT_MS || 600000);
// 2026-12-07：实测 3 行任务被吐成 1620 token（空行和内部思考占掉大半）。
// 默认收紧到 512，并对格式化输出加 stop，把浪费压掉。
const DEFAULT_MAX_TOKENS = Number(process.env.LOCAL_MAX_TOKENS || 512);

const TOOLS = [
    {
        name: 'local_generate',
        description:
            '【优先使用】把生成任务交给本机 GPU 上的 Qwen4-35B 执行，不消耗云端 token。' +
            '判定规则：只要本次要写的内容预计超过 200 字（分镜表、场景描述、批量提示词、文案备选、样板代码、注释、单元测试草稿、长文本摘要、格式转换），' +
            '都应先用本工具让本地产出初稿，你只负责审查、修改和最终确认，不要自己从零写成篇内容。' +
            '不适合：需要读本会话上下文的判断、架构决策、模糊需求澄清——这些你自己做。' +
            'model 可选 qwen4-35b-a3b-ud-q4_k_xl（智力档，256k，慢，适合代码/方案初稿）或 qwen4-35b-a3b-ud-fast（快速档，64k，快，适合批量文案/提示词）。',
        inputSchema: {
            type: 'object',
            properties: {
                prompt: { type: 'string', description: '要本地模型做的任务（尽量自包含，本地模型看不到对话历史）' },
                model: { type: 'string', description: '模型名，默认智力档' },
                max_tokens: { type: 'number', description: '生成上限，默认 1024' },
                temperature: { type: 'number', description: '0~1，默认 0.7' },
            },
            required: ['prompt'],
        },
    },
    {
        name: 'local_models',
        description: '列出本机当前可用的模型与上下文长度（调用前可用它确认有哪些档位）',
        inputSchema: { type: 'object', properties: {} },
    },
];

async function httpJson(path, init, timeoutMs) {
    const ac = new AbortController();
    const t = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, Math.max(1000, timeoutMs));
    try {
        const res = await fetch(UPSTREAM + path, { ...init, signal: ac.signal });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        return JSON.parse(text);
    } finally {
        clearTimeout(t);
    }
}

async function callLocal(args) {
    const prompt = String(args?.prompt || '').trim();
    if (!prompt) throw new Error('prompt 不能为空');
    const started = Date.now();
    const j = await httpJson('/chat/completions', {
        method: 'POST',
        // x-wake-wait:1 —— 冷启时让代理挂住等引擎就绪，而不是立刻回 503。
        // 不带这个头，云端看到的第一个工具结果永远是"本地未就绪"，于是每次都要重试一轮。
        headers: { 'content-type': 'application/json', 'x-wake-wait': '1' },
        body: JSON.stringify({
            model: String(args?.model || DEFAULT_MODEL),
            messages: [{ role: 'user', content: prompt }],
            max_tokens: Number(args?.max_tokens) || DEFAULT_MAX_TOKENS, stop: ['\n\n\n', '\n\n#'],
            temperature: typeof args?.temperature === 'number' ? args.temperature : 0.7,
            // 明确关掉思考：代理只在"客户端没表态"时才补默认值，这里表态就不会被抬到 2048。
            // 实测（12-07）3 行任务被思考撑到 1620 token，40 tok/s 下等于白等 40 秒。
            enable_thinking: false,
            reasoning_effort: 'off',
            stream: false,
        }),
    }, TIMEOUT_MS);
    const text = String(j?.choices?.[0]?.message?.content || '').trim();
    const usage = j?.usage || {};
    return [
        text || '（本地模型返回了空内容）',
        '',
        `—— 本地算力 · ${j?.model || args?.model || DEFAULT_MODEL} · ${((Date.now() - started) / 1000).toFixed(1)}s · prompt ${usage.prompt_tokens || 0} / completion ${usage.completion_tokens || 0} token`,
    ].join('\n');
}

async function callModels() {
    const j = await httpJson('/models', { method: 'GET' }, 20000);
    const rows = (Array.isArray(j?.data) ? j.data : []).map((m) => `- ${m.id}（上下文 ${m.context_length || '?'}）`);
    return rows.length ? rows.join('\n') : '（没有可用模型）';
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

async function handle(msg) {
    const { id, method, params } = msg;
    if (method === 'initialize') {
        return send({
            jsonrpc: '2.0', id,
            result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'qqbot-local-compute', version: '1.0.0' },
            },
        });
    }
    if (method === 'tools/list') {
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }
    if (method === 'tools/call') {
        const name = String(params?.name || '');
        const args = params?.arguments || {};
        try {
            let text;
            if (name === 'local_generate') text = await callLocal(args);
            else if (name === 'local_models') text = await callModels();
            else throw new Error(`未知工具：${name}`);
            return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
        } catch (e) {
            const m = e instanceof Error ? e.message : String(e);
            return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `本地算力调用失败：${m}` }], isError: true } });
        }
    }
    if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `未实现：${method}` } });
    }
}

// 崩溃不退出：dsh 把 stdio 关掉时自然结束
process.on('uncaughtException', (e) => process.stderr.write(`[mcp] ${e?.message || e}\n`));
process.on('unhandledRejection', (e) => process.stderr.write(`[mcp] ${e?.message || e}\n`));

// stdin 关掉时不能立刻退出：异步调用（本地模型可能跑几十秒）还在路上。
// 用 pending 计数，等在途请求全部结束后再退出。
let pending = 0;
let closing = false;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch { return; }
    pending += 1;
    handle(msg).catch((e) => process.stderr.write(`[mcp] handle: ${e?.message || e}\n`)).finally(() => {
        pending -= 1;
        if (closing && pending <= 0) process.exit(0);
    });
});
rl.on('close', () => {
    closing = true;
    if (pending <= 0) process.exit(0);
});
