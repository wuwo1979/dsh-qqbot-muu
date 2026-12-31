// GIF/动态表情时序理解基础：受限 GIF 解码 → 合成透明/处置帧 → 按顺序选 3–8 个代表帧 → 完整文件摘要缓存。
// 不依赖外部解码器；仅处理 GIF（动态 WebP/APNG 在缺少解码能力时明确降级，不编造动作）。图中文字仅作为数据。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'

export const LIMITS = Object.freeze({ maxBytes: 5 * 1024 * 1024, maxFramePixels: 4_000_000, maxTotalPixels: 40_000_000, maxFrames: 120, maxSelect: 8, minSelect: 3 })
const inflight = new Map()
let active = 0
const queue = []
async function withSingleFlight(key, fn) {
  if (inflight.has(key)) return inflight.get(key)
  const p = (async () => {
    if (active >= 1) await new Promise((r) => queue.push(r))
    active++
    try { return await fn() } finally { active--; const n = queue.shift(); if (n) n() }
  })()
  inflight.set(key, p)
  try { return await p } finally { inflight.delete(key) }
}

function lzwDecode(minCode, data, pixelCount) {
  const clear = 1 << minCode, eoi = clear + 1
  let codeSize = minCode + 1, next = eoi + 1
  let dict = []
  const reset = () => { dict = []; for (let i = 0; i < clear; i++) dict[i] = [i]; codeSize = minCode + 1; next = eoi + 1 }
  reset()
  let bitPos = 0, prev = null, out = []
  const readCode = () => {
    let v = 0
    for (let i = 0; i < codeSize; i++) {
      const byte = data[(bitPos >> 3)]
      if (byte === undefined) return eoi
      v |= ((byte >> (bitPos & 7)) & 1) << i
      bitPos++
    }
    return v
  }
  while (out.length < pixelCount) {
    const code = readCode()
    if (code === clear) { reset(); prev = null; continue }
    if (code === eoi) break
    let entry
    if (code < next && dict[code]) entry = dict[code]
    else if (code === next && prev) entry = [...prev, prev[0]]
    else break
    for (const px of entry) out.push(px)
    if (prev) {
      if (next < 4096) { dict[next++] = [...prev, entry[0]]; if (next === (1 << codeSize) && codeSize < 12) codeSize++ }
    }
    prev = entry
  }
  return out
}

function parseColorTable(buf, pos, size) {
  const table = []
  for (let i = 0; i < size; i++) { table.push([buf[pos], buf[pos + 1], buf[pos + 2]]); pos += 3 }
  return { table, pos }
}

/** 解码 GIF（受限）；返回合成后的 RGBA 帧与延时。失败/超限返回 {ok:false, reason, frames?} 不抛出。 */
export function decodeGif(buffer, limits = {}) {
  const L = { ...LIMITS, ...limits }
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 13) return { ok: false, reason: 'too-short' }
    if (buffer.length > L.maxBytes) return { ok: false, reason: 'file-too-large', bytes: buffer.length }
    const sig = buffer.subarray(0, 6).toString('ascii')
    if (sig !== 'GIF87a' && sig !== 'GIF89a') return { ok: false, reason: 'not-gif' }
    let pos = 6
    const w = buffer.readUInt16LE(pos), h = buffer.readUInt16LE(pos + 2), packed = buffer[pos + 4]; pos += 7
    if (!w || !h || w * h > L.maxFramePixels) return { ok: false, reason: 'dimension-limit', width: w, height: h }
    let gct = null
    if (packed & 0x80) { const r = parseColorTable(buffer, pos, 1 << ((packed & 7) + 1)); gct = r.table; pos = r.pos }
    const bgIndex = buffer[pos - 1]
    let canvas = new Uint8ClampedArray(w * h * 4)
    const frames = []
    let totalPixels = 0, gce = null, stopped = false, truncated = false
    const readSubBlocks = () => {
      const chunks = []
      for (;;) {
        if (pos >= buffer.length) { truncated = true; break }
        const len = buffer[pos++]
        if (len === 0) break
        chunks.push(buffer.subarray(pos, pos + len)); pos += len
      }
      return chunks
    }
    while (pos < buffer.length && !stopped) {
      if (frames.length >= L.maxFrames) { truncated = true; break }
      const b = buffer[pos++]
      if (b === 0x3B) break
      if (b === 0x21) {
        const label = buffer[pos++]
        if (label === 0xF9) {
          const len = buffer[pos]; const flags = buffer[pos + 1]
          const delayMs = buffer.readUInt16LE(pos + 2) * 10
          const transIndex = buffer[pos + 4]
          gce = { delayMs, disposal: (flags >> 2) & 7, transparent: !!(flags & 1), transIndex }
        }
        const chunks = readSubBlocks()
        if (label === 0x21) void chunks
        continue
      }
      if (b !== 0x2C) { truncated = true; break }
      if (pos + 9 > buffer.length) { truncated = true; break }
      const left = buffer.readUInt16LE(pos), top = buffer.readUInt16LE(pos + 2), fw = buffer.readUInt16LE(pos + 4), fh = buffer.readUInt16LE(pos + 6), ipacked = buffer[pos + 8]; pos += 9
      if (!fw || !fh || fw * fh > L.maxFramePixels || totalPixels + fw * fh > L.maxTotalPixels) { truncated = true; break }
      let lct = null
      if (ipacked & 0x80) { const r = parseColorTable(buffer, pos, 1 << ((ipacked & 7) + 1)); lct = r.table; pos = r.pos }
      const minCode = buffer[pos++]
      const chunks = readSubBlocks()
      const data = Buffer.concat(chunks)
      const indices = lzwDecode(minCode, data, fw * fh)
      totalPixels += fw * fh
      const prevCanvas = (gce?.disposal === 3) ? new Uint8ClampedArray(canvas) : null
      const dispose = gce?.disposal ?? 0
      if (dispose === 2) { for (let y = top; y < Math.min(h, top + fh); y++) for (let x = left; x < Math.min(w, left + fw); x++) canvas.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 4) }
      const table = lct || gct
      for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
        const idx = indices[y * fw + x]
        if (idx === undefined) continue
        if (gce?.transparent && idx === gce.transIndex) continue
        const c = table?.[idx]; if (!c) continue
        const cx = left + x, cy = top + y
        if (cx >= w || cy >= h) continue
        const o = (cy * w + cx) * 4
        canvas[o] = c[0]; canvas[o + 1] = c[1]; canvas[o + 2] = c[2]; canvas[o + 3] = 255
      }
      frames.push({ index: frames.length, delayMs: gce?.delayMs ?? 100, disposal: dispose, width: fw, height: fh, left, top, rgba: Buffer.from(canvas) })
      if (dispose === 3 && prevCanvas) canvas = prevCanvas
      gce = null
    }
    if (!frames.length) return { ok: false, reason: 'no-frames' }
    return { ok: true, width: w, height: h, frames, totalPixels, truncated, animated: frames.length > 1 }
  } catch (e) {
    return { ok: false, reason: 'decode-error:' + String(e?.message || e).slice(0, 80) }
  }
}

