// v40 回归：内容构建标识（不依赖大小/mtime）、安装目标解析（pnpm 链接/缺失/回退/同版本热更）
// 全部在临时目录对实际函数建立行为断言；不修改生产 profile。
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, copyFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  computeBuildManifest, verifyShippedManifest, captureLoadedBuild, readDirBuildInfo,
  inspectProfileInstall, hookBuildId, developerCheckout, RUNTIME_COVERAGE,
  MANIFEST_FILE, COMMENT_HOOK_FILES, COMMENT_HOOK_PREFIX,
} from '../dist/shared/version-build.js'
import { buildVersionInfo } from '../dist/shared/version-info.js'
import { run as runCommentHook, activePatrolTasks } from '../dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'

let pass = 0, fail = 0
const ok = (name, cond, extra) => { if (cond) { pass++; console.log('  ✓ ' + name) } else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')) } }
const temps = []
function tempDir(prefix = 'qq-v40-vf-') { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d }

const FIXTURE_FILES = {
  'package.json': JSON.stringify({ name: 'dsh-qqbot-muu', version: '0.1.38', main: 'entry.js' }, null, 1),
  'entry.js': "export * from './dist/index.js'\n// entry v1\n",
  'index.js': "export * from './dist/index.js'\n",
  'settings-host.js': 'export default function host() { return "host-v1" }\n',
  'dist/index.js': 'export const core = "core-v1"\n',
  'dist/deep/helper.js': 'export const helper = "helper-v1"\n', // 二级依赖
  'client/qqbot-settings.js': 'function loadVersion() { return "client-v1" }\n',
  'dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs': 'export const hook = "hook-v1"\n',
  'dshqqbot/.qqbot-extensions/lib/comment-watch.mjs': 'export const lib = "lib-v1"\n',
  'dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs': 'export const dy = "dy-v1"\n',
  'dshqqbot/.qqbot-extensions/lib/platforms/pacing.mjs': 'export const pacing = "pacing-v1"\n',
  'dshqqbot/.qqbot-extensions/inbound/00-vision.mjs': 'export const vision = "in-v1"\n',
  'dshqqbot/.qqbot-extensions/tools/fixture-tool.mjs': 'export const tool = "tool-v1"\n',
  'dshqqbot/.qqbot-extensions/commands/fixture-cmd.mjs': 'export const cmd = "cmd-v1"\n',
  'dshqqbot/.qqbot-extensions/live/index.mjs': 'export const live = "live-v1"\n',
  'dshqqbot/.qqbot-extensions/outbound/fixture-out.mjs': 'export const out = "out-v1"\n',
  'dshqqbot/.qqbot-extensions/botplay/fixture-bp.mjs': 'export const bp = "bp-v1"\n',
  'dshqqbot/.qqbot-extensions/lib/draw-core.mjs.bak-1219-qwenneg': 'backup\n',
  'dshqqbot/.qqbot-extensions/lib/.pet-form.json': '{"local":true}\n',
  'dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs.orig': 'backup\n',
  'dist/index.js.bak-p1': 'backup\n',
}
function makeFixture(over = {}) {
  const dir = tempDir()
  const files = { ...FIXTURE_FILES, ...over }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}
function writeManifest(dir) {
  const m = computeBuildManifest(dir)
  writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({ ...m, generatedBy: 'test' }))
  return m
}
function sameLengthEdit(dir, rel, from, to) {
  const abs = join(dir, rel)
  const old = readFileSync(abs, 'utf8')
  const st = statSync(abs)
  const next = old.replace(from, to)
  if (next === old || Buffer.byteLength(next) !== Buffer.byteLength(old)) throw new Error('fixture edit not equal length: ' + rel)
  writeFileSync(abs, next)
  const at = new Date(st.atimeMs), mt = new Date(st.mtimeMs)
  utimesSync(abs, at, mt) // 恢复原时间：旧 mtime+size 方案无法识别，新内容哈希必须识别
  return old
}

