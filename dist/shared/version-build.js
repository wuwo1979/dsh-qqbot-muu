// v40 内容标识：用内容哈希（sha256）而非大小/mtime 判断运行/安装副本是否一致。
// 纯 Node 内置模块；settings-host、entry、测试与打包脚本共用。
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// pnpm real paths add several directory levels. Match the resolved target before
// consulting other profiles so desktop never compares against a stale web copy.
export function owningProfile(moduleDir) {
  try {
    const target = realpathSync(moduleDir)
    let cur = target
    for (let i = 0; i < 12; i++) {
      const parent = join(cur, '..')
      if (parent === cur) break
      cur = parent
      if (!existsSync(join(cur, 'cordis.patch.yml'))) continue
      const installed = join(cur, 'node_modules', 'dsh-qqbot-muu')
      if (existsSync(installed) && realpathSync(installed) === target) return cur
    }
  } catch {}
  return ''
}
export function developerCheckout(moduleDir, profile) {
  const source = dir => existsSync(join(dir,'.git')) && existsSync(join(dir,'scripts','build-version-manifest.mjs'))
  let realModule = moduleDir
  try { realModule = realpathSync(moduleDir) } catch {}
  const norm = p => String(p || '').replace(/\\/g, '/').toLowerCase()
  // 物理安装副本（node_modules / pnpm store）即使带着 .git 或 scripts/ 也不是开发源码目录；
  // 否则同版本内容更新会被误判为热更新而不提示重启。
  const installedCopy = /(?:^|\/)(?:node_modules|\.pnpm)\//.test(norm(realModule) + '/')
  if (!installedCopy && source(realModule)) return true
  try {
    const pkg = JSON.parse(readFileSync(join(profile,'package.json'),'utf8'))
    const localSource = join(profile,'local-plugins','dsh-qqbot-muu')
    let realLocal = ''
    try { realLocal = realpathSync(localSource) } catch { return false }
    // 只有模块真实路径就是 local-plugins 源码目录（通常经链接加载）才算开发副本；
    // pnpm 把 file: 依赖做成物理副本时 realModule 指向副本，不能用 owningProfile 代替。
    return pkg.dependencies?.['dsh-qqbot-muu'] === 'file:./local-plugins/dsh-qqbot-muu' &&
      norm(realModule) === norm(realLocal) && source(localSource)
  } catch { return false }
}

export const MANIFEST_SCHEMA = 'qqbot.version-manifest.v1'
export const MANIFEST_FILE = 'version-manifest.json'

// 实际加载入口/二级依赖覆盖范围（相对包根，已核实入口名）
export const RUNTIME_COVERAGE = {
  meta: ['package.json'],
  settings: ['settings-host.js'],
  core: ['entry.js', 'index.js', 'dist/**/*.js'],
  client: ['client/**/*'],
  extensions: [
    'dshqqbot/.qqbot-extensions/hooks/**/*',
    'dshqqbot/.qqbot-extensions/lib/**/*',
    'dshqqbot/.qqbot-extensions/inbound/**/*',
    'dshqqbot/.qqbot-extensions/outbound/**/*',
    'dshqqbot/.qqbot-extensions/tools/**/*',
    'dshqqbot/.qqbot-extensions/commands/**/*',
    'dshqqbot/.qqbot-extensions/botplay/**/*',
    'dshqqbot/.qqbot-extensions/live/**/*',
    'dshqqbot/.qqbot-extensions/interview/**/*',
    'dshqqbot/.qqbot-extensions/vendor/**/*',
  ],
}
// 评论 hook 的实际加载链（与 hooks/comment-watch.mjs 内计算保持同一路径/算法）
export const COMMENT_HOOK_FILES = [
  'hooks/comment-watch.mjs',
  'lib/comment-watch.mjs',
  'lib/platforms/douyin.mjs',
  'lib/platforms/pacing.mjs',
]
export const COMMENT_HOOK_PREFIX = 'dshqqbot/.qqbot-extensions/'

function normRel(p) { return String(p).split(sep).join('/') }
function sha256(data) { return createHash('sha256').update(data).digest('hex') }

function walk(dir, baseRel, out, exts) {
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const abs = join(dir, e.name)
    const rel = baseRel ? (baseRel + '/' + e.name) : e.name
    if (e.isDirectory()) {
      if (e.name.startsWith('.')) continue // .state/.git 等隐藏状态目录不参与内容标识
      if (/^(node_modules|_backup|__pycache__|data|archive)$/.test(e.name)) continue
      if (/^_backup/.test(e.name)) continue
      walk(abs, rel, out, exts)
    } else if (e.isFile()) {
      if (e.name.startsWith('.')) continue // 与 npm pack 排除的本机状态文件（如 .pet-form.json）一致
      // 与 package.json files 的排除口径一致：备份/临时文件不参与内容标识，否则仓库打包后
      // 清单会算入被 npm pack 排除的备份文件，导致刚安装就误报内容变化。
      if (/\.(bak|orig)([.-]|$)/i.test(e.name) || /\.(map|tmp|lnk)$/i.test(e.name)) continue
      if (e.name === '.DS_Store' || e.name === 'Thumbs.db') continue
      if (exts && !exts.test(e.name)) continue
      out.push(rel)
    }
  }
  return out
}

