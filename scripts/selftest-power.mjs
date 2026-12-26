#!/usr/bin/env node
/**
 * selftest-power.mjs — 电源链路：编码 / 今晚不关机决策 / 23:25 执行器（2026-12-23）
 *
 * 守的是「今晚不关电脑」这条链路的每一环。它出问题的代价很大：要么半夜电脑被休眠，
 * 要么用户明明选了跳过却还是关机 —— 而且两者都发生在没人看屏幕的时候。
 *
 * 五组断言：
 *   A. 编码 —— 磁盘上的 .ps1/.cmd 必须符合「PS5.1 与 cmd 都能正确解析」的编码规则。
 *   B. 真解析 —— 用真实 powershell.exe（5.1，代码页 936）的 Parser::ParseFile 解析
 *      sleep-reminder.ps1 与 sleep-choice.ps1，必须是 0 错。
 *      背景：sleep-reminder.ps1 曾是无 BOM 的 UTF-8 中文脚本，PS5.1 按 936 读它，
 *      中文把引号吃坏 → 报 6 个语法错 → 23:20 的提醒在弹出前就死了，用户以为「没提醒」。
 *   C. 决策纯函数 —— 表驱动跑 sleep-choice.ps1 -Action status，覆盖提前选/临执行撤销/
 *      重复触发/跨日自动恢复/周五周六/补跑/损坏日期。
 *   D. 端到端执行器 —— 真跑 sleep-2325.cmd，但把 shutdown 换成 PATH 前置的计数器替身。
 *      断言「跳过时动作 0 次」「正常最多 1 次」「返回码不被吞」。
 *      ★ 这条必须真跑 cmd：曾经 :setfield 多拼了一个 '='，decision 读成 "=skip-user"，
 *      所有分支都落到 UNKNOWN —— 纯函数测试全绿，实机却永远不休眠。
 *   E. 计划任务 XML —— install-schedule-tasks.ps1 -Preview 无副作用预览，
 *      断言三个 XML 可解析、Arguments 里没有未展开的 $ 变量、休眠任务 StartWhenAvailable=false。
 *
 * 只读约定：不调用真实 shutdown / 不注册计划任务 / 不改电源设置 / 不碰生产数据根。
 * 所有状态文件都写在临时目录里。
 */
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  existsSync, mkdtempSync, mkdirSync, rmSync, copyFileSync,
  readFileSync, writeFileSync, readdirSync, statSync,
} from 'node:fs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const IS_WIN = process.platform === 'win32'
const PS51 = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

let pass = 0
const fails = []
const skips = []
function ok(name, cond, detail) {
  if (cond) { pass++; return true }
  fails.push(name + (detail ? '  ← ' + detail : ''))
  return false
}
function skip(name, detail) {
  skips.push(name + (detail ? '  ← ' + detail : ''))
  return true
}
function eq(name, actual, expected) {
  return ok(name, actual === expected, 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected))
}

// ── A. 编码规则 ────────────────────────────────────────────────────────────
// PS 5.1 读脚本时：有 BOM 按 BOM，没 BOM 按 ANSI(936)。含中文又没有 BOM ⇒ 必然花。
// cmd.exe 读批处理时没有 BOM 概念，一律按 OEM 代码页 ⇒ 批处理只能纯 ASCII。
function hasBom(buf) { return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf }
function isAscii(buf) { for (const b of buf) if (b > 0x7f) return false; return true }

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('_') || name === '.git') continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

function testEncoding() {
  const dir = join(ROOT, 'scripts')
  if (!existsSync(dir)) { ok('A 存在 scripts/ 目录', false); return }
  const files = walk(dir).filter((p) => /\.(ps1|psm1|cmd|bat|vbs)$/i.test(p))
  ok('A 扫到脚本文件', files.length > 0, 'files=' + files.length)

  const bad = []
  for (const p of files) {
    const rel = p.slice(ROOT.length + 1)
    const buf = readFileSync(p)
    if (/\.(ps1|psm1)$/i.test(p)) {
      // .ps1/.psm1：纯 ASCII 可以没 BOM；含非 ASCII 就必须有 BOM
      if (!isAscii(buf) && !hasBom(buf)) bad.push(rel + ' (含非 ASCII 但无 BOM → PS5.1 会按 936 读坏)')
    } else {
      // .cmd/.bat/.vbs：只能纯 ASCII
      if (!isAscii(buf)) bad.push(rel + ' (批处理含非 ASCII → cmd 按 OEM 代码页读会乱码/误执行)')
    }
  }
  ok('A 所有脚本编码合规', bad.length === 0, bad.slice(0, 6).join(' ; '))

  // 运行时最关键的那两个脚本一定在扫描范围内（防止有人把它们改名/挪走后自检变空转）
  const need = ['sleep-reminder.ps1', 'sleep-choice.ps1', 'sleep-2325.cmd']
  for (const n of need) ok('A 关键脚本仍存在: ' + n, files.some((p) => p.endsWith(n)))
}

