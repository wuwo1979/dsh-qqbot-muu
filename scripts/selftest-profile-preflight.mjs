// selftest-profile-preflight.mjs —— D3：防安全模式的预检必须盯住「真正在跑的那个 profile」
//
// 背景（2026-12-20）：dsh-profile-preflight.mjs 把 profileDir 写死成 profiles/web。
//   DSH 0.14 起默认 profile 已从 web 换成 desktop，于是这个"防安全模式"的自检
//   一直在检查一个不跑的目录 —— 开着绿灯，而实际运行的 desktop 从没被检查过。
//
// 本套件用临时根（--home 参数）构造各种 profile 布局，跑真实预检脚本，断言：
//   ★ 损坏的 desktop profile 必须被判红（不许因为 web 健康就放行）
//   ★ 没有任何 profile 可挑时必须判红（不许默认挑 web 蒙混过去）
//   ★ 健康的 desktop 必须判绿（不能一修就永远红）
//   ★ 只在 web 损坏、desktop 健康时，如果 web 不是默认 profile，不许误伤
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
// MUT_PREFLIGHT 让变异脚本指向改坏的副本（反向验证用，正常跑不受影响）
const PREFLIGHT = (process.env.MUT_PREFLIGHT || '').trim() || join(REPO, 'scripts', 'dsh-profile-preflight.mjs')

let total = 0
let failed = 0
const ok = (name, cond, detail) => {
  total += 1
  if (cond) { console.log(`  ✓ ${name}`); return }
  failed += 1
  console.log(`  ✗ ${name}${detail === undefined ? '' : `  —— ${detail}`}`)
}

const TMP = mkdtempSync(join(tmpdir(), 'pf-'))
const PLUGINS = [
  ['dsh-qqbot-muu', 'entry.js'],
  ['dsh-wechat-muu', 'index.mjs'],
  ['dsh-xtc-muu', 'index.mjs'],
]

/**
 * 造一个 profile。healthy=true 时按 2026-11-14 修复后的正确布局建；
 * healthy=false 时复刻事故形态（带盘符绝对路径 + 没有 local-plugins）。
 */
function makeProfile(root, name, healthy) {
  const dir = join(root, 'profiles', name)
  mkdirSync(dir, { recursive: true })
  const deps = {}
  for (const [p] of PLUGINS) {
    deps[p] = healthy ? `file:./local-plugins/${p}` : `file:F:/qqbot${p === 'dsh-qqbot-muu' ? '' : '/' + p}`
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `profile-${name}`,
    private: true,
    dependencies: deps,
    dsh: { profile: { bundles: PLUGINS.map(([p]) => p) } },
  }, null, 2), 'utf8')
  if (healthy) {
    const lp = join(dir, 'local-plugins')
    mkdirSync(lp, { recursive: true })
    for (const [p] of PLUGINS) {
      // 假软链目标：真身不存在，但 statSync 能跟上（预检只看软链在不在）
      const target = join(dir, 'node_modules', p)
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name: p, version: '0.0.0' }), 'utf8')
      try { symlinkSync(target, join(lp, p), 'junction') } catch { /* 复制不了就跳过 */ }
    }
    for (const [p, entry] of PLUGINS) {
      writeFileSync(join(dir, 'node_modules', p, entry),
        p === 'dsh-qqbot-muu'
          ? 'export const name = "im-qqbot"\nexport function apply() {}\n'
          : 'export const name = "stub"\n', 'utf8')
    }
  }
  return dir
}

