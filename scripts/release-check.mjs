#!/usr/bin/env node
/**
 * release-check.mjs —— 发版前的守门（2026-11-18，v0.1.7 起每次发布必跑）
 *
 *   node scripts/release-check.mjs            # 普通检查：有硬伤就 exit 1
 *   node scripts/release-check.mjs --strict   # 发布用：再加「本机隐私名单 / profile 依赖」硬校验
 *
 * 检查四类东西：
 *   1) 打包内容——不能带 data/、.state/、*.bak、*.lnk、cookie、私聊库、本地密钥脚本、tmp/；
 *   2) 包里内容——不能出现 token / 私钥 / 真实账号（名单从本机 private-people.json 读，脚本本身不存 id）；
 *   3) 兼容性——入口文件语法、必需文件齐全、不能写死本机绝对路径（只警告，列出清单）；
 *   4) 新用户可用性——人设必须有内置默认值（没有 character.json 也要有情绪和世界观）。
 *
 * 退出码：0 通过（可能有警告）；1 有硬伤，禁止发布。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const STRICT = process.argv.includes('--strict')
const fails = []
const warns = []

function fail(msg) { fails.push(msg) }
function warn(msg) { warns.push(msg) }
function ok(msg) { console.log(`✓ ${msg}`) }

// ── 0. 基本文件 ─────────────────────────────────────────────────────────────
const REQUIRED = [
  'package.json', 'index.js', 'entry.js', 'cordis.patch.yml', 'install.mjs',
  'README.md', 'CHANGELOG.md', 'settings-host.js',
  'dist/gateway/bootstrap.js',
  'dshqqbot/.qqbot-extensions/lib/private-guard.mjs',
  'dshqqbot/.qqbot-extensions/live/persona.mjs',
  'scripts/dsh-profile-links.mjs',
  'scripts/dsh-profile-preflight.mjs',
]
for (const f of REQUIRED) if (!existsSync(join(REPO, f))) fail(`缺少必需文件：${f}`)
if (!fails.length) ok(`必需文件齐全（${REQUIRED.length} 项）`)

// ── 0.1 兼容性回归守卫（2026-12-04）────────────────────────────────────────
// dsh-next 内核每次启动会把 settings.yaml 改名成 .imported，插件只认原名时
// groupAdmin / owner 权限会整体失效。上次是手工给用户机器打补丁，插件一更新
// 就被冲掉 —— 这里把它变成发布硬门槛：兜底不在就不许发版。
{
  const f = join(REPO, 'dist/model/settings-reader.js')
  try {
    const src = readFileSync(f, 'utf8')
    const need = ['settings.yaml.imported', 'settings.imported', 'DSH_HOME']
    const miss = need.filter((n) => !src.includes(n))
    if (miss.length) fail(`settings-reader.js 缺少 dsh-next 兼容兜底：${miss.join(' / ')}（少了会导致群管/owner 失效）`)
    else ok('settings.yaml 兼容兜底在位（.imported 链 + DSH_HOME）')
  }
  catch (e) {
    fail(`读不到 dist/model/settings-reader.js：${e instanceof Error ? e.message : String(e)}`)
  }
}

const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
const version = String(pkg.version || '0.0.0')
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`package.json version 不是合法 semver：${version}`)
ok(`版本 ${pkg.name}@${version}`)

// ── 0.2 DSH 版本要求（2026-12-19 修正）──────────────────────────────────────
// DSH 只读**顶层** engines.dsh；写在自定义 `dsh` 对象里等于没写。这里必须盯住：
//   ① 顶层 engines.dsh 必须存在且是合法 semver range；
//   ② 不能再把 engines.dsh 塞回 dsh.engines（否则 DSH 继续读不到）；
//   ③ 顶层 engines.node 必须存在。
{
  const dshEng = pkg?.engines?.dsh
  const misplaced = pkg?.dsh?.engines?.dsh
  const nodeEng = pkg?.engines?.node
  if (misplaced !== undefined) fail('engines.dsh 写在了 pkg.dsh 里；DSH 只读顶层 engines.dsh，请移到顶层')
  if (!dshEng) fail('缺少顶层 engines.dsh（插件没有声明需要哪个 DSH 版本）')
  else if (!/^[\^~>=<*]|^\d/.test(String(dshEng))) fail(`顶层 engines.dsh 不像合法的 semver range：${dshEng}`)
  else ok(`DSH 版本要求 ${dshEng}（顶层 engines.dsh，安装/激活时由 DSH 校验）`)
  if (!nodeEng) fail('缺少顶层 engines.node（插件没有声明 Node 版本下限）')
  else ok(`Node 版本要求 ${nodeEng}`)

  // 尽力读本机 DSH 版本：只做警告，不阻断别人的机器
  // 2026-12-20 修：原来写死 profiles\web，但运行中的通常是 desktop —— 读一个没在跑的
  // profile，等于这个"本机 DSH 版本"常年报不出来或报个旧的。改成按 DSH_PROFILE → 扫目录。
  try {
    const pr = join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'profiles')
    const want = (process.env.DSH_PROFILE || '').trim()
    let cands = []
    if (want) cands = [join(pr, want, 'package.json')]
    if (!cands.length || !existsSync(cands[0])) {
      try {
        cands = readdirSync(pr).map((n) => join(pr, n, 'package.json')).filter((f) => existsSync(f))
      } catch { cands = [] }
    }
    for (const profPkg of cands) {
      try {
        const pj = JSON.parse(readFileSync(profPkg, 'utf8'))
        const deps = { ...(pj.dependencies || {}), ...(pj.devDependencies || {}) }
        const got = deps['@deepseek-ai/dsh'] || deps['dsh']
        if (got) { ok(`本机 profile 里的 DSH：${got}`); break }
      } catch { /* 单个 profile 读失败就试下一个 */ }
    }
  }
  catch { /* 读不到就算了，不影响别人的机器 */ }
}

