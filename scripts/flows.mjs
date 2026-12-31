#!/usr/bin/env node
/**
 * flows.mjs — qqbot 的「流程归一」入口（2026-11-29）
 *
 * 为什么要有它：插件版本、生图、桌宠皮肤、环境自检原来散在十几个人肉步骤里
 * （改 package.json → 改 CHANGELOG → release:check → sync-plugin-copies → 手动重启），
 * 漏一步就是「重启了却没生效」「副本里的注册表是空的」这类问题。这里把每个流程收成一条命令。
 *
 * 用法：
 *   node scripts/flows.mjs list
 *   node scripts/flows.mjs doctor                 # 兼容性自检（不写任何文件）
 *   node scripts/flows.mjs version patch|minor|major
 *   node scripts/flows.mjs sync                   # = scripts/sync-plugin-copies.mjs
 *   node scripts/flows.mjs pet --count 4          # 用本地生图做桌宠皮肤候选（img2img 保角色）
 *
 * 约定：所有产出落 out/<kind>/<yyyy-MM>/ 或 out/pet-skins/<yyyy-MM-dd>/；
 *      模型清单唯一来源是 config/models.registry.json（scripts/model-registry.py --write）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
// ⚠️ 不能静态 import './selfupdate-lib.mjs'：
//    selftest-flows-exit / entry-parity 会把 flows.mjs 单独复制进临时 repo 跑（那里没有脚本目录），
//    静态 import 会让它们直接 ERR_MODULE_NOT_FOUND，把整个入口测试误判成红。
//    和上面 dist/shared/paths.js 一样，动态 import + 兜底。
let _installedRoots = null
try {
  _installedRoots = (await import('./selfupdate-lib.mjs')).installedRoots
} catch { /* 临时 repo / 缺脚本：下面会跳过副本检查 */ }

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// 2026-12-22（P2）：以前写死作者机的 Anaconda。现在与 dist/shared/paths.js 共用同一套探测：
//   QQBOT_PY（旧名字，保留）→ QQBOT_PYTHON → 仓库 .venv-draw → config/local-python.json → PATH。
// 注意：必须动态 import 并兜底 —— selftest-flows-exit / entry-parity 会把 flows.mjs 单独
// 复制进临时 repo 跑（那里没有 dist/），静态 import 会让它们直接 ERR_MODULE_NOT_FOUND。
let PY = String(process.env.QQBOT_PY || '').trim()
if (!PY) {
  try {
    const { pickPython } = await import(new URL('../dist/shared/paths.js', import.meta.url))
    PY = pickPython()
  } catch {
    PY = process.platform === 'win32' ? 'python' : 'python3'
  }
}

// ── R2-EXIT：BLOCKED 专用退出码 ───────────────────────────────────────────
// 「外部依赖缺失」和「代码坏了」必须是两种可区分的信号，否则只能二选一：
//   要么把缺依赖当失败（整条线永远红，后来者就会删测试），
//   要么当成功（异常能穿过整条线，假绿）。
// 约定：脚本想报 BLOCKED 就 exit(78)（EX_CONFIG，sysexits.h）+ 打一行结构化原因。
// **只有 78 才可能被当成 BLOCKED，而且必须是 SELFTEST_EXTERNAL=1 的条目**；
// 其余任何非零（1 断言红、语法错误、超时、信号、缺脚本）一律 FAIL。
export const EXIT_BLOCKED = 78
const BLOCKED_MARK = 'SELFTEST_BLOCKED:'

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', windowsHide: false, ...opts })
  return r.status === 0
}

// 同 run，但把「怎么失败的」也带回来。
// R2-EXIT：旧实现只返回布尔，于是「抛异常 / 语法错误 / 超时 / 缺脚本」全被压成 false，
// 再被 external 归因一口吞掉 —— 异常能穿过整条回归线还 EXIT=0。
function runDetail(cmd, args, opts = {}) {
  const t0 = Date.now()
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', windowsHide: false, ...opts })
  const ms = Date.now() - t0
  // spawnSync 失败时 r.error 有值：ENOENT（找不到可执行）、ETIMEDOUT 等
  if (r.error) {
    const code = r.error.code || 'ERROR'
    return { ok: false, ms, kind: code === 'ETIMEDOUT' ? 'timeout' : 'spawn', signal: null, status: null, detail: `${code}: ${r.error.message}` }
  }
  if (r.signal) {
    return { ok: false, ms, kind: 'signal', signal: r.signal, status: null, detail: `被信号 ${r.signal} 终止` }
  }
  const status = r.status == null ? null : r.status
  if (status === 0) return { ok: true, ms, kind: 'pass', signal: null, status, detail: '' }
  return { ok: false, ms, kind: 'exit', signal: null, status, detail: `退出码 ${status}` }
}

function readJson(p) {
  try { return JSON.parse(String(readFileSync(p, 'utf8')).replace(/^\uFEFF/, '')) } catch { return null }
}

function fmtMB(n) {
  const b = Number(n || 0)
  return b >= 1024 * 1024 ? (b / 1024 / 1024).toFixed(0) + 'MB' : Math.max(1, Math.round(b / 1024)) + 'KB'
}

// ── doctor：兼容性 / 安装态自检 ────────────────────────────────────────────
function doctor() {
  const rows = []
  const ok = (name, pass, detail) => rows.push({ name, pass: !!pass, detail: detail || '' })

  // 1) 注册表存在、且不是空表（空表就是「面板里一个模型都没有」的直接原因）
  const regPath = join(ROOT, 'config', 'models.registry.json')
  const reg = readJson(regPath)
  const n = (reg && Array.isArray(reg.models)) ? reg.models.length : 0
  ok('模型注册表非空', n > 0, n ? `${n} 个模型 · ${reg.total_gb || '?'}GB · root=${reg.root || '?'}` : 'config/models.registry.json 缺失或 models 为空 —— 跑 python scripts/model-registry.py --write')

  // 2) 注册表 root 必须指向真有 .models 的那一层（副本里没有 .models 就是空表的元凶）
  const realModels = existsSync(join(ROOT, '.models'))
  ok('仓库根有 .models', realModels, realModels ? join(ROOT, '.models') : '找不到 .models —— 这台机器还没放模型，属于正常但模型相关功能不可用')

  // 3) 模块注册表可解析、id 唯一
  const mods = readJson(join(ROOT, 'config', 'modules.json'))
  const ids = mods && Array.isArray(mods.modules) ? mods.modules.map((m) => m.id) : []
  ok('模块注册表可解析', !!mods && ids.length > 0, `${ids.length} 个模块 / ${(mods && mods.groups || []).length} 组`)
  ok('模块 id 唯一', new Set(ids).size === ids.length, new Set(ids).size === ids.length ? '' : '有重复 id，浮窗标签会串')

  // 4) 代码语法（失败的插件会让宿主整块白屏）
  for (const f of ['settings-host.js', 'client/qqbot-settings.js', 'entry.js']) {
    const p = join(ROOT, f)
    if (!existsSync(p)) { ok(`语法 ${f}`, false, '文件不存在'); continue }
    const r = spawnSync(process.execPath, ['--check', p], { windowsHide: true })
    ok(`语法 ${f}`, r.status === 0, r.status === 0 ? '' : String(r.stderr || '').slice(0, 200))
  }

  // 5) DSH 所有 profile 的安装副本：版本必须等于仓库版本、模型注册表不能空
  //    （2026-12-14 实测：运行的是 desktop，sync 却只覆盖了 web，副本停在 0.1.18）
  //    路径解析统一走 selfupdate-lib.installedRoots()：
  //    不写死发行版目录名（dsh-desktop / .dsh / DSH_HOME 都认），
  //    也不把没人指向的残留副本算进来（否则会永远红着，最后没人看这条）。
  const repoVersion = String(readJson(join(ROOT, 'package.json'))?.version || '')
  let copies = []
  try {
    copies = _installedRoots ? _installedRoots()
      .filter((r) => r.linked !== false)
      .map((r) => ({ profile: r.profileName, dir: join(r.root, r.pkgName), label: r.profileName })) : []
  } catch { /* 没有 profiles 就跳过 */ }
  if (!copies.length) ok('安装副本', true, '没检测到 DSH 插件副本（可能不是本机运行）')
  for (const c of copies) {
    const copyVer = String(readJson(join(c.dir, 'package.json'))?.version || '')
    const copyReg = join(c.dir, 'config', 'models.registry.json')
    const st = existsSync(copyReg) ? statSync(copyReg) : null
    const cj = st ? readJson(copyReg) : null
    const cn = (cj && Array.isArray(cj.models)) ? cj.models.length : 0
    ok(`安装副本 ${c.label}`,
      copyVer === repoVersion && cn > 0,
      `v${copyVer || '?'}${copyVer === repoVersion ? '' : '（仓库 v' + repoVersion + '，跑 node scripts/sync-plugin-copies.mjs）'} · ${st ? cn + ' 个模型' : '缺 models.registry.json'}`)
  }

  // 6) 产出目录约定
  for (const d of ['out/image', 'out/video', 'out/audio', 'out/pet-skins']) {
    ok(`产出目录 ${d}`, existsSync(join(ROOT, d)), existsSync(join(ROOT, d)) ? '' : '还没建（第一次产出会自动建）')
  }

  // 7) 过程性文件分区表（2026-11-30）：所有缓存/临时目录必须在这里登记，才会被 clean 管到
  const store = readJson(join(ROOT, 'config', 'storage.json'))
  const sad = (store && Array.isArray(store.areas)) ? store.areas : []
  const badArea = sad.filter((a) => !a.id || !a.name || (!a.globs && !a.osTemp) || typeof a.autoClean !== 'boolean')
  ok('存储分区表可用', sad.length > 0 && badArea.length === 0,
    sad.length ? `${sad.length} 个分区（${sad.filter((a) => a.autoClean).length} 个可自动清理）` : 'config/storage.json 缺失或无效')
  ok('安全审计脚本就位', existsSync(join(ROOT, 'scripts', 'security-check.mjs')), 'node scripts/security-check.mjs')

  const bad = rows.filter((r) => !r.pass)
  console.log('\n=== qqbot doctor ===\n')
  for (const r of rows) console.log(`${r.pass ? '✓' : '✗'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`)
  console.log(`\n${rows.length - bad.length}/${rows.length} 通过${bad.length ? `，${bad.length} 项需要处理` : ''}\n`)
  return bad.length ? 1 : 0
}