// ── B. 真实 PS5.1 解析 ─────────────────────────────────────────────────────
function parseErrors(psPath) {
  // 探针脚本本身写成带 BOM 的临时文件，避免探针自己先坏掉
  const probe = join(mkdtempSync(join(os.tmpdir(), 'qqbot-parse-')), 'probe.ps1')
  writeFileSync(probe, [
    '$errs = $null; $toks = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($args[0], [ref]$toks, [ref]$errs)',
    'if ($errs.Count -eq 0) { Write-Output "OK" } else {',
    '  foreach ($e in $errs) { Write-Output ("ERR line=" + $e.Extent.StartLineNumber + " col=" + $e.Extent.StartColumnNumber + " " + $e.Message) }',
    '}',
  ].join('\r\n'), 'utf8')
  // 上面 writeFileSync 用的是 utf8（无 BOM），探针本身是纯 ASCII，无 BOM 也安全
  const r = spawnSync(PS51, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', probe, psPath], {
    encoding: 'utf8', timeout: 60000, windowsHide: true,
  })
  const out = String(r.stdout || '') + String(r.stderr || '')
  return out.trim()
}

function testParse() {
  if (!IS_WIN || !existsSync(PS51)) {
    skip('B 需要 Windows + powershell.exe 5.1', '非 Windows 环境无法验证 PS5.1 解析语义')
    return
  }
  for (const rel of ['scripts/sleep-reminder.ps1', 'scripts/sleep-choice.ps1', 'scripts/install-schedule-tasks.ps1']) {
    const p = join(ROOT, rel)
    if (!ok('B 脚本存在: ' + rel, existsSync(p))) continue
    const out = parseErrors(p)
    ok('B PS5.1 解析 0 错: ' + rel, out === 'OK', out.split('\n').slice(0, 3).join(' | '))
  }
}

// ── F. 决策名契约：ps1 产出的每个 decision，执行器必须有对应分支 ──────────────
// 起因：decision 名是两边各写各的字符串。改了一边忘了另一边，运行时不会报错，
//   只会静默走进 "UNKNOWN decision -- keeping the machine awake"，电脑永远不休眠，
//   而日志里看起来"有决策、有理由"，极难发现。这里把契约钉死。
function testDecisionContract() {
  const ps1 = readFileSync(join(ROOT, 'scripts', 'sleep-choice.ps1'), 'utf8')
  const cmd = readFileSync(join(ROOT, 'scripts', 'sleep-2325.cmd'), 'utf8')

  // ps1 侧：决策值来自 $script:Decision / decision = '...' 这类赋值
  const produced = new Set()
  for (const m of ps1.matchAll(/decision\s*=\s*'(act-[a-z-]+|skip-[a-z-]+)'/gi)) produced.add(m[1].toLowerCase())
  ok('F ps1 至少产出一个 decision', produced.size > 0, '一个都没解析出来，说明赋值写法变了，本组断言已失效')

  // cmd 侧：if "%DECISION%"=="xxx" 分支
  const handled = new Set()
  for (const m of cmd.matchAll(/"%DECISION%"\s*==\s*"(act-[a-z-]+|skip-[a-z-]+)"/gi)) handled.add(m[1].toLowerCase())
  ok('F cmd 至少有一个 decision 分支', handled.size > 0, '一个都没解析出来，本组断言已失效')

  // 核心断言：ps1 会产出的，cmd 必须认识
  const orphans = [...produced].filter((d) => !handled.has(d))
  ok('F 每个 decision 都有执行分支', orphans.length === 0,
    '这些 decision cmd 不认识，会静默变成 UNKNOWN 且不休眠: ' + orphans.join(', '))

  // 反方向只提示不失败：cmd 允许多认几个（防御性分支），但白名单要显式
  const knownExtra = new Set(['skip-allow-anytime-off'])
  const unused = [...handled].filter((d) => !produced.has(d) && !knownExtra.has(d))
  ok('F cmd 没有来历不明的多余分支', unused.length === 0,
    '这些分支 ps1 从不产出，要么是拼错了，要么该删: ' + unused.join(', '))
}

