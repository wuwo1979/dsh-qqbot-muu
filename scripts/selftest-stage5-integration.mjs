// Run with Node 24+ from the candidate repository root. Synthetic input only.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const feature = name => import(pathToFileURL(resolve('dist/features', name + '.js')).href)
const mb = await feature('message-boundary')
const { notifyOnce } = await feature('boundary-review')
const { analyzeAnimatedMedia } = await feature('animated-media')
const message = { kind: 'group', groupId: 'demo-group', senderId: 'demo-user', messageId: 'id-test', content: 'demo' }
function isolated(name, run) {
  test(name, async () => {
    const dir = mkdtempDisposableSync(join(tmpdir(), 'stage5-qq-'))
    try { await run({ dataRoot: dir.path, account: 'mock-account' }) }
    finally { dir.remove() }
  })
}

isolated('B1 rejected edit preserves active strict block', async cfg => {
  const doc = { schema: 1, version: 1, rules: [{
    scope: 'group', kind: 'membership', account: cfg.account, id: 'g',
    groupOpenid: message.groupId, allow: [], othersMode: 'block'
  }] }
  await mb.saveBoundaryRules(cfg.dataRoot, doc)
  assert.equal(mb.classifyMessage({ ...cfg, message }).action, 'block')
  await assert.rejects(async () => mb.saveBoundaryRules(cfg.dataRoot, { ...doc, version: 0 }))
  assert.equal(mb.classifyMessage({ ...cfg, message }).action, 'block')
  assert.equal(mb.loadBoundaryRules(cfg.dataRoot).version, 1)
})

isolated('B2 groupId-only redelivery deduplicates', cfg => {
  const a = mb.recordQuarantine({ ...cfg, message, now: 100000 })
  const b = mb.recordQuarantine({ ...cfg, message, now: 100010 })
  assert.equal(b.duplicate, true)
  assert.equal(b.eventId, a.eventId)
})

isolated('B3 failed notification can retry, successful delivery deduplicates', async cfg => {
  const event = mb.recordQuarantine({ ...cfg, message })
  const n = { ...cfg, event, verdict: 'priority-view' }
  let count = 0
  const first = await notifyOnce({ ...n, notify: () => { throw Error('mock failure') } })
  assert.equal(first.notified, false)
  const retry = { ...n, now: Date.now() + 3600000, notify: () => { count++; return true } }
  assert.equal((await notifyOnce(retry)).notified, true)
  await notifyOnce(retry)
  assert.equal(count, 1)
})

isolated('B4 pending GIF result never hides a newly available model', async cfg => {
  // Two generated 1x1 frames, black then white.
  const buffer = Buffer.from('47494638396101000100800000000000ffffff' +
    '21f904000a0000002c0000000001000100000202440100' +
    '21f904000a0000002c00000000010001000002024c01003b', 'hex')
  const args = { cacheDir: cfg.dataRoot, account: cfg.account, deployment: 'demo', buffer }
  let calls = 0
  await analyzeAnimatedMedia(args)
  const describe = async () => { calls++; return { description: 'black to white' } }
  const result = await analyzeAnimatedMedia({ ...args, describe })
  assert.equal(calls, 1)
  assert.equal(result.visionPending, false)
  await analyzeAnimatedMedia({ ...args, describe })
  assert.equal(calls, 1)
})
