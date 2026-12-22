// 小天才（XTC）最短闭环自检 —— 纯只读，不装依赖、不起进程、不发消息
//
// 【第一个断点】2026-12-19 实测：
//   全机**任何** Python 都 import 不到 frida（`C:\Python314` / `E:\Anaconda\envs\ai25` /
//   `.venv-draw` 全部 ModuleNotFoundError），`tmp\pylibs` 也不存在。
//   而 `dsh-xtc-muu/index.mjs` 的 `_healTick` 每 60 秒拉起一次 sidecar，
//   sidecar 第 23 行 `import frida` 当场崩 ⇒ `bridge.log` 里同一错误累计 **7241 次**。
//   同时 sidecar 是**收发共用**的（`/xtc/send` 在同一个 .py 里，attach 也在同一个进程），
//   所以 frida 一缺，**发**也一起断（不只是收）。
//
// 这个脚本把上面每个环节拆成独立判据，输出 正常/降级/失败/未检测 + 下一步，
// 让下一个人不用再读 18MB 日志才知道卡在哪。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const ROOT = join(decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..')
const results = []
const add = (id, title, state, detail, next) => results.push({ id, title, state, detail, next })

// ── 1. 脚本与配置在不在 ──
const sidecar = join(ROOT, 'xtc-bridge/xtc-frida-bridge.py')
const cfgFile = join(ROOT, 'xtc-bridge/config.json')
const plugin = join(ROOT, 'dsh-xtc-muu/index.mjs')
add('X1', 'sidecar / 插件 / 配置齐备',
  existsSync(sidecar) && existsSync(plugin) && existsSync(cfgFile) ? '正常' : '失败',
  [sidecar, plugin, cfgFile].map((p) => `${p.split('/').pop()}=${existsSync(p) ? '有' : '缺'}`).join(' '),
  existsSync(sidecar) && existsSync(plugin) && existsSync(cfgFile) ? '' : '缺文件就只能重装 dsh-xtc-muu / xtc-bridge')

// ── 2. 解释器解析（复刻 _pythonBin() 的判定顺序）──
const cands = [
  String(process.env.XTC_PYTHON || '').trim(),
  String(process.env.CONDA_PREFIX || '').trim() ? join(process.env.CONDA_PREFIX, 'python.exe') : '',
  'C:/ProgramData/anaconda3/python.exe',
  'C:/Python311/python.exe', 'C:/Python312/python.exe', 'C:/Python310/python.exe',
].filter(Boolean)
let py = cands.find((p) => { try { return existsSync(p) } catch { return false } })
if (!py) {
  try { py = execFileSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim() } catch { py = 'python' }
}
add('X2', 'sidecar 用的解释器可解析', py && py !== 'python' ? '正常' : '降级',
  `→ ${py}（候选 ${cands.length} 个全部不存在时退回裸 python）`,
  py === 'python' ? '建议设 XTC_PYTHON 指向装了 frida 的解释器' : '')

// ── 3. ★ frida 能不能 import（第一个真断点）──
let fridaOk = false; let fridaVer = ''
try {
  fridaVer = execFileSync(py, ['-c', 'import frida;print(frida.__version__)'], { encoding: 'utf8', timeout: 20000 }).trim()
  fridaOk = true
} catch (e) {
  const msg = String(e?.stderr || e?.message || '')
  fridaVer = /No module named 'frida'/.test(msg) ? '未安装' : msg.split('\n').pop().slice(0, 80)
}
// ★ X3 是「外部依赖缺失」，不是代码坏了：改用 BLOCKED（exit 78），和真失败分开。
//   R2-EXIT 之前把所有失败一律归成「外部依赖未就绪」，于是 X4（崩溃风暴）这种真回归也被吞掉。
//   反过来把 X3 当硬失败，就会让整条离线回归线永远红。三态才是对的。
add('X3', '★ frida 可 import（收发共用，缺了整条链都断）', fridaOk ? '正常' : '阻塞',
  fridaOk ? `frida ${fridaVer}` : `${py} → ${fridaVer}`,
  fridaOk ? '' : `先装：${py} -m pip install frida   （装完不用改代码，_healTick 下一轮自己拉起来）`)

// ── 4. 重启风暴量化（资源浪费证据）──
// ★ X4-LOG-ROTATE (2026-12-20)：原来数的是【整份历史】里出现过多少次崩溃。
//   bridge.log 从来不轮转，所以这个数字只增不减：2026-12-19 那轮风暴留下 7241 次，
//   崩溃其实 21 小时前就停了，X4 却照样报「失败」—— 修好了也永远红，成了假失败。
//   现在只看近 WINDOW_MIN 分钟：近期还在崩才算失败，历史旧账只作参考。
//   同一套判定另有一份可跑的对照：scripts/selftest-bridge-rotate.mjs（喂假日志验边界）。
const WINDOW_MIN = 10

