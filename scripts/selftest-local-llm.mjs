// selftest-local-llm.mjs —— 本地模型真机连通性诊断
// 用法: node scripts/selftest-local-llm.mjs [openaiBaseUrl] [model]
//
// ★ 这是一个**真机诊断**，不是离线回归：
//   它会真的打 http://127.0.0.1:11434（ollama），必要时还会打传入的 openai 端点。
//   所以它归在 device 组，默认 `-g all` 不会跑它。
// ★ 旧实现只 console.log、从不设退出码：模型没起也是 exit 0，等于"永远通过"。
//   现在按约定给结论：
//     exit 0            = 两套协议都通
//     exit 78 (BLOCKED) = 本机没装/没起 ollama（缺可选依赖，不是代码回归）
//     exit 1            = 起来了但行为不对（协议选错、返回空、报错但 health 说通）
import { health, chat, useOpenAI } from '../dshqqbot/.qqbot-extensions/lib/local-llm.mjs'

const EXIT_BLOCKED = 78

const oaBase = process.argv[2] || ''
const oaModel = process.argv[3] || ''

let pass = 0, fail = 0
const ok = (name, cond, msg = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ✗ ' + name + (msg ? '  — ' + msg : '')) }
}

const ollamaCfg = { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: '', timeoutMs: 20000, maxTokens: 24 }

// ★ 模型名不能写死。旧版写死 qwen2.5:1.5b，而本机根本没有这个模型 —— 于是它永远返回
//   "模型不存在"，但旧脚本不设退出码，就这样一路绿灯。这里改为从 health 的模型清单里挑。

// ① 纯逻辑：ollama 端点不该被当成 openai 协议（这条不联网，永远该过）
ok('[ollama] useOpenAI 判定为 false（原生 /api/chat 协议）', useOpenAI(ollamaCfg) === false)

// ② 连通性
const h = await health(ollamaCfg, true)
console.log('  health =', JSON.stringify(h).slice(0, 200))
const reachable = !!(h && (h.ok === true || h.up === true || (Array.isArray(h.models) && h.models.length) || h.reachable === true))

if (!reachable) {
  // 缺 ollama 是"可选依赖缺失"，按约定报 BLOCKED，不是回归
  console.log('\n⚠ 本机 ollama（127.0.0.1:11434）不可用 —— 这是可选依赖缺失，不是代码回归。')
  console.log('  安装/启动入口：装 Ollama 后 `ollama serve`，再 `ollama pull qwen2.5:1.5b`')
  console.log(`\n通过 ${pass} 项，失败 ${fail} 项（连通性未测）`)
  process.exit(EXIT_BLOCKED)
}

ok('[ollama] health 说通了', true)

// ③ 从本机真实存在的清单里挑一个（优先 muu-8b-v7，其次任意一个），别写死
{
  const list = Array.isArray(h?.models) ? h.models.map(String) : []
  ok('[ollama] health 返回了模型清单', list.length > 0, '清单为空')
  const prefer = oaModel || ''
  const picked = list.find((m) => /muu-8b-v7/.test(m)) || list[0] || prefer
  ok('[ollama] 从清单里挑到了可用模型', !!picked, `清单前 3 个：${list.slice(0, 3).join(', ')}`)
  ollamaCfg.model = picked
  console.log(`  用模型：${picked}`)
}

// ③ 通了就必须真能聊出东西来
let chatOk = false
try {
  const r1 = await chat({ cfg: ollamaCfg, messages: [{ role: 'user', content: '用三个字打个招呼' }] })
  const text = String(r1?.text ?? r1?.content ?? r1?.message?.content ?? '')
  chatOk = text.trim().length > 0
  ok('[ollama] chat 返回了非空文本', chatOk, `返回：${JSON.stringify(r1).slice(0, 160)}`)
} catch (e) {
  ok('[ollama] chat 没抛异常', false, String(e && e.message || e).slice(0, 160))
}

// ④ openai 端点（可选，给了才测）
if (oaBase) {
  const oaCfg = { provider: 'openai', baseUrl: oaBase, model: oaModel, timeoutMs: 120000, maxTokens: 24 }
  ok('[openai] useOpenAI 判定为 true', useOpenAI(oaCfg) === true)
  const ho = await health(oaCfg, true)
  console.log('  openai health =', JSON.stringify(ho).slice(0, 200))
  try {
    const r2 = await chat({ cfg: oaCfg, messages: [{ role: 'user', content: '用三个字打个招呼' }] })
    const t2 = String(r2?.text ?? r2?.content ?? r2?.message?.content ?? '')
    ok('[openai] chat 返回了非空文本', t2.trim().length > 0, `返回：${JSON.stringify(r2).slice(0, 160)}`)
  } catch (e) {
    ok('[openai] chat 没抛异常', false, String(e && e.message || e).slice(0, 160))
  }
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : (chatOk ? 0 : 1))
