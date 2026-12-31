import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {readFileSync} from 'node:fs'
process.env.DSH_HOME=resolve('test-dsh')
process.env.QQBOT_NO_WAKE_PROXY='1'
process.env.QQBOT_PAIR_CONFIG=resolve('phone/pair.json')
const c=JSON.parse(readFileSync(process.env.QQBOT_PAIR_CONFIG,'utf8'))
assert.equal(c.appId,'mock')
const qq=await import('./probe/qq/entry.js')
assert.equal(qq.name,'im-qqbot')
await assert.rejects(qq.apply({}, {appId:'mock',dataRoot:c.dataRoot}),/unpaired or standby/)
console.log('Android plugin imported, standby blocked before login')
