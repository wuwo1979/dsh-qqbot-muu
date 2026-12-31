// 第三阶段 P0 补充：从实际 CLI 入口启动设备直接交接（独立子进程 + 隔离本地回环对端桩），验证必须追平、在途未清/同步失败不释放、追平后目标接权前可读回来源端数据。
// 测试专用：QQBOT_WX_CLI_TEST_HTTP=1 仅允许 127.0.0.1 明文回环；正式 CLI 路径仍走 mTLS 证书固定。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL, fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const { channelGrantBody, signChannelGrant } = await import(pathToFileURL(join(repo, 'dist/features/ha-channel-grant.js')).href)
const { exportBusinessDelta, applyBusinessDelta } = await import(pathToFileURL(join(repo, 'scripts/dsh-business-merge.mjs')).href)
const { directHandoff } = await import(pathToFileURL(join(repo, 'scripts/wx-direct-handoff.mjs')).href)
const CLI = join(repo, 'scripts/wx-direct-handoff.mjs')
const HARNESS = join(repo, 'scripts/wx-device-harness.mjs')
const keys = {}
for (const n of ['pc', 'x21a', 'tb132fu']) keys[n] = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const APP_ID = 'wx_app_cli_fixture', ACCOUNT = createHash('sha256').update(APP_ID).digest('hex'), DEP = 'muu'
const TMP = []
const tempDir = (tag) => { const d = mkdtempSync(join(tmpdir(), 'cli3-' + tag + '-')); TMP.push(d); return d }
function seedMemory(dir, rows = []) {
  mkdirSync(join(dir, '.qqbot'), { recursive: true })
  const db = new DatabaseSync(join(dir, '.qqbot', 'memory.db'))
  db.exec(`CREATE TABLE IF NOT EXISTS chat(fp TEXT PRIMARY KEY,scope TEXT,ts INTEGER,dir TEXT,sender_id TEXT,sender TEXT,kind TEXT,text TEXT,media TEXT,msg_id TEXT,src TEXT);
    CREATE TABLE IF NOT EXISTS mem(id TEXT PRIMARY KEY,scope TEXT,kind TEXT,subj TEXT,text TEXT,vec BLOB,ts INTEGER,hits INTEGER DEFAULT 0,last_hit INTEGER,src TEXT,pinned_at INTEGER DEFAULT 0,priority INTEGER DEFAULT 0,supersedes TEXT DEFAULT '',superseded_by TEXT DEFAULT '',src_msg_id TEXT DEFAULT '');
    CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(id UNINDEXED, scope UNINDEXED, text);
    CREATE TABLE IF NOT EXISTS persona(id TEXT PRIMARY KEY,scope TEXT,ckey TEXT,cvalue TEXT,weight REAL DEFAULT 1,ts INTEGER);
    CREATE TABLE IF NOT EXISTS promise(id TEXT PRIMARY KEY,scope TEXT,text TEXT,due_ts INTEGER,created_ts INTEGER,status TEXT DEFAULT 'pending',settled_ts INTEGER,note TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS mem_entity(scope TEXT,name TEXT,kind TEXT,ts INTEGER,hits INTEGER DEFAULT 0,PRIMARY KEY(scope,name));
    CREATE TABLE IF NOT EXISTS mem_edge(scope TEXT,src TEXT,rel TEXT,dst TEXT,mem_id TEXT,ts INTEGER,valid_from INTEGER,valid_to INTEGER,status TEXT DEFAULT 'active',superseded_by TEXT,src_kind TEXT DEFAULT 'rule',PRIMARY KEY(scope,src,rel,dst,mem_id));`)
  for (const r of rows) db.prepare('INSERT OR IGNORE INTO chat(fp,scope,ts,dir,sender_id,sender,kind,text,media,msg_id,src) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(r.fp, r.scope, r.ts, r.dir, r.sender_id, r.sender, r.kind, r.text, r.media, r.msg_id, r.src)
  db.close()
}
function initDevice(node, { seed = [] } = {}) {
  const dir = tempDir(node)
  mkdirSync(join(dir, 'standby'), { recursive: true }); mkdirSync(join(dir, 'phone'), { recursive: true })
  writeFileSync(join(dir, 'standby/settings.json'), JSON.stringify({ appId: APP_ID }))
  writeFileSync(join(dir, 'phone/pair.json'), JSON.stringify({ node, deployment: DEP }))
  writeFileSync(join(dir, 'standby/trusted-issuers.json'), JSON.stringify({ pc: keys.pc.publicKey, x21a: keys.x21a.publicKey, tb132fu: keys.tb132fu.publicKey }))
  writeFileSync(join(dir, 'standby/ha-control.json'), JSON.stringify({ schema: 1, pause: 'none' }))
  writeFileSync(join(dir, 'standby/node-ed25519.key'), keys[node].privateKey, { mode: 0o600 })
  seedMemory(join(dir, 'standby/dshqqbot'), seed)
  return dir
}
function harness(node, dir) {
  const child = spawn(process.execPath, [HARNESS], { cwd: dir, env: { ...process.env, DSH_HA_NODE: node, DSH_WX_NODE: node, DSH_HA_DEPLOYMENT: DEP }, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map(); let seq = 0
  createInterface({ input: child.stdout }).on('line', (line) => { let m; try { m = JSON.parse(line) } catch { return } const w = pending.get(m.id); if (w) { pending.delete(m.id); w(m) } })
  const raw = (cmd, payload = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, res); child.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n'); setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(Error(node + ' timeout ' + cmd)) } }, 8000).unref() })
  return { async call(cmd, args) { const payload = cmd === 'takeover' || cmd === 'renew' ? { grant: args } : cmd === 'handoff' || cmd === 'renewOffline' ? (args || {}) : {}; const r = await raw(cmd, payload); if (!r.ok) throw Error(r.error); return r.result }, close() { try { child.stdin.end(); child.kill() } catch {} } }
}
function runCli(cwd, args, env = {}) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, DSH_HA_NODE: 'x21a', DSH_WX_NODE: 'x21a', DSH_HA_DEPLOYMENT: DEP, QQBOT_WX_CLI_TEST_HTTP: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', (d) => { out += d }); p.stderr.on('data', (d) => { err += d })
    p.on('close', (code) => res({ code, out, err }))
  })
}

