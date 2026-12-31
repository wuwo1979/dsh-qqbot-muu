// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * person-link.mjs — 跨渠道「同一个人」归并（读侧并集 + 写侧规范 scope）
 *
 * 与 person-registry.mjs 的区别：那个管 QQ 群昵称 → personId（防改名串号），
 * 这个管「微信 wxid / QQ openid / 小天才腕表 id 其实是同一个人」。
 *
 * ★ 2026-12-30 跨渠道身份隔离（0.1.39 P1）：
 *   以前独立的小天才联系人也会落到 `c2c:<xtcId>`；QQ 数字联系人同样是 `c2c:<数字>`，
 *   于是同一数字 ID 的 QQ 与小天才共用一个 scope，记忆/画像/补回/发送全部串读。
 *   现在：
 *     · 纯数字 ID 不再是跨平台身份证据；只有 people.json 显式 qqId 或 persons.json
 *       人工覆盖层（显式把平台别名写在同一个 person 下）才允许合并；
 *     · 没有显式绑定的独立小天才联系人写 `xtc:c2c:<xtcId>`，永不与 `c2c:<数字>` 复用；
 *     · aliasesFor 按 scope 的平台前缀限定：裸 `c2c:<数字>` 只解析 QQ 身份，
 *       绝不会因为同数字的 xtc 别名而把小天才 scope 并进来；
 *     · 旧库里的 `c2c:<xtcId>` 由 identity-migration.mjs 离线迁移/隔离；
 *       读侧只在明确知道来源（chat.src=xtc*）时兼容旧行，不把裸 c2c 数字交给通用记忆库。
 *
 * 为什么不在 chat 表里批量 UPDATE scope：
 *   chat 的主键 fp 含 scope（id:<scope>:<msgId> / h:sha1(scope|...)），
 *   旧实现怕撞主键丢历史；现在迁移逻辑按表处理并保留冲突行到隔离 scope，不静默删除。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { repoRoot } from './repo-root.mjs'

const CACHE_MS = 10_000
const cache = new Map() // dataRoot -> { at, stamp, reg }

export const XTC_SCOPE_PREFIX = 'xtc:c2c:'
export const AMBIGUOUS_SCOPE_PREFIX = 'ambiguous:c2c:'

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}
function mtime(p) {
  try { return statSync(p).mtimeMs } catch { return 0 }
}

/** 看起来像「平台 id」而不是昵称 */
function looksLikeId(a) {
  const s = String(a || '')
  return /^\d{5,}$/.test(s) || /^[0-9A-Fa-f]{16,}$/.test(s) || /^wxid_/.test(s) || /^xtc_/.test(s)
}

/** 小天才的规范 scope（平台命名空间；不与 QQ 的 c2c:<数字> 复用） */
export function xtcScopeOf(xtcId) {
  const s = String(xtcId || '').trim()
  return s ? XTC_SCOPE_PREFIX + s : ''
}

/** 旧版小天才写过的无平台前缀 scope（仅用于按 src 过滤的兼容读取/离线迁移） */
export function legacyXtcScopeOf(xtcId) {
  const s = String(xtcId || '').trim()
  return s ? `c2c:${s}` : ''
}

/** 判断一个 scope 属于哪个渠道；无法判断返回空串 */
export function platformOfScope(scope) {
  const s = String(scope || '')
  if (s.startsWith('xtc:')) return 'xtc'
  if (s.startsWith('wechat-acct:') || s.startsWith('wechat:')) return 'wechat'
  if (s.startsWith('group:')) return 'qq'
  if (s.startsWith('c2c:')) return 'qq'
  if (s.startsWith('ambiguous:') || s.startsWith('quarantine:')) return 'unknown'
  return ''
}

