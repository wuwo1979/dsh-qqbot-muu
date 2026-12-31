// T4 回归：统一目录印象卡编辑 API（memory-panel 的 directory-card-save）与 UI 最小入口/rawId 脱敏。
// 临时数据根 + 合成数据库/快照；不连微信/QQ/小天才，不调用真实模型。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
const tmp = mkdtempSync(join(tmpdir(), 'qqbot-t4-card-'))
const Q1 = 'A'.repeat(32)
const QA = { id: 'qq:test01', label: 'QQ · 测试主账号' }
let pass = 0
const ok = async (name, fn) => { await fn(); pass += 1; console.log('  ✓ ' + name) }
const wj = (p, o) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2), 'utf8') }

try {
  const root = join(tmp, 'dshqqbot')
  mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
  mkdirSync(join(root, '.qqbot'), { recursive: true })
  const mem = await import('../dshqqbot/.qqbot-extensions/lib/memory.mjs')
  assert.equal(mem.setPersona(root, `c2c:${Q1}`, { ckey: 'card:甲', cvalue: '甲：原卡内容', weight: 2 }).ok, true)
  assert.equal(mem.setPersona(root, '__global__', { ckey: 'card:乙', cvalue: '乙：全局卡内容', weight: 2 }).ok, true)
  assert.equal(mem.setPersona(root, 'wechat:wxid_oldfriend', { ckey: 'card:旧友', cvalue: '旧友：旧版本画像', weight: 2 }).ok, true)
  assert.equal(mem.setPersona(root, 'c2c:DEADBEEF', { ckey: 'card:无主卡', cvalue: '无主卡：不知道归谁', weight: 2 }).ok, true)
  {
    const db = new DatabaseSync(join(root, '.qqbot', 'memory.db'))
    db.exec('CREATE TABLE IF NOT EXISTS chat(fp TEXT PRIMARY KEY, scope TEXT NOT NULL, ts INTEGER NOT NULL, dir TEXT, sender_id TEXT, sender TEXT, kind TEXT, text TEXT, media TEXT, msg_id TEXT, src TEXT)')
    db.prepare('INSERT INTO chat(fp,scope,ts,dir,sender_id,sender,kind,text,msg_id,src) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('fp-fixture-1', `c2c:${Q1}`, Date.now(), 'in', Q1, '甲', 'text', '夹具消息', 'm1', 'qq')
    db.close()
  }
  const { buildDirectory, writeSnapshot } = await import('../dshqqbot/.qqbot-extensions/lib/channel-directory.mjs')
  // 旧 wechat: 画像不应可编辑；再放一个已过期微信账号的联系人卡
  writeSnapshot(root, 'wechat', {
    plugin: 'dsh-wechat-muu', instanceId: 'old', state: 'ready', account: { id: 'wxid_old', label: '旧号' },
    contacts: [{ rawId: 'wxid_oldfriend', name: '旧友' }], groups: [],
  })
  const snapDir = join(root, '.qqbot', 'channel-directory')
  const wf = (await import('node:fs')).readdirSync(snapDir).find((n) => n.startsWith('wechat-'))
  const wjSnap = JSON.parse(readFileSync(join(snapDir, wf), 'utf8')); wjSnap.updatedAt = Date.now() - 200_000
  writeFileSync(join(snapDir, wf), JSON.stringify(wjSnap), 'utf8')

  let d = buildDirectory(root, { qqAccount: QA })
  const qqCard = d.cards.find((c) => c.scope === `c2c:${Q1}` && c.key === 'card:甲')
  assert.ok(qqCard); assert.equal(qqCard.editable, true)
  const legacyCard = d.cards.find((c) => c.scope === 'wechat:wxid_oldfriend')
  assert.ok(legacyCard); assert.equal(legacyCard.editable, false)
  const deadCard = d.cards.find((c) => c.scope === 'c2c:DEADBEEF')
  assert.ok(deadCard); assert.equal(deadCard.editable, false)

  // 通过 memory-panel 真实路由 handler 调 API
  let route = null
  const ctx = { webServer: { register(r) { route = r; return () => {} } } }
  const hook = await import('../dshqqbot/.qqbot-extensions/hooks/memory-panel.mjs')
  await hook.run({ ctx, dataRoot: root, logger: { info() {}, warn() {}, error() {} }, digestAfterMs: 3600_000 })
  assert.ok(route && route.path === '/api/qqbot-settings/memory-panel')
  const call = async (body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'; req.url = '/api/qqbot-settings/memory-panel'; req.headers = { 'content-type': 'application/json' }
    const out = { code: 0, body: '' }
    const res = {
      writeHead(code) { out.code = code },
      end(s) { out.body += s || '' },
    }
    await route.handler(req, res)
    return { code: out.code, ...JSON.parse(out.body || '{}') }
  }

  await ok('修改 QQ 联系人印象卡：只改对应卡内容，保留名字与权重，其他卡不动', async () => {
    const r = await call({ action: 'directory-card-save', scope: `c2c:${Q1}`, key: 'card:甲', text: '新卡内容（人工修订）' })
    assert.equal(r.ok, true, r.error)
    const v = mem.getPersonaValue(root, `c2c:${Q1}`, 'card:甲')
    assert.equal(v.value, '甲：新卡内容（人工修订）')
    {
      const db = new DatabaseSync(join(root, '.qqbot', 'memory.db'), { readOnly: true })
      assert.equal(db.prepare('SELECT weight FROM persona WHERE scope=? AND ckey=?').get(`c2c:${Q1}`, 'card:甲').weight, 2)
      db.close()
    }
    assert.equal(mem.getPersonaValue(root, '__global__', 'card:乙').value, '乙：全局卡内容')
    const d2 = buildDirectory(root, { qqAccount: QA })
    const c2 = d2.cards.find((c) => c.scope === `c2c:${Q1}` && c.key === 'card:甲')
    assert.equal(c2.text, '新卡内容（人工修订）'); assert.equal(c2.name, '甲')
    assert.ok(r.directory && r.directory.cards.some((c) => c.text === '新卡内容（人工修订）'), '返回最新目录')
  })

  await ok('拒绝编辑未归属/歧义/旧版历史/不存在的卡，且不改库', async () => {
    const before = mem.getPersonaValue(root, 'c2c:DEADBEEF', 'card:无主卡').value
    const bad = async (body, re) => {
      const r = await call({ action: 'directory-card-save', ...body })
      assert.equal(r.ok, false, JSON.stringify(r)); assert.match(String(r.error), re)
    }
    await bad({ scope: 'c2c:DEADBEEF', key: 'card:无主卡', text: '不该写入' }, /未归属|不可编辑|未绑定|歧义/)
    await bad({ scope: 'wechat:wxid_oldfriend', key: 'card:旧友', text: '不该写入' }, /历史|账号|过期|不可编辑|未绑定/)
    await bad({ scope: `c2c:${Q1}`, key: 'card:不存在', text: 'x' }, /不存在|未找到|目录/)
    await bad({ scope: `c2c:${Q1}`, key: 'fam:甲', text: 'x' }, /印象卡|card|不可编辑|无效/)
    await bad({ scope: `c2c:${Q1}`, key: 'card:甲', text: '   ' }, /内容|不能为空|无效/)
    assert.equal(mem.getPersonaValue(root, 'c2c:DEADBEEF', 'card:无主卡').value, before)
    assert.equal(mem.getPersonaValue(root, 'wechat:wxid_oldfriend', 'card:旧友').value, '旧友：旧版本画像')
  })

  await ok('UI 有最小编辑入口且页面不直接暴露完整 rawId', () => {
    const src = readFileSync(join(REPO, 'client', 'qqbot-settings.js'), 'utf8')
    assert.match(src, /data-mem-dir-card-edit/)
    assert.match(src, /directory-card-save/)
    assert.match(src, /maskMemRawId|maskRawId/)
    assert.doesNotMatch(src, /rawId: ' \+ esc\(c\.rawId\)/)
    assert.doesNotMatch(src, /rawId: ' \+ esc\(o\.rawId\)/)
  })

  console.log(`\nselftest-t4-card-edit: ${pass} 项通过`)
} finally {
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* DB 句柄可能延迟释放，临时目录交给系统清理 */ }
}