const now = Date.now()
const phoneDir = initDevice('x21a', { seed: [{ fp: 'id:group:g1:cli-ev-1', scope: 'group:g1', ts: now, dir: 'in', sender_id: 'u1', sender: '合成用户', kind: 'text', text: 'SOURCE_ONLY_MARKER_CLI_7f3a', media: null, msg_id: 'cli-ev-1', src: 'msg-history' }] })
const padDir = initDevice('tb132fu')
const padRoot = join(padDir, 'standby/dshqqbot'); const phoneRoot = join(phoneDir, 'standby/dshqqbot')
const phone = harness('x21a', phoneDir); const pad = harness('tb132fu', padDir)
let failDelta = false, requests = { takeover: 0, apply: 0, delta: 0 }
const server = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c
  const b = body ? JSON.parse(body) : {}
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  try {
    if (req.url === '/status') return send(200, await pad.call('status'))
    if (req.url === '/wx-takeover') { requests.takeover++; const r = await pad.call('takeover', b); return send(200, { ok: true, ...r }) }
    if (req.url === '/business-delta') { requests.delta++; if (failDelta) return send(500, { error: 'peer-delta-failed' }); return send(200, exportBusinessDelta({ dataRoot: padRoot, cursor: b.cursor || {}, limit: b.limit || 256 })) }
    if (req.url === '/business-apply') { requests.apply++; const r = applyBusinessDelta({ dataRoot: padRoot, ...b, origin: 'x21a' }); return send(r.ok === false ? 409 : 200, r) }
    return send(404, { error: 'not-found' })
  } catch (e) { return send(500, { error: String(e?.message || e) }) }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const peerUrl = 'http://127.0.0.1:' + port