console.log('[1] 内容标识：同内容复制 / 触碰时间 / 等长改写 / 二级依赖 / 评论扩展')
{
  const a = makeFixture()
  const m0 = computeBuildManifest(a)
  // 同内容复制到另一目录，且打乱/更新 mtime
  const b = makeFixture()
  for (const rel of Object.keys(FIXTURE_FILES)) {
    const abs = join(b, rel)
    const t = new Date(Date.now() + 86400000)
    utimesSync(abs, t, t)
  }
  const mb = computeBuildManifest(b)
  ok('同内容复制（不同路径/时间）buildId 完全一致', mb.buildId === m0.buildId && JSON.stringify(mb.components) === JSON.stringify(m0.components), { a: m0.buildId, b: mb.buildId })
  ok('组件标识覆盖设置/核心/客户端/评论扩展', !!(m0.components.settings && m0.components.core && m0.components.client && m0.components.extensions && m0.components.commentHook), m0.components)
  ok('commentHook 组件与独立算法一致（供 hook 自身加载证据对照）', m0.components.commentHook === hookBuildId(join(a, 'dshqqbot', '.qqbot-extensions')), m0.components.commentHook)
  ok('清单保留入口文件名且排除清单自身', !m0.files[MANIFEST_FILE] && !!m0.files['entry.js'] && !!m0.files['settings-host.js'] && !!m0.files['client/qqbot-settings.js'] && !!m0.files['dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs'], Object.keys(m0.files).length)
  ok('备份文件（.bak-*/.orig）不进入内容清单，与 npm pack 过滤一致', !Object.keys(m0.files).some((f) => /\.(bak|orig)([.-]|$)/i.test(f)), Object.keys(m0.files).filter((f) => /bak|orig/i.test(f)))
  ok('打包排除的隐藏状态文件（.pet-form.json）不进入内容清单', !Object.keys(m0.files).some((f) => f.includes('/.pet-form.json')), Object.keys(m0.files).filter((f) => f.includes('.pet-form')))

  // 仅触碰时间：buildId 不变（旧实现会误报更新）
  for (const rel of Object.keys(FIXTURE_FILES)) { const abs = join(a, rel); const t = new Date(Date.now() + 1234567); utimesSync(abs, t, t) }
  const mTouch = computeBuildManifest(a)
  ok('仅修改 mtime/atime：buildId 不变（不误判为内容更新）', mTouch.buildId === m0.buildId, { before: m0.buildId, after: mTouch.buildId })

  // 等长改写并恢复 mtime：buildId 必须变化（旧实现会漏判）
  sameLengthEdit(a, 'dist/deep/helper.js', 'helper-v1', 'helper-v2')
  const mDep = computeBuildManifest(a)
  ok('仅改二级依赖（等长+恢复时间）：总 buildId 与 core 变化，其余组件不变', mDep.buildId !== m0.buildId && mDep.components.core !== m0.components.core && mDep.components.settings === m0.components.settings && mDep.components.client === m0.components.client && mDep.components.commentHook === m0.components.commentHook, { before: m0.buildId, after: mDep.buildId })

  sameLengthEdit(a, 'settings-host.js', 'host-v1', 'host-v2')
  const mSet = computeBuildManifest(a)
  ok('等长改写 settings-host：settings 组件变化', mSet.components.settings !== mDep.components.settings && mSet.buildId !== mDep.buildId, mSet.components.settings)

  sameLengthEdit(a, 'client/qqbot-settings.js', 'client-v1', 'client-v2')
  const mCli = computeBuildManifest(a)
  ok('等长改写客户端：client 组件变化', mCli.components.client !== mSet.components.client && mCli.buildId !== mSet.buildId, mCli.components.client)

  sameLengthEdit(a, 'dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs', 'dy-v1', 'dy-v2')
  const mExt = computeBuildManifest(a)
  ok('等长改写评论扩展依赖：commentHook/extensions 变化', mExt.components.commentHook !== mCli.components.commentHook && mExt.components.extensions !== mCli.components.extensions && mExt.buildId !== mCli.buildId, mExt.components.commentHook)
  ok('运行时覆盖声明包含 inbound/tools/commands/live/outbound/botplay',
    ['inbound','tools','commands','live','outbound','botplay'].every((d) => RUNTIME_COVERAGE.extensions.some((g) => g.includes('/' + d + '/'))), RUNTIME_COVERAGE.extensions)
  for (const [rel, from, to, label] of [
    ['dshqqbot/.qqbot-extensions/inbound/00-vision.mjs', 'in-v1', 'in-v2', 'inbound'],
    ['dshqqbot/.qqbot-extensions/tools/fixture-tool.mjs', 'tool-v1', 'tool-v2', 'tools'],
    ['dshqqbot/.qqbot-extensions/commands/fixture-cmd.mjs', 'cmd-v1', 'cmd-v2', 'commands'],
    ['dshqqbot/.qqbot-extensions/live/index.mjs', 'live-v1', 'live-v2', 'live'],
    ['dshqqbot/.qqbot-extensions/outbound/fixture-out.mjs', 'out-v1', 'out-v2', 'outbound'],
    ['dshqqbot/.qqbot-extensions/botplay/fixture-bp.mjs', 'bp-v1', 'bp-v2', 'botplay'],
  ]) {
    const before = computeBuildManifest(a)
    sameLengthEdit(a, rel, from, to)
    const afterEdit = computeBuildManifest(a)
    ok(`等长改写 ${label} 运行入口：extensions 与 buildId 变化`,
      afterEdit.components.extensions !== before.components.extensions && afterEdit.buildId !== before.buildId, { before: before.buildId, after: afterEdit.buildId })
  }

  // 打包清单校验：写清单后 ok；改内容未重生成清单则校验失败
  const dirC = makeFixture()
  const shipped = writeManifest(dirC)
  ok('生成清单后 verifyShippedManifest 通过', verifyShippedManifest(dirC).ok === true && verifyShippedManifest(dirC).computedBuildId === shipped.buildId, shipped.buildId)
  sameLengthEdit(dirC, 'dist/index.js', 'core-v1', 'core-v2')
  const changed = verifyShippedManifest(dirC)
  ok('同版本等长改写但清单未更新：verifyShippedManifest 判定不匹配', changed.ok === false && changed.reason === 'build-mismatch' && changed.computedBuildId !== shipped.buildId, changed.reason)
  const infoShipped = readDirBuildInfo(dirC, { cacheMap: new Map() })
  ok('readDirBuildInfo 优先读打包清单（单文件，避免轮询全盘）', infoShipped.evidence === 'manifest' && infoShipped.buildId === shipped.buildId, infoShipped)
  const dirNoManifest = makeFixture()
  const infoFallback = readDirBuildInfo(dirNoManifest, { cacheMap: new Map() })
  const computedNo = computeBuildManifest(dirNoManifest)
  ok('无打包清单时按实际内容回退计算', infoFallback.evidence === 'computed-fallback' && infoFallback.buildId === computedNo.buildId, infoFallback)
}

