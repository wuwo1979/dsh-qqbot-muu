/**
 * selftest-repo-root.mjs — 「仓库根在哪」只能有一个答案（P2 回归）
 *
 * 为什么值得一个测试（2026-12-21）：
 *   这段探测逻辑原来被复制粘贴进 39 个 .mjs。复制粘贴本身当下不报错，
 *   所以任何 review / 静态检查都不会红 —— 它坏起来是这样的：
 *     · 有人想加个环境变量别名，改了 38 个漏了 1 个 → 那一处的行为从此和别处不同，
 *       而且只有在**换机器/换盘符**时才暴露（本项目正好刚经历过从 F: 搬到别处的移植）；
 *     · 有人修了顺序 bug，同样改不全。
 *   所以这里守两件事：
 *     [1] 那份逻辑真的只有一处实现，39 个模块都是 import 它；
 *     [2] 它的探测顺序（env > 自身位置上溯 > cwd）与"env 写错要回退"的语义成立。
 *   [2] 用真文件系统做：临时造一个假仓库（有 dshqqbot/ 锚点），把 repo-root.mjs 复制进去，
 *   再换 env/cwd 调它 —— 不需要改仓库里的任何东西，也不依赖本机盘符。
 */
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions')
const LIB = join(EXT, 'lib', 'repo-root.mjs')

let pass = 0, fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}

console.log('\n[1] 探测逻辑只有一处实现，其余全是 import')

const walk = (d, out = []) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n)
    const st = statSync(p)
    if (st.isDirectory()) { if (n !== 'node_modules') walk(p, out) }
    else if (n.endsWith('.mjs')) out.push(p)
  }
  return out
}

