#!/usr/bin/env node
/**
 * openid-audit.mjs —— 「openid ↔ 记录」核对（2026-12-01）
 *
 * 为什么要有：
 *   主人反馈「有用户记忆错乱」。查下来根源不是模型，而是**身份键对不上**：
 *     · 早期私聊把 QQ 号当 scope（c2c:<QQ号>），后来微信桥又用 wxid、
 *       QQ 现在给的是 openid（c2c:<32位openid>）—— 同一个人在库里被拆成好几份记忆；
 *     · 昵称兜底值（对方/群友）把不同人的画像混在一起；
 *     · 甚至出现 self / bot / x 这种伪 sender_id。
 *   这个脚本只读地跑一遍 memory.db，把人、scope、消息数、记忆数摆在一起，
 *   同一昵称跨 scope / 同一 openid 多昵称 / 纯数字 scope / 幽灵记忆 全部标出来。
 *
 * 用法：
 *   node scripts/openid-audit.mjs                 # 读默认数据根
 *   node scripts/openid-audit.mjs --json          # 机器可读（设置页用）
 *   node scripts/openid-audit.mjs --data <root>   # 指定数据根
 *   node scripts/openid-audit.mjs --merge-scope c2c:<QQ号>=c2c:<openid> --apply
 *                                                 # 把一个人分裂出去的 scope 并回来（会先备份）
 */
import { existsSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const requireSqlite = createRequire(import.meta.url)

const PRETTY_BOT = new Set(['小蓝', 'self', 'bot', '她'])
const PSEUDO_ID = new Set(['self', 'bot', 'x', '对方', '群友', '未知', ''])

export function defaultDbPath(repoRoot) {
  const cands = []
  const env = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim()
  if (env) cands.push(join(env, '.qqbot', 'memory.db'))
  if (repoRoot) cands.push(join(repoRoot, 'dshqqbot', '.qqbot', 'memory.db'))
  cands.push(join(process.cwd(), 'dshqqbot', '.qqbot', 'memory.db'))
  return cands.find((p) => { try { return existsSync(p) } catch { return false } }) || cands[0]
}

function openDb(dbPath, readOnly) {
  // 延迟 require：老 Node（<22.5）没有 node:sqlite，报错也只影响这一个功能
  const { DatabaseSync } = requireSqlite('node:sqlite')
  return new DatabaseSync(dbPath, { readOnly })
}

const isNumericId = (s) => /^\d{5,12}$/.test(String(s || ''))
const isOpenid = (s) => /^[0-9A-F]{32}$/i.test(String(s || ''))
const isWxid = (s) => /^wxid_/i.test(String(s || ''))

/** 只读核对；返回 { ok, dbPath, scopes, people, issues, stats } */
export function auditIdentity(dbPath) {
  if (!existsSync(dbPath)) return { ok: false, error: `找不到 memory.db：${dbPath}` }
  const db = openDb(dbPath, true)
  const all = (sql) => { try { return db.prepare(sql).all() } catch { return [] } }
  const people = all(`select scope, sender_id, sender, count(*) c, min(ts) f, max(ts) l
                        from chat where sender_id is not null and sender_id <> ''
                       group by scope, sender_id`)
  const memByScope = new Map(all('select scope, count(*) c from mem group by scope').map((r) => [String(r.scope), r.c]))
  const chatByScope = new Map(all('select scope, count(*) c from chat group by scope').map((r) => [String(r.scope), r.c]))
  const scopes = [...new Set([...chatByScope.keys(), ...memByScope.keys()])].sort().map((s) => ({
    scope: s,
    chat: chatByScope.get(s) || 0,
    mem: memByScope.get(s) || 0,
  }))

  // 同一个人的多份身份：按 sender_id 聚合，记录它出现在哪些 scope、用过哪些名字
  const byId = new Map()
  for (const p of people) {
    const id = String(p.sender_id)
    const e = byId.get(id) || { id, names: new Set(), scopes: new Set(), chat: 0, lastTs: 0 }
    if (p.sender) e.names.add(String(p.sender))
    e.scopes.add(String(p.scope))
    e.chat += Number(p.c) || 0
    e.lastTs = Math.max(e.lastTs, Number(p.l) || 0)
    byId.set(id, e)
  }
  const byName = new Map()
  for (const e of byId.values()) {
    for (const n of e.names) {
      if (PRETTY_BOT.has(n) || PSEUDO_ID.has(n)) continue
      const list = byName.get(n) || []
      list.push(e.id)
      byName.set(n, list)
    }
  }

  const issues = []
  for (const [name, ids] of byName) {
    if (ids.length > 1) {
      issues.push({
        level: 'warn', kind: 'name-split',
        msg: `昵称「${name}」对应 ${ids.length} 个身份键，记忆可能被拆开（多半是 QQ号/openid/wxid 各存了一份）`,
        ids,
      })
    }
  }
  for (const e of byId.values()) {
    if (PSEUDO_ID.has(e.id)) {
      issues.push({ level: 'warn', kind: 'pseudo-id', msg: `身份键是占位值「${e.id}」，这些记录没法归属到具体的人`, ids: [e.id] })
    }
    const real = [...e.names].filter((n) => !PSEUDO_ID.has(n))
    if (real.length > 1) {
      issues.push({ level: 'info', kind: 'multi-alias', msg: `身份 ${e.id.slice(0, 8)}… 有多个昵称：${real.join(' / ')}`, ids: [e.id] })
    }
    if (e.scopes.size > 1) {
      issues.push({
        level: 'warn', kind: 'multi-scope',
        msg: `${[...real][0] || e.id} 同时出现在 ${e.scopes.size} 个 scope（${[...e.scopes].join(' , ')}），私聊/群聊记忆没有统一`,
        ids: [e.id],
      })
    }
  }
  for (const s of scopes) {
    const tail = String(s.scope).split(':').pop()
    if (isNumericId(tail)) {
      const same = [...byName.entries()].find(([, ids]) => ids.includes(tail))
      issues.push({
        level: 'warn', kind: 'numeric-scope',
        msg: `scope ${s.scope} 用的是 QQ 号（不是 openid）${same ? `，同名身份还有 ${same[1].filter((x) => x !== tail).join(' , ')}` : ''} → 换号/换端后会变成"另一个人"`,
        ids: same ? same[1] : [tail],
      })
    }
    if (isWxid(tail) && String(s.scope).startsWith('c2c:')) {
      issues.push({ level: 'warn', kind: 'cross-channel', msg: `微信 id ${tail} 出现在 QQ 私聊 scope 里（跨渠道合并，需确认是否有意）`, ids: [tail] })
    }
    if (s.mem > 0 && s.chat === 0) {
      issues.push({ level: 'info', kind: 'ghost-mem', msg: `scope ${s.scope} 有 ${s.mem} 条记忆但没有任何聊天记录（孤儿记忆）`, ids: [s.scope] })
    }
  }

  const peopleOut = [...byId.values()]
    .map((e) => {
      const sc = [...e.scopes]
      return {
        id: e.id,
        names: [...e.names],
        scopes: sc,
        chat: e.chat,
        mem: sc.reduce((a, s) => a + (memByScope.get(s) || 0), 0),
        lastTs: e.lastTs,
        pseudo: PSEUDO_ID.has(e.id),
      }
    })
    .sort((a, b) => b.chat - a.chat)

  return {
    ok: true,
    dbPath,
    stats: { scopes: scopes.length, people: peopleOut.length, chat: [...chatByScope.values()].reduce((a, b) => a + b, 0), mem: [...memByScope.values()].reduce((a, b) => a + b, 0) },
    scopes,
    people: peopleOut,
    issues,
  }
}

/** 把 from 这个 scope 的所有记录并到 to（可选，需显式 --apply） */
export function mergeScope(dbPath, from, to, apply) {
  if (!from || !to || from === to) throw new Error('用法：--merge-scope <旧scope>=<新scope>')
  if (!apply) return { ok: true, dryRun: true, from, to }
  const bak = `${dbPath}.bak-merge-${Date.now()}`
  copyFileSync(dbPath, bak)
  const db = openDb(dbPath, false)
  const tables = ['chat', 'mem', 'mem_tag', 'mem_entity', 'mem_edge', 'mem_gist', 'mem_link', 'belief', 'persona', 'mem_channel']
  const moved = {}
  db.exec('BEGIN')
  try {
    for (const t of tables) {
      try {
        const r = db.prepare(`UPDATE ${t} SET scope = ? WHERE scope = ?`).run(to, from)
        moved[t] = Number(r?.changes ?? 0)
      } catch { moved[t] = 0 }
    }
    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw e
  }
  return { ok: true, applied: true, from, to, moved, backup: bak }
}

function fmt(ts) {
  if (!ts) return '-'
  const d = new Date(ts > 1e12 ? ts : ts * 1000)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function main(argv) {
  const args = argv.slice(2)
  const has = (k) => args.includes(k)
  const val = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
  const dataRoot = val('--data')
  const dbPath = dataRoot ? join(resolve(dataRoot), '.qqbot', 'memory.db') : defaultDbPath(process.cwd())
  const mergeIdx = args.indexOf('--merge-scope')
  if (mergeIdx >= 0) {
    const [from, to] = String(args[mergeIdx + 1] || '').split('=')
    const r = mergeScope(dbPath, from, to, has('--apply'))
    console.log(JSON.stringify(r, null, 2))
    if (!r.applied) console.log('\n（这是预演。确认无误后加 --apply 真合并；合并前会自动备份）')
    return
  }
  const r = auditIdentity(dbPath)
  if (has('--json')) { console.log(JSON.stringify(r, null, 2)); return }
  if (!r.ok) { console.error(r.error); process.exitCode = 2; return }
  console.log(`数据：${r.dbPath}`)
  console.log(`scope ${r.stats.scopes} 个 · 身份 ${r.stats.people} 个 · 聊天 ${r.stats.chat} 条 · 记忆 ${r.stats.mem} 条\n`)
  console.log('身份'.padEnd(34) + '昵称'.padEnd(18) + 'scope'.padEnd(8) + '消息'.padStart(6) + '记忆'.padStart(6) + '  最后')
  for (const p of r.people.slice(0, 40)) {
    const id = p.pseudo ? `⚠ ${p.id}` : p.id
    console.log(
      String(id).padEnd(34) +
      (p.names.join('/').slice(0, 16) || '-').padEnd(18) +
      String(p.scopes.length).padEnd(8) +
      String(p.chat).padStart(6) + String(p.mem).padStart(6) + '  ' + fmt(p.lastTs),
    )
  }
  console.log(`\n可疑项 ${r.issues.length} 条：`)
  for (const it of r.issues) console.log(`  [${it.level}] ${it.msg}`)
}

if (process.argv[1] && /openid-audit\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))) main(process.argv)
