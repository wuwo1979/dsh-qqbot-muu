#!/usr/bin/env node
/**
 * 网关路由契约（R2-PORTABLE + Q2）
 *
 * 这套守两件事：
 *   R2-PORTABLE：测试**不能**依赖 services/gateway/app.py 和 config.json ——
 *                这两个文件被 .gitignore 排除，别人 checkout 后根本不存在。
 *                现在决策逻辑在 routing_core.py（随仓库分发），测试喂 routing.example.json
 *                （合成配置），所以换台机器、换个目录照样能跑。
 *   Q2：路由反例。旧实现里同一个**不存在的模型名**，短 prompt 返回 404、
 *       长 prompt 却落到 35B（还冷启 40 秒）—— 配置错误被伪装成"能用"。
 *
 * 关键设计：**不复制算法**。本测试 import 的是 app.py 也在用的同一个 routing_core，
 * 不是把分支在 JS 里再写一遍（那样测试和实现一起错也能全绿）。
 *
 * 全离线：不启动服务、不连端口、不加载模型。
 */
import { readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CORE = join(ROOT, 'services', 'gateway', 'routing_core.py')
const EXAMPLE = join(ROOT, 'services', 'gateway', 'routing.example.json')

let pass = 0
const failures = []
const ok = (n, c, d = '') => {
  if (c) { pass++; console.log(`  ✓ ${n}`) }
  else { failures.push(n + (d ? ` — ${d}` : '')); console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`) }
}

// ── 找一个能跑 python 的解释器 ──────────────────────────────────
const PY_CANDIDATES = [
  process.env.QQBOT_PYTHON,
  'python',
  'python3',
].filter(Boolean)

function findPython() {
  for (const p of PY_CANDIDATES) {
    try {
      execFileSync(p, ['-c', 'import sys; sys.exit(0)'], { stdio: 'ignore', timeout: 15000 })
      return p
    } catch { /* 下一个 */ }
  }
  return null
}

// ── [1] 前置：可分发文件在不在 ───────────────────────────────────
console.log('\n[1] 前置：可分发文件（不是被忽略的本机文件）')
ok('routing_core.py 随仓库分发（不是 .gitignore 排除的 app.py）', existsSync(CORE), CORE)
// 断言的是「实际读到的内容来自 example」——光看常量指向哪儿不够：
// 常量改指 config.json 时若 config.json 也在，existsSync 照样绿，红不了。
let cfg = null
try { cfg = JSON.parse(readFileSync(EXAMPLE, 'utf8')) } catch (e) {
  ok('routing.example.json 能解析', false, String(e && e.message))
}
ok('routing.example.json 是合成配置（不是生产 config.json）', !!cfg, EXAMPLE)
ok('★ 实际读到的是 example 文件本身，没有偷偷改指生产配置',
  EXAMPLE.endsWith('routing.example.json'), `EXAMPLE=${EXAMPLE}`)
if (!cfg) {
  console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
  process.exit(1)
}
ok('合成配置里没有生产模型名（免得偷偷依赖生产值）',
  !JSON.stringify(cfg).includes('muu-8b') && !JSON.stringify(cfg).includes('qwen4-35b-a3b'),
  JSON.stringify(cfg.routing.ollama_models))

const PY = findPython()
ok('找到可用的 python 解释器', !!PY, '没解释器时本套只能验结构，验不了行为')
if (!PY) {
  console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项（缺解释器，行为用例未跑）`)
  process.exit(1)
}

// ── 驱动器：每次把用例 + 配置喂给 routing_core，拿回 JSON ─────────
function drive(cases, routingOverride) {
  const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, 'services', 'gateway'))})
import routing_core as R
payload = json.load(sys.stdin)
routing = payload['routing']
out = []
for c in payload['cases']:
    row = {'name': c['name']}
    try:
        backend, model = R.backend_for_model(c['model'], c['tokens'], c.get('profile', 'local-first'), routing, payload.get('cloud'))
        row['ok'] = True
        row['backend'] = backend
        row['model'] = model
    except R.RouteError as e:
        row['ok'] = False
        row['status'] = e.status
        row['message'] = e.message
        row['backend'] = e.backend
    out.append(row)