/** 找仓库根：dataRoot 的上一级（<仓库根>），或环境变量，或已知路径 */
export function repoRootOf(dataRoot) {
  const cands = []
  if (process.env.QQBOT_REPO_ROOT) cands.push(String(process.env.QQBOT_REPO_ROOT))
  cands.push(dirname(String(dataRoot || '')))
  cands.push(__repoRoot() + "")
  for (const c of cands) {
    try { if (c && existsSync(join(c, 'wechat-bridge', 'people.json'))) return c } catch { /* ignore */ }
  }
  return dirname(String(dataRoot || '.'))
}

export function isGroupConv(id) {
  const s = String(id || '')
  return s.endsWith('@chatroom') || s.startsWith('group:') || s.startsWith('g:') || /@gid$/.test(s)
}

function uniq(a) { return [...new Set(a.filter(Boolean).map(String))] }

function emptyPerson(id) {
  return { id: String(id), name: '', relation: '', self: false, aliases: { qq: [], wechat: [], xtc: [] } }
}

function aliasAdd(p, kind, v) {
  const s = String(v || '').trim()
  if (!s || isGroupConv(s)) return
  const arr = p.aliases[kind] || (p.aliases[kind] = [])
  if (!arr.includes(s)) arr.push(s)
}

function buildReg(dataRoot) {
  const repo = repoRootOf(dataRoot)
  const wxPath = join(repo, 'wechat-bridge', 'people.json')
  const xtcPath = join(repo, 'xtc-bridge', 'people.json')
  const peersPath = join(String(dataRoot || '.'), '.qqbot', 'xtc-peers.json')
  const overlayPath = join(String(dataRoot || '.'), '.qqbot', 'persons.json')

  // 内部必须按平台分开建人：旧实现用裸 ID 当 key，`ensure(String(id))` 会让
  // 同数字的 XTC 联系人直接撞进 QQ 的 person。现在只有显式绑定才合并。
  const persons = new Map() // uid -> person
  const bind = new Map()     // `${platform}:${alias}` -> person（仅已显式/已知的平台归属）
  let seq = 0
  const newPerson = (uid) => {
    const p = emptyPerson('')
    p._uid = String(uid || `p_${Date.now().toString(36)}_${++seq}`)
    persons.set(p._uid, p)
    return p
  }
  const bindersOf = (platform, aliases) => {
    const out = []
    for (const a of aliases) {
      const p = bind.get(`${platform}:${String(a)}`)
      if (p && !out.includes(p)) out.push(p)
    }
    return out
  }
  const sameOrMerge = (list) => {
    const uniqP = uniqPersons(list)
    if (!uniqP.length) return null
    const keep = uniqP[0]
    for (const p of uniqP.slice(1)) mergeInto(keep, p)
    return keep
  }
  const uniqPersons = (list) => [...new Set(list.filter(Boolean))]
  const setBind = (p, platform, a) => {
    const s = String(a || '').trim()
    if (!s) return
    if (!p.aliases[platform].includes(s)) p.aliases[platform].push(s)
    bind.set(`${platform}:${s}`, p)
  }
  const rememberName = (p) => { /* name lookup is by explicit name index below */ }

  // 1) 微信人物库：wxid 是微信身份，qqId 是显式绑定（明确写着同一个人）
  const wx = readJson(wxPath)
  const wxPeople = Array.isArray(wx) ? wx : (wx?.people || [])
  for (const it of wxPeople) {
    const wxid = String(it?.wxid || it?.id || '').trim()
    if (!wxid || isGroupConv(wxid)) continue
    if (/小蓝自己的微信账号/.test(String(it?.relation || ''))) continue
    const qqId = String(it?.qqId || '').trim()
    const p = sameOrMerge(bindersOf('wechat', [wxid]).concat(qqId ? bindersOf('qq', [qqId]) : [])) || newPerson(`wechat:${wxid}`)
    if (!p.name) p.name = String(it?.name || it?.nick || '') || p.id
    if (!p.relation) p.relation = String(it?.relation || '')
    aliasAdd(p, 'wechat', wxid)
    bind.set(`wechat:${wxid}`, p)
    if (qqId) setBind(p, 'qq', qqId)
    rememberName(p)
  }

  // 2) 小天才人物库：xtcId/watchIds 只属 XTC；只有显式 qqId 才与 QQ 合并
  const xtc = readJson(xtcPath)
  const xtcPeople = Array.isArray(xtc) ? xtc : (xtc?.people || [])
  for (const it of xtcPeople) {
    const xid = String(it?.xtcId || it?.id || '').trim()
    const name = String(it?.name || it?.nick || '').trim()
    if (!xid && !name) continue
    const watchIds = (Array.isArray(it?.watchIds) ? it.watchIds : []).map((w) => String(w)).filter(Boolean)
    const qqId = String(it?.qqId || '').trim()
    const p = sameOrMerge(bindersOf('xtc', [xid, ...watchIds]).concat(qqId ? bindersOf('qq', [qqId]) : [])) || newPerson(`xtc:${xid || name}`)
    if (!p.name) p.name = name || p.id
    if (!p.relation) p.relation = String(it?.relation || '')
    if (xid) setBind(p, 'xtc', xid)
    for (const w of watchIds) setBind(p, 'xtc', w)
    if (qqId) setBind(p, 'qq', qqId)
    rememberName(p)
  }

  // 3) 腕表真实 id → 昵称。只查 XTC 自己的绑定，绝不按「数字相同」挂到 QQ/微信的人身上。
  const peers = readJson(peersPath)
  if (peers && typeof peers === 'object' && !Array.isArray(peers)) {
    for (const [id, name] of Object.entries(peers)) {
      const nm = String(name || '').trim()
      if (!/^\d{4,}$/.test(String(id)) || !nm) continue
      const p = bind.get(`xtc:${id}`) || newPerson(`xtc:${id}`)
      if (!p.name) p.name = nm
      setBind(p, 'xtc', id)
      rememberName(p)
    }
  }

  // 4) 人工覆盖层：只有显式写在同一个 person 下的平台别名才合并（人工确认的同人）
  const ov = readJson(overlayPath)
  for (const it of (Array.isArray(ov) ? ov : (ov?.persons || []))) {
    const aliases = { qq: (it?.aliases?.qq || []).map(String), wechat: (it?.aliases?.wechat || []).map(String), xtc: (it?.aliases?.xtc || []).map(String) }
    const candidates = []
    for (const k of ['qq', 'wechat', 'xtc']) candidates.push(...bindersOf(k, aliases[k]))
    let p = sameOrMerge(candidates)
    // 只按显式 ID/别名合并；绝不再按昵称兜底（同名不同人是最危险的串号来源）。
    if (!p) p = newPerson(`overlay:${String(it?.id || it?.name || `p_${Date.now().toString(36)}`)}`)
    if (it?.name && !p.name) p.name = String(it.name)
    if (it?.relation && !p.relation) p.relation = String(it.relation)
    for (const k of ['qq', 'wechat', 'xtc']) for (const a of aliases[k]) setBind(p, k, a)
    // overlay 的 id 字段本身只作为显式 person id；若带平台形状且未在 aliases 中，也按其形状绑定
    const oid = String(it?.id || '').trim()
    if (oid && !/^\d+$/.test(oid)) {
      if (/^[0-9A-Fa-f]{16,}$/.test(oid) && !aliases.qq.includes(oid)) setBind(p, 'qq', oid)
      else if (/^wxid_/.test(oid) && !aliases.wechat.includes(oid)) setBind(p, 'wechat', oid)
    }
    p._overlayId = String(it?.id || '').trim()
  }

  // 群会话不参与「人」的归并
  for (const p of [...persons.values()]) if (isGroupConv(p.id)) persons.delete(p._uid)

  function mergeInto(keep, drop) {
    for (const k of ['qq', 'wechat', 'xtc']) for (const a of drop.aliases[k]) aliasAdd(keep, k, a)
    if (!keep.relation) keep.relation = drop.relation
    if (!keep.name) keep.name = drop.name
    for (const [k, v] of bind) if (v === drop) bind.set(k, keep)
    persons.delete(drop._uid)
  }

  // 定规范 id：QQ 16+ hex/QQ 显式 id > wxid > 其他平台 id
  const pickId = (p) => {
    const qq = p.aliases.qq.find((a) => /^[0-9A-Fa-f]{16,}$/.test(a)) || p.aliases.qq[0]
    if (qq) return qq
    const wx = p.aliases.wechat.find((a) => a.startsWith('wxid_')) || p.aliases.wechat[0]
    if (wx) return wx
    const xtcId = p.aliases.xtc[0]
    if (xtcId) return xtcId
    return p._overlayId || p._uid
  }

  const out = []
  const byAlias = new Map()
  const qqScopes = new Map()
  const wechatScopes = new Map()
  const xtcScopes = new Map()
  for (const p of persons.values()) {
    p.aliases.qq = uniq(p.aliases.qq)
    p.aliases.wechat = uniq(p.aliases.wechat)
    p.aliases.xtc = uniq(p.aliases.xtc)
    p.id = pickId(p)
    const onlyXtc = !p.aliases.qq.length && !p.aliases.wechat.length
    if (onlyXtc && p.aliases.xtc.length) {
      // 独立小天才联系人：明确平台命名空间，永不等于裸 c2c:<数字>
      p.platform = 'xtc'
      p.scope = xtcScopeOf(p.id)
    } else {
      p.platform = p.aliases.qq.length ? 'qq' : 'wechat'
      p.scope = `c2c:${p.id}`
    }
    delete p._uid
    delete p._overlayId
    out.push(p)
    byAlias.set(p.scope, p)
    // 规范 scope 按平台归档；c2c:<id> 只解析 QQ/微信的规范人，不接受 xtc 别名
    if (p.scope === `c2c:${p.id}`) {
      // 只有该 person 至少有一个非 XTC 身份，才允许用 c2c:<id> 作为入口
      if (p.aliases.qq.length || p.aliases.wechat.length) qqScopes.set(p.scope, p)
      for (const a of p.aliases.wechat) wechatScopes.set(`wechat:${a}`, p)
    } else {
      // XTC 规范 scope
      xtcScopes.set(p.scope, p)
    }
    for (const a of p.aliases.qq) {
      byAlias.set(`qq:${a}`, p)
      qqScopes.set(`c2c:${a}`, p)
    }
    for (const a of p.aliases.wechat) {
      byAlias.set(`wechat:${a}`, p)
      wechatScopes.set(`wechat:${a}`, p)
      // 单微信 person 的规范 scope 是 c2c:<wxid>（历史兼容）；仍只按 wechat 别名归它
      if (p.scope === `c2c:${a}`) qqScopes.set(p.scope, p)
    }
    for (const a of p.aliases.xtc) {
      byAlias.set(`xtc:${a}`, p)
      byAlias.set(xtcScopeOf(a), p)
      xtcScopes.set(`xtc:${a}`, p)
      xtcScopes.set(xtcScopeOf(a), p)
      // 绝不为 xtc 别名写 c2c:<a> / 裸 <a> 到通用映射
    }
    // overlay 的显式 person id 作为规范入口（非跨平台数字）
    if (p.id && !/^\d{5,}$/.test(p.id)) byAlias.set(p.id, p)
  }
  return { persons: out, byAlias, qqScopes, wechatScopes, xtcScopes, files: [wxPath, xtcPath, peersPath, overlayPath] }
}

