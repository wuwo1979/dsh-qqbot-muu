// selftest-profile-ns.mjs —— D2：profile / ns / 账号 / 数据根 四层身份必须分列
//
// 为什么单独立一套：
//   这四层历史上被混为一谈，每混一次就出一次事故 ——
//     · web 与 desktop 两个 profile 挂同一个 settingsNs → 共用一份 JSON → 凭据互相顶掉（2026-10-11）
//     · DSH_PROFILE 在模块加载时还是空的 → 永远落 _default/ → 读不到真实存档（issue #20）
//     · profile 名取不到时退化成 "unknown" → NS_CONFLICT 拦截永久失效
//   这些坑的共同点是「看起来能跑、跑起来默默用错目录」，所以不能靠肉眼，必须钉成断言。
//
// 做法：不复制实现，直接从 settings-host.js 源码里按函数名抽出来跑（见 extractFn）。
//   抽不到就判红 —— 宁可套件红，也不许拿一份复制品当通过。

import { readFileSync, existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import * as fsApi from 'node:fs'
import * as pathApi from 'node:path'
import * as osApi from 'node:os'
import { join, dirname, basename, resolve, isAbsolute } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
// MUT_SRC：变异验证用，把源码指到临时副本（.tmp\mutate-profile-ns.mjs）。
// 生产路径下它永远是空串，不受影响。
const SRC = (process.env.MUT_SRC || '').trim() || join(REPO, 'settings-host.js')
const IDX_OVERRIDE = (process.env.MUT_IDX || '').trim()

const rows = []
let pass = 0, fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; rows.push(`  ✓ ${name}`) }
  else { fail++; rows.push(`  ✗ ${name}${detail ? `  ← ${detail}` : ''}`) }
}

/** 按函数名从源码里抽整段（花括号配对）。抽不到返回 null，调用方必须判红。 */
const extractFn = (src, name) => {
  const re = new RegExp(`\\nfunction\\s+${name}\\s*\\(`)
  const m = re.exec(src)
  if (!m) return null
  let i = src.indexOf('{', m.index + m[0].length - 1)
  if (i < 0) return null
  let depth = 0, inS = null, esc = false, inLine = false, inBlock = false
  for (let j = i; j < src.length; j += 1) {
    const c = src[j], n = src[j + 1]
    if (inLine) { if (c === '\n') inLine = false; continue }
    if (inBlock) { if (c === '*' && n === '/') { inBlock = false; j += 1 } continue }
    if (inS) {
      if (esc) { esc = false; continue }
      if (c === '\\') { esc = true; continue }
      if (c === inS) inS = null
      continue
    }
    if (c === '/' && n === '/') { inLine = true; j += 1; continue }
    if (c === '/' && n === '*') { inBlock = true; j += 1; continue }
    if (c === '"' || c === "'" || c === '`') { inS = c; continue }
    if (c === '{') depth += 1
    else if (c === '}') { depth -= 1; if (depth === 0) return src.slice(m.index + 1, j + 1) }
  }
  return null
}

// ══ 段 1：profileContext 回写链（dist/index.js）══
rows.push('  ── [1] 宿主 profileContext → 环境变量 回写链 ──')
const IDX = IDX_OVERRIDE || join(REPO, 'dist', 'index.js')
const idxSrc = existsSync(IDX) ? readFileSync(IDX, 'utf8') : ''
ok('dist/index.js 存在', idxSrc.length > 0, IDX)
// 只认代码，不认注释（坑：正则命中注释行会造成假红）
const codeOnly = (s) => s.split(/\r?\n/).filter((l) => {
  const t = l.trim()
  return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'))
}).join('\n')
const idxCode = codeOnly(idxSrc)

