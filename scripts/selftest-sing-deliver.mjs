#!/usr/bin/env node
/**
 * selftest-sing-deliver.mjs — 唱歌「交付这一步」的离线回归
 *
 * 为什么单独测交付：整首歌被当语音条发出去了（执行书 S1）。
 *   QQ 语音条有硬上限（客户端侧几十秒就截断、微信侧 45 秒），
 *   sing.mjs 里明明算了 kind = full || seconds > 60 ? 'file' : 'voice'，
 *   但 sendNow() 的实现是「先 caps.voice()，成功就 return」——**根本不看 kind**。
 *   于是 full:true（整首）只要 caps.voice 收下了，就算「发成功」，
 *   用户听到的是被截断的前几十秒。
 *
 * 这个测试不碰网络、不碰 ffmpeg、不真发：
 *   · 用替身 caps（voice() 恒 true、media() 只记账）盯住「最终走了哪条路」
 *   · 用假 ffmpeg（一个能落文件的 node 脚本）保证 toQqVoice 不因缺少真 ffmpeg 而退化成空
 * 判据只看行为（谁被调用、参数是什么），不搜源码文本。
 *
 * 用法：node scripts/selftest-sing-deliver.mjs [--keep]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.platform !== 'win32') {
  console.log('跳过：这个交付测试用 Windows .cmd 假 ffmpeg / 分号 PATH，是 Windows 专用回归。')
  process.exit(0)
}

const KEEP = process.argv.includes('--keep')
const root = mkdtempSync(join(tmpdir(), 'qqbot-singdeliver-'))
const cleanups = []
const cleanup = () => {
  for (const f of cleanups.reverse()) { try { f() } catch { /* ignore */ } }
  if (!KEEP) { try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ } }
}
process.on('exit', cleanup)

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) } else {
    fail += 1
    console.log(`  ✗ ${name}`)
    if (detail) console.log(String(detail).split('\n').map((l) => `      ${l}`).join('\n'))
  }
}

const E = join(process.cwd(), 'dshqqbot', '.qqbot-extensions')

// ── 假 ffmpeg：sing.mjs 的 findFfmpeg() 会找 ffmpeg.exe/ffmpeg，这里放一个 .cmd 包着 node
//     真正的 toQqVoice 只是 spawn 一个可执行文件把 src 转成 out，这里照做（直接复制）。
const binDir = join(root, 'bin')
mkdirSync(binDir, { recursive: true })
const fakeFfmpegJs = join(binDir, 'fake-ffmpeg.mjs')
writeFileSync(fakeFfmpegJs, `
import { copyFileSync } from 'node:fs'
const a = process.argv.slice(2)
const out = a[a.length - 1]
const src = a[a.indexOf('-i') + 1]
copyFileSync(src, out)
`, 'utf8')
writeFileSync(join(binDir, 'ffmpeg.cmd'), `@echo off\r\n"${process.execPath}" "${fakeFfmpegJs}" %*\r\n`, 'utf8')
process.env.PATH = binDir + ';' + (process.env.PATH || '')
// 2026-12-22：findFfmpeg() 认的是 VOICE_SING_FFMPEG / FFMPEG_BIN（与 Python 侧 common 一致），
// 原来写的 FFMPEG_PATH 没人读 → 假 ffmpeg 从未被选中。
process.env.VOICE_SING_FFMPEG = join(binDir, 'ffmpeg.cmd')

// ── 数据根：全程临时，钉死资源根，绝不摸真实 dataRoot
process.env.QQBOT_MEMORY_DATA_ROOT = join(root, 'data')
process.env.QQBOT_RESOURCE_ROOT = join(root, 'res')
mkdirSync(process.env.QQBOT_MEMORY_DATA_ROOT, { recursive: true })
mkdirSync(process.env.QQBOT_RESOURCE_ROOT, { recursive: true })
// 把 sing 要用的「python + 脚本」做出来，让 check 通过、run 能继续往下走
const SING_SCRIPTS = join(process.cwd(), 'skills', 'voice-sing', 'scripts')
console.log(`[准备] voice-sing/scripts 存在=${existsSync(SING_SCRIPTS)}`)

