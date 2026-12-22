#!/usr/bin/env node
// selftest-profile-links.mjs —— 验证 dsh-profile-links.mjs 的「绝对路径依赖」判据
//
// 起因（2026-12-20）：.dsh 那套 profile 里有两个第三方插件写成 `link:F:/...`，
//   而 --check 报「配置正常」。原因是判据只匹配 `file:`，`link:` 直接放行 —— 假绿。
//   更早一版还只检查自己 PLUGINS 名单里的 3 个包，不认识的依赖一律不看。
//
// 这个套件用临时 home 造各种 package.json，跑真实脚本，断言退出码与报错内容。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
// 变异验证时指向副本；平时就是真脚本
const SCRIPT = (process.env.MUT_LINKS || '').trim() || join(REPO, 'scripts', 'dsh-profile-links.mjs')

let total = 0
let failed = 0
function ok(label, cond, detail = '') {
  total += 1
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`) }
}

// 造一个临时 home：<home>/profiles/<name>/package.json + 三个真身（供 PLUGINS 命中）
function mkHome(files) {
  const home = mkdtempSync(join(tmpdir(), 'links-'))
  for (const [name, deps, bundles] of files) {
    const dir = join(home, 'profiles', name)
    mkdirSync(dir, { recursive: true })
    const pkg = { name: 'test-profile', dependencies: deps || {} }
    if (bundles) pkg.dsh = { profile: { bundles } }
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  }
  return home
}

function run(home, args) {
  const r = spawnSync(process.execPath, [SCRIPT, '--home', home, ...args], {
    cwd: REPO, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
  })
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` }
}

const homes = []
try {
  console.log('[1] 第三方插件的 link: 绝对路径必须被抓到（本次的原始 bug）')
  {
    // 依赖名不在 PLUGINS 名单里 —— 正是最容易漏掉的那种
    const home = mkHome([['web', {
      'third-party-widget': 'link:F:/SomeWhere/Widget',
    }]])
    homes.push(home)
    const r = run(home, ['--profile', 'web', '--check'])
    ok('★ link:F:/... 判红（旧版只认 file: 会放行）', r.code === 1, `实际 EXIT=${r.code}`)
    ok('★ 报错点名了那个第三方包', r.out.includes('third-party-widget'), r.out.slice(0, 200))
    ok('★ 报错里说清是绝对路径问题', /绝对路径/.test(r.out), r.out.slice(0, 200))
  }

  console.log('\n[2] file: 绝对路径也要被抓到（老判据，不能改坏）')
  {
    const home = mkHome([['web', { 'some-pkg': 'file:F:/qqbot' }]])
    homes.push(home)
    const r = run(home, ['--profile', 'web', '--check'])
    ok('file:F:/... 判红', r.code === 1, `实际 EXIT=${r.code}`)
    ok('点名 some-pkg', r.out.includes('some-pkg'))
  }

  console.log('\n[3] devDependencies 里的绝对路径同样要抓')
  {
    const home = mkdtempSync(join(tmpdir(), 'links-'))
    homes.push(home)
    const dir = join(home, 'profiles', 'web')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'p', dependencies: {}, devDependencies: { 'dev-tool': 'link:F:/tools/dev' },
    }, null, 2), 'utf8')
    const r = run(home, ['--profile', 'web', '--check'])
    ok('★ devDependencies 的 link:F:/... 判红', r.code === 1, `实际 EXIT=${r.code}`)
    ok('点名 dev-tool', r.out.includes('dev-tool'), r.out.slice(0, 200))
  }

  console.log('\n[4] 正常配置不许误报')
  {
    const home = mkHome([['web', {
      'third-party-widget': 'link:./local-plugins/third-party-widget',
      'normal-pkg': '^1.2.3',
    }]])
    homes.push(home)
    const r = run(home, ['--profile', 'web', '--check'])
    ok('相对 link: 不报错', !/绝对路径/.test(r.out), r.out.slice(0, 300))
    ok('普通版本号不报错', !/normal-pkg/.test(r.out) || !/绝对路径/.test(r.out))
  }

  console.log('\n[5] github: / workspace: 这类协议不许被误判成绝对路径')
  {
    const home = mkHome([['web', {
      'gh-pkg': 'github:someone/repo',
      'ws-pkg': 'workspace:*',
      'npm-pkg': 'npm:other@1.0.0',
      'scoped-pkg': '@scope/pkg:1.0.0',
      // 相对写法必须放行 —— 盘符位写宽了（如 [^] 或 .）就会把这种也判红
      'rel-link': 'link:./local-plugins/rel-link',
      'rel-file': 'file:./local-plugins/rel-file',
      'rel-parent': 'link:../shared/thing',
    }]])
    homes.push(home)
    const r = run(home, ['--profile', 'web', '--check'])
    ok('★ github:/workspace:*/npm: 不被误判', !/绝对路径/.test(r.out), r.out.slice(0, 300))
    ok('★ link:./x、file:./x、link:../x 相对写法必须放行', !/绝对路径/.test(r.out), r.out.slice(0, 300))
  }

  console.log('\n[6] 大写盘符同样是绝对路径')
  {
    // 只认 [a-z] 的写法会把 F: 放行 —— Windows 上盘符本来就不分大小写
    const home = mkHome([['web', { 'upper-pkg': 'file:F:/qqbot-x' }]])
    homes.push(home)
    const r = run(home, ['--profile', 'web', '--check'])
    ok('★ file:F:/... 判红', r.code === 1, `实际 EXIT=${r.code}`)
    ok('★ 大写盘符也判红（不许大小写敏感）', /绝对路径/.test(r.out), r.out.slice(0, 200))
  }

  console.log('\n[7] 判据覆盖源码：不许再出现只认 file: 的写法')
  {
    const src = readFileSync(SCRIPT, 'utf8')
    const oldStyle = /\^file:\[a-zA-Z\]:/.test(src) || /\^file:\[A-Za-z\]:/.test(src)
    ok('★ 源码不再只有 /^file:[A-Za-z]:/ 判据（必须同时覆盖 link:）', !oldStyle, '仍有只认 file: 的正则')
    ok('源码里确有 (file|link) 联合判据', /\(file\|link\)/.test(src) || /file\|link/.test(src))
  }
} finally {
  for (const h of homes) {
    try { rmSync(h, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }) } catch { /* 忽略 */ }
  }
}

console.log(`\n  通过 ${total - failed} / ${total}`)
if (failed > 0) {
  console.log(`  失败 ${failed} 项`)
  process.exitCode = 1
} else {
  console.log('  PASS profile-links')
}