console.log('[2] 安装目标解析：node_modules / local-plugins 区分、pnpm 链接切换、缺失、同版本热更、降级')
{
  const targetA = makeFixture()
  const mA = writeManifest(targetA)
  const profile = tempDir('qq-v40-profile-')
  mkdirSync(join(profile, 'node_modules'), { recursive: true })
  mkdirSync(join(profile, 'local-plugins'), { recursive: true })
  const link = join(profile, 'node_modules', 'dsh-qqbot-muu')
  let linked = true
  try { symlinkSync(targetA, link, 'junction') } catch { linked = false }
  if (!linked) {
    // 万一环境不支持 junction，退化为复制并后续用改名切换
    const cp = (src, dst) => { mkdirSync(dst, { recursive: true }); for (const e of readdirSync(src, { withFileTypes: true })) { const s = join(src, e.name), d = join(dst, e.name); if (e.isDirectory()) cp(s, d); else copyFileSync(s, d) } }
    cp(targetA, link)
  }
  // 来源目录 local-plugins 放一个不同的版本，验证不会被当成安装目标
  const localA = makeFixture({ 'package.json': JSON.stringify({ name: 'dsh-qqbot-muu', version: '0.1.99' }) })
  const localLink = join(profile, 'local-plugins', 'dsh-qqbot-muu')
  try { symlinkSync(localA, localLink, 'junction') } catch { writeFileSync(join(profile, 'local-plugins', 'marker'), 'x') }
  const snapA = inspectProfileInstall(profile)
  ok('安装目标只从 profile/node_modules 解析并识别为链接/副本', snapA.installTarget.exists === true && snapA.installTarget.version === '0.1.38' && snapA.installTarget.buildId === mA.buildId && snapA.installTarget.source === 'profile-node-modules', snapA.installTarget)
  ok('local-plugins 仅作来源目录信息，不冒充安装目标', snapA.installTarget.version !== '0.1.99' && snapA.sourceDir && snapA.sourceDir.source === 'local-plugins', snapA.sourceDir)

  // pnpm 链接切换：node_modules 指向同版本不同内容的目标 B
  const targetB = makeFixture()
  sameLengthEdit(targetB, 'dist/deep/helper.js', 'helper-v1', 'helper-b9')
  const mB = writeManifest(targetB)
  try { if (linked) unlinkSync(link) } catch { /* ignore */ }
  if (!linked) { try { rmSync(link, { recursive: true, force: true }) } catch {} }
  try { symlinkSync(targetB, link, 'junction') } catch { cpSync(targetB, link, {recursive:true}) }
  if (linked) {
    const snapB = inspectProfileInstall(profile)
    ok('pnpm 链接切换后立即读到新目标内容标识', snapB.installTarget.buildId === mB.buildId && snapB.installTarget.buildId !== mA.buildId, { a: mA.buildId, b: mB.buildId, got: snapB.installTarget.buildId })
  }

  // 同版本热更新：加载时证据（旧内容） vs 安装目标（已改内容，同版本新 build）
  const snapLoaded = inspectProfileInstall(profile).installTarget
  const capturedBefore = captureLoadedBuild(targetA, { now: 1000 })
  const loadedInfo = buildVersionInfo({
    running: capturedBefore.version, runningBuild: capturedBefore.buildId,
    installed: snapLoaded.version, installedBuild: snapLoaded.buildId,
    installExists: snapLoaded.exists, loadedAtMs: capturedBefore.loadedAt, generation: 1,
  })
  ok('同版本热更新（构建不同）：contentChanged=true 且需重启', loadedInfo.contentChanged === true && loadedInfo.needRestart === true && loadedInfo.summary === 'content-changed' && /内容已更新/.test(loadedInfo.banner), loadedInfo)
  // 重载后（running 采用新构建）恢复一致
  const capturedAfter = captureLoadedBuild(targetB, { now: 2000 })
  const reloadedInfo = buildVersionInfo({
    running: capturedAfter.version, runningBuild: capturedAfter.buildId,
    installed: snapLoaded.version, installedBuild: snapLoaded.buildId,
    installExists: snapLoaded.exists, loadedAtMs: capturedAfter.loadedAt, generation: 2,
  })
  ok('同版本重载后运行/安装内容一致：inSync=true', reloadedInfo.inSync === true && reloadedInfo.needRestart === false && reloadedInfo.summary === 'running-current', reloadedInfo)

  // 降级：安装目标切回更低版本 0.1.37
  const targetC = makeFixture({ 'package.json': JSON.stringify({ name: 'dsh-qqbot-muu', version: '0.1.37' }) })
  const mC = writeManifest(targetC)
  try { if (linked) unlinkSync(link) } catch { /* ignore */ }
  if (!linked) { try { rmSync(link, { recursive: true, force: true }) } catch {} }
  try { symlinkSync(targetC, link, 'junction') } catch { /* ignore */ }
  let snapC = inspectProfileInstall(profile)
  if (!linked) { // 退化情形直接替换目录
    rmSync(link, { recursive: true, force: true }); mkdirSync(link, { recursive: true })
    for (const e of readdirSync(targetC, { withFileTypes: true })) { const s = join(targetC, e.name), d = join(link, e.name); if (e.isDirectory()) { mkdirSync(d, { recursive: true }) } else copyFileSync(s, d) }
    const walkCp = (src, dst) => { for (const e of readdirSync(src, { withFileTypes: true })) { const s = join(src, e.name), d = join(dst, e.name); if (e.isDirectory()) { mkdirSync(d, { recursive: true }); walkCp(s, d) } else copyFileSync(s, d) } }
    walkCp(targetC, link)
    snapC = inspectProfileInstall(profile)
  }
  ok('安装目标降级到 0.1.37：版本回落被如实识别', snapC.installTarget.exists === true && snapC.installTarget.version === '0.1.37' && snapC.installTarget.buildId === mC.buildId, snapC.installTarget)
  const downgradeInfo = buildVersionInfo({
    running: '0.1.39', runningBuild: capturedAfter.buildId,
    installed: snapC.installTarget.version, installedBuild: snapC.installTarget.buildId,
    installExists: snapC.installTarget.exists, loadedAtMs: 3000, generation: 3,
  })
  ok('降级不被版本大小丢弃：显示已安装 0.1.37 / 运行 0.1.39 / 需重启', downgradeInfo.installed === '0.1.37' && downgradeInfo.running === '0.1.39' && downgradeInfo.needRestart === true && /已安装 v0\.1\.37/.test(downgradeInfo.banner) && /运行 v0\.1\.39/.test(downgradeInfo.banner), downgradeInfo.banner)

  // 安装目标缺失：不能拿 local-plugins/磁盘冒充
  const emptyProfile = tempDir('qq-v40-empty-')
  mkdirSync(join(emptyProfile, 'local-plugins', 'dsh-qqbot-muu'), { recursive: true })
  writeFileSync(join(emptyProfile, 'local-plugins', 'dsh-qqbot-muu', 'package.json'), JSON.stringify({ name: 'dsh-qqbot-muu', version: '0.1.38' }))
  const snapMissing = inspectProfileInstall(emptyProfile)
  ok('node_modules 安装目标缺失时返回 missing，不采用 local-plugins', snapMissing.installTarget.exists === false && snapMissing.installTarget.version === '' && snapMissing.installTarget.evidence === 'missing', snapMissing.installTarget)
  const missingInfo = buildVersionInfo({
    running: '0.1.38', runningBuild: capturedBefore.buildId, disk: '0.1.38',
    installExists: false, installed: '', installedBuild: '', loadedAtMs: 4000, generation: 4,
  })
  ok('安装目标未知状态：installedUnknown/summary=installed-unknown 且不宣称需重启', missingInfo.installedUnknown === true && missingInfo.summary === 'installed-unknown' && missingInfo.needRestart === false && missingInfo.version === '' && missingInfo.installed === '' && missingInfo.running === '0.1.38', missingInfo)

  // 证据不确定时降级提示
  const degradedInfo = buildVersionInfo({
    running: '0.1.38', runningBuild: capturedBefore.buildId,
    installed: '0.1.38', installedBuild: capturedBefore.buildId, installExists: true,
    evidence: { core: { evidence: 'unknown', matches: null }, commentHook: { evidence: 'unknown', matches: null }, client: { evidence: 'disk-manifest-only', verified: false } },
    loadedAtMs: 5000, generation: 5,
  })
  ok('组件证据未知/前端未验证：degraded=true 并给出降级原因', degradedInfo.degraded === true && degradedInfo.uncertain.includes('core-unknown') && degradedInfo.uncertain.includes('commentHook-unknown') && degradedInfo.uncertain.includes('client'), degradedInfo.uncertain)

  // developerCheckout：源码 checkout / local-plugins 真实链接才算开发副本；物理 pnpm 副本不算。
  {
    const src = makeFixture()
    mkdirSync(join(src, '.git'), { recursive: true })
    mkdirSync(join(src, 'scripts'), { recursive: true })
    writeFileSync(join(src, 'scripts', 'build-version-manifest.mjs'), '// fixture\n')
    const emptyProfile = tempDir('qq-v40-prof-empty-')
    writeFileSync(join(emptyProfile, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }))
    ok('developerCheckout：真实源码 checkout 返回 true（非安装副本）', developerCheckout(src, emptyProfile) === true)

    const devProfile = tempDir('qq-v40-prof-dev-')
    writeFileSync(join(devProfile, 'package.json'), JSON.stringify({
      name: 'p', version: '1.0.0', dependencies: { 'dsh-qqbot-muu': 'file:./local-plugins/dsh-qqbot-muu' },
    }))
    const localSource = join(devProfile, 'local-plugins', 'dsh-qqbot-muu')
    mkdirSync(join(localSource, '.git'), { recursive: true })
    mkdirSync(join(localSource, 'scripts'), { recursive: true })
    writeFileSync(join(localSource, 'package.json'), JSON.stringify({ name: 'dsh-qqbot-muu', version: '0.1.38' }))
    writeFileSync(join(localSource, 'scripts', 'build-version-manifest.mjs'), '// fixture\n')

    const physical = join(devProfile, 'node_modules', '.pnpm', 'dsh-qqbot-muu@file+local', 'node_modules', 'dsh-qqbot-muu')
    mkdirSync(join(physical, '.git'), { recursive: true })
    mkdirSync(join(physical, 'scripts'), { recursive: true })
    writeFileSync(join(physical, 'package.json'), JSON.stringify({ name: 'dsh-qqbot-muu', version: '0.1.38' }))
    writeFileSync(join(physical, 'scripts', 'build-version-manifest.mjs'), '// fixture\n')
    mkdirSync(join(devProfile, 'node_modules'), { recursive: true })
    const link = join(devProfile, 'node_modules', 'dsh-qqbot-muu')
    let linked = true
    try { symlinkSync(physical, link, 'junction') } catch { linked = false; cpSync(physical, link, { recursive: true }) }
    ok('developerCheckout：物理 pnpm 副本即使带 .git/scripts 也不算开发源码（需提示重启）',
      developerCheckout(physical, devProfile) === false && (linked ? developerCheckout(link, devProfile) === false : true), { linked })
    if (linked) ok('developerCheckout：node_modules 真正指向 local-plugins 源码时才返回 true',
      (() => { try { unlinkSync(link); } catch {} ; try { symlinkSync(localSource, link, 'junction'); } catch { return true } ; return developerCheckout(link, devProfile) === true })())
  }
}