const extFiles = walk(EXT)
// 只审"活代码"：archive/ 里是一次性脚本的历史留档，不参与运行，也不该被要求 import。
const liveFiles = extFiles.filter((f) => !relative(EXT, f).startsWith('archive'))
// 判定"又抄了一份"：出现探测逻辑的特征串（锚点检查 + memo 缓存）而不是 import
const COPY_SIGNS = [
  [/const\s+cached\s*=\s*''/, '还留着 cached 变量'],
  [/qqbot-mod\/muu-shared\.mjs'\)\s*\|\|\s*\w+\(c\s*\+\s*'\/dshqqbot'\)/, '还留着锚点探测表达式'],
  [/const __repoRoot = \(\(\) => \{/, '还留着自执行工厂定义'],
]
const copies = []
// 唯一的合法实现是 repo-root.mjs 自己 —— 它当然含这些字符串，排除掉。
for (const f of liveFiles) {
  if (f === LIB) continue
  const src = readFileSync(f, 'utf8')
  const hits = COPY_SIGNS.filter(([re]) => re.test(src))
  if (hits.length) copies.push([relative(REPO, f), hits.map(([, why]) => why)])
}
ok('没有任何模块重新复制探测逻辑', copies.length === 0,
  copies.map(([f, w]) => `${f} → ${w.join('、')}`).join('\n      '))
ok('repo-root.mjs 自己存在', statSync(LIB).size > 500)

// 每个原本有副本的模块都必须 import 它
const users = liveFiles.filter((f) => /from '[^']*repo-root\.mjs'/.test(readFileSync(f, 'utf8')))
ok('有模块在 import 它（>=38 个）', users.length >= 38, `实际 ${users.length}`)

const badImport = []
for (const f of users) {
  const src = readFileSync(f, 'utf8')
  const n = (src.match(/import \{ repoRoot \} from '[^']*repo-root\.mjs'/g) || []).length
  if (n !== 1) badImport.push(`${relative(REPO, f)}: ${n} 次`)
}
ok('每个模块恰好 import 一次（不重复 import）', badImport.length === 0, badImport.join('\n      '))

// import 路径必须真的指到 lib/repo-root.mjs
const wrongPath = []
for (const f of users) {
  const m = readFileSync(f, 'utf8').match(/import \{ repoRoot \} from '([^']*repo-root\.mjs)'/)
  if (!m) continue
  const abs = join(dirname(f), m[1])
  try { if (statSync(abs).size < 500) wrongPath.push(relative(REPO, f)) }
  catch { wrongPath.push(`${relative(REPO, f)} → ${m[1]} 不存在`) }
}
ok('import 的相对路径都能解析到真文件', wrongPath.length === 0, wrongPath.join('\n      '))

// 被抽掉后 __existsSync 不能留下悬空引用
const dangling = []
for (const f of users) {
  const src = readFileSync(f, 'utf8')
  // 有调用但没有 import 声明
  const calls = (src.match(/__existsSync\s*\(/g) || []).length
  const hasImp = /import[^\n]*\bexistsSync as __existsSync\b|import[^\n]*\{[^}]*__existsSync[^}]*\}/.test(src)
  if (calls > 0 && !hasImp) dangling.push(relative(REPO, f))
}
ok('没有模块留下悬空的 __existsSync 调用', dangling.length === 0, dangling.join('\n      '))

console.log('\n[2] 探测语义（在临时假仓库里真跑，不碰真实路径）')
{
  const tmp = mkdtempSync(join(tmpdir(), 'rr-'))
  try {
    // 假仓库：<tmp>/fake/{dshqqbot/, a/b/c/lib/repo-root.mjs}
    const fake = join(tmp, 'fake')
    mkdirSync(join(fake, 'dshqqbot'), { recursive: true })
    const deep = join(fake, 'a', 'b', 'c', 'lib')
    mkdirSync(deep, { recursive: true })
    const probe = join(deep, 'repo-root.mjs')
    copyFileSync(LIB, probe)

    // 每次用不同 query 绕过模块缓存 → 相当于模拟"新进程里第一次探测"
    let seq = 0
    const load = async () => {
      seq += 1
      const m = await import(pathToFileURL(probe).href + '?n=' + seq)
      return m.repoRoot()
    }
    const clearEnv = () => { delete process.env.QQBOT_ROOT; delete process.env.QQBOT_REPO_ROOT }
    const norm = (p) => p.replace(/\\/g, '/')
    const cwd0 = process.cwd()

    clearEnv()
    const r1 = await load()
    ok('无 env：从 c 层深处上溯到假仓库根', norm(r1) === norm(fake), `拿到 ${r1}`)

    const real = join(tmp,'真实仓库')
    mkdirSync(join(real,'dshqqbot'),{recursive:true})
    writeFileSync(join(real,'package.json'),'{}')
    mkdirSync(join(fake,'config'),{recursive:true})
    const marker=join(fake,'config','repo-root.json')
    writeFileSync(marker,JSON.stringify({root:real}))
    ok('安装副本优先走有效仓库指针', norm(await load())===norm(real))
    process.env.QQBOT_ROOT=fake
    ok('显式环境变量优先于仓库指针',norm(await load())===norm(fake))
    clearEnv()
    writeFileSync(marker,'{broken')
    ok('坏指针回退本包',norm(await load())===norm(fake))
    process.env.QQBOT_ROOT = fake
    ok('QQBOT_ROOT 生效', norm(await load()) === norm(fake))

    process.env.QQBOT_ROOT = fake.replace(/\//g, '\\')
    ok('反斜杠写法也认', norm(await load()) === norm(fake), `拿到 ${await load()}`)

    clearEnv()
    process.env.QQBOT_REPO_ROOT = fake
    ok('QQBOT_REPO_ROOT 也认', norm(await load()) === norm(fake))

    // 两个都设且不一致：ROOT 优先（旧副本就是这个顺序，别改）
    process.env.QQBOT_ROOT = fake
    process.env.QQBOT_REPO_ROOT = join(tmp, 'not-a-repo')
    ok('两个都设时 QQBOT_ROOT 优先', norm(await load()) === norm(fake))

    // ★ 关键改进：env 指向不存在/不像仓库的地方 → 不许把错路径当结果
    clearEnv()
    process.env.QQBOT_ROOT = join(tmp, 'nope-not-here')
    const r2 = await load()
    ok('env 指错地方时回退到上溯，而不是照抄错路径', norm(r2) === norm(fake), `拿到 ${r2}`)

    // env 是空串 = 没设
    process.env.QQBOT_ROOT = ''
    process.env.QQBOT_REPO_ROOT = ''
    ok('env 为空串视为没设', norm(await load()) === norm(fake))

    // cwd 是**最后**一级兜底：自身位置上溯 6 层里没有任何锚点时才轮到它。
    // 所以这里把探针放到一个很深、且祖先目录里没有锚点的空树里，再 chdir 到假仓库。
    clearEnv()
    {
      const orphanTree = join(tmp, 'orphan', 'x', 'y', 'z')
      mkdirSync(orphanTree, { recursive: true })
      const p2 = join(orphanTree, 'repo-root.mjs')
      copyFileSync(LIB, p2)
      process.chdir(fake)
      seq += 1
      const r3 = (await import(pathToFileURL(p2).href + '?orphan=' + seq)).repoRoot()
      process.chdir(cwd0)
      ok('自身位置上溯找不到锚点时用 cwd 兜底', norm(r3) === norm(fake), `拿到 ${r3}`)
      // 反过来：cwd 也不是仓库时，不能崩，得给个字符串
      process.chdir(tmp)
      seq += 1
      const r3b = (await import(pathToFileURL(p2).href + '?orphan2=' + seq)).repoRoot()
      process.chdir(cwd0)
      ok('全都不像仓库时返回字符串而不抛错', typeof r3b === 'string' && r3b.length > 0, `拿到 ${r3b}`)
    }

    // 返回值只带正斜杠（拼 URL / 正则时不炸）
    clearEnv()
    process.env.QQBOT_ROOT = fake
    const r4 = await load()
    ok('返回值是正斜杠（不含反斜杠）', !String(r4).includes('\\'), `拿到 ${r4}`)
    ok('返回值没有尾斜杠', !String(r4).endsWith('/'), `拿到 ${r4}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    delete process.env.QQBOT_ROOT
    delete process.env.QQBOT_REPO_ROOT
  }
}

console.log('\n[3] 名字兼容：调用点还用 __repoRoot，没被改名波及')
{
  // 39 个模块里仍应保留 `const __repoRoot = repoRoot`，否则调用点会 ReferenceError
  const still = extFiles.filter((f) => /const __repoRoot = repoRoot/.test(readFileSync(f, 'utf8')))
  ok('保留 __repoRoot 别名的模块 >= 38 个', still.length >= 38, `实际 ${still.length}`)

  // 反向：还有 __repoRoot() 调用却既没有别名也没有本地定义的，会运行时炸
  const orphan = []
  for (const f of liveFiles) {
    const src = readFileSync(f, 'utf8')
    const calls = (src.match(/__repoRoot\s*\(/g) || []).length
    const defined = /const __repoRoot = repoRoot/.test(src)
      || /const __repoRoot = \(\(\) => \{/.test(src)
      || /function __repoRoot\s*\(/.test(src)
    if (calls > 0 && !defined) orphan.push(relative(REPO, f))
  }
  ok('没有孤立调用 __repoRoot() 的模块', orphan.length === 0, orphan.join('\n      '))
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