function regOf(dataRoot) { return loadPeople(dataRoot) }

/** 精确按 scope 找人（平台限定） */
function personOfScope(reg, scope) {
  const s = String(scope || '').trim()
  if (!s) return null
  if (s.startsWith('xtc:')) return reg.xtcScopes.get(s) || reg.byAlias.get(s) || null
  if (s.startsWith('wechat-acct:')) return null
  if (s.startsWith('wechat:')) return reg.wechatScopes.get(s) || reg.byAlias.get(s) || null
  if (s.startsWith('group:')) return null
  if (s.startsWith('c2c:')) return reg.qqScopes.get(s) || reg.byAlias.get(s) || null
  return reg.byAlias.get(s) || null
}

export function loadPeople(dataRoot) {
  const root = String(dataRoot || '.')
  const repo = repoRootOf(root)
  const stamp = [join(repo, 'wechat-bridge', 'people.json'), join(repo, 'xtc-bridge', 'people.json'),
    join(root, '.qqbot', 'xtc-peers.json'), join(root, '.qqbot', 'persons.json')].map(mtime).join('|')
  const hit = cache.get(root)
  if (hit && hit.stamp === stamp && Date.now() - hit.at < CACHE_MS) return hit.reg
  const reg = buildReg(root)
  cache.set(root, { at: Date.now(), stamp, reg })
  return reg
}

