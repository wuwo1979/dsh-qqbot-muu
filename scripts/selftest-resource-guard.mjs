import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'qqbot-guard-test-'))
process.env.QQBOT_TURN_CONCURRENCY = '1'
process.env.QQBOT_GUARD_STATE_FILE = join(dir, 'state.json')
process.env.QQBOT_GUARD_TICK_MS = '25'
process.env.QQBOT_GUARD_STALL_MS = '5000'
process.env.QQBOT_GUARD_HARD_TICKS = '3'
process.env.QQBOT_GUARD_EXTERNAL = '0'

const rb = await import('../dist/features/resource-budget.js')
const { budget, setResourceGuardEnabled, resourceGuardEnabled, reserveTurn, releaseTurn, submitTurn, withDownload, prepareInbound, shedActiveTurns, loadState } = rb
const sg = await import('../dist/features/self-guard.js')

try {
  // ── 1. 并发保护开关：默认开；浮窗关闭后立即放开所有限制；再开恢复 ──
  assert.equal(process.env.QQBOT_RESOURCE_GUARD, undefined)
  assert.equal(resourceGuardEnabled(), true)
  const auto = rb.resourceGuardStatus().auto
  assert.equal(budget.turns, 1)
  assert.equal(budget.prep, 1)
  assert.equal(budget.backlog, auto.backlog)

  const started = []
  const mk = (name) => ({ sessionId: name, turnActive: false, agent: { followup(m) { started.push(name); return Promise.resolve() } } })
  const recs = ['a', 'b', 'c'].map(mk)
  const first = await reserveTurn(recs[0], recs[0].agent)
  assert(first && started.length === 0)
  const waitB = reserveTurn(recs[1], recs[1].agent)
  const waitC = reserveTurn(recs[2], recs[2].agent)
  await tick()
  assert.equal(loadState().active, 1)
  assert.equal(loadState().waiting, 2)

  setResourceGuardEnabled(false)
  const [leaseB, leaseC] = await Promise.all([waitB, waitC])
  assert(leaseB && leaseC, '关闭保护后等待中的回合应立即放行')
  assert.equal(loadState().active, 3)
  assert.equal(budget.turns, 1e9)
  assert.equal(budget.prep, 1e9)
  assert.equal(budget.backlog, 1e9)
  for (const [r, lease] of [[recs[0], first], [recs[1], leaseB], [recs[2], leaseC]]) releaseTurn(r, lease)
  await tick()
  assert.deepEqual(loadState(), { preparing: 0, pending: 0, active: 0, waiting: 0 })

  // 关闭状态下：入站准备与附件下载都不再被串行化
  let prepActive = 0, prepPeak = 0
  const prepJobs = Array.from({ length: 40 }, (_, i) => prepareInbound('k' + i, async () => {
    prepActive++; prepPeak = Math.max(prepPeak, prepActive); await tick(); prepActive--
  }))
  await Promise.all(prepJobs)
  assert.equal(prepPeak, 40)
  let dlActive = 0, dlPeak = 0
  await Promise.all(Array.from({ length: 8 }, () => withDownload(async () => {
    dlActive++; dlPeak = Math.max(dlPeak, dlActive); await tick(); dlActive--
  })))
  assert.equal(dlPeak, 8)

  // 再开：名额立刻收紧
  setResourceGuardEnabled(true)
  assert.equal(budget.turns, 1)
  assert.equal(budget.prep, 1)
  assert.equal(budget.backlog, auto.backlog)
  let prepPeak2 = 0, prepActive2 = 0
  await Promise.all(Array.from({ length: 6 }, (_, i) => prepareInbound('r' + i, async () => {
    prepActive2++; prepPeak2 = Math.max(prepPeak2, prepActive2); await tick(); prepActive2--
  })))
  assert.equal(prepPeak2, 1)
  let dlPeak2 = 0, dlActive2 = 0
  await Promise.all(Array.from({ length: 4 }, () => withDownload(async () => {
    dlActive2++; dlPeak2 = Math.max(dlPeak2, dlActive2); await tick(); dlActive2--
  })))
  assert.equal(dlPeak2, 1)

  // ── 2. 软救援：取消进行中的回合、归还名额、等待中的直接失败返回 ──
  let cancelled = 0
  let confirmVictimIdle
  const victimIdle = new Promise((resolve) => { confirmVictimIdle = resolve })
  const victim = { sessionId: 'victim', turnActive: false, agent: { followup() { return Promise.resolve() }, cancel() { cancelled++ }, whenIdle() { return victimIdle } } }
  const queued = { sessionId: 'queued', turnActive: false, agent: { followup() { return Promise.resolve() } } }
  const vLease = await reserveTurn(victim, victim.agent)
  submitTurn(vLease, { content: [{ type: 'text', text: 'x' }] })
  assert.equal(victim.turnActive, true)
  const qWait = reserveTurn(queued, queued.agent)
  await tick()
  assert.equal(loadState().active, 1)
  const shedCount = shedActiveTurns('test-pressure', null)
  assert.equal(shedCount, 1)
  assert.equal(cancelled, 1)
  // Real DSH cancel() only aborts; it returns before the old driver has stopped.
  assert.equal(victim.turnActive, true, '取消请求返回不等于旧回合已结束')
  assert.equal(loadState().active, 1, '确认空闲前必须保留名额')
  confirmVictimIdle()
  await tick()
  assert.equal(victim.turnActive, false)
  assert.equal(await qWait, null)
  await tick()
  assert.deepEqual(loadState(), { preparing: 0, pending: 0, active: 0, waiting: 0 })
  assert(rb.resourceGuardStatus().shed >= 1)

  // ── 3. 自愈：默认配置开启；关闭后停表 ──
  let metrics = { rss: 100, heapUsed: 10, heapLimit: 1000, memLimit: 1000, lagMs: 0 }
  let sheds = 0, restarts = 0
  const hooks = {
    metrics: (lag) => ({ ...metrics, lagMs: lag }),
    shed: () => { sheds++ },
    restart: () => { restarts++; return true },
  }
  sg.configureSelfGuard({ enabled: true, hooks })
  let st = sg.selfGuardStatus()
  assert.equal(st.running, true)
  await sleep(110)
  assert.equal(sheds, 0)
  assert.equal(restarts, 0)

  // 3a. 内存吃紧：1 次软救援 + 连续 3 次后重启
  metrics = { rss: 950, heapUsed: 10, heapLimit: 1000, memLimit: 1000, lagMs: 0 }
  await sleep(220)
  st = sg.selfGuardStatus()
  assert.equal(sheds, 1, '持续吃紧只做一次软救援')
  assert.equal(restarts, 1, '连续吃紧达到阈值后触发重启')
  assert.equal(st.running, false, '触发重启后停止看门狗')
  assert.match(st.lastAction, /^restart:/)
  assert.equal(st.rescues, 1)
  assert.equal(st.restarts, 1)
  assert.equal(JSON.parse(readFileSync(process.env.QQBOT_GUARD_STATE_FILE, 'utf8')).restarts.length, 1)

  // 3b. 重启次数超限 → 冷却，不再重启
  process.env.QQBOT_GUARD_MAX_RESTARTS = '1'
  const restsBefore = restarts
  const shedsBefore = sheds
  metrics = { rss: 950, heapUsed: 10, heapLimit: 1000, memLimit: 1000, lagMs: 0 }
  sg.configureSelfGuard({ enabled: true, hooks })
  await sleep(200)
  st = sg.selfGuardStatus()
  assert.equal(restarts, restsBefore, '达到重启上限后不再调用重启')
  assert(st.cooldownUntil > Date.now(), '应记录冷却截止时间')
  assert.equal(st.running, true, '冷却期间继续监控不退出')
  assert.equal(sheds, shedsBefore + 1, '新一轮监控只软救援一次，之后冷却不再重复救援')
  sg.configureSelfGuard({ enabled: false })
  assert.equal(sg.selfGuardStatus().running, false)

  // 3c. 事件循环卡顿（无内存压力）→ 软救援 + 重启
  delete process.env.QQBOT_GUARD_MAX_RESTARTS
  process.env.QQBOT_GUARD_STATE_FILE = join(dir, 'state-stall.json')
  let sheds2 = 0, restarts2 = 0
  const hooks2 = {
    metrics: (lag) => ({ rss: 100, heapUsed: 10, heapLimit: 1000, memLimit: 1000, lagMs: lag }),
    shed: () => { sheds2++ },
    restart: () => { restarts2++; return true },
  }
  sg.configureSelfGuard({ enabled: true, hooks: hooks2 })
  await sleep(60)
  // 阻塞事件循环 → 单次卡顿超过阈值：只软救援一次；连续 3 次卡顿（120s 窗口内累计）才重启
  process.env.QQBOT_GUARD_STALL_MS = '50'
  process.env.QQBOT_GUARD_STATE_FILE = join(dir, 'state-stall2.json')
  sg.configureSelfGuard({ enabled: false })
  sg.configureSelfGuard({ enabled: true, hooks: hooks2, reset: true })
  for (let i = 0; i < 3 && restarts2 === 0; i++) {
    const until = Date.now() + 90
    while (Date.now() < until) { /* 卡顿 */ }
    await sleep(60)
  }
  await sleep(120)
  st = sg.selfGuardStatus()
  assert(sheds2 >= 1, '卡顿应触发软救援')
  assert(restarts2 === 1, '连续卡顿应触发重启')
  assert.equal(st.running, false)
  process.env.QQBOT_GUARD_STALL_MS = '5000'

  // 3d. 关闭自愈后完全停表、不再有任何动作
  sg.configureSelfGuard({ enabled: false })
  let sheds3 = 0, restarts3 = 0
  process.env.QQBOT_GUARD_STATE_FILE = join(dir, 'state-off.json')
  metrics = { rss: 999, heapUsed: 999, heapLimit: 1000, memLimit: 1000, lagMs: 0 }
  sg.configureSelfGuard({ enabled: false, hooks: { metrics: () => ({ ...metrics }), shed: () => sheds3++, restart: () => { restarts3++; return true } } })
  await sleep(120)
  assert.equal(sg.selfGuardStatus().enabled, false)
  assert.equal(sg.selfGuardStatus().running, false)
  assert.equal(sheds3, 0)
  assert.equal(restarts3, 0)

  // ── 4. 配置 schema 默认值 ──
  const cfgMod = await import('../dist/config.js')
  const parsed = cfgMod.ConfigSchema({})
  assert.equal(parsed.resourceGuard, true)
  assert.equal(parsed.selfHeal, true)
  const parsedOff = cfgMod.ConfigSchema({ resourceGuard: false, selfHeal: false })
  assert.equal(parsedOff.resourceGuard, false)
  assert.equal(parsedOff.selfHeal, false)

  // Exercise the shipped worker against an isolated host. No production pid, login or tool calls.
  const script=join(dir,'host.mjs'), mark=join(dir,'respawned.txt')
  const mod=new URL('../dist/features/self-guard.js',import.meta.url).href
  writeFileSync(script, `
    import fs from 'node:fs'
    import {configureSelfGuard,selfGuardStatus} from ${JSON.stringify(mod)}
    const marker=process.argv[2]
    if (fs.existsSync(marker)) {
      fs.appendFileSync(marker,' restart')
      process.exit(0)
    }
    configureSelfGuard({enabled:true,external:true})
    if(process.argv[3]==='managed'){
      const status=selfGuardStatus()
      if(!status.enabled || status.externalPid || status.externalAlive)process.exit(4)
      fs.writeFileSync(marker,'managed')
      configureSelfGuard({enabled:false})
      process.exit(0)
    }
    const timer=setInterval(()=>{
      if(!selfGuardStatus().externalAlive)return
      fs.writeFileSync(marker,'ready')
      clearInterval(timer)
      if(process.argv[3]==='stop'){configureSelfGuard({enabled:false});return}
      if(process.argv[3]==='exit')process.exit(0)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,7000)
      process.exit(3)
    },40)
  `)
  const state=join(dir,'worker-state.json')
  const env={...process.env,QQBOT_GUARD_EXTERNAL:'1',QQBOT_GUARD_STALE_MS:'1000',
    QQBOT_GUARD_TICK_MS:'100',QQBOT_GUARD_MAX_RESTARTS:'1',QQBOT_GUARD_STATE_FILE:state,
    QQBOT_GUARD_LOG:join(dir,'guardian.log')}
  // The CI runner may itself be a service. Only the fixture's environment
  // should decide who owns restart, independently of the machine running it.
  for(const key of ['INVOCATION_ID','pm_id','QQBOT_GUARD_MODE','QQBOT_SELF_HEAL']) delete env[key]
  for (const key of ['INVOCATION_ID','pm_id']) {
    const marker=mark+key
    const child=spawn(process.execPath,[script,marker,'managed'],{env:{...env,[key]:'1'},timeout:5000,windowsHide:true,stdio:'inherit'})
    assert.equal(await new Promise(resolve=>child.once('exit',resolve)),0,key)
    assert.equal(readFileSync(marker,'utf8'),'managed')
  }
  for(const mode of ['freeze','stop','exit','cooldown']){
    const file=mark+mode
    const host=spawn(process.execPath,[script,file,mode],{env,stdio:'inherit',windowsHide:true})
    const ended=new Promise(resolve=>host.once('exit',resolve))
    try{
      for(let i=0;i<120 && !existsSync(file);i++) await sleep(50)
      assert(existsSync(file),'guardian not ready: '+mode)
      if(mode==='freeze'){
        for(let i=0;i<120 && !readFileSync(file,'utf8').includes('restart');i++)await sleep(50)
        assert.equal(readFileSync(file,'utf8'),'ready restart')
        assert.equal(JSON.parse(readFileSync(state,'utf8')).restarts.length,1)
      } else if(mode==='cooldown'){
        await sleep(2700)
        assert.equal(host.exitCode,null)
        assert(JSON.parse(readFileSync(state,'utf8')).cooldownUntil>Date.now())
      } else {
        assert.equal(await Promise.race([ended,sleep(3000).then(()=>-1)]),0)
        await sleep(1800)
        assert.equal(readFileSync(file,'utf8'),'ready')
      }
    }finally{if(host.exitCode===null && host.signalCode===null)host.kill()}
  }
  console.log('PASS: guard toggle, unlimited mode, shed rescue, self-heal thresholds, cooldown, config defaults, external guardian')
} finally {
  try { sg.configureSelfGuard({ enabled: false }) } catch { /* ignore */ }
  for (const p of ['QQBOT_GUARD_TICK_MS', 'QQBOT_GUARD_STALL_MS', 'QQBOT_GUARD_HARD_TICKS', 'QQBOT_GUARD_STATE_FILE', 'QQBOT_GUARD_MAX_RESTARTS', 'QQBOT_GUARD_EXTERNAL']) delete process.env[p]
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}
