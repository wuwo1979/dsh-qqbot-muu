// DSH profile 启动前自检：防止 2026-11-14 那种「依赖写法不对 → install 失败 → 安全模式」再发生。
//
// 背景：桌面端自带 pnpm 10.34.5，遇到 "file:F:/qqbot" 这种带盘符的绝对路径依赖，
// 会把它当相对路径拼成 C:\...\profiles\web\F:\qqbot 再 scandir，直接 ENOENT；
// 整次 install 失败 → dshmarket 基线立不起来 → 桌面端判定正常 profile 不可恢复 → 安全模式，
// 所有第三方插件（QQ / 微信 / 小天才）全都不加载。
//
// 检查项：
//   1. package.json 里没有 file:<盘符>: 这种绝对路径依赖。
//   2. local-plugins/<三个本地插件> 的软链在，且指向真身。
//   3. node_modules/<三个本地插件> 已经装好（否则插件不会加载）。
//   4. 三个插件都在 dsh.profile.bundles 里。
//
// 用法：
//   node scripts/dsh-profile-preflight.mjs                    # 只检查（快，无副作用），有漂移退出码 1
//   node scripts/dsh-profile-preflight.mjs --repair           # 修软链 + 改 manifest
//   node scripts/dsh-profile-preflight.mjs --repair --install # 再跑一次桌面端自己的 pnpm install
//   node scripts/dsh-profile-preflight.mjs --check --quiet    # 开机脚本用：只有异常时写日志
//
// 退出码：0 正常，1 有漂移（未修/修不动），2 环境找不到。

import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const repair = has('--repair')
const install = has('--install')
const forceInstall = has('--force-install')
const quiet = has('--quiet')
const noSmoke = has('--no-smoke')