/** 按平台 id 找人，找不到 null（只查该平台自己的别名，不跨平台猜数字） */
export function personFor(dataRoot, platform, id) {
  const reg = loadPeople(dataRoot)
  const plat = String(platform || '').trim()
  const s = String(id || '').trim()
  if (!s || !plat) return null
  if (plat === 'xtc') {
    const raw = s.replace(/^xtc:c2c:/, '').replace(/^xtc:/, '')
    return reg.xtcScopes.get(s) || reg.byAlias.get(`xtc:${raw}`) || reg.xtcScopes.get(xtcScopeOf(raw)) || null
  }
  if (plat === 'qq') {
    const raw = s.replace(/^c2c:/, '').replace(/^qq:/, '')
    return reg.byAlias.get(`qq:${raw}`) || (reg.qqScopes.get(`c2c:${raw}`) || null)
  }
  if (plat === 'wechat') {
    const raw = s.replace(/^wechat:/, '')
    return reg.byAlias.get(`wechat:${raw}`) || reg.wechatScopes.get(`wechat:${raw}`) || null
  }
  return reg.byAlias.get(`${plat}:${s}`) || null
}

/**
 * 写侧规范 scope。
 *   小天才独立联系人 → xtc:c2c:<xtcId>（显式绑定的同人 → 绑定后的规范 scope）
 *   QQ 私聊、能对上人 → c2c:<personId>
 *   QQ 私聊、对不上   → c2c:<id>
 *   微信私聊、对不上   → wechat:<id>（旧版无账号参数）或 wechat-acct:<账号>:<id>
 *   群             → group:<id>（微信沿用 wechat:<id>，历史如此）
 */
