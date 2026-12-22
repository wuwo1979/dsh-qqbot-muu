// selftest-xtc-heal.mjs —— 小天才 sidecar 自愈循环的离线防线（X1-RECOVERY）
//
// 背景：本机解释器缺 frida 时，sidecar 一起来就 import 失败退出；
//       旧 _healTick 不管这个，还是每 90 秒照拉一次 → 实测累计 7241 次、bridge.log 涨到 17MB。
// v4 第 67 行要求：缺依赖时**只给一次明确错误**、**避免循环拉起**、重连有上限。
//
// 本套件**不连设备、不起真进程、不碰 frida**：
//   - 用一个假解释器（只回一行"缺 frida"的错误）验证探测结论
//   - 用替身对象跑真 _healTick，验证"缺依赖时一次都不拉、且只报一次"
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') {
  console.log('跳过：小天才 sidecar 是 Windows 专用链路；CI 在 Linux 上没有对应运行环境。')
  process.exit(0)
}

// ★ R2-PORTABLE：不写死作者机器路径（selftest-portable 会抓）。
//   QQBOT_ROOT 允许变异副本指到别处；默认从本文件位置推两级上去。
const REPO = process.env.QQBOT_ROOT
  || fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
const SRC = readFileSync(join(REPO, 'dsh-xtc-muu/index.mjs'), 'utf8')
const NORM = SRC.split('\r\n').join('\n')

let pass = 0, fail = 0
const ok = (name, cond, msg = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ✗ ' + name + (msg ? '  — ' + msg : '')) }
}