try {
  const g0 = signChannelGrant(channelGrantBody({ grantId: randomBytes(16).toString('hex'), channel: 'wechat', account: ACCOUNT, deployment: DEP, issuer: 'pc', target: 'x21a', epoch: 1, leaseExpiresAt: now + 25 * 60_000, issuedAt: now }), keys.pc.privateKey)
  await phone.call('takeover', g0)
  writeFileSync(join(phoneDir, 'standby/wx-peers.json'), JSON.stringify({ peers: { tb132fu: { url: peerUrl, pin: 'test-pin' } } }))
  // 1) 缺同步器：导出函数直接拒绝，不发任何请求
  await assert.rejects(() => directHandoff({ callFrom: async () => ({}), callTo: async () => { throw Error('must-not-call') }, fromNode: 'x21a', toNode: 'tb132fu', account: ACCOUNT, deployment: DEP, trustedFromKey: keys.x21a.publicKey, trustedToKey: keys.tb132fu.publicKey }), /缺少设备间数据同步器/)
  // 2) 实际 CLI：对端 delta 失败 + 在途任务未清 -> 非零退出且发起端仍持权、未调用 takeover
  const args = ['tb132fu', peerUrl, 'test-pin']
  failDelta = true
  const r1 = await runCli(phoneDir, args)
  assert.notEqual(r1.code, 0, 'sync failure must fail CLI'); assert.match(r1.err, /同步|追平|失败/)
  assert.equal((await phone.call('status')).wx.enabled, true); assert.equal(requests.takeover, 0)
  failDelta = false
  mkdirSync(join(phoneDir, 'standby/dsh-wechat-muu'), { recursive: true })
  writeFileSync(join(phoneDir, 'standby/dsh-wechat-muu/work.json'), JSON.stringify({ at: Date.now(), inFlight: 2, queued: 0 }))
  const r2 = await runCli(phoneDir, args)
  assert.notEqual(r2.code, 0, 'in-flight work must block CLI'); assert.match(r2.err, /在途/)
  assert.equal((await phone.call('status')).wx.enabled, true); assert.equal(requests.takeover, 0)
  // 3) 真实 CLI 成功：先追平（来源端独有事件写入对端 memory.db），再释放本机并接管平板
  writeFileSync(join(phoneDir, 'standby/dsh-wechat-muu/work.json'), JSON.stringify({ at: Date.now(), inFlight: 0, queued: 0 }))
  const r3 = await runCli(phoneDir, args)
  assert.equal(r3.code, 0, r3.err)
  const out = JSON.parse(r3.out)
  assert.equal(out.ok, true); assert.equal(out.from, 'x21a'); assert.equal(out.to, 'tb132fu'); assert.equal(out.epoch, 2)
  assert.equal(requests.apply > 0, true, 'CLI must push local delta to peer before handoff')
  assert.equal(requests.takeover, 1)
  const padDb = new DatabaseSync(join(padRoot, '.qqbot/memory.db'), { readOnly: true })
  const row = padDb.prepare('SELECT text FROM chat WHERE msg_id=?').get('cli-ev-1'); padDb.close()
  assert.equal(row?.text, 'SOURCE_ONLY_MARKER_CLI_7f3a', '目标端接权前已追平来源端独有事件')
  const ps = await phone.call('status'); const ts = await pad.call('status')
  assert.equal(ps.wx.enabled, false); assert.equal(ts.wx.enabled, true); assert.equal(ts.wx.epoch, 2)
  console.log('PASS actual CLI entry: requires sync; sync failure / in-flight work block release; successful CLI pulls/pushes delta so target has source-only event before takeover')
} finally {
  phone.close(); pad.close(); await new Promise((r) => server.close(r)); for (const d of TMP) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
}