export function scopeFor(dataRoot, platform, convId, opts = {}) {
  const s = String(convId || '').trim()
  if (!s) return ''
  if (platform === 'wechat' && opts.accountId && opts.accountId !== 'wechat-bridge') return 'wechat-acct:' + encodeURIComponent(opts.accountId) + ':' + s
  if (opts.isGroup || isGroupConv(s)) return platform === 'wechat' ? `wechat:${s}` : `group:${s}`
  if (platform === 'xtc') {
    if (s.startsWith('xtc:')) return s
    const p = personFor(dataRoot, 'xtc', s)
    if (p && p.scope) {
      // 独立 XTC person 的 p.scope 已是 xtc:c2c:id；只有显式绑定的人才会是共享的 c2c:<personId>
      return p.scope
    }
    return xtcScopeOf(s)
  }
  const p = personFor(dataRoot, platform, s)
  if (p) return p.scope
  if (platform === 'wechat') return `wechat:${s}`
  return `c2c:${s}`
}

/**
 * 读侧并集：这个 scope 背后的人还有哪些历史 scope（只收平台限定后的 id 形状，不收昵称）。
 * 裸 c2c: 只按 QQ/显式规范人解析，绝不会因同数字的 xtc 别名而并进小天才。
 */
export function aliasesFor(dataRoot, scope) {
  const s = String(scope || '').trim()
  if (!s) return []
  if (s.startsWith('wechat-acct:')) return [s]
  if (s.startsWith('group:') || isGroupConv(s)) return [s]
  if (s.startsWith('ambiguous:') || s.startsWith('quarantine:')) return [s]
  const reg = loadPeople(dataRoot)
  const p = personOfScope(reg, s)
  if (!p) return [s]
  const out = new Set([s])
  // 显式绑定/规范人本身共享一个 canonical scope（例如 QQ+微信显式 qqId → c2c:<openid>）
  if (p.scope) out.add(p.scope)
  for (const a of p.aliases.qq || []) {
    if (!looksLikeId(a) && !/^\d{5,}$/.test(String(a))) continue
    out.add(`c2c:${a}`)
  }
  for (const a of p.aliases.wechat || []) {
    if (!looksLikeId(a) && !String(a).startsWith('wxid_')) continue
    out.add(`wechat:${a}`)
    // 微信单人规范 scope 历史是 c2c:<wxid>，保留兼容
    if (p.scope === `c2c:${a}`) out.add(p.scope)
  }
  for (const a of p.aliases.xtc || []) {
    if (!looksLikeId(a) && !/^\d{4,}$/.test(String(a))) continue
    out.add(xtcScopeOf(a))
  }
  // 不要把裸 c2c:<xtcId> 当作 XTC 的读入口；旧数据由 identity-migration 迁移，
  // 或由明确知道来源（src=xtc*）的调用方用 legacyXtcScopeOf() 做兼容过滤读取。
  return [...out]
}

