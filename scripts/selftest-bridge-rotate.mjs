// selftest-bridge-rotate.mjs —— X4-LOG-ROTATE
//
// 两个真问题，各自都用「喂输入 → 断言输出」的方式验，不碰真的 xtc-bridge/bridge.log：
//
// 【问题 1】X4 把"整个历史文件里的崩溃次数"当成"现在还在崩"。
//   实测 2026-12-20：bridge.log 17.2MB / 442680 行 / 7241 次 ModuleNotFoundError，
//   但最后一行写于 21 小时前 —— 崩溃风暴早就停了（X1 的 frida 探测修好了）。
//   X4 却照样报「失败」，而且这个数字只增不减，修好了也不会变绿。
//   ⇒ 判据必须只看**近窗口**（默认 10 分钟）+ 文件是否还在被写。
//
// 【问题 2】start-bridge.bat 的轮转在 `:52` 之后，而 `:52` 是「端口在监听就 exit /b 0」。
//   也就是说：只要 sidecar 活着，轮转永远走不到。实测 logs/ 目录压根不存在（从没轮转过）。
//   ⇒ 轮转必须提到端口检查**之前**。
//
// v4 规则第 30 行：先交付可重跑的失败用例，再动实现。
//   本套件第 [2] 段在修复前会红（bat 里 else 分支不存在）。

import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, statSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = process.env.QQBOT_ROOT
  || fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')

