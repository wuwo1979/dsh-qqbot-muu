/**
 * sticker-vision-bench.mjs — 表情包识图/打标链路「优化前 vs 优化后」实际模型用量对照（2026-12-29）
 *
 * 用同一张本机图片、同一个本机 Ollama 视觉模型，分别跑：
 *   A. 旧链路（两个入口各自调用）：自动打标一次（旧 LOCAL_PROMPT）+ 00-vision 识图一次（旧 PROMPT）
 *   B. 新链路（统一分析缓存）：analyzeImageBytes 一次；随后“聊天识图”和“自动打标”再次遇到同一张图（同路径/换路径）
 *     只读缓存，0 次模型调用。
 * 统计每次 /api/chat 返回的 prompt_eval_count / eval_count（真实 token）、eval_duration（真实推理耗时）、墙钟耗时。
 *
 * 用法：
 *   node scripts/sticker-vision-bench.mjs [--image <path>] [--model qwen3-vl:8b] [--endpoint http://127.0.0.1:11434] [--json]
 * 默认取表情包库里第一张正式图；结果写入 stdout（--json 只输出 JSON 摘要）。
 * 不会修改表情包库：只读图片字节，新链路的缓存写到临时目录。
 */
import http from 'node:http';
import https from 'node:https';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const argOf = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const ROOT = process.env.QQBOT_BENCH_ROOT || fileURLToPath(new URL('..', import.meta.url));
const ENDPOINT = String(argOf('endpoint', process.env.QQBOT_VISION_URL || 'http://127.0.0.1:11434')).replace(/\/+$/, '');
const MODEL = String(argOf('model', process.env.QQBOT_VISION_MODEL || 'qwen3-vl:8b'));
const JSON_ONLY = args.includes('--json');

function defaultImage() {
  for (const layer of ['library', 'candidate']) {
    const dir = join(ROOT, 'dshqqbot', '表情包', 'lib', layer);
    if (!existsSync(dir)) continue;
    const f = readdirSync(dir).find((x) => /\.(png|jpe?g|webp|gif)$/i.test(x));
    if (f) return join(dir, f);
  }
  return '';
}
const IMAGE = argOf('image', defaultImage());
if (!IMAGE || !existsSync(IMAGE)) { console.error('找不到测试图片：' + IMAGE); process.exit(2); }
const bytes = readFileSync(IMAGE);

// 旧版两套提示词（来自优化前的 dist/features/sticker-tagger.js 与 lib/vision.mjs）
const OLD_TAG_PROMPT = '用中文看这张表情包，只输出一个 JSON，不要解释、不要 markdown：{"tags":["3-6个短标签"],"desc":"一句画面描述"}';
const OLD_DESCRIBE_PROMPT = '不要思考，直接回答。用两三句话说清图里的主体是什么、长相穿着、在做什么、什么风格；图上有文字就抄出来。';
// 新版统一提示词（与 vision.mjs / sticker-tagger.js 一致）
const vision = await import(new URL('../dshqqbot/.qqbot-extensions/lib/vision.mjs', import.meta.url).href);
const { VISION_PROMPT, VISION_PROMPT_REV } = vision;

if(!vision.isLocalVisionEndpoint(ENDPOINT)) throw Error('基准测试只允许本地视觉端点')
function postChat(body, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const u = new URL(ENDPOINT + '/api/chat');
    const mod = u.protocol === 'https:' ? https : http;
    const data = JSON.stringify(body);
    const t0 = Date.now();
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }, timeout: timeoutMs }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        const wallMs = Date.now() - t0;
        let j = null; try { j = JSON.parse(text); } catch { /* ignore */ }
        if ((res.statusCode || 0) !== 200) return resolve({ ok: false, wallMs, status: res.statusCode, error: text.slice(0, 160) });
        const d = j?.eval_duration ? Math.round(Number(j.eval_duration) / 1e6) : null;
        resolve({ ok: true, wallMs, evalMs: d, inTokens: Number(j?.prompt_eval_count) || 0, outTokens: Number(j?.eval_count) || 0, content: String(j?.message?.content || j?.response || '').trim(), thinkingLen: String(j?.message?.thinking || '').length });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}
const chatBody = (prompt, extraFormat = false) => ({
  model: MODEL, stream: false, think: false, ...(extraFormat ? { format: 'json' } : {}),
  messages: [{ role: 'user', content: prompt, images: [bytes.toString('base64')] }],
  options: { temperature: 0.2, num_predict: 4096, num_ctx: 8192 },
});
const rc = (s) => s.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();

const out = { when: new Date().toISOString(), image: IMAGE, bytes: bytes.length, model: MODEL, endpoint: ENDPOINT, promptRev: VISION_PROMPT_REV, old: {}, next: {} };