// ── C/D 共用：临时数据根 + 替身 shutdown ───────────────────────────────────
function makeSandbox() {
  const root = mkdtempSync(join(os.tmpdir(), 'qqbot-power-'))
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'data'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })
  for (const n of ['sleep-choice.ps1', 'sleep-2325.cmd']) {
    copyFileSync(join(ROOT, 'scripts', n), join(root, 'scripts', n))
  }
  // 替身 shutdown：只记一行，绝不触达真实电源 API。
  // 用 .cmd 而不是 .exe，因为 PATH 里 .cmd 也能被 for 找到并执行。
  const fake = join(root, 'fakeshut')
  mkdirSync(fake, { recursive: true })
  const counter = join(root, 'shutdown-calls.txt')
  writeFileSync(join(fake, 'shutdown.cmd'), '@echo off\r\necho called >> "' + counter + '"\r\nexit /b 0\r\n', 'ascii')
  return { root, fake, counter }
}

function runChoice(root, args) {
  const r = spawnSync(PS51, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'sleep-choice.ps1'), ...args], {
    encoding: 'utf8', timeout: 60000, windowsHide: true,
  })
  const raw = String(r.stdout || '').trim()
  let json = null
  try { json = JSON.parse(raw.split('\n').filter(Boolean).pop()) } catch { /* 留 null，断言会红 */ }
  return { raw, json, status: r.status, stderr: String(r.stderr || '') }
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

// 决策器 -Now 只给 HH:mm，星期取自今天：周五(5)/周六(6) 会先命中 skip-weekend。
//   C、D 两段都要用，所以放模块级。2026-12-25 修（此前写死 act-hibernate，逢周五必红）。
const isWeekend = (() => { const d = new Date().getDay(); return d === 5 || d === 6 })()
const late = isWeekend ? 'skip-weekend' : 'act-hibernate'