let pass = 0, fail = 0
const results = []
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; results.push(`  ✓ ${name}`) }
  else { fail++; results.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

// 全仓 .bat 枚举（跳过 node_modules / VCS / 构建产物 / 备份 / 临时目录）
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.tmp', 'backups', 'archive', 'secrets'])
const walkBat = (dir, out = [], depth = 0) => {
  if (depth > 6) return out
  let ents = []
  try { ents = readdirSync(dir) } catch { return out }
  for (const e of ents) {
    if (SKIP_DIRS.has(e)) continue
    const p = join(dir, e)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walkBat(p, out, depth + 1)
    else if (e.toLowerCase().endsWith('.bat')) out.push(p)
  }
  return out
}

// ══════════════════════════════════════════════════════════════════
// 被测逻辑（与 selftest-xtc-closure.mjs 里的实现必须一致）
// 单独抽出来，才能在临时目录里喂假日志，不碰真文件。
// ══════════════════════════════════════════════════════════════════
const WINDOW_MIN_DEFAULT = 10

/** 只数近 windowMin 分钟内的崩溃；没有时间戳的行归到上一行的时间。
 *  anchorMs：日志最后一行大致写于何时（用文件 mtime），用来给"只有时分秒"的时间戳归日。 */
export function countRecentCrashes(txt, nowMs, windowMin = WINDOW_MIN_DEFAULT, anchorMs = nowMs) {
  const cutoff = nowMs - windowMin * 60_000
  // ★ 归日：末尾那批时间戳 = anchor（日志 mtime）那天，从后往前数跨了几次午夜。
  //   日志格式是 `[04:21:04]`，只有时分秒没有日期，必须借 mtime 定日子。
  const base = new Date(anchorMs)
  // 先找出时间戳序列里第一次跨午夜发生在哪，据此给每个位置定 dayOffset。
  // 用"从末尾往前剥"更稳：末尾那批时间戳属于 anchor 所在日，往前的跨午夜依次减一。
  const lines = String(txt || '').split('\n')
  const stamps = lines.map((l) => parseStamp(l))
  // 末尾最后一个时间戳定为 anchor 那天；从后往前，遇到"时间变大"就是跨了午夜，日期再退一天
  const offsets = new Array(stamps.length).fill(null)
  let lastIdx = -1
  for (let i = stamps.length - 1; i >= 0; i--) { if (stamps[i]) { lastIdx = i; break } }
  if (lastIdx >= 0) {
    let off = 0
    offsets[lastIdx] = 0
    let prev = stamps[lastIdx]
    for (let i = lastIdx - 1; i >= 0; i--) {
      const st = stamps[i]
      if (!st) continue
      const curMin = st.h * 60 + st.mi
      const prevMin = prev.h * 60 + prev.mi
      // 往前读：如果当前这行的时间【大于】后面那行，说明中间过了午夜，当前属于更早一天
      if (curMin > prevMin + 12 * 60) off++
      offsets[i] = off
      prev = st
    }
  }
  let cur = null, recent = 0, total = 0, parsedAny = false
  for (let i = 0; i < stamps.length; i++) {
    const st = stamps[i]
    if (st != null) {
      parsedAny = true
      if (st.ts != null) {
        cur = st.ts
      } else {
        const off = offsets[i] ?? 0
        cur = Date.UTC(
          base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - off,
          st.h, st.mi, st.s,
        )
      }
    }
    const inWindow = cur != null && cur >= cutoff
    if (/No module named 'frida'/.test(lines[i])) {
      total++
      if (inWindow) recent++
    }
  }
  return { recent, total, parsedAny, windowMin }
}

/** 认几种常见时间戳；认不出返回 null。
 *  bat:      [2026/12/19 18:56:44.52]
 *  python:   2026-12-19 18:56:44,520
 *  node:     [04:21:04]   ← 现场真实格式，没有日期
 */
export function parseStamp(line) {
  const s = String(line || '')
  let m = s.match(/\[(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/)
  if (!m) m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (m) {
    const [, Y, Mo, D, H, Mi, S] = m
    const t = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S)
    return Number.isFinite(t) ? { day: null, h: +H, mi: +Mi, s: +S, ts: t } : null
  }
  m = s.match(/\[(\d{1,2}):(\d{2}):(\d{2})\]/)
  if (m) return { day: null, h: +m[1], mi: +m[2], s: +m[3], ts: null }
  return null
}

/** X4 的最终判定：只有「近期还在崩」才算失败。 */
export function judgeCrashStorm(stat, nowMs) {
  // stat: { recent, total, parsedAny, mtimeMs, size }
  const ageMin = stat.mtimeMs ? Math.round((nowMs - stat.mtimeMs) / 60_000) : null
  const live = ageMin != null && ageMin <= WINDOW_MIN_DEFAULT
  if (!stat.parsedAny) {
    // 没有时间戳的老日志：只能保守处理 —— 文件还在写且确实有错，才判失败
    if (stat.total === 0) return { state: '正常', why: '没有崩溃记录' }
    return live
      ? { state: '失败', why: `日志无时间戳但仍在写（${ageMin} 分钟前），且有 ${stat.total} 条崩溃` }
      : { state: '降级', why: `历史遗留 ${stat.total} 条崩溃，但日志 ${ageMin} 分钟没动（已停）` }
  }
  if (stat.recent === 0) {
    return {
      state: '正常',
      why: stat.total > 0
        ? `${WINDOW_MIN_DEFAULT} 分钟内 0 次（历史累计 ${stat.total} 次是旧账，不算现在坏）`
        : `${WINDOW_MIN_DEFAULT} 分钟内 0 次`,
    }
  }
  return { state: '失败', why: `${WINDOW_MIN_DEFAULT} 分钟内崩了 ${stat.recent} 次，还在崩` }
}

// ══════════════════════════════════════════════════════════════════
console.log('X4-LOG-ROTATE 自检\n')

console.log('── 1. 时间戳解析 ──')
{
  const a = parseStamp('[2026/12/19 18:56:44.52] node server.mjs')
  ok('认 bat 的 [YYYY/MM/DD HH:MM:SS.mm]', a && a.ts === Date.UTC(2026, 11, 19, 18, 56, 44), String(a && a.ts))
  const b = parseStamp('2026-12-19 18:56:44,520 ERROR')
  ok('认 python logging 的 YYYY-MM-DD HH:MM:SS,mmm', b && b.ts === Date.UTC(2026, 11, 19, 18, 56, 44), String(b && b.ts))
  // ★ 现场真实格式（node 的 server.mjs 写的）：[04:21:04] —— 只有时分秒，没有日期
  const c = parseStamp('[04:21:04] 传输(mock) 启动：OK')
  ok('★ 认现场的 [HH:MM:SS]（没日期）', c && c.ts === null && c.h === 4 && c.mi === 21 && c.s === 4, JSON.stringify(c))
  ok('认不出就返回 null（不能瞎猜成 now）', parseStamp('Traceback (most recent call last):') === null)
  ok('半行/空行不炸', parseStamp('') === null && parseStamp(undefined) === null)
}

console.log('\n── 1b. 「只有时分秒」必须按 mtime 归日，不能一律当成今天 ──')
{
  // 日志最后写于 2026-12-19 18:56:44，现在 2026-12-20 08:00 —— 中间隔了 13 小时
  const anchor = Date.UTC(2026, 11, 19, 18, 56, 44)
  const now = Date.UTC(2026, 11, 20, 8, 0, 0)
  // 崩溃发生在日志末尾（18:56），现在是第二天早上
  const log = [
    '[04:21:04] 传输(mock) 启动：OK',
    '[18:50:00] Traceback (most recent call last):',
    "  ModuleNotFoundError: No module named 'frida'",
  ].join('\n')
  const s = countRecentCrashes(log, now, 10, anchor)
  ok('★ 10 小时前的崩溃，不能被当成"刚刚"（recent 必须是 0）', s.recent === 0, `recent=${s.recent}`)
  ok('总数照实统计', s.total === 1, `total=${s.total}`)

  // 反例：日志最后写于 1 分钟前，崩溃就在末尾 → 必须算近期
  const now2 = Date.UTC(2026, 11, 20, 8, 0, 0)
  const anchor2 = Date.UTC(2026, 11, 20, 7, 59, 0)
  const log2 = [
    '[07:40:00] 启动 OK',
    '[07:59:00] Traceback (most recent call last):',
    "  ModuleNotFoundError: No module named 'frida'",
  ].join('\n')
  const s2 = countRecentCrashes(log2, now2, 10, anchor2)
  ok('★ 1 分钟前的崩溃，必须算近期', s2.recent === 1, `recent=${s2.recent}`)

  // 跨午夜：日志末尾是 00:03，主体在前一天 23:58。锚点=今天 00:03
  // ★ 这条最初选 now3=00:05，结果变异（不回溯日期）也能通过 —— 因为不回溯时
  //   23:58 被当成"今天的 23:58"，即未来 24 小时，同样 >= cutoff，落在窗口内。
  //   改成 now3=00:04 且要求 recent===1 仍然不够；真正的判据是"不回溯会让它变成未来时间"，
  //   所以再加一条：把 now 设在 23:58 之后很久、白天位置，跨午夜必须算出正确的一天。
  const anchor3 = Date.UTC(2026, 11, 20, 0, 3, 0)
  const now3 = Date.UTC(2026, 11, 20, 0, 5, 0)
  const log3 = [
    '[23:58:00] Traceback (most recent call last):',
    "  ModuleNotFoundError: No module named 'frida'",
    '[00:03:00] 重启 OK',
  ].join('\n')
  const s3 = countRecentCrashes(log3, now3, 10, anchor3)
  ok('★ 跨午夜：23:58 的崩溃相对于 00:05 是 7 分钟前，算近期', s3.recent === 1, `recent=${s3.recent}`)

  // ★ 关键反例（M8 命中点）：同样是跨午夜的日志，但"现在"是当天中午 12:00。
  //   · 正确归日：23:58 属于昨天 → 距现在 12 小时 → 不算近期 → recent=0
  //   · 不回溯日期：23:58 被当成今天 23:58 → 距现在 -12 小时（未来）→ 仍 >= cutoff → recent=1
  //   两者结果相反，才真的能分辨。
  const now3b = Date.UTC(2026, 11, 20, 12, 0, 0)
  const s3b = countRecentCrashes(log3, now3b, 10, anchor3)
  ok('★ 跨午夜后到当天中午再看，昨天 23:58 的崩溃不算近期', s3b.recent === 0, `recent=${s3b.recent}`)
  // 关键反例：日志文件没再写过（anchor 不动），但"现在"过了两天 → 那条 23:58 不能再算近期。
  //   （把 anchor 和 now 一起挪是没有意义的：相对关系没变，测不出东西 —— 空断言）
  const s4 = countRecentCrashes(log3, now3 + 2 * 86400_000, 10, anchor3)
  ok('★ 文件两天没再写，"现在"看过去不该再算近期', s4.recent === 0, `recent=${s4.recent}`)
}

console.log('\n── 2. 窗口化计数：历史旧账不许算成现在在崩 ──')
{
  const now = Date.UTC(2026, 11, 20, 8, 0, 0)          // 现在
  const oldTs = now - 21 * 60 * 60_000                 // 21 小时前（现场真实情况）
  const freshTs = now - 2 * 60_000                     // 2 分钟前

  // 现场复刻：7241 次崩溃全在 21 小时前
  const oldLog = [`[${fmtBat(oldTs)}] Traceback`, `  ModuleNotFoundError: No module named 'frida'`].join('\n').repeat(200)
  const s1 = countRecentCrashes(oldLog, now)
  ok('旧日志：总数照实统计', s1.total === 200, `total=${s1.total}`)
  ok('旧日志：近窗口计数必须是 0', s1.recent === 0, `recent=${s1.recent}`)
  const j1 = judgeCrashStorm({ ...s1, mtimeMs: oldTs, size: 1000 }, now)
  ok('★ 21 小时前的崩溃风暴，现在必须判「正常」', j1.state === '正常', `${j1.state} / ${j1.why}`)

  // 反例：现在还在崩
  const liveLog = [`[${fmtBat(freshTs)}] Traceback`, `  ModuleNotFoundError: No module named 'frida'`].join('\n').repeat(5)
  const s2 = countRecentCrashes(liveLog, now)
  ok('活日志：近窗口计数 = 5', s2.recent === 5, `recent=${s2.recent}`)
  const j2 = judgeCrashStorm({ ...s2, mtimeMs: freshTs, size: 500 }, now)
  ok('★ 2 分钟前还在崩，必须判「失败」', j2.state === '失败', `${j2.state} / ${j2.why}`)

  // 边界：窗口外一条、窗口内一条
  const mix = [
    `[${fmtBat(oldTs)}] ModuleNotFoundError: No module named 'frida'`,
    `[${fmtBat(freshTs)}] ModuleNotFoundError: No module named 'frida'`,
  ].join('\n')
  const s3 = countRecentCrashes(mix, now)
  ok('混合：总数 2、近窗口 1', s3.total === 2 && s3.recent === 1, `total=${s3.total} recent=${s3.recent}`)

  // 窗口可调
  const s4 = countRecentCrashes(mix, now, 24 * 60)
  ok('窗口放大到 24 小时就把旧账也算进来', s4.recent === 2, `recent=${s4.recent}`)

  // 没有时间戳的日志：不能一律算近期（否则老日志永远红）
  const noStamp = `ModuleNotFoundError: No module named 'frida'\n`.repeat(3)
  const s5 = countRecentCrashes(noStamp, now)
  ok('无时间戳：parsedAny=false', s5.parsedAny === false)
  const j5 = judgeCrashStorm({ ...s5, mtimeMs: oldTs, size: 100 }, now)
  ok('★ 无时间戳 + 21 小时没写 → 降级而不是失败', j5.state === '降级', `${j5.state} / ${j5.why}`)
  const j6 = judgeCrashStorm({ ...s5, mtimeMs: freshTs, size: 100 }, now)
  ok('无时间戳 + 还在写 → 失败', j6.state === '失败', `${j6.state} / ${j6.why}`)
}

console.log('\n── 3. start-bridge.bat 的轮转必须在「端口在监听就退出」之前 ──')
{
  const bat = join(REPO, 'xtc-bridge', 'start-bridge.bat')
  if (!existsSync(bat)) console.log('  （跳过：xtc-bridge 是可选本机组件，不在公开仓库）')
  if (existsSync(bat)) {
    const src = readFileSync(bat, 'utf8')
    const lines = src.split(/\r?\n/)
    // 跳过 rem 注释行，否则文件头「moved off 4321」之类的历史注记会骗到探针
    const idx = (re) => lines.findIndex((l) => !/^\s*rem\b/i.test(l) && re.test(l))
    const iListen = idx(/findstr\s+\/C:"LISTENING"/)
    const iExit = idx(/if\s+%errorlevel%==0\s+exit\s+\/b\s+0/i)
    // 轮转可以是字面 bridge.log，也可以走 %BRIDGELOG% 变量
    const iRotate = idx(/^\s*move\s+\/y\b.*(?:bridge\.log|%BRIDGELOG%)/i)
    // 轮转真正的落点：:rotateifbig 子过程里那条 move
    const iSub = idx(/^\s*:rotateifbig\s*$/i)

    ok('找得到「端口在监听」判断', iListen >= 0, `line=${iListen + 1}`)
    ok('找得到「在监听就 exit /b 0」', iExit >= 0, `line=${iExit + 1}`)
    ok('找得到轮转的 move 行', iRotate >= 0, `line=${iRotate + 1}`)

    // 轮转搬进 :rotateifbig 子过程后，"在哪"要分两种写法判：
    //   · 内联写法：move 行本身必须在 exit 之前
    //   · 子过程写法：**调用点** call :rotateifbig 必须在 exit 之前（子过程本体可以在文件末尾）
    const iCall = idx(/(?:^|\s)call\s+:rotateifbig\b/i)
    const rotAt = iCall >= 0 ? iCall : iRotate
    const rotWhat = iCall >= 0 ? 'call :rotateifbig' : 'move'
    ok('★ 轮转必须排在 exit /b 0 之前（否则 sidecar 活着就永远不轮转）',
      rotAt >= 0 && iExit >= 0 && rotAt < iExit,
      `${rotWhat}@${rotAt + 1}  exit@${iExit + 1}`)

    // 子过程被 call 了就必须有定义
    if (iCall >= 0) ok(':rotateifbig 子过程有定义', iSub >= 0)

    // 光搬到前面还不够：每轮都轮转会把活跃日志切走。必须有"只在超限时切"的闸。
    // ★ 这条最初写得很松（轮转前 12 行里出现 %~z 或 GTR 就算过），变异实测证明它是空断言：
    //   把 `if %BRIDGELOG_SIZE% LSS %BRIDGELOG_MAX% exit /b 0` 整行删掉，%~z 和 GTR 还在，
    //   正则照样匹配 → 变异不红。改成直接盯那条「比大小就退出」的语句本身。
    const gateFrom = iCall >= 0 ? Math.min(iCall, iSub) : Math.max(0, iRotate - 12)
    const beforeRotate = lines.slice(gateFrom, iRotate).join('\n')
    ok('★ 轮转前必须有大小闸（不能每跑一次就切，否则查日志会被切得七零八落）',
      /if\s+(?:%\w+%|"?%?~?z)\S*\s+LSS\s+\S+/i.test(beforeRotate)
      || /if\s+\S+\s+(?:LSS|GTR)\s+\d{4,}/i.test(beforeRotate),
      '没找到「尺寸 < 上限就跳过轮转」的判断')
    ok('保留策略还在（不能只切不删，否则把 C 盘写满）',
      /SkipLast|Remove-Item/i.test(src))

    // ★ v78 实测事故：我一开始用中文写这段 rem 注释，结果 cmd.exe 按 OEM(GBK) 解析 .bat，
    //   中文注释被拼进下一条命令 → `'etstat' is not recognized`，bat exit=255，
    //   轮转压根没执行；而"小日志不轮转"那条因为脚本早就崩了反而**假通过**。
    //   ⇒ .bat 全文必须纯 ASCII。这条一定要留着。
    const nonAscii = src.split(/\r?\n/)
      .map((l, i) => ({ i, l }))
      .filter(({ l }) => /[^\x00-\x7F]/.test(l))
    ok('★ .bat 必须纯 ASCII（cmd 按 GBK 解析，中文注释会把命令吃掉）',
      nonAscii.length === 0,
      nonAscii.length ? `第 ${nonAscii[0].i + 1} 行有非 ASCII: ${nonAscii[0].l.trim().slice(0, 50)}` : '')

    // ★ v78 实测 bug：:9 的 `if defined QQBOT_ROOT goto :qqbot_root_ok` 跳过去之后，
    //   又顺流撞进 :35-39 那段「无条件往上跳三级去找 config\ + scripts\」，
    //   于是 QQBOT_ROOT 被改成 F:\（真实仓库）或 %TEMP% 的上两级，
    //   `cd /d %QQBOT_ROOT%\xtc-bridge` 落空 → 整段轮转永远不执行。
    //   判据：:qqbot_root_ok 之后到 cd 之前，不许再出现改写 QQBOT_ROOT 的 for 循环。
    {
      const okIdx = lines.findIndex((l) => /^:qqbot_root_ok\s*$/i.test(l))
      const cdI = lines.findIndex((l) => /^cd\s+\/d\s+%QQBOT_ROOT%/i.test(l))
      ok('找得到 :qqbot_root_ok 之后的 cd /d %QQBOT_ROOT%', okIdx >= 0 && cdI > okIdx,
        `ok@${okIdx + 1} cd@${cdI + 1}`)
      if (okIdx >= 0 && cdI > okIdx) {
        const tail = lines.slice(okIdx, cdI)
        const reassign = tail.filter((l) => /for\s+%%?\w+\s+in\s*\(\s*"%QQBOT_ROOT%\\\.\."/i.test(l)
          || /set\s+"QQBOT_ROOT=/.test(l))
        ok('★ QQBOT_ROOT 不许在 :qqbot_root_ok 之后被再次上跳（会跳到盘符根，轮转全落空）',
          reassign.length === 0,
          reassign.length ? `仍有 ${reassign.length} 行改根: ${reassign[0].trim().slice(0, 60)}` : '')
        // 重复的 node 探测块也一并检查：拿到 root 之后不该再贴一遍一模一样的 4 行
        const nodeBlocks = (src.match(/if not defined QQBOT_NODE where node/gi) || []).length
        ok('node 探测块只出现一次（别重复粘贴）', nodeBlocks === 1, `出现 ${nodeBlocks} 次`)
      }
    }

    // ★ BAT-ASCII-SCAN 推广：全仓 .bat 如果含非 ASCII，必须有 `chcp 65001` 把码页切过去，
    //   否则 cmd 会按 OEM(GBK) 拆字节。实测 8 个含中文的 .bat 里，凡有 chcp 的都能跑完；
    //   没有 chcp 的就是每次启动都在赌运气（v81 那次就是赌输了，exit 255）。
    {
      const bats = walkBat(REPO, [])
      ok('扫得到仓库里的 .bat（否则下面这条等于没查）', bats.length >= 10, `只找到 ${bats.length} 个`)
      const risky = []
      let withNonAscii = 0
      for (const f of bats) {
        const raw = readFileSync(f).toString('latin1')
        if (!/[^\x00-\x7F]/.test(raw)) continue
        withNonAscii += 1
        const hasChcp = /^\s*chcp\s+65001/im.test(raw)
        if (!hasChcp) risky.push(relative(REPO, f))
      }
      console.log(`      （全仓 ${bats.length} 个 .bat，含非 ASCII ${withNonAscii} 个）`)
      ok('★ 含非 ASCII 的 .bat 必须带 chcp 65001（不然 GBK 拆字节会咬断命令）',
        risky.length === 0, risky.join(' | '))

      // ── ROOT-JUMP-SCAN：全仓扫「求根之后再改根」的模板粘贴事故 ──
      //   实测 2026-12-20：12 个 .bat 里都有同一份残段（上跳 + 重复 :qqbot_root_ok + 重复探测），
      //   活样本 wechat-bridge/start-bridge.bat 在沙箱里把 QQBOT_ROOT 求成了 ...\Temp（跳出仓库 3 级）。
      //   判据：第一个 :qqbot_root_ok 之后，不许再出现「上跳改写 QQBOT_ROOT」的行。
      const isJump = (l) => /^\s*for\s+%%?[A-Za-z]\s+in\s*\(\s*"%QQBOT_ROOT%\\*\.\."\s*\)\s*do\s+set\s+"?QQBOT_ROOT=/i.test(l)
      const isOkLabel = (l) => /^:qqbot_root_ok\s*$/i.test(l)
      const isComment = (l) => /^\s*(rem\b|::)/i.test(l)
      const jumped = []
      const dupLabel = []
      const launchBeforeRoot = []
      let rootedBats = 0
      for (const f of bats) {
        const lines = readFileSync(f).toString('latin1').split(/\r?\n/)
        const idxs = []
        lines.forEach((l, i) => { if (isOkLabel(l)) idxs.push(i) })
        if (!idxs.length) continue
        rootedBats += 1
        const first = idxs[0]
        if (idxs.length > 1) dupLabel.push(relative(REPO, f))
        for (let i = first + 1; i < lines.length; i += 1) {
          if (isComment(lines[i])) continue
          if (isJump(lines[i])) jumped.push(`${relative(REPO, f)}:${i + 1}`)
        }
        // 启动行必须在第一个改根/求根判断之后。
        // 判的是「求根之前就用 %QQBOT_ROOT% 去切目录/启动」——comfyui 那次就是
        // `cd \d %QQBOT_ROOT%\services\comfyui\ComfyUI` 排在求根前面，QQBOT_ROOT 还是空的。
        // 注意 `cd /d "%~dp0"` 是切到自己脚本目录，与 QQBOT_ROOT 无关，不算。
        const firstRootLine = lines.findIndex((l) => /QQBOT_ROOT/i.test(l))
        for (let i = 0; i < lines.length; i += 1) {
          if (i > firstRootLine) break
          if (isComment(lines[i])) continue
          if (/^\s*cd\s+\/?d?\s+.*%QQBOT_ROOT%/i.test(lines[i])
            || /^\s*("[^"]*%QQBOT_ROOT%[^"]*"|\S*%QQBOT_PY%\S*|\S*%QQBOT_NODE%\S*)\s+\S+\.(py|mjs|js)\b/i.test(lines[i])
            || /^\s*start\s+.*%QQBOT_ROOT%/i.test(lines[i])) {
            launchBeforeRoot.push(`${relative(REPO, f)}:${i + 1}`)
          }
        }
      }
      console.log(`      （有求根段的 .bat ${rootedBats} 个）`)
      ok('★ 求根之后不许再上跳改写 QQBOT_ROOT（会把根跳出仓库）',
        jumped.length === 0, jumped.join(' | '))
      ok('★ :qqbot_root_ok 标签不许重复（重复=模板粘贴事故的指纹）',
        dupLabel.length === 0, dupLabel.join(' | '))
      ok('★ 启动/切目录的行不许排在求根之前（那时 QQBOT_ROOT 还是空的）',
        launchBeforeRoot.length === 0, launchBeforeRoot.join(' | '))
    }
  }
}

console.log('\n── 4. 真实现与替身逻辑一致（防止两边各写一份又漂）──')
{
  const real = join(REPO, 'scripts', 'selftest-xtc-closure.mjs')
  ok('selftest-xtc-closure.mjs 存在', existsSync(real), real)
  if (existsSync(real)) {
    const src = readFileSync(real, 'utf8')
    ok('★ X4 不再把整份历史当"现在在崩"（必须出现窗口化判据）',
      /countRecentCrashes|WINDOW_MIN/.test(src),
      '仍是全文件计数')
    ok('★ X4 判定里必须引用"近窗口"而不是 storm>50',
      !/storm\s*>\s*50/.test(src),
      '还留着 storm>50 的老判据')
  }
}

// ══════════════════════════════════════════════════════════════════
function fmtBat(ms) {
  const d = new Date(ms)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

console.log('')
for (const r of results) console.log(r)
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