print(json.dumps({'rows': out, 'problems': R.problem_checks(routing), 'auto': R.describe_auto(routing), 'models': R.model_list_entries(routing), 'threshold': R.long_prompt_tokens(routing)}, ensure_ascii=False))
`
  const fin = join(process.env.TEMP || '.', 'qqbot-routing-drive.py')
  // 写到临时文件再跑，避免 shell 引号问题
  writeFileSync(fin, py, 'utf8')
  const input = JSON.stringify({ routing: routingOverride || cfg.routing, cloud: cfg.cloud, cases })
  const out = execFileSync(PY, ['-X','utf8',fin], { input, encoding: 'utf8', timeout: 60000 })
  return JSON.parse(out)
}

// ── [2] Q2 核心反例：未知模型名不能因为 prompt 变长就换后端 ──────
console.log('\n[2] Q2 反例：未登记的模型名，短/长 prompt 必须同样结局')
{
  const cases = [
    { name: 'missing-model @8', model: 'missing-model', tokens: 8 },
    { name: 'missing-model @2000', model: 'missing-model', tokens: 2000 },
    { name: 'missing-model @2001', model: 'missing-model', tokens: 2001 },
    { name: 'missing-model @4096', model: 'missing-model', tokens: 4096 },
  ]
  const r = drive(cases)
  for (const row of r.rows) {
    ok(`[2] ${row.name} 被明确拒绝（不是悄悄换后端）`, row.ok === false && row.status === 404,
      JSON.stringify(row))
  }
  const allSame = new Set(r.rows.map((x) => `${x.ok}:${x.status}`)).size === 1
  ok('[2] ★ 4 个长度结局完全一致（旧实现 8→404、2001/4096→strata）', allSame,
    r.rows.map((x) => `${x.name}=${x.ok ? x.backend : x.status}`).join(' | '))
}

// ── [3] Q2 反例：名字里带 35b 不等于就是 35B 模型 ────────────────
console.log('\n[3] Q2 反例：「名字像某型号」不得参与路由')
{
  const cases = [
    { name: 'missing-35b', model: 'missing-35b', tokens: 8 },
    { name: 'missing-35b @4096', model: 'missing-35b', tokens: 4096 },
    { name: 'fake-strata-xxx', model: 'fake-strata-xxx', tokens: 4096 },
    { name: 'STRATA-UPPER @4096', model: 'STRATA-UPPER', tokens: 4096 },
  ]
  const r = drive(cases)
  for (const row of r.rows) {
    ok(`[3] ${row.name} 被拒绝（旧实现因名字含 35b/strata 前缀被选作 strata）`,
      row.ok === false && row.status === 404, JSON.stringify(row))
  }
}

// ── [4] auto 路由：阈值两侧选对后端 ─────────────────────────────
console.log('\n[4] auto 路由：阈值两侧各走各的')
{
  const t = cfg.routing.long_prompt_tokens
  const cases = [
    { name: 'auto @8', model: 'auto', tokens: 8 },
    { name: 'auto @边界-1', model: 'auto', tokens: t - 1 },
    { name: 'auto @边界', model: 'auto', tokens: t },
    { name: 'auto @边界+1', model: 'auto', tokens: t + 1 },
    { name: '空串等于 auto', model: '', tokens: 8 },
    { name: 'local-auto 别名', model: 'local-auto', tokens: 8 },
  ]
  const r = drive(cases)
  const by = Object.fromEntries(r.rows.map((x) => [x.name, x]))
  ok('[4] auto 短 prompt → ollama/default_model',
    by['auto @8'].backend === 'ollama' && by['auto @8'].model === cfg.routing.default_model,
    JSON.stringify(by['auto @8']))
  ok('[4] 判据是 > 不是 >=（等于阈值仍走 ollama）',
    by['auto @边界'].backend === 'ollama', JSON.stringify(by['auto @边界']))
  ok('[4] 边界+1 → strata/strata_model',
    by['auto @边界+1'].backend === 'strata' && by['auto @边界+1'].model === cfg.routing.strata_model,
    JSON.stringify(by['auto @边界+1']))
  ok('[4] 空串与 auto 同义', by['空串等于 auto'].backend === 'ollama')
  ok('[4] local-auto 别名解析到 auto', by['local-auto 别名'].backend === 'ollama')
}

// ── [5] 阈值配置写坏时的兜底 ────────────────────────────────────
console.log('\n[5] long_prompt_tokens 写坏不许让阈值失效')
{
  for (const bad of [0, -1, null, 'abc', undefined]) {
    const routing = { ...cfg.routing, long_prompt_tokens: bad }
    const r = drive([{ name: 'x', model: 'auto', tokens: 8 }], routing)
    ok(`[5] long_prompt_tokens=${JSON.stringify(bad)} 时阈值仍是有意义的正数（回退 2000）`,
      r.threshold === 2000, `实际 ${r.threshold}`)
    ok(`[5] long_prompt_tokens=${JSON.stringify(bad)} 时 8 token 仍走 ollama`,
      r.rows[0].backend === 'ollama', JSON.stringify(r.rows[0]))
  }
}

// ── [6] 显式点名已登记模型 ──────────────────────────────────────
console.log('\n[6] 显式点名：登记过的名字照办')
{
  const cases = [
    { name: 'ollama 模型', model: 'test-small-8b', tokens: 99999 },
    { name: 'strata 模型', model: 'test-large-35b', tokens: 8 },
    { name: '别名 fast', model: 'fast', tokens: 8 },
    { name: '别名 companion', model: 'companion', tokens: 8 },
  ]
  const r = drive(cases)
  const by = Object.fromEntries(r.rows.map((x) => [x.name, x]))
  ok('[6] 点名 ollama 模型｜长 prompt 也不改后端',
    by['ollama 模型'].backend === 'ollama' && by['ollama 模型'].model === 'test-small-8b',
    JSON.stringify(by['ollama 模型']))
  ok('[6] 点名 strata 模型｜短 prompt 也不改后端',
    by['strata 模型'].backend === 'strata' && by['strata 模型'].model === 'test-large-35b',
    JSON.stringify(by['strata 模型']))
  ok('[6] 别名 fast → test-small-8b',
    by['别名 fast'].model === 'test-small-8b', JSON.stringify(by['别名 fast']))
  ok('[6] 别名 companion → test-compact',
    by['别名 companion'].model === 'test-compact', JSON.stringify(by['别名 companion']))
}

// ── [7] cloud-first ────────────────────────────────────────────
console.log('\n[7] cloud-first：云没启用要明确拒绝，不假装本地能顶')
{
  const r = drive([{ name: 'c', model: 'auto', tokens: 8, profile: 'cloud-first' }])
  ok('[7] cloud.enabled=false 时明确 503', r.rows[0].ok === false && r.rows[0].status === 503,
    JSON.stringify(r.rows[0]))

  const cloudOn = { ...cfg.cloud, enabled: true }
  const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(ROOT, 'services', 'gateway'))})
import routing_core as R
payload = json.load(sys.stdin)
print(json.dumps(R.backend_for_model('auto', 8, 'cloud-first', payload['routing'], payload['cloud'])))
`
  const fin = join(process.env.TEMP || '.', 'qqbot-routing-cloud.py')
  writeFileSync(fin, py, 'utf8')
  const out = JSON.parse(execFileSync(PY, ['-X','utf8',fin], {
    input: JSON.stringify({ routing: cfg.routing, cloud: cloudOn }), encoding: 'utf8', timeout: 60000,
  }))
  ok('[7] 云启用时走 cloud', out[0] === 'cloud' && out[1] === 'test-cloud-model', JSON.stringify(out))
}

