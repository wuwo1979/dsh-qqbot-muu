import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const src=readFileSync('client/qqbot-settings.js','utf8')
const block=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)))
const render=new Function('state','it','esc','isOut','who',block('function careStarHtml(', '// END careStarHtml')+'\n'+block("var meta = '<span>' + esc(who)",'+ (it.tag ?')+';return meta')
const state={ns:'A',memPanel:{tiers:{priority:['group:G'],priorityPeople:['U']}},careTiers:{priority:['group:G'],priorityPeople:['U']},careNs:'A'}
const row=(sid,out=false)=>render(state,{sid},String,out,'test')
assert.match(row('U'),/data-on="1".*★/)
assert.match(row('V'),/data-on="0".*☆/)
assert.doesNotMatch(row('U',true),/data-chat-star/)
console.log('care rows PASS')
import {careSnapshot} from '../dist/features/care-dock.js'
import {accessScopeOf} from '../dist/gateway/access-care.js'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
state.careNs='B'
assert.match(row('U'),/disabled/)
const root=mkdtempSync(join(tmpdir(),'care-dock-'))
try {
  const bot={id:'A',appId:'A',cwd:root,cfg:{}}
  const file=join(root,'.qqbot-extensions','data','group-tiers.json')
  mkdirSync(join(root,'.qqbot-extensions','data'),{recursive:true})
  writeFileSync(file,JSON.stringify({priority:['group:G'],priorityPeople:['U']}))
  const allows=k=>accessScopeOf(k,'care',[],root).allow.at(-1)({message:{senderId:'U',groupOpenid:'G'}})
  const a=careSnapshot(bot)
  assert.ok(allows('group') && allows('c2c'))
  const change={revision:a.revision,kind:'person',id:'U',on:false}
  assert.equal(careSnapshot({...bot,id:'B'},change).ok,false)
  assert.equal(careSnapshot(bot,{...change,id:'*',on:true}).ok,false)
  const b=careSnapshot(bot,change)
  assert.ok(b.ok && !allows('c2c') && allows('group'))
  assert.equal(careSnapshot(bot,change).ok,false)
  const c=careSnapshot(bot,{revision:b.revision,kind:'group',id:'G',on:false})
  assert.ok(c.ok && !allows('group'))
  assert.ok(careSnapshot(bot,{...change,revision:c.revision,on:true}).ok && allows('c2c'))
  writeFileSync(file,'{')
  assert.throws(()=>careSnapshot(bot,change))
  console.log('care readback, revoke, isolation, stale, invalid PASS')
} finally {rmSync(root,{recursive:true,force:true})}