// ── version：版本号 + CHANGELOG 一起改（漏一处就会出现「版本没变但代码变了」）──
function version(kind) {
  const pkgPath = join(ROOT, 'package.json')
  const pkg = readJson(pkgPath)
  if (!pkg) { console.error('读不到 package.json'); return 1 }
  const cur = String(pkg.version || '0.0.0').split('.').map((x) => parseInt(x, 10) || 0)
  const next = cur.slice()
  if (kind === 'major') { next[0] += 1; next[1] = 0; next[2] = 0 }
  else if (kind === 'minor') { next[1] += 1; next[2] = 0 }
  else if (kind === 'patch') next[2] += 1
  else { console.error('用法: node scripts/flows.mjs version patch|minor|major'); return 1 }
  const from = cur.join('.')
  const to = next.join('.')
  pkg.version = to
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

  const clPath = join(ROOT, 'CHANGELOG.md')
  const today = new Date().toISOString().slice(0, 10)
  let head = ''
  try { head = String(readFileSync(clPath, 'utf8')) } catch { /* 没有就新建 */ }
  if (!head) head = '# 更新日志\n'
  // 插在第一个二级标题之前（保留之前的全部历史）
  const idx = head.indexOf('\n## ')
  const entry = `\n## ${to} — ${today}\n\n### 改了什么\n- （在这里写 1~3 条人话）\n\n### 兼容性\n- 旧配置缺字段 → 按内置默认值；旧接口保留；副本缺失的注册表自动回落。\n`
  const out = idx >= 0 ? head.slice(0, idx) + entry + head.slice(idx) : head + entry
  writeFileSync(clPath, out, 'utf8')

  console.log(`✓ 版本 ${from} → ${to}（package.json + CHANGELOG.md 已更新）`)
  console.log('下一步：① 填 CHANGELOG 的三条人话 ② node scripts/release-check.mjs ③ node scripts/flows.mjs sync ④ 重启 DSH')
  return 0
}

// ── pet：桌宠皮肤候选（img2img 保角色，只换衣服/质感）──────────────────────
const PET_OUTFITS = [
  { id: 'deepsea-gown', name: '深海夜礼服', prompt: 'elegant deep-sea navy evening gown with bioluminescent trim, pearl accents, translucent flowing fabric' },
  { id: 'sakura-kimono', name: '樱花和风', prompt: 'pink sakura kimono with cherry blossom pattern, soft ribbon obi, small hair ornament' },
  { id: 'moonlight', name: '月光白裙', prompt: 'pure white moonlight dress with silver embroidery, soft cool rim light, gentle glow' },
  { id: 'star-witch', name: '星海巫女', prompt: 'starry witch outfit, deep blue cloak with golden stars, small pointed hat, glowing constellation patterns' },
  { id: 'sailor', name: '水手服', prompt: 'navy and white sailor uniform, red neckerchief, crisp clean folds' },
  { id: 'winter', name: '冬日毛绒', prompt: 'fluffy winter coat with hood, soft cream scarf, warm knit texture' },
]
const PET_BASE_PROMPT = '1girl, chibi anime mascot, whale girl, long blue hair with aqua gradient, small whale tail, big expressive eyes, full body standing, facing viewer, soft cel shading, clean line art, plain simple background, high detail, keep the same face and pose as the reference'

function pet(argv) {
  const get = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
  const count = Math.max(1, Math.min(6, Number(get('count', 2)) || 2))
  const model = String(get('model', 'krea'))
  const denoise = String(get('denoise', '0.55'))
  const base = String(get('init', join(ROOT, 'assets', 'char', 'pose', 'idle.png')))
  const only = String(get('outfit', ''))
  const many = String(get('outfits', '')).split(',').map((x) => x.trim()).filter(Boolean)
  const noMatte = argv.includes('--no-matte')
  let list = PET_OUTFITS
  if (many.length) list = PET_OUTFITS.filter((x) => many.includes(x.id))
  else if (only) list = PET_OUTFITS.filter((x) => x.id === only)
  list = list.slice(0, count)
  const day = new Date().toISOString().slice(0, 10)
  const outDir = join(ROOT, 'out', 'pet-skins', day)
  mkdirSync(outDir, { recursive: true })
  const toolkit = join(ROOT, 'scripts', 'ai-toolkit.py')
  const matte = join(ROOT, 'scripts', 'matte-cutout.py')
  const report = []
  for (const o of list) {
    const raw = join(outDir, `${o.id}-raw.png`)
    const out = join(outDir, `${o.id}.png`)
    console.log(`\n▶ ${o.name} (${o.id}) → ${out}`)
    const r = spawnSync(PY, [toolkit, 'image', '--model', model, '--init', base, '--denoise', denoise,
      '-p', `${PET_BASE_PROMPT}, wearing ${o.prompt}`, '-o', raw, '--start', '--json'],
      { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 1800000, maxBuffer: 8 * 1024 * 1024 })
    const line = String(r.stdout || '').trim().split('\n').filter(Boolean).pop() || ''
    let data = null
    try { data = JSON.parse(line) } catch { /* 不是 JSON 就把原始尾巴写进报告 */ }
    const okOne = !!(data && data.ok && (data.files || []).length)
    let matteInfo = null
    if (okOne && !noMatte) {
      // 生图背景是纯色（黑/白），桌宠要透明 —— 统一在这里抠掉，边缘羽化 1px
      const m = spawnSync(PY, [matte, (data.files && data.files[0]) || raw, out], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 300000 })
      const mline = String(m.stdout || '').trim()
      matteInfo = { ok: m.status === 0, log: mline.slice(0, 300) }
      console.log(matteInfo.ok ? `✓ 抠图完成 ${mline.slice(0, 120)}` : `✗ 抠图失败：${mline.slice(0, 200)}`)
    }
    report.push({
      ...o, file: okOne && (noMatte || (matteInfo && matteInfo.ok)) ? (noMatte ? ((data.files && data.files[0]) || raw) : out) : '',
      ok: okOne && (noMatte || !!(matteInfo && matteInfo.ok)), model, denoise, seconds: (data && data.seconds) || 0,
      raw: okOne ? '' : line.slice(0, 400), matte: matteInfo,
    })
    console.log(okOne ? `✓ ${o.name} 出图完成（${(data.seconds || 0)}s）` : `✗ ${o.name} 失败：${line.slice(0, 300)}`)
  }
  const reportPath = join(outDir, 'report.json')
  writeFileSync(reportPath, JSON.stringify({ day, base, model, denoise, items: report }, null, 2), 'utf8')
  const okN = report.filter((x) => x.ok).length
  console.log(`\n${okN}/${report.length} 张成功 · 报告 ${reportPath}`)
  console.log('人工择优后：把选中的图复制到 assets/pet-outfits/xiaolan/<outfit>/pose/ 并在 manifest.json 里加一条 outfit。')
  return okN === report.length ? 0 : 1
}