// ── A. 旧链路：两次独立模型调用 ──
const a1 = await postChat(chatBody(OLD_TAG_PROMPT, true)).catch((e) => ({ ok: false, error: String(e?.message || e) }));
const a2 = await postChat(chatBody(OLD_DESCRIBE_PROMPT, false)).catch((e) => ({ ok: false, error: String(e?.message || e) }));
out.old.calls = 2;
out.old.ok = !!(a1.ok && a2.ok);
out.old.inTokens = (a1.inTokens || 0) + (a2.inTokens || 0);
out.old.outTokens = (a1.outTokens || 0) + (a2.outTokens || 0);
out.old.wallMs = (a1.wallMs || 0) + (a2.wallMs || 0);
out.old.evalMs = (a1.evalMs || 0) + (a2.evalMs || 0);
out.old.tagPreview = rc(a1.content || '').slice(0, 120);
out.old.describePreview = rc(a2.content || '').slice(0, 120);

// ── B. 新链路：一次统一分析 + 再遇同图只读缓存 ──
const tempRoot = mkdtempSync(join(tmpdir(), 'qqbot-vision-bench-'));
const originalFetch=globalThis.fetch
let calls=0
globalThis.fetch=(...args)=>{ calls++; return originalFetch(...args) }
try {
  const b1 = await vision.analyzeImageBytes(tempRoot, bytes, { endpoint: ENDPOINT, model: MODEL, timeoutMs: 180000 });
  out.next.calls = calls;
  out.next.ok = !!b1.ok;
  out.next.cachedFirst = !!b1.cached;
  out.next.inTokens = b1.usage?.inTokens || 0;
  out.next.outTokens = b1.usage?.outTokens || 0;
  out.next.wallMs = b1.ms || 0;
  out.next.desc = b1.text || '';
  out.next.tags = b1.tags || [];
  // 同图换路径（第二次出现）：聊天识图 + 自动打标 两个入口都只读缓存
  const otherDir = join(tempRoot, 'other'); mkdirSync(otherDir, { recursive: true });
  const otherFile = join(otherDir, 'renamed' + extname(IMAGE));
  const { writeFileSync } = await import('node:fs');
  writeFileSync(otherFile, bytes);
  const b2 = await vision.describeImage(tempRoot, otherFile, { endpoint: ENDPOINT, model: MODEL });
  const b3 = await vision.describeImage(tempRoot, IMAGE, { endpoint: ENDPOINT, model: MODEL });
  out.next.resight = { describeCached: !!b2.cached, describeOk: !!b2.ok, samePathCached: !!b3.cached, extraModelCalls: calls-out.next.calls };
  // 第三次出现：直接看缓存文件是否命中（不再发请求）
  out.next.totalCallsForNewPlusResight = calls;
  out.next.descriptionChars = out.next.desc.length;
  out.next.ok &&= !!(b2.ok && b3.ok && b2.cached && b3.cached && calls===out.next.calls);
} finally {
  globalThis.fetch=originalFetch;
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

if (JSON_ONLY) { console.log(JSON.stringify(out, null, 2)); process.exit(out.old.ok && out.next.ok ? 0:1); }
if (!out.old.ok || !out.next.ok) throw Error('识图或复用失败，无法计算节省量，使用 --json 查看各段结果')
const line = (k, v) => console.log(String(k).padEnd(26), v);
console.log('=== 表情包识图/打标链路对照（同一张图 / 同一模型）===');
line('图片', `${IMAGE} (${bytes.length} bytes)`);
line('模型', `${MODEL} @ ${ENDPOINT}`);
line('提示词版本', VISION_PROMPT_REV);
console.log('-- 旧链路：自动打标 + 聊天识图 各自调用 --');
line('模型调用次数', out.old.calls); line('成功', out.old.ok);
line('输入 tokens(prompt)', out.old.inTokens); line('输出 tokens(eval)', out.old.outTokens);
line('推理耗时 evalMs', out.old.evalMs); line('墙钟耗时 wallMs', out.old.wallMs);
line('打标输出预览', out.old.tagPreview); line('识图输出预览', out.old.describePreview);
console.log('-- 新链路：统一分析一次 + 换路径再遇 --');
line('新增分析调用次数', out.next.calls); line('成功', out.next.ok);
line('输入 tokens(prompt)', out.next.inTokens); line('输出 tokens(eval)', out.next.outTokens);
line('墙钟耗时 wallMs', out.next.wallMs);
line('再遇同图（换路径）', JSON.stringify(out.next.resight));
line('描述', out.next.desc); line('标签', (out.next.tags || []).join(' / '));
const savedCalls = out.old.calls - out.next.calls;
const savedTok = (out.old.inTokens + out.old.outTokens) - (out.next.inTokens + out.next.outTokens);
console.log(`\n结论：同一张新图，旧链路 ${out.old.calls} 次模型调用 → 新链路 ${out.next.calls} 次；` +
  `减少 ${savedCalls} 次调用、${savedTok} tokens（${out.old.calls ? Math.round((savedCalls / out.old.calls) * 100) : 0}% 调用）；` +
  `之后同图再出现（含换 URL/路径）= 0 次模型调用。`);