const homeArg = args.indexOf('--home')
const dshHome = homeArg >= 0 && args[homeArg + 1]
  ? resolve(args[homeArg + 1])
  : join(process.env.APPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming'), 'dsh-desktop', 'harness')

const PLUGINS = ['dsh-qqbot-muu', 'dsh-wechat-muu', 'dsh-xtc-muu']

const profArg = args.indexOf('--profile')
const EXPLICIT_PROF = profArg >= 0 && args[profArg + 1] ? String(args[profArg + 1]).trim() : ''

/** 这个 profile 目录像不像装过本插件（判据与 sync-plugin-copies.mjs 的 profileDirs 保持一致） */
function looksInstalled(dir) {
  try {
    if (!existsSync(join(dir, 'package.json'))) return false
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
    if (Object.keys(deps).some((k) => PLUGINS.includes(k))) return true
    const bundles = pkg.dsh?.profile?.bundles
    if (Array.isArray(bundles) && bundles.some((b) => PLUGINS.includes(b))) return true
    return false
  } catch { return false }
}

/**
 * 2026-12-20 修：这里原来写死 `profiles/web`。
 *   DSH 0.14 起默认 profile 已从 web 换成 desktop（升级后旧 web 目录还留着），
 *   于是这个「防安全模式」的自检一直在检查一个**不跑的目录**：
 *   它开着绿灯，而真正在跑的 desktop 从没被检查过 —— 防事故装置自己被绕过了。
 *
 * 现在按优先级挑：
 *   1. 显式 `--profile <名字>`（排查/脚本最可靠）
 *   2. 环境变量 `DSH_PROFILE`（宿主/启动脚本注入的那个）
 *   3. 扫 profiles/ 下所有装着本插件的目录（和 sync-plugin-copies 同一套判据）
 *   4. 都没有 → 退出码 2，绝不默认挑 web 蒙混过去
 *
 * 注意 **允许返回多个**：desktop 和 web 都可能被不同入口启动，
 * 任何一个坏了都该报出来，而不是只盯一个。
 */
function pickProfiles() {
  const root = join(dshHome, 'profiles')
  if (EXPLICIT_PROF) return [join(root, EXPLICIT_PROF)]
  const envProf = (process.env.DSH_PROFILE || '').trim()
  if (envProf) return [join(root, envProf)]
  let names = []
  try { names = readdirSync(root) } catch { return [] }
  const out = []
  for (const name of names) {
    if (name.startsWith('.')) continue            // .generations 之类
    if (/safe-mode$/i.test(name)) continue        // 安全模式 profile 不装插件，没意义
    const dir = join(root, name)
    try { if (!statSync(dir).isDirectory()) continue } catch { continue }
    if (looksInstalled(dir)) out.push(dir)
  }
  return out
}

const profileDirs = pickProfiles()
const profileDir = profileDirs[0] || ''
const manifestPath = join(profileDir || join(dshHome, 'profiles', '(未找到)'), 'package.json')
const logPath = join(here, '..', 'tmp', 'profile-preflight.log')

/** 每个插件真正被加载的入口文件（在 node_modules 里那一份，不是源码） */
const ENTRY_POINTS = [
  ['dsh-qqbot-muu', 'entry.js'],
  ['dsh-wechat-muu', 'index.mjs'],
  ['dsh-xtc-muu', 'index.mjs'],
]

/**
 * 在子进程里真 import 一遍插件入口。
 *
 * 2026-11-14 的第二次安全模式就是这么来的：dsh-xtc-muu 里写了
 * `import ... from '../qqbot-mod/muu-shared.mjs'`，pnpm 把插件**复制**进
 * node_modules/.pnpm/<包名>@…/node_modules/<包名> 之后，上一级从仓库根变成 node_modules，
 * import 阶段直接 ERR_MODULE_NOT_FOUND → required 插件起不来 → DSH 掉安全模式。
 * 这种错只看文件在不在是查不出来的，必须真 import。
 */
function checkEntryImports(dir) {
  const drift = []
  for (const [name, entry] of ENTRY_POINTS) {
    const file = join(dir, 'node_modules', name, entry)
    if (!existsSync(file)) continue // "没装"上面已经报过了
    const url = pathToFileURL(file).href
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    })
    if (run.error?.code === 'EPERM' || run.error?.code === 'EACCES') continue // 沙箱不让 spawn，跳过
    if (run.status !== 0) {
      const tail = `${run.stderr ?? ''}`
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /Error|ERR_|Cannot find|not defined/.test(l))
        .slice(-2)
        .join(' ')
      drift.push(`${name} 入口 import 失败（DSH 启动必然掉安全模式）：${tail || `exit=${run.status ?? run.signal}`}`)
    }
  }
  return drift
}

function log(line) {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch { /* 日志写不了不影响主流程 */ }
}

function say(line) {
  if (!quiet) console.log(line)
  log(line)
}

/** 检查单个 profile，返回漂移列表（每条都带 profile 名，多 profile 时才分得清是谁） */
function inspectDrift(dir, tag) {
  const drift = []
  const p = (msg) => (tag ? `[${tag}] ${msg}` : msg)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    return [p(`package.json 不是合法 JSON：${error?.message ?? error}`)]
  }

  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (typeof spec === 'string' && /^file:[a-zA-Z]:/.test(spec)) {
      drift.push(p(`${name} 用了绝对路径 ${spec}（pnpm 10 会 ENOENT → 安全模式）`))
    }
  }
  const bundles = manifest.dsh?.profile?.bundles ?? []
  for (const name of PLUGINS) {
    if (manifest.dependencies?.[name] !== `file:./local-plugins/${name}`) {
      drift.push(p(`${name} 的依赖写法不是 file:./local-plugins/${name}`))
    }
    if (!bundles.includes(name)) drift.push(p(`${name} 不在 dsh.profile.bundles`))
    try { statSync(join(dir, 'local-plugins', name)) } catch { drift.push(p(`local-plugins/${name} 软链不存在`)) }
    if (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
      drift.push(p(`node_modules/${name} 没装（插件不会加载）`))
    }
  }
  if (!noSmoke && !drift.some((d) => d.includes('没装'))) drift.push(...checkEntryImports(dir).map(p))
  return drift
}

