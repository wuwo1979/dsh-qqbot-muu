// selftest-local-llm.mjs —— 验证 lib/local-llm.mjs 两套协议都能跑
// 用法: node F:\qqbot\scripts\selftest-local-llm.mjs [openaiBaseUrl] [model]
import { health, chat, useOpenAI } from '../dshqqbot/.qqbot-extensions/lib/local-llm.mjs'

const oaBase = process.argv[2] || ''
const oaModel = process.argv[3] || ''

const ollamaCfg = { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:1.5b', timeoutMs: 20000, maxTokens: 24 }
console.log('[ollama] useOpenAI =', useOpenAI(ollamaCfg))
console.log('[ollama] health   =', JSON.stringify(await health(ollamaCfg, true)))
const r1 = await chat({ cfg: ollamaCfg, messages: [{ role: 'user', content: '用三个字打个招呼' }] })
console.log('[ollama] chat     =', JSON.stringify(r1))

if (oaBase) {
  const oaCfg = { provider: 'openai', baseUrl: oaBase, model: oaModel, timeoutMs: 120000, maxTokens: 24 }
  console.log('[openai] useOpenAI =', useOpenAI(oaCfg))
  console.log('[openai] health   =', JSON.stringify(await health(oaCfg, true)))
  const r2 = await chat({ cfg: oaCfg, messages: [{ role: 'user', content: '用三个字打个招呼' }] })
  console.log('[openai] chat     =', JSON.stringify(r2))
}