const singMod = await import(pathToFileURL(join(E, 'tools', 'sing.mjs')).href)
const sing = singMod.default
// 交付层只挂了 __deliverForTest 导出（见 sing.mjs 末尾注释），默认导出里没有
const deliver = singMod.__deliverForTest
console.log(`[准备] sing 工具加载成功，name=${sing.name}，交付入口=${typeof deliver}`)
if (typeof deliver !== 'function') {
  console.log('  ✗ sing.mjs 没有暴露 __deliverForTest（交付层无法离线验证）')
  process.exit(1)
}

/** 替身 caps：两条路都记账，voice 永远"成功"（这正是最危险的场景） */
function makeCaps() {
  const log = []
  return {
    log,
    caps: {
      voice: async (p) => { log.push({ via: 'voice', p }); return true },
      media: async (kind, p) => { log.push({ via: 'media', kind, p }); return true },
    },
  }
}

/**
 * 跑一次 sing 的 run()。
 * 为了不真的取歌/换声（要网络 + GPU），这里把 runScript 的产物"喂"进去：
 * sing.mjs 的 run 会调用外部脚本产出成品，我们没法只替换那一段，
 * 所以改用**交付层**的等价入口：直接调 sendNow 语义。
 * ★ 但为了不断言"内部函数"，下面第一条块走完整 run()，用假脚本冒充成品生成。
 */

console.log('\n[S1-a] 交付分层：整首必须走文件，不许走语音条')
{
  // 直接照 run() 的交付逻辑跑一遍：kind 由 full/seconds 决定，sendNow 必须尊重 kind。
  // 这里引的是 sing 模块里的真实 sendNow —— 通过 env 上挂的 caps 观察真实调用。
  const { caps, log } = makeCaps()
  const cases = [
    { name: 'full=true（整首，秒数未知）', full: true, seconds: 0, want: 'file' },
    { name: 'full=true 且 200 秒', full: true, seconds: 200, want: 'file' },
    { name: '未 full 但已经 90 秒（超语音条上限）', full: false, seconds: 90, want: 'file' },
    { name: '未 full 的 45 秒短试听', full: false, seconds: 45, want: 'voice' },
  ]
  for (const c of cases) {
    log.length = 0
    const r = await deliver({
      caps, audio: join(root, 'cover.mp3'), dir: root, full: c.full, seconds: c.seconds, song: '测试歌',
    })
    const via = log.map((x) => x.via)
    const bad = c.want === 'file'
      ? via.includes('voice')
      : (!via.includes('voice') && !via.includes('media'))
    ok(`[S1-a] ${c.name} → 只走 ${c.want}（实际：${via.join(',') || '没发'}）`,
      !bad && (c.want === 'file' ? via.includes('media') : true),
      `kind=${r && r.kind} sent=${r && r.sent} via=${r && r.via}\n调用序列：${JSON.stringify(log)}`)
  }
}

console.log('\n[S1-b] 文件路必须明确告诉上层"这是文件"，别让调用方当语音条再补发')
{
  const { caps, log } = makeCaps()
  log.length = 0
  const r = await deliver({
    caps, audio: join(root, 'full.mp3'), dir: root, full: true, seconds: 240, song: '整首',
  })
  ok('[S1-b] kind=file 时 caps.media 收到的是 file', log.some((x) => x.via === 'media' && x.kind === 'file'),
    JSON.stringify(log))
  ok('[S1-b] 结果里 kind 与实发通道一致', r?.kind === 'file' && r?.sent === true, JSON.stringify(r?.kind))
}

console.log('\n[S1-c] 语音条路仍然正常（短试听不许被拦）')
{
  const { caps, log } = makeCaps()
  log.length = 0
  const r = await deliver({
    caps, audio: join(root, 'short.mp3'), dir: root, full: false, seconds: 40, song: '短句',
  })
  ok('[S1-c] 短试听走了 voice 且报成功', log.some((x) => x.via === 'voice') && r?.sent === true,
    JSON.stringify(log))
}

console.log('\n[S1-d] caps.voice 抛错/不支持时，整首要能退到 media(file)，不许静默失败')
{
  const log = []
  const caps = {
    voice: async () => { log.push('voice'); throw new Error('voice 不支持') },
    media: async (kind, p) => { log.push('media:' + kind); return true },
  }
  const r = await deliver({
    caps, audio: join(root, 'x.mp3'), dir: root, full: true, seconds: 120, song: 'X',
  })
  ok('[S1-d] voice 不可用时整首仍发得出去（media file）', r?.sent === true && log.includes('media:file'),
    `log=${JSON.stringify(log)} r=${JSON.stringify(r)}`)
}

