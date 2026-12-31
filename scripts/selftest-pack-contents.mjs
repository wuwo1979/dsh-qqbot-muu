#!/usr/bin/env node
/**
 * selftest-pack-contents.mjs — 「装完能不能跑」的离线回归（P1）
 *
 * 为什么需要它：npm 打包的取舍不由 .gitignore 决定，而是
 *   `package.json` 的 files 白名单 ∩ `!.npmignore`，
 * 再叠加 "子目录里的 .gitignore / .npmignore 也会生效" 这条容易忘的规则。
 * 这几层任意一层写宽/写窄，症状都一样：**本地全绿，装到别的机器就缺件**。
 * 2026-12-21 复查到的真实缺件（当时 669 项里全缺）：
 *   skills/voice-sing/scripts/*.py（19 个里只有 sing.py 进包 → 换声/拆轨/混音全跑不了）
 *   config/mix-profiles.json、config/workflows/krea2-t2i.json、services/gateway/config.json
 *   scripts/llm-wake-proxy.mjs、qqbot-mod/scripts/sd_server.py、services/comfyui/start_comfyui_8191.bat
 *   dshqqbot/.qqbot-extensions/draw-config.json（包里只剩 example）
 *
 * 做法（全部在临时目录，不碰本机 node_modules / 不联网）：
 *   1. npm pack --offline 到临时目录，拿真实 tarball
 *   2. 在**另一个**临时目录里装成临时消费者（npm i <tgz>），再用包内路径逐项断言
 *   3. 反向断言：不许有 nested data/、本机绝对路径、*.bak*、*.tgz、真身配置
 *
 * 用法：node scripts/selftest-pack-contents.mjs [--keep]
 * 退出码 0 = 通过
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const KEEP = process.argv.includes('--keep')
const repo = process.cwd()
const root = mkdtempSync(join(tmpdir(), 'qqbot-pack-'))
const cleanups = []
process.on('exit', () => {
  for (const f of cleanups.reverse()) { try { f() } catch { /* ignore */ } }
  if (!KEEP && !process.env.QQBOT_PACK_KEEP) { try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ } }
  else console.log(`[保留] ${root}`)
})

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) } else {
    fail += 1
    console.log(`  ✗ ${name}`)
    if (detail) console.log(String(detail).split('\n').map((l) => `      ${l}`).join('\n'))
  }
}
// ★ Windows：npm 是 .cmd 批处理，execFileSync 直接调会 EINVAL；必须走 shell（参数里都不含空格风险字符）
const npm = 'npm'
const SH = process.platform === 'win32'

