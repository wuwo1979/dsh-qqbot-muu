/**
 * deveco-proxy.mjs —— 把 DevEco Code 的内置模型额度，转成本地 OpenAI 兼容接口
 *
 * 为什么要这层：
 *   DevEco 的「每天 5 亿 token」是它 CLI 的内置权益，只能通过它自己的 OAuth 通道调用，
 *   不是 ModelArts Studio 那套按量计费的 API。dsh / Trae 只认 OpenAI 协议，
 *   所以这里做一个本地翻译层：收发 OpenAI 格式，内里走 DevEco 的 MaaS 网关。
 *
 * 鉴权链（2026-12-15 实测打通）：
 *   keys/kek-v1.bin  (32B 明文 KEK)
 *     → 解 token.dek  → DEK
 *     → 解 auth.json 的 deveco.access → 136 字短 token
 *   请求头：authorization: Bearer <短token> / lang: en / Chat-Id: <uuid>
 *
 * 端点：
 *   流式    POST /sse/codeGenie/maas/v2/chat/completions          (必须 stream:true)
 *   非流式  POST /sse/codeGenie/maas/v2/no-stream/chat/completions
 *
 * 用法：
 *   node server.mjs                 # 默认 127.0.0.1:8010
 *   然后把 baseURL 填 http://127.0.0.1:8010/v1
 */

import http from 'node:http';
import { readFileSync, existsSync, appendFileSync, writeFileSync, renameSync } from 'node:fs';
import { createDecipheriv, createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.DEVECO_PROXY_PORT || 8010);
const HOST = process.env.DEVECO_PROXY_HOST || '127.0.0.1';
const MAAS = 'https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2';

// 对外暴露的模型名 → DevEco 内部模型名（GLM 系列已移除：首字 9~51s 且把思考过程当正文返回）
const MODEL_MAP = {
  'ds-1017': 'DeepSeek-V4.1-Flash-1017',
  'deepseek-v4.1-flash-1017': 'DeepSeek-V4.1-Flash-1017',
  'deepseek-1017': 'DeepSeek-V4.1-Flash-1017',
};
const DEFAULT_MODEL = 'DeepSeek-V4.1-Flash-1017';

/** 2026-12-15 起上游新增强制准入校验：必须带 Session-Id（形如 ses_xxx），
 *  只带 Chat-Id 会被判成「The server is busy」（403 ModelServiceRateLimit）。
 *  进程内共用一个会话，等同于官方 CLI 的一次会话。 */
const B62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SESSION_ID = 'ses_' + Array.from({ length: 26 }, () => B62[Math.floor(Math.random() * B62.length)]).join('');

function aesGcm(key, ivB64, tagB64, ctB64) {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  d.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ctB64, 'base64')), d.final()]);
}

const CFG_DIR = join(homedir(), '.config', 'deveco');
const AUTH_FILE = join(homedir(), '.local', 'share', 'deveco', 'auth.json');
const TOKEN_CHECK_URL = 'https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check';
const ACCESS_TTL_MS = 30 * 60 * 1000; // 与 CLI 常量 Ds 一致：access token 约 30 分钟过期
const REFRESH_AHEAD_MS = 2 * 60 * 1000; // 提前 2 分钟续期

let cache = { token: '', expires: 0, stamp: 0 };
let refreshPromise = null;

/** 读出 token.dek，用对应 KEK 解出 DEK */
function loadDek() {
  const dekW = JSON.parse(readFileSync(join(CFG_DIR, 'token.dek'), 'utf8'));
  const kekId = dekW.kekId || 'kek-v1';
  const kek = readFileSync(join(CFG_DIR, 'keys', `${kekId}.bin`));
  return aesGcm(kek, dekW.iv, dekW.authTag, dekW.encryptedDek);
}

/** token.enc 里存的是登录时的 JWT（AES-GCM 加密，密钥同样是 DEK） */
function decryptJwt(dek) {
  const p = join(CFG_DIR, 'token.enc');
  if (!existsSync(p)) throw new Error('缺少 DevEco 登录态 token.enc，请重新运行 deveco 登录');
  const w = JSON.parse(readFileSync(p, 'utf8'));
  return aesGcm(dek, w.iv, w.authTag, w.ciphertext).toString('utf8');
}

/** 按 CLI tH() 的格式，把字符串加密成 auth.json 里的字段结构 */
function encryptField(dek, plain) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', dek, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    ciphertext: ct.toString('base64'),
    iv: iv.toString('base64'),
    authTag: c.getAuthTag().toString('base64'),
    timeStamp: Date.now(),
  };
}