/** 给日志/提示用的名字（平台限定解析；不跨平台按数字猜） */
export function nameForScope(dataRoot, scope) {
  const s = String(scope || '')
  const reg = loadPeople(dataRoot)
  const p = personOfScope(reg, s)
  if (p?.name) return p.name
  return s.replace(/^(?:xtc:c2c:|xtc:|c2c:|wechat-acct:[^:]+:|wechat:|group:|ambiguous:c2c:|quarantine:c2c:)/, '')
}

export function listPersons(dataRoot) {
  return loadPeople(dataRoot).persons.slice()
}

/**
 * 给「个人画像/熟识度/信念」用的稳定身份键：
 *   · QQ → 沿用裸 id（兼容既有 card:<openid>/fam:<openid>）；
 *   · 独立小天才 → xtc:c2c:<id>；显式绑定到 QQ 的人 → 返回绑定的规范 person id（同人共享）；
 *   · 微信 → wechat:<wxid>。
 * 这样同一数字 ID 的 QQ 与小天才不会读写同一张全局印象卡。
 */
export function identityKeyFor(dataRoot, platform, id) {
  const plat = String(platform || 'qq').trim()
  const raw = String(id || '').trim()
  if (!raw) return ''
  if (plat === 'xtc') {
    if (raw.startsWith('xtc:c2c:') || raw.startsWith('xtc:')) return raw
    const p = personFor(dataRoot, 'xtc', raw)
    if (p && (p.aliases.qq.length || p.aliases.wechat.length) && p.id) return String(p.id)
    if (p && p.platform === 'xtc' && p.id) return xtcScopeOf(p.id)
    return xtcScopeOf(raw)
  }
  if (plat === 'wechat') return raw.startsWith('wechat:') ? raw : `wechat:${raw}`
  // QQ：旧键保持裸 id；若该 QQ id 是显式绑定人的 canonical id，也仍是同一个裸 id
  return raw.replace(/^c2c:/, '').replace(/^qq:/, '')
}

export default {
  repoRootOf, isGroupConv, loadPeople, personFor, scopeFor, aliasesFor, nameForScope, listPersons,
  xtcScopeOf, legacyXtcScopeOf, platformOfScope, identityKeyFor,
  XTC_SCOPE_PREFIX, AMBIGUOUS_SCOPE_PREFIX,
}
