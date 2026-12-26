// 自更新安全网：副本清单 + 一致性比对 + 版本三态。
//
// 为什么要有这个文件（2026-12-23 真实事故复盘）：
//   profile 里三个本地插件是 file:./local-plugins/<包名> 依赖，pnpm 10 会**复制**目录内容到
//   node_modules/.pnpm/<包名>@<hash>/node_modules/<包名>（不是软链也不是硬链接）。
//   于是出现两个致命错觉：
//     1) 改完仓库源码、重启宿主 → 以为生效了，其实跑的还是复制那一刻的旧代码；
//     2) 面板版本戳读的是**磁盘** package.json → 磁盘一改成 0.1.33，界面立刻显示 0.1.33，
//        而内存里跑的是 0.1.30。看起来"升级成功了"，实际崩溃点全在旧代码里。
//   那晚的结论是：升级失败的根因不是硬编码路径，而是**没有任何办法判断到底生效没有**，
//   于是每次升级都是盲操作。
//
// 本模块只做三件事，都不写文件、不重启、不联网：
//   copyManifest()    —— 副本清单单一真源（sync 与检测共用，杜绝两处漂移）
//   compareTree()     —— 目录级比对（抓 missing / differ / absent）
//   compareManifest() —— 对每个已安装副本整体判定"有没有落后"
//   versionTriplet()  —— 磁盘 / 已安装副本 / 运行中 三态分开说，不许混为一谈

