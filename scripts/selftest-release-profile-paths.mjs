// 验证 release-check.mjs 的「profile 绝对路径」判据：
//   1) 运行中的 profile 有绝对路径 → strict 下必须判红
//   2) 未启用的 profile 有绝对路径 → 只提醒，不判红（避免拿别人不用的 profile 卡发版）
//   3) link: 必须和 file: 一样被抓
//   4) 一个 profile 都没有 → 明说"未执行"，不许当成通过
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(REPO, 'scripts', 'release-check.mjs')

let total = 0
let failed = 0
function ok(label, cond, detail = '') {
  total += 1
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`) }
}

// 造一个假 APPDATA，里面放 dsh-desktop/harness/profiles/<name>/package.json
function mkAppData(profiles) {
  const root = mkdtempSync(join(tmpdir(), 'rel-'))
  const pr = join(root, 'dsh-desktop', 'harness', 'profiles')
  mkdirSync(pr, { recursive: true })
  for (const [name, deps] of Object.entries(profiles)) {
    const d = join(pr, name)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name: `p-${name}`, dependencies: deps || {} }, null, 2), 'utf8')
  }
  // release-check --strict 要求有一份真实账号名单可扫；CI/干净环境没有就放一个空名单文件，
  // 满足「名单已配置」而不是跳过真名扫描（空名单也不会引入测试源码里的假名字自命中）。
  writeFileSync(join(root, 'private-people.json'), '[]', 'utf8')
  return root
}

function run(appData, extraEnv = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, '--strict'], {
    cwd: REPO, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
    env: {
      ...process.env, APPDATA: appData,
      QQBOT_PRIVATE_PEOPLE: join(appData, 'private-people.json'),
      ...extraEnv,
    },
  })
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` }
}

const roots = []
try {
  console.log('[1] 运行中的 profile 有 link: 绝对路径 → strict 判红')
  {
    const ad = mkAppData({ desktop: { 'dsh-whale-widget': 'link:F:/X/Y' }, web: {} })
    roots.push(ad)
    const r = run(ad, { DSH_PROFILE: 'desktop' })
    ok('★ strict 下判红', r.code !== 0, `实际 EXIT=${r.code}`)
    ok('★ 报错点名 dsh-whale-widget', r.out.includes('dsh-whale-widget'), r.out.slice(-300))
    ok('★ 报错里带 link: 字样（不是只认 file:）', /link:/.test(r.out))
  }

  console.log('\n[2] 未启用的 profile 有绝对路径 → 只提醒不判红')
  {
    const ad = mkAppData({ desktop: {}, web: { 'stale-pkg': 'file:F:/old' } })
    roots.push(ad)
    const r = run(ad, { DSH_PROFILE: 'desktop' })
    ok('★ 不判红（EXIT=0）', r.code === 0, `实际 EXIT=${r.code}`)
    ok('★ 但要说出来（带"未启用"字样）', /未启用/.test(r.out), r.out.slice(-300))
    ok('★ 要点名 stale-pkg', r.out.includes('stale-pkg'))
  }

  console.log('\n[3] 全部干净 → 通过，并说明扫了几个')
  {
    const ad = mkAppData({ desktop: {}, web: { 'ok-pkg': '^1.0.0' } })
    roots.push(ad)
    const r = run(ad, { DSH_PROFILE: 'desktop' })
    ok('EXIT=0', r.code === 0, `实际 EXIT=${r.code}`)
    ok('★ 报告里给出扫描数量（不是含糊的"无绝对盘符"）', /扫了\s*\d+\s*个 profile/.test(r.out), r.out.slice(-300))
  }

  console.log('\n[4] 一个 profile 都没有 → 说明未执行，不算通过')
  {
    const ad = mkAppData({})
    roots.push(ad)
    const r = run(ad, { DSH_PROFILE: '' })
    const notRun = /未执行|没有找到任何本机 profile/.test(r.out)
    ok('★ 明说检查未执行', notRun, r.out.slice(-300))
  }

  console.log('\n[5] 源码判据：不许再写死 profiles\\web，不许只认 file:')
  {
    const src = spawnSync(process.execPath, ['-e',
      "const s=require('node:fs').readFileSync(process.argv[1],'utf8');" +
      "console.log(JSON.stringify({hardweb:/'web',\\s*'package\\.json'/.test(s),fileOnly:/\\^file:\\[A-Za-z\\]:/.test(s)}))",
      SCRIPT], { encoding: 'utf8', timeout: 30_000 })
    const v = JSON.parse(src.stdout.trim())
    ok('★ 不再写死 web 的 package.json', v.hardweb === false)
    ok('★ 不再只有 file: 判据', v.fileOnly === false)
  }
} finally {
  for (const r of roots) {
    try { rmSync(r, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }) } catch { /* 忽略 */ }
  }
}

console.log(`\n  通过 ${total - failed} / ${total}`)
if (failed) { console.log(`  失败 ${failed} 项`); process.exitCode = 1 }
else console.log('  PASS release-check-profile-paths')