console.log('[3] 客户端标题：安装未知/证据待确认降级提示（真实 loadVersion/paintHead 提取）')
{
  const src = readFileSync('client/qqbot-settings.js', 'utf8')
  function extractFn(source, header) {
    const i = source.indexOf(header); if (i < 0) throw new Error('missing ' + header)
    const open = source.indexOf('(', i); let pd = 0, p = open
    while (p < source.length) { const ch = source[p]; if (ch === '(') pd++; else if (ch === ')') { pd--; if (pd === 0) break } else if (ch === "'" || ch === '"' || ch === '`') { const q = ch; p++; while (p < source.length && source[p] !== q) { if (source[p] === '\\') p++; p++ } } p++ }
    const j = source.indexOf('{', p); let d = 0, k = j
    while (k < source.length) { const ch = source[k]; if (ch === '{') d++; else if (ch === '}') { d--; if (d === 0) break } else if (ch === "'" || ch === '"' || ch === '`') { const q = ch; k++; while (k < source.length && source[k] !== q) { if (source[k] === '\\') k++; k++ } } k++ }
    return source.slice(i, k + 1)
  }
  const code = [extractFn(src, 'function versionHeadText()'), extractFn(src, 'function paintHead()'), extractFn(src, 'function loadVersion()')].join('\n')
  const kids = {}
  const h = {
    _html: '', _setCount: 0,
    set innerHTML(v) { this._html = String(v); this._setCount++; const m = this._html.match(/id="dk-headmsg"[^>]*>([\s\S]*?)<\/span>/); kids['#dk-headmsg'] = { innerHTML: m ? m[1] : '', style: {} } },
    get innerHTML() { return this._html },
    querySelector(sel) { if (sel === '#dk-headmsg') return kids['#dk-headmsg'] || null; if (['#dk-ver-refresh', '#dk-full', '#dk-close', '#dk-ns'].includes(sel)) return { onclick: null, onchange: null, textContent: '' }; return null },
  }
  const panel = { style: {}, innerHTML: '', querySelector(sel) { return sel === '.dk-h' ? h : null }, classList: { toggle() { return false } } }
  let response = null
  const ctx = { state: { accts: [] }, open: true, panel, ball: { style: {} }, QQS_WHALE_B64: 'AA', Date, Number, String, Promise, JSON, Math, console, esc: (s) => String(s), layoutPanel() {}, setTimeout, clearTimeout, api: async () => response }
  vm.createContext(ctx); vm.runInContext(code, ctx)
  response = buildVersionInfo({ running: '0.1.38', runningBuild: 'b1', installExists: false, installed: '', installedBuild: '', loadedAtMs: 1, generation: 1 })
  await ctx.loadVersion()
  let msg = h.querySelector('#dk-headmsg').innerHTML
  ok('安装目标未知时标题显示运行版本+安装目标未知，不声称一致/需重启', /运行 v0\.1\.38/.test(msg) && /安装目标未知/.test(msg) && !/需重启/.test(msg), msg)
  response = buildVersionInfo({
    running: '0.1.38', runningBuild: 'b1', installed: '0.1.38', installedBuild: 'b1', installExists: true,
    evidence: { core: { evidence: 'unknown', matches: null }, commentHook: { evidence: 'unknown', matches: null }, client: { evidence: 'disk-manifest-only', verified: false } },
    loadedAtMs: 2, generation: 2,
  })
  await ctx.loadVersion()
  msg = h.querySelector('#dk-headmsg').innerHTML
  ok('组件证据不确定时标题给出「部分组件证据待确认」降级提示', /v0\.1\.38/.test(msg) && /部分组件证据待确认/.test(msg) && !/需重启/.test(msg), msg)
  response = buildVersionInfo({
    running: '0.1.38', runningBuild: 'b1', installed: '0.1.38', installedBuild: 'b1', installExists: true,
    evidence: { core: { evidence: 'loaded-entry', matches: true }, commentHook: { evidence: 'loaded-hook-global', matches: true }, client: { evidence: 'disk-manifest-only', verified: false } },
    loadedAtMs: 3, generation: 3,
  })
  await ctx.loadVersion()
  msg = h.querySelector('#dk-headmsg').innerHTML
  ok('仅前端未独立验证时不误报需重启，仍显示运行版本', /v0\.1\.38/.test(msg) && !/需重启/.test(msg), msg)
}

