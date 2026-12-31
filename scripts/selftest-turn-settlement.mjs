// Regression: followup can reject asynchronously, and cancel() returning/throwing does not prove
// the old host turn has stopped. No real host or model calls: fake agents only.
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'

process.env.QQBOT_TURN_CONCURRENCY = '1'
process.env.QQBOT_GUARD_EXTERNAL = '0'
const { queueFollowup, flushQueuedFollowup, pendingQueueSize, resetQueuedFollowups } = await import('../dist/features/queued-followup.js')
const { budget, loadState, reserveTurn, releaseTurn, submitTurn, shedActiveTurns, pauseDispatch } = await import('../dist/features/resource-budget.js')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let checks = 0
let failed = 0
async function check(name, fn) {
  checks++
  try {
    await fn()
    console.log('PASS ' + name)
  } catch (error) {
    failed++
    console.log('FAIL ' + name + ': ' + (error instanceof Error ? error.message : String(error)))
  }
}
try {
  assert.equal(budget.turns, 1)

  await check('async followup rejection restores merged queue and retries', async () => {
    resetQueuedFollowups()
    let attempts = 0
    let rejectFirst
    const sent = []
    const agent = {
      followup(message) {
        attempts++
        if (attempts === 1) return new Promise((resolve, reject) => { rejectFirst = reject })
        sent.push(message)
        return Promise.resolve()
      },
    }
    const rec = { sessionKey: 'async-reject', turnActive: false }
    const opts = { agent, record: rec, key: 'async-reject', windowMs: 0, taskId: 'goal-async-reject', makeMessage: (x) => x, dedupeMs: 0 }
    assert.equal(queueFollowup({ ...opts, text: '不会丢的消息' }), 'queued')
    assert.equal(queueFollowup({ ...opts, text: '同时到达的第二条' }), 'queued')
    const draining = flushQueuedFollowup('async-reject')
    await tick()
    assert.equal(attempts, 1)
    assert.equal(rec.turnActive, true)
    assert.equal(typeof rejectFirst, 'function')
    rejectFirst(new Error('host rejected followup asynchronously'))
    await draining
    await tick()
    assert.equal(rec.turnActive, false, 'rejected followup must not hold a busy turn')
    assert.equal(loadState().active, 0, 'rejected followup must return its budget slot')
    assert.equal(pendingQueueSize('async-reject'), 2, 'the two original messages must be back in order')
    assert.equal(rec.queuedFollowupPending, true, 'debounce must stay blocked while retry is pending')
    let waited = 0
    while (attempts < 2 && waited < 2500) { await sleep(25); waited += 25 }
    assert.equal(attempts, 2, 'timer must retry the rejected batch')
    assert.equal(sent.length, 1)
    const text = sent[0].content[0].text
    assert.match(text, /不会丢的消息/)
    assert.match(text, /同时到达的第二条/)
    assert.equal(pendingQueueSize('async-reject'), 0)
    rec.turnActive = false
    releaseTurn(rec)
    resetQueuedFollowups()
  })

  async function cancellationFixture({ cancelThrows, withIdle = true, pauseMs = 0 }) {
    resetQueuedFollowups()
    let resolveIdle
    const idle = new Promise((resolve) => { resolveIdle = resolve })
    let cancelCalls = 0
    const oldAgent = {
      followup() {},
      cancel() {
        cancelCalls++
        if (cancelThrows) throw new Error('injected cancel failure')
      },
    }
    if (withIdle) oldAgent.whenIdle = () => idle
    const newAgent = { followup() {}, whenIdle: async () => {} }
    const oldRec = { sessionKey: 'old-turn', turnActive: false, agent: oldAgent }
    const newRec = { sessionKey: 'new-turn', turnActive: false, agent: newAgent }
    const oldLease = await reserveTurn(oldRec, oldAgent)
    submitTurn(oldLease, { content: [{ type: 'text', text: 'old' }] })
    assert.equal(oldRec.turnActive, true)
    if (pauseMs) pauseDispatch(pauseMs)
    const affected = shedActiveTurns('test-pressure', { warn() {} })
    assert.equal(affected, 1)
    return {
      oldRec, newRec, newAgent, oldLease, idle, resolveIdle,
      get cancelCalls() { return cancelCalls },
      async cleanup() {
        resolveIdle()
        await tick()
        releaseTurn(newRec)
        releaseTurn(oldRec, oldLease)
        await tick()
        releaseTurn(newRec)
        resetQueuedFollowups()
      },
    }
  }

  await check('cancel throw keeps slot until host confirms idle', async () => {
    const f = await cancellationFixture({ cancelThrows: true })
    try {
      await tick()
      assert.equal(f.cancelCalls, 1)
      assert.equal(loadState().active, 1, 'failed cancel cannot free the slot')
      assert.equal(f.oldRec.turnActive, true, 'failed cancellation is not turn completion')
      const next = reserveTurn(f.newRec, f.newAgent)
      assert.equal(await Promise.race([next.then(() => true), sleep(40).then(() => false)]), false,
        'a new turn started while old work may still run')
      assert.equal(loadState().waiting, 1)
      f.resolveIdle()
      const granted = await Promise.race([next, sleep(100).then(() => null)])
      assert(granted, 'waiting work should run after old host reports idle')
      assert.equal(f.oldRec.turnActive, false)
      releaseTurn(f.newRec, granted)
    } finally { await f.cleanup() }
  })

  await check('accepted cancel stays counted through pause until whenIdle resolves', async () => {
    const f = await cancellationFixture({ cancelThrows: false, pauseMs: 25 })
    try {
      assert.equal(f.cancelCalls, 1)
      assert.equal(loadState().active, 1, 'cancel() returned but host turn is still running')
      assert.equal(f.oldRec.turnActive, true)
      const next = reserveTurn(f.newRec, f.newAgent)
      let granted = null
      next.then((lease) => { granted = lease })
      await sleep(70)
      assert.equal(granted, null, 'pause expiry must not start a second real turn')
      assert.equal(loadState().waiting, 1)
      assert.equal(loadState().active, 1)
      f.resolveIdle()
      await tick()
      const lease = await Promise.race([next, sleep(100).then(() => null)])
      assert(lease, 'slot should be handed off after confirmed idle')
      assert.equal(f.oldRec.turnActive, false)
      releaseTurn(f.newRec, lease)
    } finally { await f.cleanup() }
  })

  await check('missing whenIdle retains slot until an observable turn end', async () => {
    const f = await cancellationFixture({ cancelThrows: false, withIdle: false })
    try {
      await tick()
      assert.equal(loadState().active, 1)
      assert.equal(f.oldRec.turnActive, true)
      const next = reserveTurn(f.newRec, f.newAgent)
      assert.equal(await Promise.race([next, sleep(30).then(() => null)]), null)
      // The host's real turn/end event sets the flag before releasing the same record.
      f.oldRec.turnActive = false
      releaseTurn(f.oldRec)
      const lease = await Promise.race([next, sleep(100).then(() => null)])
      assert(lease)
      releaseTurn(f.newRec, lease)
    } finally { await f.cleanup() }
  })

  await check('outbound watchdog keeps a managed slot until confirmed idle', async () => {
    resetQueuedFollowups()
    let resolveIdle
    const idle = new Promise((resolve) => { resolveIdle = resolve })
    let cancelled = 0
    const agent = { followup() {}, cancel() { cancelled++ }, whenIdle: () => idle }
    const rec = { sessionKey: 'group:watchdog', sessionId: 'watchdog-sid', turnActive: false, agent }
    const lease = await reserveTurn(rec, agent)
    submitTurn(lease, { content: [{ type: 'text', text: 'old' }] })
    const { createOutboundHandler } = await import('../dist/transport/outbound.js')
    process.env.QQBOT_TURN_TIMEOUT_MS = '15'
    process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS = '10'
    const handler = createOutboundHandler({ sessions: new Map([[rec.sessionKey, rec]]) }, {}, { dataRoot: '.', appId: 'fixture' }, { info() {}, warn() {}, debug() {}, error() {} })
    try {
      await sleep(45)
      assert(cancelled >= 1, 'watchdog should request cancel once')
      assert.equal(loadState().active, 1, 'watchdog must not free a cancelling lease')
      assert.equal(rec.turnActive, true)
      resolveIdle()
      await tick()
      assert.equal(loadState().active, 0)
      assert.equal(rec.turnActive, false)
      assert.equal(loadState().waiting, 0)
    } finally {
      resolveIdle()
      handler.dispose()
      releaseTurn(rec, lease)
      delete process.env.QQBOT_TURN_TIMEOUT_MS
      delete process.env.QQBOT_TURN_WATCHDOG_SWEEP_MS
      resetQueuedFollowups()
    }
  })
} finally {
  resetQueuedFollowups()
}
console.log(`turn settlement: ${checks - failed}/${checks}`)
process.exitCode = failed ? 1 : 0
