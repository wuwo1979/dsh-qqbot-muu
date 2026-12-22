// R2-EXIT 自检：把 flows.mjs 搬到临时目录，用替身脚本验证退出码判定。
// 守的原则：假绿比红更危险。凡是「什么都没验」或「验了但坏了」都必须非零。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const srcFlows = readFileSync(join(ROOT, 'scripts/flows.mjs'), 'utf8')
const files = [...srcFlows.matchAll(/\{\s*file:\s*'([^']+)'/g)].map((m) => m[1])

let pass = 0, fail = 0
const results = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; results.push(`  ✓ ${name}`) }
  else { fail++; results.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

// 替身脚本内容：按文件名决定行为
// ★ R2-COVER：flows.mjs 现在允许 file 写成仓库相对子路径（如 'wechat-bridge/test/x.test.mjs'），
//   替身也要照这个规矩落盘，否则带目录名的条目会 ENOENT。
const fixturePath = (dir, f) => /[\\/]/.test(f) ? join(dir, f) : join(dir, 'scripts', f)
const makeFixture = (spec) => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-r2exit-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }))
  writeFileSync(join(dir, 'scripts', 'flows.mjs'), srcFlows)
  for (const f of files) {
    const body = spec[f] ?? 'process.exit(0)\n'
    const p = fixturePath(dir, f)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, body)
  }
  return dir
}

const runFixture = (dir, args) => {
  const r = spawnSync(process.execPath, [join(dir, 'scripts', 'flows.mjs'), ...args], {
    cwd: dir, encoding: 'utf8', timeout: 180000,
  })
  return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') }
}

console.log('R2-EXIT 退出码语义自检\n')

// ── 1. 基线：全部替身 exit0 → 必须 0 ──
{
  const d = makeFixture({})
  const r = runFixture(d, ['selftest'])
  ok('全部通过 → EXIT=0', r.status === 0, `实际 ${r.status}`)
  ok('分母写的是选中脚本数', /PASS \d+\s+FAIL \d+\s+BLOCKED \d+/.test(r.out), '汇总行格式')
  ok('显示发布资格', /发布资格：/.test(r.out))
  rmSync(d, { recursive: true, force: true })
}

// ── 2. 普通脚本断言红（exit1）→ 必须非零 ──
{
  const d = makeFixture({ 'selftest-safety.mjs': 'process.exit(1)\n' })
  const r = runFixture(d, ['selftest'])
  ok('普通脚本 exit1 → 非零', r.status !== 0, `实际 ${r.status}`)
  ok('列为 FAIL', /FAIL（这些是真失败/.test(r.out) && /selftest-safety\.mjs/.test(r.out))
  rmSync(d, { recursive: true, force: true })
}

// ── 3. ★ 关键回归：external 条目抛异常（exit1）→ 必须非零，不能被吞 ──
{
  const d = makeFixture({ 'selftest-xtc-closure.mjs': "throw new Error('fixture error')\n" })
  // 注意：xtc 属于 device 组，默认 all 不含它 —— 必须显式选 device 才验得到这条
  const r = runFixture(d, ['selftest', '-g', 'device'])
  ok('★ external 抛异常 → 非零（旧版假绿）', r.status !== 0, `实际 ${r.status}`)
  ok('★ external 非78 错误记为 FAIL 不是 BLOCKED', /FAIL（这些是真失败/.test(r.out) && /selftest-xtc-closure/.test(r.out))
  ok('★ 并提示"退出码不是 78"', /退出码不是 78/.test(r.out))
  rmSync(d, { recursive: true, force: true })
}

// ── 4. ★ external 条目 exit78 → BLOCKED：计数要对，但退出码必须非零 ──
//   v4 第 60 行：「直接诊断或要求实机验收时，阻塞不能算通过」。
//   反例：只有 -g device 一个脚本时，旧实现 EXIT=0 —— 实机诊断没做也返回成功，就是假绿。
{
  const d = makeFixture({ 'selftest-xtc-closure.mjs': 'process.exit(78)\n' })
  const r = runFixture(d, ['selftest', '-g', 'device'])
  ok('external exit78 → EXIT≠0（阻塞不能算通过）', r.status !== 0, `实际 ${r.status}`)
  ok('BLOCKED 计数=1', /BLOCKED 1/.test(r.out))
  ok('BLOCKED 不写"可以发布"', /有条件/.test(r.out), '应显示 △ 有条件')
  rmSync(d, { recursive: true, force: true })
}

