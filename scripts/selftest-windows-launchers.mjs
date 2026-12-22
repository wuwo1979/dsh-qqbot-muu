// 2026-12-22 — 启动脚本（.vbs）回归守卫
//
// 起因：仓库根解析的批量改写把 `_fso` 这种以 "_" 开头的变量名写进了十几个
// Windows 启动器。VBScript 变量名不能以 "_" 开头，wscript 直接报
// “无效字符”；ComfyUI 起不来，出图重试时又继承了测试用的临时
// QQBOT_ROOT，于是不停弹“无法找到脚本文件 …\Temp\qqbot-drawgate-…\*.vbs”。
//
// 这里只做静态 + 编译检查，不启动任何服务：
//   1) .vbs 必须纯 ASCII（WSH 按 ANSI 读；UTF-8 中文注释可能吞掉下一行）
//   2) 变量名不能以 "_" 开头（VBScript 语法）
//   3) 用到 QQBOT_ROOT 就必须先定义（不能靠没保证的父进程环境）
//   4) 用 cscript 编译一份“开头就 WScript.Quit”的副本，抓语法错误
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join, relative, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..')

let pass = 0
let fail = 0
const ok = (n, c, d) => {
  if (c) { pass += 1; console.log(`  ✓ ${n}`) } else { fail += 1; console.log(`  ✗ ${n}${d ? `\n      ${d}` : ''}`) }
}

const walk = (dir, out = []) => {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (/^(\.git|node_modules|ComfyUI|\.venv.*|__pycache__|\.tmp.*|models|\.models)$/.test(name)) continue
      walk(p, out)
    } else if (extname(name).toLowerCase() === '.vbs') out.push(p)
  }
  return out
}

// 去掉注释和字符串字面量，只留代码，避免注释里的中文/下划线误报
const codeOnly = (text) => text.split(/\r?\n/).map((line) => {
  let out = ''
  let inStr = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (inStr && line[i + 1] === '"') { i += 1; continue }
      inStr = !inStr
      continue
    }
    if (!inStr && ch === "'") break
    if (!inStr) out += ch
  }
  return out
}).join('\n')

const scanDirs = ['scripts', 'services', 'wechat-bridge', 'xtc-bridge', 'dshqqbot', 'qqbot-mod', 'skills']
  .map((d) => join(REPO, d)).filter((d) => existsSync(d))
const files = [...new Set(scanDirs.flatMap((d) => walk(d)))]

console.log('\n[W1] 启动脚本是 ASCII，且不用非法变量名')
for (const f of files) {
  const rel = relative(REPO, f).replace(/\\/g, '/')
  const buf = readFileSync(f)
  let nonAscii = 0
  for (const b of buf) if (b > 127) nonAscii += 1
  ok(`${rel}: 纯 ASCII（WSH 按 ANSI 解析）`, nonAscii === 0, `发现 ${nonAscii} 个非 ASCII 字节`)

  const text = buf.toString('utf8').replace(/^\uFEFF/, '')
  const code = codeOnly(text)
  const badIds = [...new Set((code.match(/(^|[^A-Za-z0-9_])_[A-Za-z][A-Za-z0-9_]*/g) || [])
    .map((s) => s.replace(/^[^_]*/, '')))]
  ok(`${rel}: 没有以 "_" 开头的变量名`, badIds.length === 0, badIds.join(', '))

  if (/\bQQBOT_ROOT\b/.test(code)) {
    ok(`${rel}: 使用 QQBOT_ROOT 前先定义`, /\bQQBOT_ROOT\s*=/.test(code), '只见使用、没有赋值（若靠父进程环境，启动失败时不会有提示）')
  }
}

// 编译检查：把 WScript.Quit 0 插在 Option Explicit 后（没有就放最前），
// VBScript 会先编译整份脚本再执行，因此语法错误一定会在退出前暴露。
console.log('\n[W2] 每个启动器都能被 cscript 编译（不执行真正动作）')
if (process.platform !== 'win32') {
  console.log('  - 跳过：当前不是 Windows，没有 cscript.exe')
} else {
  const tmp = mkdtempSync(join(tmpdir(), 'qqbot-vbscheck-'))
  try {
    for (const f of files) {
      const rel = relative(REPO, f).replace(/\\/g, '/')
      const text = readFileSync(f, 'utf8').replace(/^\uFEFF/, '')
      const hasOE = /^\s*Option\s+Explicit\b/im.test(text)
      const body = hasOE
        ? text.replace(/^(\s*Option\s+Explicit[^\r\n]*)(\r?\n)?/im, '$1$2WScript.Quit 0$2')
        : `WScript.Quit 0\r\n${text}`
      const cp = join(tmp, rel.replace(/[\\/]/g, '__'))
      writeFileSync(cp, body, 'utf8')
      const r = spawnSync('cscript.exe', ['//nologo', '//B', cp], {
        windowsHide: true, encoding: 'utf8', timeout: 15000,
      })
      const err = String(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(0, 2).join(' | ')
      ok(`${rel}: 编译通过`, r.status === 0, `cscript exit=${r.status} ${err}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
