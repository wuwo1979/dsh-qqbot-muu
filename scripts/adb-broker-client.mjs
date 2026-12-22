/**
 * adb 管家的客户端（P0-1）
 *
 * 通道侧只调这里，不直接执行 kill-server / start-server。
 * broker 不在就拉起来；拉起失败返回 { ok:false }，调用方走「只 reconnect、不杀守护」的兜底。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.ADB_BROKER_PORT || 4355)
const BASE = `http://127.0.0.1:${PORT}`
let lastSpawnAt = 0

export async function brokerHealth(timeoutMs = 800) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetch(`${BASE}/health`, { signal: ac.signal })
    return r.ok ? await r.json() : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 拿一个能跑脚本的 node：Electron 的 process.execPath 会重新打开应用，不能直接用 */
function nodeBin() {
  const override = String(process.env.ADB_BROKER_NODE || '').trim()
  if (override) return override
  if (/node(\.exe)?$/i.test(process.execPath)) return process.execPath
  // 2026-12-19：兜底路径跟着环境变量走，不写死作者机的盘符
  for (const p of [
    join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'nodejs', 'node.exe'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
  ]) {
    try { if (existsSync(p)) return p } catch { /* ignore */ }
  }
  return 'node'
}

export async function ensureBroker() {
  if (await brokerHealth()) return true
  // 30 秒内不重复尝试拉起，避免健康检查失败时刷进程
  if (Date.now() - lastSpawnAt > 30_000) {
    lastSpawnAt = Date.now()
    try {
      const child = spawn(nodeBin(), [join(HERE, 'adb-broker.mjs')], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: process.env,
      })
      child.on('error', () => { /* 拉起失败由下面的轮询兜底 */ })
      child.unref()
    } catch { /* ignore */ }
  }
  for (let i = 0; i < 8; i += 1) {
    await new Promise((r) => setTimeout(r, 300))
    if (await brokerHealth()) return true
  }
  return false
}

/**
 * 注册并确保端口存在（必要时由 broker 统一重建 adb 并恢复所有通道的端口）。
 * @param {{id?:string, serial:string, wireless?:string, forward?:string[][], reverse?:string[][], timeoutMs?:number}} opts
 */
export async function ensureAdbRoutes({ id = 'default', serial, wireless = '', forward = [], reverse = [], timeoutMs = 25_000 } = {}) {
  const up = await ensureBroker()
  if (!up) return { ok: false, error: 'adb-broker unavailable' }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetch(`${BASE}/ensure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, serial, wireless, forward, reverse }),
      signal: ac.signal,
    })
    const json = await r.json().catch(() => null)
    return { ok: r.ok && json?.ok !== false, ...(json || {}) }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  } finally {
    clearTimeout(timer)
  }
}
