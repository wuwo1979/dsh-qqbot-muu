// 可分发 / 可离线校验（R2-PORTABLE）
//
// 为什么单开一套：项目是「跑在别人机器上」的，但测试资产里混进了只有本机才成立的东西 ——
// 写死的 F:\qqbot、被 .gitignore 掉却有测试依赖的配置、npm pack 不带的运行时文件。
// 这些在作者那台机器上全绿，换台机器/换 checkout 路径就是一片红或静默跳过。
//
// 本测试守 4 条：
//   [1] 测试与脚本里**不许**写死本机绝对路径（含 file:///F:/... 这种 import）
//   [2] 被 git 忽略、但**有测试真的依赖**的文件，必须在打包清单里能自证怎么获得，
//       或者测试必须能在它缺失时**明确报缺**而不是假装通过
//   [3] npm pack 的实际清单里，运行时必需的文件不能缺
//   [4] 扫描器本身必须真的能扫出问题（自测：拿一个已知违规样本喂给它，必须红）
//
// 全程只读，不改任何文件，不联网，不执行打包。
import { readFileSync, readdirSync, statSync, existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, relative, extname, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

const __here = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')
const REPO = join(__here, '..')

let pass = 0, fail = 0
const ok = (n, c, d) => { if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${d ? `  — ${d}` : ''}`) } }

// ── 扫描器：找出写死本机路径的地方 ────────────────────────────────
// 判据：出现 "file:///<盘符>:" 或 字符串里带 "<盘符>:\" / "<盘符>:/"
// 排除：注释里作为反例出现的、以及 repair/诊断脚本里用户显式传入的路径
const ABS_RE = /file:\/\/\/[A-Za-z]:[\\/]|['"`][A-Za-z]:[\\/][^'"`\n]*['"`]/g

// 只留代码行（去掉整行注释），避免把"以前写死过 X"这种说明当成违规
function codeOnly(file) {
  let src = ''
  try { src = readFileSync(file, 'utf8') } catch { return '' }
  return src.split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n')
}

function scanFile(file) {
  let src = ''
  try { src = readFileSync(file, 'utf8') } catch { return [] }
  const hits = []
  const lines = src.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue       // 注释不算
    const m = line.match(ABS_RE)
    if (m) hits.push({ file, line: i + 1, text: m[0].slice(0, 80) })
  }
  return hits
}

function walk(dir, out, depth = 0) {
  if (depth > 6) return out
  let ents = []
  try { ents = readdirSync(dir) } catch { return out }
  for (const e of ents) {
    if (e === 'node_modules' || e === '.git' || e === 'dist' || e === 'out' || e.startsWith('.')) continue
    const p = join(dir, e)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walk(p, out, depth + 1)
    else if (['.mjs', '.js', '.cjs'].includes(extname(p))) out.push(p)
  }
  return out
}

// ── [1] 可分发：测试资产不许写死本机路径 ──────────────────────────
console.log('\n[1] 测试与脚本里不许写死本机绝对路径')
{
  const files = walk(join(REPO, 'scripts'), [])
  let hits = []
  for (const f of files) hits = hits.concat(scanFile(f))

  // 判定分三类，只有第一类是红线：
  //   ▶ 真依赖：路径被真的拿去做 I/O（import/readFileSync(路径字面量)）→ 换台机器直接 ENOENT，红线
  //   ▶ 假数据：C:/fake/*.mp3 这种测试夹具 → 不算
  //   ▶ 症状模拟：出现在 new Error('...') 的消息文字里（模拟 EACCES 长什么样）→ 不算
  const isFixture = (t) => /\/fake\/|\\fake\\|\/tmp\/|fake[_-]/i.test(t)
  // ★ v79 实测漏报：ABS_RE 命中 `file:///F:/` 时只抓到协议前缀，不含后面的 qqbot，
  //   于是 isRepoSelfRef 判成"非本机"放行 ——
  //   写 `import('file:///F:/qqbot/...')` 的套件一路全绿。这里必须同时认两种形态：
  //   ① 盘符 + qqbot / Users（原来的判据）
  //   ② file:/// 后跟盘符（file URL 本身就是绝对路径，指向哪都是写死本机）
  const isRepoSelfRef = (t) => /F:[\\/]+qqbot|C:[\\/]+Users/i.test(t) || /^file:\/\/\/[A-Za-z]:/i.test(t)

  const suiteHits = hits.filter((h) => /selftest-/.test(h.file))
  // 症状模拟：该行里有 new Error( 或 throw new Error(，路径只是错误文案
  const isSymptom = (h) => {
    const lines = readFileSync(h.file, 'utf8').split(/\r?\n/)
    const line = lines[h.line - 1] || ''
    return /new\s+Error\(/.test(line)
  }
  // ★ 扫描器自测的坏样本：它们本来就该"长得像违规"，否则自测没意义。
  //   豁免靠行尾标记，不靠文件名（否则谁都能借"我是测试"逃过扫描）。
  const isSelfTestFixture = (h) => {
    const lines = readFileSync(h.file, 'utf8').split(/\r?\n/)
    return /PORTABLE-SCAN-SELFTEST-FIXTURE/.test(lines[h.line - 1] || '')
  }
  const realHits = suiteHits.filter((h) => isRepoSelfRef(h.text) && !isFixture(h.text)
    && !isSymptom(h) && !isSelfTestFixture(h))

  ok(`[1] 自动化套件（selftest-*.mjs）里零真依赖写死路径`, realHits.length === 0,
    realHits.slice(0, 5).map((h) => `${relative(REPO, h.file)}:${h.line} ${h.text}`).join(' ; '))

  const fixtures = suiteHits.length - realHits.length
  console.log(`      （另有 ${fixtures} 处是假数据/症状模拟，属预期）`)

  const otherHits = hits.filter((h) => !/selftest-/.test(h.file))
  console.log(`      （本机运维脚本共 ${otherHits.length} 处写死路径，属预期，不计入红线）`)
}

// ── [4] 扫描器自测：喂已知违规样本必须红 ──────────────────────────
console.log('\n[4] 扫描器自测（不然"零命中"可能只是扫描器坏了）')
{
  // ★ 反例样本必须真的"长得像违规"，否则自测等于空转。
  //   所以这里【故意】拼出 file:///F:/... 和 F:\... 两种形态 ——
  //   为此要在扫描器里显式豁免：含 MARK 字样的行是自测夹具，不是真依赖。
  const bad = [
    // P1-d（2026-12-21）：夹具原来直接写死 F:/qqbot，虽然靠 MARK 豁免不误报，
    // 但打包内容自检会把它当成"包里带打包机盘符"。夹具本来就只需要"长得像绝对路径"，
    // 换成 X: 占位盘符，判据一模一样，包也干净了。
    "import x from 'file:///X:/proj/a.mjs'",    // PORTABLE-SCAN-SELFTEST-FIXTURE
    "const p = 'X:\\\\proj\\\\b'",              // PORTABLE-SCAN-SELFTEST-FIXTURE
  ].join('\n') + '\n'
  const good = `import x from '../lib/a.mjs'\nconst p = join(REPO, 'a')\n`
  // 复用同一套正则，避免"复制一份实现来自证"
  const badHit = (bad.match(ABS_RE) || []).length
  const goodHit = (good.match(ABS_RE) || []).length
  ok('[4] 扫描器能认出 file:/// 绝对路径和 F:\\ 两种写法', badHit >= 2, `实际 ${badHit}`) // PORTABLE-SCAN-SELFTEST-FIXTURE
  ok('[4] 扫描器不会把相对路径误报', goodHit === 0, `实际 ${goodHit}`)
  ok('[4] outbound 套件确实用了相对推导', (() => {
    const code = codeOnly(join(REPO, 'scripts', 'selftest-outbound-scope.mjs'))
    return /pathToFileURL/.test(code) && !/file:\/\/\/[A-Za-z]:/.test(code)
  })())
  ok('[4] ns-scope 套件也改成相对推导了', (() => {
    const code = codeOnly(join(REPO, 'scripts', 'selftest-ns-scope.mjs'))
    return /import\.meta\.url/.test(code) && !/['"][A-Za-z]:[\\/]qqbot/.test(code)
  })())
}

// ── [2] 被忽略但被依赖的文件：缺了要明确报缺 ──────────────────────
console.log('\n[2] 被忽略但被依赖的文件：缺失时不许静默通过')
{
  // 已知「被 .gitignore 掉、但仓库里的测试/运行时真的会读它」的文件。
  // 这类文件在别人的 checkout 里根本不存在 —— 所以要么测试显式报缺，要么必须能从模板生成。
  const DEPENDED_WHILE_IGNORED = [
    {
      path: 'services/gateway/app.py',
      who: '网关路由测试',
      // 2026-12-20：路由判断已抽到 routing_core.py（随仓库分发），app.py 只负责接线。
      substitutes: ['services/gateway/routing_core.py'],
    },
    {
      path: 'services/gateway/config.json',
      who: '网关配置读取',
      // 合成配置：测试它、不测生产值
      substitutes: ['services/gateway/routing.example.json'],
    },
  ]
  const gi = existsSync(join(REPO, '.gitignore')) ? readFileSync(join(REPO, '.gitignore'), 'utf8') : ''
  const isIgnored = (p) => gi.split(/\r?\n/).some((l) => {
    const t = l.trim()
    if (!t || t.startsWith('#') || t.startsWith('!')) return false
    return t === '*' || t === p || t === '/' + p || (t.endsWith('/') && p.startsWith(t.slice(0, -1)))
  })

  for (const d of DEPENDED_WHILE_IGNORED) {
    const ignored = isIgnored(d.path)
    ok(`[2] 已核实 ${d.path} 的忽略状态（${ignored ? '被忽略' : '被跟踪'}）`, true)
    if (!ignored) continue
    // 被忽略 → 必须存在一个"随仓库分发的替代品"，否则这文件在别人机器上永远不会出现
    const base = d.path.replace(/\.(json|py)$/, '')
    const candidates = [
      ...(d.substitutes || []),
      base + '.example.json',
      base + '.dist.py',
      d.path + '.example',
      base + '.template.json',
    ]
    const found = candidates.filter((c) => existsSync(join(REPO, c)))
    ok(`[2] ${d.path} 被忽略，但有随仓库分发的替代品（${d.who} 才跑得起来）`,
      found.length > 0, `缺替代品；候选：${candidates.join(', ')}`)
    if (found.length) console.log(`      → 用 ${found.join(' , ')} 代替`)
  }

  // 反向：清单里点名的东西必须真有测试提到（避免清单注水）
  ok('[2] 清单里的条目不是空话（有套件真的提到 gateway）', (() => {
    const suites = readdirSync(join(REPO, 'scripts')).filter((f) => /^selftest-.*\.mjs$/.test(f))
    const all = suites.map((f) => { try { return readFileSync(join(REPO, 'scripts', f), 'utf8') } catch { return '' } }).join('\n')
    return /gateway/.test(all)
  })())
}

// ── [3] 打包清单里运行时必需文件不能缺 ────────────────────────────
console.log('\n[3] npm pack 清单：运行时必需文件不能缺')
{
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
  const files = Array.isArray(pkg.files) ? pkg.files : []

  const MUST_SHIP = [
    'config/modules.json',
    'dshqqbot/.qqbot-extensions/lib/module-gate.mjs',
    'settings-host.js',
    'client/qqbot-settings.js',
  ]
  for (const m of MUST_SHIP) {
    const included = files.some((pat) => {
      if (pat.startsWith('!')) return false
      const p = pat.replace(/\/\*\*$/, '').replace(/\/\*$/, '')
      return m === p || m.startsWith(p + '/')
    })
    ok(`[3] 打包会带上 ${m}`, included, 'files 里没有覆盖它的条目')
  }

  // ★ 2026-12-21 P1-a 之后这条结论**变了**：llm-wake-proxy.mjs 现在随包（白名单里没有
  //   `!scripts/llm-wake-proxy.mjs` 这条负向排除了）。原来那条"仍被排除"是记录当时的缺口，
  //   现在改成固化"它确实进包了"，否则哪天有人手滑加回排除项，这里不会红。
  const exclusions = files.filter((f) => f.startsWith('!'))
  ok('[3] ★ llm-wake-proxy.mjs 已经随包（P1-a 修好后反过来钉死：不许再被排除）',
    !exclusions.some((f) => /llm-wake-proxy/.test(f)),
    '它又被排除项挡住了：装到别的机器上唤醒代理会缺件')

  // ★ 上面那条只证明"排除项还在"，不证明"被排除的东西别人能补救"。这里把补救路径钉住：
  //   它读 services/compute/models.json，而那个文件被 .gitignore 掉了（白名单 *.json 之外全忽略）。
  //   换句话说：拿到包的人手上是"有脚本、没登记表"，只能跑代码里的 FALLBACK。
  //   这里不要求发这个包就万事大吉，只要求**这个落差被显式记下来**，别哪天悄悄变成"看起来能跑"。
  {
    const wakeSrc = readFileSync(join(REPO, 'scripts', 'llm-wake-proxy.mjs'), 'utf8')
    ok('[3] 唤醒代理的登记表路径是相对推出来的（不是写死作者机器）',
      /REPO_ROOT/.test(wakeSrc) && !/F:[\\/]+qqbot[\\/]+services/.test(wakeSrc),
      '还在写死 F:\\qqbot')

    ok('[3] 唤醒代理有 FALLBACK 兜底（登记表缺失时降级而不是崩）',
      /const FALLBACK\s*=/.test(wakeSrc) && /function loadRegistry\(/.test(wakeSrc))

    // 登记表不在包里 → 必须承认这是"降级可用"，不是"完整可用"。
    // ★ 2026-12-21：注意"白名单命中"和"真进包"不是一回事 —— services/** 是正向包含，
    //   但 files 末尾有 `!services/*/models.json` 这条负向排除。原来这里只看正向包含，
    //   所以一直误判为"已经在包里"。现在把排除项也算进来（和 npm 的真实判定一致）。
    const modelsInPack = (() => {
      const t = 'services/compute/models.json'
      const positive = files.some((pat) => {
        if (pat.startsWith('!')) return false
        const p = pat.replace(/\/\*\*$/, '').replace(/\/\*$/, '')
        return t === p || t.startsWith(p + '/')
      })
      const negated = files.some((pat) => {
        if (!pat.startsWith('!')) return false
        const p = pat.slice(1)
        // 只认"正好挡住这个文件"的形态（含通配符）
        if (p === t) return true
        const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$')
        return re.test(t)
      })
      return positive && !negated
    })()
    ok('[3] ★ models.json 不在包里 → 换个机器只能跑 FALLBACK（已知降级，不是完整功能）',
      !modelsInPack,
      'models.json 真的进包了：这条结论要重新核实（它含本机绝对路径，不该发出去）')

    // ★ 落差要说清楚：models.json 是本机专属（含仓库根和用户目录的绝对路径），
    //   本来就该被 .gitignore 挡掉、不该入库。所以补的不是"把它发出去"，而是一份干净模板，
    //   走仓库里既有的 x.example.json 惯例（见 .gitignore 里 bili-ops-config.example.json 那条）。
    const tplRel = 'services/compute/models.example.json'
    const tplAbs = join(REPO, tplRel)
    ok(`[3] ${tplRel} 存在（登记表的干净模板，给拿到包的人抄）`, existsSync(tplAbs))

    if (existsSync(tplAbs)) {
      const tpl = JSON.parse(readFileSync(tplAbs, 'utf8'))
      ok('[3] 模板里有 models 数组且非空', Array.isArray(tpl.models) && tpl.models.length > 0)
      const raw = readFileSync(tplAbs, 'utf8')
      // 模板里绝不能再出现作者这台机器的绝对路径（那等于换个地方继续写死）
      const leaked = raw.match(/[A-Za-z]:\\\\[^"\\]*/g) || raw.match(/[A-Za-z]:\\[^"\\]*/g) || []
      ok('[3] 模板里没有作者机器的绝对路径', leaked.length === 0,
        `泄漏：${leaked.slice(0, 3).join(' | ')}`)
      const hasPlaceholder = raw.includes('<REPO>')
      ok('[3] 模板用 <REPO> 占位符标出要替换的根目录', hasPlaceholder,
        '没有占位符 = 拿到模板的人不知道要改哪儿')
    }

    // 模板的"等价性"：模板里出现的字段集必须覆盖真实 models.json 用到的字段，
    //   否则照着抄会漏掉关键项（比如 stop / context），装完照样跑不起来。
    //   ★ 真实 models.json 是本机专属、不入库、不随包，所以它在真仓库里就是为了做这个对照。
    //     2026-12-22：干净 checkout / CI 里本来就没有这份本机登记表；有就对照，没有就明确跳过。
    const realRel = 'services/compute/models.json'
    const hasReal = existsSync(join(REPO, realRel))
    if (hasReal) ok(`[3] 用来对照的 ${realRel} 在（否则"字段覆盖"这条等于没检查）`, true, '')
    else console.log(`      （跳过字段覆盖对照：${realRel} 是本机私有配置，不入库/不随包）`)

    if (hasReal && existsSync(tplAbs)) {
      const real = JSON.parse(readFileSync(join(REPO, realRel), 'utf8'))
      const tpl = JSON.parse(readFileSync(tplAbs, 'utf8'))
      const keysOf = (o) => Object.keys(o).filter((k) => !k.startsWith('_'))
      const realKeys = new Set(Object.values(real.models[0]).length ? keysOf(real.models[0]) : [])
      for (const m of real.models) keysOf(m).forEach((k) => realKeys.add(k))
      const tplKeys = new Set()
      for (const m of tpl.models) keysOf(m).forEach((k) => tplKeys.add(k))
      const missing = [...realKeys].filter((k) => !tplKeys.has(k) && k !== 'aliases' && k !== 'label')
      // ★ 只放行真正可选的 aliases / label。stop 必须有——没有它，模型切过去就停不下来。
      ok('[3] 模板的模型字段覆盖真实登记表（照抄不会漏关键项）', missing.length === 0,
        `漏了：${missing.join(', ')}`)
    }
  }

  // ★★ 随包工具 → 它 spawn 的运行时文件也必须随包。
  //   这类断裂最阴：工具本身在包里（import 得到、能注册），一调用才 ENOENT。
  //   不是"文件存在就行"，要顺着 tools/*.mjs 里的 join(ROOT, ...) 真找一遍。
  {
    const TOOLS = [
      ['dshqqbot/.qqbot-extensions/tools/sing.mjs', 'skills/voice-sing/scripts/sing.py',
        "sing.py 是唱歌工具的解释器脚本；sing.mjs 随包而它不随包 = 装完唱歌必挂"],
    ]
    const isShipped = (rel) => files.some((pat) => {
      if (pat.startsWith('!')) return false
      const p = pat.replace(/\/\*\*$/, '').replace(/\/\*$/, '')
      return rel === p || rel.startsWith(p + '/')
    })
    for (const [tool, dep, why] of TOOLS) {
      if (!isShipped(tool)) { ok(`[3] 前提：${tool} 随包`, false, '它不在包里，下面这条依赖不成立'); continue }
      ok(`[3] ★ ${dep} 随包（被 ${tool} 依赖：${why}）`, isShipped(dep),
        `${tool} 在包里但 ${dep} 不在 —— 装上就少文件`)
    }
  }

  ok('[3] 有 files 白名单（不是整仓库打包）', files.length > 0)
}

// ── [5] 随包分发的脚本：换个目录也得能起来 ────────────────────────
// [1] 只保证"代码里没有 F:\qqbot 字面量"，但那不等于能跑：
//   路径可能是 JOIN 出来的、也可能仍指向作者机器上的私有目录（conda、Strata 安装位）。
// 这里真的把脚本复制到一个空的临时目录里，用 node --check + 真 import 两步验。
console.log('\n[5] 随包分发的脚本换目录也能起来（不是"字面量没了"就算过）')
{
  const nm = readFileSync(join(REPO, 'package.json'), 'utf8')
  const packFiles = (() => { try { return JSON.parse(nm).files || [] } catch { return [] } })()
  const shipsScripts = packFiles.some((f) => !f.startsWith('!') && (f === 'scripts/**' || f === 'scripts'))
  ok('[5] 前提：scripts/** 确实在打包清单里（否则下面这些脚本根本不会跟着走）', shipsScripts)

  // 这些脚本必须在"没有作者那台机器"的条件下也能加载：只依赖 node 内置模块 + 自身路径
  const MUST_LOAD = ['scripts/llm-wake-proxy.mjs']
  for (const rel of MUST_LOAD) {
    const abs = join(REPO, rel)
    ok(`[5] ${rel} 存在`, existsSync(abs))
    if (!existsSync(abs)) continue

    // ① 语法：node --check（spawnSync 不抛异常，要看 status；超时/被杀 status 为 null 也算红）
    const chk = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' })
    ok(`[5] ${rel} 语法通过`, chk.status === 0,
      `status=${chk.status} ${(chk.stderr || chk.error && chk.error.message || '').toString().slice(0, 140)}`)

    // ② 硬依赖：除了 node: 内置和相对路径，不许 import 别的（否则打包没带就是崩）
    const src = readFileSync(abs, 'utf8')
    const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
    const bad = imports.filter((s) => !s.startsWith('node:') && !s.startsWith('.') && !s.startsWith('/'))
    ok(`[5] ${rel} 只 import node: 内置或相对路径`, bad.length === 0, bad.join(', '))

    // ③ 路径推导：不许出现"盘符 + 冒号"的字符串字面量（注释除外）
    const lines = src.split(/\r?\n/)
    const hc = []
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\s*(\/\/|\*|\/\*)/.test(lines[i])) continue
      const m = lines[i].match(/['"`][A-Za-z]:[\\/][^'"`\n]*['"`]/)
      if (m) hc.push(`${i + 1}:${m[0].slice(0, 50)}`)
    }
    ok(`[5] ${rel} 代码里没有写死盘符路径`, hc.length === 0, hc.slice(0, 4).join(' | '))

    // ④ 换个目录真跑：把脚本复制到临时根，用 node 起一下，必须不因为"找不到路径"而崩。
    //    注意：这里只验"能加载到主流程"，不真的拉模型（不许碰显存）。
    const tmpRoot = mkdtempSync(join(tmpdir(), 'qqbot-relocate-'))
    try {
      const dst = join(tmpRoot, 'scripts', 'llm-wake-proxy.mjs')
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, src)
      // WAKE_PORT 给一个必不通的端口 + 立即杀掉：只求它"跑起来"而不是"跑完"
      //   QQBOT_ROOT 指向临时根，这样它推出来的 paths 全落在临时目录，不碰真仓库
      const r = spawnSync(process.execPath, [dst], {
        encoding: 'utf8',
        timeout: 4000,
        killSignal: 'SIGKILL',
        env: { ...process.env, WAKE_PORT: '59999', QQBOT_ROOT: tmpRoot, MODELS_JSON: join(tmpRoot, 'nope.json') },
      })
      // 超时被杀（signal=SIGKILL）＝它一直在跑＝起来了；正常退出/非零退出＝有问题
      const started = r.signal === 'SIGKILL'
      ok(`[5] ${rel} 复制到临时目录后能被 node 起来（不是只会"检查通过"）`, started,
        `status=${r.status} signal=${r.signal} ${(r.stderr || '').toString().slice(0, 160)}`)

      // 起起来时不许在真仓库里留痕：这里用"结构判据"，不再靠快照对比。
      //   （快照对比是空断言：子进程本来就在临时根跑，真仓库 logs/ 不可能变——那不等于代码是对的。
      //    真正要守的是"每个落盘路径都挂在 REPO_ROOT 下"，这样 QQBOT_ROOT 一换就整体搬家。）
      const pathDecls = [...src.matchAll(/^const\s+(REGISTRY|LOG)\s*=([^\n]+)$/gm)]
      const unrooted = pathDecls.filter((m) => !/REPO_ROOT|process\.env\./.test(m[2]))
      ok(`[5] ${rel} 的落盘路径都挂在 REPO_ROOT 下（换根就整体搬家）`,
        pathDecls.length >= 2 && unrooted.length === 0,
        `找不到声明或未挂根：${unrooted.map((m) => m[1]).join(', ') || '声明数 ' + pathDecls.length}`
        + '【弱证据·结构】万一以后改成运行时拼接，本判据需要重写')
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  }
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail) process.exitCode = 1
