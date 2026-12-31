import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {autoTagImage} from '../dist/features/sticker-tagger.js'
const root=mkdtempSync(join(tmpdir(),'vision-test-'))
try{
 const cli=join(root,'probe.cjs'), out=join(root,'calls')
 writeFileSync(cli,"require('fs').appendFileSync(process.argv[2],'x');console.log(JSON.stringify({result:{summary:'fixture'}}))")
 const run=p=>autoTagImage(join(root,p),[process.execPath,cli,out,'{img}'].map(x=>JSON.stringify(x.replaceAll('\\\\','/'))).join(' '),null,{dataRoot:root})
 for(const p of ['a','b'])writeFileSync(join(root,p),'same')
 await Promise.all([run('a'),run('b')])
 assert.equal(readFileSync(out,'utf8'),'x')
 assert.equal((await run('a')).cached,true)
 writeFileSync(join(root,'a'),'diff')
 await run('a')
 assert.equal(readFileSync(out,'utf8'),'xx')
 console.log('PASS CLI reuse, concurrent paths, replacement')
}finally{rmSync(root,{force:true,recursive:true})}