function frameDiff(a, b, w, h) {
  const total = a.length / 4
  const step = Math.max(1, Math.floor(total / 4096))
  let diff = 0, n = 0
  for (let i = 0; i < total; i += step) {
    const o = i * 4
    if (Math.abs(a[o] - b[o]) + Math.abs(a[o + 1] - b[o + 1]) + Math.abs(a[o + 2] - b[o + 2]) > 24) diff++
    n++
  }
  return n ? diff / n : 0
}

/** 选代表帧：首帧、关键变化帧、末帧按时序排列，去重相同视觉帧但保留累计时间；3–8 帧（短动画按实际帧数）。 */
export function selectFrames(decoded, { maxSelect = 8, minSelect = 3 } = {}) {
  const frames = decoded.frames
  const w = decoded.width, h = decoded.height
  const scored = frames.map((f, i) => {
    const prev = i === 0 ? new Uint8ClampedArray(f.rgba.length) : frames[i - 1].rgba
    return { i, diff: i === 0 ? 1 : frameDiff(prev, f.rgba, w, h) }
  })
  if (frames.length <= maxSelect) {
    let t = 0
    return frames.map((f) => { const o = { index: f.index, atMs: t, delayMs: f.delayMs, diff: scored[f.index].diff, rgba: f.rgba }; t += f.delayMs; return o })
  }
  const keep = new Set([0, frames.length - 1])
  const candidates = scored.slice(1, -1).sort((a, b) => b.diff - a.diff).filter((c) => c.diff > 0.001)
  for (const c of candidates) { if (keep.size >= maxSelect) break; keep.add(c.i) }
  if (keep.size < minSelect) for (let i = 1; keep.size < minSelect && i < frames.length - 1; i++) keep.add(i)
  const ordered = [...keep].sort((a, b) => a - b)
  let t = 0; const times = []
  for (let i = 0; i < frames.length; i++) { times[i] = t; t += frames[i].delayMs }
  return ordered.map((i) => ({ index: i, atMs: times[i], delayMs: frames[i].delayMs, diff: scored[i].diff, rgba: frames[i].rgba }))
}

export function framesToPng(frames, width, height) {
  return frames.map((f) => { const png = new PNG({ width, height }); png.data = Buffer.from(f.rgba); return PNG.sync.write(png) })
}

/** 完整内容摘要缓存键：部署|账号|访问域|文件完整sha256|抽帧计划|模型版本；绝不按首帧感知哈希合并。 */
export function animatedCacheKey({ deployment, account, scope = 'normal', fileHash, plan = 'default', modelVersion = 'v1' }) {
  return createHash('sha256').update([deployment || '', account || '', scope, fileHash, plan, modelVersion].join('|')).digest('hex')
}

/**
 * 分析动态媒体：仅有原动画才做时序描述；只有封面/QQ ID 明确标记 previewOnly。
 * describe: 可选注入的视觉/模型函数 ({framesPng, meta}) => {description, actions, texts, confidence, evidence}；未注入/故障时降级但不编造动作。
 * cacheDir 必须由调用方按访问域传入（隔离媒体单独临时目录/专用缓存，不进普通表情库/视觉缓存）。
 */