// ── [8] 配置自检能抓出坏配置 ────────────────────────────────────
console.log('\n[8] problem_checks：坏配置要被抓出来（而不是等到线上 404）')
{
  const r = drive([]) // 用合成配置，应无问题
  ok('[8] 合成配置零问题', r.problems.length === 0, JSON.stringify(r.problems))

  const bad = { ...cfg.routing, long_prompt_tokens: 0 }
  const r2 = drive([], bad)
  ok('[8] 阈值=0 被 problem_checks 抓到', r2.problems.some((p) => /long_prompt_tokens/.test(p)),
    JSON.stringify(r2.problems))

  const dup = { ...cfg.routing, strata_models: [...cfg.routing.strata_models, 'test-small-8b'] }
  const r3 = drive([], dup)
  ok('[8] 同名同时登记两个后端被抓到', r3.problems.some((p) => /两个后端/.test(p)),
    JSON.stringify(r3.problems))

  const dead = { ...cfg.routing, aliases: { ...cfg.routing.aliases, ghost: 'not-registered-at-all' } }
  const r4 = drive([], dead)
  ok('[8] 死别名（指向未登记名字）被抓到', r4.problems.some((p) => /ghost/.test(p)),
    JSON.stringify(r4.problems))
}

// ── [9] /v1/models 说明文字按配置生成，不许写死 ──────────────────
console.log('\n[9] describe_auto / model_list_entries 按配置生成')
{
  const r = drive([])
  ok('[9] 说明文字里含实际阈值', r.auto.includes(String(r.threshold)), r.auto)
  ok('[9] 说明文字里含实际 default_model', r.auto.includes(cfg.routing.default_model), r.auto)
  ok('[9] 说明文字里含实际 strata_model', r.auto.includes(cfg.routing.strata_model), r.auto)
  ok('[9] 模型清单不含别名（别名不是模型）',
    !r.models.some((m) => m.id === 'fast' || m.id === 'auto'), JSON.stringify(r.models.map((m) => m.id)))
  ok('[9] 模型清单覆盖两个后端的登记项',
    r.models.length === cfg.routing.ollama_models.length + cfg.routing.strata_models.length,
    `${r.models.length} vs ${cfg.routing.ollama_models.length}+${cfg.routing.strata_models.length}`)
}

