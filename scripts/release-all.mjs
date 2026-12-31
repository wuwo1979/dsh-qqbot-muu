#!/usr/bin/env node
/**
 * release-all.mjs —— 一条命令走完「本地 CI → 隐私闸门 → 提交 → 推 GitHub → 打 tag/Release → 发 npm → 同步市场条目」
 *
 *   node scripts/release-all.mjs --check     # 只跑本地 CI + 隐私闸门（推之前必过）
 *   node scripts/release-all.mjs             # 全流程（默认）
 *   node scripts/release-all.mjs --dry-run   # 除推送/发布外全做，打印将执行的动作
 *
 * 设计约束：
 *   - 本地先跑完与 .github/workflows/ci.yml 完全一致的检查，任何一项红就立刻停，绝不推上去等 GitHub 报错；
 *   - 令牌来源：secrets/github.txt → GH_TOKEN / GITHUB_TOKEN / GITHUB_PERSONAL_ACCESS_TOKEN / GH_PAT
 *     → git credential；**逐个打 /user 校验**，谁先通过用谁（不能先到先用，旧环境变量会遮住文件里的好令牌）；
 *   - 推送首选 git push（本地/远端 SHA 一致、历史线性）；git push 不可用才走 REST API，
 *     且 REST 之后立刻把本地 ref 对齐远端 —— 否则下次必然 non-fast-forward；
 *   - npm 回查直连 registry（带缓存穿刺），传播延迟容忍 3 分钟；409/previously staged 视为「已发布待传播」；
 *   - 最后一步独立复核 GitHub main/tag/Release/npm/市场 PR，任何一项对不上就红；
 *   - 幂等：版本已发过就跳过 npm；tag/Release 已存在就跳过创建；
 *   - 不弹 Git Credential Manager 账号选择框（GIT_TERMINAL_PROMPT=0 + GIT_ASKPASS）。
 */
