#!/usr/bin/env node
/**
 * adb 单点管家（P0-1）
 *
 * 背景：微信桥和小天才插件以前各自判断「设备不见了 → kill-server/start-server」。
 * 两个进程共用一个 adb server、一台设备，任意一边重建就会把另一边的
 * forward / reverse / frida 5555 转发一起掀掉，表现为「一个通道自愈、另一个掉线」。
 *
 * 本服务是唯一允许重建 adb 守护的进程：
 *   · 所有调用串行化，避免两个通道同时抢 adb；
 *   · 只对离线目标做低频重试，不再使用会踢掉全部在线设备的裸 `adb reconnect`；
 *   · 任意设备在线时绝不 kill-server；无设备时重建也按长冷却节流；
 *   · 重建后按注册表恢复**所有通道**的 forward/reverse，而不是只管调用方自己。
 *   2026-12-29：旧逻辑在平板长期离线时每 30–60 秒 start-server/reconnect/kill-server，
 *   会把同一 adb server 上的 X21A USB 会话和 reverse 转发反复踢断，并触发 Windows
 *   自动播放反复弹出 X21A 资源管理器窗口。
 *
 * 接口（只监听 127.0.0.1）：
 *   GET  /health  → { ok, pid, routes, lastRebuildAt, lastError }
 *   POST /ensure  → { serial, forward:[[local,remote]], reverse:[[local,remote]] }
 *
 * 环境变量：ADB_BROKER_PORT（默认 4355）、ADB_PATH、ADB_SERIAL
 */
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'

const HOST = '127.0.0.1'
const PORT = Number(process.env.ADB_BROKER_PORT || 4355)
// 2026-12-22：默认走 PATH 上的 adb；需要指定就设 ADB_PATH（不再写死作者机的 F: 目录）。
const ADB = process.env.ADB_PATH || 'adb'
/** 同一时刻只允许一次重建；重建很重，且会把所有通道的隧道清掉 */
const REBUILD_COOLDOWN_MS = 300_000
/** 离线目标的恢复动作按 serial 节流，避免每轮 ensure 都去碰 adb */
const RECOVER_COOLDOWN_MS = 60_000
/** 无线 adb connect 的节流 */
const CONNECT_COOLDOWN_MS = 45_000

/** id（通道名）→ { serial, forward: Map<local,remote>, reverse: Map<local,remote>, at }
 *  以通道为单位整体替换，端口自愈后不会残留旧端口的转发。 */
const routes = new Map()
let lastRebuildAt = 0
let lastError = ''
let queue = Promise.resolve()
const lastRecoverAt = new Map()
const lastConnectAt = new Map()
const DEVICE_STATES = new Set(['device', 'offline', 'unauthorized', 'authorizing', 'connecting', 'recovery', 'sideload', 'bootloader', 'no'])

function run(args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(ADB, args, { timeout: timeoutMs, windowsHide: true }, (e, so, se) => {
      resolve({ ok: !e, out: String(so || ''), err: String(se || e?.message || '').split('\n')[0] })
    })
  })
}

/** 串行执行 adb，后到的请求排队而不是并发抢设备 */
function serialize(fn) {
  const next = queue.then(fn, fn)
  queue = next.then(() => undefined, () => undefined)
  return next
}

function parseDevices(out) {
  const m = new Map()
  for (const ln of String(out || '').split(/\r?\n/)) {
    const s = ln.trim()
    if (!s || /^List of devices/.test(s) || s.startsWith('*') || /^(error:|adb:|cannot |failed |daemon )/i.test(s)) continue
    const [id, state] = s.split(/\s+/)
    if (id && state && DEVICE_STATES.has(state)) m.set(id, state)
  }
  return m
}

async function listDevices(timeoutMs = 8000) {
  const dv = await run(['devices'], timeoutMs)
  const text = `${dv.out}\n${dv.err}`
  return {
    ok: dv.ok,
    broken: !dv.ok || /cannot connect to daemon|failed to start daemon|protocol fault|cannot bind/i.test(text),
    map: parseDevices(dv.out),
  }
}

async function deviceOnline(serial) {
  const dv = await listDevices()
  if (!serial) return [...dv.map.values()].some((v) => v === 'device')
  return dv.map.get(serial) === 'device'
}

async function connectIfTcp(serial) {
  if (!serial.includes(':')) return false
  const now = Date.now()
  if (now - (lastConnectAt.get(serial) || 0) < CONNECT_COOLDOWN_MS) return false
  lastConnectAt.set(serial, now)
  await run(['connect', serial], 12_000)
  await new Promise((r) => setTimeout(r, 800))
  return true
}

async function applyRoutes(serial) {
  const pre = serial ? ['-s', serial] : []
  const applied = {}
  for (const entry of routes.values()) {
    if (entry.serial !== serial) continue
    for (const [local, remote] of entry.forward) {
      const q = await run([...pre, 'forward', `tcp:${local}`, `tcp:${remote}`], 12_000)
      applied[`forward:${local}->${remote}`] = q.ok ? 'ok' : (q.err || 'fail')
    }
    for (const [local, remote] of entry.reverse) {
      const q = await run([...pre, 'reverse', `tcp:${local}`, `tcp:${remote}`], 12_000)
      applied[`reverse:${local}->${remote}`] = q.ok ? 'ok' : (q.err || 'fail')
    }
  }
  return applied
}