const runPreflight = (home, extra = [], envOverride = {}) => {
  const r = spawnSync(process.execPath, [PREFLIGHT, '--check', '--no-smoke', '--home', home, ...extra], {
    cwd: REPO, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
    env: { ...process.env, NODE_OPTIONS: '', ...envOverride },
  })
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` }
}

try {
  // ── 1. 事故复刻：web 健康、desktop 损坏（desktop 才是默认） ──
  console.log('\n  ── [1] desktop 损坏、web 健康 ──')
  {
    const home = join(TMP, 'h1')
    makeProfile(home, 'web', true)
    makeProfile(home, 'desktop', false)
    const r = runPreflight(home, [], { DSH_PROFILE: '' })
    ok('★ desktop 损坏时必须判红（不许因为 web 健康就放行）', r.code === 1,
      `code=${r.code} out=${r.out.trim().split('\n').slice(0, 2).join(' | ')}`)
    ok('★ 报错里必须点名 desktop（而不是只在心里检查 web）', /desktop/.test(r.out),
      r.out.trim().split('\n').slice(0, 3).join(' | '))
    ok('★ 因果要说到「带盘符的绝对路径」（这正是 ENOENT 的源头）', /file:\s*[A-Za-z]:|绝对路径/.test(r.out),
      r.out.trim().split('\n').find((l) => l.includes('F:')) || '(没提到)')
  }

  // ── 2. 两个都健康 ──
  console.log('\n  ── [2] desktop 与 web 都健康 ──')
  {
    const home = join(TMP, 'h2')
    makeProfile(home, 'web', true)
    makeProfile(home, 'desktop', true)
    const r = runPreflight(home, [], { DSH_PROFILE: '' })
    ok('★ 健康时必须判绿（不能一修就永远红）', r.code === 0, `code=${r.code} ${r.out.trim()}`)
    ok('真的检查了 desktop（输出里能看到它）', /desktop/.test(r.out), r.out.trim())
  }

  // ── 3. 只有 desktop ──
  console.log('\n  ── [3] 只有 desktop 一个 profile ──')
  {
    const home = join(TMP, 'h3')
    makeProfile(home, 'desktop', true)
    const r = runPreflight(home, [], { DSH_PROFILE: '' })
    ok('★ 只有 desktop 时也要检查它（不许因为没有 web 就跳过）', r.code === 0 && /desktop/.test(r.out),
      `code=${r.code} ${r.out.trim()}`)
  }

  // ── 4. 一个 profile 都没有 ──
  //   注意：宿主进程真的注入了 DSH_PROFILE=desktop（坑 58），
  //   不清空的话这里测的就变成「env 指向不存在的 profile」，不是「一个都没有」。
  console.log('\n  ── [4] 一个 profile 都没有 ──')
  {
    const home = join(TMP, 'h4')
    mkdirSync(join(home, 'profiles'), { recursive: true })
    const r = runPreflight(home, [], { DSH_PROFILE: '' })
    ok('★ 找不到任何 profile 时必须判红（不许默认挑 web 蒙混）', r.code === 2,
      `code=${r.code} ${r.out.trim().split('\n')[0]}`)
    ok('★ 要提示用户怎么办（不能只说找不到）', /dsh-profile-links|装过/.test(r.out),
      r.out.trim().split('\n').slice(0, 2).join(' | '))
  }

  // ── 4b. DSH_PROFILE 指向一个不存在的 profile ──
  //   这是另一种错法：宿主说在跑 desktop，但那个目录根本没装。必须判红且点名。
  console.log('\n  ── [4b] DSH_PROFILE 指向不存在的 profile ──')
  {
    const home = join(TMP, 'h4b')
    makeProfile(home, 'web', true)
    const r = runPreflight(home, [], { DSH_PROFILE: 'ghost' })
    ok('★ 环境变量指名的 profile 不存在时必须判红（不许悄悄退回 web）', r.code === 1 || r.code === 2,
      `code=${r.code} ${r.out.trim().split('\n')[0]}`)
    ok('★ 报错要点名 ghost（说的是它，不是 web）', /ghost/.test(r.out), r.out.trim().split('\n').slice(0, 2).join(' | '))
  }

  // ── 4c. DSH_PROFILE 指向真实存在的 profile 时优先用它 ──
  console.log('\n  ── [4c] DSH_PROFILE 优先 ──')
  {
    const home = join(TMP, 'h4c')
    makeProfile(home, 'web', false)       // 坏的
    makeProfile(home, 'desktop', true)    // 好的
    const r = runPreflight(home, [], { DSH_PROFILE: 'desktop' })
    ok('★ 宿主说有 desktop 在跑时，只查 desktop（不被坏的 web 拖红）', r.code === 0,
      `code=${r.code} ${r.out.trim().split('\n')[0]}`)
  }

  // ── 5. 显式指定 profile ──
  console.log('\n  ── [5] --profile 显式指定 ──')
  {
    const home = join(TMP, 'h5')
    makeProfile(home, 'web', false)
    makeProfile(home, 'desktop', true)
    const rWeb = runPreflight(home, ['--profile', 'web'])
    ok('★ --profile web 时必须查 web（坏的 web 要红，不能被 desktop 的健康掩盖）', rWeb.code === 1,
      `code=${rWeb.code} ${rWeb.out.trim().split('\n').slice(0, 2).join(' | ')}`)
    const rDesk = runPreflight(home, ['--profile', 'desktop'])
    ok('--profile desktop 查的是 desktop（绿）', rDesk.code === 0, `code=${rDesk.code} ${rDesk.out.trim()}`)
  }

  // ── 6. 默认 profile 的判定：不许写死 web ──
  console.log('\n  ── [6] 默认 profile 的判定 ──')
  {
    const src = readFileSync(PREFLIGHT, 'utf8')
    const hardWeb = /join\(\s*dshHome\s*,\s*['"]profiles['"]\s*,\s*['"]web['"]\s*\)/.test(src)
    ok('★ 源码里不许再有 join(dshHome,"profiles","web") 这种写死（这正是本次的 bug）', !hardWeb,
      hardWeb ? '还写死在源码里' : '')
  }

  // ── 7. 真实环境（只读） ──
  console.log('\n  ── [7] 真实环境（只读） ──')
  {
    const r = spawnSync(process.execPath, [PREFLIGHT, '--check', '--no-smoke'], {
      cwd: REPO, encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL',
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    const out = `${r.stdout || ''}${r.stderr || ''}`
    if (process.env.CI && r.status === 2) {
      console.log('  （跳过真实环境检查：CI runner 没有本机 DSH profile 目录）')
    } else {
      ok('真实环境预检能跑完（0 或 1 都算跑完，2 才是环境缺失）', r.status === 0 || r.status === 1,
        `code=${r.status} ${out.trim().split('\n')[0]}`)
      ok('★ 真实环境的输出必须点名真正在跑的那个 profile', /desktop|web/.test(out), out.trim().split('\n')[0])
    }
  }
} finally {
  try { rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }) } catch { /* 句柄 */ }
}

console.log(`\n通过 ${total} 项，失败 ${failed} 项`)
if (failed === 0) console.log('PASS profile-preflight')
process.exitCode = failed === 0 ? 0 : 1
