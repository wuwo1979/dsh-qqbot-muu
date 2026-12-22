// selftest-llm-router.mjs — 本地代理的「模型名解析」回归（执行书 Q1）
//
// 为什么要有这条：代理以前对写错的模型名**静默回落默认模型**，
// 用户以为在用 A，实际跑 B，返回体里看不出任何异常 —— 这类问题人工测几轮都发现不了。
//
// 全离线：起一个假上游 + 一份临时登记表，不碰真模型、不碰真显存、不联网。
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FAKE_PORT = 18090
const PROXY_PORT = 18091
const ANSWER = 'ANSWERED-BY-TEST-MODEL'

let fails = 0
// 2026-12-20：原来是 `const total = 6` 硬编码。后来补了兜底/缺 port 一组用例，
// 分母没跟着动，一直显示「通过 6 / 6」——加到 13 项还是 6/6，失败超过 6 次还会算出负数。
// 改成随 check() 自增。
let total = 0
const check = (name, ok, detail) => {
  total++
  if (!ok) { fails++; console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`) } else console.log(`  ✓ ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'router-'))
const upstream = createServer((req, res) => {
  if (req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model' }] }))
    return
  }
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let asked = null
    try { asked = JSON.parse(body).model ?? null } catch { /* 非 JSON */ }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' }],
      asked_model: asked,
    }))
  })
})
// 端口被占时，listen 只会抛一个 EADDRINUSE，看不出是谁占的、该怎么办。
// 先探一次，把「谁占着、怎么查、怎么让」直接打出来，免得下一轮又要猜。
const portTaken = async (port) => {
  try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(600) }); return true } catch (e) {
    // 连得上任何 HTTP 服务都算被占；ECONNREFUSED / 超时算空闲
    return !/ECONNREFUSED|fetch failed|timed out|TimeoutError/i.test(String(e?.cause?.code || e?.code || e?.name || e?.message))
  }
}
for (const p of [FAKE_PORT, PROXY_PORT]) {
  if (await portTaken(p)) {
    console.log(`  ✗ 端口 ${p} 已被占用，本套件无法隔离运行。`)
    console.log(`     查：Get-NetTCPConnection -LocalPort ${p} -State Listen | Select OwningProcess`)
    console.log(`     让：结束占用进程，或改本文件顶部的 FAKE_PORT / PROXY_PORT（两个都改，别只改一个）`)
    process.exit(1)
  }
}

await new Promise((resolve, reject) => {
  upstream.once('error', reject)
  upstream.listen(FAKE_PORT, '127.0.0.1', resolve)
})

const regPath = join(dir, 'models.json')
writeFileSync(regPath, JSON.stringify({
  default: 'test-model',
  idle_sec: 99999,
  models: [{
    id: 'test-model', kind: 'chat', port: FAKE_PORT, context: '32k',
    start: '', stop: '', enabled: true,           // 空 start/stop：代理不会去拉真引擎
    aliases: ['别名甲', 'test-alias'],
  }],
}), 'utf8')