if (!profileDirs.length) {
  console.error(`✗ 在 ${join(dshHome, 'profiles')} 下找不到任何装了本插件的 profile。`)
  console.error('  可能是 DSH 从没装过，或参数 --home 指错了。先跑一次：node scripts/dsh-profile-links.mjs')
  process.exit(2)
}

/**
 * 标签一律带上 profile 名。
 *   多 profile 时这是必需的分辨信息；单 profile 时也能让人一眼看到「查的是哪个」——
 *   本次事故正是一句话不说地查错了目录，所以宁可啰嗦。
 */
const tagOf = (dir) => (dir ? basename(dir) : '')

let drift = []
for (const dir of profileDirs) {
  if (!existsSync(join(dir, 'package.json'))) {
    drift.push(`${tagOf(dir) || dir}：找不到 profile manifest`)
    continue
  }
  drift.push(...inspectDrift(dir, tagOf(dir)))
}

if (drift.length === 0) {
  // --quiet 是开机脚本用的：正常就完全安静，别每 5 分钟往日志里写一行
  if (!quiet) say(`✓ DSH profile 自检通过（${profileDirs.map((d) => tagOf(d) || d).join(', ')}）`)
  process.exit(0)
}

say(`✗ DSH profile 自检发现 ${drift.length} 处漂移：`)
for (const d of drift) say(`  - ${d}`)

if (!repair) {
  say('（只检查，未修改；加 --repair --install 可自动修复）')
  process.exit(1)
}

// 1) 修软链 + manifest（复用 dsh-profile-links.mjs，避免两套实现漂移）
//    注意 links 脚本一次只修一个 profile，多 profile 时要一个一个来
const linksScript = join(here, 'dsh-profile-links.mjs')
for (const dir of profileDirs) {
  const profName = dir.slice(join(dshHome, 'profiles').length + 1)
  const fix = spawnSync(process.execPath, [linksScript, '--home', dshHome, '--profile', profName], { encoding: 'utf8' })
  if (fix.status !== 0) {
    say(`✗ 修 profile 依赖失败（${profName}）：${(fix.stderr || fix.stdout || '').trim()}`)
    process.exit(1)
  }
  for (const line of (fix.stdout ?? '').trim().split(/\r?\n/).filter((l) => l.startsWith('✓'))) say(line)
}

drift = []
for (const dir of profileDirs) drift.push(...inspectDrift(dir, tagOf(dir)))

// 2) node_modules 里还没装 → 用桌面端自己的 pnpm shim 装一遍（版本一致，不会踩 pnpm 版本差异）
const missingInstall = drift.some((d) => d.includes('没装'))
if (missingInstall && (install || forceInstall)) {
  const pnpmCmd = join(dshHome, '.desktop-bin', 'pnpm.cmd')
  if (!existsSync(pnpmCmd)) {
    say(`✗ 找不到 ${pnpmCmd}，无法自动 install`)
    process.exit(1)
  }
  for (const dir of profileDirs) {
    const profName = dir.slice(join(dshHome, 'profiles').length + 1)
    say(`… 正在跑 pnpm install（最多 5 分钟）：${profName}`)
    const run = spawnSync(pnpmCmd, ['install', '--no-frozen-lockfile'], {
      cwd: dir,
      shell: true,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 300_000,
    })
    const tail = `${run.stdout ?? ''}\n${run.stderr ?? ''}`.trim().split(/\r?\n/).filter(Boolean).slice(-6).join('\n')
    if (run.status !== 0) {
      say(`✗ pnpm install 失败（${profName}, exit=${run.status}）：\n${tail}`)
      process.exit(1)
    }
    say(`✓ pnpm install 完成（${profName}）\n${tail}`)
  }
  drift = []
  for (const dir of profileDirs) drift.push(...inspectDrift(dir, tagOf(dir)))
}

if (drift.length > 0) {
  say('✗ 修复后仍有漂移：')
  for (const d of drift) say(`  - ${d}`)
  if (drift.some((d) => d.includes('没装'))) {
    say('还差安装：node scripts/dsh-profile-preflight.mjs --repair --install')
  }
  process.exit(1)
}

say('✓ 已修复，DSH profile 自检通过')
process.exit(0)