// ── 1. 打包内容清单（npm pack --dry-run，离线可用）────────────────────────────
let packed = []
try {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: REPO, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  })

  const j = JSON.parse(raw.slice(raw.indexOf('[')))
  packed = (j[0]?.files || []).map((f) => String(f.path).replace(/\\/g, '/'))
} catch (e) {
  // 拿不到真实清单时**不能当成「干净」**——旧版这里回落到 ['package.json']，
  // 于是下面永远是「✓ 打包清单干净（1 个文件）」，等于这道门根本没通电。
  // 2026-12-18 修：改为硬失败，除非显式 --no-pack 跳过。
  if (process.argv.includes('--no-pack')) {
    warn(`npm pack --dry-run 失败，按 --no-pack 跳过打包清单检查：${e?.message ?? e}`)
    packed = null
  }
  else {
    fail(`npm pack --dry-run 失败，无法核对打包清单：${e?.message ?? e}（如确认无需检查，加 --no-pack）`)
    packed = null
  }
}
// 命令成功但返回空清单同样是“没法核对”，不能当成 0 个文件 = 干净。
if (Array.isArray(packed) && packed.length === 0) {
  if (process.argv.includes('--no-pack')) warn('npm pack 返回空清单，按 --no-pack 跳过打包清单检查')
  else fail('npm pack 返回空文件清单，无法核对打包内容')
  packed = null
}

const FORBIDDEN_PATH = [
  /(^|\/)data\//, /\.state\//, /\.bak($|[-.0-9])/, /\.orig($|[-.0-9])/, /\.lnk$/, /\.db($|-)/, /\.ndjson$/,
  /(^|\/)_backup[^/]*\//,
  /(^|\/)tmp\//, /(^|\/)logs\//, /private-people/i, /douyin-cookie/i,
  /wcx-token|bridge-token|env\.json|credentials/i, /wx4-[^/]*\.(ps1|cmd)$/,
  /(^|\/)secrets\//, /memory\.db$/, /\.sqlite3?$/,
]
const pkgHasLocalRootPointer = Array.isArray(packed) && packed.includes('config/repo-root.json')
if (pkgHasLocalRootPointer) fail('发布包里混进了打包机本地指针 config/repo-root.json（含本机绝对路径）')
const badPaths = packed ? packed.filter((p) => FORBIDDEN_PATH.some((re) => re.test(p))) : []
if (!packed) {
  // 已在上面记过 fail/warn，这里不重复判定
}
else if (badPaths.length) fail(`发布包里混进了隐私/运行时文件（${badPaths.length} 个）：${badPaths.slice(0, 8).join(', ')}`)
else ok(`打包清单干净（${packed.length} 个文件，无 data/.state/cookie/密钥/私聊库）`)

