import { existsSync as __existsSync } from 'node:fs'
const __repoRoot = (() => {
  let cached = ''
  const norm = (p) => String(p || '').split(String.fromCharCode(92)).join('/')
  return () => {
    if (cached) return cached
    const cands = []
    const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
    if (env) cands.push(norm(env))
    try {
      let here = decodeURIComponent(new URL('.', import.meta.url).pathname)
      if (here[0] === '/' && here[2] === ':') here = here.slice(1)
      here = norm(here).replace(/\/+$/, '')
      let d = here
      for (let i = 0; i < 6; i += 1) {
        if (!d) break
        cands.push(d)
        const k = d.lastIndexOf('/')
        d = k > 0 ? d.slice(0, k) : ''
      }
    } catch { /* noop */ }
    try { cands.push(norm(process.cwd())) } catch { /* noop */ }
    for (const c of cands) {
      try {
        if (c && (__existsSync(c + '/qqbot-mod/muu-shared.mjs') || __existsSync(c + '/dshqqbot'))) { cached = c; return cached }
      } catch { /* noop */ }
    }
    cached = norm(cands.find(Boolean) || '.')
    return cached
  }
})()
// 把仓库里改过的插件源码同步到 DSH 真正加载的 pnpm 安装副本。
//
// 为什么需要：profile 里三个本地插件是 file:./local-plugins/<包名> 依赖，
// pnpm 10 会**复制**目录内容到 node_modules/.pnpm/<包名>@<hash>/node_modules/<包名>
// （不是软链，也不是硬链接），所以改仓库（本脚本所在目录的上一级）下的源码不会影响
// 正在跑的那一份，重启宿主也白重启。改完源码后跑一次本脚本，再重启 DSH。
//
// 用法（在仓库根目录执行；换成你的 node 路径即可，不要写死盘符）：
//   node scripts/sync-plugin-copies.mjs
// 注意：目标目录在 AppData 下，DSH 沙箱默认写不了，需要在放开权限的终端里跑
//       （或在 DSH 里用 danger-full-access 执行）。
//
// 2026-11-14 起：profile 依赖改成相对路径 + local-plugins 软链，
// 见 scripts/dsh-profile-links.mjs 的头注释（那次绝对路径 file: 直接触发过安全模式）。