import { createHash } from 'node:crypto'
import { execSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, rmSync, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

// 2026-12-12 修：compareRegistryTarball() 里用了 TMP，但脚本从头到尾没定义过它 ——
//   于是每次「已发布过同一版本」的路径都会在 try/catch 里抛 ReferenceError，
//   被吞成「比对异常：TMP is not defined」，把一次正常发布误报成「注册表里可能是旧构建」。
//   这里补上系统临时目录（优先 TMP/TEMP，Windows 上一定有；再回退 os.tmpdir()）。
const TMP = process.env.TMP || process.env.TEMP || tmpdir()

const REPO = 'wuwo1979/dsh-qqbot-muu'
const FORK = 'wuwo1979/awesome-dsh-plugin'
const UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin'
let MARKET_BRANCH = 'release/dsh-qqbot-muu-v' + JSON.parse(readFileSync('package.json','utf8')).version
let NPM_PENDING = ''
let STAGE_ID = ''
let MARKET_PR_USED = 0
const MARKET_PR = 28442   // 0 = 每次新开 PR；>0 表示复用该 PR 号（沿用其 head 分支，避免重复申请）
const MARKET_FILE = 'data/plugins/wuwo1979__dsh-qqbot-muu.yml'
const LOCAL_MARKET = 'submission/data/plugins/wuwo1979__dsh-qqbot-muu.yml'

// --resume-market 只继续已发布且 GitHub/npm/本地三份完整性校验一致的版本。
const RESUME = process.argv.includes('--resume-market')
const CHECK_ONLY = process.argv.includes('--check')
const DRY = process.argv.includes('--dry-run')
if (RESUME && (DRY || CHECK_ONLY)) throw Error('续跑与检查参数互斥')
const IS_WIN = process.platform === 'win32'

const c = { ok: '\x1b[32m✓\x1b[0m', bad: '\x1b[31m✗\x1b[0m', dim: '\x1b[90m', end: '\x1b[0m' }
const step = (t) => console.log(`\n\x1b[1m── ${t}\x1b[0m`)
const ok = (t) => console.log(`  ${c.ok} ${t}`)
const warn = (t) => console.log(`  \x1b[33m!\x1b[0m ${t}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const die = (t, detail) => {
  console.error(`  ${c.bad} ${t}${detail ? '\n' + String(detail).trim().split('\n').slice(0, 12).map((l) => '    ' + l).join('\n') : ''}`)
  console.error('\n本地检查没过，什么都没推。修完重新跑同一条命令即可。')
  process.exit(1)
}

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: IS_WIN, ...opts })
  if (r.status !== 0) {
    const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim()
    const e = new Error(`${cmd} ${args.join(' ')} 失败（exit ${r.status}）`)
    e.detail = out
    throw e
  }
  return String(r.stdout || '')
}
const tryRun = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: IS_WIN, ...opts })
  return { ok: r.status === 0, out: String(r.stdout || ''), err: String(r.stderr || ''), status: r.status }
}

// ── 1) 本地 CI（与 .github/workflows/ci.yml 同款 + 发版闸门）────────────────
step('1/8 本地 CI（语法 / 市场条目 / 包隐私 / 安全隐私审计 / 发版闸门）')
const checks = [
  ['语法 index.js', () => run(process.execPath, ['--check', 'index.js'])],
  ['语法 install.mjs', () => run(process.execPath, ['--check', 'install.mjs'])],
  ['市场条目预检', () => run(process.execPath, ['scripts/check-submission.mjs'])],
  ['npm 包隐私自检', () => run(process.execPath, ['scripts/check-pack-privacy.mjs'])],
  // 2026-12-13：纯逻辑自测（排队合并 / 去重 / 梗信号 / 伤人话兜底），不连 QQ、不碰数据根
  // 2026-12-19：不再在这里手抄脚本名。原来这一份清单比 package.json 的少
  //   selftest-session-title / selftest-chat-parse / selftest-draw-privacy 三条，
  //   另有 4 个 privacy、2 个 style 自测从来没进过任何清单 ⇒ 三条链路各有各的真相。
  // 现在统一取 scripts/flows.mjs 的 SUITES 表（-g core = 纯离线、几十秒、不连真模型）。
  // 用 group 而不是 all：local-models 那条要 26s 且会监听假后端、local-llm 会打真 ollama，
  // 发版闸门只需要"纯逻辑没被改坏"这一层的信号。
  ['自测（与 GitHub CI 相同的核心与离线四组：core/local/privacy/style）',
    () => run(process.execPath, ['scripts/flows.mjs', 'selftest', '-g', 'core,local,privacy,style'])],
  // 2026-11-30 规范化：仓库级安全/隐私审计（凭证扫描 / 跟踪文件 / 忽略项 / shell 注入 / 同源闸门 / 临时目录登记）
  ['安全与隐私审计', () => run(process.execPath, ['scripts/security-check.mjs'])],
  ['发版闸门（strict）', () => run(process.execPath, ['scripts/release-check.mjs', '--strict'])]
]
for (const [name, fn] of (RESUME ? checks.slice(0,3) : checks)) {
  try { fn(); ok(name) } catch (e) { die(`${name} 失败`, e.detail || e.message) }
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const VERSION = pkg.version
const TAG = `v${VERSION}`
const TGZ = `dsh-qqbot-muu-${VERSION}.tgz`
console.log(`  ${c.dim}版本 ${VERSION}${c.end}`)

// ── 发布闸门：并发/版本（用户 2026-11-20 要求）─────────────────────────────
//   ① 同一时间只允许一个发布进程（锁文件 + pid 存活判断，30 分钟视为陈旧锁）；
//   ② 版本必须严格大于 npm 上的 latest，且不能是已存在过的版本（npm / git tag 任一已存在就停）；
//   ③ 版本必须有实际内容（CHANGELOG 里要有这一版的一节）。
{
  const LOCK = 'tmp/release.lock'
  const { mkdirSync, rmSync, readFileSync: rf, writeFileSync: wf } = await import('node:fs')
  if (!CHECK_ONLY) {
    mkdirSync('tmp', { recursive: true })
    if (existsSync(LOCK)) {
      let info = null
      try { info = JSON.parse(rf(LOCK, 'utf8')) } catch { /* 坏锁当陈旧锁 */ }
      const age = info?.at ? Date.now() - info.at : Infinity
      let alive = false
      if (info?.pid) {
        try { process.kill(info.pid, 0); alive = true } catch { alive = false }
      }
      if (alive && age < 30 * 60_000) die(`另一个发布流程正在跑（pid=${info.pid}），等它结束再来`)
      rmSync(LOCK, { force: true })
    }
    wf(LOCK, JSON.stringify({ pid: process.pid, at: Date.now(), version: VERSION }))
    process.on('exit', () => { try { rmSync(LOCK, { force: true }) } catch { /* ignore */ } })
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { rmSync(LOCK, { force: true }) } catch { /* ignore */ } ; process.exit(130) })
  }

  // 版本必须比 npm latest 新
  if (!RESUME) {
  const view = tryRun('npm', ['view', 'dsh-qqbot-muu', 'version', '--silent'])
  const latest = String(view.out || '').trim()
  if (view.ok && latest) {
    const cmp = (a, b) => {
      const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0)
        if (d) return d
      }
      return 0
    }
    if (cmp(VERSION, latest) <= 0) die(`版本 ${VERSION} 不比 npm 上的 ${latest} 新 —— 每次发布只能是新版本号`)
  }

  // 同版本已发过（npm 或 tag）→ 停
  if (tryRun('npm', ['view', `dsh-qqbot-muu@${VERSION}`, 'version', '--silent']).ok) die(`npm 上已经有 ${VERSION} 这个版本了，换个版本号`)
  if (tryRun('git', ['rev-parse', '-q', '--verify', `refs/tags/${TAG}`]).ok) die(`本地已经打过 tag ${TAG}，换个版本号`)

  // 必须有内容：CHANGELOG 里要有这一版
  const cl = existsSync('CHANGELOG.md') ? readFileSync('CHANGELOG.md', 'utf8') : ''
  if (!new RegExp(`^##\\s*` + VERSION.replace(/\./g, '\\.') + `\\b`, 'm').test(cl)) {
    die(`CHANGELOG.md 里没有 ${VERSION} 这一节 —— 每次发布都要写清这次改了什么`)
  }
  if (!CHECK_ONLY) ok('发布闸门：无并发、版本号是新的、CHANGELOG 有内容')
  }
}

if (CHECK_ONLY) {
  console.log('\n✅ 本地检查全绿（--check 模式，未推送）')
  process.exit(0)
}

// ── 2) 令牌（不弹窗）────────────────────────────────────────────────────
step('2/8 取令牌（secrets/ → 环境变量 → git credential，逐个校验）')
/** 仓库根：脚本在 <root>/scripts 下 */
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 从 secrets/*.txt 里捞令牌（这些文件不入库；内容可以是纯令牌，也可以带注释） */
function readSecretToken(names, re) {
  for (const n of names) {
    const p = join(REPO_ROOT, 'secrets', n)
    try {
      const raw = readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
      const m = raw.match(re)
      if (m) return { tok: m[0], src: `secrets/${n}` }
    } catch { /* 没这个文件 / 没权限就试下一个 */ }
  }
  return null
}
/**
 * 2026-12-02 主人指正：令牌的标准位置就是 secrets/，旧流程压根没读它。
 * 这里收集**全部候选**再逐个打 /user 校验，谁先通过用谁 —— 不能"先到先用"：
 * 本机环境里的 GITHUB_PERSONAL_ACCESS_TOKEN 是旧值，旧的先到先用会把它当权威，
 * 于是明明 secrets/github.txt 里有能用的，也照样报"令牌过期/无效"。
 */