export async function analyzeAnimatedMedia({ buffer, deployment, account, scope = 'normal', cacheDir, describe, modelVersion = 'v1', timeoutMs = 8000, limits = {}, kindHint = 'gif' }) {
  const fileHash = createHash('sha256').update(buffer || Buffer.alloc(0)).digest('hex')
  const key = animatedCacheKey({ deployment, account, scope, fileHash, modelVersion })
  if (!buffer || !buffer.length) return { ok: false, previewOnly: true, reason: 'empty', fileHash }
  if (kindHint && !/^gif$/i.test(kindHint) && buffer.subarray(0, 6).toString('ascii') !== 'GIF89a' && buffer.subarray(0, 6).toString('ascii') !== 'GIF87a') return { ok: false, previewOnly: true, reason: 'decoder-unavailable:' + kindHint, fileHash }
  return withSingleFlight(key, async () => {
    if (cacheDir) {
      const cj = join(cacheDir, key + '.json')
      if (existsSync(cj)) { try { const hit = JSON.parse(readFileSync(cj, 'utf8')); if (hit && hit.visionPending !== true) return { ...hit, cached: true } } catch {} }
    }
    const decoded = decodeGif(buffer, limits)
    if (!decoded.ok) return { ok: false, previewOnly: true, reason: decoded.reason, fileHash }
    if (decoded.frames.length === 1) {
      const single = { ok: true, animated: false, previewOnly: false, fileHash, frameCount: 1, selected: 1, description: '单帧 GIF（静态）', actions: [], texts: [], confidence: 0.5, evidence: ['single-frame'] }
      if (cacheDir) { mkdirSync(cacheDir, { recursive: true }); const t = join(cacheDir, key + '.json.tmp'); writeFileSync(t, JSON.stringify(single)); renameSync(t, join(cacheDir, key + '.json')) }
      return single
    }
    const picked = selectFrames(decoded, { maxSelect: limits.maxSelect || LIMITS.maxSelect })
    const meta = { width: decoded.width, height: decoded.height, totalFrames: decoded.frames.length, truncated: decoded.truncated, selected: picked.map((f) => ({ order: picked.indexOf(f) + 1, frameIndex: f.index, atMs: f.atMs, delayMs: f.delayMs, diff: Number(f.diff.toFixed(4)) })), timelineMs: picked.map((f) => f.atMs) }
    let description = null, error = ''
    if (typeof describe === 'function') {
      const pngs = framesToPng(picked, decoded.width, decoded.height)
      try {
        const r = await Promise.race([describe({ framesPng: pngs, meta }), new Promise((_, rej) => setTimeout(() => rej(Error('vision-timeout')), timeoutMs))])
        if (r && typeof r === 'object') description = r
      } catch (e) { error = String(e?.message || e).slice(0, 100) }
    }
    const out = {
      ok: true, animated: true, previewOnly: false, fileHash, frameCount: decoded.frames.length, truncated: decoded.truncated,
      selected: picked.length, meta,
      description: description?.description || '已完成时序取帧，等待视觉模型描述动作与文字变化',
      actions: Array.isArray(description?.actions) ? description.actions : [],
      texts: Array.isArray(description?.texts) ? description.texts : [],
      confidence: typeof description?.confidence === 'number' ? description.confidence : null,
      evidence: Array.isArray(description?.evidence) ? description.evidence : ['frames'],
      visionPending: !description, error: error || undefined,
    }
    // 未完成视觉理解的结果不落缓存：模型不可用/超时/未注入时下次可重试，不能被 pending 缓存遮蔽
    if (cacheDir && !out.visionPending) { mkdirSync(cacheDir, { recursive: true }); const t = join(cacheDir, key + '.json.tmp'); writeFileSync(t, JSON.stringify(out)); renameSync(t, join(cacheDir, key + '.json')) }
    return out
  })
}

/** QQ 表情分类：只有平台 faceId/名称或静态封面时，只输出已核验名称与来源，明确不推断动画动作。 */
export function describeQqFace({ faceId, name, knownNames = {}, hasOriginalAnimation = false }) {
  const id = String(faceId ?? '')
  const resolved = (typeof name === 'string' && name.trim()) ? name.trim() : (knownNames[id] || '')
  if (!resolved) return { kind: 'qq-face', faceId: id, name: '未知 QQ 表情', verified: false, previewOnly: true, canDescribeMotion: false, note: '未核验的 QQ 表情 ID，不推测动画动作' }
  if (!hasOriginalAnimation) return { kind: 'qq-face', faceId: id, name: resolved, verified: true, previewOnly: true, canDescribeMotion: false, note: '仅平台名称/静态预览，不推测后续动作' }
  return { kind: 'qq-face', faceId: id, name: resolved, verified: true, previewOnly: false, canDescribeMotion: true, note: '已取得原始动画，按时序分析' }
}

export function cleanupTempDir(dir) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
export function listCacheFiles(cacheDir) { try { return readdirSync(cacheDir).map((f) => ({ name: f, bytes: statSync(join(cacheDir, f)).size })) } catch { return [] } }
