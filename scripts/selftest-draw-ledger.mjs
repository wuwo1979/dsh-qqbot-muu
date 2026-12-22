// -*- coding: utf-8 -*-
/**
 * 出图任务台账自检（K4 · prompt_id 持久化 / 重启认领）
 *
 * 为什么要单独一个脚本：
 *   selftest-draw-jobgate 走的是"提交 → 轮询 → 取图"主链路，台账只是顺手落一笔，
 *   断言不到"重启后还认不认得回来"。而重启认领恰恰是这次要修的核心问题：
 *   以前 prompt_id 只在内存里，进程一重启就彻底断了线索。
 *
 * 这个脚本全部在隔离数据根里跑，绝不动真实台账。
 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const E = process.env.QQBOT_EXT_DIR || join(process.cwd(), 'dshqqbot', '.qqbot-extensions')
const root = mkdtempSync(join(tmpdir(), 'qqbot-ledger-'))
process.env.QQBOT_MEMORY_DATA_ROOT = root

const core = await import(pathToFileURL(join(E, 'lib', 'draw-core.mjs')).href)
const { idempotencyKey, readTaskLedger, writeTaskLedger, upsertTask, pendingTasks, taskLedgerPath, dataRootOf } = core

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${detail ? '  ← ' + detail : ''}`) }
}

const cfg = { dataRoot: root }

/** 台账那一整块源码（从注释头到 checkImageBytes 之前）。多处断言都靠它。 */
function srcTextForLedger() {
  const s = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8')
  const a = s.indexOf('// ── 出图任务台账')
  const b = s.indexOf('export function checkImageBytes')
  return a >= 0 && b > a ? s.slice(a, b) : ''
}