// ── selftest：全量离线验收（2026-12-19）────────────────────────────────────
// 为什么要有它：npm run selftest 是一条 9 段的 && 长串，本地 / CI / release-all 各写一份
// ⇒ 三处清单必然漂移（实测就漂过：清单里写的 selftest-draw-privacy.mjs 一度不在 scripts/，
//   `npm.cmd run selftest` 直接 MODULE_NOT_FOUND；另有 4 个 privacy 自测根本没进任何清单）。
// 现在唯一真相是本文件下面的 SUITES 表，三方都从这里取。
//
// 分组（-g / --group，可逗号分隔，默认 all）：
//   core    = 队列/安全/会话/生命周期/UI 契约/解析 —— 每次改代码都该跑，十几秒
//   local   = 本地模型能力层（假后端，不开真模型）+ 本地链路
//   privacy = 出图隐私与特别关心可见性（4 个旧脚本 + 沙箱回归）
//   style   = 风格层削腔 / 精修 / 出图中文档位
//   models  = 本地模型真机清单自检（会探测 8188/8190/8199，不在 core 里）
// 只读约定：全部分组都不发真实消息、不登录、不冷启模型；假后端只监听 127.0.0.1 随机端口。
const SUITES = [
  // core
  { file: 'selftest-strata-control.mjs', group: 'core', note: '浮窗 Strata 卸载回读、暂停与恢复' },
  { file: 'selftest-busy-merge.mjs', group: 'core', note: '长任务多次超时保留同批，合并回复后整批确认' },
  { file: 'selftest-queue-meme.mjs',           group: 'core',    note: '排队/去重/合并/梗信号/风格/违禁词' },
  { file: 'selftest-safety.mjs',               group: 'core',    note: '伤人话识别与出站闸' },
  { file: 'selftest-relationship-review.mjs',  group: 'core',    note: '称呼、关系断言、行为指派及中性改写' },
  { file: 'selftest-relationship-review-v12.mjs', group: 'core', note: '引号/否定/条件/转述/跨逗号/@/谐音与误判漏判统计、设置页预览' },
  { file: 'selftest-operator-grants.mjs',      group: 'core',    note: '运营者预授权、撤销、过期、账号和用途隔离' },
  { file: 'selftest-operator-grants-hardening.mjs', group: 'core', note: '撤销墓碑、会签版本、CAS 防覆盖与多机器人消费端隔离' },
  { file: 'selftest-operator-grants-ui.mjs',      group: 'core',    note: '设置页委托管理：宿主认证、分栏、脱敏审计与申请-only' },
  { file: 'selftest-delivery-lifecycle.mjs',   group: 'core',    note: '投递意图幂等、写盘协调、热挂载生命周期' },
  { file: 'selftest-review-binding.mjs',       group: 'core',    note: '复盘身份绑定：不透明 ref、token 不进 URL、本人目标核验' },
  { file: 'selftest-recovery-v15.mjs', group: 'core', note: '补答回执隔离、故障分类和真实流式审查' },
  { file: 'selftest-v14-reliability.mjs',      group: 'core',    note: 'v14 断线续答、批次结案、模型恢复、全渠道最终稿与待核对入口' },
  { file: 'selftest-model-route-guard.mjs',    group: 'core',    note: '模型路由护栏：不存在的 provider/model 自动回退、坏 override 修复与运行期 NO_ADAPTER 修复' },
  { file: 'selftest-face-chat.mjs',            group: 'core',    note: '面对面闲聊与潮汐入口：token、内存历史、近期消息默认关、模块闸与陪伴页入口' },
  { file: 'selftest-companion-open.mjs',       group: 'core',    note: '陪伴统一入口与手机远程打开：令牌/吊销/白名单/命令权限/真实面板/浮窗文案' },
  { file: 'selftest-session-continuity.mjs',   group: 'core',    note: '会话隔离/补历史' },
  { file: 'selftest-session-title.mjs',        group: 'core',    note: '昵称解析/会话标题' },
  { file: 'selftest-lifecycle.mjs',            group: 'core',    note: '看门狗/timer 释放/turn 记账' },
  { file: 'selftest-catchup-recovery.mjs',     group: 'core',    note: 'QQ 积压合并、补答回执、账号隔离与失败重试' },
  { file: 'selftest-ui-contract.mjs',          group: 'core',    note: '浮窗契约（版本/硬件/聊天页）' },
  { file: 'selftest-chat-parse.mjs',           group: 'core',    note: '历史打包与气泡拆分' },
  { file: 'selftest-bot-attribution.mjs',      group: 'core',    note: '多机器人：自己的回声/别的机器人/群成员账归属' },
  // 2026-12-22（A4）：电源链路。守四件事：
  //   ① 脚本编码规则（.ps1 含中文必须带 BOM，批处理必须纯 ASCII）—— 无 BOM 的中文 ps1
  //      在 PS5.1/cp936 下会解析失败，23:20 的提醒在弹出前就死了，用户只看到「没提醒」；
  //   ② 用真实 PS5.1 Parser::ParseFile 解析 sleep-reminder / sleep-choice，必须 0 错；
  //   ③ 「今晚不关电脑」决策表：提前选/临执行撤销/重复触发/跨日恢复/过期标记/损坏内容；
  //   ④ 真跑 sleep-2325.cmd（shutdown 换成 PATH 前置的计数器替身）：跳过时必须 0 次动作。
  //      这一条必须真跑 cmd —— 曾经 :setfield 多拼一个 '=' 让所有分支落到 UNKNOWN，
  //      纯函数测试全绿、实机却永远不休眠。
  { file: 'selftest-power.mjs',                group: 'core',    note: '电源链路（编码/PS5.1解析/今晚不关决策/23:25执行器/任务XML）' },
  // local
  { file: 'selftest-local-models.mjs',         group: 'local',   note: '本地模型能力层（假后端）' },
  { file: 'selftest-wake-context.mjs',         group: 'local',   note: '代理上下文受本地引擎配置约束（隔离目录）' },
  { file: 'selftest-local-pipeline.mjs',       group: 'local',   note: '视觉链路/本地代答/打标' },
  // 2026-12-29：表情包/识图低 Token 专项（假 Ollama 只监听 127.0.0.1 随机端口，临时目录，不碰真实图库）
  { file: 'selftest-sticker-vision-cache.mjs', group: 'local',   note: '内容哈希缓存/并发去重/失败退避/打标与识图共享/人工标签优先/多图逐张/预检只做一次' },
  { file: 'selftest-ha-recovery.mjs',          group: 'local',   note: '恢复执行权：去重/fencing/租约/预算冷却/用户停止/真实就绪/本地守护恢复 tick' },
  // 2026-12-19：模型名解析（Q1）。全离线（假上游 + 临时登记表），所以放 local 组而不是 models 组
  // —— models 组那条要真打 11434，CI 里跑不了。
  { file: 'selftest-llm-router.mjs',           group: 'local',   note: '代理模型名解析/别名改写/未知名拒绝' },
  // 2026-12-20：宿主装配（D1）。把插件真复制进模拟宿主再 import，
  // 守三件事：① 插件依赖的 @deepseek-ai 由宿主提供、版本得落在宿主范围内（锁死不同版=双实例）；
  //          ② client.inject 只排激活顺序，那些包不该写进 dependencies；
  //          ③ 插件在宿主解析路径下真能 import 起来。宿主不在时整段判红，不静默跳过。
  { file: 'selftest-host-assembly.mjs',        group: 'local',   note: '宿主装配/依赖版本对齐/真实加载' },
  // 2026-12-20：身份四层分列（D2）。profile（宿主环境）/ ns（设置命名空间）/ 账号 / 数据根。
  // 从 settings-host.js 按函数名抽真实源码跑，守三件事：
  //   ① web 与 desktop 挂同一个 settingsNs 时存档路径必须不同（2026-10-11 凭据互顶事故的修法）；
  //   ② 老布局（不分 profile）的文件仍能读到、且原样保留（升级不丢配置、可回滚）；
  //   ③ profile 名取不到时退化路径可识别（_default / unknown），数据根不可写时必须抛错而非静默。
  { file: 'selftest-profile-ns.mjs',           group: 'local',   note: 'profile/ns/账号/数据根四层身份分列' },
  // 2026-12-19：网关路由契约（Q2）。纯静态读 config.json + 复刻 app.py 分支，不启动服务。
  // 守两件事：long_prompt_tokens 不能是 0/负数（否则阈值形同废除、全走 35B），
  //           以及 /v1/models 的 local-auto description 必须按配置生成而非写死。
  { file: 'selftest-gateway-routing.mjs',      group: 'local',   note: '网关路由阈值/分流边界/description 一致性' },
  // 2026-12-19：网关后端唤醒契约（Q4）。纯静态读 config.json。
  // 守三件事：① 只有走 8080 代理的后端才该有 wake_wait/wake_allow（ollama 直连 11434，
  //            加了是空转的假修复）；② strata 必须 wake_wait；③ 后端说明文字不许再提
  //            本机没装的模型（qwen2.5:7b / deepseek-r1:8b / qwen3:8b / qwen3-30b-companion）。
  { file: 'selftest-gateway-wake.mjs',         group: 'local',   note: '后端唤醒路径/超时余量/说明文字与现实一致' },
  // ★ v4 第 61 行：本地模型真机连通性要访问 11434，**不属于默认离线组**。
  //   旧实现放在 models 组，而默认 `-g all` 会跑 models ⇒ 每次日常回归都真打一次本机模型。
  //   而且那份脚本只 console.log、从不设退出码，就算模型没起也是"通过"。
  //   现在归到 device（默认排除），要连真机就用 -g device 或 -g all,device 显式打开。
  { file: 'selftest-local-llm.mjs',            group: 'device',  note: 'ollama 真机连通性（会打 11434；真机诊断，不是离线回归）', external: true },
  // 2026-12-19：出站延迟发送的会话隔离（U2 离线实验）。纯临时目录 + 假 ctx，不发真实请求。
  // 守一件事：语音发件箱是全局单文件，条目不带会话标识 + 补发用当前回合的 ctx
  //           ⇒ **A 群的语音会被发进 B 群**，同时 A 自己丢失。修复靠条目带 scope + drain 按 scope 过滤。
  { file: 'selftest-outbound-scope.mjs',       group: 'local',   note: '出站跨会话串台/不丢件/fail-closed' },
  // 2026-12-19：小天才最短闭环。只读，不装依赖、不起进程、不发消息。
  // ★ 2026-12-20 R2-EXIT 修正：这是**实机诊断**，不是离线回归。
  //   它读本机 frida/adb/手表与 bridge.log，结果随机器状态变；放进默认离线段等于把"今天手机关机"
  //   当成"代码坏了"。改为 group:'device'（默认 all 不含它，显式 -g device 才跑）。
  //   external:true 仍保留：只有 exit 78（BLOCKED）才会被记成「阻塞」，它的 X4 崩溃风暴是 exit 1 → 真失败。
  { file: 'selftest-xtc-closure.mjs',          group: 'device',  note: '小天才 7 段链路实机诊断（需 frida/adb/手表；缺件 exit78=阻塞，崩溃风暴=真失败）', external: true },
  // 2026-12-20 X1-RECOVERY：小天才 sidecar 崩溃循环的**离线**守卫。
  //   线上实录：本机解释器缺 frida → sidecar 一起来就 import 失败退出 →
  //   _healTick 每 90 秒照样白拉一次，累计 7241 次、bridge.log 涨到 17MB。
  //   这套不连设备、不起真进程、不碰 frida，只验：缺依赖时必须在拉起之前拦住、且只报一次；
  //   装上之后要能自动恢复（不用重启）。纯离线，进默认集。
  { file: 'selftest-xtc-heal.mjs',             group: 'local',   note: 'X1-RECOVERY 缺 frida 时不反复拉起必崩 sidecar / 只报一次 / 装好后自动恢复' },
  { file: 'selftest-bridge-rotate.mjs',        group: 'local',   note: 'X4-LOG-ROTATE 崩溃风暴只看近 10 分钟（历史旧账不算）/ 轮转必须在端口检查之前' },
  // 2026-12-20 R2-COVER：v4 点名「默认离线集至少含……直播策略 / 假桥补回 / 个人面试」，
  //   查下来这三样【本来就有离线测试】，只是从来没进过任何清单：
  //     · live/test/*.test.mjs        —— 直播回复策略 / 协议映射 / 脱敏（纯函数，不连直播）
  //     · wechat-bridge/test/*.test  —— 假桥（微信平板桥）的占位标签映射 / 去重键 / 出站路径
  //     · scripts/smoke-interview.mjs —— 个人面试题库 / 会话 / 模式（完全离线，但一直没人跑）
  //   以前 flows.mjs 写死 join(ROOT,'scripts',file)，这些包内测试只能靠"复制到 scripts/"才进得来，
  //   结果没人复制 = 零覆盖。现在 file 支持仓库相对子路径，直接挂上来。
  //   注：util.test.mjs 里那条 dedupeKey 断言本身是旧的（和实现相反），本次已按实现意图重写。
  { file: 'dshqqbot/.qqbot-extensions/live/test/policy.test.mjs',        group: 'local', note: '直播回复策略：该不该回/回谁/预算（纯函数，不连直播）' },
  { file: 'dshqqbot/.qqbot-extensions/live/test/protocol.test.mjs',      group: 'local', note: '直播协议/事件映射（纯函数）' },
  { file: 'dshqqbot/.qqbot-extensions/live/test/redact.test.mjs',        group: 'local', note: '直播日志脱敏：密钥/房间号不进日志' },
  // 微信桥是可选的本机组件（不进 npm 包、不在公开仓库）；用它本机跑离线测试，干净 checkout 没有这份就当可选跳过。
  { file: 'wechat-bridge/test/event-classify.test.mjs',                  group: 'local', note: '假桥（微信平板桥）：占位标签 → 可读描述 / 系统消息分类', optional: true },
  { file: 'wechat-bridge/test/util.test.mjs',                            group: 'local', note: '假桥工具：去重键（连发不得被吞）/ 出站路径 / 密钥读取', optional: true },
  { file: 'smoke-interview.mjs',                                         group: 'local', note: '个人面试：题库占位 / 会话读写 / 清理不误删 / live 默认不开播' },
  // 2026-12-20：模块总闸（U1）。纯临时目录 + 假数据根，不碰真实配置、不启进程、不发消息。
  // 守一件事：config/modules.json 里每个模块的 effect 文案都得有【真的运行时读者】。
  //   原来 video/pet/games 是 config:null，只写 modules.state.json 却没人读 ——
  //   设置页把「视频创作台」拨到关，工具照样能占显存 = 假承诺。
  //   现在：统一判定 module-gate.mjs + comfyui_video 真拒绝 + 开关接口写完回读再报成功。
  { file: 'selftest-module-gate.mjs',          group: 'local',   note: '模块开关真假承诺/三优先级/comfyui_video 真拒绝/写失败不报成功' },
  // 2026-12-20 R2-EXIT：退出码语义本身也要有守卫。
  // 用替身脚本在临时目录复现「external 抛异常被吞」「-g , 空跑 0/0 通过」等假绿。
  { file: 'selftest-flows-exit.mjs',           group: 'core',    note: '回归入口退出码语义（假绿/空选集/未知分组/BLOCKED 三态）' },
  // 2026-12-20 R2-ENTRY：三条入口（npm / CI / release-all）必须选同一批脚本。
  //   以前三处各写一份清单，实测漂过：有脚本只在一处跑、有 4 个 privacy 自测谁都没跑。
  //   现在入口参数从 package.json / ci.yml / release-all.mjs 真读出来，
//   集合差异必须是明面上的（release-all 与 CI 都必须跑完整的离线四组）。
  { file: 'selftest-entry-parity.mjs',         group: 'core',    note: '三入口集合一致/release-all 只能是子集/注入失败三者都拦得住' },
  // 2026-12-20 U2-VOICE：语音队列跨账号串台、发送失败丢件、status 恒 0 条
  { file: 'selftest-voice-isolation.mjs',      group: 'local',   note: '语音队列账号隔离/claim-ack-release 不丢件/status 不回吐正文' },
  // 2026-12-20 U2-UI：点发送后切账号/目标，媒体和文字误发到新目标
  { file: 'selftest-chat-batch.mjs',           group: 'local',   note: '浮窗发送批次不可变/草稿版本保护/超时状态未知不重发' },
  // 2026-12-20 U1-GAME：小游戏关掉后仍开局/回复/截断消息链
  { file: 'selftest-game-gate.mjs',            group: 'local',   note: '小游戏开关：关后零回复零截断、工具明确 disabled、保留收摊清理路径' },
  // 2026-12-20 U1-PET：桌宠关掉后 8 条路由仍有 5 个写动作放行、卸载不清路由、自校正定时器取消不掉
  { file: 'selftest-pet-gate.mjs',             group: 'local',   note: '桌宠开关：8 路由闸门矩阵/卸载真归还/重挂不叠加/关态不吐熟悉度与凭据' },
  // 2026-12-24：面试入口全链。三处入口（QQ /面试、设置页按钮、浮窗按钮）共用一个开关
  // {dataRoot}/.qqbot/modules.state.json:{interview:bool}；守：开关语义、关态拒绝开场、
  // 开态 QQ 命令链路完整、/下一题 在 asking/followup 阶段真推进（proceed 空操作回归锁）、
  // 五个板块含复试口语 oral 都能抽到并打分、浮窗按钮走具名窗口 qqbot-interview 不重复开窗。
  { file: 'selftest-interview-entry.mjs',      group: 'local',   note: '面试入口：开关语义/关态拒绝/命令链路/下一题真推进/五板块含口语/浮窗具名窗口' },
  // 2026-12-24（v9 / R0-A）：桌宠形态全链。从 docs/复核样例-v8.mjs 转正，并补了**不带 force**
  // 的端点回归 —— 本轮「本机 pet 起不来」的真根因就是 parseHelperEndpoint 里 `_ep.fileMtime`
  // 在 _ep 为 null 时抛 TypeError 被 catch 吞掉，只有 resolveEndpoint(true) 能成功；把 `?.`
  // 改回去这条会直接红（实测过）。另守：全关后能重开、关不干净/切不过去/无权限都不许报成功、
  // 偏好只写设置目录且存不住要如实回报、宿主换端口跟上、token 打码报 no-auth、
  // 8 条路由只挂一次（inject 与 webServer 两条并行路径曾挂成 16 条）、关模块不加菜单、卸载后迟到回调不复活。
  { file: 'selftest-pet-forms.mjs',            group: 'local',   note: '桌宠形态全链：端点发现(含不带force)/显隐/切换/偏好落盘/路由只挂一次' },
  // 2026-12-20 U1-STORE：开关存储本身不可信 —— 读不到就放行、非法值当关闭、
  // 写失败照样报成功、错误信息泄绝对路径、POST 丢账号。
  { file: 'selftest-store.mjs',                group: 'local',   note: '开关存储：fail-closed/fail-closed 不牵连聊天/非法值 400 且零字节写入/原子替换+rename 失败不残留/失败回磁盘真值/错误码脱敏/两个 POST 的 ns 归属' },
  // U1-STORE 第 2 块（ns 归属）+ U2-GROUP：真跑 api/apiPost/saveTgGroups/loadModules，
  // 断言实际发出去的请求 —— 包括"保存一次不许把 Promise 当 URL 发出去"。
  { file: 'selftest-ns-scope.mjs',             group: 'local',   note: '账号归属：设置页/浮窗开关读写都带 ns/保存分组一次正确 POST（不再 [object Promise]）/无归属旧分组不许自动上传/保存失败必须显示/开关提示四态' },
  // U1-STORE 视频 effect 分档：占显存的一律在动手前拦，只上传不生成的不牵连。
  { file: 'selftest-video-effect.mjs',         group: 'local',   note: '视频 effect 分档：storyboard/comfyui_video 关后被拦且拦截发生在 draw 之前/bili 运营路径不被一刀切/effect 文案写清分档/全程不占显存' },
  // 2026-12-20 R2-PORTABLE：测试自己也得能换台机器跑。
  // 守三件事：① 套件里零写死本机绝对路径；② 依赖了被 .gitignore 排除的文件时不许静默通过，
  //   必须有随仓库分发的替代品；③ npm pack 的 files 白名单不能漏掉运行时必需文件。
  { file: 'selftest-portable.mjs',             group: 'local',   note: '可移植性：零写死绝对路径（含扫描器自测）/被忽略文件必须有分发替代品/打包白名单不缺运行时必需件' },
  // 2026-12-20 Q2 + R2-PORTABLE 交点：网关路由决策抽进 services/gateway/routing_core.py。
  // 守一件事：**未登记的模型名，短 prompt 和长 prompt 必须同样结局**。
  //   旧实现里 missing-model 在 8 token 得 404、在 2001 token 却落到 35B（冷启 40 秒）——
  //   同一个错误配置，一半报错一半"能用"，排查时会以为配置没错。
  // 关键：本套 import 的是 app.py 也在用的同一个 routing_core，不复制算法；配的是合成配置，不读生产值。
  { file: 'selftest-gateway-routing-core.mjs', group: 'local',   note: '路由契约：未登记模型短长 prompt 同结局/35b 子串启发式已废/阈值兜底/cloud-first 明确 503/坏配置自检/说明文字随配置变' },
  // 2026-12-20 U3：线B（用户代发/后台通知 → 插入上下文）是唯一先入队、稍后异步落盘的写入路径。
  // 守一件事：**入队时是哪个账号，落盘就必须是哪个账号**——中途切账号、并发 drain、busy/fail
  //   都不许把 A 的话写进 B 的会话（不报错，只能靠人眼在上下文里发现一句莫名其妙的话）。
  // 顺带锁住 /group/send 与 /chat/send 用刚解析出的 gc.bot.id，而不是自己拼 body.ns。
  { file: 'selftest-relay-queue.mjs',          group: 'local',   note: '线B relay 队列：ns|scope|peerId 入队快照不串账/超限丢最老/busy 保留 fail 续跑/并发 drain 去重/relay 与 notice 前缀分档/两个 HTTP 入口取 gc.bot.id' },
  // 2026-12-20 U2-GROUP：群组管理的勾选集合（rosterSel）是**跨账号污染**的高危点——
  // 勾选 key 是 group:<gid>/c2c:<openid>（不含账号），在 A 号勾的群切到 B 号还是"勾着的"，
  // 一键群发就发到 B 的群去了；本地存储也是一份通吃，刷新后照样串。
  { file: 'selftest-roster-sel-ns.mjs',        group: 'local',   note: '群组勾选按账号隔离：切号清勾选/切回能恢复/持久化分键/空 ns 不共用一格/群发目标带 ns' },
  // D3：防安全模式的预检必须盯住真正在跑的 profile（原来写死 web，DSH 0.14 换成 desktop 后一直在查空目录）
  { file: 'selftest-profile-preflight.mjs',    group: 'local',   note: 'profile 预检盯住运行中的 profile：desktop 坏了不许因 web 健康放行/--profile 生效/DSH_PROFILE 优先/一个都没有判红' },
  // 绝对路径判据：原来只认 file:，link:F:/... 直接放行，表外插件也完全不看（2026-12-20 修）
  { file: 'selftest-profile-links.mjs',        group: 'local',   note: 'profile 依赖绝对路径判据：file: 与 link: 都要抓/devDependencies 也算/相对写法与 github: 不许误判/大写盘符' },
  // 发版检查里那条「profile 依赖写法」原来写死 profiles\\web 且只认 file: —— 改为扫全部 profile
  { file: 'selftest-release-profile-paths.mjs', group: 'local',  note: '发版检查扫全部 profile：运行中的有绝对路径判红/未启用只提醒/不许写死 web/没有 profile 时明说未执行' },
  // 2026-12-21 K1/K2：算力协调口明确拒绝（HTTP 4xx）时**不许**再 spawn ComfyUI、不许提交 /prompt。
  //   原来只把 5xx/网络异常当"降级放行"，409 backend_busy 会被当成"调度器抽风"照样提交，
  //   结果是抢 GPU、把别人正在跑的任务挤掉。顺带锁住 dataRoot/资源根的解析优先级
  //   （实例显式 > 进程默认 > 仓库根），否则测试和真实运行会用不同的配置目录却都不报错。
  { file: 'selftest-draw-jobgate.mjs',         group: 'local',   note: '算力协调：409 明确拒绝后不 spawn 不提交/5xx 才降级放行/先申请后提交/归还名额/dataRoot 与资源根优先级/K1-b 提交图结构逐项核对' },
  // 2026-12-21 P1-e：Krea2 工作流是"唯一事实源"（config/workflows/krea2-t2i.json）。
  //   守的是那些**错了也不报错、只是图悄悄不对**的分支：模板缺失/坏 JSON/未知占位符要退到内置图
  //   并说明理由；lora 配了/没配/强度 0 三种情形接线都要对；二采开关不许和模板自带的二采叠加。
  { file: 'selftest-draw-krea2.mjs',           group: 'local',   note: 'Krea2 工作流：九类节点与连线/占位符全替换且数值是 number/模板缺失或损坏退兜底并给理由/lora 三态/二采不叠加/路径按资源根解析' },
  // 2026-12-21 K2：配置分层。三个子问题全是"不报错、只是用错模型"：
  //   a) loadConfig 传字符串/对象/环境变量优先级不统一，测试和线上读不同目录却都不报错；
  //   b) 切档（krea2 -> flux 草稿）时上一个架构的 UNET/LoRA 会被带进提交图，图照样出得来；
  //   c) saveConfig 把档位推导出的有效值整份写回，改个开关就把当前档的步数/模型固化了。
  //   所以这里不只断言内存对象，还按 draw() 的真实算法生成工作流，逐字段核对提交图里有哪些权重。
  { file: 'selftest-draw-config.mjs',          group: 'local',   note: '配置分层：dataRoot 优先级/换架构不串味（提交图级）/分层顺序/档名推断/保存只写显式改动/坏配置与未知档' },
  // 2026-12-21 K3：选 Krea2 但权重没装。draw-core 已经能算出「缺哪个文件、放哪个目录」，
  //   但 tools/draw.mjs 的失败分支会把它盖成一句「模型目录不对？」——最后一厘米丢掉的提示等于没做。
  //   走真实工具入口 run()，替身 ComfyUI 只装 flux，断言主人读到的 hint 是具体修复项且 submitted 诚实。
{ file: 'selftest-draw-tool-hint.mjs',       group: 'local',   note: '缺 Krea2 组件：工具层回报具体缺失文件/目录/yaml（不被通用兜底话覆盖）/submitted:false/未提交且归还算力' },
{ file: 'selftest-draw-ledger.mjs',          group: 'local',   note: 'K4 出图台账：prompt_id 持久化/不记提示词/幂等键/重启认领接线' },
{ file: 'selftest-draw-claim.mjs',           group: 'local',   note: 'K4 重启认领：同输入复用不重排/无 prompt_id 时按幂等键推断/认领先于 upsert' },
{ file: 'selftest-draw-terminal.mjs',        group: 'local',   note: 'K4 终态落账：交付成功 done/取图失败保留待认领/提交被拒 failed/超时 unknown 不误标 failed' },
  // 2026-12-21 S1：整首翻唱（>60s 或带 full 标记）绝不能走语音条通道——
  //   QQ 语音条有时长上限，超长会被静默截断或直接失败，用户以为"发了"其实只听到前几句。
  { file: 'selftest-sing-deliver.mjs',         group: 'local',   note: '唱歌投递：整首/长音频走文件不走语音条/短试听才发语音/绝不同时走两条路' },
  // 2026-12-21 S2：以前 action=check 只查"两个文件在不在"，等于没查。
  //   现在三层（最小/合成/交付）真跑：解释器起不起得来、依赖缺没缺、ffmpeg 能不能用、
  //   RVC 音色与混音参数表在不在；并**负向**验证自检真的会红（只测绿的检查等于没检查）。
  { file: 'selftest-sing-env.mjs',             group: 'local',   note: '唱歌环境三层自检：解释器/依赖/ffmpeg/音色/混音表，且负向必须点名为红' },
  // 2026-12-21 S3/S4/S5/S6：不唱歌、不联网——只证明"命令行到底怎么拼的"。
  //   S3 伴奏裁失败时人声也必须不切（以前只切人声 → 错位却报成功）；
  //   S4 --profile singing --mix-config 真的传进 demo_pipeline（正则搜源码证明不了）；
  //   S5 短试听 --max-seconds 真传、且吃同一套混音；S6 探时长日志按 pid 分开。
  { file: 'selftest-sing-pipeline.mjs',        group: 'local',   note: '唱歌流水线：裁段同进同退/混音参数表真接线/短试听参数/任务日志隔离' },
  // 2026-12-23：群发队列的两个真 bug —— 撤回窗口按每条自己的 sent_at 算（以前拿整批 done_at，
  //   批量发慢一点就把窗口内的消息判成超时）；任务库损坏时明确报错且不许被空库覆盖
  //   （以前 catch 成空库，下一次写就把已确认队列整批抹掉，全程无报错）。两条都做过变异验证。
  { file: 'selftest-broadcast.mjs',            group: 'local',   note: '群发队列：撤回按每条 sent_at 不许拿 done_at 冒充/损坏库必须报错且不被空库覆盖/群私聊同 id 不串账/取消不复活' },
  { file: 'selftest-selfupdate.mjs',          group: 'core',    note: '自更新安全网：副本落后检测/版本三态不许把磁盘版本当运行版本/假升级识别' },
  // 2026-12-21 P1-c/P1-d/P1-f：**打真包**再扫包里的东西——不是读仓库。
  //   selftest-portable 判的是"files 白名单写没写全"（静态），这里判的是"npm pack 出来的 tarball
  //   里到底有没有 __pycache__、有没有把打包机盘符写进代码、JSON 带不带 BOM、
  //   draw-config 指向的 Krea2 工作流是不是真在包里"。两者互补，缺一半都拦不住事故。
  { file: 'selftest-pack-contents.mjs',        group: 'local',   note: '真包里没 __pycache__/无 BOM/盘符只留在注释里（config.json 走 _portable 白名单且断言被 rebase 覆盖）/关键配置自洽' },
  { file: 'selftest-windows-launchers.mjs',    group: 'local',   note: 'Windows 启动器：.vbs 必须纯 ASCII/变量不能以 _ 开头/QQBOT_ROOT 先定义/cscript 编译通过（不启动服务）' },
  // 2026-12-21 P2：「仓库根在哪」这段探测原来被复制粘贴进 39 个 .mjs（40 份一模一样的代码）。
  //   复制粘贴当下不报错，review 也不红 —— 坏起来只有在**换机器/换盘符**时才暴露，
  //   而这个项目刚从 F: 盘往别处移植过。现在收进 lib/repo-root.mjs，本套守两件事：
  //   ① 没人再抄一份（含"抄了半份"）；② 探测顺序与"env 写错要回退"的语义成立。
  { file: 'selftest-repo-root.mjs',            group: 'local',   note: '仓库根探测只有一处实现（39 模块全 import，无悬空 __existsSync）/env>上溯>cwd 顺序/env 指错地方要回退/正斜杠无尾斜杠/__repoRoot 别名不孤立' },
  // privacy
  { file: 'selftest-draw-privacy.mjs',         group: 'privacy', note: '出图隐私判定/发送目标/宿主闸门' },
  { file: 'selftest-privacy-audit.mjs',        group: 'privacy', note: '隐私审计 1' },
  { file: 'selftest-privacy-audit2.mjs',       group: 'privacy', note: '隐私审计 2' },
  { file: 'selftest-privacy-keywords.mjs',     group: 'privacy', note: '强/弱关键词与 viewerOf' },
  { file: 'selftest-privacy-owners.mjs',       group: 'privacy', note: '主人/特别关心/陌生人可视性' },
  // style
  { file: 'selftest-rotate-style.mjs',         group: 'style',   note: '削腔 A/B/C' },
  { file: 'selftest-rotate-threshold.mjs',     group: 'core',    note: 'R2 轮换阈值按窗口占用比，含 131072 vs 32768 反例' },
  // 2026-12-26 v20：会话8 事故复现（22 轮 / 界面 7% / 1M 窗口却按 fallback 32768 提前换档）
  { file: 'selftest-rotate-reality.mjs',       group: 'core',    note: '轮换用会话真实窗口与真实占用（contextPressure 投影），无窗口证据不拿假 32k 算占比' },
  { file: 'selftest-rotate-v21.mjs',          group: 'core',    note: 'v21 会话轮换：默认 pressure-first（轮数只提醒）、显式硬上限、真实压力证据、诊断、并发/stale-sid 只换一次' },
  { file: 'selftest-rotate-v22.mjs',          group: 'core',    note: 'v22 发布阻断：写盘失败不报成功且回滚内存/保留旧会话；摘要期间同 SID 新回合中止；轮数范围/旧配置迁移/严格边界' },
  { file: 'selftest-hot-tree.mjs', group: 'core', note: '二级依赖十连更新与失败保留' },
  { file: 'selftest-care-dock.mjs', group: 'core', note: '特别关心名单读写及星标' },
  { file: 'selftest-v23.mjs',                 group: 'core',    note: 'v23 发布阻断：摘要消费写失败/并发领取；承接状态写失败不报完整成功与侧车一次恢复；附件唯一隔离/超限不拉取/流式限额' },
  { file: 'selftest-chat-voice-lock.mjs', group: 'local', note:'旧配置、群语音和主动语音的严格音色限制' },
  { file: 'selftest-douyin-network.mjs', group: 'core', note:'抖音读取故障切换与单次写入' },
  { file: 'selftest-douyin-upload.mjs', group: 'core', note:'抖音空白页上传与群聊音色限制' },
  { file:'selftest-session-memory.mjs', group:'core', note:'会话换档与句柄释放、卡死看门狗、长历史与附件峰值' },
  { file:'selftest-turn-settlement.mjs', group:'core', note:'异步 followup 拒绝恢复重试、取消抛错与异步结束前的名额保留' },
  { file:'selftest-resource-chat.mjs', group:'core', note:'维护者聊天调并发、实时队列和设置持久化' },
  { file:'selftest-instance-restart.mjs', group:'core', note:'实例锁交接、残留进程与实例标记清理' },
  { file:'selftest-resource-inbound.mjs', group:'core', note:'模拟 2GB 下真实入站至回合结束' },
  { file: 'selftest-resource-guard.mjs', group:'core', note:'浮窗开关、过载救援、进程外卡死恢复与冷却' },
  { file: 'selftest-low-resource.mjs', group:'core', note:'低配用户入站、附件和跨会话模型并发' },
  { file: 'selftest-comment-watch.mjs', group: 'core', note: '双平台评论归属、去重、配额和登录失效' },
  { file: 'selftest-v39-douyin.mjs', group: 'core', note: 'v39 抖音评论自动回复：真实适配器夹具，统一分类/凭据刷新/切号/403/429/网络/非JSON/并发/回执/重登补答' },
  { file: 'selftest-v41-douyin-ticket-comment.mjs', group: 'core', note: 'v41 抖音评论原生 ticket-guard 写接口：a_bogus、HMAC client-data、dtrait、reply_id/顶层与回执（离线夹具）' },
  { file: 'selftest-douyin-reply-once.mjs', group: 'core', note: '人工回复单条抖音评论：必须目标 cid、同一账号锁、预留、平台回执幂等、未知禁重发、楼中楼目标（离线夹具）' },
  { file: 'selftest-v39-version.mjs', group: 'core', note: 'v39 浮窗版本：运行/安装/远端分离、旧响应防回写、生命周期刷新、真实浏览器标题 DOM' },
  { file: 'selftest-v40-version-files.mjs', group: 'core', note: 'v40 内容构建标识/安装目标解析/同版本热更与降级/巡检任务去重/仓库清单一致性' },
  { file: 'selftest-publish-center.mjs',      group: 'core',    note: 'v24 双平台投稿隔离夹具：唯一母版/清单、账号与授权绑定、提交意图/未知只查、并发防重、旧稿迁移、抖音授权发布' },
  { file: 'selftest-interview-data-v20.mjs',   group: 'core',    note: '面试资料 v20 P0：增量合并/空题组隔离/快照占位/资料冲突与显式选择/评分表配套' },
  { file: 'selftest-v19-companion.mjs',        group: 'core',    note: 'v19/v20 陪伴素材统一解析/远程白名单/手机自检与证据回传' },
  { file: 'selftest-scenario-share.mjs',       group: 'core',    note: 'C 分享链接不得算本地路径（https 的 s:// 被当盘符）' },
  { file: 'selftest-style-refine.mjs',         group: 'style',   note: '风格精修（固定 now/rng）' },
  { file: 'selftest-draw-chinese.mjs',         group: 'style',   note: '中文文字档位判定' },
  { file: 'selftest-selfupdate-sync.mjs',      group: 'core',    note: 'B 段更新/同步的假绿陷阱：checked=0 报同步、实体直装被当残留、扩展依赖热更' },
  { file: 'selftest-outbound-turnlimit.mjs',   group: 'core',    note: 'v21 出站行为测试：关闭轮换不暗中换档；非溢出错误（取消/重试/413/限流）不换；真溢出有界恢复一次' },
  { file: 'selftest-module-gate.mjs',          group: 'core',    note: '模块清单层级（真实 dataRoot 下也要能找到），层数少一层会变成 registry-missing 保守拒绝' },
  { file: 'selftest-conversation-and-maintenance.mjs', group: 'core', note: 'v0.1.42：改主意/撤回/群克制/自然语言纠正/投喂承接/本轮表达/维护回收与SQLite健康' },
  { file: 'selftest-work-goals.mjs', group: 'core', note: '目标执行账本：自动纠正一次/工具回执/权限撤销/取消与恢复/维护者确认与账号会话隔离' },
]

