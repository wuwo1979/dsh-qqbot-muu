#!/usr/bin/env node
// 小天才旧 c2c:<xtcId> → xtc:c2c:<xtcId> 的身份隔离迁移。
// 用法：node scripts/migrate-identity-scopes.mjs [--data-root <dshqqbot>] [--apply] [--allow-online]
// 默认只读 dry-run；--apply 前自动备份 memory.db；无法确认归属的旧行移入 ambiguous:c2c:<id> 隔离保留。
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d }
const DATA_ROOT = resolve(argOf('--data-root', process.env.QQBOT_MEMORY_DATA_ROOT || join(REPO, 'dshqqbot')))
const APPLY = argv.includes('--apply')
const allowOnline = argv.includes('--allow-online')

if (APPLY && !allowOnline) {
  const hbFile = join(DATA_ROOT, '.qqbot', 'gateway-heartbeat.json')
  if (existsSync(hbFile)) {
    let alive = false
    try {
      const hb = JSON.parse(readFileSync(hbFile, 'utf8'))
      if (Number.isSafeInteger(hb.pid) && hb.pid > 1) { try { process.kill(hb.pid, 0); alive = true } catch (e) { alive = e.code !== 'ESRCH' } }
      if (Number.isFinite(Date.parse(hb.at)) && Date.now() - Date.parse(hb.at) < 15000) alive = true
    } catch { /* 坏心跳按未知处理，不因它误判在线 */ }
    if (alive) {
      console.error('网关心跳仍在：请先停旧写入进程，或确认后用 --allow-online 显式强制执行（迁移期间旧进程写回可能重新污染旧 scope）。')
      process.exit(2)
    }
  }
}

const { migrateIdentityScopes, planIdentityMigration } = await import(pathToFileURL(join(REPO, 'dshqqbot/.qqbot-extensions/lib/identity-migration.mjs')).href)
const out = APPLY ? migrateIdentityScopes(DATA_ROOT, { apply: true }) : planIdentityMigration(DATA_ROOT)
if (!out.ok) { console.error(out.error || '迁移规划失败'); process.exit(1) }
console.log(`数据根：${DATA_ROOT}`)
console.log(APPLY ? '模式：APPLY（会写库，已先备份）' : '模式：dry-run（只读；加 --apply 才写）')
if (!out.plans.length) console.log('没有需要迁移的旧小天才数字 scope。')
for (const p of out.plans) {
  console.log(`  ${p.legacy} → ${p.ambiguous ? p.quarantine + '（隔离保留）' : p.target}  [chat xtc=${p.chatXtc}, 其它表=${p.otherRows}${p.reasons.length ? '; QQ证据=' + p.reasons.join(',') : ''}]`)
}
if (APPLY && out.applied) console.log(`已迁移 ${out.changed} 行；备份：${out.backup.split(/[\\/]/).pop()}`)
