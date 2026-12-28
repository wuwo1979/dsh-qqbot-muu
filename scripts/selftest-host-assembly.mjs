// selftest-host-assembly.mjs —— D1：DSH 宿主与插件的装配自检
//
// 守两件事：
//   一、插件能在「真实宿主解析环境」里加载起来。
//       很多人会在这里踩坑：仓库里没装 @deepseek-ai/dsh-llm，于是以为插件坏了。
//       其实它由 **DSH profile 的 node_modules** 提供（宿主自带），
//       仓库存的是插件的私有依赖。这个套件把这两类依赖分开验证。
//   二、插件不该把宿主 core 的包写进 dependencies。
//       dsh.client.inject 只排激活顺序、代码从不 import 那些包，
//       写进 dependencies 会把插件锁的版本拖进宿主，和宿主版本并存 = 双实例。
//
// 为什么不用软链：Node 解析 junction 时会还原成真实路径（F:\qqbot），
// 于是又从仓库 node_modules 往上找，测不出宿主的解析行为。
// 所以这里是**真复制**到临时根，模拟宿主装插件的样子。

import { existsSync, mkdirSync, rmSync, cpSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join, sep, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 仓库根从本脚本位置推（scripts 的上一级），不写死绝对路径 —— selftest-portable 会查这个
const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const PROFILE_NM = join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'node_modules')
const HOST_SCOPE = join(PROFILE_NM, '@deepseek-ai')
const ROOT = join(tmpdir(), `hostasm-${process.pid}`)

// GitHub CI 是干净的 Linux runner，没有本机 DSH 宿主；这个检查只应在装了 DSH 的机器上跑。
if (process.env.CI && !existsSync(HOST_SCOPE)) {
  console.log('跳过：CI 环境没有本机 DSH 宿主（~/.dsh/profiles/node_modules/@deepseek-ai）。')
  process.exit(0)
}

const rows = []
let pass = 0, fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