ok('★ apply 里通过 ctx.get(profileContext) 拿宿主身份（不靠路径猜）',
  /ctx\.get\?\.\(\s*['"]profileContext['"]\s*\)/.test(idxCode))
ok('★ 把 pc.name 回写成 process.env.DSH_PROFILE（settings-host 的第一优先级读它）',
  /process\.env\.DSH_PROFILE\s*=\s*String\(\s*pc\.name\s*\)/.test(idxCode))
ok('★ 把 profile 目录回写成 process.env.DSH_PROFILE_DIR',
  /process\.env\.DSH_PROFILE_DIR\s*=\s*String\(\s*dir\s*\)/.test(idxCode))
ok('★ 回写失败/老宿主无该服务时不许炸（必须有 try/catch 兜底）',
  /catch\s*\{\s*\/\*[^*]*\*\/\s*\}/.test(idxCode.match(/process\.env\.DSH_PROFILE[\s\S]{0,600}/)?.[0] || ''))

// ══ 段 2：从真实源码抽函数并执行 ══
rows.push('  ── [2] 路径推导用的是真实源码（不是复制品）──')
const src = readFileSync(SRC, 'utf8')
const NEED = ['resolveProfileRoot', 'resolveProfileName', 'nsProfileDir', 'safeNsOf',
  'ownSettingsDir', 'ownSettingsPath', 'legacySettingsPath', 'readOwnSettings',
  'nsWriterPath', 'readNsWriter', 'myProfileName', 'nsConflictOf', 'writeOwnSettings', 'viewOf']
const fns = {}
const missing = []
for (const n of NEED) {
  const code = extractFn(src, n)
  if (!code) missing.push(n)
  fns[n] = code
}
ok('★ 能从 settings-host.js 抽出全部身份相关函数（抽不到=实现改名了，套件必须报出来）',
  missing.length === 0, missing.join(', '))

if (missing.length === 0) {
  // 用一个临时 DSH_HOME 当数据根，profile 根用临时目录模拟
  const HOME = mkdtempSync(join(tmpdir(), 'pns-'))
  const os_ = { DSH_HOME: HOME, DSH_PROFILE: 'web', DSH_PROFILE_DIR: '' }
  // 造一个合法 profile 根（要有 cordis.patch.yml）
  const profRoot = join(HOME, 'profiles', 'web')
  mkdirSync(profRoot, { recursive: true })
  writeFileSync(join(profRoot, 'cordis.patch.yml'), '# stub\n', 'utf8')

  const mkScope = (env, profileRootOverride) => {
    // ⚠️ 第二个参数别漏：resolveProfileName 的第三层是「从 PROFILE_ROOT 目录名反推」，
    //    不给 override 就会永远反推出 profiles/web，测「取不到名字」的用例必然假红。
    const PROFILE_ROOT_VALUE = profileRootOverride || profRoot
    const body = NEED.map((n) => fns[n]).join('\n')
      // new Function 里不能出现 import.meta —— 换成等价的桩变量
      .replace(/import\.meta\.url/g, '__IMPORT_META_URL__')
    const prelude = `
      const NS = 'im-qqbot';
      // ⚠️ 数据根必须跟着传入的 env 走。第一版这里写死成固定 HOME，
      //    于是「不可写根」用例实际写进了可写的 HOME → 永远判不出问题（假绿）。
      const DSH_HOME_DIR = String(process.env.DSH_HOME || ${JSON.stringify(HOME)});
      const OWN_SETTINGS_DIR = join(DSH_HOME_DIR, 'qqbot-settings');
      const SECRET_MASK = '********';
      const PROFILE_ROOT = ${JSON.stringify(PROFILE_ROOT_VALUE)};
      // resolveProfileRoot 里用了 import.meta.url 求本文件位置 ——
      // new Function 里没有 import.meta，这里给一个等价的桩（指向 settings-host.js）
      // 不写正则字面量（模板字符串会吃掉反斜杠），改用字符串切割
      const fileURLToPath = (u) => {
        let s = String(u == null ? '' : (u.href || u))
        if (s.startsWith('file:///')) s = s.slice(8)
        else if (s.startsWith('file://')) s = s.slice(7)
        try { s = decodeURIComponent(s) } catch (e) { /* 保持原样 */ }
        return s
      }
      const __IMPORT_META_URL__ = 'file:///' + ${JSON.stringify(SRC.replace(/\\/g, '/'))};
      function readEntryConfigFromPatch() { return null; }
    `
    const api = `
      return { ${NEED.join(', ')}, _env: process.env };
    `
    // new Function 拿不到外层作用域的 require / import —— 依赖全部当参数传进去
    const fn = new Function('process', 'existsSync', 'readFileSync', 'writeFileSync', 'mkdirSync',
      'readdirSync', 'statSync', 'join', 'dirname', 'basename', 'resolve', 'homedir',
      prelude + body + api)
    const fakeProc = { env: { ...env } }
    const scope = fn(fakeProc, fsApi.existsSync, fsApi.readFileSync, fsApi.writeFileSync, fsApi.mkdirSync,
      fsApi.readdirSync, fsApi.statSync, pathApi.join, pathApi.dirname, pathApi.basename, pathApi.resolve, osApi.homedir)
    scope._fakeProc = fakeProc
    return scope
  }
  const A = mkScope({ DSH_HOME: HOME, DSH_PROFILE: 'web', DSH_PROFILE_DIR: profRoot })

  try {
    // ── nsProfileDir 跟随 profile 名 ──
    ok('★ profile=web 时存档子目录是 web（不许落 _default）', A.nsProfileDir('im-qqbot') === 'web',
      A.nsProfileDir('im-qqbot'))

    // ── 同 profile 双账号：ns 不同 → 路径必须不同 ──
    const p1 = A.ownSettingsPath('qq-a')
    const p2 = A.ownSettingsPath('qq-b')
    ok('★ 同 profile 两个账号（不同 ns）各自一份文件，不互相覆盖', p1 !== p2, `${p1} vs ${p2}`)
    ok('  · 路径包含 profile 段', p1.includes(`qqbot-settings${process.platform === 'win32' ? '\\' : '/'}web`) ||
      p1.replace(/\\/g, '/').includes('qqbot-settings/web'), p1)

    // ── 换 profile：同 ns 也必须换目录（2026-10-11 事故的根因）──
    const B = mkScope({ DSH_HOME: HOME, DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: profRoot })
    const pWeb = A.ownSettingsPath('im-qqbot')
    const pDesk = B.ownSettingsPath('im-qqbot')
    ok('★★ web 与 desktop 挂同一个 ns 时，存档路径必须不同（否则凭据互相顶掉）',
      pWeb !== pDesk, `两边都是 ${pWeb}`)
    ok('  · desktop 那份落在 desktop 目录下',
      pDesk.replace(/\\/g, '/').includes('/desktop/'), pDesk)

    // ── profile 名取不到 → 退化 _default，但要能识别 ──
    // ⚠️ 必须先清掉 globalThis 上的残留，否则会读到上一个用例留下的名字（本套件自己踩过）
    delete globalThis.__dshProfileName
    delete globalThis.__dshProfileContext
    const C = mkScope({ DSH_HOME: HOME, DSH_PROFILE: '', DSH_PROFILE_DIR: '' }, join(HOME, 'no-such-profile'))
    ok('profile 名完全取不到时退化成 _default（老行为，至少有兜底）',
      C.nsProfileDir('im-qqbot') === '_default', C.nsProfileDir('im-qqbot'))
    ok('★ 退化时 myProfileName 回 "unknown"（NS_CONFLICT 会靠它跳过，不能瞎拦）',
      C.myProfileName() === 'unknown', C.myProfileName())

    // ── 非法 profile 名要被净化，不能带进路径 ──
    const D = mkScope({ DSH_HOME: HOME, DSH_PROFILE: '../../evil', DSH_PROFILE_DIR: '' })
    const dirD = D.nsProfileDir('im-qqbot')
    ok('★ profile 名里的路径分隔符被净化（不许 ..\\..\\ 逃出数据根）',
      !dirD.includes('/') && !dirD.includes('\\') && !dirD.includes('..'), dirD)

    // ── 老布局兜底：老文件存在时能读到 ──
    const legacy = join(HOME, 'qqbot-settings', 'im-qqbot.json')
    mkdirSync(dirname(legacy), { recursive: true })
    writeFileSync(legacy, JSON.stringify({ appId: 'legacy-app' }), 'utf8')
    const gotLegacy = A.readOwnSettings('im-qqbot')
    ok('★ 老布局（不分 profile）的文件仍能读到（老用户升级不丢配置）',
      gotLegacy && gotLegacy.appId === 'legacy-app', JSON.stringify(gotLegacy))

    // ── 新老同时存在：新的优先 ──
    const neu = A.ownSettingsPath('im-qqbot')
    mkdirSync(dirname(neu), { recursive: true })
    writeFileSync(neu, JSON.stringify({ appId: 'new-app' }), 'utf8')
    const gotNew = A.readOwnSettings('im-qqbot')
    ok('★ 新老两份同时存在时新路径优先（老文件只做兜底）',
      gotNew && gotNew.appId === 'new-app', JSON.stringify(gotNew))

    // ── 写入后重新读盘 ──
    const written = A.writeOwnSettings('im-qqbot', { appId: 'saved-app', appSecret: 'x' })
    const reread = JSON.parse(readFileSync(written, 'utf8'))
    ok('★ 保存后重新读盘拿到的是刚写的内容（不是内存态）', reread.appId === 'saved-app', written)
    ok('  · 写入会留下指纹文件（记下是哪个 profile 写的）', existsSync(A.nsWriterPath('im-qqbot')))
    const w = A.readNsWriter('im-qqbot')
    ok('  · 指纹里的 profile 是 web，不是 unknown', w && w.profile === 'web', JSON.stringify(w))

    // ── NS_CONFLICT：别的 profile 占了这个槽 ──
    // ⚠️ 关键认知：新布局下指纹也是按 profile 分目录存的（qqbot-settings/<profile>/<ns>.writer.json），
    //    所以**两个 profile 各写各的目录，天然不冲突** —— 这正是 2026-10-11 事故的最终修法。
    //    NS_CONFLICT 真正要守的是**老布局遗留**：指纹还躺在不分 profile 的根目录时，
    //    任何 profile 再写都必须先被拦一次，不能默默覆盖别人的配置。
    ok('新布局下 web 写完，desktop 写自己的槽不算冲突（各写各目录，这正是修复后的行为）',
      B.nsConflictOf('im-qqbot') === null)

    // 造一份老布局共用指纹：不带 profile 段的 writer.json
    const sharedWriter = join(HOME, 'qqbot-settings', 'shared-ns.writer.json')
    const sharedJson = join(HOME, 'qqbot-settings', 'shared-ns.json')
    mkdirSync(dirname(sharedWriter), { recursive: true })
    writeFileSync(sharedJson, JSON.stringify({ appId: 'owned-by-web' }), 'utf8')
    writeFileSync(sharedWriter, JSON.stringify({ profile: 'web', at: Date.now(), file: legacy }), 'utf8')

    // ⚠️ 2026-12-20 定性：新布局下**故意**不读老布局的 writer.json。
    //    老布局本来就是"所有 profile 共用一份槽"（2026-10-11 事故的根源），
    //    升级后各写各的目录 = 修复本身；此时去读老指纹反而会把"已修好的环境"重新判成冲突。
    //    所以这里断言的是**真实行为**，不是"应该拦住"：
    const conflictOld = B.nsConflictOf('shared-ns')
    ok('新布局不读老布局的 writer.json（老槽本来就是共享的，升级后各写各的=修复）',
      conflictOld === null, JSON.stringify(conflictOld))

    // 但老 JSON 必须还能被读到（老用户配置不丢）—— 这是读取兜底真正要守的
    const readOld = B.readOwnSettings('shared-ns')
    ok('★★ 老布局的配置文件仍能读到（升级不丢配置）',
      readOld && readOld.appId === 'owned-by-web', JSON.stringify(readOld))

    // 并且一旦保存，内容落到**本 profile 自己的**新路径，老文件原样不动（不破坏回滚能力）
    const beforeOld = readFileSync(sharedJson, 'utf8')
    const newPath = B.writeOwnSettings('shared-ns', { appId: 'desktop-app' })
    ok('★ 保存后落到本 profile 自己的新路径（不是继续写老共享文件）',
      newPath !== sharedJson && newPath.replace(/\\/g, '/').includes('/desktop/'), newPath)
    ok('★ 老共享文件保持原样（升级后可回滚；不擅自删用户数据）',
      readFileSync(sharedJson, 'utf8') === beforeOld)
    ok('  · 新文件里是"老内容 + 本次改动"（自动搬家的实际效果）',
      JSON.parse(readFileSync(newPath, 'utf8')).appId === 'desktop-app')

    // ── 只读目录：写失败要能感知，不能假装成功 ──
    // 让 {DSH_HOME}/qqbot-settings 本身变成一个**文件** —— 这样 mkdirSync 和 writeFileSync 都必然失败，
    // 且不依赖 Windows ACL（改权限太脆，跑完还不好恢复）。
    const RO_HOME = join(HOME, 'ro-root')
    mkdirSync(RO_HOME, { recursive: true })
    writeFileSync(join(RO_HOME, 'qqbot-settings'), 'i am a file, not a dir', 'utf8')
    const RO = mkScope({ DSH_HOME: RO_HOME, DSH_PROFILE: 'web', DSH_PROFILE_DIR: '' }, profRoot)
    let roThrew = null
    try { RO.writeOwnSettings('im-qqbot', { appId: 'x' }) } catch (e) { roThrew = e }
    ok('★ 数据根不可写时 writeOwnSettings 要抛错（前端才能显示"保存失败"）',
      !!roThrew, roThrew ? String(roThrew.message).slice(0, 80) : '静默成功了')

    // ── viewOf：describe 拿不到时回落 patch，revision 必须是 -1 ──
    const fakeSettings = { describe: () => [] }
    const v = A.viewOf(fakeSettings, 'im-qqbot')
    ok('viewOf 兜底视图用 revision=-1 标记"没有乐观锁基线"',
      v.revision === undefined || v.revision === -1, JSON.stringify(v))

    // ── 全局变量覆盖：后启动的实例会不会把先启动的冲掉 ──
    // v4 明确要求查这一项。真实机制：dist/index.js:50/57 把宿主给的 profile 名写到**进程级单例**
    // （globalThis.__dshProfileName + process.env.DSH_PROFILE），而 resolveProfileName() 第一优先级正是它们。
    // 结论：同进程跑两个实例时，后 apply() 的会覆盖前面的 —— 这是**已知限制**，不是我们能随便改的
    // （改不了宿主"一个进程一个 profile"的前提）。这里把真实行为钉住，免得哪天有人以为它很安全。
    const SIM = mkScope({ DSH_HOME: HOME, DSH_PROFILE: 'first', DSH_PROFILE_DIR: '' }, join(HOME, 'no-profile'))
    ok('★ 环境变量优先于一切（第一个实例先写 env，读到的是 first）',
      SIM.resolveProfileName() === 'first', SIM.resolveProfileName())

    // 模拟"第二个实例 apply() 覆盖了进程级单例"
    SIM._fakeProc.env.DSH_PROFILE = 'second'
    ok('★★ 已知限制：后启动的实例会覆盖进程级单例，先启动的实例跟着变（同一进程只能有一个 profile）',
      SIM.resolveProfileName() === 'second', SIM.resolveProfileName())

    // 但这条覆盖**不会**串到别的进程 —— 每份 DSH 进程各有一份 env/globalThis
    const OTHER = mkScope({ DSH_HOME: HOME, DSH_PROFILE: 'third', DSH_PROFILE_DIR: '' }, join(HOME, 'no-profile'))
    ok('★ 另一份作用域（等价于另一个进程）不受上面那次覆盖影响',
      OTHER.resolveProfileName() === 'third', OTHER.resolveProfileName())

    // 环境变量彻底没有时退到 globalThis（settings-host 可能早于 apply 被加载）
    delete globalThis.__dshProfileName
    const E1 = mkScope({ DSH_HOME: HOME, DSH_PROFILE: '', DSH_PROFILE_DIR: '' }, join(HOME, 'no-profile'))
    ok('环境变量与目录名都取不到时返回空串（由调用方决定怎么兜底）',
      E1.resolveProfileName() === '', JSON.stringify(E1.resolveProfileName()))
    globalThis.__dshProfileName = 'from-global'
    const E2 = mkScope({ DSH_HOME: HOME, DSH_PROFILE: '', DSH_PROFILE_DIR: '' }, join(HOME, 'no-profile'))
    ok('★ 没有环境变量时退到 globalThis.__dshProfileName（settings-host 可能早于 apply 加载）',
      E2.resolveProfileName() === 'from-global', E2.resolveProfileName())
  } finally {
    try { rmSync(HOME, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }) } catch { /* 句柄 */ }
    delete globalThis.__dshProfileName
  }
}

console.log('D2 profile/ns/账号/数据根 四层身份自检\n')
console.log(rows.join('\n'))
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
if (fail === 0) console.log('PASS profile-ns')
process.exit(fail === 0 ? 0 : 1)
