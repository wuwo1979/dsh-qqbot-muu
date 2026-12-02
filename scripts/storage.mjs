#!/usr/bin/env node
/**
 * storage.mjs —— 统一管理 qqbot 的「过程性文件」（2026-11-30）
 *
 * 问题：截图 → OCR（微信 / 小天才 / qqbot 换 IP）、ffmpeg 转码、TTS 临时 wav、自检沙箱……
 *   各自往仓库根 / %TEMP% 丢文件，越积越多，和模型文件一样散。
 * 做法：所有目录在 config/storage.json 里声明（谁、放哪、留几天、能不能自动删），
 *   这里只做三件事：list（分区表）、stats（占多大）、clean（按 TTL 删过期文件）。
 *
 *   node scripts/storage.mjs list
 *   node scripts/storage.mjs stats [--json]
 *   node scripts/storage.mjs clean [--area vision,tmp] [--older-than 3] [--dry-run]
 *
 * 安全：只删 ttlDays>0 且 autoClean=true 的区域；模型 / 产出 / 凭证 / 归档永不自动删。
 *   删之前把清单写到 out/reports/storage-clean-<时间>.json，可追溯。
 */
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, mkdirSync, writeFileSync, rmdirSync } from 'node:fs'
import { dirname, join, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CFG = (() => {
  try { return JSON.parse(readFileSync(join(ROOT, 'config', 'storage.json'), 'utf8')) } catch { return { areas: [] } }
})()
/**
 * 数据根（2026-12-01）：过程性文件大部分不在仓库根，而在 `{dataRoot}/.qqbot/...`
 * （截图 OCR 缓存、引用图、视频卡封面、记忆库每日备份…）。分区表里用 `@data/xxx`
 * 表示"相对数据根"，这里统一解析：
 *   环境变量 QQBOT_DATA_ROOT > {仓库根}/dshqqbot（有就用） > 仓库根。
 */
const DATA_ROOT = (() => {
  const env = String(process.env.QQBOT_DATA_ROOT || '').trim()
  if (env) return env
  const guess = join(ROOT, 'dshqqbot')
  try { if (statSync(guess).isDirectory()) return guess } catch { /* 没有就用仓库根 */ }
  return ROOT
})()

const argv = process.argv.slice(2)
const cmd = argv[0] || 'list'
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
const flag = (k) => argv.includes('--' + k)

/** glob → RegExp（只支持 ** 和 *，够用且不引第三方依赖） */
function globToRe(g) {
  const norm = String(g).replace(/\\/g, '/')
  let re = ''
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]
    if (ch === '*' && norm[i + 1] === '*') { re += '.*'; i += 1 }
    else if (ch === '*') re += '[^/]*'
    else if ('\\^$.|?+()[]{}'.includes(ch)) re += '\\' + ch
    else re += ch
  }
  return new RegExp('^' + re + '$')
}