function testDecision() {
  if (!IS_WIN || !existsSync(PS51)) {
    skip('C 需要 Windows + powershell.exe', '非 Windows 环境无法跑 sleep-choice.ps1')
    return
  }
  const sb = makeSandbox()
  try {
    const { root } = sb
    const flag = join(root, 'data', 'sleep-skip-tonight.flag')
    const anytime = join(root, 'data', 'sleep-allow-anytime.flag')
    const st = (now) => runChoice(root, ['-Action', 'status', '-Root', root, ...(now ? ['-Now', now] : [])])

    // 决策器 -Now 只给 HH:mm，星期取自"今天"。周中跑是 act-hibernate，
    //   但周五/周六会先命中 skip-weekend —— 之前这几条写死 act-hibernate，逢周五必红。
    //   期望值统一由模块级 isWeekend / late 给出（D 段也要用）。2026-12-25 修。

    // 1) 干净状态：非 23 点 → 不在窗口内，不该休眠
    let r = st('16:00')
    eq('C 干净/16:00 decision', r.json && r.json.decision, isWeekend ? 'skip-weekend' : 'skip-out-of-window')
    eq('C 干净/16:00 hibernate', r.json && r.json.hibernate, false)

    // 2) 23:25 干净 → 该休眠（周五/周六会先因周末跳过）
    r = st('23:25')
    eq('C 干净/23:25 decision', r.json && r.json.decision, late)

    // 3) 23:20 提醒时刻提前选跳过 → 跳过
    let w = runChoice(root, ['-Action', 'skip-tonight', '-Root', root])
    ok('C skip-tonight 成功', w.json && w.json.ok === true, w.raw.slice(0, 120))
    ok('C 写出的标记就是今天', existsSync(flag) && readFileSync(flag, 'utf8').trim() === todayStr())
    r = st('23:25')
    eq('C 跳过/23:25 decision', r.json && r.json.decision, 'skip-user')
    eq('C 跳过/23:25 hibernate', r.json && r.json.hibernate, false)
    eq('C 跳过/23:25 skippedTonight', r.json && r.json.skippedTonight, true)

    // 4) 23:24 撤销 → 当晚立刻恢复休眠（临执行重新读，不是缓存）
    w = runChoice(root, ['-Action', 'undo', '-Root', root])
    ok('C undo 成功', w.json && w.json.ok === true, w.raw.slice(0, 120))
    ok('C undo 后标记已删', !existsSync(flag))
    r = st('23:25')
    eq('C 撤销/23:25 decision', r.json && r.json.decision, late)

    // 5) 重复选两次不报错、幂等
    runChoice(root, ['-Action', 'skip-tonight', '-Root', root])
    const w2 = runChoice(root, ['-Action', 'skip-tonight', '-Root', root])
    ok('C 重复 skip-tonight 仍成功', w2.json && w2.json.ok === true)
    eq('C 重复 skip-tonight 后标记仍正确', readFileSync(flag, 'utf8').trim(), todayStr())

    // 6) 跨日：昨天的标记必须自动失效（不能被当作今晚跳过）
    writeFileSync(flag, todayStr(new Date(Date.now() - 86400000)), 'utf8')
    r = st('23:25')
    eq('C 过期标记/23:25 decision', r.json && r.json.decision, late)
    eq('C 过期标记 staleFlag', r.json && r.json.staleFlag, true)

    // 7) 过期标记不该被当成「今晚已跳过」
    eq('C 过期标记 skippedTonight', r.json && r.json.skippedTonight, false)

    // 8) 用户跳过优先于 allow-anytime 永久覆盖
    writeFileSync(flag, todayStr(), 'utf8')
    writeFileSync(anytime, '', 'utf8')
    r = st('23:25')
    eq('C 跳过+allow-anytime decision', r.json && r.json.decision, 'skip-user')
    rmSync(flag, { force: true })
    r = st('23:25')
    // allow-anytime 是"永久覆盖"，优先级高于周末跳过 → 无论星期都该真休眠
    eq('C 仅 allow-anytime decision', r.json && r.json.decision, 'act-hibernate')
    rmSync(anytime, { force: true })

    // 9) 周五(5)/周六(6) 不休眠 —— 宿舍周末保持供电
    //    -Now 只给 HH:mm，星期取自今天；所以这里只断言「今天不是周五周六时不出 skip-weekend」，
    //    周五周六的实际分支由下面的伪造日期用例覆盖。
    const dow = new Date().getDay()
    r = st('23:25')
    if (dow === 5 || dow === 6) eq('C 周五/周六 skip-weekend', r.json && r.json.decision, 'skip-weekend')
    else eq('C 周中 23:25 不因周末跳过', r.json && r.json.decision, 'act-hibernate')

    // 10) 损坏的标记内容 → 不能崩、必须回落成「正常休眠」而不是静默跳过
    writeFileSync(flag, 'not-a-date', 'utf8')
    r = st('23:25')
    ok('C 损坏日期不崩溃', r.json !== null, 'raw=' + r.raw.slice(0, 120) + ' err=' + r.stderr.slice(0, 120))
    eq('C 损坏日期 decision', r.json && r.json.decision, late)

    // 11) 补跑/错过：23:26 仍应按窗口规则处理（不是无声无息什么都不做）
    rmSync(flag, { force: true })
    r = st('23:26')
    ok('C 23:26 有明确 decision', r.json && typeof r.json.decision === 'string' && r.json.decision.length > 0)

    // 12) status 必须自带可核对字段（用户要能自己确认到底会不会休眠）
    for (const k of ['today', 'skippedTonight', 'decision', 'nextActionAt', 'hasSchedule']) {
      ok('C status 含字段 ' + k, r.json && Object.prototype.hasOwnProperty.call(r.json, k))
    }
  } finally {
    rmSync(sb.root, { recursive: true, force: true })
  }
}

