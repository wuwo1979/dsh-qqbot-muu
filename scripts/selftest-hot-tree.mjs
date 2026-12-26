import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {loadExtensionTools} from '../dist/features/extension-store.js'
const root=mkdtempSync(join(tmpdir(),'qq-hot-'))
const base=join(root,'.qqbot-extensions')
const log={info(){},warn(){}}
try {
 mkdirSync(join(base,'tools'),{recursive:true})
 mkdirSync(join(base,'lib'))
 writeFileSync(join(base,'tools/a.mjs'),"import {get} from '../lib/b.mjs';export default {name:'probe',run:get}")
 writeFileSync(join(base,'lib/b.mjs'),"import {v} from './c.mjs';export const get=()=>v")
 let prev
 for(let i=0;i<=10;i++){
   writeFileSync(join(base,'lib/c.mjs'),'export const v='+i)
   const [t]=await loadExtensionTools(root,log)
   assert.equal(t.run(),i)
   assert.notEqual(t.mtime,prev)
   prev=t.mtime
 }
 writeFileSync(join(base,'lib/c.mjs'),'export const v=')
 assert.equal((await loadExtensionTools(root,log))[0].run(),10)
 console.log('hot reload PASS')
}finally{rmSync(root,{recursive:true,force:true})}