async function pickGithubToken() {
  const cands = []
  const seen = new Set()
  const push = (src, tok) => { const t = String(tok || '').trim(); if (t && !seen.has(t)) { seen.add(t); cands.push({ src, tok: t }) } }
  const secRe = /github_pat_[A-Za-z0-9_]{20,}|gh[ps]_[A-Za-z0-9]{30,}/
  for (const n of ['github.txt', 'gh.txt', 'github-token.txt', 'gh-token.txt', 'github_pat.txt']) {
    try {
      const raw = readFileSync(join(REPO_ROOT, 'secrets', n), 'utf8').replace(/^\uFEFF/, '')
      const m = raw.match(secRe)
      if (m) push(`secrets/${n}`, m[0])
    } catch { /* 没这个文件 / 无权限访问 → 换下一个来源 */ }
  }
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'GH_PAT']) {
    const v = String(process.env[k] || '').trim()
    if (/^(gh[ps]_|github_pat_)/.test(v)) push(`env:${k}`, v)
  }
  // Windows 下 spawnSync(shell:true) 会丢 stdin，必须用 execSync 喂协议行；GCM 没配就 20s 超时跳过。
  try {
    const out = execSync('git credential fill', { input: 'protocol=https' + String.fromCharCode(10) + 'host=github.com' + String.fromCharCode(10) + String.fromCharCode(10), encoding: 'utf8', timeout: 20000 })
    const m = /password=(.+)/.exec(out)
    if (m) push('git-credential', m[1])
  } catch { /* 没配 / 需要交互 → 跳过 */ }
  if (!cands.length) die('拿不到 GitHub 令牌', '把令牌写进 secrets/github.txt（一行即可），或设 GH_TOKEN / GITHUB_PERSONAL_ACCESS_TOKEN。')
  if (!cands.some((c) => c.src.startsWith('secrets/'))) {
    warn('secrets/github.txt 读不到（不存在或无访问权限），改为尝试其他来源')
  }
  const tried = []
  for (const c of cands) {
    let r
    try { r = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${c.tok}`, 'User-Agent': 'dsh-qqbot-muu-release' } }) }
    catch (e) { tried.push(`${c.src}=网络错误`); continue }
    if (!r.ok) { tried.push(`${c.src}=HTTP ${r.status}`); continue }
    const j = await r.json().catch(() => ({}))
    ok(`令牌有效：${j.login || '(未知账号)'}（来源 ${c.src}）`)
    return c.tok
  }
  die('所有 GitHub 令牌都被拒绝', `已尝试：${tried.join('，')}。把新令牌写进 secrets/github.txt（一行即可），或设 GH_TOKEN。`)
}

function npmToken() {
  const env = String(process.env.NPM_TOKEN || '').trim()
  if (/^npm_[A-Za-z0-9]{20,}$/.test(env)) { ok('用 NPM_TOKEN'); return env }
  for (const p of ['npm.txt', 'npm-token.txt']) {
    const hit = readSecretToken([p], /npm_[A-Za-z0-9]{20,}/)
    if (hit) { ok(`用 ${hit.src}`); return hit.tok }
  }
  return ''
}

const TOK = await pickGithubToken()
const H = { Authorization: `Bearer ${TOK}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'dsh-qqbot-muu-release' }
async function api(path, init = {}) {
  const r = await fetch(`https://api.github.com${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } })
  const t = await r.text()
  let j = null
  try { j = t ? JSON.parse(t) : null } catch { j = t }
  return { ok: r.ok, status: r.status, j }
}

/**
 * 把市场 PR 分支重建成「upstream main + 一条条目提交」。
 *
 * 旧流程只 PUT 文件、分支历史一直攒着；上游 main 一动，长命分支就变成 dirty，
 * 但发布验收只看「PR 是 open」——于是出现「脚本说全过、市场 PR 其实合不进去」。
 * 按版本建分支。重试遇到完全一致的条目时复用，禁止强推覆盖已有分支。
 */
async function rebuildMarketBranch(ymlText, allowForce = false) {
  const existing = await api(`/repos/${FORK}/git/ref/heads/${MARKET_BRANCH}`)
  if (existing.ok) {
    const head = existing.j.object.sha
    const file = await api(`/repos/${FORK}/contents/${MARKET_FILE}?ref=${head}`)
    if (file.ok && Buffer.from(file.j.content,'base64').equals(Buffer.from(ymlText))) return head
    if (!allowForce) throw new Error('同版本市场分支内容不同，停止覆盖')
  }
  else if (existing.status !== 404) throw new Error('无法核对市场分支')
  const baseRef = await api(`/repos/${UPSTREAM}/git/ref/heads/main`)
  if (!baseRef.ok) throw new Error(`读不到 upstream main（HTTP ${baseRef.status}）`)
  const baseSha = baseRef.j.object.sha
  const baseCommit = await api(`/repos/${UPSTREAM}/git/commits/${baseSha}`)
  if (!baseCommit.ok) throw new Error(`读不到 upstream main commit（HTTP ${baseCommit.status}）`)
  const blob = await api(`/repos/${FORK}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: Buffer.from(ymlText, 'utf8').toString('base64'), encoding: 'base64' }),
  })
  if (!blob.ok) throw new Error(`建 blob 失败（HTTP ${blob.status}）`)
  const tree = await api(`/repos/${FORK}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({
      base_tree: baseCommit.j.tree.sha,
      tree: [{ path: MARKET_FILE, mode: '100644', type: 'blob', sha: blob.j.sha }],
    }),
  })
  if (!tree.ok) throw new Error(`建 tree 失败（HTTP ${tree.status}）`)
  const commit = await api(`/repos/${FORK}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: `chore(submission): dsh-qqbot-muu ${TAG}`,
      tree: tree.j.sha,
      parents: [baseSha],
    }),
  })
  if (!commit.ok) throw new Error(`建 commit 失败（HTTP ${commit.status}）`)
  const ref = await api(`/repos/${FORK}/git/refs/heads/${MARKET_BRANCH}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.j.sha, force: !!allowForce }),
  })
  if (!ref.ok) {
    const created = await api(`/repos/${FORK}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${MARKET_BRANCH}`, sha: commit.j.sha }),
    })
    if (!created.ok) throw new Error(`更新市场分支失败（HTTP ${ref.status}/${created.status}）`)
  }
  return commit.j.sha
}

// ── git 推送辅助：令牌只经 GIT_ASKPASS 传递，绝不出现在命令行 / URL / 日志里 ──
function gitWithToken(args, token) {
  const dir = join(process.cwd(), 'tmp')
  try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
  const ap = join(dir, 'askpass.cmd')
  try {
    writeFileSync(ap, '@echo off\r\necho ' + token, 'ascii')
    return spawnSync('git', args, { encoding: 'utf8', shell: IS_WIN, env: { ...process.env, GIT_ASKPASS: ap, GIT_TERMINAL_PROMPT: '0' } })
  } finally {
    try { rmSync(ap, { force: true }) } catch { /* ignore */ }
  }
}
function gitPushMain(token) {
  const r = gitWithToken(['-c', 'credential.helper=', 'push', `https://github.com/${REPO}.git`, 'HEAD:main'], token)
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` }
}
function gitFetchMain(token) {
  const r = gitWithToken(['fetch', '--no-tags', `https://github.com/${REPO}.git`, 'main'], token)
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}` }
}
/** 取本地 git 里某个 blob 的原始字节（二进制安全；不存在返回 null） */
function gitBlob(sha) {
  if (!sha) return null
  const r = spawnSync('git', ['cat-file', 'blob', sha], { maxBuffer: 256 * 1024 * 1024 })
  return r.status === 0 ? r.stdout : null
}
/** 直查注册表（带缓存穿刺）。npm 索引有约 1 分钟传播延迟，`npm view` 会读到旧索引。 */
async function registryVersion(v) {
  try {
    const r = await fetch(`https://registry.npmjs.org/dsh-qqbot-muu/${v}?ts=${Date.now()}`, { headers: { 'Cache-Control': 'no-cache' } })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}