// ── 2. 包里内容扫描 ─────────────────────────────────────────────────────────
const TEXT_EXT = /\.(mjs|js|cjs|ts|json|ya?ml|md|txt|html|css|ps1|cmd|bat|sh|vbs)$/i
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/, '疑似 API Key（sk-）'],
  [/gh[pousr]_[A-Za-z0-9]{20,}/, '疑似 GitHub Token'],
  [/AKIA[0-9A-Z]{16}/, '疑似 AWS Key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '疑似私钥'],
  [/(_authToken|NODE_AUTH_TOKEN)\s*[=:]\s*\S+/, '疑似 npm token 写法'],
  [/Bearer\s+[A-Za-z0-9._-]{24,}/, '疑似 Bearer token'],
  [/\bsk-[A-Za-z0-9]{32,}\b/, '疑似长 key'],
]

// 本机真实账号名单：只从本机数据读，脚本本身不带任何 id
const localIds = new Set()
const peopleFile = process.env.QQBOT_PRIVATE_PEOPLE || join(REPO, 'dshqqbot', '.qqbot', 'private-people.json')
if (existsSync(peopleFile)) {
  try {
    for (const p of JSON.parse(readFileSync(peopleFile, 'utf8'))) {
      for (const k of ['qq', 'wx', 'douyin']) if (p?.[k]) localIds.add(String(p[k]))
      if (p?.name && String(p.name).length >= 2) localIds.add(String(p.name))
    }
  } catch (e) { warn(`读取 ${peopleFile} 失败：${e?.message ?? e}`) }
} else if (STRICT) {
  warn(`没有 ${peopleFile}，跳过「真实账号」扫描（strict 下建议先建这份名单）`)
}

// 另外从本机的会话台账/通讯录里再收一批 id（防止名单文件没列的账号漏网）
for (const extra of [
  join(REPO, 'dshqqbot', '.qqbot', 'xtc-peers.json'),
  join(REPO, 'xtc-bridge', 'people.json'),
]) {
  if (!existsSync(extra)) continue
  try {
    const j = JSON.parse(readFileSync(extra, 'utf8'))
    const walk = (v) => {
      if (typeof v === 'string' && /^[0-9A-Za-z_-]{6,64}$/.test(v) && /\d/.test(v)) localIds.add(v)
      else if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') { for (const [k, vv] of Object.entries(v)) { walk(k); walk(vv) } }
    }
    walk(j)
  } catch { /* 忽略 */ }
}
// 8 位以上纯数字句柄（openid 尾号、xtcId 之类）也算隐私，别写进包里
const NUMERIC_ID_RE = /(?:^|[^0-9])(\d{8,12})(?![0-9])/