console.log('[3b] 评论巡检 hook：重复 apply/热重载仅保留每平台一个任务，dispose 释放旧计时器')
{
  const root = tempDir('qq-v40-hook-')
  let dispose1 = null, dispose2 = null
  await runCommentHook({ dataRoot: root, registerDispose: (fn) => { dispose1 = fn }, logger: { info() {}, warn() {} } })
  ok('首次启动：每平台各登记一个定时任务', activePatrolTasks(root).length === 2 && activePatrolTasks(root).map((x) => x.platform).sort().join(',') === 'bili,douyin', activePatrolTasks(root))
  await runCommentHook({ dataRoot: root, registerDispose: (fn) => { dispose2 = fn }, logger: { info() {}, warn() {} } })
  ok('重复 apply/热重载后仍只有 2 个任务（旧任务已被接管取消）', activePatrolTasks(root).length === 2, activePatrolTasks(root))
  try { dispose1?.() } catch { /* ignore */ }
  ok('旧代 dispose 不会摘掉新代任务', activePatrolTasks(root).length === 2, activePatrolTasks(root))
  try { dispose2?.() } catch { /* ignore */ }
  ok('新代 dispose 后任务全部释放', activePatrolTasks(root).length === 0, activePatrolTasks(root))
  ok('hook 加载证据已落盘且与清单 commentHook 一致', (() => {
    try {
      const j = JSON.parse(readFileSync(join(root, 'data', 'comment-watch', 'hook-load.json'), 'utf8'))
      return !!j.buildId && j.buildId === computeBuildManifest(process.cwd()).components.commentHook
    } catch { return false }
  })())
  ok('hook 证据记录每平台唯一巡检任务', (() => {
    try {
      const j = JSON.parse(readFileSync(join(root, 'data', 'comment-watch', 'hook-load.json'), 'utf8'))
      return j.activeTaskCount === 2 && Array.isArray(j.tasks) && j.tasks.join(',') === 'bili,douyin'
    } catch { return false }
  })())
}

