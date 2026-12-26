// 自更新安全网自检 —— 每次升级/改源码后必须能自己判断"到底生效没有"。
//
// 背景（2026-12-23 真实事故）：
//   pnpm 对 file: 依赖是**复制**目录内容到 node_modules/.pnpm/<pkg>@<hash>/，不是软链。
//   改完仓库源码，副本还是旧代码；重启宿主也白重启。
//   最坑的是面板版本戳读的是**磁盘** package.json，所以磁盘改到 0.1.33 后
//   界面立刻显示 0.1.33，而内存里跑的还是 0.1.30 —— 看起来升级成功了，其实是假的。
//   于是"升级"变成盲操作：以为改成新版就完事，实际崩溃点全在旧代码里。
//
// 本测试只碰临时目录，不读真实 profile、不联网、不重启、不改任何安装副本。
// 断言全部按**行为**，不按行号。

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

let pass = 0
const fails = []
function t(name, fn) {
  try {
    const r = fn()
    if (r === false) { fails.push(name + ' —— 返回 false'); return }
    pass += 1
    console.log('  ✓ ' + name)
  } catch (e) {
    fails.push(name + ' —— ' + (e?.message ?? e))
    console.log('  ✗ ' + name + ' —— ' + (e?.message ?? e))
  }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error((label ? label + ': ' : '') + '期望 ' + b + '，实际 ' + a)
}

const { copyManifest, compareTree, compareManifest, versionTriplet, dshHomeCandidates } =
  await import('./selfupdate-lib.mjs')
const ok = (label, cond, extra) => t(label, () => { if (!cond) throw new Error(extra || '条件不成立') })

function sha(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}
function mkTmp(tag) {
  return mkdtempSync(join(tmpdir(), 'selftest-su-' + tag + '-'))
}

// ─────────────────────────────────────────────────────────────
console.log('\n[1] 副本清单：单一真源，必须有实际内容')
t('[1a] copyManifest 返回非空数组', () => {
  const m = copyManifest()
  if (!Array.isArray(m) || m.length < 5) throw new Error('清单太少: ' + (m?.length ?? '非数组'))
  eq(typeof m[0].src, 'string')
  eq(typeof m[0].prefix, 'string')
  eq(typeof m[0].rel, 'string')
})
t('[1b] 清单里 dist/ 和 settings-host.js 必须在（这两个漏了就必然"改了不生效"）', () => {
  const rels = copyManifest().map((x) => x.rel)
  for (const must of ['dsh-qqbot-muu/dist', 'dsh-qqbot-muu/settings-host.js']) {
    if (!rels.includes(must)) throw new Error('清单缺 ' + must)
  }
})
t('[1c] 清单不含绝对盘符（可迁移性）', () => {
  const bad = copyManifest().filter((x) => /^[A-Za-z]:[\\/]/.test(x.rel) || /^[A-Za-z]:[\\/]/.test(x.dst ?? ''))
  if (bad.length) throw new Error('有绝对路径: ' + JSON.stringify(bad.slice(0, 2)))
})