const hits = []
let scanned = 0
// 打包机路径硬闸门：真实仓库/模型/用户目录盘符路径不得出现在包内代码或配置里。
const MACHINE_PATH_STRICT = /["'`][A-Za-z]:[\\/]+(?!\.\.\.)(?:qqbot|Ollama|Users[\\/]+[A-Za-z0-9_.\-]*[A-Za-z0-9])/i
// config.json 是显式声明 _portable 并由 manager.py rebase 的数据文件（selftest-pack-contents 另有绑定断言）。
const PORTABLE_PATH_OK = new Set(['services/compute/config.json'])
// 群管理登录用的是腾讯网页登录的公开固定 appid（非 Bot 凭据）；其余硬编码数字 AppID 一律拦截。
const PUBLIC_WEB_APPID_FILES = new Set(['dist/features/qun-admin.js', 'dist/features/qun-login.js'])
const APPID_LITERAL = /(?:const\s+APPID\s*=\s*|app_?id\s*[:=]\s*)['"]?(\d{8,12})['"]?/gi
for (const rel of (packed || [])) {
  if (!TEXT_EXT.test(rel)) continue
  const abs = join(REPO, rel.split('/').join(sep))
  if (!existsSync(abs)) continue
  let txt = ''
  try {
    if (statSync(abs).size > 4 * 1024 * 1024) continue
    txt = readFileSync(abs, 'utf8')
  } catch { continue }
  scanned += 1
  for (const [re, label] of SECRET_PATTERNS) {
    if (re.test(txt)) hits.push(`${rel}: ${label}`)
  }
  if (!rel.endsWith('.md') && !/^scripts\/selftest-/.test(rel)) {
    if (!PORTABLE_PATH_OK.has(rel)) {
      for (const line of txt.split('\n')) {
        if (/^\s*(\*|\/\/|#|<!--)/.test(line)) continue
        if (MACHINE_PATH_STRICT.test(line)) { hits.push(`${rel}: 含打包机盘符路径`); break }
      }
    }
    if (!PUBLIC_WEB_APPID_FILES.has(rel)) {
      const m = APPID_LITERAL.exec(txt)
      if (m && !/^(?:0+|1+|9+|1234567890?)$/.test(m[1])) hits.push(`${rel}: 含硬编码数字 AppID`)
      APPID_LITERAL.lastIndex = 0
    }
  }
  // 2026-12-19（可迁移性）：作者机的用户名/盘符也是一种泄露，别人看到作者盘符、
  // 用户目录前缀就知道这是谁的机器。脚本目录也一样扫——它会被打进 npm 包。
  // 2026-12-20 修：原来 `([A-Za-z0-9_.\-]+)` 会把文档里已脱敏的 `C:\Users\...\.cache`
  //   里的 `...` 当成用户名，报出「含本机用户目录「...」」这种假硬伤（5 条里有 4 条是它）。
  //   真正的泄露至少有一个字母数字，且不会全由点/横线组成。
  for (const m of txt.matchAll(/[A-Za-z]:[\\/]+Users[\\/]+([A-Za-z0-9_.\-]+)/g)) {
    if (!/[A-Za-z0-9]/.test(m[1])) continue        // `...` / `-` 这种是脱敏占位，不是用户名
    hits.push(`${rel}: 含本机用户目录「${m[1]}」`)
  }
  for (const id of localIds) {
    if (id.length >= 6 && txt.includes(id)) hits.push(`${rel}: 含本机真实账号/姓名「${id.slice(0, 4)}…」`)
  }
  if (rel.endsWith('.md')) {
    const m = txt.match(NUMERIC_ID_RE)
    if (m) hits.push(`${rel}: 出现疑似账号数字「${m[0]}」`)
  }
}
if (hits.length) {
  for (const h of hits.slice(0, 12)) fail(`内容泄露：${h}`)
} else if (!packed) {
  warn('内容扫描跳过（没有打包清单可扫）—— 这不等于「包里干净」，只是这次没扫')
} else if (scanned === 0) {
  warn(`内容扫描 0 个文本文件（清单 ${packed.length} 条里没有可扫的文本）—— 检查一下 files 字段是否写错`)
} else {
  ok(`内容扫描通过（${scanned} 个文本文件，无 token/私钥/本机账号）`)
}

// ── 3. 兼容性 ───────────────────────────────────────────────────────────────
const ENTRY_FILES = ['index.js', 'entry.js', 'settings-host.js', 'install.mjs', 'dist/gateway/bootstrap.js',
  'dshqqbot/.qqbot-extensions/lib/private-guard.mjs', 'dshqqbot/.qqbot-extensions/live/persona.mjs']
let syntaxOk = 0
let syntaxChecked = 0
for (const f of ENTRY_FILES) {
  const abs = join(REPO, f)
  if (!existsSync(abs)) continue
  syntaxChecked += 1
  try {
    execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' })
    syntaxOk += 1
  } catch (e) {
    const msg = String(e?.stderr || e?.message || e)
    // 2026-12-18 修：子进程被沙箱/杀软拒绝（EPERM / EACCES）根本不是语法错误，
    // 旧版把它当成「语法错误」报出来，会让人去查一个不存在的语法 bug。
    if (/EPERM|EACCES|spawnSync/i.test(msg)) {
      warn(`语法检查未能执行：${f} —— 子进程被拒绝（${msg.split('\n')[0].trim()}）。这是环境限制，不是语法错误`)
      syntaxChecked -= 1
    }
    else {
      fail(`语法错误：${f}\n${msg.slice(0, 400)}`)
    }
  }
}
// 只有真的全部检查通过才打 ✓（旧版这行无条件打印，等于永远绿灯）
if (syntaxOk === syntaxChecked && syntaxChecked > 0) ok(`入口语法检查通过（${syntaxOk} 个文件）`)
else if (syntaxChecked === 0) warn('入口语法检查一个都没跑成（环境限制）')
else if (syntaxOk > 0) warn(`入口语法检查部分通过（${syntaxOk}/${syntaxChecked}）`)

// 本机 profile 依赖写法（npm 绝对盘符 file:/link: → pnpm 拼路径 → 安全模式）
// 2026-12-20 修三处：
//   1) 原来路径写死 profiles\web，但运行中的可能是 desktop —— 坑 60：路径写死等于常年在查一个静止目录
//   2) 原来只认 file:，link:F:/... 直接放行。第三方插件正好用 link:
//   3) 原来 catch 后 warn「跳过」，读失败被当成「没问题」；现在如实说没查到
const appData = process.env.APPDATA || ''
if (appData) {
  const profRoot = join(appData, 'dsh-desktop', 'harness', 'profiles')
  const activeName = (process.env.DSH_PROFILE || '').trim()

  // 扫全部 profile：运行中的有问题要判红，其它 profile 有问题只提醒。
  // 只查运行中的一个是不够的 —— 本轮那个 bug 恰好藏在一个没在跑的 profile 里，
  // 一旦它被启用就直接进安全模式。
  let all = []
  try {
    all = readdirSync(profRoot)
      .map((n) => ({ name: n, pkg: join(profRoot, n, 'package.json') }))
      .filter((x) => existsSync(x.pkg))
  } catch { all = [] }

  if (!all.length) {
    warn('没有找到任何本机 profile，绝对路径检查未执行（不是通过）')
  } else {
    const badActive = []
    const badIdle = []
    let scanned = 0
    for (const { name, pkg } of all) {
      try {
        const man = JSON.parse(readFileSync(pkg, 'utf8'))
        const deps = { ...(man.dependencies || {}), ...(man.devDependencies || {}) }
        const bad = Object.entries(deps).filter(([, v]) => typeof v === 'string' && /^(file|link):[A-Za-z]:[\\/]/.test(v))
        scanned += 1
        const isActive = activeName ? name === activeName : false
        for (const [k, v] of bad) (isActive ? badActive : badIdle).push(`${name}/${k}=${v}`)
      } catch (error) {
        warn(`读取本机 profile 失败（${name}）：${error?.message ?? error}`)
      }
    }
    if (badActive.length) {
      const msg = `运行中的 profile 有绝对盘符 file:/link: 依赖（会进安全模式）：${badActive.join(', ')} → 跑 node scripts/dsh-profile-links.mjs --home <home> --profile <name>`
      if (STRICT) fail(msg)
      else warn(msg)
    }
    if (badIdle.length) {
      // 不在运行，不会立刻出事，但一旦启用就会；按警告处理，不因它判红
      warn(`未启用的 profile 也有绝对盘符依赖（启用即会进安全模式）：${badIdle.join(', ')}`)
    }
    if (!badActive.length && scanned > 0) {
      ok(`profile 依赖写法正常（扫了 ${scanned} 个 profile，均无绝对盘符 file:/link:${badIdle.length ? '；其中未启用的有残留，见警告' : ''}）`)
    }
  }
}

// 写死的本机绝对路径（只警告，列出来慢慢清）
const ABS_PATH_RE = /["'`]([A-Za-z]:[\\/][^"'`\n]{3,})["'`]/
const absOffenders = []
for (const rel of (packed || [])) {
  if (!TEXT_EXT.test(rel) || rel.endsWith('.md')) continue
  const abs = join(REPO, rel.split('/').join(sep))
  if (!existsSync(abs)) continue
  let txt = ''
  try { txt = readFileSync(abs, 'utf8') } catch { continue }
  let n = 0
  for (const line of txt.split('\n')) {
    if (/^\s*(\*|\/\/|#)/.test(line)) continue
    // 系统目录（Windows 字体 / Program Files）不算「作者本机路径」，允许作为兜底
    const sysLine = line.indexOf('Windows') >= 0 || line.indexOf('Program Files') >= 0
    if (!sysLine && ABS_PATH_RE.test(line)) n += 1
  }
  if (n) absOffenders.push(`${relative(REPO, abs).split(sep).join('/')}（${n} 处）`)
}
if (absOffenders.length) {
  warn(`代码里还有 ${absOffenders.length} 个文件写着本机绝对路径（别人机器上会失效，建议逐步改成从 import.meta.url 推）：${absOffenders.slice(0, 6).join('、')}${absOffenders.length > 6 ? ' …' : ''}`)
} else {
  ok('没有写死的本机绝对路径')
}

// ── 4. 新用户可用性：默认人设/世界观 ─────────────────────────────────────────
const personaFile = join(REPO, 'dshqqbot', '.qqbot-extensions', 'live', 'persona.mjs')
if (existsSync(personaFile)) {
  const t = readFileSync(personaFile, 'utf8')
  const hasDefaultName = /j\?\.name\s*\|\|\s*'[^']+'/.test(t)
  const hasDefaultSpecies = /j\?\.species\s*\|\|\s*'[^']+'/.test(t)
  const hasCore = /j\?\.core[^\n]*(\|\||:)\s*'[^']+'/.test(t)
  if (!(hasDefaultName && hasDefaultSpecies && hasCore)) fail('persona.mjs 缺少内置默认人设（新用户会没有性格/世界观）')
  else ok('默认人设齐全（名字 / 种族 / 性格 都有内置兜底）')
} else {
  fail('缺少 live/persona.mjs')
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log('')
if (warns.length) {
  console.log(`⚠ 警告 ${warns.length} 条：`)
  for (const w of warns) console.log(`  - ${w}`)
}
if (fails.length) {
  console.error(`\n✗ 发版检查未通过（${fails.length} 条硬伤）：`)
  for (const f of fails) console.error(`  - ${f}`)
  // 2026-12-19：以前只打前 12 条，剩下的悄悄吞掉（报 12 条、实际 13 条），排错时会以为已经修完。
  if (fails.length > 12) console.error(`  …… 另有 ${fails.length - 12} 条未列出（上面已修掉的会递减，别只盯着前 12 条）`)
  process.exit(1)
}

// 2026-12-18 修：旧版到这里就无条件打「✅ 通过」。
// 但警告里可能藏着「打包清单没扫」「7 个入口语法一个都没跑成」——
// 那时打绿灯等于骗人。所以：只要出现过「未执行」类警告，就不给发布结论。
const NOT_RUN = /未执行|跳过|未能|没跑成/
const skipped = warns.filter((w) => NOT_RUN.test(w))
if (skipped.length) {
  console.error(`\n⚠ 发版检查「未完成」（${skipped.length} 项没真正执行，不能据此放行）`)
  console.error('   这些是环境限制或缺少前置条件，不代表代码有问题，但也不代表没问题：')
  for (const s of skipped) console.error(`  - ${s}`)
  console.error('\n   请在能正常跑 child_process 的环境里重跑，或明确加 --no-pack 接受降级检查。')
  process.exit(2)
}
console.log(`\n✅ 发版检查通过${STRICT ? '（strict）' : ''}：可以 npm publish / 提 market PR`)
