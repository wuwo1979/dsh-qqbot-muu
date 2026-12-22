#!/usr/bin/env node
/**
 * selftest-sing-env.mjs — 唱歌链路「能不能跑」的三层自检回归（执行书 S2）
 *
 * 为什么要有它：以前的 action=check 只回答"python.exe 和 sing.py 在不在"。
 * 那是**连最小层都不算**——真实会崩的地方在三层里各有一处：
 *   最小层：解释器能不能起来、脚本在不在、ffmpeg 跑不跑得动
 *   合成层：torch/demucs/librosa 能不能 import、RVC 音色文件在不在
 *   交付层：混音参数表能不能解析、成品目录可不可写
 * 更糟的是 sing.py 里 demo_pipeline 以前写死用 .models/voice-sing-venv 那个解释器，
 * 于是"Node 指定的解释器 check 通过 → sing.py 转身换回另一个 → ModuleNotFoundError"。
 *
 * 这个测试**不唱歌、不联网、不发消息**，只做两件事：
 *   1) 真跑一次 action=check，断言三层结构齐全、ffmpeg 真可用、ok 与 blockers 自洽
 *   2) 负向：把解释器指向"不存在"和"缺依赖"的位置，断言自检**真的会红**并点名缺什么
 *      （只测绿不测红的自检等于没测）
 *
 * 用法：node scripts/selftest-sing-env.mjs
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = process.cwd()
const E = join(REPO, 'dshqqbot', '.qqbot-extensions')
const SILENT = { info() {}, warn() {}, error() {} }

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) } else {
    fail += 1
    console.log(`  ✗ ${name}`)
    if (detail !== undefined) {
      console.log(String(typeof detail === 'string' ? detail : JSON.stringify(detail))
        .split('\n').map((l) => `      ${l}`).join('\n'))
    }
  }
}

/**
 * 按指定解释器重新加载 sing.mjs。
 * PY 是模块级常量（从 env 读），所以要改 env 后带 query 重新 import，绕开 ES 模块缓存。
 */
async function loadSing(py) {
  if (py) process.env.QQBOT_SING_PYTHON = py
  else delete process.env.QQBOT_SING_PYTHON
  const url = `${pathToFileURL(join(E, 'tools', 'sing.mjs')).href}?probe=${Math.random().toString(36).slice(2)}`
  const mod = await import(url)
  return mod.default
}

const DEFAULT_PY = join(REPO, '.models', 'voice-sing-venv', 'Scripts', 'python.exe')
if (!existsSync(DEFAULT_PY)) {
  console.log(`跳过：本机没有默认唱歌 venv（${DEFAULT_PY}）。这是环境/device 级检查，不在离线 CI 里强求。`)
  process.exit(0)
}