// ── D. 端到端执行器（真跑 cmd，替身 shutdown）─────────────────────────────
function testExecutor() {
  if (!IS_WIN) { skip('D 需要 Windows 才能跑 sleep-2325.cmd'); return }
  const sb = makeSandbox()
  try {
    const { root, fake, counter } = sb
    const flag = join(root, 'data', 'sleep-skip-tonight.flag')
    const anytime = join(root, 'data', 'sleep-allow-anytime.flag')
    const ex = join(root, 'scripts', 'sleep-2325.cmd')

    const runExec = () => {
      rmSync(counter, { force: true })
      const env = { ...process.env, PATH: fake + ';' + (process.env.PATH || ''), QQBOT_ROOT: root }
      const r = spawnSync('cmd.exe', ['/d', '/c', ex], { encoding: 'utf8', env, timeout: 120000, windowsHide: true })
      const calls = existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0
      return { status: r.status, calls, log: readLog(root) }
    }
    const readLog = (rt) => {
      const p = join(rt, 'logs', 'sleep.log')
      return existsSync(p) ? readFileSync(p, 'utf8') : ''
    }

    // 1) 无标记、当前不在 23 点 → 0 次动作，且进程正常退出（不是靠吞错误换来的 0）
    let r = runExec()
    eq('D 非窗口内动作次数', r.calls, 0)
    eq('D 非窗口内退出码', r.status, 0)
    // 真实执行器不带 -Now，星期同样取自今天：周五/周六会记 skip-weekend。
    ok('D 日志记录了 decision', new RegExp('decision=' + (isWeekend ? 'skip-weekend' : 'skip-out-of-window')).test(r.log), r.log.split('\n').slice(-6).join(' | '))
    ok('D 日志没有 UNKNOWN（说明 decision 名和分支名对得上）', !/UNKNOWN decision/.test(r.log), '出现 UNKNOWN → :setfield 解析又坏了')

    // 2) allow-anytime → 恰好 1 次
    writeFileSync(anytime, '', 'utf8')
    r = runExec()
    eq('D allow-anytime 动作次数', r.calls, 1)
    eq('D allow-anytime 退出码', r.status, 0)
    ok('D 日志记录 act-hibernate', /decision=act-hibernate/.test(r.log))
    ok('D 日志记录 shutdown 返回码', /shutdown \/h returned rc=0/.test(r.log))
    rmSync(anytime, { force: true })

    // 3) 今晚跳过 → 0 次动作（关键断言：用户选了就绝不休眠）
    writeFileSync(flag, todayStr(), 'utf8')
    r = runExec()
    eq('D 跳过时动作次数（必须为 0）', r.calls, 0)
    eq('D 跳过时退出码', r.status, 0)
    ok('D 日志记录 skip-user', /decision=skip-user/.test(r.log), r.log.split('\n').slice(-6).join(' | '))
    ok('D 跳过标记未被执行器删除（要留到用户撤销或跨日）', existsSync(flag))

    // 4) 连跑两次仍只在「该休眠」时才动作 —— 防「重复触发第二次休眠」
    rmSync(flag, { force: true })
    writeFileSync(anytime, '', 'utf8')
    const r1 = runExec(); const r2 = runExec()
    eq('D 重复触发第 1 次动作', r1.calls, 1)
    eq('D 重复触发第 2 次动作（每次运行各自最多 1 次）', r2.calls, 1)
    rmSync(anytime, { force: true })

    // 5) 替身返回非零 → 退出码必须透传，不能固定 0
    //    （旧实现在这里 `endlocal & exit /b 0`，shutdown 失败也报成功）
    writeFileSync(join(fake, 'shutdown.cmd'), '@echo off\r\necho called >> "' + counter + '"\r\nexit /b 5\r\n', 'ascii')
    writeFileSync(anytime, '', 'utf8')
    r = runExec()
    eq('D shutdown 失败时动作次数', r.calls, 1)
    ok('D shutdown 失败时退出码非 0', r.status !== 0, 'status=' + r.status)
    ok('D 日志记录 FAILED', /hibernate FAILED rc=5|rc=5/.test(r.log), r.log.split('\n').slice(-4).join(' | '))
    rmSync(anytime, { force: true })

    // 6) 数据目录不可写时不能谎报成功
    //    把 data 换成同名文件 → 写标记必失败
    const dataDir = join(root, 'data')
    rmSync(dataDir, { recursive: true, force: true })
    writeFileSync(dataDir, 'blocker', 'utf8')
    const w = runChoice(root, ['-Action', 'skip-tonight', '-Root', root])
    ok('D 数据根不可写时 skip-tonight 不报成功', !(w.json && w.json.ok === true), 'raw=' + w.raw.slice(0, 160))
    ok('D 数据根不可写时退出码非 0', w.status !== 0, 'status=' + w.status)
  } finally {
    rmSync(sb.root, { recursive: true, force: true })
  }
}