/** 认几种常见时间戳；认不出返回 null（不能瞎猜成 now，否则老日志永远红）。
 *  ★ 实测现场（2026-12-20）bridge.log 里是 `[04:21:04] 传输(mock) 启动` —— **只有时分秒没有日期**。
 *    没有日期就无法判断是今天下午 4 点还是前天下午 4 点，所以带一天内序号：
 *    用文件 mtime 当"最后一行所在的那天"往回推，一天内的时间戳跑过大半圈（跨午夜）就退一天。
 *    这样跨多天的老日志也不会被算成"刚刚"。 */
function parseStamp(line) {
  const s = String(line || '')
  let m = s.match(/\[(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})/)
  if (m) {
    const [, Y, Mo, D, H, Mi, S] = m
    const t = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S)
    return Number.isFinite(t) ? { day: null, h: +H, mi: +Mi, s: +S, ts: t } : null
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (m) {
    const [, Y, Mo, D, H, Mi, S] = m
    const t = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S)
    return Number.isFinite(t) ? { day: null, h: +H, mi: +Mi, s: +S, ts: t } : null
  }
  // 只有时分秒：`[04:21:04]` —— day 待定，由调用方按 mtime 归日
  m = s.match(/\[(\d{1,2}):(\d{2}):(\d{2})\]/)
  if (m) return { day: null, h: +m[1], mi: +m[2], s: +m[3], ts: null }
  return null
}

/** 只数近 windowMin 分钟内的崩溃；没有时间戳的行归到上一行的时间。
 *  anchorMs：日志最后一行大致写于何时（用文件 mtime），用来给"只有时分秒"的时间戳归日。 */
function countRecentCrashes(txt, nowMs, windowMin = WINDOW_MIN, anchorMs = nowMs) {
  const cutoff = nowMs - windowMin * 60_000
  // ★ 归日方式：末尾那批时间戳 = anchor（日志 mtime）那天，从后往前数跨了几次午夜。
  //   日志格式是 `[04:21:04]`，只有时分秒没有日期，所以必须借 mtime 定日子。
  //   v78 变异实测踩过的坑：早先写成"从 now 那天往前推"，日志 00:03 停写、现在当天 12:00 时，
  //   昨天的 23:58 会被算成当天 23:58（未来 36 小时）→ 永远落在窗口里，跨午夜那条用例抓不住。
  const base = new Date(anchorMs)
  const lines = String(txt || '').split('\n')
  const stamps = lines.map((l) => parseStamp(l))
  // 从末尾（anchor 那天）往前读：遇到"当前这行时间大于后面那行"就是跨了午夜，日期退一天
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
      if (st.h * 60 + st.mi > prev.h * 60 + prev.mi + 12 * 60) off++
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
    if (/No module named 'frida'/.test(lines[i])) {
      total++
      if (cur != null && cur >= cutoff) recent++
    }
  }
  return { recent, total, parsedAny, windowMin }
}

let storm = 0, stormTotal = 0, logSize = 0, logAgeMin = null, x4State = '正常', x4Why = '没有崩溃记录'
try {
  const log = join(ROOT, 'xtc-bridge/bridge.log')
  const st = statSync(log)
  logSize = st.size
  logAgeMin = Math.round((Date.now() - st.mtimeMs) / 60_000)
  const txt = readFileSync(log, 'latin1')  // 只数 ASCII 关键字，避免 GBK 解码问题
  const c = countRecentCrashes(txt, Date.now(), WINDOW_MIN, st.mtimeMs)
  storm = c.recent
  stormTotal = c.total
  const live = logAgeMin <= WINDOW_MIN
  if (storm > 0) {
    x4State = '失败'
    x4Why = `${WINDOW_MIN} 分钟内崩了 ${storm} 次，还在崩`
  } else if (c.parsedAny) {
    x4State = '正常'
    x4Why = stormTotal > 0
      ? `${WINDOW_MIN} 分钟内 0 次；历史累计 ${stormTotal} 次是旧账（最后写入 ${logAgeMin} 分钟前）`
      : `${WINDOW_MIN} 分钟内 0 次`
  } else if (stormTotal > 0) {
    // 老格式日志没时间戳：只能保守处理 —— 还在写才算失败
    x4State = live ? '失败' : '降级'
    x4Why = live
      ? `日志无时间戳但仍在写（${logAgeMin} 分钟前），有 ${stormTotal} 条崩溃`
      : `历史遗留 ${stormTotal} 条崩溃，日志 ${logAgeMin} 分钟没动（已停）`
  }
} catch { /* 没日志 */ }
add('X4', `sidecar 崩溃重启（只看近 ${WINDOW_MIN} 分钟；历史累计不计入）`, x4State,
  `近 ${WINDOW_MIN} 分钟 ${storm} 次 / 历史累计 ${stormTotal} 次，bridge.log ${(logSize / 1048576).toFixed(1)}MB`,
  x4State === '失败' ? '每 60s 白起一个进程 + 写一行日志；先看 X3（缺 frida 时不该反复拉起）' : '')