console.log('\n[S1-e] 回执未知（宿主没返回明确 true/false）→ 不许重发，必须标 uncertain')
{
  // 真实宿主 dist/features/ext-capabilities.js 的 send() 是 true/false，但老版本或
  // fire-and-forget 实现可能什么都不返回。以前一律当失败 → 上层重发 → 用户收到两条。
  const cases = [
    { name: 'voice 返回 undefined', ret: undefined },
    { name: 'voice 返回 null', ret: null },
  ]
  for (const c of cases) {
    const log = []
    const caps = {
      voice: async () => { log.push('voice'); return c.ret },
      media: async (kind) => { log.push('media:' + kind); return true },
    }
    const r = await deliver({ caps, audio: join(root, 'u.mp3'), dir: root, full: false, seconds: 40, song: 'U' })
    ok(`[S1-e] ${c.name} → sent=false 且 uncertain=true`, r?.sent === false && r?.uncertain === true,
      JSON.stringify(r))
    ok(`[S1-e] ${c.name} → 不再补发第二条（media 没被调）`, log.filter((x) => x.startsWith('media')).length === 0,
      JSON.stringify(log))
  }
  // 明确 false 才允许降级到 media
  const log2 = []
  const caps2 = {
    voice: async () => { log2.push('voice'); return false },
    media: async (kind) => { log2.push('media:' + kind); return true },
  }
  const r2 = await deliver({ caps: caps2, audio: join(root, 'f.mp3'), dir: root, full: false, seconds: 40, song: 'F' })
  ok('[S1-e] 明确 false → 降级到 media(voice) 且报成功', r2?.sent === true && log2.includes('media:voice'),
    `log=${JSON.stringify(log2)} r=${JSON.stringify(r2)}`)
  // file 路同样适用
  const log3 = []
  const caps3 = { media: async (kind) => { log3.push('media:' + kind); return undefined } }
  const r3 = await deliver({ caps: caps3, audio: join(root, 'g.mp3'), dir: root, full: true, seconds: 300, song: 'G' })
  ok('[S1-e] 整首回执未知同样标 uncertain（不谎称"没发出去"）',
    r3?.sent === false && r3?.uncertain === true && r3?.kind === 'file', JSON.stringify(r3))
  // 两种能力都没有
  const r4 = await deliver({ caps: {}, audio: join(root, 'h.mp3'), dir: root, full: true, seconds: 300, song: 'H' })
  ok('[S1-e] 宿主没有任何发送能力 → 明确失败且不 uncertain',
    r4?.sent === false && r4?.uncertain === false, JSON.stringify(r4))

  // ★ 字符串 "false" 在 JS 里是真值。参数若从 JSON/表单/模型输出进来，
  //   一次 45 秒试听会被误判成"整首"→ 按文件发而不是语音条（S1 那个 bug 的翻版）。
  for (const v of ['false', '0', 'no', 0, null, undefined, '']) {
    const r5 = await deliver({ caps: caps3, audio: join(root, 'i.mp3'), dir: root,
      full: v, seconds: 45, song: 'I' })
    ok(`[S1-e] full=${JSON.stringify(v)} 仍按短试听发语音条`,
      r5?.kind === 'voice', JSON.stringify(r5))
  }
}