function walk(base, depth = 0, out = []) {
  if (depth > 8) return out
  let ents = []
  try { ents = readdirSync(base, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    const p = join(base, e.name)
    if (e.isDirectory()) { out.push({ p, dir: true }); walk(p, depth + 1, out) }
    else if (e.isFile()) { try { out.push({ p, dir: false, size: statSync(p).size, mtime: statSync(p).mtimeMs }) } catch { /* 跳过 */ } }
  }
  return out
}

const toPosix = (p) => String(p).replace(/\\/g, '/')

/** 展开一个分区 → 文件列表 */
function collect(area) {
  const rows = []
  // fromRegistry：不遍历磁盘（.models 有几十万个分片，走一遍要几分钟），直接读注册表汇总
  if (area.fromRegistry) {
    try {
      const reg = JSON.parse(readFileSync(join(ROOT, 'config', 'models.registry.json'), 'utf8'))
      const list = Array.isArray(reg.models) ? reg.models : []
      const bytes = Math.round(Number(reg.total_gb || 0) * 1024 ** 3)
      return [{ p: '.models', size: bytes, mtime: 0, area: area.id, synthetic: list.length }]
    } catch { return [] }
  }
  if (area.globs) {
    // `@data/…` → 数据根；其余 → 仓库根。同一个 top 目录只 walk 一次。
    const bases = new Map() // `${base}|${top}` → { base, top, pats:[] }
    for (const g of area.globs) {
      const isData = String(g).startsWith('@data/')
      const base = isData ? DATA_ROOT : ROOT
      const pat = isData ? String(g).slice(6) : String(g)
      const top = pat.split('/')[0]
      const k = base + '|' + top
      const cur = bases.get(k) || { base, top, pats: [] }
      cur.pats.push(globToRe(pat))
      bases.set(k, cur)
    }
    for (const { base, top, pats } of bases.values()) {
      const abs = join(base, top)
      if (!existsSync(abs)) continue
      const files = walk(abs)
      for (const f of files) {
        if (f.dir) continue
        const rel = toPosix(relative(base, f.p))
        if (pats.some((re) => re.test(rel))) rows.push({ ...f, area: area.id })
        if (rows.length > 50000) return rows
      }
    }
  }
  for (const pat of area.osTemp || []) {
    const abs = join(tmpdir())
    let ents = []
    try { ents = readdirSync(abs, { withFileTypes: true }) } catch { /* ignore */ }
    const re = new RegExp('^' + String(pat).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
    for (const e of ents) {
      if (!re.test(e.name)) continue
      const p = join(abs, e.name)
      const files = e.isDirectory() ? walk(p) : [{ p, dir: false }]
      for (const f of files) {
        if (f.dir) continue
        try { const st = statSync(f.p); rows.push({ p: f.p, size: st.size, mtime: st.mtimeMs, area: area.id }) } catch { /* ignore */ }
      }
    }
  }
  return rows
}

function human(n) {
  const b = Number(n || 0)
  if (b > 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + 'GB'
  if (b > 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + 'MB'
  return Math.max(0, Math.round(b / 1024)) + 'KB'
}

function allStats() {
  const out = []
  for (const area of CFG.areas || []) {
    const files = collect(area)
    const bytes = files.reduce((s, f) => s + (f.size || 0), 0)
    const count = files.length && files[0].synthetic ? files[0].synthetic : files.length
    out.push({ id: area.id, name: area.name, files: count, bytes, ttlDays: area.ttlDays, autoClean: !!area.autoClean, desc: area.desc, items: files })
  }
  return out
}

if (cmd === 'list') {
  console.log('\n=== 存储分区（config/storage.json）===\n')
  for (const a of CFG.areas || []) {
    console.log(`${String(a.ttlDays || 0).padStart(3)}天 ${a.autoClean ? '可清理' : '只统计'}  ${a.id.padEnd(12)} ${a.name}`)
    console.log(`         ${a.globs ? a.globs.join(' , ') : (a.osTemp || []).map((x) => '%TEMP%/' + x).join(' , ')}`)
    if (a.desc) console.log(`         ${a.desc}`)
  }
  console.log('')
  process.exit(0)
}

if (cmd === 'stats') {
  const rows = allStats()
  if (flag('json')) { console.log(JSON.stringify(rows.map(({ items, ...r }) => r), null, 2)); process.exit(0) }
  console.log('\n=== 占用 ===\n')
  let total = 0
  for (const r of rows) {
    total += r.bytes
    console.log(`${r.files.toString().padStart(5)} 个  ${human(r.bytes).padStart(9)}  ${r.id.padEnd(12)} ${r.name}${r.autoClean ? '' : '（只统计）'}`)
  }
  console.log(`\n合计 ${human(total)}；可自动清理: ${human(rows.filter((r) => r.autoClean).reduce((s, r) => s + r.bytes, 0))}\n`)
  process.exit(0)
}

if (cmd === 'clean') {
  const dry = flag('dry-run')
  const jsonMode = flag('json')
  const only = String(arg('area', '')).split(',').map((x) => x.trim()).filter(Boolean)
  const olderThan = Number(arg('older-than', '0')) || 0
  const now = Date.now()
  const rows = allStats().filter((r) => (only.length ? only.includes(r.id) : r.autoClean))
  const deleted = []
  let freed = 0
  for (const r of rows) {
    const area = (CFG.areas || []).find((a) => a.id === r.id)
    if (!area || !area.autoClean) { if (!jsonMode) console.log(`- 跳过 ${r.id}（只统计，不自动删）`); continue }
    const ttl = olderThan || Number(area.ttlDays || 0)
    if (!ttl) { if (!jsonMode) console.log(`- 跳过 ${r.id}（没设 TTL）`); continue }
    const cutoff = now - ttl * 86400 * 1000
    // keepNewest：不管多旧都至少保留最新 N 份（记忆库每日备份这类"宁可多留"的分区）
    const keep = Number(area.keepNewest) || 0
    let items = r.items
    if (keep > 0 && items.length > keep) {
      items = items.slice().sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0)).slice(keep)
    }
    else if (keep > 0) {
      items = []
    }
    for (const f of items) {
      if (!f.mtime || f.mtime > cutoff) continue
      try {
        if (!dry) unlinkSync(f.p)
        deleted.push({ area: r.id, path: toPosix(isAbsolute(f.p) ? f.p : join(ROOT, f.p)), size: f.size || 0 })
        freed += f.size || 0
      } catch { /* 被占用就下次再删 */ }
    }
  }
  // 清理空目录（只碰可自动清理的分区，别去遍历 .models）
  if (!dry) {
    for (const area of CFG.areas || []) {
      if (!area.autoClean) continue
      for (const g of area.globs || []) {
        const isData = String(g).startsWith('@data/')
        const base = isData ? DATA_ROOT : ROOT
        const top = join(base, (isData ? String(g).slice(6) : String(g)).split('/')[0])
        if (!existsSync(top)) continue
        for (const f of walk(top).sort((a, b) => b.p.length - a.p.length)) {
          if (!f.dir) continue
          try { if (readdirSync(f.p).length === 0) rmdirSync(f.p) } catch { /* ignore */ }
        }
      }
    }
  }
  const reportDir = join(ROOT, 'out', 'reports')
  if (!dry && deleted.length) {
    mkdirSync(reportDir, { recursive: true })
    const p = join(reportDir, 'storage-clean-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json')
    writeFileSync(p, JSON.stringify({ at: new Date().toISOString(), freed, count: deleted.length, items: deleted }, null, 1), 'utf8')
    if (!flag('json')) console.log(`\n清单已写入 ${toPosix(relative(ROOT, p))}`)
  }
  if (flag('json')) {
    // 2026-11-30：给设置页「缓存清理」按钮用（host 直接 parse）
    console.log(JSON.stringify({ ok: true, dry, freed, count: deleted.length, deleted }))
    process.exit(0)
  }
  console.log(`\n${dry ? '（演练，没删）' : ''}清理 ${deleted.length} 个文件，释放 ${human(freed)}`)
  process.exit(0)
}

console.error('用法: node scripts/storage.mjs list | stats [--json] | clean [--area vision,tmp] [--older-than 3] [--dry-run]')
process.exit(1)