/** 收集包内应覆盖的运行文件（相对包根 posix 路径，排序稳定）。 */
export function collectRuntimeFiles(dir) {
  const files = new Set()
  for (const f of RUNTIME_COVERAGE.meta) if (existsSync(join(dir, f))) files.add(f)
  for (const f of RUNTIME_COVERAGE.settings) if (existsSync(join(dir, f))) files.add(f)
  for (const f of ['entry.js', 'index.js']) if (existsSync(join(dir, f))) files.add(f)
  for (const rel of walk(join(dir, 'dist'), 'dist', [], /\.js$/)) files.add(rel)
  for (const rel of walk(join(dir, 'client'), 'client', [], null)) files.add(rel)
  const extDirs = ['hooks', 'lib', 'inbound', 'outbound', 'tools', 'commands', 'botplay', 'live', 'interview', 'vendor']
  for (const sub of extDirs) {
    const baseRel = 'dshqqbot/.qqbot-extensions/' + sub
    for (const rel of walk(join(dir, 'dshqqbot', '.qqbot-extensions', sub), baseRel, [], /\.(mjs|js|cjs|json|html|css)$/)) files.add(rel)
  }
  // 即使文件缺失也记录关键入口名，便于测试/诊断发现残缺包
  for (const must of ['package.json', 'entry.js', 'settings-host.js']) files.add(must)
  return [...files].sort()
}

function groupId(files, hashes) {
  const h = createHash('sha256')
  for (const rel of [...files].sort()) h.update(rel + '\0' + (hashes[rel] || 'missing') + '\n')
  return h.digest('hex').slice(0, 16)
}

/** 计算评论 hook 的内容标识；extDir 即 .qqbot-extensions 目录。 */
export function hookBuildId(extDir) {
  const h = createHash('sha256')
  for (const rel of COMMENT_HOOK_FILES) {
    let digest = 'missing'
    try { digest = sha256(readFileSync(join(extDir, rel))) } catch { /* missing */ }
    h.update(rel + '\0' + digest + '\n')
  }
  return h.digest('hex').slice(0, 16)
}

/** 全量内容清单（sha256），与路径/mtime/文件大小无关；同内容复制结果一致。 */
export function computeBuildManifest(dir) {
  const files = collectRuntimeFiles(dir)
  const hashes = {}
  let version = ''
  let packageName = ''
  try {
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    version = String(pj.version || '')
    packageName = String(pj.name || '')
  } catch { /* 残缺目录 */ }
  for (const rel of files) {
    try { hashes[rel] = sha256(readFileSync(join(dir, rel))) } catch { hashes[rel] = 'missing' }
  }
  const coreFiles = files.filter((f) => f === 'entry.js' || f === 'index.js' || f.startsWith('dist/'))
  const clientFiles = files.filter((f) => f.startsWith('client/'))
  const extensionFiles = files.filter((f) => f.startsWith('dshqqbot/.qqbot-extensions/'))
  const settingsFiles = files.filter((f) => f === 'settings-host.js')
  const metaFiles = files.filter((f) => f === 'package.json')
  const components = {
    settings: groupId(settingsFiles, hashes),
    core: groupId(coreFiles, hashes),
    client: groupId(clientFiles, hashes),
    extensions: groupId(extensionFiles, hashes),
    commentHook: hookBuildId(join(dir, 'dshqqbot', '.qqbot-extensions')),
  }
  const h = createHash('sha256')
  for (const rel of files) h.update(rel + '\0' + hashes[rel] + '\n')
  const buildId = h.digest('hex').slice(0, 16)
  return {
    schema: MANIFEST_SCHEMA,
    packageName,
    version,
    buildId,
    components,
    files: hashes,
    counts: {
      total: files.length,
      core: coreFiles.length,
      client: clientFiles.length,
      extensions: extensionFiles.length,
    },
  }
}

function readPackageInfo(dir) {
  try {
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return { version: String(pj.version || ''), name: String(pj.name || '') }
  } catch { return { version: '', name: '' } }
}

function validateManifest(j, pkg) {
  if (!j || typeof j !== 'object' || j.schema !== MANIFEST_SCHEMA) return 'schema'
  if (!j.buildId || !j.components || !j.files) return 'shape'
  if (pkg.version && j.version !== pkg.version) return 'version-mismatch'
  if (pkg.name && j.packageName && j.packageName !== pkg.name) return 'package-mismatch'
  return ''
}

const __fallbackCache = new Map()
function packageStatKey(dir) {
  try {
    const st = statSync(join(dir, 'package.json'))
    return dir + '|' + st.size + '|' + Math.round(st.mtimeMs)
  } catch { return dir + '|missing' }
}