console.log('[S2-a] 默认环境下真跑一次三层自检')
{
  const sing = await loadSing(null)
  const t0 = Date.now()
  const r = await sing.run({ action: 'check' }, { logger: SILENT })
  const ms = Date.now() - t0
  console.log(`      用时 ${ms}ms  ok=${r && r.ok}  python=${r && r.python}`)
  if (r && r.blockers && r.blockers.length) console.log(`      blockers=${JSON.stringify(r.blockers)}`)

  ok('[S2-a] 返回结构带三层 layers', !!(r && r.layers && r.layers.min && r.layers.synth && r.layers.deliver),
    r && Object.keys(r.layers || {}))
  ok('[S2-a] 报出实际使用的解释器路径', typeof (r && r.python) === 'string' && /python(\.exe)?$/i.test(r.python),
    r && r.python)
  ok('[S2-a] 最小层拿到 Python 版本号（解释器真的起来了）',
    /^\d+\.\d+/.test(String((r && r.layers && r.layers.min && r.layers.min.pyVersion) || '')),
    r && r.layers && r.layers.min && r.layers.min.pyVersion)
  ok('[S2-a] 最小层给出模块探测结果（数组）',
    Array.isArray(r && r.layers && r.layers.min && r.layers.min.pyModules),
    r && r.layers && r.layers.min && r.layers.min.pyModules)
  ok('[S2-a] ffmpeg 真的可执行（-version 退出码 0）',
    !!(r && r.layers && r.layers.min && r.layers.min.ffmpegOK === true),
    r && r.layers && r.layers.min && r.layers.min.ffmpeg)
  ok('[S2-a] 合成层列出了 RVC 音色清单', !!(r && r.layers && r.layers.synth && r.layers.synth.voices
    && Object.keys(r.layers.synth.voices).length >= 2), r && r.layers && r.layers.synth && r.layers.synth.voices)
  ok('[S2-a] 交付层解析出混音参数表的分段',
    !!(r && r.layers && r.layers.deliver && Array.isArray(r.layers.deliver.mixProfiles)),
    r && r.layers && r.layers.deliver)
  ok('[S2-a] ok 与 blockers 自洽（ok === 没有阻塞项）',
    !!(r && r.ok === (Array.isArray(r.blockers) && r.blockers.length === 0)),
    r && { ok: r.ok, blockers: r.blockers })
  ok('[S2-a] 有一句人话 summary', !!(r && typeof r.summary === 'string' && r.summary.length > 5), r && r.summary)
  ok('[S2-a] 自检不慢（<120 秒）', ms < 120000, ms)
  ok('[S2-a] 不自动下载任何东西（无网络动作的间接证据：耗时短于 20 秒）', ms < 20000, ms)
}

console.log('\n[S2-b] 负向：解释器不存在 → 自检必须红且点名')
{
  // 故意指向一个**一定不存在**的解释器。以前这里写死 F:/qqbot/...，等于把打包机盘符
  // 烘进了脚本（新用户没有 F: 盘，P1-d 也会红）。用当前工作目录拼出来的假路径同样不存在，
  // 而且和本机盘符无关。
  const fakePy = join(process.cwd(), '.models', 'no-such-venv', 'python.exe')
  const sing = await loadSing(fakePy)
  const r = await sing.run({ action: 'check' }, { logger: SILENT })
  ok('[S2-b] ok=false', !!(r && r.ok === false), r && r.ok)
  ok('[S2-b] blockers 明确说了 python 不存在',
    !!(r && r.blockers && r.blockers.some((b) => String(b).includes('python 不存在'))),
    r && r.blockers)
  ok('[S2-b] 仍然报出用的是哪个路径（方便排查）',
    !!(r && String(r.python).includes('no-such-venv')), r && r.python)
}

console.log('\n[S2-c] 负向：解释器在但缺合成依赖 → 必须点名缺哪个包')
{
  // 用一个"能起来但没装 torch/demucs"的解释器。优先用 .venv-draw（本机已知缺 demucs/librosa/soundfile）；
  // 它不存在时退回当前 node 同目录的 python，实在没有再跳过（不算失败，只提示）。
  const CAND = join(REPO, '.venv-draw', 'Scripts', 'python.exe')
  if (!existsSync(CAND)) {
    console.log(`      （跳过：${CAND} 不存在，换不到"缺依赖的解释器"）`)
  } else {
    const sing = await loadSing(CAND)
    const r = await sing.run({ action: 'check' }, { logger: SILENT })
    console.log(`      blockers=${JSON.stringify(r && r.blockers)}`)
    const joined = String((r && r.blockers) || []).toString()
    ok('[S2-c] 缺依赖时 ok=false', !!(r && r.ok === false), r && r.ok)
    const missing = (r && r.layers && r.layers.synth && r.layers.synth.missingSynth) || []
    if (missing.length) {
      ok('[S2-c] blockers 明确说了"缺少合成依赖"', joined.includes('缺少合成依赖'), r && r.blockers)
      ok('[S2-c] 至少点名 demucs', missing.includes('demucs'), missing)
    } else {
      // 这个解释器恰好依赖齐全：那就退化成"正向也成立"的检查，不放水假绿
      ok('[S2-c] 该解释器依赖齐全时 ok 应为 true（自检不误杀）', !!(r && r.ok === true), r && r.blockers)
    }
  }
}

