import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { setPersonTier, setGroupTier, nameMapFor } from '../../dshqqbot/.qqbot-extensions/lib/group-tiers.mjs'
import { resetCareCache } from '../gateway/access-care.js'

export function careSnapshot(bot, change, shared = false) {
  const root = bot.cwd
  const file = join(root, '.qqbot-extensions', 'data', 'group-tiers.json')
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '{}'
  const doc = JSON.parse(raw)
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
      ['priority','priorityPeople','normal'].some(k => k in doc &&
      (!Array.isArray(doc[k]) || doc[k].some(v => typeof v !== 'string'))))
    throw Error('名单格式异常')
  const revision = createHash('sha256').update(JSON.stringify([bot.id,bot.appId,root,shared,raw])).digest('hex')
  const ids = k => [...new Set((doc[k] || []).map(x=>x.trim().replace(k==='priority'?/^group:/:/^c2c:/,'' )).filter(Boolean))]
  const tiers = { priority:ids('priority'), priorityPeople:ids('priorityPeople') }
  if (change) {
    const {kind,id,on} = change
    if (change.revision !== revision) return {ok:false,error:'名单或账号已变更，请刷新确认'}
    if (!['group','person'].includes(kind) || typeof on !== 'boolean' || typeof id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return {ok:false,error:'无效对象'}
    const group = kind === 'group', key = group ? 'priority' : 'priorityPeople'
    if (tiers[key].includes(id) === on) return {ok:false,error:'状态已变化'}
    const result = group ? setGroupTier(root,[id],on?'priority':'normal') : setPersonTier(root,[id],on?'priority':'clear')
    if (!result.ok) return {ok:false,error:'写入失败'}
    resetCareCache()
    const after = careSnapshot(bot,null,shared)
    if (after.tiers[key].includes(id)!==on) return {ok:false,error:'名单回读不一致'}
    return after
  }
  return {ok:true,ns:bot.id,revision,shared,tiers,
    groupMode:bot.cfg.access?.groupMode || 'care',personMode:bot.cfg.access?.c2cMode || 'care',
    names:{group:nameMapFor(root,'group',tiers.priority),person:nameMapFor(root,'person',tiers.priorityPeople)}}
}
