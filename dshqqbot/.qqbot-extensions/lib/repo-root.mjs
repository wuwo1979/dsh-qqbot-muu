/**
 * repo-root.mjs — 「仓库根在哪」这个问题的**唯一答案**
 *
 * 为什么要有这个文件（2026-12-21 P2）：
 *   同一段 `__repoRoot` 检测逻辑原本被复制粘贴进了 39 个 .mjs（tools/、lib/、hooks/、
 *   inbound/、outbound/ 各一份），40 份一模一样的代码。这不是"风格问题"，是**修不动的风险**：
 *     · 想加一个环境变量别名 → 要改 39 个文件，漏一个就有一处行为不同；
 *     · 想修一个探测顺序的 bug → 同上，而且改完没有任何东西能保证 39 处都一致；
 *     · 新模块照抄一份，于是第 40 份诞生，代码里出现"这里为什么和别处不一样"的死角。
 *   现在只有一份，测试也只需要验这一份（scripts/selftest-draw-krea2.mjs 里的路径解析用例）。
 *
 * 探测顺序（先到先得）：
 *   ① QQBOT_ROOT / QQBOT_REPO_ROOT 环境变量 —— 显式指定最高优先，部署脚本与测试靠它
 *   ② 从本文件位置往上找，最多 6 层 —— 谁 import 它都一样，因为是**本模块自己的位置**，
 *      不是调用者的位置。装成依赖（node_modules/xxx/）或多层 Junction 都能推对。
 *   ③ process.cwd() —— 上面全失败时的兜底（比如被内联进别的打包产物）
 *   判定"这就是仓库根"的锚点：能同时看到 qqbot-mod/muu-shared.mjs 或 dshqqbot/ 目录。
 *
 * 返回的是**正斜杠**路径：Windows 上拼 URL / 正则 / 跨平台分支都省事，
 * 而 node 的 fs/path 在 Windows 上接受正斜杠，所以不需要再转回去。
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

let cached = ''

/** 统一成正斜杠（不依赖 path.sep，避免在别的平台跑测试时拼错） */
const norm = (p) => String(p || '').split(String.fromCharCode(92)).join('/')

/** 锚点：看到这两个之一，就认为脚下是仓库根。 */
const looksLikeRepo = (c) => {
  try {
    return !!(c && (existsSync(c + '/qqbot-mod/muu-shared.mjs') || existsSync(c + '/dshqqbot')))
  } catch {
    return false
  }
}

/**
 * 仓库根（正斜杠、无尾斜杠、进程内缓存）。
 * 找不到锚点时返回"最像"的候选，而不是抛错 —— 各调用方本来就有自己的兜底，
 * 这里抛错会把"路径猜不准"升级成"整个插件加载失败"。
 */
export function repoRoot() {
  if (cached) return cached
  const cands = []

  const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
  if (env) cands.push(norm(env))

  try {
    let here = decodeURIComponent(new URL('.', import.meta.url).pathname)
    // Windows 的 URL pathname 是 /F:/qqbot/... ，砍掉开头的斜杠才是真路径
    if (here[0] === '/' && here[2] === ':') here = here.slice(1)
    here = norm(here).replace(/\/+$/, '')
    let d = here
    for (let i = 0; i < 6; i += 1) {
      if (!d) break
      // 已安装副本也有 dshqqbot/，须先读取安装时记录的真实仓库。
      if (looksLikeRepo(d) && existsSync(d + '/config/repo-root.json')) {
        try {
          const hint=JSON.parse(readFileSync(d+'/config/repo-root.json','utf8').replace(/^\uFEFF/,'')).root
          if (typeof hint==='string' && isAbsolute(hint) && looksLikeRepo(norm(hint)) &&
              existsSync(resolve(hint,'package.json'))) cands.push(norm(resolve(hint)))
        } catch { /* 损坏指针只回退当前候选 */ }
      }
      cands.push(d)
      const k = d.lastIndexOf('/')
      d = k > 0 ? d.slice(0, k) : ''
    }
  } catch { /* 拿不到自身位置就靠 env / cwd */ }

  try { cands.push(norm(process.cwd())) } catch { /* noop */ }

  for (const c of cands) if (looksLikeRepo(c)) { cached = c; return cached }

  cached = norm(cands.find(Boolean) || '.')
  return cached
}

/** 测试用：清掉缓存，让下一次 repoRoot() 重新探测（改过 env 之后要用） */
export function __resetRepoRootCache() {
  cached = ''
}

export default repoRoot
