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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PY = process.env.QQBOT_PY || 'E:\\Anaconda\\envs\\ai25\\python.exe'

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', windowsHide: false, ...opts })
  return r.status === 0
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
  const profilesRoot = join(process.env.APPDATA || '', 'dsh-desktop', 'harness', 'profiles')
  const repoVersion = String(readJson(join(ROOT, 'package.json'))?.version || '')
  const copies = []
  try {
    for (const name of readdirSync(profilesRoot)) {
      const pnpm = join(profilesRoot, name, 'node_modules', '.pnpm')
      if (!existsSync(pnpm)) continue
      for (const hit of readdirSync(pnpm).filter((x) => x.startsWith('dsh-qqbot-muu@'))) {
        copies.push({ profile: name, hit, dir: join(pnpm, hit, 'node_modules', 'dsh-qqbot-muu') })
      }
    }
  } catch { /* 没有 profiles 就跳过 */ }
  if (!copies.length) ok('安装副本', true, '没检测到 DSH 插件副本（可能不是本机运行）')
  for (const c of copies) {
    const copyVer = String(readJson(join(c.dir, 'package.json'))?.version || '')
    const copyReg = join(c.dir, 'config', 'models.registry.json')
    const st = existsSync(copyReg) ? statSync(copyReg) : null
    const cj = st ? readJson(copyReg) : null
    const cn = (cj && Array.isArray(cj.models)) ? cj.models.length : 0
    ok(`安装副本 ${c.profile}/${c.hit.slice('dsh-qqbot-muu@'.length, 'dsh-qqbot-muu@'.length + 8)}`,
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

function help() {
  console.log(`qqbot flows

  node scripts/flows.mjs list
  node scripts/flows.mjs doctor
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
else if (cmd === 'version') code = version(rest[0])
else if (cmd === 'sync') code = run(process.execPath, [join(ROOT, 'scripts', 'sync-plugin-copies.mjs')]) ? 0 : 1
else if (cmd === 'security') code = run(process.execPath, [join(ROOT, 'scripts', 'security-check.mjs'), ...rest]) ? 0 : 1
else if (cmd === 'storage') code = run(process.execPath, [join(ROOT, 'scripts', 'storage.mjs'), rest[0] || 'list', ...rest.slice(1)]) ? 0 : 1
else if (cmd === 'clean') code = run(process.execPath, [join(ROOT, 'scripts', 'storage.mjs'), 'clean', ...rest]) ? 0 : 1
else if (cmd === 'pet') code = pet(rest)
else if (cmd === 'list' || !cmd) help()
else { console.error('未知流程: ' + cmd); help(); code = 1 }
process.exitCode = code