// ── 3) 提交（有改动才提交）──────────────────────────────────────────────
function runWithNpmAuth(args) {
  const nt=npmToken()
  if (!nt) die('未配置 npm 令牌')
  const authFile = join(TMP, 'qqbot-publish-'+process.pid+'.npmrc')
  writeFileSync(authFile, '//registry.npmjs.org/:' + '_auth' + 'Token=${QQBOT_RELEASE_TOKEN}\n', {mode:0o600,flag:'wx'})
  try {
    return spawnSync('npm', [...args, '--registry=https://registry.npmjs.org'], {
      encoding:'utf8',shell:IS_WIN,stdio:'pipe',env:{...process.env,NPM_CONFIG_USERCONFIG:authFile,QQBOT_RELEASE_TOKEN:nt}
    })
  } finally { rmSync(authFile,{force:true}) }
}

if (!RESUME) {
step('3/8 本地提交')
const dirty = tryRun('git', ['status', '--porcelain']).out.trim()
if (dirty) {
  if (DRY) { ok(`（dry-run）将提交 ${dirty.split('\n').length} 个文件`); }
  else {
    if (process.env.QQBOT_RELEASE_CLEAN === '1') die('工作树有新改动，停止自动提交')
    run('git', ['add', '-A'])
    run('git', ['-c', 'user.name=wuwo1979', '-c', 'user.email=wuwo1979@users.noreply.github.com', 'commit', '-q', '-m', `"release(${TAG}): local CI green"`])
    ok('已提交')
  }
} else ok('工作区干净，跳过提交')

// ── 4) 推送到 main（首选 git push；不可用再走 REST API）────────────────────
step('4/8 推送到 GitHub main')
const headSha = tryRun('git', ['rev-parse', 'HEAD']).out.trim()
const refRes = await api(`/repos/${REPO}/git/ref/heads/main`)
if (!refRes.ok) die('读不到远端 main', JSON.stringify(refRes.j).slice(0, 300))
const remoteSha = refRes.j.object.sha
if (remoteSha === headSha) ok('远端已是最新，跳过推送')
else if (DRY) ok(`（dry-run）将推送 ${headSha.slice(0, 8)} → ${remoteSha.slice(0, 8)}`)
else {
  // 首选 git push：推完本地/远端 SHA 一致，历史线性。
  // 旧版一律用 REST API 造提交 → 远端多一个本地没有的提交，下次 git 操作必然 non-fast-forward（0.1.20 就是这么撞的）。
  let push = gitPushMain(TOK)
  if (!push.ok && /non-fast-forward|rejected|fetch first/i.test(push.out)) {
    warn('远端有本地没有的提交，自动 fetch + rebase 后重试')
    if (gitFetchMain(TOK).ok) {
      const rb = tryRun('git', ['rebase', 'FETCH_HEAD'])
      if (rb.ok) push = gitPushMain(TOK)
      else { tryRun('git', ['rebase', '--abort']); warn('自动 rebase 失败（有冲突），保持原状'); }
    }
  }
  if (push.ok) {
    ok(`main → ${headSha.slice(0, 8)}（git push）`)
  } else {
    warn('git push 不可用，改用 REST API')
    // 远端可能是 API 造的提交（本地没有），所以逐文件比对 blob sha：
    // 远端 tree（recursive）→ path→sha；本地 `git ls-tree -r HEAD` → path→sha；差集即本次要推的文件。
    const remoteTree = await api(`/repos/${REPO}/git/trees/${remoteSha}?recursive=1`)
    if (!remoteTree.ok) die('读不到远端 tree', JSON.stringify(remoteTree.j).slice(0, 200))
    const remoteMap = new Map((remoteTree.j.tree || []).filter((n) => n.type === 'blob').map((n) => [n.path, n.sha]))
    const localList = tryRun('git', ['ls-tree', '-r', '-z', 'HEAD']).out.split(String.fromCharCode(0)).filter(Boolean)
    const localMap = new Map()
    for (const line of localList) {
      const m = /^\d+ blob ([0-9a-f]+)	(.+)$/.exec(line)
      if (m) localMap.set(m[2], m[1])
    }
    const puts = []
    const dels = []
    for (const [path, sha] of localMap) if (remoteMap.get(path) !== sha) puts.push(path)
    for (const path of remoteMap.keys()) if (!localMap.has(path)) dels.push(path)
    console.log(`  ${c.dim}变更：新增/修改 ${puts.length}，删除 ${dels.length}${c.end}`)
    if (!puts.length && !dels.length) ok('内容一致，跳过推送')
    else {
      const tree = []
      for (const path of puts) {
        // 必须用 git 里的 blob 内容（已按 .gitattributes / core.autocrlf 归一成 LF），
        // 不能 readFileSync 直接读工作区 —— 那会把 CRLF 原样推上去，
        // 于是远端每个文件都"整篇重写"，diff 炸成几万行（0.1.21 实测踩过）。
        const blobBuf = gitBlob(localMap.get(path))
        if (!blobBuf) die(`读不到本地 blob：${path}`)
        const blob = await api(`/repos/${REPO}/git/blobs`, { method: 'POST', body: JSON.stringify({ content: blobBuf.toString('base64'), encoding: 'base64' }) })
        if (!blob.ok) die(`上传 blob 失败：${path}`, JSON.stringify(blob.j).slice(0, 200))
        tree.push({ path, mode: '100644', type: 'blob', sha: blob.j.sha })
      }
      for (const path of dels) tree.push({ path, mode: '100644', type: 'blob', sha: null })
      const newTree = await api(`/repos/${REPO}/git/trees`, { method: 'POST', body: JSON.stringify({ base_tree: remoteTree.j.sha, tree }) })
      if (!newTree.ok) die('建 tree 失败', JSON.stringify(newTree.j).slice(0, 200))
      const msg = tryRun('git', ['log', '-1', '--pretty=%B']).out.trim() || `release: ${TAG}`
      const commit = await api(`/repos/${REPO}/git/commits`, { method: 'POST', body: JSON.stringify({ message: msg, tree: newTree.j.sha, parents: [remoteSha] }) })
      if (!commit.ok) die('建 commit 失败', JSON.stringify(commit.j).slice(0, 200))
      const upd = await api(`/repos/${REPO}/git/refs/heads/main`, { method: 'PATCH', body: JSON.stringify({ sha: commit.j.sha, force: false }) })
      if (!upd.ok) die('更新 main 失败', JSON.stringify(upd.j).slice(0, 200))
      ok(`main → ${commit.j.sha.slice(0, 8)}（REST）`)
      // 关键：REST 造出的提交本地没有 → 立刻对齐本地 ref，杜绝下次 non-fast-forward
      if (gitFetchMain(TOK).ok) {
        const u = tryRun('git', ['update-ref', 'refs/heads/main', commit.j.sha])
        if (u.ok) ok('本地 main 已对齐远端（下次推送不会再分叉）')
        else warn('本地 ref 未对齐远端，下次请先 git fetch')
      } else warn('本地 ref 未对齐远端，下次请先 git fetch')
    }
  }
}

// ── 5) tag + Release + 资产 ─────────────────────────────────────────────
step('5/8 GitHub tag / Release')
const tagExists = (await api(`/repos/${REPO}/git/ref/tags/${TAG}`)).ok
const relList = await api(`/repos/${REPO}/releases/tags/${TAG}`)
const relExists = relList.ok
if (tagExists && relExists) ok(`${TAG} 已存在，跳过`)
else if (DRY) ok(`（dry-run）将创建 ${TAG}`)
else {
  const commitSha = (await api(`/repos/${REPO}/git/ref/heads/main`)).j.object.sha
  if (!tagExists) {
    const tagObj = await api(`/repos/${REPO}/git/tags`, { method: 'POST', body: JSON.stringify({ tag: TAG, message: TAG, object: commitSha, type: 'commit' }) })
    if (!tagObj.ok) die('建 tag 失败', JSON.stringify(tagObj.j).slice(0, 200))
    const refObj = await api(`/repos/${REPO}/git/refs`, { method: 'POST', body: JSON.stringify({ ref: `refs/tags/${TAG}`, sha: tagObj.j.sha }) })
    if (!refObj.ok) die('建 tag ref 失败', JSON.stringify(refObj.j).slice(0, 200))
    ok(`tag ${TAG}`)
  }
  const rel = await api(`/repos/${REPO}/releases`, { method: 'POST', body: JSON.stringify({ tag_name: TAG, name: TAG, body: `npm: \`dsh-qqbot-muu@${VERSION}\`\n\n详见 CHANGELOG.md。`, draft: false, prerelease: false }) })
  if (!rel.ok) die('建 Release 失败', JSON.stringify(rel.j).slice(0, 200))
  ok(`Release ${rel.j.html_url}`)
  rmSync(TGZ, { force: true })
  run('npm', ['pack','--ignore-scripts'])
  const buf = readFileSync(TGZ)
  const up = await fetch(`https://uploads.github.com/repos/${REPO}/releases/${rel.j.id}/assets?name=${TGZ}`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) },
    body: buf
  })
  if (!up.ok) die('上传资产失败', String(await up.text()).slice(0, 200))
  ok(`资产 ${TGZ} (${(buf.length / 1048576).toFixed(2)} MB)`)
}

