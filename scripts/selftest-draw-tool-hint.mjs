#!/usr/bin/env node
/**
 * 离线回归：选 Krea2 但权重没装时，**主人实际看到的话**对不对
 *
 * 为什么单独有这个文件：
 *   draw-core 里 verifyKrea2 算好了「缺哪个文件、该放哪个目录、yaml 要改哪行」，
 *   但如果 tools/draw.mjs 的失败分支把它盖成一句通用的「模型目录不对？」，
 *   那所有努力在主人口中等于是零 —— 这才是真实故障的最后一厘米。
 *   同理，submitted 必须诚实：没提交就说没提交，别让人以为白跑了一趟 GPU。
 *
 * 走**真实工具入口**（tools/draw.mjs 的 run），只把网络换成替身：
 *   替身 ComfyUI 只装 flux 权重，一份 krea2 都没有 → 提交前就该被拦下。
 *
 * 用法：node scripts/selftest-draw-tool-hint.mjs   （全绿 exit 0）
 */
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const E = join(REPO, 'dshqqbot', '.qqbot-extensions')

let pass = 0
let fail = 0
const ok = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${d ? `\n      ${d}` : ''}`) }
}

const root = mkdtempSync(join(tmpdir(), 'drawhint-'))
const DATA = join(root, 'data')
mkdirSync(join(DATA, '.qqbot-extensions'), { recursive: true })
process.env.QQBOT_RESOURCE_ROOT = REPO
process.env.QQBOT_MEMORY_DATA_ROOT = DATA

// 替身 ComfyUI：只装 flux 系权重（krea2 四件套一个都没有）
const combo = (a) => [a, {}]
const fluxOnly = {
  UNETLoader: { input: { required: { unet_name: combo(['flux1-schnell-Q6_K.gguf']) } } },
  CLIPLoader: { input: { required: { clip_name: combo(['clip_l.safetensors']), type: combo(['flux']) } } },
  VAELoader: { input: { required: { vae_name: combo(['ae.safetensors']) } } },
  CLIPTextEncode: { input: { required: {} } },
  EmptySD3LatentImage: { input: { required: {} } },
  KSampler: { input: { required: {} } },
  VAEDecode: { input: { required: {} } },
  SaveImage: { input: { required: {} } },
}
const calls = []
const jr = (s, o) => ({
  ok: s < 400, status: s, headers: { get: () => 'application/json' },
  json: async () => o, text: async () => JSON.stringify(o), arrayBuffer: async () => Buffer.alloc(0),
})
globalThis.fetch = async (url) => {
  const u = String(url)
  calls.push(u)
  const { port, pathname } = new URL(u)
  if (port === '8199') {
    return pathname.includes('acquire')
      ? jr(200, { ok: true, token: 'T', job: { kind: 'image', mode: 'exclusive' }, plan: { ok: true } })
      : jr(200, { ok: true })
  }
  if (port === '8191') {
    if (pathname.startsWith('/object_info')) return jr(200, fluxOnly)
    if (pathname === '/system_stats') return jr(200, { devices: [{ vram_total: 1e10, vram_free: 1e10 }] })
    if (pathname === '/prompt') return jr(200, { prompt_id: 'P' })
    if (pathname.startsWith('/queue')) return jr(200, { queue_running: [], queue_pending: [] })
    if (pathname.startsWith('/history')) return jr(200, {})
    return jr(200, { ok: true })
  }
  return jr(200, { ok: true })
}

writeFileSync(join(DATA, '.qqbot-extensions', 'draw-config.json'), JSON.stringify({
  backend: 'comfyui',
  comfyArch: 'krea2',
  comfyUrl: 'http://127.0.0.1:8191',
  comfyUnet: 'krea2_turbo_fp8.safetensors',
  comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors',
  comfyVae: 'qwen_image_vae.safetensors',
  comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
  width: 512,
  height: 512,
  comfySteps: 4,
}, null, 2), 'utf8')

const mod = await import(pathToFileURL(join(E, 'tools', 'draw.mjs')).href)
const tool = mod.default || mod
const fn = tool.run || tool.execute || tool.handler || tool.call

console.log('\n[draw-tool] 缺组件时主人读到的是具体修复项，不是"模型目录不对？"')
{
  ok('找到工具入口', typeof fn === 'function', Object.keys(tool).join(','))
  if (typeof fn === 'function') {
    let r
    try {
      r = await fn({ prompt: 'a white cat', width: 512, height: 512, steps: 4, seed: 1 }, { sessionId: 'x', dataRoot: DATA })
    } catch (e) {
      r = { ok: false, error: 'threw: ' + (e && e.message) }
    }
    const hint = String((r && r.hint) || '')
    ok('结果是失败（不是"画好了"）', r && r.ok !== true, JSON.stringify(r).slice(0, 400))
    ok('hint 没被通用兜底话盖掉', !/模型目录不对|看一眼 python 那边/.test(hint), 'hint=' + hint)
    ok('hint 点名缺的具体文件', /krea2_turbo_fp8\.safetensors/.test(hint), 'hint=' + hint)
    ok('hint 说清该放哪个目录、并点出 yaml',
      /\.models\/krea2\//.test(hint) && /extra_model_paths\.yaml/.test(hint), 'hint=' + hint)
    ok('带上结构化 missing（面板/日志能直接用）', Array.isArray(r.missing) && r.missing.length > 0,
      JSON.stringify(r.missing || null))
    ok('诚实标记没有提交（别让人以为白跑了一趟 GPU）', r.submitted === false, 'submitted=' + r.submitted)
    ok('全程没有 POST /prompt', !calls.some((u) => /:8191\/prompt(\?|$)/.test(u)),
      calls.filter((u) => u.includes(':8191')).join(' | '))
    ok('被拦下也把算力名额还回去了',
      calls.some((u) => /:8199\/api\/job\/(release|done|finish)/.test(u)),
      calls.filter((u) => u.includes(':8199')).join(' | '))
  }
}

// ── [K4] "不确定提交没提交"必须原样穿到工具层 ─────────────────────────────
// 2026-12-21：工具的失败分支以前只透传 submitted === false，
// 把 submitted:'unknown' / uncertain:true 吞掉了。上层于是分不清
// 「ComfyUI 明确拒了，可以放心重试」和「可能已经在跑了，重试就出两张」。
// 这两件事必须能区分——不然一次超时重试就是两张图 + 两个算力名额。
//
// ★ 这里必须把档切到 flux：GET 到的替身只装了 flux 系权重，
//   krea2 档会在提交之前就被 verifyKrea2 拦下（那是上一段要验的东西），
//   根本走不到 /prompt，"提交超时"这条路径就成了没被执行的假断言。
let k4 = null
{
  const cfgFile = join(DATA, '.qqbot-extensions', 'draw-config.json')
  const saved = readFileSync(cfgFile, 'utf8') // 内存留底，结束原样写回
  writeFileSync(cfgFile, JSON.stringify({
    backend: 'comfyui',
    comfyArch: 'flux',
    activeProfile: 'flux-draft',
    comfyUrl: 'http://127.0.0.1:8191',
    comfyUnet: 'flux1-schnell-Q6_K.gguf',
    comfyClipL: 'clip_l.safetensors',
    comfyVae: 'ae.safetensors',
    width: 512,
    height: 512,
    comfySteps: 4,
    cfg: 1,
    profiles: { 'flux-draft': { width: 512, height: 512, steps: 4, comfyTwoPass: false } },
  }, null, 2), 'utf8')
  calls.length = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(String(url))
    if (pathname === '/prompt') {
      calls.push('HANG:/prompt')
      return new Promise((_res, rej) => {
        const boom = () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e) }
        if (init.signal && init.signal.aborted) boom()
        else if (init.signal) init.signal.addEventListener('abort', boom, { once: true })
      })
    }
    return realFetch(url, init)
  }
  try {
    k4 = await fn({ prompt: 'a cat', cfg: { comfySubmitTimeoutMs: 5000 } }, { sessionId: 's1', dataRoot: DATA })
  } catch (e) {
    k4 = { ok: false, error: 'threw: ' + (e instanceof Error ? e.message : String(e)) }
  } finally {
    globalThis.fetch = realFetch
    writeFileSync(cfgFile, saved, 'utf8')
  }
  ok('[K4] 前置：确实走到了 /prompt 那一步（不是被前面拦下）',
    calls.includes('HANG:/prompt'), calls.join(' | '))
  ok('[K4] 提交超时：工具层如实标记 submitted=unknown（不是 false）',
    k4 && k4.submitted === 'unknown', 'submitted=' + (k4 && k4.submitted) + ' / ' + JSON.stringify(k4).slice(0, 300))
  ok('[K4] 提交超时：工具层带上 uncertain 标记（提醒别直接重试）',
    !!(k4 && k4.uncertain === true), JSON.stringify(k4).slice(0, 300))
  ok('[K4] 提交超时：提示里让人先查队列再决定重试',
    !!(k4 && typeof k4.hint === 'string' && k4.hint.includes('队列')), 'hint=' + (k4 && k4.hint))
  ok('[K4] 提交超时：不谎称"已提交"也不谎称"没提交"',
    k4 && k4.submitted !== false && k4.submitted !== true, 'submitted=' + (k4 && k4.submitted))
}

rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
