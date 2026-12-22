import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

// 2026-12-22：测试用合成 openid + 临时数据根，不再读本机 settings / group-tiers。
// 干净 checkout（没有 private-people / data）和 CI 都能跑，也不会碰真实账号。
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
const root = mkdtempSync(join(tmpdir(), 'qqbot-privacy-audit-'))
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
writeFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify({
  priority: ['group:' + G], priorityPeople: [BABA, MAMA, CARE3],
}))

let pass=0,fail=0
const ok=(n,c,x='')=>{ if(c){pass++;console.log('  ✅ '+n+(x?'  '+x:''))}else{fail++;console.log('  ❌ '+n+(x?'  '+x:''))} }

console.log('=== A. 名单动态读取 ===')
const mk=(o,sc='group')=>HM.viewerOf({caps:{owners,scope:sc,peerId:G,user:{}},actorOpenid:o,replyTarget:{scope:sc,targetId:sc==='c2c'?o:G,msgId:'x'}},root)
ok('爸爸 isCare', mk(BABA).isCare===true)
ok('妈妈 isCare', mk(MAMA).isCare===true)
ok('第三位 isCare', mk(CARE3).isCare===true, CARE3)
ok('陌生人 !isCare', mk(STR).isCare===false)
ok('canSeePrivate 爸爸', HM.canSeePrivate(mk(BABA))===true)
ok('canSeePrivate 第三位', HM.canSeePrivate(mk(CARE3))===true)
ok('canSeePrivate 陌生人', HM.canSeePrivate(mk(STR))===false)
ok('空 openid !canSeePrivate', HM.canSeePrivate(mk(''))===false)

console.log('')
console.log('=== B. 判定顺序（名单优先）===')
const d=(who,prompt,asked,sc='group')=>HM.decideVisibility({argsPrivacy:asked,prompt,cfg,viewer:mk(who,sc)})
const PMA='画一个女孩举着牌子写着「妈妈辛苦啦」', PPH='一张我和妈妈的合照，真人照片', PPL='画一只鲸鱼在海里游'
ok('名单内+公开+普通 → 公开', d(CARE3,PPL,'public').private===false)
ok('名单内+公开+合照 → 私密', d(CARE3,PPH,'public').private===true, d(CARE3,PPH,'public').reason)
ok('名单内+私密 → 私密', d(CARE3,PPL,'private').private===true)
ok('名单外+合照+public → 私密', d(STR,PPH,'public').private===true)
ok('名单外+妈妈牌 → 公开', d(STR,PMA,'public').private===false)
ok('名单内+妈妈牌+不传 → 公开', d(BABA,PMA,undefined).private===false)

console.log('')
console.log('=== C. 私密目标只发本人私聊 ===')
const v3=mk(CARE3,'group')
const tgt=HM.privateTargetOf(v3)
ok('目标 scope 是 c2c', tgt&&tgt.scope==='c2c')
ok('目标就是请求者本人', tgt&&tgt.targetId===CARE3)
ok('目标不是群', tgt&&tgt.targetId!==G)
ok('空 openid 无目标', HM.privateTargetOf(mk(''))===null)

console.log('')
console.log('=== D. 关键词表 ===')
const kw=HM.privacyConfigOf(cfg)
ok('强词不含 妈妈', !kw.keywords.includes('妈妈'))
ok('强词不含 爸爸', !kw.keywords.includes('爸爸'))
ok('强词含 自拍', kw.keywords.includes('自拍'))
ok('强词含 合照', kw.keywords.includes('合照'))
ok('promptLooksPrivate 妈妈牌=false', HM.promptLooksPrivate(PMA,cfg)===false)
ok('promptLooksPrivate 合照=true', HM.promptLooksPrivate(PPH,cfg)===true)

console.log('')
console.log('  通过 '+pass+' / 失败 '+fail)
rmSync(root, { recursive: true, force: true })
process.exit(fail?1:0)
