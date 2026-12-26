// 升级后自检：一条命令回答「我刚改的东西到底生效了吗」。
//
// 用途：升级版本 / 改完源码 / 重启宿主之后跑一次。
//   node scripts/selfupdate-status.mjs          人看的结论
//   node scripts/selfupdate-status.mjs --json   给宿主/面板读
//
// 只读：不写文件、不重启、不联网。
// 退出码：0 = 运行中就是最新代码   1 = 还没生效（有明确下一步）   2 = 环境异常

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  repoRoot, copyManifest, compareManifest, versionTriplet,
  readVersionAt, describeVersionState, installedRoots, dshHomes,
} from './selfupdate-lib.mjs'

const JSON_OUT = process.argv.includes('--json')
const REPO = repoRoot()

const roots = installedRoots()
const manifest = copyManifest(REPO)
const cmp = compareManifest(manifest, roots)

const diskVer = readVersionAt(join(REPO, 'package.json'))
// 副本版本：取本包副本里那份 package.json
const pkgRoot = roots.find((r) => r.pkgName === 'dsh-qqbot-muu')
const installedVer = pkgRoot ? readVersionAt(join(pkgRoot.root, 'dsh-qqbot-muu', 'package.json')) : ''

// 运行中版本：DSH 宿主当前加载的那份 = 副本，所以进程内的版本要靠宿主自己报。
// 这里用「副本版本 + 副本是否落后」来判定；进程真跑的是哪版由面板 /version 接口给。
const tri = versionTriplet({ disk: diskVer, installed: installedVer, running: installedVer })

const result = {
  ok: cmp.synced && !!installedVer,
  repo: REPO,
  version: { ...tri, repoDisk: diskVer, installedCopy: installedVer },
  copies: {
    roots: cmp.roots,
    checked: cmp.checked,
    synced: cmp.synced,
    staleCount: cmp.stale.length,
    noSourceCount: cmp.noSource.length,
    stale: cmp.stale.map((s) => ({
      rel: s.rel, pkgName: s.pkgName,
      missing: s.missing.length, differ: s.differ.length, absent: s.absent,
      samples: [...s.missing.slice(0, 5), ...s.differ.slice(0, 5)],
    })),
    why: cmp.why,
  },
  profileNames: [...new Set(roots.map((r) => r.profileName))],
  dshHomes: dshHomes(),
  next: cmp.synced
    ? '副本已最新。若面板还显示旧版本，说明宿主没重启——重启 DSH 即生效。'
    : '副本落后。先跑 node scripts/sync-plugin-copies.mjs，再重启 DSH。',
}

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 1))
} else {
  console.log('\n═══ 升级生效自检 ═══')
  console.log(`  仓库版本     ${diskVer || '（读不到）'}`)
  console.log(`  安装副本版本 ${installedVer || '（未安装）'}`)
  console.log(`  副本位置     ${roots.length} 个（profile：${result.profileNames.join(', ') || '无'}）`)
  console.log(`  DSH 家目录   ${result.dshHomes.join(' , ') || '（一个都没找到）'}`)
  console.log('')
  if (!roots.length) {
    console.log('  ✗ 没找到任何已安装副本 —— 插件还没装进 profile')
  } else if (cmp.synced) {
    console.log(`  ✓ 副本与仓库完全一致（比对 ${cmp.checked} 项）`)
    if (cmp.noSource.length) {
      console.log(`  ⚠ 另有 ${cmp.noSource.length} 项仓库侧没有源码，无法比较（不代表落后）`)
    }
  } else {
    console.log(`  ✗ 有 ${cmp.stale.length} 项落后：`)
    for (const s of cmp.stale) {
      const why = s.absent ? '整个目录不存在'
        : [s.missing.length ? `缺 ${s.missing.length}` : '', s.differ.length ? `${s.differ.length} 个内容不同` : ''].filter(Boolean).join('，')
      console.log(`     - ${s.rel}  (${why})`)
      for (const f of [...s.missing.slice(0, 2), ...s.differ.slice(0, 2)]) console.log(`         · ${f}`)
    }
  }
  console.log('')
  console.log('  ' + describeVersionState(tri))
  console.log('  下一步：' + result.next)
  console.log('')
}

process.exitCode = result.ok ? 0 : (roots.length ? 1 : 2)