function selftest(argv) {
  const get = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
  // 支持 -g / --group / -group，也支持 --group=core 这种等号写法（powershell 习惯）
  const pickArg = () => {
    for (let i = 0; i < argv.length; i++) {
      const a = String(argv[i])
      if (a === '-g' || a === '--group' || a === '-group') return argv[i + 1]
      const m = a.match(/^--?group=(.*)$/)
      if (m) return m[1]
    }
    return 'all'
  }
  const groupArg = String(pickArg() ?? 'all').trim() || 'all'
  // ★ R2-EXIT：('all' 不是"全部脚本"，是"全部离线脚本")。
  //   实机诊断（device 组）依赖手机/手表/驱动，默认跑它等于让"设备没插"变成"回归红了"。
  //   想全跑用 -g all,device。
  const OFFLINE_EXCLUDED = new Set(['device'])
  // ★ R2-EXIT 补充：'all' 允许出现在组合里（注释一直推荐 `-g all,device`，但旧实现只认单独一个 'all'，
  //   组合时会报"未知分组: all"——文档与实现对不上）。
  //   语义：出现 'all' = 全部离线组；再并上显式点名的其他组（例如 device）。
  const parts0 = groupArg.split(',').map((x) => x.trim()).filter(Boolean)
  const hasAll = groupArg === 'all' || parts0.includes('all')
  const groups = new Set(SUITES.map((s) => s.group))
  if (!hasAll) {
    const bad = [...new Set(parts0)].filter((g) => !groups.has(g))
    if (bad.length) {
      console.error(`未知分组: ${bad.join(', ')}（可选：all,${[...groups].join(',')}）`)
      return 1
    }
  }
  const explicit = new Set(parts0.filter((g) => g !== 'all'))
  const pick = hasAll
    ? SUITES.filter((s) => !OFFLINE_EXCLUDED.has(s.group) || explicit.has(s.group))
    : SUITES.filter((s) => explicit.has(s.group))

  // R2-ENTRY：`--list` 只报"这一组会选中哪些脚本"，不跑任何东西。
  //   为什么要有它：npm / CI / release-all 三条入口各写一份 -g 组合，
  //   没有一台机器能直接问出"它们到底选中了同一批吗"。有了 --list，
  //   selftest-entry-parity.mjs 才能真的做集合差异，而不是靠读源码猜。
  //   ★ 放在预检之前：这条路径只回答"清单选中了什么"，不该因为别的问题返回空。
  if (argv.includes('--list')) {
    const list = pick.map((s) => ({ file: s.file, group: s.group, note: s.note, external: !!s.external }))
    console.log(JSON.stringify({ group: groupArg, count: list.length, files: list }, null, 2))
    return 0
  }

  // 先整体预检：清单里点名的文件必须都在，缺一个就直接失败，不要跑一半才发现
  // ★ R2-COVER：file 允许写相对仓库根的子路径（如 'wechat-bridge/test/x.test.mjs'）。
  //   以前写死 join(ROOT,'scripts',file)：那些"本来就在自己包里的离线测试"只能靠复制到 scripts/
  //   才能进清单，结果谁都没复制 —— live / wechat-bridge 的一堆离线用例根本没人跑。
  const suitePath = (f) => /[\\/]/.test(f) ? join(ROOT, f) : join(ROOT, 'scripts', f)
  const missing = pick.filter((s) => !existsSync(suitePath(s.file)))
  const missingRequired = missing.filter((s) => !s.optional)
  const skippedOptional = missing.filter((s) => s.optional)
  if (missingRequired.length) {
    console.error('\n✗ 清单里有文件不存在（这是清单漂移，不是功能坏了）：')
    for (const m of missingRequired) console.error(`  - ${/[\\/]/.test(m.file) ? m.file : 'scripts/' + m.file}   [${m.group}] ${m.note}`)
    console.error('\n修法：补回文件，或把它的条目从 scripts/flows.mjs 的 SUITES 里删掉。\n')
    return 1
  }
  // optional 条目（如微信桥：可选本机组件）在干净 checkout 里不存在时跳过，本地有就照跑。
  const pickActual = skippedOptional.length ? pick.filter((s) => !skippedOptional.includes(s)) : pick
  if (skippedOptional.length) {
    console.log(`\n（跳过 ${skippedOptional.length} 个可选测试：本机没有对应组件）`)
    for (const s of skippedOptional) console.log(`  - ${s.file}   [${s.group}]`)
  }

  // R2-EXIT：空选集不是"全部通过"，是"什么都没验"。
  // -g "," / -g "  " 以前会打印 0/0 通过并 EXIT=0。
  if (!pickActual.length) {
    console.error(`\n✗ 分组 "${groupArg}" 没选中任何脚本 —— 空跑不能算通过。`)
    console.error(`  可选分组：all,${[...groups].join(',')}\n`)
    return 1
  }

  // R2-ENTRY：`--list` 只报"这一组会选中哪些脚本"，不跑任何东西。
  //   为什么要有它：npm / CI / release-all 三条入口各写一份 -g 组合，
  //   没有一台机器能直接问出"它们到底选中了同一批吗"。有了 --list，
  //   selftest-entry-parity.mjs 才能真的做集合差异，而不是靠读源码猜。
  if (argv.includes('--list')) {
    const list = pick.map((s) => ({ file: s.file, group: s.group, note: s.note, external: !!s.external }))
    console.log(JSON.stringify({ group: groupArg, count: list.length, files: list }, null, 2))
    return 0
  }

  console.log(`\n=== qqbot selftest（${groupArg} · ${pickActual.length} 个脚本）===\n`)
  const bad = []
  const badExternal = []
  const t0 = Date.now()
  for (const s of pickActual) {
    // 并发跑同一份清单会互抢端口/临时目录，仍然顺序执行；只是把失败原因留全。
    const r = runDetail(process.execPath, [suitePath(s.file)])
    // ★ BLOCKED 只认「external 条目 + 恰好 78 号退出码」。
    //   抛异常(stderr 有栈) / 语法错误 / 超时 / 信号 / 缺脚本 全是 FAIL，绝不再被 external 吞掉。
    const blocked = !r.ok && !!s.external && r.kind === 'exit' && r.status === EXIT_BLOCKED
    if (blocked) badExternal.push(s)
    else if (!r.ok) bad.push({ ...s, reason: r })
    const tag = r.ok ? '✓' : (blocked ? '⚠阻塞' : '✗')
    let why = ''
    if (blocked) why = '  ← BLOCKED（外部依赖缺失，非回归）：' + s.note
    else if (!r.ok) {
      const k = r.kind === 'exit' ? `退出码 ${r.status}` : r.kind === 'timeout' ? '超时' : (r.detail || r.kind)
      why = `  ← FAIL（${k}）：` + s.note
      if (!!s.external && r.kind === 'exit' && r.status !== EXIT_BLOCKED) {
        why += `\n      ↑ external 条目但退出码不是 ${EXIT_BLOCKED}，按真失败处理（不是缺依赖）`
      }
    }
    console.log(`${tag} [${s.group}] ${s.file}  ${r.ms}ms${why}`)
  }
  const sec = ((Date.now() - t0) / 1000).toFixed(1)
  const pass = pickActual.length - bad.length - badExternal.length
  // 分母必须是「选中的全部脚本」，不是「能跑的脚本」。
  console.log(`\nPASS ${pass}  FAIL ${bad.length}  BLOCKED ${badExternal.length}  未运行 0  /  共 ${pickActual.length}，用时 ${sec}s`)
  if (bad.length) {
    console.log('\nFAIL（这些是真失败：断言红、异常、超时、缺脚本都算）：')
    for (const b of bad) {
      const k = b.reason.kind === 'exit' ? `退出码 ${b.reason.status}` : (b.reason.detail || b.reason.kind)
      console.log(`  - node scripts/${b.file}   [${k}]  # ${b.note}`)
    }
  }
  if (badExternal.length) {
    console.log(`\nBLOCKED（外部依赖缺失，非回归；单跑该脚本仍是非零）：`)
    for (const b of badExternal) console.log(`  - node scripts/${b.file}   # ${b.note}`)
  }
  // 发布资格单独列，不和"回归绿不绿"混为一谈
  const publishable = bad.length === 0 && badExternal.length === 0
  console.log(`\n发布资格：${publishable ? '✓ 可以（无 FAIL、无 BLOCKED）' : (bad.length ? '✗ 不可以（有 FAIL）' : '△ 有条件（无 FAIL，但有 BLOCKED 未就绪；对应功能需实机验收）')}`)
  console.log('')
  // ★ 退出码只看 FAIL。BLOCKED 不拖垮离线绿线，但也绝不显示成"通过"。
  //   这就是旧实现缺的那一半：它把 BLOCKED 的判定条件写成了"任何失败都行"。
  // ★ R2-EXIT 补充：选中的集合里**只要还有 BLOCKED，发布资格就不是"可以"**，退出码必须非零。
  //   反例：`-g device`（只有一个实机诊断脚本）在设备没插时旧实现 EXIT=0，
  //   等于"阻塞=通过"，直接诊断时这就是假绿。v4 第 60 行：阻塞不能算通过。
  //   日常离线全量（-g all）不含 device 组，所以这条不会把日常回归拖红。
  return (bad.length || badExternal.length) ? 1 : 0
}