// ── 5. 收消息的备用链路（不碰 frida）──
const adb = ['F:/adb/platform-tools/adb.exe', 'adb'].find((p) => { try { return p === 'adb' || existsSync(p) } catch { return false } })
let devices = []
try {
  devices = execFileSync(adb, ['devices'], { encoding: 'utf8', timeout: 15000 })
    .split(/\r?\n/).slice(1).map((l) => l.trim()).filter((l) => /\tdevice$/.test(l))
} catch { devices = [] }
// ★ X5 也是外部条件：手表没插/没连 USB 不代表代码坏了。归 BLOCKED，不归 FAIL。
add('X5', 'adb 能看到手表', devices.length > 0 ? '正常' : '阻塞',
  devices.length ? devices.join(', ') : '无 device',
  devices.length ? '' : '检查 USB / adb forward；手表没连上时通知监听也拿不到')

// ── 6. 通知监听（收消息的现状路线）──
let notifHit = -1
if (devices.length) {
  try {
    const serial = devices[0].split(/\t/)[0]
    const out = execFileSync(adb, ['-s', serial, 'shell', 'dumpsys notification --noredact'], { encoding: 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024 })
    notifHit = (out.match(/com\.xtc\.watch/g) || []).length
  } catch { notifHit = -1 }
}
add('X6', '通知监听可读（收消息现状路线，不依赖 frida）',
  notifHit < 0 ? '未检测' : (notifHit > 0 ? '正常' : '降级'),
  notifHit < 0 ? 'adbd/dumpsys 读不到' : `dumpsys 里 com.xtc.watch 命中 ${notifHit} 处`,
  notifHit === 0 ? 'App 没在跑时通知里没有它，属正常；有消息时应有' : '')

// ── 7. 手表上 App / frida-server 进程 ──
let xtcProc = '未检测'
if (devices.length) {
  try {
    const serial = devices[0].split(/\t/)[0]
    const out = execFileSync(adb, ['-s', serial, 'shell', 'ps -A'], { encoding: 'utf8', timeout: 15000 })
    const has = (re) => re.test(out)
    xtcProc = `xtc=${has(/com\.xtc/) ? 'on' : 'off'} frida=${has(/frida/) ? 'on' : 'off'}`
  } catch { xtcProc = '读不到' }
}
add('X7', '手表进程：小天才 App / frida-server', /xtc=on/.test(xtcProc) ? '正常' : '降级',
  xtcProc, '两者互斥是已知坑（frida 起来 App 会退）；恢复顺序见 docs 交接文档 §2')

  // ── 输出 ──
  const icon = { 正常: '✓', 降级: '△', 阻塞: '⚠', 失败: '✗', 未检测: '?' }
  console.log('小天才（XTC）最短闭环自检\n')
  for (const r of results) {
    console.log(`  ${icon[r.state]} [${r.id}] ${r.title}`)
    console.log(`      ${r.state} — ${r.detail}`)
    if (r.next) console.log(`      下一步：${r.next}`)
  }

  const firstBreak = results.find((r) => r.state === '失败')
  const firstBlocked = results.find((r) => r.state === '阻塞')
  console.log('')
  console.log(firstBreak
    ? `★ 第一个断点：[${firstBreak.id}] ${firstBreak.title}\n  ${firstBreak.detail}\n  修法：${firstBreak.next}`
    : (firstBlocked
      ? `★ 无代码失败；但被外部依赖挡住：[${firstBlocked.id}] ${firstBlocked.title}\n  ${firstBlocked.detail}\n  修法：${firstBlocked.next}`
      : '★ 未发现失败项（降级项见上方 △）'))

  // ★ 三态退出码（R2-EXIT 约定）：
  //   有真失败（X4 崩溃风暴、X1 缺文件、X5 连不上表且真需要它）→ EXIT=1，这是回归
  //   只有外部依赖没装（frida/adb 缺件）→ EXIT=78 = BLOCKED，由 flows.mjs 单独列为「阻塞」
  //   两者都填，真失败仍然优先 —— 绝不让「缺个包」盖住「代码坏了」
  const hard = results.filter((r) => r.state === '失败').length
  if (hard) {
    process.exit(1)
  }
  const blocked = results.filter((r) => r.state === '阻塞')
  if (blocked.length) {
    console.log(`\nSELFTEST_BLOCKED: ${blocked.map((r) => r.id).join(',')} 需要外部依赖（${blocked.map((r) => r.detail).join('；')}）`)
    process.exit(78)
  }
  process.exit(0)