const proxy = spawn(process.execPath, [join(ROOT, 'scripts', 'llm-wake-proxy.mjs')], {
  env: { ...process.env, MODELS_JSON: regPath, WAKE_PORT: String(PROXY_PORT), WAKE_PORTS: String(PROXY_PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
proxy.stdout.on('data', (c) => { log += c })
proxy.stderr.on('data', (c) => { log += c })

const waitUp = async () => {
  for (let i = 0; i < 80; i++) {
    try { await fetch(`http://127.0.0.1:${PROXY_PORT}/v1/models`); return true } catch { await new Promise((r) => setTimeout(r, 250)) }
  }
  return false
}

try {
  if (!await waitUp()) {
    console.log('  ✗ 代理没起来（退出码 ' + proxy.exitCode + '）'); console.log(log.slice(-800))
    fails++
  } else {
    const ask = async (model) => {
      const r = await fetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }),
      })
      let j = null
      try { j = await r.json() } catch { /* 非 JSON */ }
      return { status: r.status, body: j }
    }

    const a = await ask('test-model')
    check('登记 id 正常应答', a.status === 200 && a.body?.choices?.[0]?.message?.content === ANSWER, `status=${a.status}`)

    const b = await ask('别名甲')
    check('中文别名路由到真实 id 后转发', b.status === 200 && b.body?.asked_model === 'test-model', `status=${b.status} asked=${b.body?.asked_model}`)

    const c = await ask('test-alias')
    check('英文别名同样解析', c.status === 200 && c.body?.asked_model === 'test-model', `status=${c.status} asked=${c.body?.asked_model}`)

    const d = await ask('no-such-model')
    check('未登记的名字被拒绝（不静默回落）', d.status === 400, `status=${d.status}`)
    check('拒绝回执点名写错的名字且带可用清单',
      d.body?.error?.type === 'unknown_model'
      && String(d.body?.error?.message || '').includes('no-such-model')
      && Array.isArray(d.body?.error?.available),
      String(d.body?.error?.type))

    const e = await ask('')
    check('没带 model 仍走默认模型', e.status === 200 && e.body?.choices?.[0]?.message?.content === ANSWER, `status=${e.status}`)
  }

  // ── Q2-FALLBACK-PORT ─────────────────────────────────────────
  // models.json 缺失时代理会退回 FALLBACK。这里有两个真 bug：
  //   (a) FALLBACK 模型写 port: 8080 —— 那是唤醒代理【自己】监听的历史端口。
  //       /health 之类没有专门分支的路径会「透传给 entry.port」，于是把自己的请求
  //       转发给同一台机器上另一个代理实例（生产常驻那个），拿回别人的模型名。
  //       真实登记表与启动脚本都是 8180。
  //   (b) FALLBACK 模型的字段和文件里的条目不一样：没有 enabled 字段，
  //       而 enabledModels() 用 filter(m => m.enabled) —— undefined 即被过滤，
  //       兜底表等于空表（"登记 0 个模型"），/v1/models 回 []，模型一个都选不到。
  // 代理模块没有导出且 import 即副作用，所以用子进程 + 不存在的 MODELS_JSON 实测。
  {
    const FB_PORT = PROXY_PORT + 10
    const fbProxy = spawn(process.execPath, [join(ROOT, 'scripts', 'llm-wake-proxy.mjs')], {
      env: { ...process.env, MODELS_JSON: join(dir, 'no-such-models.json'), WAKE_PORT: String(FB_PORT), WAKE_PORTS: String(FB_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let fbOut = ''
    fbProxy.stdout.on('data', (c) => { fbOut += c })
    fbProxy.stderr.on('data', (c) => { fbOut += c })
    try {
      let up = false
      for (let i = 0; i < 60; i++) {
        try { await fetch(`http://127.0.0.1:${FB_PORT}/v1/models`, { signal: AbortSignal.timeout(800) }); up = true; break } catch { await new Promise((r) => setTimeout(r, 250)) }
      }
      check('兜底模式（models.json 不存在）下代理能起来', up, up ? '' : fbOut.slice(-400))
      if (up) {
        const list = await (await fetch(`http://127.0.0.1:${FB_PORT}/v1/models`, { signal: AbortSignal.timeout(4000) })).json()
        const ids = (list?.data || []).map((m) => m.id)
        check('★ 兜底表不能是空表（FALLBACK 条目也要有 enabled，否则被 filter 掉）',
          ids.length > 0, `/v1/models 回了 ${ids.length} 个：${JSON.stringify(ids)}`)
        const st = await (await fetch(`http://127.0.0.1:${FB_PORT}/wake/status`, { signal: AbortSignal.timeout(4000) })).json()
        const m0 = st?.models?.[0]
        check('★ 兜底模型的端口不是代理自己的端口（否则会把请求透传给自己/另一个实例）',
          !!m0 && m0.port !== FB_PORT, `port=${m0?.port} 代理端口=${FB_PORT}`)
        check('★ 兜底模型端口应与真实登记表一致（8180）', m0?.port === 8180, `port=${m0?.port}`)
      }
    } finally {
      await new Promise((resolve) => {
        if (fbProxy.exitCode !== null || fbProxy.signalCode !== null) return resolve()
        let done = false
        const finish = () => { if (!done) { done = true; resolve() } }
        fbProxy.once('exit', finish)
        try { fbProxy.kill() } catch { finish() }
        setTimeout(() => { try { fbProxy.kill('SIGKILL') } catch { /* ignore */ } setTimeout(finish, 300) }, 3000)
      })
    }
  }
  // ── Q2-MISSING-PORT ──────────────────────────────────────────
  // 归一化时 `port: Number(m.port) || 8080` —— 登记表里漏写 port 的条目会静默指向
  // 代理【自己】的端口，于是代理把自己的请求当上游转发（回环）。缺 port 应退回 8180。
  {
    const NP_PORT = PROXY_PORT + 20
    const npReg = join(dir, 'models-noport.json')
    writeFileSync(npReg, JSON.stringify({
      default: 'no-port-model',
      idle_sec: 99999,
      models: [{ id: 'no-port-model', kind: 'chat', context: '32k', start: '', stop: '', enabled: true }],
    }), 'utf8')
    const np = spawn(process.execPath, [join(ROOT, 'scripts', 'llm-wake-proxy.mjs')], {
      env: { ...process.env, MODELS_JSON: npReg, WAKE_PORT: String(NP_PORT), WAKE_PORTS: String(NP_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let npOut = ''
    np.stdout.on('data', (c) => { npOut += c })
    np.stderr.on('data', (c) => { npOut += c })
    try {
      let up = false
      for (let i = 0; i < 60; i++) {
        try { await fetch(`http://127.0.0.1:${NP_PORT}/v1/models`, { signal: AbortSignal.timeout(800) }); up = true; break } catch { await new Promise((r) => setTimeout(r, 250)) }
      }
      check('缺 port 的登记表下代理能起来', up, up ? '' : npOut.slice(-400))
      if (up) {
        const st = await (await fetch(`http://127.0.0.1:${NP_PORT}/wake/status`, { signal: AbortSignal.timeout(4000) })).json()
        const m0 = st?.models?.find((m) => m.id === 'no-port-model')
        check('★ 登记表漏写 port 时不能退回代理自己的端口（会回环转发）',
          !!m0 && m0.port !== NP_PORT, `port=${m0?.port} 代理端口=${NP_PORT}`)
        check('★ 漏写 port 应退回 8180', m0?.port === 8180, `port=${m0?.port}`)
      }
    } finally {
      await new Promise((resolve) => {
        if (np.exitCode !== null || np.signalCode !== null) return resolve()
        let done = false
        const finish = () => { if (!done) { done = true; resolve() } }
        np.once('exit', finish)
        try { np.kill() } catch { finish() }
        setTimeout(() => { try { np.kill('SIGKILL') } catch { /* ignore */ } setTimeout(finish, 300) }, 3000)
      })
    }
  }
} finally {
  // ★ 2026-12-20：原来 kill() 之后不等退出就 rmSync + process.exit()。
  //   代理进程还活着时会占着 PROXY_PORT，紧接着跑的下一套件就可能撞 TIME_WAIT / EADDRINUSE。
  //   现在：先 SIGTERM，等 exit，超时再 SIGKILL，最后确认端口真的放掉了。
  await new Promise((resolve) => {
    if (proxy.exitCode !== null || proxy.signalCode !== null) return resolve()
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    proxy.once('exit', finish)
    try { proxy.kill() } catch { finish() }
    setTimeout(() => { try { proxy.kill('SIGKILL') } catch { /* ignore */ } setTimeout(finish, 300) }, 3000)
  })
  await new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    try { upstream.close(finish) } catch { finish() }
    setTimeout(finish, 2000)
  })
  // 端口尚未放掉时最多等 2 秒（TIME_WAIT 出现在监听侧关闭后，不等也不该影响下一套件）
  for (let i = 0; i < 20; i++) {
    const busy = await portTaken(PROXY_PORT)
    if (!busy) break
    await new Promise((r) => setTimeout(r, 100))
  }
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(`\n通过 ${total - fails} / ${total}`)
if (fails === 0) console.log('PASS llm-router')
process.exit(fails === 0 ? 0 : 1)