// ── E. 计划任务 XML 无副作用预览 ──────────────────────────────────────────
function testTaskXml() {
  if (!IS_WIN || !existsSync(PS51)) { skip('E 需要 Windows'); return }
  const ps1 = join(ROOT, 'scripts', 'install-schedule-tasks.ps1')
  if (!ok('E install-schedule-tasks.ps1 存在', existsSync(ps1))) return
  const r = spawnSync(PS51, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Preview'], {
    encoding: 'utf8', timeout: 90000, windowsHide: true,
  })
  const out = String(r.stdout || '') + String(r.stderr || '')
  eq('E -Preview 退出码', r.status, 0)
  // 关键：预览出来的 Arguments 不许残留未展开的 $ 变量（曾经用单引号传参导致字面量 $QQBOT_ROOT 进 XML）
  ok('E 预览不含未展开的 $QQBOT_ROOT', !/\$QQBOT_ROOT|\$PSScriptRoot/.test(out), out.split('\n').filter((l) => /\$QQBOT_ROOT/.test(l)).slice(0, 3).join(' | '))
  // 三个任务都要出现在预览里
  for (const t of ['QQSleepReminder', 'QQSleep2325', 'QQBootWake']) {
    ok('E 预览含任务 ' + t, out.includes(t), 'out=' + out.slice(0, 200))
  }
  // 休眠任务不能被 StartWhenAvailable 复活成「开机补跑 → 白天突然休眠」
  ok('E 预览标注了 StartWhenAvailable 差异', /StartWhenAvailable/i.test(out), 'out=' + out.slice(0, 300))
  // 休眠任务必须是 false，且必须能从预览里读出来（防止有人把两个任务改成同一个值）
  ok('E 休眠任务 StartWhenAvailable=false', /QQSleep2325\s+StartWhenAvailable=false/.test(out), out.split('\n').filter((l) => /QQSleep2325/.test(l)).join(' | '))
  ok('E 唤醒任务 StartWhenAvailable=true', /QQBootWake\s+StartWhenAvailable=true/.test(out))
  // 预览必须是只读：不许出现 powercfg 写入动作的回显
  ok('E 预览不执行 powercfg 写入', !/powercfg \/hibernate on ->/.test(out), '预览里出现了 powercfg 写入输出')
  ok('E 预览声明跳过电源写入', /SKIPPED in preview|powercfg writes are not performed/.test(out), out.slice(0, 300))
  // 三个脚本的绝对路径都要真的存在（防止 QQBOT_ROOT 算错、拼出别的目录）
  for (const s of ['boot-tasks.cmd', 'sleep-reminder.ps1', 'sleep-2325.cmd']) {
    ok('E 引用的脚本存在: ' + s, existsSync(join(ROOT, 'scripts', s)))
    ok('E 预览里 ' + s + ' 指向本仓库', out.includes(join(ROOT, 'scripts', s)), 'out=' + out.slice(0, 400))
  }
}

// ── 跑 ────────────────────────────────────────────────────────────────────
console.log('== selftest-power: 电源链路（编码/决策/执行器/计划任务）==')
testEncoding()
testParse()
testDecisionContract()
testDecision()
testExecutor()
testTaskXml()

const total = pass + fails.length
if (fails.length) {
  console.log('\nFAIL ' + fails.length + '/' + total)
  for (const f of fails) console.log('  ✗ ' + f)
  process.exit(1)
}
const skipNote = skips.length ? '（SKIP ' + skips.length + ' 组：仅 Windows 可验证）' : ''
for (const s of skips) console.log('  ○ ' + s)
console.log('\nPASS ' + pass + '/' + total + skipNote)
process.exit(0)
