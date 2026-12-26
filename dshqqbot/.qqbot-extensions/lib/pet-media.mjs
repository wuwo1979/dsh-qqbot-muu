/**
 * lib/pet-media.mjs — 只读动画素材解析与响应（面试预览 / 手机网桥 / 桌宠面板共用）
 *
 * 约束（v19 P0）：
 *   · 只接受「形态白名单 + 已登记动作名」，请求里的 name 绝不直接拼成文件路径；
 *   · 只读 GET/HEAD；不提供写动作、不触发桌宠、不碰模型；
 *   · 按形态分目录解析（xiaolan / classic / de 三套同名「小蓝-*」不能混）；
 *   · 真实 MIME 由魔数判断，支持 Range/206、HEAD、ETag/304；
 *   · 失败返回可判定的 reason（invalid-request / missing-file / unsupported-magic），
 *     不把错误伪装成 200。
 */
import { stat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { FORMS, animSourcePath } from './pet-anim.mjs';

const FORM_ALIASES = { main: 'muu' };

/** 规范化 form（兼容旧页面把 dsh-pet 的 petId(main) 当 form 传） */
export function normalizePetMediaForm(formRaw) {
  const f0 = String(formRaw || 'xiaolan').trim();
  const f = FORM_ALIASES[f0] || f0;
  return Object.hasOwn(FORMS, f) ? f : '';
}

/** 该形态允许读取的动作名：anims 登记动作 ∪ randomPool（大肥鱼随机池也是真实存在的片段） */
export function allowedMediaNames(form) {
  const f = FORMS[form];
  if (!f) return new Set();
  const out = new Set();
  for (const a of (f.anims || [])) if (a && a.name) out.add(a.name);
  for (const a of (f.randomPool || [])) {
    const n = typeof a === 'string' ? a : (a && a.name);
    if (n) out.add(n);
  }
  return out;
}

/** 校验请求参数；只做白名单判定，不碰文件系统 */
export function resolvePetMediaRequest(formRaw, nameRaw) {
  const form = normalizePetMediaForm(formRaw);
  if (!form) return { ok: false, reason: 'invalid-form', message: '形态不在白名单（xiaolan|classic|de|muu）' };
  const name = String(nameRaw || '').trim();
  if (!name || name.length > 80 || /[\\/]/.test(name) || name.includes('..') || /[\0\r\n]/.test(name)) {
    return { ok: false, reason: 'invalid-name', message: '动作名为空或含非法字符' };
  }
  const names = allowedMediaNames(form);
  if (!names.has(name)) {
    return { ok: false, reason: 'unregistered-anim', message: `${FORMS[form].label} 没有登记这个动作` };
  }
  return { ok: true, form, name, label: FORMS[form].label };
}

/** 魔数 → MIME；非媒体文件一律拒绝 */
export function sniffMediaMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  return '';
}

/** 解析单段 Range；返回 {start,end} 或 null（无/非法）或 'bad'（越界） */
export function parseRange(header, size) {
  const s = String(header || '').trim();
  if (!s) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(s);
  if (!m) return 'bad';
  let start, end;
  if (m[1] === '' && m[2] === '') return 'bad';
  if (m[1] === '') {
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) return 'bad';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) return 'bad';
  if (end >= size) end = size - 1;
  return { start, end };
}

function contentVersion(st) {
  return createHash('sha1').update(`${st.size}:${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 16);
}

/**
 * 读取并回应一个登记动作的动画素材。
 * 返回 { served:true, status, bytes, mime, version, etag } 或 { served:false, status, reason, message }。
 * 调用方在 served:false 且 reason=missing-file 时可以自行回退到别的代理，但要保留真实状态。
 */
export async function serveAnimMedia(req, res, { form: formRaw, name: nameRaw } = {}) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return fail(res, 405, 'method-not-allowed', '素材接口只读（GET/HEAD）');
  }
  const r = resolvePetMediaRequest(formRaw, nameRaw);
  if (!r.ok) return fail(res, 400, r.reason, r.message);

  let file = null;
  try { file = animSourcePath(r.name, r.form); } catch { file = null; }
  if (!file) {
    return {
      served: false, status: 404, reason: 'missing-file', form: r.form, name: r.name,
      message: `${r.label} 缺少动作素材「${r.name}」`,
    };
  }
  let st;
  try { st = await stat(file); } catch {
    return { served: false, status: 404, reason: 'missing-file', form: r.form, name: r.name, message: `${r.label} 的动作素材读不到` };
  }
  if (!st.isFile() || !st.size) {
    return { served: false, status: 404, reason: 'empty-file', form: r.form, name: r.name, message: `${r.label} 的动作素材是空文件` };
  }
  let buf;
  try { buf = await readFile(file); } catch {
    return { served: false, status: 404, reason: 'read-failed', form: r.form, name: r.name, message: `${r.label} 的动作素材读取失败` };
  }
  const mime = sniffMediaMime(buf);
  if (!mime) {
    return { served: false, status: 415, reason: 'unsupported-magic', form: r.form, name: r.name, message: `${r.label} 的动作素材不是可识别的视频/图片` };
  }
  const etag = `"${contentVersion(st)}"`;
  const version = etag.slice(1, -1);

  // 条件请求：仅在无 Range 时走 304，避免把分段下载误判成整文件命中
  const inm = String((req && req.headers && req.headers['if-none-match']) || '');
  const range = parseRange(req && req.headers && req.headers.range, buf.length);
  if (!range && inm && inm.split(',').map((x) => x.trim()).includes(etag)) {
    res.writeHead(304, { etag, 'cache-control': 'private, max-age=60', 'accept-ranges': 'bytes' });
    res.end();
    return { served: true, status: 304, bytes: 0, mime, version, etag };
  }
  if (range === 'bad') {
    res.writeHead(416, {
      'content-type': 'application/json; charset=utf-8',
      'content-range': `bytes */${buf.length}`,
      'accept-ranges': 'bytes',
    });
    res.end(JSON.stringify({ ok: false, reason: 'range-not-satisfiable', size: buf.length }));
    return { served: true, status: 416, bytes: 0, mime, version, etag };
  }
  const base = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=60',
    etag,
    'x-content-version': version,
  };
  if (range) {
    const len = range.end - range.start + 1;
    res.writeHead(206, {
      ...base,
      'content-range': `bytes ${range.start}-${range.end}/${buf.length}`,
      'content-length': len,
    });
    res.end(method === 'HEAD' ? undefined : buf.subarray(range.start, range.end + 1));
    return { served: true, status: 206, bytes: len, mime, version, etag };
  }
  res.writeHead(200, { ...base, 'content-length': buf.length });
  res.end(method === 'HEAD' ? undefined : buf);
  return { served: true, status: 200, bytes: buf.length, mime, version, etag };
}

function fail(res, status, reason, message) {
  try {
    const body = Buffer.from(JSON.stringify({ ok: false, reason, message }), 'utf8');
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
    res.end(body);
  } catch { /* 连接已断 */ }
  return { served: false, status, reason, message };
}