// ── 6) npm 发布（同版本已存在就跳过）──────────────────────────────────────
step('6/8 npm 发布')
const published = !!(await registryVersion(VERSION))
if (published) ok(`${VERSION} 已在 npm，跳过`)
else if (DRY) ok(`（dry-run）将发布 ${VERSION}`)
else {
  if (!existsSync(TGZ)) die('缺少已上传的发布包')
  const r=runWithNpmAuth(['publish',TGZ,'--ignore-scripts','--access','public','--provenance=false'])
  // npm 11 起发布是「异步接收」：PUT 会回 202 + “Your package is being processed”，
  // 注册表里要过几分钟才查得到；这期间重发一定撞 409「Cannot publish over previously staged version」。
  // 2026-12-04 实测：0.1.21/0.1.22 都是 202 之后约 3~4 分钟才出现，脚本原来只等 3 分钟 → 误报失败。
  let isLive = !!(await registryVersion(VERSION))
  if (!isLive) {
    const outTxt = `${r.stdout}\n${r.stderr}`
    const asyncAccepted = /\b202\b/i.test(outTxt) || /being processed/i.test(outTxt)
    // 「Cannot publish over previously published/staged versions」= 这个版本已经在路上，别重发
    const alreadyLive = /previously published versions|previously staged|409 Conflict/i.test(outTxt)
    if (asyncAccepted) ok('npm 已接收（202），正在处理，等它上线（不重发）')
    const maxWait = asyncAccepted || alreadyLive ? 25 * 60_000 : 3 * 60_000
    const t0 = Date.now()
    for (let i = 0; !isLive && Date.now() - t0 < maxWait; i += 1) {
      await new Promise((res) => setTimeout(res, 20000))
      isLive = !!(await registryVersion(VERSION))
      if (!isLive && i > 0 && i % 6 === 0) {
        console.log(`  ${c.dim}…已等 ${Math.round((Date.now() - t0) / 60000)} 分钟，注册表还没同步${c.end}`)
      }
    }
    if (!isLive) {
      const stageId = (/staged with id ([0-9a-f-]{36})/i.exec(outTxt) || [])[1] || ''
      if (stageId) STAGE_ID = stageId
      NPM_PENDING = asyncAccepted || alreadyLive
        ? `${VERSION} 已被 npm 接收但还没同步到注册表（异步发布常有几分钟到十几分钟延迟）。` +
          `别重发（会撞 409）：过几分钟用 npm view dsh-qqbot-muu version 复核即可。`
        : (stageId
          ? `npm 把 ${VERSION} 收进了暂存区（未上线），stage-id=${stageId}。批准：npm stage approve ${stageId}（要 2FA 动态码）。`
          : `npm publish 没成功（exit ${r.status}），注册表里查不到 ${VERSION}。`)
      console.log('  ! ' + NPM_PENDING)
    }
  }
  if (isLive) {
    // 同一版本号可能来自更早一次构建（0.1.14 的教训）：必须确认注册表里就是这次的产物。
    // 只比 sha1 会误判（npm 自己重新打包，gzip 头不同 → sha1 不同但内容一样），
    // 所以先比 sha1，不等再比「文件清单 + 每个文件大小」。
    const want = (() => {
      try {
        return createHash('sha1').update(readFileSync(TGZ)).digest('hex')
      } catch {
        return ''
      }
    })()
    const got = tryRun('npm', ['view', 'dsh-qqbot-muu@' + VERSION, 'dist.shasum']).out.trim()
    if (want && got && want === got) {
      ok('已发布 dsh-qqbot-muu@' + VERSION + '（注册表已核到，tarball 完全一致）')
    } else {
      const same = compareRegistryTarball()
      if (same === true) ok('已发布 dsh-qqbot-muu@' + VERSION + '（sha1 不同但文件清单一致，属 npm 重打包）')
      else {
        NPM_PENDING = 'npm 上 ' + VERSION + ' 的产物与本地产物不一致（' + (same || '无法核对') + '）：注册表里可能是旧构建，请升一个版本重发。'
        console.log('  ! ' + NPM_PENDING)
      }
    }
  }

}
}
if (!DRY && !NPM_PENDING) {
  const meta=await registryVersion(VERSION)
  const rel=await api(`/repos/${REPO}/releases/tags/${TAG}`)
  const asset=rel.j?.assets?.find(a=>a.name===TGZ)
  const bytes=readFileSync(TGZ)
  if (asset?.digest!=='sha256:'+createHash('sha256').update(bytes).digest('hex') ||
      meta?.dist?.integrity!=='sha512-'+createHash('sha512').update(bytes).digest('base64'))
    die('发布包校验失败，禁止切换 latest 和市场')
  ok('GitHub / npm / 本地 tarball 完整性验证通过')
  const tags=await fetch('https://registry.npmjs.org/-/package/dsh-qqbot-muu/dist-tags?ts='+Date.now())
  if (!tags.ok) die('无法读取 latest')
  const latest=(await tags.json()).latest
  if (latest!==VERSION) {
    if (!/^\d+\.\d+\.\d+$/.test(latest) || latest.localeCompare(VERSION,'en',{numeric:true})>0)
      die('拒绝回退 latest')
    const tag=runWithNpmAuth(['dist-tag','add',`dsh-qqbot-muu@${VERSION}`,'latest'])
    if (tag.status!==0) die('latest 更新失败')
  }
  ok(`latest → ${VERSION}`)
}
// 比对「本地 TGZ」与「npm 上该版本真实 tarball」的文件清单（名称 + 字节数）。
// 返回 true=内容一致；false=不一致；字符串=无法核对的原因。
function compareRegistryTarball() {
  try {
    const dir = join(TMP, 'verify-npm')
    try { mkdirSync(dir, { recursive: true }) } catch { /* noop */ }
    try {
      for (const f of readdirSync(dir)) {
        try { rmSync(join(dir, f), { force: true }) } catch { /* noop */ }
      }
    } catch { /* noop */ }
    const packArgs = ['pack', 'dsh-qqbot-muu@' + VERSION, '--pack-destination', dir]
    const r = spawnSync('npm', packArgs, { encoding: 'utf8', shell: IS_WIN })
    if (r.status !== 0) return '拉取注册表 tarball 失败'
    const files = readdirSync(dir).filter((f) => f.endsWith('.tgz'))
    if (!files.length) return '注册表 tarball 没下载到'
    const theirs = join(dir, files[0])
    const a = tarEntries(TGZ)
    const b = tarEntries(theirs)
    if (!a.length || !b.length) return '读不出 tarball 清单'
    if (a.length !== b.length) return '文件数不同（本地 ' + a.length + ' / npm ' + b.length + '）'
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return '文件不一致：本地 ' + a[i] + ' / npm ' + b[i]
    }
    return true
  } catch (e) {
    return '比对异常：' + (e instanceof Error ? e.message : String(e))
  }
}