// 双锚点抽取：从「方法头」到下一个两空格缩进的成员声明
const extractMethod = (name) => {
  const head = NORM.indexOf(`  async ${name}(`)
  if (head < 0) return null
  const rest = NORM.slice(head + 1)
  const m = rest.match(/\n  (?=\/\*\*|async \w+\s*\(|\w+\s*\([^)]*\)\s*\{|get \w+\s*\()/)
  return NORM.slice(head, m ? head + 1 + m.index : NORM.length)
}

// ── 1. 结构：自愈路径里必须有「缺依赖就别拉」的判断 ──
//   ★ 这是【弱证据·结构】：只证明代码里存在这个判断，不证明它真的生效。
//     真正生效由下面 3/4 段的替身行为测试证明。
{
  const healBody = extractMethod('_healTick')
  ok('[1] 抽得到 _healTick 的完整方法体', !!healBody && healBody.includes('spawn'))
  if (healBody) {
    ok('[1] _healTick 里有本机 frida 探测', /_probeLocalFrida\s*\(/.test(healBody), '（弱证据·结构）')
    ok('[1] 探测失败时提前 return（不再往下走到 spawn）', /_fridaProbe\.ok === false[\s\S]{0,400}return/.test(healBody), '（弱证据·结构）')
    const probeIdx = healBody.indexOf('_fridaProbe.ok === false')
    const spawnIdx = healBody.indexOf('spawn(bin, args')
    ok('[1] return 在 spawn 之前（顺序对才拦得住）', probeIdx > 0 && spawnIdx > probeIdx, `probe@${probeIdx} spawn@${spawnIdx}`)
  }
}

// ── 2. 探测函数本身：真跑解释器、带超时、给得出修法 ──
{
  const body = extractMethod('_probeLocalFrida')
  ok('[2] 抽得到 _probeLocalFrida 的完整方法体', !!body && body.includes('pip install frida'))
  if (body) {
    ok('[2] 探测会真的跑解释器（不是看文件在不在）', /spawn\(bin,\s*\[/.test(body))
    ok('[2] 探测带超时', /setTimeout\(/.test(body) && /kill\(/.test(body))
    ok('[2] 探测给出的安装命令是可执行的', /pip install frida/.test(body))
  }
}

// ── 3. 行为：拿真实的"缺 frida"解释器验探测结论 ──
//   ★ 不用假解释器造假（Windows 上 .bat/.cjs/.cmd 的 spawn 语义各不相同，容易测成假象），
//     直接用本机真实存在的、确实没装 frida 的 python —— 这正是线上那个故障的原始条件。
const probeSrc = extractMethod('_probeLocalFrida')
if (probeSrc) {
  const TMP = mkdtempSync(join(tmpdir(), 'xtc-heal-'))
  const runner = join(TMP, 'run-probe.mjs')
  writeFileSync(runner, `
import { spawn } from 'node:child_process'
const exe = process.argv[2]
const host = {
  _pythonBin: () => exe,
  pushLog: () => {},
${probeSrc.trimEnd()}
}
const r = await host._probeLocalFrida()
console.log('PROBE ' + JSON.stringify(r))
`)

  const runProbe = (exe) => {
    const r = spawnSync(process.execPath, [runner, exe], { encoding: 'utf8', timeout: 40000, killSignal: 'SIGKILL' })
    const out = String(r.stdout || '')
    const m = out.match(/PROBE (\{.*\})/)
    if (m) { try { return JSON.parse(m[1]) } catch { /* 走下面 */ } }
    return { parseError: out.slice(-300), stderr: String(r.stderr || '').slice(-300) }
  }

  // 找一个"真的没有 frida"的 python：本机 C:\Python314\python.exe（实测没装）
  const noFridaPy = 'C:\\Python314\\python.exe'
  const bad = runProbe(noFridaPy)
  ok('[3] 缺 frida 的真实解释器 → 探测结论 ok=false', bad.ok === false, JSON.stringify(bad).slice(0, 300))
  ok('[3] 缺 frida 的原因能看懂（不是空串/不是堆栈）',
    /No module named|frida/i.test(String(bad.why || '')) && !/\n/.test(String(bad.why || '')),
    String(bad.why).slice(0, 140))
  ok('[3] 缺 frida 时给了可执行的安装命令',
    String(bad.fix || '').includes('pip install frida') && String(bad.fix || '').includes('python.exe'),
    String(bad.fix).slice(0, 160))

  // 装好了的情况：往 PYTHONPATH 里塞一个假 frida 模块，让 import 真的成功。
  //   ★ 这样验证的是 probe 的"成功分支"（退出码 0 + 有 stdout），不是靠猜。
  const stubDir = join(TMP, 'stub')
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, 'frida.py'), '__version__ = "16.5.9-xtc-heal-stub"\n')
  const goodEnv = { ...process.env, PYTHONPATH: stubDir }
  const runProbeEnv = (exe, env) => {
    const r = spawnSync(process.execPath, [runner, exe], { encoding: 'utf8', timeout: 40000, killSignal: 'SIGKILL', env })
    const out = String(r.stdout || '')
    const m = out.match(/PROBE (\{.*\})/)
    if (m) { try { return JSON.parse(m[1]) } catch { /* 走下面 */ } }
    return { parseError: out.slice(-300), stderr: String(r.stderr || '').slice(-300) }
  }
  const good = runProbeEnv(noFridaPy, goodEnv)
  ok('[3] 有 frida 时探测结论 ok=true', good.ok === true, JSON.stringify(good).slice(0, 300))
  ok('[3] 有 frida 时带回了版本号', String(good.version || '').includes('16.5.9'), String(good.version))

  const missing = runProbe(join(TMP, 'no-such-python.exe'))
  ok('[3] 解释器不存在时也是 ok=false 而不是抛异常', missing.ok === false, JSON.stringify(missing).slice(0, 300))
  ok('[3] 解释器不存在时原因说明是"起不来"', /起不来|spawn/i.test(String(missing.why || '')), String(missing.why).slice(0, 120))

  rmSync(TMP, { recursive: true, force: true })
}

// ── 4. 行为：缺依赖时连跑 5 轮 _healTick，一次都不许拉起侧车，且只许报一次 ──
{
  const healSrc = extractMethod('_healTick')
  if (healSrc) {
    const TMP = mkdtempSync(join(tmpdir(), 'xtc-heal2-'))
    const runner = join(TMP, 'run-heal.mjs')
    writeFileSync(runner, `
import { mkdirSync, rmSync, unlinkSync, openSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
// ★ 真源码里 _healTick 内联用了 resolveAdb；替身必须提供，否则会抛
//   "resolveAdb is not defined" 被 catch 吞掉，spawn 根本走不到 —— 那样 [4] 就是空断言。
const resolveAdb = () => 'adb'
const dir = process.argv[2]
const REPO_ROOT = dir
mkdirSync(dir, { recursive: true })
let logCount = 0
const logs = []
// ★ 不用计数器数 spawn：真源码里 spawn 是从 node:child_process 解构来的，
//   替身改不到它。改成把 _sidecarAlive 被调次数 + 锁文件是否出现当作"有没有往下走"的证据。
const host = {
  cfg: { bridgeDir: dir, bridgeUrl: 'http://127.0.0.1:4740', deviceSerial: 'FAKE' },
  _healFails: 2, _lastHealAt: 0, _fridaBlockedLogged: false,
  _fridaProbe: { ok: false, why: "No module named 'frida'", fix: 'pip install frida' },
  _fridaProbeAt: Date.now(),
  _syncBridgePort() {},
  async http() { throw new Error('sidecar not up') },
  _sidecarAlive() { return 0 },
  _pythonBin() { return process.execPath },
  async _ensureFrida() { throw new Error('不应该走到 _ensureFrida：缺依赖时必须在它之前就拦住') },
  _serial() { return 'FAKE' },
  pushLog(m) { logCount++; logs.push(m) },
${healSrc.trimEnd()}
}
// ★ 站到"每一轮都真的走到底"的位置：_healTick 里有 90 秒节流
//   （Date.now() - this._lastHealAt < 90000 就 return），也就是说连跑 5 轮
//   其实只有第 1 轮会走到封口逻辑 —— 那样"只报一次"就是空断言（不封也会是 1 条）。
//   这里每轮前把 _lastHealAt 推回 10 分钟前，保证 5 轮都真的走到那里。
//   如果 5 轮都走到了、日志还只有 1 条，才说明"只报一次"真的成立。
for (let i = 0; i < 5; i++) { host._lastHealAt = Date.now() - 600000; await host._healTick(true) }
console.log('RESULT ' + JSON.stringify({ logCount, logs }))
rmSync(dir, { recursive: true, force: true })
`)
    const r = spawnSync(process.execPath, [runner, join(TMP, 'bridge')], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' })
    const out = String(r.stdout || '')
    const m = out.match(/RESULT (.+)/)
    const res = m ? JSON.parse(m[1]) : null
    ok('[4] 替身跑得起来', !!res, out.slice(-200) + String(r.stderr || '').slice(-300))
    if (res) {
      // ★ 只要真往下走了，_ensureFrida 就会被调用并抛错，日志里会出现"不应该走到"或"拉起失败"
      const walkedDown = (res.logs || []).some((l) => /不应该走到|拉起失败|resolveAdb|spawn/.test(String(l)))
      ok('[4] ★ 缺依赖时 5 轮 heal 没往下走到拉起（_ensureFrida 一次没被调）', !walkedDown,
        '日志：' + JSON.stringify(res.logs || []).slice(0, 300))
      ok('[4] ★ 缺依赖时只报一次（不是每轮刷屏）', res.logCount === 1, `实际记录 ${res.logCount} 条`)
      const first = String((res.logs || [])[0] || '')
      ok('[4] 那一条日志里写清了原因和修法', /frida/.test(first) && /pip install frida/.test(first), first.slice(0, 160))
    }
    rmSync(TMP, { recursive: true, force: true })
  } else {
    ok('[4] 抽得到 _healTick 的完整方法体', false)
  }
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