function readAuth() {
  if (!existsSync(CFG_DIR) || !existsSync(AUTH_FILE)) {
    throw new Error('找不到 DevEco 凭证目录，请先安装并登录 deveco CLI');
  }
  const auth = JSON.parse(readFileSync(AUTH_FILE, 'utf8').replace(/^\uFEFF/, ''));
  if (!auth?.deveco?.access || typeof auth.deveco.access !== 'object') {
    throw new Error('auth.json 里没有 deveco.access，请在终端运行 deveco 重新登录');
  }
  return auth;
}

function writeAuthAtomic(auth) {
  const tmp = `${AUTH_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(auth, null, 2), { mode: 0o600 });
  renameSync(tmp, AUTH_FILE);
}

/** 用 JWT 向上游 authrouter 换新的 access token（等同 CLI 的 refreshToken()）。
 *  access token 只有约 30 分钟有效；以前代理只读不换，过期后上游返回
 *  HTTP 200 + {"errorCode":4016,"errorMsg":"invalid accessToken"}，旧代码把它当 SSE
 *  解析不到任何 data: 行，于是客户端收到「空回复」——表面看就是「说一句就停 / 用不了」。 */
async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const auth = readAuth();
    const d = auth.deveco;
    const dek = loadDek();
    const jwt = decryptJwt(dek);
    const r = await fetch(TOKEN_CHECK_URL, {
      headers: {
        refresh: 'true',
        jwtToken: jwt,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'accept-language': 'zh-CN',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`刷新 token 失败：HTTP ${r.status}`);
    const j = await r.json().catch(() => null);
    const ui = j?.userInfo;
    if (!j?.status || !ui?.accessToken) {
      throw new Error(`刷新 token 失败：${JSON.stringify(j).slice(0, 200)}`);
    }
    const now = Date.now();
    d.access = encryptField(dek, ui.accessToken);
    if (ui.refreshToken) d.refresh = encryptField(dek, ui.refreshToken);
    if (ui.realName !== undefined) d.isRealName = String(ui.realName) === 'true';
    d.expires = now + ACCESS_TTL_MS;
    writeAuthAtomic(auth);
    cache = { token: ui.accessToken, expires: d.expires, stamp: d.access.timeStamp };
    console.log('[deveco-proxy] access token 已续期，expires=' + new Date(d.expires).toISOString());
    return ui.accessToken;
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

/** 从磁盘读并解密 access token（带 timeStamp 缓存，外部重新登录也能立即跟上） */
function loadTokenFromDisk() {
  const auth = readAuth();
  const acc = auth.deveco.access;
  const stamp = Number(acc.timeStamp) || 0;
  const expires = Number(auth.deveco.expires) || 0;
  if (cache.token && stamp && stamp === cache.stamp) return { token: cache.token, expires };

  const dek = loadDek();
  const token = aesGcm(dek, acc.iv, acc.authTag, acc.ciphertext).toString('utf8');
  cache = { token, expires, stamp };
  return { token, expires };
}

/** 拿一个可用的 access token：快过期或被强制要求刷新时走 refreshAccessToken */
async function ensureToken({ force = false } = {}) {
  let cur = null;
  try { cur = loadTokenFromDisk(); } catch (e) { if (!force) throw e; }
  const stale = !cur || (cur.expires > 0 && cur.expires <= Date.now() + REFRESH_AHEAD_MS);
  if (force || stale) {
    try {
      return await refreshAccessToken();
    } catch (e) {
      persistLog('[refresh-fail]', e);
      throw e;
    }
  }
  return cur.token;
}

/** 粗估 token 数：中日韩字符按 0.7 token/字，其余按 4 字符/token */
function estimateTokens(s) {
  const t = String(s || '');
  let cjk = 0;
  for (const ch of t) if (ch.codePointAt(0) > 0x2e80) cjk += 1;
  return Math.max(1, Math.round(cjk * 0.7 + (t.length - cjk) / 4));
}

function mapModel(name) {
  if (!name) return DEFAULT_MODEL;
  const k = String(name).toLowerCase().trim();
  return MODEL_MAP[k] || name;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** 从上游各种形态的响应里抽出正文与 tool_calls */
function extractResult(msg) {
  let content = '';
  if (typeof msg === 'string') content = msg;
  else if (typeof msg?.content === 'string') content = msg.content;
  else if (Array.isArray(msg?.content)) content = msg.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('');
  else if (typeof msg?.choices?.[0]?.message?.content === 'string') content = msg.choices[0].message.content;
  else if (typeof msg?.choices?.[0]?.delta?.content === 'string') content = msg.choices[0].delta.content;
  else if (typeof msg?.choices?.[0]?.text === 'string') content = msg.choices[0].text;
  else content = JSON.stringify(msg ?? '').slice(0, 4000);
  const toolCalls = msg?.tool_calls || msg?.choices?.[0]?.message?.tool_calls || msg?.choices?.[0]?.delta?.tool_calls;
  return { content, toolCalls };
}

/** 组装发给 DevEco 的请求体：剔除 OpenAI 专有字段，只留它认的 */
function toMaasBody(openaiBody, maasModel, stream) {
  const out = {
    model: maasModel,
    messages: openaiBody.messages || [],
    stream,
  };
  for (const k of ['temperature', 'top_p', 'max_tokens', 'stop', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'seed']) {
    if (openaiBody[k] !== undefined) out[k] = openaiBody[k];
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    return sendJson(res, 200, {
      object: 'list',
      data: Object.keys(MODEL_MAP).map((id) => ({ id, object: 'model', owned_by: 'deveco' })),
    });
  }

  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
    return sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } });
  }

  let token;
  try {
    token = await ensureToken();
  } catch (e) {
    return sendJson(res, 401, { error: { message: String(e.message), type: 'auth_error' } });
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: { message: 'invalid json body', type: 'invalid_request' } });
  }

  const wantStream = body.stream === true;
  const maasModel = mapModel(body.model);
  const target = wantStream ? `${MAAS}/chat/completions` : `${MAAS}/no-stream/chat/completions`;
  const payload = JSON.stringify(toMaasBody(body, maasModel, wantStream));

  const callUpstream = (tk) => fetch(target, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tk}`,
      'content-type': 'application/json',
      lang: 'en',
      'Chat-Id': randomUUID().replace(/-/g, ''),
      'Session-Id': SESSION_ID,
    },
    body: payload,
    signal: AbortSignal.timeout(180_000),
  });

  // 拉上游响应。上游 token 过期时返回的是 HTTP 200 + application/json
  // {"errorCode":4016,"errorMsg":"invalid accessToken"}，必须先按 content-type 分流，
  // 不能直接当 SSE 读（否则流里一条 data: 都没有，客户端只收到空回复）。
  let upstream = null;      // 真正的 SSE 响应
  let jsonResp = null;      // 上游返回的 JSON（正常整包结果或错误）
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      r = await callUpstream(token);
    } catch (e) {
      return sendJson(res, 502, { error: { message: `upstream fetch failed: ${e.message}`, type: 'upstream_error' } });
    }
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) { upstream = r; break; }
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* 非 JSON */ }
    const errMsg = String(j?.errorMsg || j?.error?.message || j?.message || text.slice(0, 300));
    const authErr = r.status === 401 || j?.errorCode === 4016 || /invalid accessToken/i.test(errMsg);
    if (authErr && attempt === 0) {
      persistLog('[auth-retry]', new Error(`上游 token 失效（status=${r.status} ${errMsg}），刷新后重试`));
      try {
        token = await ensureToken({ force: true });
      } catch (e) {
        return sendJson(res, 502, { error: { message: `刷新 DevEco token 失败: ${e.message}`, type: 'auth_error' } });
      }
      continue;
    }
    if (!r.ok || j?.errorCode || j?.error) {
      return sendJson(res, r.ok ? 502 : r.status, { error: { message: errMsg, type: 'upstream_error' } });
    }
    jsonResp = { status: r.status, json: j, text };
    break;
  }
  if (!upstream && !jsonResp) {
    return sendJson(res, 502, { error: { message: 'upstream unavailable', type: 'upstream_error' } });
  }

  // 非流式：DevEco 返回的是裸 message 对象，需要包成标准 OpenAI 响应
  if (!wantStream) {
    let msg;
    if (jsonResp) {
      msg = jsonResp.json;
    } else {
      if (!upstream.ok) {
        const t = await upstream.text();
        return sendJson(res, upstream.status, { error: { message: t.slice(0, 400), type: 'upstream_error' } });
      }
      const text = await upstream.text();
      try { msg = JSON.parse(text); } catch { return sendJson(res, 502, { error: { message: text.slice(0, 400), type: 'upstream_error' } }); }
    }
    if (msg?.error) {
      return sendJson(res, 502, { error: { message: msg?.error?.message || JSON.stringify(msg).slice(0, 400), type: 'upstream_error' } });
    }
    const { content, toolCalls } = extractResult(msg);
    return sendJson(res, 200, {
      id: 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model || maasModel,
      choices: [{
        index: 0,
        message: toolCalls ? { role: 'assistant', content, tool_calls: toolCalls } : { role: 'assistant', content },
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      }],
      usage: {
        prompt_tokens: estimateTokens(JSON.stringify(body.messages || [])),
        completion_tokens: estimateTokens(content),
        total_tokens: estimateTokens(JSON.stringify(body.messages || [])) + estimateTokens(content),
      },
    });
  }

  // 流式：把上游 SSE 逐条转成 OpenAI chunk
  if (upstream && !upstream.ok) {
    const t = await upstream.text();
    return sendJson(res, upstream.status, { error: { message: t.slice(0, 400), type: 'upstream_error' } });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  const id = 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24);
  const created = Math.floor(Date.now() / 1000);
  const modelName = body.model || maasModel;
  const emit = (delta, finish = null) => {
    res.write(`data: ${JSON.stringify({
      id, object: 'chat.completion.chunk', created, model: modelName,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
  };

  emit({ role: 'assistant', content: '' });

  if (jsonResp) {
    // 上游对 stream:true 也回了整包 JSON：合成 SSE 发出去
    const { content, toolCalls } = extractResult(jsonResp.json);
    const delta = {};
    if (content) delta.content = content;
    if (toolCalls) {
      delta.tool_calls = toolCalls.map((tc, idx) => ({
        index: idx,
        id: tc.id || `call_${idx}`,
        type: 'function',
        function: {
          name: tc.function?.name || tc.name || '',
          arguments: typeof tc.function?.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}),
        },
      }));
    }
    if (Object.keys(delta).length) emit(delta);
    emit({}, toolCalls ? 'tool_calls' : 'stop');
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  const decoder = new TextDecoder();
  let buf = '';
  let finish = null;
  let finishSent = false;
  try {
    for await (const chunk of upstream.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          if (j?.error) {
            emit({ content: `\n[上游错误] ${j.error.message || JSON.stringify(j.error)}` });
            continue;
          }
          const choice = j.choices?.[0];
          const src = choice?.delta ?? choice?.message ?? {};
          // 2026-12-15 修：以前只转 content，模型发起的 tool_calls 被整段丢掉，
          //   表现就是「说一句话就停住 / dsh 卡死」——agent 永远收不到工具调用。
          const delta = {};
          if (src.role) delta.role = src.role;
          if (src.content) delta.content = src.content;
          if (src.tool_calls) delta.tool_calls = src.tool_calls;
          const reason = choice?.finish_reason ?? null;
          if (reason) { finish = reason; finishSent = true; }
          if (Object.keys(delta).length || reason) emit(delta, reason);
        } catch { /* 忽略无法解析的行 */ }
      }
    }
  } catch (e) {
    emit({ content: `\n[流中断] ${e.message}` });
  }
  if (!finishSent) emit({}, finish || 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
});

// 兜底：任何未捕获异常都不能让代理进程退出，否则 dsh/Trae 会整体失去模型
const LOG_FILE = join(homedir(), '.config', 'deveco', 'proxy.log');
function persistLog(tag, e) {
  const msg = `[${new Date().toISOString()}] ${tag} ${e?.stack || e?.message || String(e)}\n`;
  console.error(msg.trim());
  try { appendFileSync(LOG_FILE, msg); } catch { /* 日志写不了也不能崩 */ }
}
process.on('uncaughtException', (e) => persistLog('[uncaught]', e));
process.on('unhandledRejection', (e) => persistLog('[unhandled]', e));

server.listen(PORT, HOST, () => {
  console.log(`[deveco-proxy] http://${HOST}:${PORT}/v1`);
  console.log(`[deveco-proxy] 模型: ${Object.keys(MODEL_MAP).join(', ')}`);
  try { loadTokenFromDisk(); console.log('[deveco-proxy] 凭证解密成功'); }
  catch (e) { console.error('[deveco-proxy] 凭证不可用:', e.message); }
  ensureToken()
    .then(() => console.log('[deveco-proxy] access token 可用'))
    .catch((e) => console.error('[deveco-proxy] access token 不可用:', e.message));
});

// 定期续期：access token 约 30 分钟过期，每 5 分钟检查一次，剩 2 分钟内就换新的
setInterval(() => { ensureToken().catch((e) => persistLog('[keepalive-refresh]', e)); }, 5 * 60 * 1000);