function tarEntries(file) {
  const r = spawnSync('tar', ['-tvzf', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) return []
  const rows = []
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const m = line.match(/^(\S+)\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/)
    if (!m) continue
    rows.push(m[3].trim() + '|' + m[2])
  }
  rows.sort()
  return rows
}

// ── 7) 市场条目同步（fork 分支 + PR）───────────────────────────────────
step('7/8 插件市场条目同步')
// 0.1.15 起：条目里的 tarball 版本由发布脚本自己对齐，免得每次都要人手改 submission 才能发
try {
  const rawYml = readFileSync(LOCAL_MARKET, 'utf8')
  const fixedYml = rawYml
    .replace(/releases\/download\/v[0-9.]+\//g, `releases/download/${TAG}/`)
    .replace(/dsh-qqbot-muu-[0-9.]+\.tgz/g, `dsh-qqbot-muu-${VERSION}.tgz`)
  if (fixedYml !== rawYml) {
    writeFileSync(LOCAL_MARKET, fixedYml)
    ok(`市场条目 tarball 已对齐 ${TAG}`)
  }
} catch (e) {
  die('改市场条目失败', e instanceof Error ? e.message : String(e))
}

const localYml = readFileSync(LOCAL_MARKET, 'utf8')
const ymlVersion = (/releases\/download\/v([0-9.]+)\//.exec(localYml) || [])[1] || ''
if (ymlVersion && ymlVersion !== VERSION) die(`市场条目 tarball 指向 v${ymlVersion}，与 ${VERSION} 不一致`, '先改 submission/ 下的条目再发布')
if (DRY) ok('（dry-run）将同步市场条目')
else {
  // 复用仍开放的旧 PR 时，必须更新该 PR 自己的 head 分支（不能只 PATCH 标题，否则 PR 内容仍是上一版）。
  let reuse = 0
  if (MARKET_PR) {
    const pr = await api(`/repos/${UPSTREAM}/pulls/${MARKET_PR}`)
    if (pr.ok && pr.j?.state === 'open') {
      if (pr.j?.head?.repo?.full_name === FORK && pr.j?.head?.ref) {
        MARKET_BRANCH = pr.j.head.ref
        reuse = MARKET_PR
      } else {
        warn(`市场 PR #${MARKET_PR} 的 head 不在可更新 fork 上，改为新建 PR`)
      }
    }
  }
  try {
    const branchSha = await rebuildMarketBranch(localYml, !!reuse)
    ok(`市场条目已重建到 upstream main（${MARKET_BRANCH} → ${branchSha.slice(0, 8)}）`)
  } catch (e) {
    die('同步市场条目失败', e instanceof Error ? e.message : String(e))
  }
  const prBody = `市场条目更新到 ${TAG}。

- 条目路径：\`${MARKET_FILE}\`
- tarball：\`${TAG}\` 的 GitHub Release 资产
- npm：https://www.npmjs.com/package/dsh-qqbot-muu/v/${VERSION}
- Release：https://github.com/${REPO}/releases/tag/${TAG}
- 变更：详见仓库 [CHANGELOG.md](https://github.com/${REPO}/blob/${TAG}/CHANGELOG.md)`
  // 复用还是新开：旧 PR 已合并/关闭时必须新开，否则 PATCH 会 422
  if (reuse) {
    await api(`/repos/${UPSTREAM}/pulls/${reuse}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: `dsh-qqbot-muu: ${TAG}`, body: prBody })
    })
    MARKET_PR_USED = reuse
    ok(`PR #${reuse} 标题/正文已更新`)
  } else {
    const pr = await api(`/repos/${UPSTREAM}/pulls`, {
      method: 'POST',
      body: JSON.stringify({
        title: `dsh-qqbot-muu: ${TAG}`,
        head: `${FORK.split('/')[0]}:${MARKET_BRANCH}`,
        base: 'main',
        body: prBody
      })
    })
    if (!pr.ok) {
      // 422 = 这个 head 已经有开着的 PR（上一次发布开过）→ 找到它、改成这次的内容，别再开重
      const exists = /already exists/i.test(JSON.stringify(pr.j || {}))
      if (exists) {
        const q = await api('/repos/' + UPSTREAM + '/pulls?state=open&head=' + encodeURIComponent(FORK.split('/')[0] + ':' + MARKET_BRANCH))
        const found = Array.isArray(q.j) ? q.j[0] : null
        if (found && found.number) {
          await api('/repos/' + UPSTREAM + '/pulls/' + found.number, {
            method: 'PATCH',
            body: JSON.stringify({ title: 'dsh-qqbot-muu: ' + TAG, body: prBody })
          })
          ok('沿用已开的 PR #' + found.number + '，标题/正文已更新到 ' + TAG)
          MARKET_PR_USED = found.number
        } else {
          die('开市场 PR 失败', '分支已存在 PR 但查不到 open 的（' + JSON.stringify(pr.j).slice(0, 200) + '）')
        }
      } else {
        die('开市场 PR 失败', JSON.stringify(pr.j).slice(0, 400))
      }
    }
    if (pr.ok) {
      MARKET_PR_USED = pr.j.number
      ok(`已新开市场 PR #${pr.j.number}：${pr.j.html_url}`)
    }
  }
}

// ── 8) 发布后自动验收（独立复核四处结果，别信中间步骤的自述）──────────────
// 0.1.20 的教训：npm 其实成功了，但脚本的回查读到旧索引 → 报"没成功" → 人去重发 → 撞 409。
// 与其修一条报错，不如最后统一拿事实核对一遍，并给出可点的链接。
step('8/8 发布后自动验收')
if (DRY) {
  ok('（dry-run）跳过验收')
} else {
  const problems = []
  const lines = []

  const finalMain = await api(`/repos/${REPO}/git/ref/heads/main`)
  const localHead = tryRun('git', ['rev-parse', 'HEAD']).out.trim()
  const mainSha = finalMain.ok ? String(finalMain.j.object.sha || '') : ''
  if (!finalMain.ok) problems.push(`读不到远端 main（HTTP ${finalMain.status}）`)
  else if (mainSha !== localHead) problems.push(`远端 main ${mainSha.slice(0, 8)} ≠ 本地 HEAD ${localHead.slice(0, 8)}（有提交没推上去）`)
  else lines.push(`GitHub main      ${mainSha.slice(0, 8)}（与本地一致）`)

  const tagRef = await api(`/repos/${REPO}/git/ref/tags/${TAG}`)
  if (!tagRef.ok) problems.push(`tag ${TAG} 不存在`)
  else lines.push(`GitHub tag       ${TAG}`)

  const rel = await api(`/repos/${REPO}/releases/tags/${TAG}`)
  if (!rel.ok) problems.push(`Release ${TAG} 不存在`)
  else {
    const assets = (rel.j.assets || []).map((a) => a.name)
    if (!assets.includes(TGZ)) problems.push(`Release 缺少资产 ${TGZ}（现有：${assets.join(', ') || '无'}）`)
    else lines.push(`GitHub Release   ${TAG} + ${TGZ}`)
    if (rel.j.html_url) lines.push(`Release 链接     ${rel.j.html_url}`)
  }

  const meta = await registryVersion(VERSION)
  if (!meta) problems.push(`npm 上查不到 ${VERSION}`)
  else {
    const regSha = String(meta?.dist?.shasum || '')
    let localSha = ''
    try { localSha = createHash('sha1').update(readFileSync(TGZ)).digest('hex') } catch { localSha = '' }
    if (regSha) lines.push(`npm              ${VERSION}（shasum ${regSha.slice(0, 12)}…）`)
    else lines.push(`npm              ${VERSION}`)
    if (regSha && localSha && regSha !== localSha) {
      // 不直接判失败：npm 会重打包，shasum 可能不同；与第 6 步一致，只有「文件清单也不同」才算问题
      const same = compareRegistryTarball()
      if (same !== true) problems.push(`npm 上的 tarball 与本地不一致（${same || '无法核对'}）`)
    }
    const tagsRes = await fetch('https://registry.npmjs.org/-/package/dsh-qqbot-muu/dist-tags?ts=' + Date.now())
    const tags = tagsRes.ok ? await tagsRes.json().catch(() => ({})) : {}
    if (String(tags.latest || '') !== VERSION) problems.push(`npm latest 指向 ${tags.latest || '(未知)'}，不是 ${VERSION}`)
    else lines.push(`npm latest       ${VERSION}`)
  }

  const prNum = MARKET_PR_USED || MARKET_PR
  let pr = prNum ? await api(`/repos/${UPSTREAM}/pulls/${prNum}`) : { ok: false, status: 0, j: null }
  // GitHub 的 mergeable 是异步算的：刚建/刚 force 完可能先给 null，等两轮再判
  for (let i = 0; i < 4 && pr.ok && pr.j.mergeable === null; i += 1) {
    await sleep(2000)
    pr = await api(`/repos/${UPSTREAM}/pulls/${prNum}`)
  }
  // 内容冲突（dirty）是硬问题：现场再重建一次分支，别把“合不进去”报成全过
  if (pr.ok && (pr.j.mergeable === false || String(pr.j.mergeable_state || '') === 'dirty')) {
    try {
      await rebuildMarketBranch(localYml)
      await sleep(4000)
      pr = await api(`/repos/${UPSTREAM}/pulls/${prNum}`)
      ok(`市场 PR #${prNum} 冲突，已自动重建分支并重查`)
    } catch (e) {
      problems.push(`市场 PR #${prNum} 冲突且自动重建失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (!prNum) problems.push('这次没拿到市场 PR 编号（上一步没开/没复用成功）')
  else if (!pr.ok) problems.push(`市场 PR #${prNum} 查不到（HTTP ${pr.status}）`)
  else {
    const t = String(pr.j.title || '')
    const mState = String(pr.j.mergeable_state || 'unknown')
    if (pr.j.state !== 'open') problems.push(`市场 PR #${prNum} 状态是 ${pr.j.state}（应为 open）`)
    else if (!t.includes(VERSION)) problems.push(`市场 PR #${prNum} 标题还是「${t}」，没带上 ${VERSION}`)
    else if (pr.j.mergeable === false || mState === 'dirty') problems.push(`市场 PR #${prNum} 仍合不进去（mergeable=${pr.j.mergeable} state=${mState}）`)
    else if (mState === 'unstable') lines.push(`市场 PR          #${prNum} open · ${t}（mergeable，检查待完成）`)
    else if (mState === 'blocked') lines.push(`市场 PR          #${prNum} open · ${t}（待上游审批/检查）`)
    else if (pr.j.mergeable !== true) problems.push(`市场 PR #${prNum} 的 mergeable 还没算出来（state=${mState}），不能当已就绪`)
    else lines.push(`市场 PR          #${prNum} open · ${t}（mergeable=${pr.j.mergeable ?? '计算中'} state=${mState}）`)
  }

  console.log('')
  for (const l of lines) console.log('  ' + l)
  if (problems.length) {
    console.log('')
    for (const p of problems) console.log(`  ${c.bad} ${p}`)
    console.log(`\n${TAG} 已执行，但验收未全过：上面每一条都要么补做、要么人工确认。`)
    process.exitCode = 3
  } else {
    console.log(`\n✅ ${TAG} 验收全过：GitHub main / tag / Release / npm / 市场 PR 全部就位。`)
  }
}

if (NPM_PENDING) {
  console.log(`\n${TAG} 已推 GitHub / Release 已出 / 市场条目已同步。`)
  console.log(`⚠️  npm 还差一步：${NPM_PENDING}`)
  process.exitCode = 2
} else if (!process.exitCode) {
  console.log(`\n${TAG} 全流程完成：本地 CI 全绿 → 已推送 → Release 已出 → npm 已就绪 → 市场条目已同步`)
}
console.log('下一步：到 GitHub Actions 确认这次 push 的 ci 也是绿的（本地跑的是同一套步骤）。')