function help() {
  console.log(`qqbot flows

  node scripts/flows.mjs list
  node scripts/flows.mjs doctor
  node scripts/flows.mjs selftest [-g core,local,privacy,style,device]  # 默认 all=全部离线组（不含 device）；= npm.cmd run selftest
  node scripts/flows.mjs version patch|minor|major
  node scripts/flows.mjs sync
  node scripts/flows.mjs security              # 安全 / 隐私审计（发布流程第 1 步，也会被 release-all 调用）
  node scripts/flows.mjs storage list|stats    # 过程性文件分区表 / 占用
  node scripts/flows.mjs clean [--area vision,tmp] [--older-than 3] [--dry-run]
  node scripts/flows.mjs pet --count 2 [--model krea] [--denoise 0.55] [--outfit sakura-kimono]
`)
}

const [cmd, ...rest] = process.argv.slice(2)
let code = 0
if (cmd === 'doctor') code = doctor()
else if (cmd === 'selftest') code = selftest(rest)
else if (cmd === 'version') code = version(rest[0])
else if (cmd === 'sync') code = run(process.execPath, [join(ROOT, 'scripts', 'sync-plugin-copies.mjs')]) ? 0 : 1
else if (cmd === 'security') code = run(process.execPath, [join(ROOT, 'scripts', 'security-check.mjs'), ...rest]) ? 0 : 1
else if (cmd === 'storage') code = run(process.execPath, [join(ROOT, 'scripts', 'storage.mjs'), rest[0] || 'list', ...rest.slice(1)]) ? 0 : 1
else if (cmd === 'clean') code = run(process.execPath, [join(ROOT, 'scripts', 'storage.mjs'), 'clean', ...rest]) ? 0 : 1
else if (cmd === 'pet') code = pet(rest)
else if (cmd === 'list' || !cmd) help()
else { console.error('未知流程: ' + cmd); help(); code = 1 }
process.exitCode = code
