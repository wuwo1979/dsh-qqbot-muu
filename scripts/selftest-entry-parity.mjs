// selftest-entry-parity.mjs —— 三条自测入口必须选中同一批脚本（R2-ENTRY）
//
// 背景（v4 第 62 行）：本地 npm run selftest / GitHub CI / release-all --check
//   是三个独立入口，各自写一份分组组合。以前就漂过：
//   清单里写的 selftest-draw-privacy.mjs 一度不在 scripts/，
//   还有 4 个 privacy 自测根本没进任何入口 —— 谁都没发现，因为没人比对过。
//
// 本套件守三件事：
//   ① 三条入口都能各自报出"我选中了哪些脚本"（从真实命令取，不读源码猜正则）
//   ② 集合差异必须摆在明面上：npm 与 CI 必须一致；release-all 只允许是子集且必须说明理由
//   ③ 给"该跑的组"注入一个必失败脚本，三条入口都必须拦住（不能有人静默跳过）
//
// 只读：不跑真实测例（除了 ③ 里的一个一次性假脚本，跑在临时目录），不发消息、不冷启模型。

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = process.env.QQBOT_ROOT
  || fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')

let pass = 0, fail = 0
const ok = (name, cond, msg = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ✗ ' + name + (msg ? '  — ' + msg : '')) }
}

// ── 入口定义：真实命令必须写在代码里，不要在测试里另造一份 ──
// 每条都从仓库里"真读出来"它用的分组参数，而不是复制一份常量：
//   npm        ← package.json 的 scripts.selftest
//   CI         ← .github/workflows/ci.yml 里那行 run:
//   release    ← scripts/release-all.mjs 里 flows.mjs selftest 那行
const readEntryArgs = () => {
  const out = {}

  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
  out.npm = String(pkg.scripts?.selftest || '')

  const ciPath = join(REPO, '.github', 'workflows', 'ci.yml')
  const ci = existsSync(ciPath) ? readFileSync(ciPath, 'utf8') : null
  out.ci = ci
    ? (ci.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('run:') && l.includes('flows.mjs') && l.includes('selftest')).pop() || null)
    : null

  const relPath = join(REPO, 'scripts', 'release-all.mjs')
  const rel = existsSync(relPath) ? readFileSync(relPath, 'utf8') : null
  out.release = rel
    ? (rel.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('flows.mjs') && l.includes('selftest')).pop() || null)
    : null

  return out
}