// ── 1. 落点 ────────────────────────────────────────────────────────────────
console.log('\n[L1] 台账落在数据根下（不落仓库、不落包目录）')
{
  ok('[L1] dataRootOf 认显式 dataRoot', dataRootOf(cfg) === root, dataRootOf(cfg))
  ok('[L1] 台账路径在数据根里', taskLedgerPath(cfg) === join(root, 'draw-tasks.json'), taskLedgerPath(cfg))
  const srcText = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8')
  ok('[L1] 台账路径由 dataRootOf 拼出来（不是写死的绝对路径）',
    /export function taskLedgerPath\(cfg\)\s*\{\s*return join\(dataRootOf\(cfg\)/.test(srcText.replace(/\r/g, '')))
  // 注意：不能断言"台账路径里没有 C:/Users" —— 测试自己的临时目录就在 Windows 的
  // C:/Users/<name>/AppData/Local/Temp 下，这条必然失败（而且失败得很没意义）。
  // 要防的是**打包机路径被烘死进代码**，所以查源码。
  const srcForPath = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8')
  const ledgerBlockForPath = srcForPath.slice(srcForPath.indexOf('// ── 出图任务台账'), srcForPath.indexOf('export function checkImageBytes'))
  ok('[L1] 台账代码里没有烘死本机绝对路径',
    !/[A-Za-z]:[\\/]+Users[\\/]/.test(ledgerBlockForPath), ledgerBlockForPath.length + ' chars')
  ok('[L1] 台账代码里没有烘死盘符根路径（C:/F: 这种）',
    !/['"][A-Za-z]:[\\/]/.test(ledgerBlockForPath))
}

// ── 2. 幂等键 ──────────────────────────────────────────────────────────────
console.log('\n[L2] 幂等键：同输入同键、异输入异键、不含明文提示词')
{
  const base = { prompt: '一只白猫', width: 1024, height: 1024, steps: 8, seed: 42, arch: 'krea2', lora: 'k.safetensors' }
  const k1 = idempotencyKey(base)
  const k2 = idempotencyKey({ ...base })
  ok('[L2] 同样的输入算出同一个键', k1 === k2, `${k1} vs ${k2}`)
  ok('[L2] 键是定长十六进制（能安全当文件名/字段）', /^[0-9a-f]{24}$/.test(k1), k1)
  ok('[L2] 键里看不到提示词明文', !k1.includes('白猫') && !/[一-龥]/.test(k1), k1)
  // 任何一个参数变了都要变键 —— 少比一个字段，"改个 seed 却认成同一张"就会复用到旧图
  for (const [field, val] of [['prompt', '一只黑猫'], ['width', 2048], ['height', 768], ['steps', 12], ['seed', 43], ['arch', 'qwen'], ['lora', 'other.safetensors']]) {
    ok(`[L2] 改动 ${field} 会换键`, idempotencyKey({ ...base, [field]: val }) !== k1, field)
  }
  // 空白/大小写这类"看着一样其实不一样"的输入，宁可当不同任务，也不要误合并
  ok('[L2] 提示词仅差空格也算不同任务', idempotencyKey({ ...base, prompt: '一只白猫 ' }) !== k1)
}

// ── 3. 读写与原子性 ────────────────────────────────────────────────────────
console.log('\n[L3] 台账读写：不存在当空、坏了当空、写一半不留半截')
{
  ok('[L3] 文件不存在时读出空台账', readTaskLedger(cfg).tasks.length === 0)
  ok('[L3] 文件不存在时不报错也不抛', (() => { try { readTaskLedger(cfg); return true } catch { return false } })())

  // 坏文件（半截 JSON）不能把出图搞挂
  writeFileSync(taskLedgerPath(cfg), '{"version":1,"tasks":[{"taskId":"x"', 'utf8')
  const broken = readTaskLedger(cfg)
  ok('[L3] 台账文件损坏时退回空台账（不抛）', Array.isArray(broken.tasks) && broken.tasks.length === 0)

  // 结构不对（tasks 不是数组）也要能兜住
  writeFileSync(taskLedgerPath(cfg), '{"version":1,"tasks":"oops"}', 'utf8')
  ok('[L3] tasks 字段类型不对时退回空台账', readTaskLedger(cfg).tasks.length === 0)

  // 正常写读
  rmSync(taskLedgerPath(cfg), { force: true })
  ok('[L3] 写台账返回 true', writeTaskLedger(cfg, { tasks: [{ taskId: 'a1', status: 'queued' }] }) === true)
  ok('[L3] 写完能读回来', readTaskLedger(cfg).tasks.length === 1 && readTaskLedger(cfg).tasks[0].taskId === 'a1')

  // 写入后不留 .part 垃圾
  ok('[L3] 写完不留 .part- 临时文件',
    !readdirSync(root).some((f) => f.includes('.part-')), readdirSync(root).filter((f) => f.includes('.part-')).join(','))

  // ★ 原子性：写临时文件成功、rename 之前炸掉 —— 目标文件必须还是上一次的完整内容
  const before = readFileSync(taskLedgerPath(cfg), 'utf8')
  const hooks = core.__workflowForTest || {}
  const setFsHooks = hooks.setFsHooks
  ok('[L3] 暴露了落盘注入钩子（不然测不出原子性）', typeof setFsHooks === 'function')
  if (typeof setFsHooks === 'function') {
    // 钩子只"写临时文件然后炸"，绝不碰目标路径 —— 这是在演"rename 前断电"。
    // 如果生产代码没有先写临时文件、而是直接写目标文件（变异 L3），
    // 那么这个钩子根本不会被走到，目标文件会被直接覆盖成新内容，下面的断言就会红。
    let hookCalled = false
    setFsHooks({
      ledgerWrite: (tmp, dst, body) => {
        hookCalled = true
        writeFileSync(tmp, body)
        throw new Error('模拟 rename 前崩溃')
      },
    })
    const okWrite = writeTaskLedger(cfg, { tasks: [{ taskId: 'b2', status: 'queued' }] })
    setFsHooks(null)
    ok('[L3] 生产实现走的是「先写临时文件」这条路（钩子被调用）', hookCalled === true)
    ok('[L3] 台账写到一半崩了要返回 false（不谎报成功）', okWrite === false)
    ok('[L3] 崩了之后台账还是上一次的完整内容（不是半截 JSON）',
      readFileSync(taskLedgerPath(cfg), 'utf8') === before, readFileSync(taskLedgerPath(cfg), 'utf8').slice(0, 80))
    ok('[L3] 崩了之后没有 .part- 垃圾残留',
      !readdirSync(root).some((f) => f.includes('.part-')), readdirSync(root).filter((f) => f.includes('.part-')).join(','))
    ok('[L3] 崩了之后台账仍然可解析', readTaskLedger(cfg).tasks.length === 1)

    // ★ 不设钩子走生产默认分支：临时文件必须是**另一个路径**（不能等于目标），
    //   否则 rename 就退化成覆盖写，原子性名存实亡。
    ok('[L3] 生产默认分支里 tmp 与目标不是同一个路径',
      /writeFileSync\(tmp, body\);\s*\n\s*renameSync\(tmp, p\);/.test(
        srcTextForLedger().replace(/\r/g, '')), '没找到 writeFileSync(tmp)+renameSync(tmp,p)')
    ok('[L3] 生产实现没有直接 writeFileSync 到目标路径',
      !/writeFileSync\(p,\s*body\)/.test(srcTextForLedger()))
  }
}

// ── 4. upsert 语义 ────────────────────────────────────────────────────────
console.log('\n[L4] upsertTask：同任务号就更新，不当成新任务')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  upsertTask(cfg, 'T1', { status: 'submitting', submitted: false, promptId: '' })
  upsertTask(cfg, 'T2', { status: 'submitting', submitted: false, promptId: '' })
  ok('[L4] 两条不同任务各占一条', readTaskLedger(cfg).tasks.length === 2)
  upsertTask(cfg, 'T1', { status: 'queued', submitted: true, promptId: 'pid-aaa' })
  const after = readTaskLedger(cfg).tasks
  ok('[L4] 同一任务号再写不会新增条目', after.length === 2, String(after.length))
  const t1 = after.find((t) => t.taskId === 'T1')
  ok('[L4] 补写的 prompt_id 真的落进去了', t1 && t1.promptId === 'pid-aaa', JSON.stringify(t1))
  ok('[L4] 状态被更新成 queued', t1 && t1.status === 'queued')
  ok('[L4] 有 createdAt', !!(t1 && t1.createdAt), JSON.stringify(t1))
  ok('[L4] 有 updatedAt 且随更新变化', !!(t1 && t1.updatedAt) && t1.updatedAt >= t1.createdAt)
  // 另一个任务不能被顺手改掉
  ok('[L4] 别的任务不受影响', after.find((t) => t.taskId === 'T2').promptId === '')
  // upsert 返回值就是落盘的那条
  const rec = upsertTask(cfg, 'T3', { status: 'done' })
  ok('[L4] upsertTask 返回落盘的记录', rec && rec.taskId === 'T3' && rec.status === 'done')
  ok('[L4] 返回值与文件里的一致',
    JSON.stringify(readTaskLedger(cfg).tasks.find((t) => t.taskId === 'T3')) === JSON.stringify(rec))
}

// ── 5. 重启认领 ───────────────────────────────────────────────────────────
console.log('\n[L5] 重启后认领：只认"提交过但没交付"的，且不认太老的')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const now = Date.now()
  const iso = (ms) => new Date(ms).toISOString()
  upsertTask(cfg, 'DONE1', { status: 'done', promptId: 'p1', createdAt: iso(now - 60000) })
  upsertTask(cfg, 'FAIL1', { status: 'failed', promptId: 'p2', createdAt: iso(now - 60000) })
  upsertTask(cfg, 'RUN1', { status: 'queued', submitted: true, promptId: 'p3', createdAt: iso(now - 60000) })
  upsertTask(cfg, 'UNK1', { status: 'submitting', submitted: 'unknown', promptId: '', createdAt: iso(now - 60000) })
  upsertTask(cfg, 'OLD1', { status: 'queued', promptId: 'p5', createdAt: iso(now - 48 * 3600_000) })

  const pend = pendingTasks(cfg, { now })
  const ids = pend.map((t) => t.taskId).sort()
  ok('[L5] 已交付的不算待认领', !ids.includes('DONE1'), ids.join(','))
  ok('[L5] 已失败的不算待认领', !ids.includes('FAIL1'), ids.join(','))
  ok('[L5] 提交了没交付的算待认领', ids.includes('RUN1'), ids.join(','))
  ok('[L5] "不确定提没提交"的也算待认领（最危险的那类）', ids.includes('UNK1'), ids.join(','))
  ok('[L5] 太老的（48 小时前）不再认领', !ids.includes('OLD1'), ids.join(','))
  ok('[L5] 待认领的带着 prompt_id（能直接查 history 复用原图）',
    pend.find((t) => t.taskId === 'RUN1').promptId === 'p3')

  // maxAgeMs 可调：把窗口调到 72 小时，48 小时前那条就该出现了
  const wide = pendingTasks(cfg, { now, maxAgeMs: 72 * 3600_000 }).map((t) => t.taskId)
  ok('[L5] maxAgeMs 可调（调大后老任务重新纳入）', wide.includes('OLD1'), wide.join(','))

  // createdAt 缺失/损坏的记录不能进待认领（否则永远清不掉）
  upsertTask(cfg, 'BAD1', { status: 'queued' })
  const raw = JSON.parse(readFileSync(taskLedgerPath(cfg), 'utf8'))
  raw.tasks.find((t) => t.taskId === 'BAD1').createdAt = 'not-a-date'
  writeFileSync(taskLedgerPath(cfg), JSON.stringify(raw), 'utf8')
  ok('[L5] createdAt 坏掉的记录不进待认领（不会永远清不掉）',
    !pendingTasks(cfg, { now }).some((t) => t.taskId === 'BAD1'))
}

// ── 6. 容量上限 ───────────────────────────────────────────────────────────
console.log('\n[L6] 台账不会无限长大')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const many = []
  for (let i = 0; i < 260; i++) many.push({ taskId: 'M' + i, status: 'done', createdAt: new Date().toISOString() })
  writeTaskLedger(cfg, { tasks: many })
  const after = readTaskLedger(cfg).tasks
  ok('[L6] 写入时截到上限 200 条', after.length === 200, String(after.length))
  ok('[L6] 保留的是最新的那批（末尾 200 条）',
    after[after.length - 1].taskId === 'M259' && after[0].taskId === 'M60', `${after[0].taskId}..${after[after.length - 1].taskId}`)
}

// ── 7. 不记提示词（隐私硬要求）─────────────────────────────────────────────
console.log('\n[L7] 台账里绝不出现提示词明文')
{
  rmSync(taskLedgerPath(cfg), { force: true })
  const secret = '我的家庭住址是某某路 12 号'
  const key = idempotencyKey({ prompt: secret, width: 512, height: 512, steps: 4, seed: 1, arch: 'krea2', lora: '' })
  upsertTask(cfg, 'PRIV1', { status: 'submitting', idempotencyKey: key, arch: 'krea2', width: 512, height: 512, steps: 4, seed: 1 })
  const disk = readFileSync(taskLedgerPath(cfg), 'utf8')
  ok('[L7] 磁盘上找不到提示词原文', !disk.includes(secret), disk.slice(0, 120))
  ok('[L7] 磁盘上也找不到提示词里的任何一段', !disk.includes('某某路') && !disk.includes('家庭住址'))
  ok('[L7] 只留了哈希', disk.includes(key))
  const srcText = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8')
  // 台账那几段里不许直接写 prompt 字段
  const ledgerBlock = srcText.slice(srcText.indexOf('// ── 出图任务台账'), srcText.indexOf('export function checkImageBytes'))
  ok('[L7] 台账代码块里没有把 prompt 原文塞进记录',
    !/promptId:\s*prompt|prompt:\s*prompt/.test(ledgerBlock), ledgerBlock.length + ' chars')
  ok('[L7] 幂等键那行确实只喂给 createHash', /createHash\('sha256'\)/.test(ledgerBlock))
}

// ── 8. 接线：draw() 真的会写台账 ──────────────────────────────────────────
console.log('\n[L8] 接线：draw() 在提交前后真的落台账（不能只测函数）')
{
  const srcText = readFileSync(join(E, 'lib', 'draw-core.mjs'), 'utf8').replace(/\r/g, '')
  ok('[L8] 提交前先落一条（含任务号与幂等键）',
    /upsertTask\(c,\s*drawTaskId,\s*\{\s*\n?\s*status:\s*'submitting'/.test(srcText))
  ok('[L8] 提交前那条里带 idempotencyKey', /idempotencyKey:\s*drawIdemKey/.test(srcText))
  ok('[L8] 拿到 prompt_id 后立刻补写',
    /upsertTask\(c,\s*drawTaskId,\s*\{\s*status:\s*'queued',\s*submitted:\s*true,\s*promptId:\s*pid\s*\}\)/.test(srcText))
  ok('[L8] 任务号不是固定值（每次出图唯一）',
    // 2026-12-22：draw() 外层会预分配 __preTaskId（同一次 draw 只有一个任务号），所以
    // 实际写法是 `String(opts.__preTaskId) || ('draw-' + t0 + '-' + Math.random…)`。
    /const drawTaskId = [^\n]*'draw-' \+ t0 \+ '-' \+ Math\.random/.test(srcText))
  // ★ 隐私断言必须查**draw() 里的那几次 upsertTask**，不能只查台账函数本身：
  //   把 prompt 原文塞进画任务的 upsert 里，台账模块自己是干净的，
  //   光扫"台账那一块"永远扫不出来（变异 L7 就是这样漏网的）。
  const upsertCalls = srcText.match(/upsertTask\(c,\s*drawTaskId,\s*\{[\s\S]*?\}\)/g) || []
  ok('[L8] draw() 里能找到 upsertTask 调用', upsertCalls.length >= 2, String(upsertCalls.length))
  ok('[L8] 这几次 upsert 都没把提示词原文写进去',
    upsertCalls.every((c) => !/\bprompt\b\s*[,:}]|\bpromptText\b|\bprompt:/i.test(c.replace(/promptId/g, ''))),
    upsertCalls.join(' | ').slice(0, 300))
  ok('[L8] 台账写入失败不影响出图（upsertTask 自身不抛）', (() => {
    // 把数据根指到一个不可写的路径，验证 upsert 仍不抛
    try {
      const bad = { dataRoot: join(root, 'nope', 'deeper') }
      upsertTask(bad, 'X', { status: 'queued' })
      return true
    } catch { return false }
  })())
}

rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
