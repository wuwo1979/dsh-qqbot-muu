#!/usr/bin/env node
/**
 * security-check.mjs —— 仓库级安全 / 隐私审计（2026-11-30 规范化进发布流程）
 *
 * 定位：
 *   - `release-check.mjs` 管「npm 包里有没有泄漏」；
 *   - `check-pack-privacy.mjs` 管「打包内容」；
 *   - 这里补上「仓库本身」：凭证文件有没有被 git 跟踪、关键忽略项在不在、
 *     有没有把路径拼进 shell、面板路由有没有绕过同源闸门、临时目录是否全部登记。
 *
 * 用法：
 *   node scripts/security-check.mjs            # 人读摘要
 *   node scripts/security-check.mjs --json     # 机器读
 * 输出：out/reports/security-<日期>.json（可直接归档/对比）
 * 退出码：有 hard 失败 → 1；只有 warn → 0（但会列出来）
 */
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const JSON_OUT = process.argv.includes('--json')
const rows = []
const add = (level, id, title, detail) => rows.push({ level, id, title, detail: detail || '' })

// 2026-12-13：补上运行时数据目录 —— `.qqbot` 下有抓取页/附件/聊天记录（都是本机数据、已 gitignore），
// 扫它会误报里面的 token 文本，把 CI 卡死。备份/.cache 同理。
const SKIP_DIRS = new Set(['.git', '.models', 'node_modules', '.pnpm-store', 'out', 'logs', 'secrets', 'archive', '.trae', '.workbuddy', '.venv-draw', '.upload', '.uploads', 'dist-cache', '.tools', 'tmp', '.tmp', '.qqbot', '.cache', '.tmp-img', 'backups'])
// 允许清单：本机网关 key 文件、文档里的示例、测试夹具、以及"拼出来"的令牌不当作泄漏
const ALLOW_FILES = [/^services\/gateway\/clients\.json$/, /^dshqqbot\/douyin-signing-key\.json$/, /^docs\//, /\.md$/, /\.(test|spec)\.mjs$/, /^scripts\/(release-all|check-secrets|archive-secrets)\.mjs$/, /^qqbot-mod\/scripts\/(privacy|bili-ops)-test\.mjs$/]
const TEXT_EXT = /\.(mjs|js|cjs|ts|json|md|yml|yaml|py|ps1|sh|txt|example|toml)$/i

function walk(dir, depth = 0, out = []) {
  if (depth > 6) return out
  let ents = []
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      walk(join(dir, e.name), depth + 1, out)
    } else if (e.isFile()) out.push(join(dir, e.name))
  }
  return out
}

// 1) 明文凭证扫描（只扫文本，密钥格式 + 常见字段赋值）
const SECRET_PATTERNS = [
  { re: /\bsk-[A-Za-z0-9_-]{12,}/, name: '疑似 API Key (sk-)' },
  { re: /\bghp_[A-Za-z0-9]{20,}/, name: 'GitHub token (ghp_)' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, name: 'Slack token' },
  { re: /-----BEGIN (RSA |EC )?PRIVATE KEY-----/, name: '私钥' },
  { re: /\b(api[_-]?key|secret|password|token)\s*[:=]\s*['"]([^'"]{16,})['"]/i, name: '硬编码凭证字段', allowConcat: true },
]
const hits = []
for (const f of walk(ROOT)) {
  if (!TEXT_EXT.test(f)) continue
  const rel = relative(ROOT, f).split('\\').join('/')
  if (ALLOW_FILES.some((re) => re.test(rel))) continue
  if (/\.(example|sample)\./i.test(f)) continue
  let txt = ''
  try { const st = statSync(f); if (st.size > 2 * 1024 * 1024) continue; txt = readFileSync(f, 'utf8') } catch { continue }
  for (const p of SECRET_PATTERNS) {
    const m = txt.match(p.re)
    if (!m) continue
    // "拼出来"的值（'xxx' + var）不是泄漏
    if (p.allowConcat && /\+\s*[A-Za-z_$]/.test(String(m[2] || m[0]))) continue
    const line = txt.slice(0, m.index).split(/\r?\n/).length
    hits.push({ file: rel, line, kind: p.name })
  }
}
add(hits.length ? 'hard' : 'ok', 'secrets', '源码里没有明文凭证',
  hits.length ? hits.slice(0, 8).map((h) => `${h.file}:${h.line} ${h.kind}`).join('\n') : '扫描 ' + walk(ROOT).filter((f) => TEXT_EXT.test(f)).length + ' 个文本文件')

// 2) git 跟踪的凭证类文件必须为 0
let tracked = ''
try { tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }) } catch { tracked = '' }
const suspicious = tracked.split(/\r?\n/).filter(Boolean)
  // 只看"数据/凭证"类文件；名字里带 token/secret 的脚本不是凭证。
  // 运行时签名材料允许留在本机供签名使用，但绝不能随源码/包提交。
  .filter((f) => /(cookie|credential|signing-key|\.pem$|\.key$|id_rsa)/i.test(f) || /(^|\/)(token|secret)s?\.(json|txt|env)$/i.test(f))
  .filter((f) => !/(example|sample|\.md$)/i.test(f))
add(suspicious.length ? 'hard' : 'ok', 'git-cred', 'git 没有跟踪凭证文件',
  suspicious.length ? suspicious.slice(0, 10).join('\n') : '已检查 ' + tracked.split(/\r?\n/).filter(Boolean).length + ' 个跟踪文件')

