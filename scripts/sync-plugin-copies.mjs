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
// 把 F:\qqbot 里改过的插件源码同步到 DSH 真正加载的 pnpm 安装副本。
//
// 为什么需要：profile 里三个本地插件是 file:./local-plugins/<包名> 依赖，
// pnpm 10 会**复制**目录内容到 node_modules/.pnpm/<包名>@<hash>/node_modules/<包名>
// （不是软链，也不是硬链接），所以改 F:\qqbot 下的源码不会影响正在跑的那一份，
// 重启宿主也白重启。改完源码后跑一次本脚本，再重启 DSH。
//
// 用法：
//   F:\nodejs\node.exe F:\qqbot\scripts\sync-plugin-copies.mjs
// 注意：目标目录在 AppData 下，DSH 沙箱默认写不了，需要在放开权限的终端里跑
//       （或在 DSH 里用 danger-full-access 执行）。
//
// 2026-11-14 起：profile 依赖改成相对路径 + local-plugins 软链，
// 见 scripts/dsh-profile-links.mjs 的头注释（那次绝对路径 file: 直接触发过安全模式）。

import { readdirSync, cpSync, existsSync, statSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'

const profileArg = process.argv.indexOf('--profile')
const EXPLICIT_PROF = profileArg >= 0 && process.argv[profileArg + 1]
  ? process.argv[profileArg + 1]
  : ''
const HARNESS = join(process.env.APPDATA ?? '', 'dsh-desktop', 'harness')
const PROFILES_ROOT = join(HARNESS, 'profiles')

/**
 * 2026-12-01：DSH 0.14 起默认 profile 从 `web` 换成了 `desktop`（升级后依然保留旧 web 目录）。
 * 以前这里写死 profiles/web → 同步全打到旧副本，实际运行的 desktop 副本还是旧代码，
 * 表现出来就是「升级后插件功能缺失 / 新功能不生效」。
 * 现在：显式 --profile 优先；否则把**所有装了 dsh-qqbot-muu 的 profile** 都同步一遍（desktop/web/…）。
 */
function profileDirs() {
  if (EXPLICIT_PROF) return [join(PROFILES_ROOT, EXPLICIT_PROF)]
  const out = []
  try {
    for (const name of readdirSync(PROFILES_ROOT)) {
      const p = join(PROFILES_ROOT, name)
      const pnpm = join(p, 'node_modules', '.pnpm')
      if (!existsSync(pnpm)) continue
      const has = readdirSync(pnpm).some((x) => x.startsWith('dsh-qqbot-muu@'))
      if (has) out.push(p)
    }
  } catch { /* 没有 profiles 就退回旧路径 */ }
  if (!out.length) out.push(join(PROFILES_ROOT, 'web'))
  return out
}

/** [源路径, .pnpm 目录名前缀, 副本内相对路径(文件可省略，默认同名)] */
const PAIRS = [
  // 根包 dsh-qqbot-muu（F:\qqbot 自身）
  [__repoRoot() + "/entry.js", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/entry.js'],
  [__repoRoot() + "/index.js", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/index.js'],
  [__repoRoot() + "/cordis.patch.yml", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/cordis.patch.yml'],
  [__repoRoot() + "/dshqqbot/.qqbot-extensions", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/dshqqbot/.qqbot-extensions'],
  // 2026-11-13：dist/（调度器、任务管理、事件评估）和设置面板也是拷贝加载的，改完必须一起同步
  [__repoRoot() + "/dist", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/dist'],
  [__repoRoot() + "/client", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/client'],
  [__repoRoot() + "/settings-host.js", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/settings-host.js'],
  // 模块注册表（2026-11-28）：host 的 /modules 路由读它；副本里没有会自动回落到内置兜底清单
  [__repoRoot() + "/config/modules.json", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/config/modules.json'],
  // 模型注册表（2026-11-29）：之前漏了这一份 —— 副本里的那份被一次空扫描写成了 1507 字节，
  //   host 读副本时"一个模型都没有"，设置页只能看到 ollama 现查的 8b / 0.5b（主人反馈的那个 bug）。
  [__repoRoot() + "/config/models.registry.json", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/config/models.registry.json'],
  // 存储分区表（2026-11-30）：过程性文件（截图/OCR/转码/临时）的唯一目录地图，随包一起走
  [__repoRoot() + "/config/storage.json", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/config/storage.json'],
  // 单实例守护（2026-12-12）：bootstrap 用 QQBOT_ROOT 直接 import 这个脚本，而它就是副本自己 ——
  //   不同步的话副本里永远停在 12-01 之前的旧版（模块顶层调 __repoRoot() 直接抛错），
  //   启动日志一直刷「单实例守护失败：__repoRoot is not defined」，残留 DSH 进程没人清（会双回复）。
  [__repoRoot() + "/scripts/dsh-instance-guard.mjs", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/scripts/dsh-instance-guard.mjs'],
  // 包元数据（2026-12-04）：副本里的 package.json 是 pnpm 装那一刻拷的，不同步就永远停在旧版本号
  //   （0.1.22 重启后副本还显示 0.1.18，判断"到底跑的是哪版"全靠猜）
  [__repoRoot() + "/package.json", 'dsh-qqbot-muu@', 'dsh-qqbot-muu/package.json'],
  // 两个子插件：整目录同步（2026-11-14 补上 dsh-xtc-muu，之前漏了，改小天才通道不生效）
  [__repoRoot() + "/dsh-wechat-muu", 'dsh-wechat-muu@', 'dsh-wechat-muu'],
  [__repoRoot() + "/dsh-xtc-muu", 'dsh-xtc-muu@', 'dsh-xtc-muu'],
]

/**
 * 2026-12-01：desktop profile 的 `node_modules/dsh-qqbot-muu` 是个 Junction，实际指向
 *   web/.pnpm/... 那份副本。只同步本 profile 的 .pnpm 会出现「同步成功但运行没变」。
 * 所以优先按软链真实指向定位目标；拿不到再退回 .pnpm 目录。
 */
function packageTargets(PROF, prefix) {
  const out = []
  if (prefix === 'dsh-qqbot-muu@') {
    const link = join(PROF, 'node_modules', 'dsh-qqbot-muu')
    try {
      const real = realpathSync(link)
      out.push(dirname(real))
    } catch { /* 不是软链/不存在 */ }
  }
  const pnpm = join(PROF, 'node_modules', '.pnpm')
  if (existsSync(pnpm)) {
    for (const hit of readdirSync(pnpm).filter((x) => x.startsWith(prefix))) {
      out.push(join(pnpm, hit, 'node_modules'))
    }
  }
  // 去重：desktop 的 node_modules 入口可能是指向 web/.pnpm 的 Junction，
  // 但 desktop 自己的 .pnpm 还有一份旧副本（2026-12-14 实测 0.1.18），
  // 只按 realpath 同步会漏掉它 → 重启后仍跑旧代码。两份都同步才稳。
  return [...new Set(out.map((p) => p.replace(/\\/g, '/')))]
}

let bad = 0
const profiles = profileDirs()
for (const PROF of profiles) {
  const PNPM = join(PROF, 'node_modules', '.pnpm')
  console.log(`\n── profile: ${PROF}`)
  if (!existsSync(PNPM)) {
    console.error(`✗ 没有找到 pnpm 安装目录：${PNPM}`)
    console.error('  profile 还没装好？先跑：node scripts/dsh-profile-preflight.mjs --repair --install')
    bad += 1
    continue
  }
  for (const [src, prefix, rel] of PAIRS) {
    if (!existsSync(src)) { console.log(`✗ 源不存在：${src}`); bad += 1; continue }
    const targets = packageTargets(PROF, prefix)
    if (!targets.length) { console.log(`✗ 没找到安装副本：${prefix}`); bad += 1; continue }
    for (const root of targets) {
      const dst = rel ? join(root, rel) : join(root, basename(src))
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
        console.log(`✓ 已同步 ${rel || basename(src)} -> ${root}`)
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
    const hits = readdirSync(PNPM).filter((x) => x.startsWith('dsh-qqbot-muu@'))
    for (const hit of hits) {
      const cfgDir = join(PNPM, hit, 'node_modules', 'dsh-qqbot-muu', 'config')
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(join(cfgDir, 'repo-root.json'),
        JSON.stringify({ root: __repoRoot(), updated: new Date().toISOString() }, null, 1), 'utf8')
    }
    console.log(`✓ 已写仓库根指针（${hits.length} 个副本 → ${__repoRoot()}）`)
  } catch (e) {
    console.log(`✗ 写仓库根指针失败：${e?.message ?? e}`)
    bad += 1
  }
}

console.log(bad ? `\n完成，但有 ${bad} 项失败。` : '\n全部同步完成，重启 DSH 后生效。')
process.exitCode = bad ? 1 : 0