console.log('\n[S2-d] 恢复默认后必须回到绿（负向不是把自检弄成永久红）')
{
  const sing = await loadSing(null)
  const r = await sing.run({ action: 'check' }, { logger: SILENT })
  ok('[S2-d] 默认解释器 ok=true', !!(r && r.ok === true), r && r.blockers)
  ok('[S2-d] pythonIsDefault=true', !!(r && r.pythonIsDefault === true), r && r.python)
  ok('[S2-d] 默认解释器没有缺合成依赖',
    !!((r && r.layers && r.layers.synth && (r.layers.synth.missingSynth || []).length === 0)),
    r && r.layers && r.layers.synth && r.layers.synth.missingSynth)
}

console.log('\n[S2-e] sing.py 的解释器选择与 Node 侧一致（旧 bug：check 的和真跑的不是同一个）')
{
  // 真调 sing.py 里的 _pick_child_python：当前在 venv 里跑就必须复用它，不许偷偷换回写死的 venv。
  const { spawnSync } = await import('node:child_process')
  const SING_PY = join(REPO, 'skills', 'voice-sing', 'scripts', 'sing.py')
  ok('[S2-e] sing.py 存在', existsSync(SING_PY), SING_PY)
  const probe = join(REPO, 'tmp', 'sing', '_selftest-pickpy.py')
  const code = [
    'import importlib.util as u, sys, os',
    '# 清掉 .pyc：Python 判缓存过期只看秒级 mtime，变异脚本"改源码→立刻跑测试"',
    '# 常落在同一秒里，缓存会被当成有效，测到的就是变异前的字节码（假通过）。',
    'try:',
    '    _c = u.cache_from_source(' + JSON.stringify(SING_PY) + ')',
    '    os.path.exists(_c) and os.unlink(_c)',
    'except Exception:',
    '    pass',
    `spec = u.spec_from_file_location("singmod", ${JSON.stringify(SING_PY)})`,
    'm = u.module_from_spec(spec)',
    'sys.argv = ["sing.py"]',
    'spec.loader.exec_module(m)',
    'print("PICK=" + str(m._pick_child_python()))',
    'print("EXEC=" + sys.executable)',
    'print("VENV=" + str(m.VENV_PY))',
  ].join('\n')
  const { mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')
  mkdirSync(join(REPO, 'tmp', 'sing'), { recursive: true })
  writeFileSync(probe, code, 'utf8')
  const py = existsSync(DEFAULT_PY) ? DEFAULT_PY : process.env.QQBOT_SING_PYTHON || ''
  if (!py || !existsSync(py)) {
    console.log('      （跳过：找不到可用解释器）')
  } else {
    const r = spawnSync(py, [probe], { encoding: 'utf8', timeout: 120000 })
    try { rmSync(probe, { force: true }) } catch { /* ignore */ }
    const out = String(r.stdout || '') + String(r.stderr || '')
    const pick = (out.match(/PICK=(.*)/) || [])[1]
    const exec = (out.match(/EXEC=(.*)/) || [])[1]
    const venv = (out.match(/VENV=(.*)/) || [])[1]
    console.log(`      pick=${pick}\n      exec=${exec}\n      venv=${venv}`)
    ok('[S2-e] sing.py 里能算出子解释器', typeof pick === 'string' && pick.trim().length > 3, out.slice(0, 300))
    // 关键断言：子解释器必须始终是"当前这个"。2026-12-22：以前还带 `!inVenv ||`
    //   而默认就是用 VENV_PY 跑的（exec===venv），于是这条永远为真 —— 即使
    //   _pick_child_python 返回别的东西/None 也绿。现在无条件比对。
    ok('[S2-e] 子解释器始终复用当前解释器（Node 选的就是实际跑的）',
      String(pick).trim().toLowerCase() === String(exec).trim().toLowerCase(),
      { pick, exec, venv })
  }
}

delete process.env.QQBOT_SING_PYTHON
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)