// 3) .gitignore 关键项
let gi = ''
try { gi = readFileSync(join(ROOT, '.gitignore'), 'utf8') } catch { /* 没有就是问题 */ }
const need = ['/secrets/', '/douyin-cookie.json', '/gate.json', '/tmp/', '/.cache/', '/logs/', '/.screenshots/']
// 白名单式 .gitignore（第一行有效内容就是 *）已经默认忽略一切，不再逐项要求
const blanket = gi.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).includes('*')
const missing = blanket ? [] : need.filter((x) => !gi.split(/\r?\n/).some((l) => l.trim() === x))
add(missing.length ? 'hard' : 'ok', 'gitignore', '.gitignore 覆盖了凭证与临时目录',
  missing.length ? '缺少：' + missing.join(' , ') : (blanket ? '白名单式忽略（* + !）已覆盖全部本地文件' : need.join(' ')))

// 4) 不把路径拼进 shell（命令注入面）
const shellHits = []
for (const rel of ['settings-host.js', 'entry.js', 'index.js']) {
  const p = join(ROOT, rel)
  if (!existsSync(p)) continue
  const txt = readFileSync(p, 'utf8')
  const lines = txt.split(/\r?\n/)
  lines.forEach((l, i) => {
    if (/(spawn|exec|execSync|execFileSync)\(/.test(l) && /shell:\s*true/.test(l)) shellHits.push(`${rel}:${i + 1} shell:true`)
    if (/-Command/.test(l) && /\+/.test(l)) shellHits.push(`${rel}:${i + 1} -Command 拼字符串`)
  })
}
add(shellHits.length ? 'hard' : 'ok', 'shell', '没有把变量拼进 shell 命令', shellHits.join('\n') || '扫描 settings-host.js / entry.js / index.js')

// 5) 面板里的 raw http handler 是否都走了 route()（同源闸门）
let raw = 0
const sh = join(ROOT, 'settings-host.js')
if (existsSync(sh)) {
  const txt = readFileSync(sh, 'utf8')
  raw = (txt.match(/webServer\.(get|post|put|delete|all)\s*\(/g) || []).length
}
add(raw > 0 ? 'warn' : 'ok', 'fence', '面板路由统一走 route() 同源闸门',
  raw > 0 ? `发现 ${raw} 处直接挂 webServer.*（可能绕过 refuseUntrusted，请改用 route()）` : '没有绕过 route() 的裸 handler')

// 6) 临时目录必须登记进 config/storage.json
let areas = []
try { areas = JSON.parse(readFileSync(join(ROOT, 'config', 'storage.json'), 'utf8')).areas || [] } catch { /* ignore */ }
const osPats = areas.flatMap((a) => a.osTemp || [])
const declared = osPats.map((p) => String(p).replace(/\*+$/, ''))
const codeFiles = walk(ROOT).filter((f) => /\.(mjs|js|py)$/.test(f))
const undeclared = new Set()
for (const f of codeFiles) {
  let t = ''
  try { if (statSync(f).size > 1024 * 1024) continue; t = readFileSync(f, 'utf8') } catch { continue }
  const ms = t.match(/tmpdir\(\)[^\n]{0,40}?['"`]([A-Za-z0-9_-]+)-/g) || []
  for (const m of ms) {
    const pre = m.replace(/.*['"`]/, '').replace(/-$/, '')
    if (pre && !declared.some((d) => d && (pre.startsWith(d) || d.startsWith(pre) || pre.includes(d)))) undeclared.add(pre + '-*')
  }
}
add(undeclared.size ? 'warn' : 'ok', 'tmp-decl', '系统临时文件都有登记（config/storage.json）',
  undeclared.size ? '未登记前缀：' + Array.from(undeclared).join(' , ') + '（加进 storage.json 的 osTemp）' : '已登记：' + osPats.join(' '))

// 7) 高危目录是不是忽略/只本地
const dirs = ['.qqbot', '.models', 'vision-cache', '.screenshots', 'tmp']
const badDirs = dirs.filter((d) => existsSync(join(ROOT, d)) && !gi.includes('/' + d + '/') && !gi.includes('/' + d) && tracked.includes(d))
add(badDirs.length ? 'warn' : 'ok', 'dirs', '本地产物目录没有进 git', badDirs.join(' , ') || dirs.join(' '))

// ── 输出 ────────────────────────────────────────────────────────────────
const hard = rows.filter((r) => r.level === 'hard')
const warn = rows.filter((r) => r.level === 'warn')
const report = { at: new Date().toISOString(), root: ROOT, hard: hard.length, warn: warn.length, rows }
try {
  const dir = join(ROOT, 'out', 'reports')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'security-' + new Date().toISOString().slice(0, 10) + '.json'), JSON.stringify(report, null, 1), 'utf8')
} catch { /* 报告写不了不影响结论 */ }

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log('\n=== qqbot 安全 / 隐私审计 ===\n')
  const icon = { ok: '✓', warn: '⚠', hard: '✗' }
  for (const r of rows) {
    console.log(`${icon[r.level]} ${r.title}`)
    if (r.detail && r.level !== 'ok') console.log(r.detail.split('\n').map((l) => '    ' + l).join('\n'))
  }
  console.log(`\n${rows.length - hard.length - warn.length} 通过 / ${warn.length} 提醒 / ${hard.length} 必须修`)
  console.log('报告：out/reports/security-' + new Date().toISOString().slice(0, 10) + '.json\n')
}
process.exitCode = hard.length ? 1 : 0
