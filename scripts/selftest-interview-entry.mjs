// 面试入口与流程自测（2026-12-24）
// 锁住四件事：
//   1. 三处入口共用同一个开关 .qqbot/modules.state.json:{interview:bool}
//   2. 开着时 QQ 命令链路完整可用（开场→出题→作答→点评→下一题→结束）
//   3. /下一题 在 asking/followup 阶段真的推进（曾经的 proceed() 空操作回归）
//   4. 五个板块（含复试口语 oral）都能抽到并打分
// 全部用临时数据根，不碰真机 profile。
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions')

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

const { moduleStateOf } = await import('file:///' + join(EXT, 'lib', 'module-gate.mjs').replace(/\\/g, '/'))
const cmd = (await import('file:///' + join(EXT, 'commands', 'interview.mjs').replace(/\\/g, '/'))).default
const core = await import('file:///' + join(EXT, 'lib', 'interview-core.mjs').replace(/\\/g, '/'))

function makeRoot(on) {
  const root = mkdtempSync(join(tmpdir(), 'iv-selftest-'))
  mkdirSync(join(root, '.qqbot'), { recursive: true })
  writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({ interview: on }, null, 2), 'utf8')
  return root
}
const ctxOf = (root) => (name, raw) => ({
  caps: { paths: { dataRoot: root } },
  command: { name, raw },
  message: { kind: 'c2c', senderId: 'u-selftest' },
  peer: { scope: 'c2c', openid: 'u-selftest' },
  replyTarget: {},
})

const roots = []
try {
  // ── 1. 开关语义 ────────────────────────────────────────────────
  console.log('[1] 模块开关')
  const rOn = makeRoot(true); roots.push(rOn)
  const rOff = makeRoot(false); roots.push(rOff)
  const sOn = moduleStateOf('interview', { dataRoot: rOn })
  const sOff = moduleStateOf('interview', { dataRoot: rOff })
  ok('开着时 from=state 且 enabled=true', sOn.enabled === true && sOn.from === 'state', JSON.stringify(sOn))
  ok('关着时 enabled=false', sOff.enabled === false, JSON.stringify(sOff))

  // ── 2. 关着时 QQ 命令不开会话 ───────────────────────────────────
  console.log('[2] 关着时拒绝开场')
  const offReply = String((await cmd.handler(ctxOf(rOff)('面试', '')))?.content ?? '')
  ok('关着时 /面试 有提示且不开题', offReply.length > 0 && !/第\s*1\s*题/.test(offReply), offReply.slice(0, 50))
  ok('关着时提示里写了怎么打开', /设置页|模块/.test(offReply), offReply.slice(0, 60))

  // ── 3. 开着时整条链路 ──────────────────────────────────────────
  console.log('[3] 开着时 QQ 命令链路')
  const call = async (n, r) => String((await cmd.handler(ctxOf(rOn)(n, r)))?.content ?? '')
  const greet = await call('面试', '')
  ok('开场白有内容', greet.length > 0)
  ok('开场白提到"五个板块"', /五个板块/.test(greet))
  const q1 = await call('面试开始', '')
  ok('出第 1 题', /第\s*1\s*题/.test(q1), q1.split('\n')[0])
  const a1 = await call('答', '我会先定目标、看学情，用导入和提问带动互动，最后小结，注意节奏和反馈。')
  ok('作答有回应', a1.length > 0)

  // ── 4. /下一题 真的推进（proceed 空操作回归）─────────────────────
  console.log('[4] /下一题 推进')
  const nxt = await call('下一题', '')
  const m = nxt.match(/第\s*(\d+)\s*题/)
  ok('/下一题 后题号变成 2（不再原地打转）', !!m && m[1] === '2', nxt.split('\n')[0])
  ok('/下一题 后题面换了（不含第 1 题的原题干）', !/十分钟讲一个知识点/.test(nxt), nxt.slice(0, 60))

  const mid = await call('面试点评', '')
  ok('/面试点评 有内容', mid.length > 0)

  // ── 5. 五个板块都能抽到（oral 回归）────────────────────────────
  console.log('[5] 五板块覆盖')
  const root5 = makeRoot(true); roots.push(root5)
  const s5 = core.createSession(root5, {})
  // createSession 返回 publicState；队列在 session 文件里，读回来取题目顺序
  const sid = s5.sid
  const sess = core.loadSession(root5, sid)
  ok('会话存盘且能读回', !!sess, sid)
  const cats = (sess?.queue || []).map((q) => q.categoryName)
  for (const w of ['教学能力', '学科专业', '情景应变', '自我认知', '复试口语'])
    ok(`队列含 ${w}`, cats.includes(w), cats.join('/'))
  ok('队列共 5 题', (sess?.queue || []).length === 5, String((sess?.queue || []).length))
  ok('开场白（state.say）提到五个板块', /五个板块/.test(String(s5?.say || '')))
  ok('占位题库 JSON 可解析',
    (() => { try { JSON.parse(readFileSync(join(EXT, 'interview', 'question-bank.placeholder.json'), 'utf8')); return true } catch { return false } })())
  const rb = JSON.parse(readFileSync(join(EXT, 'interview', 'rubric.placeholder.json'), 'utf8'))
  ok('占位评分表有 oral 维度', (rb.dimensions || []).some((d) => d.id === 'oral'))
  ok('oral 维度有非空关键词', (rb.dimensions || []).find((d) => d.id === 'oral')?.keywords?.length > 0)

  // ── 6. 浮窗入口：按钮 + 具名窗口 ────────────────────────────────
  console.log('[6] 浮窗入口')
  const petSrc = readFileSync(join(EXT, 'hooks', 'pet-panel.mjs'), 'utf8')
  ok('浮窗页有面试按钮 #ivw', /id="ivw"/.test(petSrc))
  ok('浮窗按钮走具名窗口 qqbot-interview', /window\.open\([^)]*'qqbot-interview'/.test(petSrc))
  ok('浮窗不再用裸 <a target="_blank"> 作为唯一入口',
    !/href="\/api\/qqbot-settings\/interview"[^>]*target="_blank"/.test(petSrc))
  ok('浮窗点击前先查模块状态', /interview\/status/.test(petSrc))

  const setSrc = readFileSync(join(REPO, 'client', 'qqbot-settings.js'), 'utf8')
  ok('设置页按钮也用同一个具名窗口', /window\.open\(iu,\s*'qqbot-interview'/.test(setSrc))
  ok('设置页按钮打开后聚焦已有窗口', /iw\.focus\(\)/.test(setSrc))
} finally {
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }
}

console.log(`\n通过 ${pass} · 失败 ${fail}`)
process.exit(fail ? 1 : 0)