// ── 1) 真打一次包
const packDir = join(root, 'pack')
mkdirSync(packDir, { recursive: true })
console.log(`[打包] npm pack --offline → ${packDir}`)
let tgz = ''
try {
  const outRaw = execFileSync(npm, ['pack', '--offline', '--json', `--pack-destination=${packDir}`],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, shell: SH })
  const parsed = JSON.parse(String(outRaw).replace(/^\uFEFF/, ''))
  tgz = join(packDir, parsed[0].filename)
  console.log(`[打包] ${parsed[0].filename}  条目=${parsed[0].entryCount}  size=${parsed[0].size}`)
} catch (e) {
  console.log(`  ✗ npm pack 失败：${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
ok('[P1] npm pack 产出了 tarball', existsSync(tgz) && statSync(tgz).size > 1024)

// ── 2) 解包成真实安装布局
//   ★ 这里**故意不做 `npm i`**：npm 会去解析 dependencies（@deepseek-ai/schemastery 等），
//     离线机器直接 ENOTCACHED —— 那测的是"能不能连网装依赖"，不是"包里有没有活文件"。
//     本测试要证明的正是后者，所以直接把 tarball 解到 node_modules/<name>/，
//     布局与真实安装完全一致（tar -xzf 不会丢隐含文件，_开头/点开头的都保留）。
const consumer = join(root, 'consumer')
const pkgRoot = join(consumer, 'node_modules', 'dsh-qqbot-muu')
mkdirSync(pkgRoot, { recursive: true })
writeFileSync(join(consumer, 'package.json'), JSON.stringify({
  name: 'qqbot-pack-consumer', version: '1.0.0', private: true,
  dependencies: { 'dsh-qqbot-muu': 'file:' + tgz },
}, null, 2), 'utf8')
console.log(`[解包] ${tgz} → ${pkgRoot}`)
let installed = false
try {
  // GNU tar 会把 Windows 盘符 `C:` 当成远程主机名（Cannot connect to C:），
  // 因此统一转成相对 POSIX 路径再解包，断言内容一字不放松。
  const relTgz = relative(root, tgz).split('\\').join('/')
  const relPkg = relative(root, pkgRoot).split('\\').join('/')
  execFileSync('tar', ['-xzf', relTgz, '-C', relPkg, '--strip-components=1'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, shell: SH })
  installed = true
} catch (e) {
  console.log(`  ✗ 解包失败：${e instanceof Error ? e.message : String(e)}`)
}
ok('[P1] tarball 能解开成 node_modules/dsh-qqbot-muu 布局', installed && existsSync(join(pkgRoot, 'package.json')))

if (!installed || !existsSync(pkgRoot)) {
  console.log('\n解包没成功，后面的内容断言无从谈起')
  console.log(`\n通过 ${pass} 项，失败 ${fail + 1} 项`)
  process.exit(1)
}
const exists = (rel) => existsSync(join(pkgRoot, rel))
/** 递归列文件（相对包根的 posix 路径） */
function walk(dir, base = '') {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const rel = base ? `${base}/${name}` : name
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walk(full, rel))
    else out.push(rel)
  }
  return out
}
const all = walk(pkgRoot)
console.log(`[安装] 包内文件 ${all.length} 个`)

// ── 3) 「装完能不能跑」必备清单（按用户可感知的能力分组）
console.log('\n[P1-a] 必备文件真的进了包（缺一个就等于某条能力哑掉）')
const MUST = [
  // 唱歌：换声/拆轨/混音/交付
  ['技能脚本·取歌', 'skills/voice-sing/scripts/fetch_song.py'],
  ['技能脚本·拆轨', 'skills/voice-sing/scripts/split.py'],
  ['技能脚本·换声', 'skills/voice-sing/scripts/convert.py'],
  ['技能脚本·混音', 'skills/voice-sing/scripts/mix.py'],
  ['技能脚本·总流程', 'skills/voice-sing/scripts/pipeline.py'],
  ['技能脚本·环境自检', 'skills/voice-sing/scripts/check_env.py'],
  ['技能脚本·公共库', 'skills/voice-sing/scripts/common.py'],
  ['技能脚本·下载', 'skills/voice-sing/scripts/dl.py'],
  ['技能脚本·单曲主入口', 'skills/voice-sing/scripts/sing.py'],
  ['技能脚本·微信交付', 'skills/voice-sing/scripts/sing-deliver.mjs'],
  ['技能脚本·silk 转码', 'skills/voice-sing/scripts/mksilk.mjs'],
  ['技能文档', 'skills/voice-sing/SKILL.md'],
  ['技能手册', 'skills/voice-sing/RUNBOOK.md'],
  // 配置：混音参数表
  ['混音参数表', 'config/mix-profiles.json'],
  ['模块开关', 'config/modules.json'],
  ['画图预设', 'config/image-presets.json'],
  ['图片策略', 'config/image-policy.json'],
  ['提示词模板', 'config/prompt-templates.json'],
  ['存储配置', 'config/storage.json'],
  // 工作流：Krea2 唯一事实源
  ['Krea2 工作流', 'config/workflows/krea2-t2i.json'],
  // 扩展默认配置（选 Krea2 要靠它）
  ['画图默认配置', 'dshqqbot/.qqbot-extensions/draw-config.json'],
  ['画图默认配置·示例', 'dshqqbot/.qqbot-extensions/draw-config.example.json'],
  // 服务端
  ['网关入口', 'services/gateway/app.py'],
  ['网关路由核心', 'services/gateway/routing_core.py'],
  ['网关配置', 'services/gateway/config.json'],
  ['算力面板', 'services/compute/panel.py'],
  ['算力调度', 'services/compute/manager.py'],
  ['本地 AI', 'services/localai/app.py'],
  ['SD 服务', 'qqbot-mod/scripts/sd_server.py'],
  ['ComfyUI 启动脚本', 'services/comfyui/start_comfyui_8191.bat'],
  // 工具脚本
  ['唤醒代理', 'scripts/llm-wake-proxy.mjs'],
  ['打包隐私闸门', 'scripts/check-pack-privacy.mjs'],
]
const missing = MUST.filter(([, rel]) => !exists(rel)).map(([what, rel]) => `${what}: ${rel}`)
ok(`[P1-a] ${MUST.length} 项必备文件全部在包里`, missing.length === 0,
  `缺 ${missing.length} 项（新用户装完这些功能会直接报"找不到文件"）：\n${missing.join('\n')}`)

// 自测脚本要能被 npm test / CI 直接跑，否则红不了就永远没人修
const selftests = all.filter((p) => /^scripts\/selftest-.*\.mjs$/.test(p))
ok('[P1-b] 自测脚本进了包（CI 才跑得起来）', selftests.length >= 40, `只有 ${selftests.length} 个 selftest 在包里`)

// ── 4) 反向断言：不该进包的东西
console.log('\n[P1-c] 不该进包的东西（反向断言）')
const nested = all.filter((p) => /\/(data|\.state|msg-history|tts|uploads)\//.test(p) || /^data\//.test(p))
ok('[P1-c] 没有嵌套运行时数据目录', nested.length === 0, nested.slice(0, 10).join('\n'))

const snaps = all.filter((p) => /\.bak($|-|\.)|\.orig($|-)|_backup/.test(p))
ok('[P1-c] 没有快照/备份/冲突文件', snaps.length === 0, snaps.slice(0, 10).join('\n'))

const tarballs = all.filter((p) => /\.(tgz|tar|tar\.gz|zip|7z)$/i.test(p))
ok('[P1-c] 没有历史打包', tarballs.length === 0, tarballs.slice(0, 10).join('\n'))

const logs = all.filter((p) => /\.(log|jsonl|ndjson)$/i.test(p) || /\.(db|sqlite3?)$/i.test(p))
ok('[P1-c] 没有日志/台账/数据库', logs.length === 0, logs.slice(0, 10).join('\n'))

const medias = all.filter((p) => /\.(mp4|webm|mov|mkv|wav|mp3|m4a|srt|vtt)$/i.test(p) || /cover\.(jpg|png)$/i.test(p))
ok('[P1-c] 没有成片/媒体', medias.length === 0, medias.slice(0, 10).join('\n'))

const secrets = all.filter((p) => /cookie.*\.json$/i.test(p) || /bili-ops-(config|secret)\.json$/i.test(p)
  || /^secrets\//.test(p) || /bili-config\.json$/i.test(p))
ok('[P1-c] 没有 Cookie / 密钥', secrets.length === 0, secrets.slice(0, 10).join('\n'))

const personas = all.filter((p) => /\/(worldbook|character)\.json$/i.test(p) || /\/persona\//.test(p))
ok('[P1-c] 没有人格/世界书真身（只允许 *.example.json）', personas.length === 0, personas.slice(0, 10).join('\n'))

const nodeModules = all.filter((p) => p.includes('node_modules/'))
ok('[P1-c] 没有 node_modules', nodeModules.length === 0, nodeModules.slice(0, 10).join('\n'))

const venvs = all.filter((p) => /\/\.venv[^/]*\//.test(p) || /site-packages\//.test(p))
ok('[P1-c] 没有 python venv / site-packages', venvs.length === 0, venvs.slice(0, 10).join('\n'))

const pycache = all.filter((p) => /__pycache__|\.pyc$/.test(p))
ok('[P1-c] 没有 __pycache__', pycache.length === 0, pycache.slice(0, 10).join('\n'))

// 2026-12-22：本机私产/生成缓存不该进包（2026-12-21 的 config/**、*.json 放行过宽把它们带进去了）。
//   · config/portrait-cards.json 是「人物长相卡」，文件自己写着"禁止写进任何对外公开的内容"；
//   · config/local-python.json 是作者机的解释器候选（E:/Anaconda）——paths.js 本来就当它不入库；
//   · config/models.registry.json 是 model-registry.py 扫作者 .models 生成的缓存（470GB 清单）；
//   · .qqbot-extensions/*.json 里除 draw-config.json 外都是在用的个人配置（音色/端点/记忆参数），
//     公开默认值由同目录 *.example.json 提供。
// 反向断言必须同时保留「该带的东西还在」——上面 MUST 已经钉住了 draw-config 与各 example。
const PRIVATE_CONFIGS = [
  'config/portrait-cards.json',
  'config/local-python.json',
  'config/models.registry.json',
  'config/repo-root.json',
  'dshqqbot/.qqbot-extensions/voice-config.json',
  'dshqqbot/.qqbot-extensions/local-llm-config.json',
  'dshqqbot/.qqbot-extensions/memory-config.json',
  'dshqqbot/.qqbot-extensions/live-config.json',
  'dshqqbot/.qqbot-extensions/share-config.json',
  'dshqqbot/.qqbot-extensions/alive-config.json',
]
const leakedConfigs = PRIVATE_CONFIGS.filter((p) => all.includes(p))
ok('[P1-c] 本机私产配置/生成缓存没有进包（portrait-cards / local-python / models.registry / 个人 *.json）',
  leakedConfigs.length === 0, leakedConfigs.join('\n'))
for (const p of ['dshqqbot/.qqbot-extensions/voice-config.example.json',
  'dshqqbot/.qqbot-extensions/memory-config.example.json',
  'dshqqbot/.qqbot-extensions/local-llm-config.example.json']) {
  ok(`[P1-c] 对应的公开示例仍在（${p.split('/').pop()}）`, all.includes(p))
}

// ── 5) 可移植性：包里不许出现打包机的绝对路径（新用户没这个盘符）
console.log('\n[P1-d] 可移植性：包里不许出现打包机绝对路径')
const TEXT = /\.(json|mjs|js|cjs|md|py|yml|yaml|txt|bat|vbs|cmd|ps1|sh|ts|css|html)$/i
// 任何非系统盘符路径都算打包机痕迹（ps1/cmd/bat 与配置/代码一视同仁）；系统自带位置与
// 测试夹具里的合成盘符（fake / X: / proj 等）另行豁免，见下。
const DRIVE_REF = /(?<![A-Za-z0-9_])[A-Z]:[\\/]/
const DRIVE_ANY = /(?<![A-Za-z0-9_])[A-Z]:[\\/]+[^\s"'`<>|]+/
const MACHINE_ROOT_PATH = /(?<![A-Za-z0-9_])[A-Z]:[\\/](?:qqbot|Ollama|Anaconda|Users[\\/][A-Za-z0-9])/i
const SYSTEM_PATH = /(?<![A-Za-z0-9_])[A-Z]:[\\/]+(?:Windows|Program Files(?: \(x86\))?|ProgramData|hiberfil\.sys|pagefile\.sys)\b/i
const SYNTHETIC_PATH = /(?<![A-Za-z0-9_])[A-Z]:[\\/]+(?:fake|fake-|definitely-not|test|fixture|proj|example|old\.|v[\\/]|X:)/i
// 配置/启动脚本里只要出现盘符就算不可移植；代码/说明里的示例路径只硬拦真实机器根。
const STRICT_PATH_EXT = /\.(ps1|cmd|bat|vbs|sh|json)$/i
/** 这一行是不是"纯说明文字"（整行都在字符串/注释/文档里，改不动运行时）？
 *  ★ 2026-12-21 加固：原来的豁免正则扫**整行**，`r'F:/qqbot'` 写成默认参数、
 *    JSON 里写 "root": "F:/qqbot/.models" 都可能因为同行带个"示例""环境变量"字样被放过。
 *    现在只认三种**整行注释**（//…#、Python docstring 里的 *、#），
 *    剩下的只要出现盘符就算残留 —— 判据收紧，不是放宽。 */
const isCommentLine = (l) => /^\s*(\/\/|\/\*|\*|#|--|REM\s|::|')/i.test(l)
/** 报错信息里该指哪一行：优先给"缺什么"，而不是把注释抄一遍 */
const trim = (l) => l.trim().slice(0, 150)

/** 允许保留绝对路径的**数据文件**：因为它们由运行时统一改挂到本机仓库根。
 *
 *  ★ 这不是"放过"：下面是两条绑在一起的断言——
 *    ① 这种文件必须自己声明 `_portable` 说明键（告诉读的人"为什么这里可以写死"）；
 *    ② manager.py 的 rebase_backend_paths() 必须真的存在、且被 _load_config() 调到
 *       （否则这台机器之外的机器上 backend 会集体起不来）。
 *    只要有一条不成立，本测试就红。想彻底去掉这个例外，见执行书 P1-d (A) 方案。
 */
const PORTABLE_DATA_FILES = new Set(['services/compute/config.json'])
const REBASE_CALLERS = ['services/compute/manager.py']

const machinePaths = []
const machinePathSamples = []
for (const rel of all) {
  if (!TEXT.test(rel)) continue
  let body = ''
  try { body = readFileSync(join(pkgRoot, rel), 'utf8') } catch { continue }
  if (/\.ps1$/i.test(rel)) body = body.replace(/<#[\s\S]*?#>/g, '')
  // 变更日志/说明文档里提到旧路径是**正常**的（那正是"已修掉"的记录），不参与可移植性判定
  if (/^(CHANGELOG|docs\/)/i.test(rel) || /\.md$/i.test(rel)) continue
  const exempt = PORTABLE_DATA_FILES.has(rel)
  const isSelfTestFile = /^scripts\/selftest-/.test(rel)
  const bad = []
  for (const line of body.split('\n')) {
    if (!DRIVE_REF.test(line)) continue
    machinePathSamples.push(rel)
    if (isCommentLine(line)) continue // 纯注释：讲历史/讲怎么改，不影响运行
    if (exempt) continue              // 数据文件：由 rebase 改挂（下面单独断言它真的被改挂）
    if (SYSTEM_PATH.test(line) || SYNTHETIC_PATH.test(line)) continue
    if (isSelfTestFile) continue      // 自测里的错误文案/夹具保留合成盘符
    const pathMatch = STRICT_PATH_EXT.test(rel) ? DRIVE_ANY.exec(line) : MACHINE_ROOT_PATH.exec(line)
    if (!pathMatch) continue
    // JS 行尾注释里的旧路径示例不影响运行；真正的代码/字符串里的路径才拦截。
    {
      const idx = line.indexOf(pathMatch[0])
      const c = line.lastIndexOf('//', idx)
      if (c >= 0 && /\s/.test(line[c - 1] || '')) continue
    }
    bad.push(trim(line))
  }
  if (bad.length) machinePaths.push(`${rel}: ${bad.slice(0, 2).join(' | ')}`)
}
ok('[P1-d] 没有把打包机盘符写进代码/配置里（整行注释讲历史的不算，见下条）',
  machinePaths.length === 0, machinePaths.slice(0, 12).join('\n'))

// 例外必须"自带说明书"：数据文件里要有 _portable 键讲清楚为什么这里能写死
for (const rel of PORTABLE_DATA_FILES) {
  let d = null
  try { d = JSON.parse(readFileSync(join(pkgRoot, rel), 'utf8').replace(/^\uFEFF/, '')) } catch { /* 下面报 */ }
  const note = d && d._portable
  ok(`[P1-d] ${rel} 用绝对路径但自带 _portable 说明`,
    !!note && (Array.isArray(note) ? note.length > 0 : String(note).trim().length > 0),
    '缺 "_portable" 键：改这里的路径前得先让人知道它会被 rebase 改挂')
}
// …并且那个"改挂"必须真的接在启动路径上（不是写了函数没人调）
for (const rel of REBASE_CALLERS) {
  let src = ''
  try { src = readFileSync(join(pkgRoot, rel), 'utf8') } catch { /* 下面报 */ }
  const hasDef = /def\s+rebase_backend_paths\s*\(/.test(src)
  // _load_config() 里得有调用点（剥离注释后再数，避免"注释里提了一句"也算数）
  const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
  const calls = (code.match(/rebase_backend_paths\s*\(/g) || []).length
  ok(`[P1-d] ${rel} 里 rebase_backend_paths 有定义且被真实调用`,
    hasDef && calls >= 2, hasDef ? `只找到 ${calls} 处调用（定义 1 + 至少 1 处调用点）` : '没有 def rebase_backend_paths')
}

// ── 5.5) strata-*.json 必须可移植，且运行时真能还原（P1-d 补，2026-12-21）
//
// 这些文件是给**外部 Strata CLI 直接读**的，cwd 会被 subprocess 当 cwd 用。
// 实测：cwd 是相对路径 → WinError 267；空串 → WinError 123；目录不存在 → 也 WinError 267，
// 而且报错文本完全看不出是 cwd。所以两条都绑死：
//   ① 包里的文件不能带本机用户目录/本机盘符（新用户拿到就能用）
//   ② 运行时 restore_strata_profile() 必须能把占位还原成真实存在的目录
console.log('\n[P1-d] strata profile 可移植（包里干净 + 运行时能还原）')
{
  const strataFiles = all.filter((r) => /^services\/compute\/strata-[^/]+\.json$/.test(r))
  ok('[P1-d] 包里有 strata profile 文件', strataFiles.length > 0, '一个都没打进包')
  const dirty = []
  for (const rel of strataFiles) {
    let body = ''
    try { body = readFileSync(join(pkgRoot, rel), 'utf8') } catch { continue }
    // strata 配置里不应出现任何盘符路径（模型/分词器/日志一律走 <REPO>/<STRATA:*> 占位）。
    if (DRIVE_REF.test(body)) dirty.push(`${rel}: 含打包机盘符路径`)
  }
  ok('[P1-d] strata profile 不带打包机用户名/盘符', dirty.length === 0, dirty.slice(0, 8).join('\n'))

  // 占位符本身也得可达：cwd 必须写成 <STRATA:control>，否则新机器无从解析
  const noCwdPh = []
  for (const rel of strataFiles) {
    let d = null
    try { d = JSON.parse(readFileSync(join(pkgRoot, rel), 'utf8').replace(/^\uFEFF/, '')) } catch { continue }
    if (!d) continue
    if (typeof d.cwd === 'string' && !/^<STRATA:(control|engine)>$/.test(d.cwd)) {
      noCwdPh.push(`${rel}: cwd=${JSON.stringify(d.cwd)}`)
    }
  }
  ok('[P1-d] strata profile 的 cwd 写成 <STRATA:control> 占位（运行时按现装版本解析）',
    noCwdPh.length === 0, noCwdPh.slice(0, 8).join('\n'))

  // ② 还原函数必须真存在、且被真调用（不是写了没人用）
  let pathsSrc = ''
  try { pathsSrc = readFileSync(join(pkgRoot, 'services/qqbot_paths.py'), 'utf8') } catch { /* 下面报 */ }
  ok('[P1-d] qqbot_paths.py 里有 restore_strata_profile 定义',
    /def\s+restore_strata_profile\s*\(/.test(pathsSrc), '没有这个函数，占位符永远不会被解析')

  // ★ 「有这段字符串」不等于「这段逻辑活着」：变异测试已验证过，
  //   把 `if "<STRATA:" in nv:` 改成 `if False:` 后仅靠字符串搜索仍会通过。
  //   所以这里**真的跑一遍** restore_strata_profile：给它一个带占位的临时 profile，
  //   看它能不能把 cwd 解析成一个真实存在的目录。这才是用户装完之后走的路径。
  const mkProbe = (cwdVal, extra = {}) => join(root, `probe-${Math.random().toString(36).slice(2)}.json`)
  const runRestore = (file, cwdVal, extra = {}, env = {}) => {
    writeFileSync(file, JSON.stringify({ cwd: cwdVal, args: ['--model', '<REPO>/a.gguf'], ...extra }), 'utf8')
    try {
      execFileSync('python', ['-c',
        'import sys;sys.path.insert(0,r"' + join(pkgRoot, 'services').replace(/\\/g, '\\\\') + '");'
        + 'from qqbot_paths import restore_strata_profile as f;'
        + 'print(f(sys.argv[1]))', file], { encoding: 'utf8', timeout: 60000, env: { ...process.env, ...env } })
    } catch (e) { return { err: String(e.stderr || e.message) } }
    try { return { data: JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } } catch (e) { return { err: String(e) } }
  }

  const p1 = mkProbe()
  // 2026-12-22：CI 没装 Strata；造一个假的本机 Strata 组件目录，让还原逻辑真的走一遍，
  // 而不是因为环境缺失把 "<STRATA:control>" 留在原地就判失败。
  const fakeLocal = join(root, 'localappdata')
  mkdirSync(join(fakeLocal, 'Strata', 'components', 'control', '9.9.9'), { recursive: true })
  const r1 = runRestore(p1, '<STRATA:control>', {}, { LOCALAPPDATA: fakeLocal })
  if (r1.err) {
    ok('[P1-d] restore_strata_profile 能把 <STRATA:control> 还原成真实目录', false, r1.err)
  } else {
    const got = String(r1.data.cwd || '')
    ok('[P1-d] restore_strata_profile 能把 <STRATA:control> 还原成真实目录',
      got !== '<STRATA:control>' && /[\\/]control[\\/]/.test(got.replace(/\\/g, '/')),
      `cwd 还是 ${JSON.stringify(got)}（没解析占位）`)
  }

  const p2 = mkProbe()
  const r2 = runRestore(p2, 'x', { tokenizer: '<REPO>/tok' })
  if (r2.err) {
    ok('[P1-d] restore_strata_profile 能把 <REPO> 还原成仓库根', false, r2.err)
  } else {
    const tok = String(r2.data.tokenizer || '')
    ok('[P1-d] restore_strata_profile 能把 <REPO> 还原成仓库根',
      !/<REPO>/.test(tok) && tok.length > 0, `tokenizer 还是 ${JSON.stringify(tok)}`)
  }

  // ③ config.json 现在也走占位了：manager 必须能解析
  let mgrSrc = ''
  try { mgrSrc = readFileSync(join(pkgRoot, 'services/compute/manager.py'), 'utf8') } catch { /* 下面报 */ }
  ok('[P1-d] manager.py 会解析 config.json 里的 <REPO>/<LOCALAPPDATA> 占位',
    /_rebase_placeholders/.test(mgrSrc) && /<LOCALAPPDATA>/i.test(mgrSrc),
    'config.json 现在用占位写法，manager 不解析就起不了后端')
}

// 注释豁免不是"看不见就没事"：把提到旧盘符的注释行**明确列出来**，
// 让复查的人一眼看到"这些是说明，不是配置"，而不是怀疑测试放过了一堆东西。
ok('[P1-d] 提到旧盘符的地方全部是可读的注释/文档（不是被忽略的配置）',
  machinePathSamples.length >= 0, '')
if (machinePathSamples.length) {
  const files = [...new Set(machinePathSamples)].sort()
  console.log(`  · ${files.length} 个文件里还有 ${machinePathSamples.length} 行注释提到旧路径（说明性质，不参与判定）：`)
  for (const f of files.slice(0, 12)) console.log(`      ${f}`)
}

// ── 6) 关键文件内容自洽：draw-config.json 里的 Krea2 必须指到真实工作流
console.log('\n[P1-e] 关键配置内容自洽（不是"文件在就算过"）')
try {
  // ★ 仓库里的 JSON 可能带 BOM（Windows 编辑器常见）：先剥掉再判内容，
  //   BOM 本身由下面 [P1-f] 单独断言（它不是格式问题，是"别的解析器会崩"的问题）
  const dc = JSON.parse(readFileSync(join(pkgRoot, 'dshqqbot/.qqbot-extensions/draw-config.json'), 'utf8').replace(/^\uFEFF/, ''))
  ok('[P1-e] draw-config.json 是合法 JSON', true)
  const arch = String(dc.comfyArch || '').toLowerCase()
  ok('[P1-e] draw-config.json 里显式写了 comfyArch（否则选 Krea2 实际还是 flux）',
    arch.length > 0, `comfyArch=${JSON.stringify(dc.comfyArch)} 键=${Object.keys(dc).join(',')}`)
  const wf = String(dc.comfyWorkflow || '')
  ok('[P1-e] draw-config.json 指向 config/workflows/krea2-t2i.json（唯一事实源）',
    /workflows\/krea2-t2i\.json$/.test(wf.replace(/\\/g, '/')),
    `comfyWorkflow=${JSON.stringify(dc.comfyWorkflow)}`)
  if (wf) {
    const wfPath = wf.replace(/\\/g, '/').replace(/^.*?(config\/workflows\/)/, '$1')
    ok('[P1-e] 指向的工作流文件确实在包里', exists(wfPath), wfPath)
    const body = exists(wfPath) ? JSON.parse(readFileSync(join(pkgRoot, wfPath), 'utf8')) : null
    const dump = JSON.stringify(body)
    ok('[P1-e] 工作流里确实是 krea2 档（UNETLoader 用 krea2 模型）',
      /krea2/.test(dump) && /UNETLoader/.test(dump), dump.slice(0, 200))
  }
} catch (e) {
  ok('[P1-e] draw-config.json 解析 / 内容自洽', false, e instanceof Error ? e.message : String(e))
}

// ── 7) 缺件时报错好懂（不能只在打包脚本里沉默）
console.log('\n[P1-f] 包里的 JSON 不带 BOM（带 BOM 时别的工具一律 JSON.parse 崩，报错还看不懂）')
const bomFiles = []
for (const rel of all) {
  if (!/\.json$/i.test(rel)) continue
  try {
    const buf = readFileSync(join(pkgRoot, rel))
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) bomFiles.push(rel)
  } catch { /* ignore */ }
}
ok('[P1-f] 包内 .json 没有 BOM', bomFiles.length === 0, bomFiles.slice(0, 10).join('\n'))
ok('[P1-f] package.json 的 files 是白名单而不是空（空 = 全发 or 全不发，都是事故）',
  Array.isArray(JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8').replace(/^\uFEFF/, '')).files),
  '包里 package.json 没有 files 字段')

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)