// ─────────────────────────────────────────────────────────────
console.log('\n[2] compareTree：目录比对能抓到"少一个文件"和"内容不同"')
t('[2a] 完全一致 → equal', () => {
  const a = mkTmp('eq-a'); const b = mkTmp('eq-b')
  mkdirSync(join(a, 'sub'), { recursive: true })
  writeFileSync(join(a, 'x.js'), 'AAA')
  writeFileSync(join(a, 'sub', 'y.js'), 'BBB')
  mkdirSync(join(b, 'sub'), { recursive: true })
  copyFileSync(join(a, 'x.js'), join(b, 'x.js'))
  copyFileSync(join(a, 'sub', 'y.js'), join(b, 'sub', 'y.js'))
  const r = compareTree(a, b)
  eq(r.equal, true, 'equal')
  eq(r.missing.length, 0, 'missing')
  eq(r.differ.length, 0, 'differ')
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})
t('[2b] 副本少一个文件 → 必须报 missing（不是"看着差不多就通过"）', () => {
  const a = mkTmp('mi-a'); const b = mkTmp('mi-b')
  writeFileSync(join(a, 'x.js'), 'AAA')
  writeFileSync(join(a, 'z.js'), 'ZZZ')
  writeFileSync(join(b, 'x.js'), 'AAA')
  const r = compareTree(a, b)
  eq(r.equal, false, 'equal')
  if (!r.missing.includes('z.js')) throw new Error('没抓到 z.js，实际 missing=' + JSON.stringify(r.missing))
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})
t('[2c] 副本内容不同 → 必须报 differ', () => {
  const a = mkTmp('di-a'); const b = mkTmp('di-b')
  writeFileSync(join(a, 'x.js'), 'AAA')
  writeFileSync(join(b, 'x.js'), 'OLD')
  const r = compareTree(a, b)
  eq(r.equal, false, 'equal')
  if (!r.differ.includes('x.js')) throw new Error('没抓到 x.js，实际 differ=' + JSON.stringify(r.differ))
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})
t('[2d] 副本目录整个不存在 → 必须算落后（不能当"没装所以跳过"）', () => {
  const a = mkTmp('no-a')
  writeFileSync(join(a, 'x.js'), 'AAA')
  const b = join(mkTmp('no-b'), 'nope')
  const r = compareTree(a, b)
  eq(r.equal, false, 'equal')
  if (!r.absent) throw new Error('没标记 absent')
  rmSync(a, { recursive: true, force: true })
})
t('[2e] 仓库多出的文件也算不同步（新加的文件必须同步过去）', () => {
  const a = mkTmp('new-a'); const b = mkTmp('new-b')
  writeFileSync(join(a, 'x.js'), 'AAA')
  writeFileSync(join(a, 'brand-new.js'), 'NEW')
  writeFileSync(join(b, 'x.js'), 'AAA')
  const r = compareTree(a, b)
  eq(r.equal, false, 'equal')
  if (!r.missing.includes('brand-new.js')) throw new Error('没抓新文件')
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────
console.log('\n[3] compareManifest：整体判定与统计')
t('[3a] 全部同步 → synced=true, stale=[]', () => {
  const repo = mkTmp('cm-a'); const dst = mkTmp('cm-b')
  // 贴近真实布局：dst 扮演 node_modules，包目录在它下面
  mkdirSync(join(dst, 'pkg'), { recursive: true })
  writeFileSync(join(repo, 'settings-host.js'), 'HOST')
  writeFileSync(join(dst, 'pkg', 'settings-host.js'), 'HOST')
  const m = [{ src: join(repo, 'settings-host.js'), prefix: 'p@', rel: 'pkg/settings-host.js' }]
  const r = compareManifest(m, [{ root: dst, pkgName: 'pkg' }])
  eq(r.synced, true, 'synced')
  eq(r.stale.length, 0, 'stale')
  eq(r.checked, 1, 'checked')
  rmSync(repo, { recursive: true, force: true }); rmSync(dst, { recursive: true, force: true })
})
t('[3b] 一个文件落后 → synced=false，且 stale 指向它（含目标路径）', () => {
  const repo = mkTmp('cm2-a'); const dst = mkTmp('cm2-b')
  mkdirSync(join(dst, 'pkg'), { recursive: true })
  writeFileSync(join(repo, 'settings-host.js'), 'HOST_V2')
  writeFileSync(join(dst, 'pkg', 'settings-host.js'), 'HOST_V1')
  const m = [{ src: join(repo, 'settings-host.js'), prefix: 'p@', rel: 'pkg/settings-host.js' }]
  const r = compareManifest(m, [{ root: dst, pkgName: 'pkg' }])
  eq(r.synced, false, 'synced')
  eq(r.stale.length, 1, 'stale 长度')
  eq(r.stale[0].rel, 'pkg/settings-host.js', 'rel')
  if (!r.stale[0].differ.length && !r.stale[0].missing.length) throw new Error('stale 条目没说清差异')
  rmSync(repo, { recursive: true, force: true }); rmSync(dst, { recursive: true, force: true })
})
t('[3c] 没有找到任何安装副本 → 不能谎报已同步', () => {
  const repo = mkTmp('cm3-a')
  writeFileSync(join(repo, 'x.js'), 'X')
  const m = [{ src: join(repo, 'x.js'), prefix: 'p@', rel: 'pkg/x.js' }]
  const r = compareManifest(m, [])
  eq(r.synced, false, 'synced')
  eq(r.roots, 0, 'roots')
  if (!r.why) throw new Error('没说明原因')
  rmSync(repo, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────
console.log('\n[4] versionTriplet：磁盘 / 副本 / 运行中 三态必须分开说')
t('[4a] 三者一致 → inSync=true, needRestart=false', () => {
  const r = versionTriplet({ disk: '0.1.33', installed: '0.1.33', running: '0.1.33' })
  eq(r.inSync, true, 'inSync')
  eq(r.needRestart, false, 'needRestart')
  eq(r.summary, 'running-current', 'summary')
})
t('[4b] 磁盘 0.1.33、副本 0.1.33、运行中 0.1.30 → 必须提示待重启，且不许说已生效', () => {
  const r = versionTriplet({ disk: '0.1.33', installed: '0.1.33', running: '0.1.30' })
  eq(r.needRestart, true, 'needRestart')
  eq(r.runningStale, true, 'runningStale')
  if (String(r.summary) === 'running-current') throw new Error('把过期的运行版本说成最新')
})
t('[4c] 磁盘已改 0.1.33、副本还停在 0.1.30 → 必须报副本落后（这是那次"重启也没用"的真因）', () => {
  const r = versionTriplet({ disk: '0.1.33', installed: '0.1.30', running: '0.1.30' })
  eq(r.copyStale, true, 'copyStale')
  eq(r.inSync, false, 'inSync')
  eq(r.summary, 'copy-stale', 'summary')
  if (!r.needSync) throw new Error('没标记 needSync')
})
t('[4d] 运行中版本未知（拿不到）→ 不许当成一致', () => {
  const r = versionTriplet({ disk: '0.1.33', installed: '0.1.33', running: '' })
  eq(r.inSync, false, 'inSync')
  eq(r.runningUnknown, true, 'runningUnknown')
})
t('[4e] 三态各有独立字段，能被前端直接读', () => {
  const r = versionTriplet({ disk: '1.0.0', installed: '1.0.0', running: '1.0.0' })
  for (const k of ['disk', 'installed', 'running', 'inSync', 'needRestart', 'needSync', 'summary']) {
    if (!(k in r)) throw new Error('缺字段 ' + k)
  }
})
t('[4f] 只有磁盘版本（还没装过）→ 明确说未安装，不算崩溃', () => {
  const r = versionTriplet({ disk: '0.1.33', installed: '', running: '' })
  eq(r.installedUnknown, true, 'installedUnknown')
  eq(r.inSync, false, 'inSync')
  if (!r.summary) throw new Error('没给结论')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[5] 真实仓库自洽性：清单里每个源都必须存在')
t('[5a] 清单中的源路径全部存在（防止清单写了不存在的文件导致同步静默失败）', () => {
  const missing = copyManifest().filter((x) => !x.optional && !existsSync(x.src)).map((x) => x.src)
  if (missing.length) throw new Error('源不存在: ' + missing.join(', '))
})
t('[5b] 清单无重复 rel（同一目标写两遍会互相覆盖）', () => {
  const seen = new Set()
  const dup = []
  for (const x of copyManifest()) {
    const k = x.prefix + '|' + x.rel
    if (seen.has(k)) dup.push(k)
    seen.add(k)
  }
  if (dup.length) throw new Error('重复: ' + dup.join(', '))
})

// ─────────────────────────────────────────────────────────────
console.log('\n[6] 运行时状态文件不参与比对（假警报会让人不再信任检查）')
t('[6a] data/*.json 状态账本不算落后', () => {
  const a = mkTmp('vol-a'); const b = mkTmp('vol-b')
  mkdirSync(join(a, 'data'), { recursive: true }); mkdirSync(join(b, 'data'), { recursive: true })
  writeFileSync(join(a, 'x.js'), 'SAME'); writeFileSync(join(b, 'x.js'), 'SAME')
  writeFileSync(join(a, 'data', 'share-state.json'), '{"a":1}')
  writeFileSync(join(b, 'data', 'share-state.json'), '{"a":999}')
  const r = compareTree(a, b)
  eq(r.equal, true, 'equal')
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})
t('[6b] 但代码文件仍然必须比（排除不能扩大化，否则等于关掉检查）', () => {
  const a = mkTmp('vol2-a'); const b = mkTmp('vol2-b')
  mkdirSync(join(a, 'data'), { recursive: true }); mkdirSync(join(b, 'data'), { recursive: true })
  mkdirSync(join(a, 'dist'), { recursive: true }); mkdirSync(join(b, 'dist'), { recursive: true })
  writeFileSync(join(a, 'data', 'share-state.json'), '{"a":1}')
  writeFileSync(join(b, 'data', 'share-state.json'), '{"b":2}')
  writeFileSync(join(a, 'dist', 'x.js'), 'NEW')
  writeFileSync(join(b, 'dist', 'x.js'), 'OLD')
  const r = compareTree(a, b)
  eq(r.equal, false, 'equal')
  if (!r.differ.includes('dist/x.js')) throw new Error('漏了代码差异，实际:' + JSON.stringify(r.differ))
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})

// ─────────────────────────────────────────────────────────────
console.log('\n[7] 宿主上报的运行版本必须能识破"假升级"')
t('[7a] settings-host 源码里 running 不能直接等于磁盘版本', () => {
  const src = readFileSync(new URL('../settings-host.js', import.meta.url), 'utf8')
  if (!src.includes('LOADED_VERSION')) throw new Error('没有 LOADED_VERSION —— 运行版本无从得知，等于又回到"凭磁盘猜"')
  if (!src.includes('needRestart')) throw new Error('/version 没给出待重启结论')
  // running 必须来自 LOADED_VERSION，不能来自 readPluginVersion
  const m = /running\s*=\s*([A-Za-z_$][\w$]*)/.exec(src)
  if (!m) throw new Error('找不到 running 的赋值')
  if (m[1] === 'disk') throw new Error('running 直接取磁盘版本 —— 假升级识别失效')
})
t('[7b] 磁盘变了而 loaded 没变 → versionTriplet 必须报 restart-needed', () => {
  const r = versionTriplet({ disk: '0.1.34', installed: '0.1.34', running: '0.1.33' })
  eq(r.needRestart, true, 'needRestart')
  eq(r.runningStale, true, 'runningStale')
  eq(r.summary, 'restart-needed', 'summary')
})

// ─────────────────────────────────────────────────────────────
console.log('\n[8] 兼容性：源不在 ≠ 副本落后（从 npm 装的包里没有源码树）')
t('[8a] 源码路径不存在时不许谎报副本落后', () => {
  const dst = mkTmp('nosrc-dst')
  mkdirSync(join(dst, 'pkg'), { recursive: true })
  writeFileSync(join(dst, 'pkg', 'entry.js'), 'X')
  const mf = [{ src: join(mkTmp('nosrc-tmp'), 'definitely-missing.js'), prefix: 'pkg@', rel: 'pkg/entry.js' }]
  const r = compareManifest(mf, [{ root: dst, pkgName: 'pkg' }])
  eq(r.stale.length, 0, '源不在不能算落后') + eq(r.syncedKnown, false, 'syncedKnown（没比成不许报已同步）')
  eq(r.stale.length, 0, 'stale.length')
  eq(r.noSource.length, 1, 'noSource.length')
  rmSync(dst, { recursive: true, force: true })
})
t('[8b] compareTree 必须把 srcAbsent 与 dstAbsent 分开报', () => {
  const a = mkTmp('ab-a')                      // 源不存在
  const b = mkTmp('ab-b')
  const r1 = compareTree(join(a, 'nope.js'), join(b, 'nope.js'))
  eq(r1.srcAbsent, true, 'srcAbsent')
  eq(r1.dstAbsent, false, 'dstAbsent（源都不在，不能说副本缺文件）')
  // 源在、目标不在 → dstAbsent
  writeFileSync(join(a, 'real.js'), 'X')
  const r2 = compareTree(join(a, 'real.js'), join(b, 'real.js'))
  eq(r2.srcAbsent, false, 'srcAbsent2')
  eq(r2.missing.length, 1, 'missing2')
  rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true })
})
t('[8c] 包名前缀大小写不同（Windows 同一目录）不许误判落后', () => {
  const dst = mkTmp('ci-dst')
  mkdirSync(join(dst, 'pkg', 'dist'), { recursive: true })
  writeFileSync(join(dst, 'pkg', 'dist', 'a.js'), 'X')
  const srcDir = mkTmp('ci-src')
  writeFileSync(join(srcDir, 'a.js'), 'X')
  const mf = [{ src: join(srcDir, 'a.js'), prefix: 'pkg@', rel: 'PKG/dist/a.js' }]
  const r = compareManifest(mf, [{ root: dst, pkgName: 'pkg' }])
  eq(r.checked, 1, 'checked（大小写不同也要匹配上）')
  rmSync(dst, { recursive: true, force: true }); rmSync(srcDir, { recursive: true, force: true })
})

console.log('\n[9] 副本发现：不写死发行版 / 不重复计数 / 残留不报落后')
t('[9a] DSH 家目录候选不写死 dsh-desktop，且优先看 DSH_HOME', () => {
  const old = process.env.DSH_HOME
  const oldAppData = process.env.APPDATA
  process.env.DSH_HOME = 'X:/fake-dsh-home'
  process.env.APPDATA = 'X:/fake-appdata'
  try {
    const c = dshHomeCandidates()
    eq(c[0].replace(/\\/g, '/'), 'X:/fake-dsh-home', '候选首位应是 DSH_HOME')
    ok('包含 dsh-desktop 兜底', c.some((p) => /dsh-desktop/i.test(p)))
    ok('包含 ~/.dsh 兜底', c.some((p) => /\.dsh$/i.test(p.replace(/\\/g, '/'))))
  } finally {
    if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old
    if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData
  }
})
t('[9b] 没人指向的残留副本不参与"落后"判定', () => {
  const dst = mkTmp('orph-dst')
  mkdirSync(join(dst, 'pkg'), { recursive: true })
  writeFileSync(join(dst, 'pkg', 'entry.js'), 'OLD')
  const srcDir = mkTmp('orph-src')
  writeFileSync(join(srcDir, 'entry.js'), 'NEW')
  const mf = [{ src: join(srcDir, 'entry.js'), prefix: 'pkg@', rel: 'pkg/entry.js' }]
  const r = compareManifest(mf, [{ root: dst, pkgName: 'pkg', linked: false, profileName: 'x' }])
  eq(r.stale.length, 0, '残留副本不该让人以为必须同步') + eq(r.syncedKnown, false, 'syncedKnown')
  eq(r.stale.length, 0, 'stale.length')
  eq(r.orphans.length, 1, 'orphans.length')
  rmSync(dst, { recursive: true, force: true }); rmSync(srcDir, { recursive: true, force: true })
})
t('[9c] 活的副本落后必须照报', () => {
  const dst = mkTmp('live-dst')
  mkdirSync(join(dst, 'pkg'), { recursive: true })
  writeFileSync(join(dst, 'pkg', 'entry.js'), 'OLD')
  const srcDir = mkTmp('live-src')
  writeFileSync(join(srcDir, 'entry.js'), 'NEW')
  const mf = [{ src: join(srcDir, 'entry.js'), prefix: 'pkg@', rel: 'pkg/entry.js' }]
  const r = compareManifest(mf, [{ root: dst, pkgName: 'pkg', linked: true, profileName: 'x' }])
  eq(r.synced, false, 'synced（活的副本落后必须报）')
  eq(r.stale.length, 1, 'stale.length')
  rmSync(dst, { recursive: true, force: true }); rmSync(srcDir, { recursive: true, force: true })
})

console.log('\n' + (fails.length
  ? 'selftest-selfupdate: 通过 ' + pass + ' 项，失败 ' + fails.length + ' 项\n  ' + fails.join('\n  ')
  : 'selftest-selfupdate: 通过 ' + pass + ' 项，失败 0 项'))
process.exitCode = fails.length ? 1 : 0