/**
 * 读取目标目录的内容标识：优先读打包生成的 version-manifest.json（单文件，适合 30s 轮询）；
 * 清单缺失/不合法时回退为内容计算并缓存（仅当 package.json 指纹变化时重算）。
 */
export function readDirBuildInfo(dir, { cacheMap = __fallbackCache } = {}) {
  const pkg = readPackageInfo(dir)
  if (!pkg.version) return { exists: false, version: '', buildId: '', components: {}, evidence: 'missing' }
  let manifest = null
  let reason = ''
  try {
    manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'))
    reason = validateManifest(manifest, pkg)
    if (reason) manifest = null
  } catch { reason = 'manifest-missing' }
  if (manifest) {
    return { exists: true, version: pkg.version, buildId: String(manifest.buildId), components: manifest.components || {}, evidence: 'manifest' }
  }
  const key = packageStatKey(dir)
  let computed = cacheMap.get(key)
  if (!computed) {
    computed = computeBuildManifest(dir)
    cacheMap.set(key, computed)
  }
  return { exists: true, version: pkg.version, buildId: computed.buildId, components: computed.components, evidence: reason === 'version-mismatch' || reason === 'package-mismatch' ? 'computed-manifest-mismatch' : 'computed-fallback' }
}

/** 读取磁盘上打包生成的内容清单并与实际内容比对（用于包构建校验）。 */
export function verifyShippedManifest(dir) {
  let shipped = null
  try { shipped = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')) } catch { shipped = null }
  const computed = computeBuildManifest(dir)
  const pkg = readPackageInfo(dir)
  const reason = shipped ? validateManifest(shipped, pkg) : 'manifest-missing'
  return {
    ok: !!shipped && !reason && shipped.buildId === computed.buildId,
    reason: reason || (shipped.buildId === computed.buildId ? '' : 'build-mismatch'),
    shippedBuildId: shipped && shipped.buildId || '',
    computedBuildId: computed.buildId,
    computed,
  }
}

/** 加载时证据：对实际加载目录全量计算一次，保留本代 buildId 与各组件标识。 */
export function captureLoadedBuild(dir, { now = Date.now() } = {}) {
  const computed = computeBuildManifest(dir)
  let shippedMatches = false
  try {
    const shipped = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'))
    shippedMatches = shipped && shipped.schema === MANIFEST_SCHEMA && shipped.buildId === computed.buildId
  } catch { /* 无打包清单也允许，采用实际内容 */ }
  return {
    version: computed.version,
    buildId: computed.buildId,
    components: computed.components,
    counts: computed.counts,
    loadedAt: now,
    shippedMatches,
    evidence: shippedMatches ? 'loaded-content-manifest-verified' : 'loaded-content-computed',
  }
}

/** 活动安装目标：只看 profile/node_modules；local-plugins 只作为来源目录信息，绝不冒充安装目标。 */
export function inspectProfileInstall(profileRoot) {
  const empty = { exists: false, version: '', buildId: '', components: {}, evidence: 'missing', source: 'profile-node-modules' }
  const sourceInfo = (() => {
    if (!profileRoot) return { exists: false, version: '', buildId: '', evidence: 'missing', source: 'local-plugins' }
    const sdir = join(profileRoot, 'local-plugins', 'dsh-qqbot-muu')
    const info = readDirBuildInfo(sdir)
    return { ...info, source: 'local-plugins' }
  })()
  if (!profileRoot) return { installTarget: empty, sourceDir: sourceInfo }
  const link = join(profileRoot, 'node_modules', 'dsh-qqbot-muu')
  let targetKind = 'missing'
  let real = link
  try {
    if (existsSync(join(link, 'package.json'))) {
      const lst = lstatSync(link)
      targetKind = lst.isSymbolicLink() ? 'symlink' : 'directory'
      try { real = realpathSync(link) } catch { real = link }
    }
  } catch { /* 缺失 */ }
  if (!existsSync(join(real, 'package.json'))) {
    return { installTarget: { ...empty, targetKind: 'missing' }, sourceDir: sourceInfo }
  }
  const info = readDirBuildInfo(real)
  let realChanged = false
  try { realChanged = normRel(real) !== normRel(link) } catch { /* ignore */ }
  return {
    installTarget: { ...info, source: 'profile-node-modules', targetKind, linked: realChanged },
    sourceDir: sourceInfo,
  }
}

/** 在给定 profile 下解析相对路径（测试与内部使用；API 不返回绝对路径）。 */
export function inspectProfilePath(profileRoot, relTarget = 'node_modules/dsh-qqbot-muu') {
  const dir = join(profileRoot, relTarget)
  const info = readDirBuildInfo(dir)
  let targetKind = 'missing'
  try {
    if (existsSync(join(dir, 'package.json'))) targetKind = lstatSync(dir).isSymbolicLink() ? 'symlink' : 'directory'
  } catch { /* ignore */ }
  return { ...info, targetKind }
}

export function relativeUnder(base, abs) {
  try { return normRel(relative(base, abs)) } catch { return '' }
}