import { readdirSync, cpSync, existsSync, statSync, lstatSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { copyManifest, compareManifest, compareTree, versionTriplet, readVersionAt, describeVersionState, installedRoots } from './selfupdate-lib.mjs'

const profileArg = process.argv.indexOf('--profile')
const EXPLICIT_PROF = profileArg >= 0 && process.argv[profileArg + 1]
  ? process.argv[profileArg + 1]
  : ''

/**
 * 2026-12-01：DSH 0.14 起默认 profile 从 `web` 换成了 `desktop`（升级后依然保留旧 web 目录）。
 * 以前这里写死 profiles/web → 同步全打到旧副本，实际运行的 desktop 副本还是旧代码。
 *
 * 2026-12-24：不再自己猜 profile 目录（原来写死 %APPDATA%/dsh-desktop/harness）。
 *   副本发现统一交给 selfupdate-lib.installedRoots()：DSH_HOME / ~/.dsh / dsh-desktop 都认，
 *   还能把"没人指向的残留副本"排除掉。--profile 只作为额外过滤。
 */
function targetRoots(pairs) {
  const mf = pairs.map(([src, prefix, rel]) => ({ src, prefix, rel }))
  const roots = installedRoots(mf)
  if (!EXPLICIT_PROF) return roots
  const want = EXPLICIT_PROF.toLowerCase()
  return roots.filter((r) => r.profileName.toLowerCase() === want)
}

/**
 * 副本清单唯一真源在 scripts/selfupdate-lib.mjs。
 * sync（写）和 --check（只读比对）共用同一份，杜绝两处各自维护后漂移。
 * 这里只是把 {src, prefix, rel} 补成三元组，保持原有消费代码不变。
 */
const _manifest = copyManifest(__repoRoot())
const PAIRS = _manifest.map((x) => [x.src, x.prefix, x.rel])
const OPTIONAL_SRC = new Set(_manifest.filter((x) => x.optional).map((x) => x.src))


let bad = 0

// ─────────────────────────────────────────────────────────────
// --check：只比对，绝不写盘。
//   升级前后各跑一次，就能确定"到底生效没有"——这正是过去最缺的一环：
//   改完源码只能靠重启试运气，失败了也不知道是没同步还是没重启。
//   退出码：0=完全一致  1=有副本落后（该同步）  2=环境有问题（找不到副本）
// ─────────────────────────────────────────────────────────────
const CHECK_ONLY = process.argv.includes('--check')
if (CHECK_ONLY) {
  const jsonOut = process.argv.includes('--json')
  // 副本发现统一走 selfupdate-lib.installedRoots()：
  //   不写死 dsh-desktop（DSH_HOME / ~/.dsh 也算），带 linked 标记好把
  //   没人指向的残留副本排除在"落后"之外——否则 --check 会比 status 更红，
  //   两边结论打架，人只会挑好看的那个信。
  const roots = targetRoots(PAIRS)
  const one = compareManifest(PAIRS.map(([src, prefix, rel]) => ({ src, prefix, rel })), roots)
  const all = [{
    profile: [...new Set(roots.filter((r) => r.linked !== false).map((r) => r.profileName))].join(', ') || '(无)',
    ...one,
  }]
  const totalStale = one.stale.length
  const totalRoots = roots.filter((r) => r.linked !== false).length

  if (jsonOut) {
    console.log(JSON.stringify({ ok: totalStale === 0 && totalRoots > 0, roots: totalRoots, stale: totalStale, profiles: all }, null, 1))
  } else {
    for (const x of all) {
      console.log(`\n── profile: ${x.profile}`)
      if (!x.roots) { console.log('  ✗ 没有找到已安装副本'); continue }
      if (x.noSource && x.noSource.length) {
        console.log(`  ⚠ 有 ${x.noSource.length} 项仓库侧源码不存在，无法比较（这不代表副本落后）`)
        for (const s of x.noSource.slice(0, 5)) console.log(`     · ${s.rel}`)
      }
      if (!x.stale.length) { console.log(`  ✓ 可比较的部分全部一致（${x.checked} 项 / ${x.roots} 个副本）`); continue }
      console.log(`  ✗ 有 ${x.stale.length} 项落后：`)
      for (const s of x.stale.slice(0, 40)) {
        const why = s.absent ? '整个目录不存在'
          : [s.missing.length ? `缺 ${s.missing.length} 个文件` : '', s.differ.length ? `${s.differ.length} 个内容不同` : ''].filter(Boolean).join('，')
        console.log(`     - ${s.rel}  (${why})`)
        for (const f of [...s.missing.slice(0, 3), ...s.differ.slice(0, 3)]) console.log(`         · ${f}`)
      }
      if (x.stale.length > 40) console.log(`     …… 还有 ${x.stale.length - 40} 项`)
    }
    // 三种结论要分开说：找不到副本是**环境**问题（同步也无从下手），
    // 不是"副本落后"（那才要跑同步）。混成一句会让人白跑一遍同步还是那样。
    console.log(totalRoots === 0
      ? '\n结论：没找到任何已安装副本（环境问题，不是副本落后）。先确认插件已装进 DSH profile，或检查 --profile 名称。'
      : (totalStale === 0
        ? '\n结论：副本与仓库一致。'
        : '\n结论：副本落后，需要跑一次 node scripts/sync-plugin-copies.mjs（不带 --check）再重启 DSH。'))
  }
  process.exitCode = (totalRoots === 0) ? 2 : (totalStale ? 1 : 0)
  // 只读模式到此结束，绝不继续往下走写盘逻辑
} else {

// 写同步：目标集合与 --check 完全同源（installedRoots），
// 不写死 dsh-desktop，也不去写没人指向的残留副本（写它不影响运行，还白耗时间）。
// 唯一差别：--check 跳过残留，这里只同步 linked !== false 的。
const writeRoots = targetRoots(PAIRS)
  .filter((r) => r.linked !== false)
if (!writeRoots.length) {
  console.error('✗ 没有找到任何已安装副本，先确认插件装进了 DSH profile')
  console.error('  自检：node scripts/selfupdate-status.mjs')
  process.exitCode = 2
} else {
  const byProfile = new Map()
  for (const r of writeRoots) {
    if (!byProfile.has(r.profile)) byProfile.set(r.profile, [])
    byProfile.get(r.profile).push(r)
  }
  for (const [PROF, roots] of byProfile) {
    console.log(`\n── profile: ${PROF}（${roots.length} 个副本）`)
    for (const [src, prefix] of PAIRS) {
      if (!existsSync(src)) {
        if (OPTIONAL_SRC.has(src)) continue
        console.log(`✗ 源不存在：${src}`); bad += 1; continue
      }
      // 该根负责哪些包，由 rel 的包名决定（清单里同时含子插件）
      const pkgName = String(prefix).replace(/@$/, '')
      const mine = roots.filter((r) => r.pkgName.toLowerCase() === pkgName.toLowerCase())
      if (!mine.length) continue
      for (const r of mine) {
        const rel = PAIRS.find(([s, p]) => s === src && p === prefix)?.[2]
        let dst = rel ? join(r.root, rel) : join(r.root, basename(src))
        // dst 可能是 pnpm 的 junction（node_modules/<pkg> 常是）。
        // 直接 cpSync 到 junction 会报 "Cannot overwrite non-directory ... with directory"：
        // Node 在内部把 junction 当"非目录条目"拒绝覆盖。而写进 junction 的真实目录
        // 效果完全一样（junction 本身就是那个目录的别名），所以先解析真实路径。2026-12-24 修。
        if (rel) {
          try { if (lstatSync(dst).isSymbolicLink()) dst = realpathSync(dst) } catch { /* 不存在就保持原样 */ }
        }
        try {
          if (statSync(src).isDirectory()) {
            if (!existsSync(dst)) mkdirSync(dst, { recursive: true })
            cpSync(src, dst, { recursive: true, force: true })
          } else {
            // 2026-11-28：新增的 config/modules.json 在副本里还没有父目录（旧副本不会自动出现），
            //   这里补建父目录再拷，避免"第一次同步必失败"。
            mkdirSync(join(dst, '..'), { recursive: true })
            cpSync(src, dst, { force: true })
          }
          console.log(`✓ 已同步 ${rel || basename(src)} -> ${r.root}`)
        } catch (e) {
          console.log(`✗ 同步失败 ${rel || basename(src)}：${e?.message ?? e}`)
          bad += 1
        }
      }
    }
    // 2026-11-30：给每个副本写一份「真实仓库根」指针。
    //   副本里既没有 .models 也没有 services/，host 无论怎么猜都会落到副本自己身上，
    //   于是读到副本那份被旧进程写空的注册表 → 面板只剩 1 个模型。
    //   host 里 resolveModelsRoot()/resolveServiceRoot()/data-root 会优先读这个文件并校验有效性。
    try {
      let n = 0
      for (const r of roots) {
        if (r.pkgName.toLowerCase() !== 'dsh-qqbot-muu') continue
        const cfgDir = join(r.root, r.pkgName, 'config')
        mkdirSync(cfgDir, { recursive: true })
        writeFileSync(join(cfgDir, 'repo-root.json'),
          JSON.stringify({ root: __repoRoot(), updated: new Date().toISOString() }, null, 1), 'utf8')
        n += 1
      }
      console.log(`✓ 已写仓库根指针（${n} 个副本 → ${__repoRoot()}）`)
    } catch (e) {
      console.log(`✗ 写仓库根指针失败：${e?.message ?? e}`)
      bad += 1
    }
  }
  console.log(bad ? `\n完成，但有 ${bad} 项失败。` : '\n全部同步完成，重启 DSH 后生效。')
  process.exitCode = bad ? 1 : 0
}

}   // ← 结束 --check 的 if/else 分支