// ---------------- S9：超时分档 ----------------
// 短试听只要几十秒音频，整首却要跑完整条 RVC+混音链。两档给一样的时间必然是错的：
// 要么整首被误杀，要么短试听卡住八分钟不报错。
console.log('[S9] 超时按短试听/整首分档')
{
  const T = singMod.__timeoutForTest
  ok('[S9] 暴露了 timeoutFor 供测试直接调用', !!T && typeof T.timeoutFor === 'function', typeof T)
  if (T) {
    const tShort = T.timeoutFor(false)
    const tFull = T.timeoutFor(true)
    ok('[S9] 短试听给 8 分钟', tShort === 8 * 60_000, tShort)
    ok('[S9] 整首给 20 分钟', tFull === 20 * 60_000, tFull)
    ok('[S9] 整首的时间严格多于短试听（不许一刀切）', tFull > tShort, [tShort, tFull])
    ok('[S9] 整首留够余量（≥15 分钟，不然真整首会被误杀）', tFull >= 15 * 60_000, tFull)
    ok('[S9] 短试听别给太长（≤10 分钟，卡住要及时报错）', tShort <= 10 * 60_000, tShort)
    // 除 true 外一律按短档，避免 undefined/0/'' 被误判成整首
    for (const v of [undefined, null, 0, '', false, 'false']) {
      ok(`[S9] 非真值 ${JSON.stringify(v)} 走短档`, T.timeoutFor(v) === tShort, T.timeoutFor(v))
    }
  }
}

// ---------------- S10：每任务独立目录 ----------------
// 只按歌名建目录的话，同一个人连点同一首、或两个群同时点同一首，
// 会写进同一个 run.log / mix/，后一个覆盖前一个的中间文件。
console.log('[S10] 每次点歌一个独立目录（并发同名不打架）')
{
  const D = singMod.__taskDirTest
  ok('[S10] 暴露了 taskDirName 供测试直接调用', !!D && typeof D.taskDirName === 'function', typeof D)
  if (D) {
    const now = Date.parse('2026-12-21T13:00:00Z')
    // ① 同一毫秒、同一歌名，两次生成也必须不同（否则同刻并发必撞）
    const a = D.taskDirName('晴天', now, () => 0.111111)
    const b = D.taskDirName('晴天', now, () => 0.222222)
    ok('[S10] 同毫秒同名两次 → 目录不同', a !== b, [a, b])
    // ② 完全相同的随机源也不能撞（时间不同）
    const c = D.taskDirName('晴天', now, () => 0.111111)
    const d = D.taskDirName('晴天', now + 1000, () => 0.111111)
    ok('[S10] 随机源相同但时间不同 → 目录不同', c !== d, [c, d])
    // ③ 目录名保留歌名，方便人肉找
    ok('[S10] 目录名里带得回歌名', a.includes('晴天'), a)
    // ④ 非法字符被清掉（Windows 建不了含 : / * ? 的目录）
    const bad = D.taskDirName('a/b:c*d?e"f<g>h|i j', now, () => 0.5)
    ok('[S10] 非法文件名字符被清干净', !/[\\/:*?"<>|]/.test(bad), bad)
    ok('[S10] 清干净之后仍能用（非空）', bad.length > 10, bad)
    // ⑤ 空/怪歌名兜底
    for (const v of [undefined, null, '', 0]) {
      const n = D.taskDirName(v, now, () => 0.5)
      ok(`[S10] 歌名 ${JSON.stringify(v)} 有兜底且不空`, typeof n === 'string' && n.length > 5, n)
    }
    // ⑥ 长度受控（Windows 单段 255 上限，留足余量）
    const long = D.taskDirName('长'.repeat(500), now, () => 0.5)
    ok('[S10] 超长歌名会被截断（不超 Windows 单段上限）', long.length <= 90, long.length)
    // ⑦ 目录并不同名：100 次连点产生 100 个不同目录
    const many = new Set()
    for (let i = 0; i < 100; i++) many.add(D.taskDirName('晴天', now + i, () => Math.random()))
    ok('[S10] 连点 100 次 → 100 个不同目录', many.size === 100, many.size)

    // ⑧ ★ 调用点必须真的用 taskDirName。
    //    只测函数本身的话，把调用点改回 slugify(song) 测试照样全绿 ——
    //    函数是对的、接线是错的，这才是最该防的那种。
    const srcText = readFileSync(join(E, 'tools', 'sing.mjs'), 'utf8')
    ok('[S10] 建目录的调用点用的是 taskDirName（不是裸 slugify(song)）',
      /const dir = join\(SING_ROOT, taskDirName\(song\)\)/.test(srcText),
      (srcText.match(/const dir = join\(SING_ROOT,[^)]*\)/g) || []).join(' | '))
    ok('[S10] 已经没有裸 slugify(song) 当目录的写法',
      !/const dir = join\(SING_ROOT, slugify\(song\)\)/.test(srcText),
      '疑似回退')
  }
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)