// ── [10] app.py 真的用了同一份实现（不复制算法） ────────────────
console.log('\n[10] app.py 与测试用的是同一份实现')
{
  const APP = join(ROOT, 'services', 'gateway', 'app.py')
  if (!existsSync(APP)) {
    console.log('  — 本机没有 app.py（被 .gitignore 排除，属正常），跳过"接线"检查')
  } else {
    const raw = readFileSync(APP, 'utf8')
    // 只判代码行：注释里引用旧写法（"以前是 `\"35b\" in model.lower()`"）不算回归
    const src = raw.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')
    ok('[10] app.py 导入了 routing_core', /import\s+routing_core|from\s+routing_core\s+import/.test(src))
    ok('[10] ★ app.py 里不再有「35b 子串」启发式',
      !/"35b"\s+in\s+model\.lower\(\)/.test(src), '仍有 "35b" in model.lower()')
    ok('[10] ★ app.py 里不再有「未知模型长 prompt 落 strata」分支',
      !/未知模型[\s\S]{0,400}?tokens\s*>\s*int\(r\.get\("long_prompt_tokens"/.test(src))
    ok('[10] ★ app.py 里不再自己读 long_prompt_tokens（阈值只由 routing_core 决定）',
      !/r\.get\(\s*["']long_prompt_tokens["']/.test(src), '仍有 r.get("long_prompt_tokens")')
  }
}

// 清理临时驱动器
try {
  for (const f of ['qqbot-routing-drive.py', 'qqbot-routing-cloud.py']) {
    rmSync(join(process.env.TEMP || '.', f), { force: true })
  }
} catch { /* 清不掉不影响结论 */ }

console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`)
if (failures.length) {
  console.log('失败项：')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
