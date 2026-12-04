/**
 * 00-vision.mjs — 图片先"看"再答：本地视觉模型把图转成一句话，喂给后面的链路
 *
 * 为什么要有它（2026-12-02 主人反馈）：
 *   插件收到纯图片时，正文是空的，`local-answer` 只会记一条 `empty:media` 就交给云端；
 *   而云端默认模型（deepseek-flash）**没有视觉**，于是"发了图它却答不上来/瞎猜"。
 *   现在在最前面挂一跳：本地 qwen3-vl:8b 先看图，把描述以 `[看见]…[/看见]` 拼进 ctx.text，
 *   后面的记忆召回、本地代答、云端上下文就都能"看见"这张图了。
 *
 * 只读、离线：图片只发到 127.0.0.1:11434，不写库、不落长期缓存（临时文件用完即删）。
 * 配置：local-llm-config.json 里 `visionBridge: false` 可整关；`visionModel` 换模型。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { dataRootOf, loadConfig } from '../lib/local-llm.mjs';

export const name = 'vision-bridge';

const OLLAMA = 'http://127.0.0.1:11434';
const DEFAULT_MODEL = 'qwen3-vl:8b';
const PROMPT = '用中文一句话说清这张图里有什么（人物/场景/文字要点），不超过 60 字，不要客套。';

function attachmentsOf(ctx) {
  return Array.isArray(ctx?.message?.attachments) ? ctx.message.attachments : [];
}

function imageAtts(ctx) {
  return attachmentsOf(ctx).filter((a) => /image/i.test(String(a?.contentType || a?.type || '')));
}

function tmpDir(root) {
  const d = join(String(root || '.'), '.qqbot', 'vision-tmp');
  try { mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  return d;
}

/** 取图片的 base64：优先本地路径，其次下载；失败返回空串 */
async function imageToB64(att, root) {
  const p = att?.localPath || att?.path || att?.filePath;
  if (p) {
    try { return Buffer.from(readFileSync(p)).toString('base64'); } catch { /* 继续走下载 */ }
  }
  const url = att?.url || att?.fileUrl || att?.src;
  if (!url || !/^https?:/i.test(String(url))) return '';
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return '';
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 256) return '';
    const f = join(tmpDir(root), createHash('sha1').update(buf).digest('hex').slice(0, 16) + '.img');
    try { writeFileSync(f, buf); } catch { /* 落不了盘也能直接送 */ }
    return buf.toString('base64');
  } catch {
    return '';
  }
}

async function describe(b64, cfg) {
  const model = String(cfg?.visionModel || DEFAULT_MODEL);
  const body = {
    model,
    stream: false,
    think: false,
    messages: [{ role: 'user', content: PROMPT, images: [b64] }],
    options: { temperature: 0.2, num_predict: 160 },
  };
  const r = await fetch(OLLAMA + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(cfg?.visionTimeoutMs) || 45000),
  });
  if (!r.ok) return '';
  const j = await r.json();
  const text = String(j?.message?.content || j?.message?.thinking || '').trim();
  return text.replace(/\s+/g, ' ').slice(0, 120);
}

export async function onInbound(ctx, next) {
  try {
    let cfg = loadConfig(dataRootOf({}));
    cfg = loadConfig(dataRootOf(cfg));
    if (cfg?.visionBridge === false) return next();
    const imgs = imageAtts(ctx);
    if (!imgs.length) return next();
    const root = String(cfg?.dataRoot || dataRootOf(cfg));
    const desc = [];
    for (const a of imgs.slice(0, 2)) {
      const b64 = await imageToB64(a, root);
      if (!b64) continue;
      const d = await describe(b64, cfg);
      if (d) desc.push(d);
    }
    // 清掉临时文件（只留上下文里的描述）
    try {
      const d = tmpDir(root);
      const fs = await import('node:fs');
      for (const f of fs.readdirSync(d)) rmSync(join(d, f), { force: true });
    } catch { /* ignore */ }
    if (desc.length) {
      const block = `[看见]${desc.join('；')}[/看见]`;
      ctx.text = String(ctx.text || '') + '\n' + block;
      try { (ctx.state || (ctx.state = {})).visionText = desc.join('；'); } catch { /* ignore */ }
      ctx?.logger?.info?.('[vision] 已识图：' + desc.join('；'));
    }
  } catch (e) {
    ctx?.logger?.debug?.('[vision] 跳过：' + (e instanceof Error ? e.message : String(e)));
  }
  return next();
}