// ── 4b. ★ 日常离线全量里没有 BLOCKED，就必须仍然是 EXIT=0（别把日常回归拖红）──
{
  const d = makeFixture({})
  const r = runFixture(d, ['selftest'])
  ok('日常全量（无 device 组）→ EXIT=0', r.status === 0, `实际 ${r.status}`)
  ok('日常全量 → 发布资格"可以"', /发布资格：✓/.test(r.out))
  rmSync(d, { recursive: true, force: true })
}

// ── 4c. ★ `-g all,device` 必须可用（flows.mjs 自己的注释就是这么推荐的）──
//   旧实现只认单独一个 'all'，组合时把 all 当未知分组直接报错。
{
  const d = makeFixture({ 'selftest-xtc-closure.mjs': 'process.exit(78)\n' })
  const r = runFixture(d, ['selftest', '-g', 'all,device'])
  ok('`-g all,device` 不再报"未知分组"', !/未知分组/.test(r.out), r.out.slice(0, 120))
  ok('`-g all,device` 选中了离线全部 + device', /BLOCKED 1/.test(r.out) && !/FAIL [1-9]/.test(r.out))
  ok('`-g all,device` 有 BLOCKED → EXIT≠0', r.status !== 0, `实际 ${r.status}`)
  rmSync(d, { recursive: true, force: true })
}

// ── 5. ★ 非 external 条目 exit78 也必须是 FAIL（不能靠退出码洗白）──
{
  const d = makeFixture({ 'selftest-safety.mjs': 'process.exit(78)\n' })
  const r = runFixture(d, ['selftest'])
  ok('非 external 条目 exit78 → 仍是 FAIL 非零', r.status !== 0, `实际 ${r.status}`)
  rmSync(d, { recursive: true, force: true })
}

// ── 6. 语法错误 → 非零 ──
{
  const d = makeFixture({ 'selftest-safety.mjs': 'this is not valid javascript (((\n' })
  const r = runFixture(d, ['selftest'])
  ok('语法错误 → 非零', r.status !== 0, `实际 ${r.status}`)
  rmSync(d, { recursive: true, force: true })
}

// ── 7. 空选集 / 未知分组 → 非零 ──
{
  const d = makeFixture({})
  const r1 = runFixture(d, ['selftest', '-g', ','])
  ok('-g "," 空选集 → 非零（旧版 0/0 通过）', r1.status !== 0, `实际 ${r1.status}`)
  ok('-g "," 有明确提示', /没选中任何脚本/.test(r1.out))
  const r2 = runFixture(d, ['selftest', '-g', 'nosuchgroup'])
  ok('未知分组 → 非零', r2.status !== 0, `实际 ${r2.status}`)
  rmSync(d, { recursive: true, force: true })
}

// ── 8. 清单缺文件 → 非零 ──
{
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-r2exit-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }))
  writeFileSync(join(dir, 'scripts', 'flows.mjs'), srcFlows)
  // 一个都不创建
  const r = runFixture(dir, ['selftest'])
  ok('清单文件全缺 → 非零', r.status !== 0, `实际 ${r.status}`)
  rmSync(dir, { recursive: true, force: true })
}

// ── 9. ★ 'all' 不含 device 组（实机组不该进默认离线线）──
{
  ok('SUITES 里有 device 组', /group:\s*'device'/.test(srcFlows))
  ok("'all' 排除 device（OFFLINE_EXCLUDED）", /OFFLINE_EXCLUDED\s*=\s*new Set\(\['device'\]\)/.test(srcFlows))
  const d = makeFixture({})
  const r = runFixture(d, ['selftest'])
  const m = r.out.match(/共 (\d+)/)
  const total = Number(m ? m[1] : -1)
  ok('默认 all 的脚本数 < SUITES 总数', total > 0 && total < files.length, `all=${total} 总数=${files.length}`)
  rmSync(d, { recursive: true, force: true })
}

console.log(results.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