// 从一行命令里抠出 -g 的分组参数（没有就是默认 all）
//   ★ 三种真实写法都要认：
//     yml 的 shell 行：  run: node scripts/flows.mjs selftest -g core,local
//     JS 数组字面量：    ['scripts/flows.mjs', 'selftest', '-g', 'core']      ← release-all 就是这种
//     package.json：     "node scripts/flows.mjs selftest"
//   以前只按 "-g 空格 值" 匹配，遇到数组里的引号就抓不到 —— 于是 release-all 被误判成 all。
const groupOf = (cmd) => {
  if (!cmd) return null
  // 先把 JS 字符串字面量里的引号+逗号还原成一条命令的样子
  const flat = cmd
    .replace(/,\s*(?=['"])/g, ' ')       // 'a', 'b'  →  'a' 'b'
    .replace(/['"]/g, '')                // 去引号
  const m = flat.match(/(?:^|\s)(?:-g|--group|-group)[=\s]+([A-Za-z0-9_,\-]+)/)
  if (!m) return 'all'
  return m[1]
}

const listSelected = (group) => {
  const args = ['scripts/flows.mjs', 'selftest']
  if (group !== 'all') args.push('-g', group)
  args.push('--list')
  const r = spawnSync(process.execPath, args, {
    cwd: REPO, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
  })
  const txt = String(r.stdout || '')
  const i = txt.indexOf('{')
  if (r.status !== 0 || i < 0) return { err: `exit=${r.status} ${String(r.stderr || '').slice(-200)}` }
  try {
    const j = JSON.parse(txt.slice(i))
    return { set: new Set(j.files.map((f) => f.file)), group: j.group, count: j.count }
  } catch (e) { return { err: 'JSON 解析失败: ' + e.message } }
}

const fmt = (s) => '[' + [...s].sort().join(', ') + ']'

// ── 1. 三条入口都真实存在，并且都能报出选中集合 ──
console.log('\n── 1. 三条入口各自报出选中脚本 ──')
const entries = readEntryArgs()

ok('[1] package.json 里有 selftest 入口', !!entries.npm, String(entries.npm))
ok('[1] npm 入口指向 scripts/flows.mjs', /flows\.mjs/.test(entries.npm), String(entries.npm))

ok('[1] CI 里有跑 selftest 的 run 行', !!entries.ci, '找不到含 flows.mjs + selftest 的 run: 行')
ok('[1] release-all 里有跑 selftest 的行', !!entries.release, '找不到含 flows.mjs + selftest 的行')

const gNpm = groupOf(entries.npm)
const gCi = groupOf(entries.ci)
const gRel = groupOf(entries.release)
console.log(`     npm=${gNpm}  ci=${gCi}  release=${gRel}`)

ok('[1] 三条入口都解析出了分组参数', !!(gNpm && gCi && gRel), `${gNpm} / ${gCi} / ${gRel}`)

// ── 2. 集合差异必须摆在明面上 ──
console.log('\n── 2. 集合差异（不允许静默漂移）──')
const sNpm = gNpm ? listSelected(gNpm) : { err: '无分组' }
const sCi = gCi ? listSelected(gCi) : { err: '无分组' }
const sRel = gRel ? listSelected(gRel) : { err: '无分组' }

ok('[2] npm 入口能列出选中脚本', !!sNpm.set, sNpm.err)
ok('[2] CI 入口能列出选中脚本', !!sCi.set, sCi.err)
ok('[2] release-all 入口能列出选中脚本', !!sRel.set, sRel.err)

if (sNpm.set && sCi.set && sRel.set) {
  console.log(`     npm=${sNpm.set.size}  ci=${sCi.set.size}  release=${sRel.set.size}`)

  const onlyNpm = [...sNpm.set].filter((f) => !sCi.set.has(f))
  const onlyCi = [...sCi.set].filter((f) => !sNpm.set.has(f))
  ok('[2] ★ npm 与 CI 选中的脚本完全一致（不允许只在一处跑）',
    onlyNpm.length === 0 && onlyCi.length === 0,
    `只在 npm: ${fmt(onlyNpm)}；只在 CI: ${fmt(onlyCi)}`)

  const relNotInNpm = [...sRel.set].filter((f) => !sNpm.set.has(f))
  ok('[2] ★ release-all 不跑 npm 之外的脚本（它是快速闸门，只能更严不能更野）',
    relNotInNpm.length === 0, `多出来的: ${fmt(relNotInNpm)}`)

  // release-all 只跑 core 是有意的（发版闸门要快），但"少了哪些"必须能一眼说清
  const relMissing = [...sNpm.set].filter((f) => !sRel.set.has(f))
  ok('[2] release-all 确实只跑子集（不是悄悄跑全量也不是空跑）',
    sRel.set.size > 0 && relMissing.length > 0,
    `release=${sRel.set.size} 遗漏=${relMissing.length}`)
  if (relMissing.length) {
    console.log(`     （release-all 有意不跑的 ${relMissing.length} 个：${relMissing.sort().slice(0, 6).join(', ')}${relMissing.length > 6 ? ' …' : ''}）`)
  }
}

// ── 3. 空跑不能算通过：三个入口都不许选出 0 个 ──
console.log('\n── 3. 空选集必须报错（不能 0/0 通过）──')
{
  const r = spawnSync(process.execPath, ['scripts/flows.mjs', 'selftest', '-g', ',', '--list'], {
    cwd: REPO, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL',
  })
  // --list 时先算 pick；空选集会被"没选中任何脚本"挡住（在 --list 之后），
  // 所以这里验的是：真跑一次空 -g 必须非零。
  const r2 = spawnSync(process.execPath, ['scripts/flows.mjs', 'selftest', '-g', ','], {
    cwd: REPO, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL',
  })
  ok('[3] -g "," 真跑时非零退出（空选集不是通过）', r2.status !== 0, `exit=${r2.status}`)
  ok('[3] -g "," 真跑时说明了"没选中任何脚本"',
    /没选中任何脚本|未知分组/.test(String(r2.stderr || '') + String(r2.stdout || '')),
    String(r2.stderr || '').slice(-160))
  void r
}

// ── 4. 必跑组注入失败，三条入口都必须拦住 ──
//   做法：把每条入口的选中集合里，随便挑一个真实脚本名，做一次"该脚本 exit 1"的等价验证。
//   但真去改文件太脏 —— 这里验证的是**链条**：入口 → flows.mjs → 非零退出。
//   用一个临时仓库副本，往选中的组里塞一个必失败脚本，确认 flows.mjs 会红。
console.log('\n── 4. 必跑组注入失败 → 三条入口都会红 ──')
{
  const TMP = mkdtempSync(join(tmpdir(), 'entry-parity-'))
  const T = join(TMP, 'repo')
  mkdirSync(join(T, 'scripts'), { recursive: true })
  // ★ 必须把清单里点名的脚本全部真实存在，否则 flows.mjs 会先被"文件不存在"预检挡住，
  //   那样"非零退出"是被预检拦的，不是被注入的失败拦的 —— 就成了假证据（v70 新坑 7）。
  //   所以：把全部 selftest-*.mjs 换成"瞬间通过的桩"，其中一条换成"必失败"。
  const src = readFileSync(join(REPO, 'scripts', 'flows.mjs'), 'utf8')
  const si = src.indexOf('const SUITES = [')
  const sj = src.indexOf('\n]', si)
  const suiteBody = src.slice(si, sj)
  const named = [...suiteBody.matchAll(/file:\s*'([^']+\.mjs)'/g)].map((m) => m[1])
  // ★ 与 flows.mjs 同一套解析规矩：带分隔符的是仓库相对路径，否则在 scripts/ 下。
  //   不同步的话，本套件自己会因为 wechat-bridge/live 这些子路径条目 ENOENT 而崩。
  const fixturePath = (f) => /[\\/]/.test(f) ? join(T, f) : join(T, 'scripts', f)
  for (const f of named) {
    const p = fixturePath(f)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, 'process.exit(0)\n')
  }
  const probe = 'selftest-injected-fail.mjs'
  writeFileSync(join(T, 'scripts', probe), 'console.log("  ✗ 注入的必失败用例")\nprocess.exit(1)\n')

  // 在 SUITES 开头插入这条（core 组，三条入口都选它）
  const inj = `const SUITES = [\n  { file: '${probe}', group: 'core', note: '注入的必失败用例' },\n`
  const mutated = src.slice(0, si) + inj + src.slice(si + 'const SUITES = ['.length)
  writeFileSync(join(T, 'scripts', 'flows.mjs'), mutated)

  const runIn = (group) => spawnSync(process.execPath, ['scripts/flows.mjs', 'selftest', '-g', group], {
    cwd: T, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
  })

  // core 是 release-all 的组；core,local,privacy,style 是 CI 的组；all 是 npm 的组。
  // 三条入口都至少包含 core —— 这一点本身也要断言（否则下面的注入验证不成立）。
  const includesCore = (g) => g === 'all' || g.split(',').map((x) => x.trim()).includes('core')
  ok('[4] 三条入口都包含 core 组（注入点对三者都生效）',
    includesCore(gNpm || '') && includesCore(gCi || '') && includesCore(gRel || ''),
    `npm=${gNpm} ci=${gCi} release=${gRel}`)

  for (const [name, g] of [['npm(all)', gNpm], ['CI', gCi], ['release-all', gRel]]) {
    if (!g) { ok(`[4] ${name} 注入失败后被拦住`, false, '无分组'); continue }
    const r = runIn(g)
    const out = String(r.stdout || '') + String(r.stderr || '')
    const hitPrecheck = /清单里有文件不存在/.test(out)
    ok(`[4] ${name} 注入失败后被拦住（非零退出）`, r.status !== 0, `exit=${r.status}`)
    ok(`[4] ${name} 是被注入的失败拦住，不是被预检拦住`, !hitPrecheck, '走到了"文件不存在"预检，证据不成立')
    ok(`[4] ${name} 把注入的脚本记成了 FAIL`, /selftest-injected-fail\.mjs/.test(out) && /FAIL/.test(out),
      out.slice(-260))
  }

  rmSync(TMP, { recursive: true, force: true })
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
