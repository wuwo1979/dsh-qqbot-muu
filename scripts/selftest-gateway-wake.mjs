#!/usr/bin/env node
/**
 * 网关后端「唤醒路径」契约自检（Q4 结案防复发）
 *
 * 为什么要有这个文件：
 *   2026-12-19 一度判定「ollama 后端没配 wake_wait → 卸载后没有唤醒路径，只能重启后端」。
 *   实测证伪：ollama 直连 11434，是**请求即加载**（8.11 GB 的 muu-8b-v7 冷加载 8.0s，
 *   网关 timeout_s=180 余量 22 倍），而 wake_wait/wake_allow 是 **8080 代理**的授权机制。
 *   若后人「照着 Q4 的建议」给 ollama 补上 wake_wait，会制造一个看起来修好了、
 *   其实什么都没修的假修复。这个自检就是拦住那种改动。
 *
 * 只读配置 + 只算数，不起服务、不唤醒模型。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CFG = join(ROOT, 'services', 'gateway', 'config.json')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${detail !== undefined ? `  — ${detail}` : ''}`)
  }
}

console.log('=== 网关后端唤醒契约（Q4）===\n')

let cfg
try {
  cfg = JSON.parse(readFileSync(CFG, 'utf8'))
} catch (e) {
  console.log(`✗ 读不到 ${CFG}: ${e.message}`)
  process.exit(1)
}

const backends = cfg.backends || {}

console.log('[1] 每个后端的「是否走 8080 代理」必须判准')
// wake_wait/wake_allow 只有走 8080 代理才有意义
const PROXY = '8080'
for (const [name, b] of Object.entries(backends)) {
  const base = String(b.openai_base || b.base_url || '')
  const viaProxy = base.includes(`:${PROXY}/`)
  const hasWake = Boolean(b.wake_wait || b.wake_allow)
  if (viaProxy) {
    ok(`${name} 走 8080 代理，且配了唤醒授权`, hasWake, hasWake ? '' : '走代理却没配 wake_wait/wake_allow → 冷态会 503')
  } else {
    // 不是走代理的后端（直连 11434 / 8188），不该有 wake_* —— 那是无意义的头
    ok(`${name} 直连 ${base.replace('http://127.0.0.1', '')}，没有多余的 wake_*`,
      !hasWake, hasWake ? 'wake_* 对直连后端无效，属于假修复' : '')
  }
}

console.log('\n[2] strata（必须授权才冷启的那一格）')
const strata = backends.strata || {}
ok('strata 走 8080 代理', String(strata.openai_base || '').includes(`:${PROXY}/`), strata.openai_base)
ok('strata 配了 wake_wait（冷启约 240s，必须等）', strata.wake_wait === true, String(strata.wake_wait))

console.log('\n[3] ollama 的唤醒方式 = 请求即加载，超时余量必须够')
const ollama = backends.ollama || {}
ok('ollama 直连 11434（不经代理）',
  String(ollama.openai_base || '').endsWith(':11434/v1'), ollama.openai_base)
ok('ollama 没有 wake_wait（直连后端配了也是空转）',
  !ollama.wake_wait, ollama.wake_wait ? '有人按 Q4 的旧建议加了它 → 假修复' : '')
// 实测：muu-8b-v7（8.11 GB）冷加载 8.0s。留足余量，只要 > 60s 就算安全。
const t = Number(ollama.timeout_s || 0)
ok(`ollama timeout_s=${t} 能容下 8B 冷加载（实测约 8s，要求 > 60）`, t > 60, `timeout_s=${t}`)

console.log('\n[4] 后端说明文字不得再出现本机没装的模型（Q4-b / Q3 同类）')
// 本机 ollama 实测只有 19 个模型，以下名字一个都不在里面
const GHOSTS = ['qwen2.5:7b', 'deepseek-r1:8b', 'qwen3:8b', 'qwen3-30b-companion']
const cfgText = JSON.stringify(backends)
for (const g of GHOSTS) {
  ok(`config.json backends 里不再提 ${g}`, !cfgText.includes(g), '说明文字与现实脱节')
}

console.log('')
if (fail) {
  console.log(`✗ 后端唤醒契约自检失败：${pass} 通过 / ${fail} 失败`)
  process.exit(1)
}
console.log(`✅ 后端唤醒契约自检通过（${pass} 项）`)