console.log('[4] 实现契约与真实仓库清单')
{
  const host = readFileSync('settings-host.js', 'utf8')
  const entry = readFileSync('entry.js', 'utf8')
  const hook = readFileSync('dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs', 'utf8')
  ok('settings-host 不再用大小/mtime 构建标识（已移除 buildSigOfDir/mtimeMs 签名）', !/buildSigOfDir/.test(host) && !/h\.update\(f \+ ':' \+ st\.size/.test(host), true)
  ok('settings-host 使用内容清单加载证据与安装目标检查', /captureLoadedBuild/.test(host) && /inspectProfileInstall/.test(host) && /collectVersionEvidence/.test(host), true)
  ok('entry.js 记录核心入口实际加载证据', /__qqbotCoreLoaded/.test(entry) && /captureLoadedBuild/.test(entry), true)
  ok('comment hook 记录自身加载证据与落盘文件', /LOADED_HOOK_BUILD/.test(hook) && /hook-load\.json/.test(hook) && /__qqbotCommentHookLoaded/.test(hook), true)
  const repoManifestPath = join(process.cwd(), MANIFEST_FILE)
  if (existsSync(repoManifestPath)) {
    const v = verifyShippedManifest(process.cwd())
    ok('仓库 version-manifest.json 与当前源码内容一致', v.ok === true, { reason: v.reason, shipped: v.shippedBuildId, computed: v.computedBuildId })
    const m = computeBuildManifest(process.cwd())
    const hookDir = join(process.cwd(), 'dshqqbot', '.qqbot-extensions')
    ok('仓库 commentHook 组件与 hook 独立算法一致', m.components.commentHook === hookBuildId(hookDir), { manifest: m.components.commentHook, hook: hookBuildId(hookDir) })
    ok('清单覆盖入口文件：entry/index/settings/client/comment hook', !!(m.files['entry.js'] && m.files['index.js'] && m.files['settings-host.js'] && m.files['client/qqbot-settings.js'] && m.files['dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs']), m.counts)
    const before = readFileSync(repoManifestPath)
    const rebuilt = spawnSync(process.execPath, ['scripts/build-version-manifest.mjs'], { cwd: process.cwd(), encoding: 'utf8' })
    ok('重复生成清单成功且字节不变（打包 prepack 不弄脏已验收候选）', rebuilt.status === 0 && readFileSync(repoManifestPath).equals(before), String(rebuilt.stderr || rebuilt.stdout || '').slice(0, 240))
  } else {
    ok('仓库 version-manifest.json 已生成', false, 'missing; run node scripts/build-version-manifest.mjs')
  }
}

for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
console.log(`\nselftest-v40-version-files: 通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
