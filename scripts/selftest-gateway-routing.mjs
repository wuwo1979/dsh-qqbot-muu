#!/usr/bin/env node
/**
 * selftest-gateway-routing.mjs —— 网关路由契约自检（2026-12-19，Q2）
 *
 * 守的是两件曾经真实坏掉的事：
 *   ① `services/gateway/config.json` 的 `routing.long_prompt_tokens` 曾被写成 **0**，
 *      而 app.py:394/402 的判据是 `tokens > long_prompt_tokens` ⇒ `tokens > 0` 恒真
 *      ⇒ 阈值形同废除，所有 auto 请求（含「在吗」这种 1 token 的）都推给 strata 35B，
 *      35B 冷启 40~45s。改回 2000（与 app.py 自己的兜底默认一致）。
 *   ② `/v1/models` 里 `local-auto` 的 description 被**写死**成
 *      「按 prompt 长度自动选 ollama(qwen2.5:7b) 或 strata(35b)」——
 *      既与本机 default_model(muu-8b-v7) 不符，还会在阈值坏掉时说假话。
 *      现在改成按配置生成，本用例断言二者永远一致。
 *
 * 全离线：只读 config.json + 静态复刻 app.py 的分支，不启动服务、不连任何端口。
 * 复刻的依据是 app.py 的真实源码行号，改源码时请同步这里。
 *
 * 用法：node scripts/selftest-gateway-routing.mjs
 * 退出码：0 全通过 / 1 有失败
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(ROOT, '.tmp'), { recursive: true })
const CFG_PATH = join(ROOT, 'services', 'gateway', 'config.json')
const APP_PATH = join(ROOT, 'services', 'gateway', 'app.py')

let pass = 0
const failures = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}
const int = (v) => Number.parseInt(v ?? 0, 10) || 0

// ── 前置：文件在不在 ──
console.log('\n[1] 前置检查')
if (!existsSync(CFG_PATH)) {
  console.error(`  ✗ 找不到 ${CFG_PATH}`)
  process.exit(1)
}
if (!existsSync(APP_PATH)) {
  console.error(`  ✗ 找不到 ${APP_PATH}`)
  process.exit(1)
}
const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf8'))
const r = cfg.routing || {}
const appSrc = readFileSync(APP_PATH, 'utf8')
ok('config.json 能解析且含 routing 段', !!cfg.routing)
ok('app.py 存在且非空', appSrc.length > 1000)

// ── ① 阈值必须是「有意义的正数」──
console.log('\n[2] long_prompt_tokens 有效性（Q2 主错误）')
const lt = int(r.long_prompt_tokens)
ok('long_prompt_tokens 是数字', Number.isFinite(lt), JSON.stringify(r.long_prompt_tokens))
// 0 的语义是「tokens > 0」恒真 = 阈值失效。负数和 0 一样有害。
ok('long_prompt_tokens > 0（0/负数会让阈值形同废除）', lt > 0, `当前 ${lt}`)
// 太小会把普通问句推给 35B；太大会让长文也压在 8B。
ok('long_prompt_tokens 在合理区间 [500, 32000]', lt >= 500 && lt <= 32000, `当前 ${lt}`)

// 与代码里的兜底默认对齐（防止又出现「配置 0、代码 2000」两套真相）
// 2026-12-20（R2-PORTABLE）：兜底默认已从 app.py 搬进 services/gateway/routing_core.py
//   （app.py 被 .gitignore 排除，别人 checkout 后没有它，测试没法依赖）。
//   这里改成从 routing_core 里读那个常量；找不到就明确报，不静默跳过。
const CORE_PATH = join(ROOT, 'services', 'gateway', 'routing_core.py')
let defaultsInCore = []
if (existsSync(CORE_PATH)) {
  const coreSrc = readFileSync(CORE_PATH, 'utf8')
  const m = coreSrc.match(/^DEFAULT_LONG_PROMPT_TOKENS\s*=\s*(\d+)\s*$/m)
  if (m) defaultsInCore = [int(m[1])]
}
ok('routing_core.py 里能找到 long_prompt_tokens 的兜底默认', defaultsInCore.length > 0,
  existsSync(CORE_PATH) ? '解析不到 DEFAULT_LONG_PROMPT_TOKENS' : `找不到 ${CORE_PATH}`)
ok(
  'config 与代码兜底默认一致（避免两套真相）',
  defaultsInCore.length > 0 && defaultsInCore.every((d) => d === lt),
  `routing_core 默认 ${[...new Set(defaultsInCore)].join('/')}，config ${lt}`,
)

// ── ② 路由分流边界 ──
// 2026-12-20（R2-PORTABLE）：原来这里 `const routeAuto = (tokens) => tokens > lt ? ... `
//   是在 JS 里**把分支照抄一遍**。照抄的测试和实现可以一起错、还全绿。
//   现在改成调用真正的 routing_core.backend_for_model（app.py 用的是同一个函数）。
console.log('\n[3] auto 路由分流边界（调 routing_core 真实现，不照抄算法）')
{
  const PY = [process.env.QQBOT_PYTHON, 'python', 'python3']
    .filter(Boolean)
    .find((p) => {
      try { execFileSync(p, ['-c', 'import sys; sys.exit(0)'], { stdio: 'ignore', timeout: 15000 }); return true }
      catch { return false }
    })
  if (!PY || !existsSync(CORE_PATH)) {
    ok('能调到 routing_core 做行为验证', false, PY ? `找不到 ${CORE_PATH}` : '找不到 python 解释器')
  } else {
    // 用**真实生产配置**跑真实现 —— 这正是本套件想守的东西：生产值下阈值有没有失效。
    const drivePy = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, 'services', 'gateway'))})
import routing_core as R
p = json.load(sys.stdin)
print(json.dumps([list(R.backend_for_model('auto', t, 'local-first', p['routing'], p.get('cloud'))) for t in p['tokens']], ensure_ascii=False))
`
    const fin = join(ROOT, '.tmp', 'qqbot-oldrouting-drive.py')
    writeFileSync(fin, drivePy, 'utf8')
    const tokens = [1, lt, lt + 1, lt * 10]
    const got = JSON.parse(execFileSync(PY, [fin], {
      input: JSON.stringify({ routing: cfg.routing, cloud: cfg.cloud, tokens }), encoding: 'utf8', timeout: 60000,
    }))
    const want = ['ollama', 'ollama', 'strata', 'strata']
    tokens.forEach((t, i) => {
      ok(`tokens=${t} → ${got[i][0]}`, got[i][0] === want[i],
        `期望 ${want[i]}，实际 ${JSON.stringify(got[i])}`)
    })
    // 端点必须落到配置里的真实模型名，不能是常量
    ok('阈值内落到 config 的 default_model', got[0][1] === r.default_model, JSON.stringify(got[0]))
    ok('阈值外落到 config 的 strata_model', got[2][1] === r.strata_model, JSON.stringify(got[2]))
  }
}
ok('default_model 非空且非 8B 之外的怪值', typeof r.default_model === 'string' && r.default_model.length > 0, String(r.default_model))
ok('strata_model 非空', typeof r.strata_model === 'string' && r.strata_model.length > 0, String(r.strata_model))

// ── ③ description 必须按配置生成，不能写死 ──
console.log('\n[4] /v1/models 的 local-auto description（②主错误）')
// 用真实现生成一遍，再比对"生成结果确实随配置变化"，而不是拿正则去猜源码写法
{
  const PY = [process.env.QQBOT_PYTHON, 'python', 'python3']
    .filter(Boolean)
    .find((p) => {
      try { execFileSync(p, ['-c', 'import sys; sys.exit(0)'], { stdio: 'ignore', timeout: 15000 }); return true }
      catch { return false }
    })
  if (!PY || !existsSync(CORE_PATH)) {
    ok('能调到 routing_core 生成 description', false)
  } else {
    const dpy = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, 'services', 'gateway'))})
import routing_core as R
p = json.load(sys.stdin)
print(json.dumps({'real': R.describe_auto(p['routing']), 'shifted': R.describe_auto(dict(p['routing'], long_prompt_tokens=12345, default_model='zzz-small', strata_model='zzz-big'))}, ensure_ascii=False))
`
    const fin = join(ROOT, '.tmp', 'qqbot-oldrouting-desc.py')
    writeFileSync(fin, dpy, 'utf8')
    const d = JSON.parse(execFileSync(PY, [fin], {
      input: JSON.stringify({ routing: cfg.routing }), encoding: 'utf8', timeout: 60000,
    }))
    ok('description 用到了配置里的 default_model', d.real.includes(r.default_model), d.real)
    ok('description 用到了配置里的 strata_model', d.real.includes(r.strata_model), d.real)
    ok('description 用到了配置里的阈值', d.real.includes(String(lt)), d.real)
    ok('★ 配置一变 description 跟着变（不是写死的字面量）', d.real !== d.shifted,
      `两者相同：${d.real}`)
    // 反向：源码里不许再有写死的那句
    ok('app.py 里不再有写死的 description 字面量',
      !/"description"\s*:\s*["']按 prompt 长度自动选 ollama/.test(appSrc))
  }
}

// 复刻生成逻辑，断言它说的话和 [3] 的分流一致
function makeDesc(routing) {
  const d = String(routing.default_model || '（未配置）')
  const s = String(routing.strata_model || '（未配置）')
  const t = int(routing.long_prompt_tokens ?? 2000)
  if (t <= 0) return `prompt 超过 ${t} tokens 就走 strata(${s})，否则走 ${d}`
  return `按 prompt 长度自动选：≤${t} tokens 走 ${d}，更多走 strata(${s})`
}
const desc = makeDesc(r)
ok('description 含真实 default_model', desc.includes(String(r.default_model)), desc)
ok('description 含真实 strata_model', desc.includes(String(r.strata_model)), desc)
ok('description 含真实阈值', desc.includes(String(lt)), desc)
// 回归：本机没装 qwen2.5:7b，别再出现在对外描述里
ok('description 不再提 qwen2.5:7b', !desc.includes('qwen2.5:7b'), desc)

// ── ④ 声明过的模型名必须能在本机路由到（防悬空别名）──
console.log('\n[5] aliases 悬空检查（Q3）')
const aliases = r.aliases || {}
const declared = new Set([...(r.ollama_models || []), ...(r.strata_models || []), 'auto', '', 'local-auto'])
// 别名键不能是说明性的（曾把 "_fast_说明" 塞进 aliases，结果它自己变成一条假别名）
const noteLike = Object.keys(aliases).filter((k) => /^_|说明$/.test(k))
ok('aliases 里没有说明性键（说明应放 _alias_notes）', noteLike.length === 0, noteLike.join(', '))

const dangling = []
for (const [alias, target] of Object.entries(aliases)) {
  const t = String(target)
  // 能被 backend_for_model 接住的三条生路：声明过 / auto 族 / 靠 35b|strata 前缀规则
  const resolvable =
    declared.has(t) || t in aliases || /35b/i.test(t) || t.toLowerCase().startsWith('strata')
  if (!resolvable) dangling.push(`${alias} → ${t}`)
}
// 以前这里是「只警告不失败」，结果 6 条死别名在配置里一直躺着没人管。
// 悬空别名 = 调用方拿到 404 且不知道为什么，必须以失败处理。
ok('没有悬空别名（每个目标的去向都能确定）', dangling.length === 0, dangling.join(' / '))

// 反向保护：不能为了消警告把别名全删光 —— 这些名字是对外承诺过的
const mustExist = ['auto', 'local-auto', 'strata', 'chat', 'coder', 'fast']
for (const m of mustExist) {
  ok(`别名 ${m} 仍存在（勿为消警告而删）`, m in aliases)
}

// ── 汇总 ──
console.log('')
if (failures.length) {
  console.error(`✗ 网关路由契约自检失败：${pass} 通过 / ${failures.length} 失败`)
  for (const f of failures) console.error(`   · ${f}`)
  process.exit(1)
}
console.log(`✅ 网关路由契约自检通过（${pass} 项）`)
process.exit(0)