const hostVer = (name) => {
  const p = join(HOST_SCOPE, name.split('/')[1], 'package.json')
  if (!existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')).version } catch { return null }
}
const minorOf = (v) => { const m = /^(\d+)\.(\d+)\./.exec(String(v).replace(/^[\^~>=]/, '')); return m ? `${m[1]}.${m[2]}` : String(v) }
const inRange = (decl, host) => {
  const m = /^([\^~])(\d+)\.(\d+)\.(\d+)/.exec(String(decl))
  if (!m) return false
  const hm = /^(\d+)\.(\d+)\.(\d+)/.exec(String(host))
  if (!hm) return false
  const [, op, A, B, C] = m
  const [x, y, z] = [Number(hm[1]), Number(hm[2]), Number(hm[3])]
  const [a, b, c] = [Number(A), Number(B), Number(C)]
  if (op === '~') return x === a && y === b && z >= c
  if (a === 0) return x === 0 && y === b && z >= c
  return x === a && (y > b || (y === b && z >= c))
}

try {
  const pkgPath = process.env.D1_PKG || join(REPO, 'package.json')
  const pj = JSON.parse(readFileSync(pkgPath, 'utf8'))

  // ══ 段 1：依赖清单的合理性（纯静态，不看宿主也能判一半）══
  rows.push('  ── [1] 依赖声明 ──')
  const declared = {}
  for (const k of ['dependencies', 'devDependencies', 'peerDependencies']) {
    for (const [n, v] of Object.entries(pj[k] || {})) if (n.startsWith('@deepseek-ai/')) declared[n] = { v, where: k }
  }
  const injectList = (pj.dsh && pj.dsh.client && pj.dsh.client.inject) || []

  // 哪些包是真 import（不是只在 inject 清单里）
  const importedNames = new Set()
  const scanTargets = ['client/qqbot-settings.js', 'dist/index.js', 'dist/config.js']
  for (const f of scanTargets) {
    const abs = join(REPO, f)
    if (!existsSync(abs)) continue
    const s = readFileSync(abs, 'utf8')
    for (const n of Object.keys(declared)) {
      const esc = n.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')
      if (new RegExp(`from\\s+['"]${esc}['"]`).test(s) || new RegExp(`(?:import|require)\\s*\\(\\s*['"]${esc}['"]`).test(s)) {
        importedNames.add(n)
      }
    }
  }
  // 也扫 dist 全目录，避免漏掉间接使用
  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return
    for (const e of readdirSafe(dir)) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '_backup_ctx_20261125_183653') walk(p, depth + 1); continue }
      if (!e.name.endsWith('.js')) continue
      const s = readFileSync(p, 'utf8')
      for (const n of Object.keys(declared)) {
        const esc = n.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')
        if (new RegExp(`from\\s+['"]${esc}['"]`).test(s)) importedNames.add(n)
      }
    }
  }
  walk(join(REPO, 'dist'), 0)

  const redundant = Object.keys(declared).filter((n) => injectList.includes(n) && !importedNames.has(n))
  ok('★ client.inject 里列的包不该写进 dependencies（只排激活顺序、代码从不 import）',
    redundant.length === 0, redundant.join(', '))

  // ══ 段 2：和宿主实际版本对得上 ══
  rows.push('  ── [2] 与宿主版本对齐 ──')
  const hostPresent = existsSync(HOST_SCOPE)
  ok('★ 找得到宿主的 @deepseek-ai（找不到就别当绿——下面的版本判定会整段跳过）',
    hostPresent, HOST_SCOPE)
  if (!hostPresent) {
    // 宿主不在时，[2][3] 的判定全部无法进行。宁可整段判红，也不许静默跳过装作通过。
    ok('★ 宿主存在时才能做版本/加载判定（当前缺失，直接判红）', false, '宿主 @deepseek-ai 缺失')
  }
  if (hostPresent) {
    const bad = []
    for (const [n, { v }] of Object.entries(declared)) {
      const hv = hostVer(n)
      if (!hv) continue
      const dv = String(v)
      const good = /^[\^~]/.test(dv) ? inRange(dv, hv) : dv === hv
      if (!good) bad.push(`${n} 声明${dv}≠宿主${hv}`)
    }
    ok('★ 真正 import 的 @deepseek-ai 包版本要落在宿主范围内（锁死不同版=双实例）',
      bad.length === 0, bad.join('; '))

    const crossGen = Object.entries(declared)
      .filter(([n, { v }]) => { const hv = hostVer(n); return hv && minorOf(v) !== minorOf(hv) })
      .map(([n, { v }]) => `${n} ${v} vs ${hostVer(n)}`)
    ok('★ 不许跨代混用（小版本号不同 = 跨代）', crossGen.length === 0, crossGen.join('; '))

    ok('宿主提供 @deepseek-ai/dsh-llm（插件 13 个文件都在用它）', !!hostVer('@deepseek-ai/dsh-llm'))
    const llmIdx = join(HOST_SCOPE, 'dsh-llm', 'lib', 'index.js')
    ok('dsh-llm 里有 createUserMessage（插件唯一用到的符号）',
      existsSync(llmIdx) && readFileSync(llmIdx, 'utf8').includes('createUserMessage'))
  }

  // ══ 段 3：真实加载（复制到模拟宿主）══
  rows.push('  ── [3] 真实加载 ──')
  const hostNm = join(ROOT, 'node_modules')
  const pkg = join(hostNm, 'dsh-qqbot-muu')
  const canCopy = existsSync(HOST_SCOPE) && existsSync(join(REPO, 'dist'))
  if (canCopy) {
    mkdirSync(pkg, { recursive: true })
    cpSync(HOST_SCOPE, join(hostNm, '@deepseek-ai'), { recursive: true, dereference: true })
    for (const rel of ['entry.js', 'package.json', 'settings-host.js', 'cordis.patch.yml']) {
      const s = join(REPO, rel)
      if (existsSync(s)) cpSync(s, join(pkg, rel))
    }
    for (const rel of ['dist', 'client']) {
      const s = join(REPO, rel)
      if (existsSync(s)) cpSync(s, join(pkg, rel), { recursive: true })
    }
    // dist/gateway/bootstrap.js imports this shipped module at load time. It is inside
    // package.json files[scripts/**], so an installed candidate must contain it too.
    const runtimeScript = 'scripts/dsh-instance-guard.mjs'
    mkdirSync(dirname(join(pkg, runtimeScript)), { recursive: true })
    cpSync(join(REPO, runtimeScript), join(pkg, runtimeScript))
    // 插件自己的 node_modules（排除 @deepseek-ai —— 那些由宿主提供）
    cpSync(join(REPO, 'node_modules'), join(pkg, 'node_modules'), {
      recursive: true,
      dereference: true,
      filter: (src) => !src.includes(`${sep}@deepseek-ai`) && !src.includes(`${sep}.bin`),
    })
    writeFileSync(join(ROOT, 'package.json'), JSON.stringify({ name: 'host-sim', type: 'module' }), 'utf8')

    const runner = join(ROOT, 'runner.mjs')
    writeFileSync(runner, `
const out = { ok: false };
try {
  const m = await import('dsh-qqbot-muu');
  out.ok = true;
  out.name = m.name;
  out.hasApply = typeof m.apply === 'function';
  out.hasDefault = Object.prototype.hasOwnProperty.call(m, 'default');
  out.inject = m.inject;
  out.hasConfig = m.Config !== undefined;
  out.keys = Object.keys(m).sort();
} catch (e) { out.err = String(e && e.message).slice(0, 500); }
console.log('@@R@@' + JSON.stringify(out));
`, 'utf8')

    let stdout = ''
    try {
      stdout = execFileSync(process.execPath, [runner], {
        cwd: ROOT, encoding: 'utf8', timeout: 150_000, killSignal: 'SIGKILL',
        env: { ...process.env, NODE_OPTIONS: '' },
      })
    } catch (e) {
      stdout = String(e.stdout || '') + String(e.stderr || '')
    }
    const mm = /@@R@@(.*)/.exec(stdout)
    const r = mm ? JSON.parse(mm[1]) : null
    ok('★ 插件能在宿主的解析路径下 import 起来',
      !!r && r.ok === true, r ? r.err : stdout.slice(-400))
    if (r && r.ok) {
      ok('导出了 name', typeof r.name === 'string' && r.name.length > 0, String(r.name))
      ok('导出了 apply 函数', r.hasApply === true)
      ok('导出了 Config schema', r.hasConfig === true)
      ok('inject 是数组', Array.isArray(r.inject), JSON.stringify(r.inject))
      ok('没有 default 导出（entry.js 注释里记过 export default 的事故）', r.hasDefault === false)
    }
  } else {
    ok('★ 插件能在宿主的解析路径下 import 起来', false, '缺宿主或 dist，无法验证')
  }
} finally {
  try { rmSync(ROOT, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }) } catch { /* 句柄未释放 */ }
}

function readdirSafe(dir) {
  try { return [...readdirSync(dir, { withFileTypes: true })] } catch { return [] }
}

console.log('D1 宿主装配自检\n')
console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail === 0) console.log('PASS host-assembly')
process.exit(fail === 0 ? 0 : 1)
