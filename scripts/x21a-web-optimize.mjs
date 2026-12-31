// Run only within the isolated phone staging area. Leave the host installation alone.
import {readFileSync,writeFileSync,realpathSync,existsSync,renameSync} from 'node:fs'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
const root='/data/local/tmp/muu-pair-v1'
assert.equal(realpathSync('.'),root)
const pkg=resolve('probe/dsh')
assert.equal(JSON.parse(readFileSync(pkg+'/package.json')).version,'0.1.5-rc.1')
const file=pkg+'/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js'
assert.equal(realpathSync(file),file)
const backup=file+'.original'
const original=readFileSync(existsSync(backup)?backup:file,'utf8')
if (!existsSync(backup)) writeFileSync(backup,original,{flag:'wx'})
const anchor='queueMicrotask(() => {'
assert.equal(original.split(anchor).length,2)
const begin=original.indexOf('const artifact = buildCombo([record], record.entry.rev);')
const end=original.indexOf('\n\t\t}',begin)
assert.ok(begin>0 && end>begin && original.slice(begin,end).includes('sourceMapUrl'))
// Reuse the same rev and URL. Only clients that ask for individual files pay
// for extra source maps. Keep an immutable snapshot across a hot reload.
const lazy=`const snapshot = {...record}
      const ids = [snapshot.entry.id]
      const rev = snapshot.entry.rev
      let artifact
      const get = () => artifact ??= buildCombo([snapshot], rev)
      responses.set(comboUrl(ids,rev),{
        get body(){return get().script},
        contentType:"text/javascript; charset=utf-8"
      })
      responses.set(comboUrl(ids,rev,true),{
        get body(){return get().sourceMap},
        contentType:"application/json; charset=utf-8"
      })`
let next=original.slice(0,begin)+lazy+original.slice(end)
// Coalesce registrations from one boot burst. Activation still flushes synchronously.
next=next.replace(anchor,'setTimeout(() => {').replace('\n\t\t\t});\n\t\t});\n\t\tfor (const entry of ctx.loader.entries()', '\n\t\t\t}, 150);\n\t\t});\n\t\tfor (const entry of ctx.loader.entries()')
assert.ok(next.includes('}, 150);'))
const current=readFileSync(file,'utf8')
assert.ok(current===original || current===next)
writeFileSync(file+'.tmp',process.argv.includes('--restore') ? original : next)
renameSync(file+'.tmp',file)

// The Android build lacks a PTY binary. Defer its import to terminal requests.
// A terminal request still fails explicitly if no compatible driver is installed.
const sub=pkg+'/node_modules/@deepseek-ai/dsh-subprocess-local/lib/index.js'
assert.equal(realpathSync(sub),sub)
const src=readFileSync(existsSync(sub+'.original')?sub+'.original':sub,'utf8')
const imp='import * as nodePty from "node-pty";'
assert.ok(src.includes(imp) && src.includes('async spawnTerminal(spec) {'))
const mobile=src.replace(imp,'').replace('async spawnTerminal(spec) {','async spawnTerminal(spec) {\n        const nodePty = await import("node-pty");')
assert.ok([src,mobile].includes(readFileSync(sub,'utf8')))
if (!existsSync(sub+'.original')) writeFileSync(sub+'.original',src,{flag:'wx'})
writeFileSync(sub+'.tmp',process.argv.includes('--restore') ? src : mobile)
renameSync(sub+'.tmp',sub)