import { readdirSync, statSync, readFileSync, existsSync, realpathSync, lstatSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

/** Windows 下统一成正斜杠，便于比较与跨平台输出 */
function norm(p) {
  return String(p || '').split('\\').join('/').replace(/\/+$/, '')
}

/**
 * 仓库根：优先环境变量，再按本文件位置上溯。
 * 不写死盘符 —— 换机器/换目录都能用。
 */
export function repoRoot() {
  const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
  if (env && existsSync(env)) return norm(env)
  try {
    let here = decodeURIComponent(new URL('../', import.meta.url).pathname)
    if (here[0] === '/' && here[2] === ':') here = here.slice(1)
    here = norm(here).replace(/\/+$/, '')
    if (existsSync(here)) return here
  } catch { /* noop */ }
  return norm(process.cwd())
}

/**
 * 副本清单唯一真源。sync-plugin-copies.mjs 与本模块共用这一份。
 * 每条：[仓库内相对路径, .pnpm 目录名前缀, 副本内相对路径]
 *
 * ⚠️ 加新文件必须加到这里，否则改了不生效且**没有任何提示**——
 *    历史上 qqbot 的"改了没反应"事故，绝大多数都是这一条导致的。
 */
const MANIFEST = [
  // 根包入口
  ['entry.js', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/entry.js'],
  ['index.js', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/index.js'],
  ['cordis.patch.yml', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/cordis.patch.yml'],
  ['settings-host.js', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/settings-host.js'],
  ['package.json', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/package.json'],
  // 主程序与面板
  ['dist', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/dist'],
  ['client', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/client'],
  ['dshqqbot/.qqbot-extensions', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/dshqqbot/.qqbot-extensions'],
  // 配置表
  ['config/modules.json', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/config/modules.json'],
  ['config/models.registry.json', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/config/models.registry.json', true],
  ['config/storage.json', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/config/storage.json'],
  // 单实例守护：bootstrap 直接 import 副本里这一份
  ['scripts/dsh-instance-guard.mjs', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/dsh-instance-guard.mjs'],
  // 休眠决策链：逐个文件列出（不用目录通配），别把 90+ 开发脚本塞进安装副本
  ['scripts/sleep-choice.ps1', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/sleep-choice.ps1'],
  ['scripts/sleep-choice.cmd', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/sleep-choice.cmd'],
  ['scripts/sleep-2325.cmd', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/sleep-2325.cmd'],
  ['scripts/sleep-reminder.ps1', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/sleep-reminder.ps1'],
  ['scripts/install-schedule-tasks.ps1', 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/install-schedule-tasks.ps1'],
  // 两个子插件：整目录同步
  ['dsh-wechat-muu', 'dsh-wechat-muu@', 'dsh-wechat-muu', true],
  ['dsh-xtc-muu', 'dsh-xtc-muu@', 'dsh-xtc-muu'],
]

/** 返回副本清单（含已解析的 src 绝对路径）。 */
export function copyManifest(root) {
  const R = root || repoRoot()
  return MANIFEST.map(([relSrc, prefix, rel, optional]) => ({
    src: join(R, relSrc),
    prefix,
    rel,
    relSrc,
    ...(optional ? { optional: true } : {}),
  }))
}

function sha256File(p) {
  try { return createHash('sha256').update(readFileSync(p)).digest('hex') } catch { return null }
}

/**
 * 运行时状态文件：插件自己会不停改写它们（已读告警、分享记录、审计流水…）。
 * 这些**天然**和仓库不一致，纳入比对只会制造假警报 ——
 * 假警报多了人就再也不信这个检查，等于白做。
 * 只排除明确的状态/账本，不排除任何代码。
 */
const VOLATILE = [
  /(^|\/)data\/[^/]+\.json$/i,        // data 下的状态账本
  /(^|\/)\.state\//i,                  // .state 目录（审计/游标）
  /(^|\/)inbound\/\.state\//i,
  /\.log$/i,
  /(^|\/)\.cache\//i,
]
function isVolatile(rel) {
  return VOLATILE.some((re) => re.test(rel))
}

/** 递归列出目录下所有文件（相对路径，正斜杠）。 */
function walk(base, cur = '', out = []) {
  let ents
  try { ents = readdirSync(cur ? join(base, cur) : base, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    const rel = cur ? cur + '/' + e.name : e.name
    if (e.isDirectory()) walk(base, rel, out)
    else if (e.isFile()) out.push(rel)
  }
  return out
}

/**
 * 比对仓库侧 src 与副本侧 dst。
 * 刻意**不**用"大小相同就算一致"：编码修复、行尾修复这类改动常常大小接近甚至相同，
 * 必须逐文件哈希，否则正是"看着同步了其实没同步"。
 */
export function compareTree(srcPath, dstPath) {
  // srcAbsent / dstAbsent 必须分开：
  //   srcAbsent = 这份"仓库源码"根本不在（例如从 npm 装下来的包，包里没有源码树）
  //   dstAbsent = 副本没装这个文件（这才是真的"漏同步"）
  // 两者混成一个 absent，就会把"没法比较"谎报成"副本落后"。
  const r = { equal: true, missing: [], differ: [], extra: [], srcAbsent: false, dstAbsent: false, absent: false }
  let srcIsDir = false
  try { srcIsDir = statSync(srcPath).isDirectory() } catch { r.srcAbsent = true; r.absent = true; r.equal = false; return r }

  if (!srcIsDir) {
    if (!existsSync(dstPath)) { r.missing.push(basename(srcPath)); r.equal = false; return r }
    // 源是文件、目标却是目录（或反过来）：这是**结构冲突**，绝不能说"相等"。
    // 旧代码让 sha256File 读目录返回 null，再被 `a && b` 挡掉，于是判成一致 ——
    // 那会把"装错形状了"谎报成"同步好了"。
    let dstIsDir = false
    try { dstIsDir = statSync(dstPath).isDirectory() } catch { /* 读不到按冲突处理 */ }
    if (dstIsDir) { r.conflict = true; r.differ.push(basename(srcPath)); r.equal = false; return r }
    const a = sha256File(srcPath)
    const b = sha256File(dstPath)
    // 任一哈希读不到 = 无法证明相同，算落后（宁可多报一次同步，也不能假绿）
    if (!a || !b) { r.differ.push(basename(srcPath)); r.equal = false; return r }
    if (a !== b) { r.differ.push(basename(srcPath)); r.equal = false }
    return r
  }

  if (!existsSync(dstPath)) { r.dstAbsent = true; r.absent = true; r.equal = false; return r }
  const srcFiles = walk(srcPath)
  const dstFiles = walk(dstPath)
  const dstSet = new Set(dstFiles)
  // 副本里多出来、源码里没有的文件 = 清单外的残留代码。
  // **只报告，绝不自动删除**：可能是用户自己放的配置、也可能是本该保留的文件，
  // 让维护者核对后手动处理。旧代码声明了 extra 却从不填充，等于永远看不到残留。
  for (const rel of dstFiles) {
    if (isVolatile(rel)) continue
    if (!srcFiles.includes(rel)) {
      // 目标侧这个"文件"，在源侧同名位置其实是**目录** → 形状冲突，不是多余代码。
      // walk() 只收文件，源侧目录不进 srcFiles，所以它会被误判成 extra；
      // 而 extra 按设计不影响 equal —— 结果"源侧目录/目标侧文件"被判成已同步。2026-12-24 修。
      let srcDirAt = false
      try { srcDirAt = statSync(join(srcPath, rel)).isDirectory() } catch { srcDirAt = false }
      if (srcDirAt) { r.conflict = true; r.differ.push(rel); continue }
      r.extra.push(rel)
    }
  }
  for (const rel of srcFiles) {
    // 运行时状态文件天然两边不同，比了只会制造假警报
    if (isVolatile(rel)) continue
    if (!dstSet.has(rel)) { r.missing.push(rel); continue }
    const a = sha256File(join(srcPath, rel))
    const b = sha256File(join(dstPath, rel))
    // 读不到哈希不算"相同"：没法证明一致就是不一致（否则改坏了也看不出来）
    if (!a || !b || a !== b) r.differ.push(rel)
  }
  // extra 不影响 equal：多出来的东西不代表现有文件没同步好，但要让人看见
  if (r.missing.length || r.differ.length) r.equal = false
  return r
}

/**
 * 对每个已安装副本做整体判定。
 * roots: [{ root, pkgName }]，root 是 .../node_modules 那一层，pkgName 如 'dsh-qqbot-muu'
 */
export function compareManifest(manifest, roots) {
  const list = manifest || copyManifest()
  const out = { synced: true, syncedKnown: true, stale: [], noSource: [], orphans: [], checked: 0, roots: (roots || []).length, why: '' }

  if (!out.roots) {
    out.synced = false
    out.syncedKnown = false
    out.why = '没有找到任何已安装副本（插件还没装进去，或 profile 路径不对）'
    return out
  }

  for (const { root, pkgName, linked, profileName } of roots) {
    for (const item of list) {
      // 只比该副本声称负责的包。
      // 注意：rel 本身就以包名开头（'dsh-qqbot-muu/dist'），root 是 node_modules 那一层，
      // 所以目标 = root/rel，**不能再拼一次 pkgName**（拼了会落进 root/pkg/pkg/… 的假路径，
      // 于是明明同步好了也永远判成落后）。
      // 整个包作为一条（rel === 'dsh-wechat-muu'）的条目也必须命中，
      // 否则子插件永远 checked=0 —— 2026-12-24 修。
      const relLc = String(item.rel).toLowerCase()
      const pkgLc = pkgName.toLowerCase()
      if (relLc !== pkgLc && !relLc.startsWith(pkgLc + '/')) continue
      const dst = join(root, item.rel)
      const c = compareTree(item.src, dst)
      // 仓库侧源码根本不在 → 没法比较。这**不是**副本落后，
      // 从 npm 装下来的包就没有源码树，谎报落后会让人去跑同步白白折腾。
      if (c.srcAbsent) { out.noSource.push({ rel: item.rel, src: item.src, pkgName }); continue }
      // 没人指向的残留副本不参与判定：同步它不影响运行，
      // 报成"落后"只会让人以为必须再跑一遍同步。
      if (linked === false && !c.equal) {
        out.orphans.push({ rel: item.rel, dst, profileName })
        continue
      }
      out.checked += 1
      if (!c.equal) {
        out.stale.push({
          rel: item.rel,
          src: item.src,
          dst,
          pkgName,
          profileName,
          missing: c.missing,
          differ: c.differ,
          absent: c.dstAbsent,
        })
      }
    }
  }
  // 一项没比成 = 什么都证明不了，**不许**说"已同步"。
  // 旧行为是 checked=0 也 synced=true（例如子插件 rel 前缀没命中），
  // 等于把"没检查"谎报成"检查通过"，正是要避免的假绿。
  // ★ synced 只表示"确认已同步"，checked=0 时**永远** false，不放宽。
  //   要区分「确实落后」和「没东西可查」看另外两个字段：
  //     stale.length === 0  ⇒ 没有落后项（noSource / orphans 都不算落后）
  //     syncedKnown === false ⇒ 本轮没有得出"确认同步"的结论
  //   2026-12-24：8a/9b 原来断言 synced===true，与本条防假绿要求正面打架；
  //   已改成断言 stale.length===0（那才是它们真正要守的东西）。
  if (out.checked === 0) {
    out.synced = false
    out.syncedKnown = false
    out.why = out.noSource.length
      ? '仓库侧源码不完整，没有一项可比对（不代表副本落后，也不代表已同步）'
      : out.orphans.length
        ? '没有可比对的副本项（只有没人指向的残留副本，不代表落后）'
        : '清单里没有任何一项能对上这个副本，无法判定是否同步'
    return out
  }
  out.synced = out.stale.length === 0
  out.syncedKnown = out.synced && out.noSource.length === 0
  if (!out.synced) out.why = '有副本落后'
  else if (out.noSource.length) out.why = '仓库侧源码不完整，以下项无法比较（不代表副本落后）'
  return out
}

/**
 * DSH 家目录候选（按可能性排序），**不写死某一种发行版**。
 *
 * 为什么需要这个：DSH 有 Desktop / CLI 等不同发行版，家目录位置不同 ——
 *   Desktop: %APPDATA%/dsh-desktop/harness      （plugins 在它下面的 profiles/）
 *   CLI:     $DSH_HOME  或  ~/.dsh
 * 老代码里直接写死 'dsh-desktop'，换一个发行版整个检测就找不到副本，
 * 然后"没有副本"又被误读成"没问题"——这正是要避免的。
 */
export function dshHomeCandidates() {
  const out = []
  const push = (p) => {
    const v = norm(String(p || '').trim())
    if (v && !out.includes(v)) out.push(v)
  }
  push(process.env.DSH_HOME)
  const roaming = process.env.APPDATA || (process.env.USERPROFILE ? join(process.env.USERPROFILE, 'AppData', 'Roaming') : '')
  if (roaming) push(join(roaming, 'dsh-desktop', 'harness'))
  try { push(join(homedir(), '.dsh')) } catch { /* noop */ }
  return out
}

/** 真正存在的那些 DSH 家目录 */
export function dshHomes() {
  return dshHomeCandidates().filter((p) => existsSync(p))
}

/**
 * 这个副本是否被 profile 里的 junction 指向（= 真的会被加载）。
 * pnpm 的实际解析目标是 node_modules/<pkg> 这个入口；
 * 它若是 junction 指向 .pnpm 某份，那份就是活的，其余同前缀目录是历史残留。
 */
function isLinkedCopy(PROF, pkgName, rootDir) {
  try {
    const entry = join(PROF, 'node_modules', pkgName)
    if (!existsSync(entry)) return false
    const entryNorm = norm(entry).toLowerCase()
    const candNorm = norm(join(rootDir, pkgName)).toLowerCase()
    // 同一个路径（root 就是 node_modules）时不能靠 realpath 比较——那恒等。
    // 这时直接看它本身是不是 junction/软链：
    //   是链接 → pnpm 把它挂在 .pnpm 某份上，那份是活的
    //   是真目录 → 没人指向它，是历史残留
    if (entryNorm === candNorm) {
      const st = lstatSync(entry)
      // 这个 root **就是** profile 的 node_modules，路径本身就是运行时解析入口：
      //   · symlink（local-plugins 方式安装）→ 当然在跑；
      //   · 实体目录（npm/tarball 直装、或手工拷进去）→ **同样在跑**。
      // 旧代码只认 symlink，把直装的实体目录误判成"无人引用残留"，
      // 于是 compareManifest 把它扔进 orphans 不参与判定 —— 真装着的包永远显示"已同步"。
      // 2026-12-24 修：入口位置存在即算 live。
      if (st.isSymbolicLink() || st.isDirectory()) return true
      return false
    }
    const real = norm(realpathSync(entry)).toLowerCase()
    const cand = norm(realpathSync(join(rootDir, pkgName))).toLowerCase()
    return real === cand
  } catch { return false }
}

/**
 * 这个 profile 的依赖是否直接指向**仓库目录**（而不是 node_modules 里的副本）。
 * 指向仓库时，pnpm 不会解析 node_modules/<pkg> 那群真目录，留着的是历史残留。
 */
function profileDependsOnRepo(PROF, pkgName, repo) {
  try {
    const pkg = JSON.parse(readFileSync(join(PROF, 'package.json'), 'utf8'))
    const spec = String(
      (pkg.dependencies && pkg.dependencies[pkgName])
      || (pkg.devDependencies && pkg.devDependencies[pkgName])
      || ''
    )
    if (!/^file:/i.test(spec)) return false
    const target = spec.slice(5).trim()
    const abs = /^[A-Za-z]:[\\/]/.test(target) ? target : join(PROF, target)
    let real = abs
    try { real = realpathSync(abs) } catch { /* 目录不在就用字面量 */ }
    return norm(real).toLowerCase() === repo
  } catch { return false }
}

/**
 * 找出所有已安装本插件/子插件的副本。
 * 返回 [{ root, pkgName, profile, profileName }]，root 是 node_modules 那一层。
 *
 * 会跨所有 profile 扫描，并按 **realpath 去重**：
 * profile 的 node_modules/<pkg> 常常是 junction，指向某个 .pnpm 目录；
 * 只用字符串去重会把同一份物理目录算两次，计数虚高、结论也跟着虚。
 */
export function installedRoots(manifest, repoRootPath, onlyPkg) {
  const list = manifest || copyManifest()
  const repo = norm(repoRootPath || repoRoot()).toLowerCase()
  // 默认返回**清单里全部包**的副本；onlyPkg 传了才收窄成单个包。
  //
  // 2026-12-24 行为变更（原默认只看 list[0] 主包）：
  //   旧默认让 dsh-wechat-muu / dsh-xtc-muu 的副本**从来没被发现过** ——
  //   sync-plugin-copies.mjs、selfupdate-status.mjs、flows.mjs 都不带 onlyPkg，
  //   结果两个正在运行的子插件（本机各 4 个副本）永远不在自更新检查范围内。
  //   旧注释担心"拿主包清单去比子插件会得到无意义落后"，但 compareManifest 已按
  //   pkgName 过滤（且 2026-12-24 修好了 `rel === pkgName` 整包条目的前缀匹配），
  //   所以这个担心已不成立；漏检才是真风险。
  const allPkgs = [...new Set(list.map((x) => x.prefix.replace(/@$/, '').toLowerCase()))]
  const wantPkgs = onlyPkg ? [String(onlyPkg).toLowerCase()] : allPkgs
  const prefixes = [...new Set(list.map((x) => x.prefix))]
    .filter((p) => wantPkgs.includes(p.replace(/@$/, '').toLowerCase()))
  const seen = new Set()
  const out = []
  const add = (r, pkgName, PROF, name, home) => {
    const pkgDir = join(r, pkgName)
    if (!existsSync(pkgDir)) return
    let real = null
    try { real = realpathSync(pkgDir) } catch { real = pkgDir }
    const realKey = norm(real).toLowerCase()
    if (realKey === repo) return          // 指向仓库自己 = 不是副本
    // 去重键带上包名：同一个物理目录不会同时是两个包，但不同包各自的 junction
    // 有可能归一到同一处（尤其 local-plugins 互为链时）。只按路径去重会把后到的包整个吞掉，
    // 那又变回"某个包悄悄没被检查"。带上 pkgName 后，同一包同一目录仍只算一次。
    const key = pkgName.toLowerCase() + '|' + realKey
    if (seen.has(key)) return
    seen.add(key)
    // 孤儿残留判定：这个真目录副本**有没有被任何 junction/软链指向**。
    // 被指向 = 真在跑，必须同步；没人指 = 历史垃圾（pnpm 已不解析它），
    // 把它当"落后"报出来只会让人白跑同步。
    out.push({
      root: norm(r), pkgName, profile: norm(PROF), profileName: name, home: norm(home),
      linked: isLinkedCopy(PROF, pkgName, r),
    })
  }

  for (const home of dshHomes()) {
    let names = []
    try { names = readdirSync(join(home, 'profiles')) } catch { continue }
    for (const name of names) {
      const PROF = join(home, 'profiles', name)
      const PNPM = join(PROF, 'node_modules', '.pnpm')
      for (const prefix of prefixes) {
        const pkgName = prefix.replace(/@$/, '')
        // profile 里插件可能出现在两处：
        //   node_modules/<pkg>       —— pnpm 真副本，或指向 .pnpm 的 junction
        //   local-plugins/<pkg>      —— file: 依赖的源码位置，本机上是 junction 指向仓库
        for (const link of [join(PROF, 'node_modules', pkgName), join(PROF, 'local-plugins', pkgName)]) {
          add(dirname(link), pkgName, PROF, name, home)
        }
        if (existsSync(PNPM)) {
          try {
            for (const hit of readdirSync(PNPM).filter((x) => x.startsWith(prefix))) {
              add(join(PNPM, hit, 'node_modules'), pkgName, PROF, name, home)
            }
          } catch { /* noop */ }
        }
      }
    }
  }
  return out
}

/**
 * 版本三态。三个值都可能是空串（拿不到），空的**绝不当成一致**。
 *
 * summary 取值：
 *   running-current  运行中就是最新，什么都不用做
 *   copy-stale       仓库已改但副本没同步 → 重启也没用，必须先同步
 *   restart-needed   副本已同步但进程还在跑旧代码 → 必须重启
 *   not-installed    还没装进 profile
 *   unknown          信息不全，说不清（不许猜成"正常"）
 */
export function versionTriplet({ disk, installed, running } = {}) {
  const d = String(disk || '').trim()
  const i = String(installed || '').trim()
  const r = String(running || '').trim()

  const out = {
    disk: d,
    installed: i,
    running: r,
    inSync: false,
    needRestart: false,
    needSync: false,
    copyStale: false,
    runningStale: false,
    installedUnknown: !i,
    runningUnknown: !r,
    summary: 'unknown',
  }

  if (!d) { out.summary = 'unknown'; return out }
  if (!i) { out.summary = 'not-installed'; out.needSync = true; return out }

  out.copyStale = d !== i
  // 运行中是副本里那份代码加载出来的，所以拿副本版本跟它比才准；
  // 但副本若是"已同步"的，running 落后就说明进程没重启。
  out.runningStale = !!r && r !== i
  out.needSync = out.copyStale
  out.needRestart = !!r && !out.runningStale ? false : !!r && out.runningStale

  if (out.copyStale) {
    out.summary = 'copy-stale'
    out.inSync = false
  } else if (!r) {
    out.summary = 'restart-needed'   // 副本是最新的，但拿不到运行中版本 —— 当成需要重启更安全
    out.needRestart = true
    out.inSync = false
  } else if (out.runningStale) {
    out.summary = 'restart-needed'
    out.inSync = false
  } else {
    out.summary = 'running-current'
    out.inSync = true
    out.needRestart = false
  }
  return out
}

/** 从某份 package.json 读 version（读不到返回空串，不抛）。 */
export function readVersionAt(pkgJsonPath) {
  try {
    const j = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    return String(j?.version || '').trim()
  } catch { return '' }
}

/** 本模块被 CLI 直接跑时给个人话结论。 */
export function describeVersionState(v) {
  switch (v.summary) {
    case 'running-current': return `运行中 ${v.running}，已是最新`
    case 'copy-stale': return `仓库已是 ${v.disk}，但安装副本还停在 ${v.installed} —— 重启也没用，要先同步副本`
    case 'restart-needed': return `副本已是 ${v.installed}，但进程还在跑 ${v.running || '未知版本'} —— 需要重启 DSH`
    case 'not-installed': return `仓库版本 ${v.disk}，但还没装进任何 profile`
    default: return '版本状态无法确认（缺信息，不要当成正常）'
  }
}