/** 只负责把目标设备拉回来；不碰业务端口，也不踢其他在线设备 */
async function recover(serial) {
  let listed = await listDevices()
  if (listed.broken) {
    const now = Date.now()
    if (now - (lastRecoverAt.get('*server*') || 0) >= RECOVER_COOLDOWN_MS) {
      lastRecoverAt.set('*server*', now)
      await run(['start-server'], 15_000)
      await new Promise((r) => setTimeout(r, 800))
      listed = await listDevices()
    }
  }
  if (listed.map.get(serial) === 'device') return false

  if (serial.includes(':')) {
    if (await connectIfTcp(serial)) {
      listed = await listDevices()
      if (listed.map.get(serial) === 'device') return false
    }
  }

  const state = listed.map.get(serial)
  if (state === 'offline') {
    const now = Date.now()
    if (now - (lastRecoverAt.get(serial) || 0) >= RECOVER_COOLDOWN_MS) {
      lastRecoverAt.set(serial, now)
      await run(['reconnect', 'offline'], 10_000)
      await new Promise((r) => setTimeout(r, 1500))
      listed = await listDevices()
      if (listed.map.get(serial) === 'device') return false
    }
  }
  // unauthorized 需要用户在手机上点允许，反复重置只会重复弹窗
  if (state === 'unauthorized') return false

  const anyOnline = [...listed.map.values()].includes('device')
  const stuck = listed.map.has(serial) && listed.map.get(serial) !== 'device'
  const serverBroken = listed.broken
  const now = Date.now()
  if (!(serverBroken || (stuck && !anyOnline)) || now - lastRebuildAt < REBUILD_COOLDOWN_MS) return false

  lastRebuildAt = now
  lastError = 'adb server rebuilt (throttled)'
  await run(['kill-server'], 10_000)
  await new Promise((r) => setTimeout(r, 1000))
  await run(['start-server'], 15_000)
  await new Promise((r) => setTimeout(r, 2000))
  if (serial.includes(':')) {
    lastConnectAt.delete(serial)
    await connectIfTcp(serial)
    await new Promise((r) => setTimeout(r, 1200))
  }
  // 关键：重建的是全局 adb server，必须把其他通道已注册的端口一起恢复
  for (const s of new Set([...routes.values()].map((v) => v.serial))) {
    if (await deviceOnline(s)) await applyRoutes(s)
  }
  return true
}

/** USB 序列号不在线时，尝试无线 adb（Tailscale 地址），返回实际可用的 serial */
async function resolveSerial(serial, wireless) {
  if (await deviceOnline(serial)) return serial
  const w = String(wireless || '').trim()
  if (!w || w === serial) return serial
  if (await connectIfTcp(w)) {
    await new Promise((r) => setTimeout(r, 400))
    if (await deviceOnline(w)) return w
  }
  return serial
}

async function ensure(body) {
  const configured = String(body?.serial || process.env.ADB_SERIAL || '').trim()
  if (!configured) throw new Error('serial required')
  const id = String(body?.id || 'default')
  const serial = await resolveSerial(configured, body?.wireless)
  const forward = new Map()
  const reverse = new Map()
  for (const pair of body.forward || []) {
    const [local, remote] = pair || []
    if (local && remote) forward.set(String(local), String(remote))
  }
  for (const pair of body.reverse || []) {
    const [local, remote] = pair || []
    if (local && remote) reverse.set(String(local), String(remote))
  }
  routes.set(id, { serial, forward, reverse, at: Date.now() })

  await recover(serial)
  const online = await deviceOnline(serial)
  const applied = online ? await applyRoutes(serial) : {}
  const routesOk = Object.values(applied).every((v) => v === 'ok')
  if (online && routesOk) lastError = ''
  else if (!online) lastError = lastError || 'device offline'
  return { ok: online && routesOk, configured, serial, deviceOnline: online, applied, lastRebuildAt, lastError }
}

function reply(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/health')) {
    return reply(res, 200, {
      ok: true,
      pid: process.pid,
      port: PORT,
      adb: ADB,
      routes: [...routes].map(([id, v]) => ({
        id,
        serial: v.serial,
        forward: [...v.forward],
        reverse: [...v.reverse],
        at: v.at,
      })),
      lastRebuildAt,
      lastError,
    })
  }
  if (req.method === 'POST' && req.url.startsWith('/ensure')) {
    let buf = ''
    req.on('data', (d) => {
      buf += d
      if (buf.length > 64 * 1024) req.destroy()
    })
    req.on('end', () => {
      let body
      try { body = JSON.parse(buf || '{}') } catch { return reply(res, 400, { ok: false, error: 'bad json' }) }
      serialize(() => ensure(body))
        .then((r) => reply(res, 200, r))
        .catch((e) => reply(res, 500, { ok: false, error: String(e?.message || e) }))
    })
    return
  }
  reply(res, 404, { ok: false, error: 'not found' })
})

server.on('error', (e) => {
  // 已有健康 broker 时静默退出，由调用方复用；端口被别的程序占用才报错
  if (e?.code === 'EADDRINUSE') process.exit(0)
  console.error(`[adb-broker] ${e?.message || e}`)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`[adb-broker] listening ${HOST}:${PORT} adb=${ADB}`)
})
