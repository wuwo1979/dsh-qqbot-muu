// 第四阶段：动态表情时序理解隔离回归（合成 GIF，不访问真实 QQ / 网络 / 视觉 API）
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const am = await import(pathToFileURL(join(repo, 'dist/features/animated-media.js')).href)

function lzwBits(pixels) {
  // 固定 3-bit 码流：每个像素前发 clear(4)，末尾 eoi(5)，码表每步重置（合法 GIF，无需增长码表）
  let bit = 0; const bytes = []
  const put = (code, bits = 3) => { for (let i = 0; i < bits; i++) { const b = (code >> i) & 1; if ((bit & 7) === 0) bytes.push(0); if (b) bytes[bytes.length - 1] |= 1 << (bit & 7); bit++ } }
  for (const px of pixels) { put(4); put(px & 3) }
  put(5)
  return Buffer.from(bytes)
}
function makeGif(w, h, frames, { delays = 80 } = {}) {
  const parts = []
  parts.push(Buffer.from('GIF89a', 'ascii'))
  const lsd = Buffer.alloc(7); lsd.writeUInt16LE(w, 0); lsd.writeUInt16LE(h, 2); lsd[4] = 0x80 | 0x01; lsd[5] = 0; lsd[6] = 0; parts.push(lsd)
  parts.push(Buffer.from([0, 0, 0, 255, 255, 255, 220, 40, 40, 60, 120, 220])) // 4 色 GCT
  parts.push(Buffer.from([0x21, 0xFF, 0x0B, ...Buffer.from('NETSCAPE2.0'), 0x03, 0x01, 0x00, 0x00, 0x00]))
  frames.forEach((pixels, i) => {
    const delay = Array.isArray(delays) ? delays[i] : delays
    parts.push(Buffer.from([0x21, 0xF9, 0x04, 0x04, delay & 0xff, (delay >> 8) & 0xff, 0x00, 0x00]))
    const desc = Buffer.alloc(10); desc[0] = 0x2C; desc.writeUInt16LE(w, 5); desc.writeUInt16LE(h, 7); desc[9] = 0; parts.push(desc)
    parts.push(Buffer.from([2]))
    const data = lzwBits(pixels)
    for (let p = 0; p < data.length; p += 255) { const c = data.subarray(p, p + 255); parts.push(Buffer.from([c.length]), c) }
    parts.push(Buffer.from([0]))
  })
  parts.push(Buffer.from([0x3B]))
  return Buffer.concat(parts)
}
const blank = (w, h) => new Array(w * h).fill(1)
const dot = (w, h, x, y) => { const a = blank(w, h); a[y * w + x] = 2; return a }
const W = 12, H = 12
// A1: 首帧完全相同，后续一个点头（上下移动）一个摇头（左右移动）
const first = dot(W, H, 5, 5)
const nodFrames = [first, dot(W, H, 5, 7), dot(W, H, 5, 5), dot(W, H, 5, 3)]
const shakeFrames = [first, dot(W, H, 7, 5), dot(W, H, 5, 5), dot(W, H, 3, 5)]
const nod = makeGif(W, H, nodFrames, { delays: [100, 100, 100, 200] })
const shake = makeGif(W, H, shakeFrames, { delays: [100, 100, 100, 200] })
const single = makeGif(W, H, [first], { delays: 100 })
const tmp = mkdtempSync(join(tmpdir(), 'stage4-anim-')); const cacheDir = join(tmp, 'cache')
try {
  const dNod = am.decodeGif(nod), dShake = am.decodeGif(shake)
  assert.equal(dNod.ok, true); assert.equal(dNod.frames.length, 4); assert.equal(dShake.frames.length, 4)
  assert.equal(am.decodeGif(single).frames.length, 1)
  const pNod = am.selectFrames(dNod), pShake = am.selectFrames(dShake)
  assert.ok(pNod.length >= 3 && pNod.length <= 8, '代表帧 3–8'); assert.ok(pShake.length >= 3 && pShake.length <= 8)
  assert.deepEqual(pNod.map((f) => f.index), pNod.map((f) => f.index).slice().sort((a, b) => a - b), '保持顺序')
  assert.equal(pNod[0].atMs, 0); assert.ok(pNod[pNod.length - 1].atMs > 0, '保留累计时间信息')
  // 两段动画首帧相同但后续不同：缓存键与选帧序列必须不同
  const k1 = am.animatedCacheKey({ deployment: 'muu', account: 'acc', scope: 'normal', fileHash: createHash('sha256').update(nod).digest('hex') })
  const k2 = am.animatedCacheKey({ deployment: 'muu', account: 'acc', scope: 'normal', fileHash: createHash('sha256').update(shake).digest('hex') })
  assert.notEqual(k1, k2, '不同完整文件摘要不得共用缓存')
  const sig = (p) => createHash('sha256').update(Buffer.concat(p.map((f) => f.rgba))).digest('hex')
  assert.notEqual(sig(pNod), sig(pShake), '首帧相同后续点头/摇头必须产生不同代表帧序列')
  // 反转帧序：代表帧序列相应不同
  const revNod = makeGif(W, H, [...nodFrames].reverse(), { delays: [200, 100, 100, 100] })
  const pRev = am.selectFrames(am.decodeGif(revNod))
  assert.notEqual(sig(pNod), sig(pRev), '反转帧序的描述输入相应变化')
  // 缓存与单并发/超时降级
  const describe = async ({ framesPng, meta }) => ({ description: '共' + meta.selected.length + '帧:' + createHash('sha256').update(Buffer.concat(framesPng)).digest('hex').slice(0, 8), actions: ['frame1-start', 'frame2-move'], texts: [], confidence: 0.7, evidence: ['synthetic'] })
  const a1 = await am.analyzeAnimatedMedia({ buffer: nod, deployment: 'muu', account: 'acc', cacheDir, describe })
  assert.equal(a1.ok, true); assert.equal(a1.animated, true); assert.equal(a1.selected, pNod.length); assert.equal(a1.visionPending, false)
  const a2 = await am.analyzeAnimatedMedia({ buffer: nod, deployment: 'muu', account: 'acc', cacheDir, describe })
  assert.equal(a2.cached, true, '相同完整文件摘要命中缓存，不重复调用视觉模型')
  const a3 = await am.analyzeAnimatedMedia({ buffer: shake, deployment: 'muu', account: 'acc', cacheDir, describe })
  assert.notEqual(a3.description, a1.description)
  const a4 = await am.analyzeAnimatedMedia({ buffer: nod, deployment: 'muu', account: 'other', cacheDir, describe })
  assert.notEqual(a4.cached, true, '跨账号缓存隔离')
  const tmpDir = join(tmp, 'quarantine-cache')
  const a5 = await am.analyzeAnimatedMedia({ buffer: nod, deployment: 'muu', account: 'acc', scope: 'quarantine', cacheDir: tmpDir, describe })
  assert.equal(a5.ok, true); assert.equal(existsSync(join(tmpDir, am.animatedCacheKey({ deployment: 'muu', account: 'acc', scope: 'quarantine', fileHash: createHash('sha256').update(nod).digest('hex') }) + '.json')), true)
  // 单帧 GIF
  const sg = await am.analyzeAnimatedMedia({ buffer: single, deployment: 'muu', account: 'acc', describe })
  assert.equal(sg.animated, false); assert.equal(sg.frameCount, 1)
  // 超时/视觉模型失败：不编造动作，不重复回复由缓存+上层保证
  const slow = await am.analyzeAnimatedMedia({ buffer: shake, deployment: 'muu', account: 'timeout-acc', cacheDir: join(tmp, 'timeout'), describe: () => new Promise((r) => setTimeout(() => r({ description: 'late' }), 500)), timeoutMs: 80 })
  assert.equal(slow.ok, true); assert.equal(slow.visionPending, true); assert.match(String(slow.error), /vision-timeout/)
  // 资源限制降级
  assert.equal(am.decodeGif(nod, { maxBytes: 10 }).reason, 'file-too-large')
  const trunc = am.decodeGif(nod, { maxFrames: 2 }); assert.equal(trunc.truncated, true); assert.equal(trunc.frames.length, 2)
  // 非 GIF / 仅 QQ ID / 未知 ID
  const webp = await am.analyzeAnimatedMedia({ buffer: Buffer.from('RIFFxxxxWEBP'), deployment: 'muu', account: 'acc', kindHint: 'webp' })
  assert.equal(webp.ok, false); assert.equal(webp.previewOnly, true); assert.match(webp.reason, /decoder-unavailable/)
  const face = am.describeQqFace({ faceId: '14', name: '微笑' })
  assert.equal(face.previewOnly, true); assert.equal(face.canDescribeMotion, false); assert.equal(face.name, '微笑')
  const unknown = am.describeQqFace({ faceId: '99999' })
  assert.equal(unknown.name, '未知 QQ 表情'); assert.equal(unknown.verified, false); assert.equal(unknown.canDescribeMotion, false)
  const animated = am.describeQqFace({ faceId: '14', name: '微笑', hasOriginalAnimation: true })
  assert.equal(animated.canDescribeMotion, true)
  console.log('PASS A1 same-first-frame nod/shake distinct selected frames and cache; reverse order differs; cache by full digest + account/scope; timeout/limits/QQ-ID degrade without fabricating motion')
} finally { try { rmSync(tmp, { recursive: true, force: true }) } catch {} }
console.log('ALL ANIMATED-MEDIA STAGE4 TESTS PASSED')
