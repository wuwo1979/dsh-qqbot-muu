import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

// 2026-12-22：用合成 openid + 临时数据根，干净 checkout / CI 都能跑，不读本机私有配置。
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions')

const HM = await import(pathToFileURL(join(EXT, 'lib', 'privacy-media.mjs')).href + '?v=' + Date.now())
const cfg=JSON.parse(readFileSync(EXT+'/draw-config.json','utf8'))
const BABA = '11111111111111111111111111111111'
const MAMA = '22222222222222222222222222222222'
const CARE3 = '33333333333333333333333333333333'
const STR = '11111111111111111111111111111112'
const G = 'AAAABBBBCCCCDDDD0000111122223333'
const owners = [BABA, MAMA]
const tiers = { priority: ['group:' + G], priorityPeople: [BABA, MAMA, CARE3] }
const root = mkdtempSync(join(tmpdir(), 'qqbot-privacy-audit2-'))
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
writeFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify(tiers))

let pass=0,fail=0
const ok=(n,c,x='')=>{ if(c){pass++;console.log('  ✅ '+n+(x?'  '+x:''))}else{fail++;console.log('  ❌ '+n+(x?'  → '+x:''))} }

console.log('=== A. 双名单一致性（核心风险点）===')
const inOwners=(id)=>owners.includes(id)
const inCare=(id)=>tiers.priorityPeople.includes(id)
ok('爸爸 在 owners', inOwners(BABA))
ok('爸爸 在 priorityPeople', inCare(BABA))
ok('妈妈 在 owners', inOwners(MAMA))
ok('妈妈 在 priorityPeople', inCare(MAMA))
ok('第三位 在 priorityPeople', inCare(CARE3), CARE3)
console.log('     ⚠ 第三位在 priorityPeople 但不在 owners  ⇒ 靠 isCare 兜底，正常')
const ownerNotCare = owners.filter(o=>!inCare(o))
console.log('     owners 里不在 priorityPeople 的: ' + (ownerNotCare.length?ownerNotCare.join(','):'无（两套名单目前完全并行）'))

console.log('')
console.log('=== B. owners 传丢时会不会失效 ===')
const mk=(o,capsOwners,sc='group')=>HM.viewerOf({caps:{owners:capsOwners,scope:sc,peerId:G,user:{}},actorOpenid:o,replyTarget:{scope:sc,targetId:sc==='c2c'?o:G,msgId:'x'}},root)
ok('owners正常 → 爸爸 isOwner', mk(BABA,owners).isOwner===true)
const lost = mk(BABA,[])
ok('owners传丢 → 爸爸仍 isCare', lost.isCare===true, '靠 priorityPeople 兜住，不会失效')
ok('owners传丢 → 爸爸 canSeePrivate 仍 true', HM.canSeePrivate(lost)===true, '这是双名单的真实价值')
ok('owners传丢且不在priorityPeople → 失效', mk('AAAABBBBCCCCDDDD0000111122223333',[]).isCare===false && mk('AAAABBBBCCCCDDDD0000111122223333',[]).isOwner===false, '这种人才会掉权限')

console.log('')
console.log('=== C. known vs hasIdentity ===')
const vFull = mk(BABA,owners)
ok('群里 → known=true', vFull.known===true)
ok('群里 → hasIdentity=true', vFull.hasIdentity===true)
const vNoId = HM.viewerOf({caps:{owners,scope:'group',peerId:G,user:{}},replyTarget:{scope:'group',targetId:G}},root)
ok('群里但openid丢 → known=true（误导）', vNoId.known===true)
ok('群里但openid丢 → hasIdentity=false（准确）', vNoId.hasIdentity===false)
const vEmpty = HM.viewerOf({},root)
ok('空env → known=false', vEmpty.known===false)
ok('空env → hasIdentity=false', vEmpty.hasIdentity===false)

console.log('')
console.log('=== D. 判定矩阵（名单内三人 vs 陌生人）===')
const d=(who,pr,asked)=>HM.decideVisibility({argsPrivacy:asked,prompt:pr,cfg,viewer:mk(who,owners)})
const PPL='画一只鲸鱼', PPH='一张自拍合照'
for (const [nm,id] of [['爸爸',BABA],['妈妈',MAMA],['第三位',CARE3]]) {
  ok(nm+' 普通+public → 公开', d(id,PPL,'public').private===false)
  ok(nm+' 自拍+public → 私密', d(id,PPH,'public').private===true)
  ok(nm+' 普通+private → 私密', d(id,PPL,'private').private===true)
}
ok('陌生人 普通+public → 公开', d(STR,PPL,'public').private===false)
ok('陌生人 自拍+public → 私密', d(STR,PPH,'public').private===true)

console.log('')
console.log('=== E. 私密目标永远指向本人 ===')
for (const id of [BABA,MAMA,CARE3]) {
  const tgt=HM.privateTargetOf(mk(id,owners))
  ok('目标=本人且c2c', tgt.targetId===id && tgt.scope==='c2c')
}
ok('无身份 → 无目标', HM.privateTargetOf(HM.viewerOf({},root))===null)

console.log('')
console.log('  通过 '+pass+' / 失败 '+fail)
rmSync(root, { recursive: true, force: true })
process.exit(fail?1:0)
