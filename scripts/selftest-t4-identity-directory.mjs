// T4 回归：微信账号身份锁定 / 失联快照 / 旧 wechat: 归属 / XTC 原生事实 / 旧 priorityWxids 群 / 同名成员。
// 只用临时目录、合成人物与假 HTTP；不接触任何真实账号数据或生产路径。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
const tmp = mkdtempSync(join(tmpdir(), 'qqbot-t4-id-'))
process.env.QQBOT_REPO_ROOT = REPO
process.env.QQBOT_MEMORY_DATA_ROOT = join(tmp, 'memory-root')
mkdirSync(process.env.QQBOT_MEMORY_DATA_ROOT, { recursive: true })

const { WechatChannel } = await import('../dsh-wechat-muu/index.mjs')
const {
  buildDirectory, setDirectoryPriority, writeSnapshot, loadChannelPrefs, isChannelPriority,
} = await import('../dshqqbot/.qqbot-extensions/lib/channel-directory.mjs')
const { loadGroupTiers, policyFor } = await import('../dshqqbot/.qqbot-extensions/lib/group-tiers.mjs')

let pass = 0
const ok = async (name, fn) => { await fn(); pass += 1; console.log('  ✓ ' + name) }
const wj = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2), 'utf8') }
const find = (dir, p, a, k, r) => dir.objects.find((o) => o.platform === p && o.accountId === a && o.kind === k && o.rawId === r)
const QA = { id: 'qq:test01', label: 'QQ · 测试主账号' }

function makeChannel(root, stateDir, getPeople) {
  const c = Object.create(WechatChannel.prototype)
  Object.assign(c, {
    stateDir, _dirRoot: root, _instanceId: 'i-test-' + Math.random().toString(36).slice(2),
    _loadedAt: Date.now(), cfg: { priorityOnly: true, priorityGroups: [], priorityWxids: [], privateBlocklist: [], recentContextLimit: 6 },
    people: { people: [] }, peopleAt: 0, _bridgeUsers: [], watchLabels: new Map(), _discoveredGroups: [],
    _groupsDiscovery: { ok: null, lastError: '尚未探测' }, stopped: false, _dirSnapAt: 0, _dirSnapBusy: false,
    sessionMap: {}, log: { info() {}, debug() {}, warn() {}, error() {} }, pushLog() {},
    _ctxHash: new Map(), recentReplies: new Map(), lastInboundAt: new Map(), batches: new Map(),
    pending: new Map(), collectors: new Map(), notes: { notes: [] },
  })
  c.http = async (url) => {
    if (url === '/wx/people') { const r = getPeople(); if (r instanceof Error) throw r; return { ok: true, json: { people: r } } }
    if (url === '/wx/users') return { ok: true, json: { users: [] } }
    if (url === '/wx/watch') return { ok: true, json: { watch: [], groups: [], discovery: { ok: null } } }
    throw Error('unexpected url ' + url)
  }
  return c
}

try {
  await ok('首次解析后账号锁定到私有状态；/wx/people 失败时保留 A 且快照不再 ready，旧偏好/会话不拆账号', async () => {
    const root = join(tmp, 'r1'); mkdirSync(join(root, '.qqbot'), { recursive: true })
    const stateDir = join(tmp, 's1')
    let people = [
      { wxid: 'wxid_acct_a', name: '小蓝', relation: '小蓝自己的微信账号' },
      { wxid: 'wxid_friend', name: '甲', relation: '朋友' },
    ]
    const c = makeChannel(root, stateDir, () => people)
    await c.fetchPeople(true)
    assert.deepEqual(c.accountInfo(), { id: 'wxid_acct_a', label: '小蓝' })
    const lockFile = join(stateDir, 'account-identity.json')
    assert.ok(existsSync(lockFile), '账号身份应写入私有持久状态')
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).id, 'wxid_acct_a')
    const scopeA = c.scopeOf('wxid_friend')
    assert.match(scopeA, /^wechat-acct:wxid_acct_a:/)

    // /wx/people 瞬时失败：不得回退 wechat-bridge，也不得把快照写成 ready 新账号
    people = new Error('ECONNRESET transient')
    await c.fetchPeople(true)
    assert.deepEqual(c.accountInfo(), { id: 'wxid_acct_a', label: '小蓝' })
    assert.equal(c.scopeOf('wxid_friend'), scopeA)
    const snapFail = c.directorySnapshot()
    assert.equal(snapFail.account.id, 'wxid_acct_a')
    assert.notEqual(snapFail.state, 'ready', '身份接口不可达时快照必须标 unavailable/stale')
    await c.saveDirectorySnapshot(true)
    let d = buildDirectory(root, { qqAccount: QA })
    assert.equal(d.accounts.filter((a) => a.platform === 'wechat').length, 1, '不得凭空拆出第二个微信账号')
    const accA = d.accounts.find((a) => a.platform === 'wechat' && a.id === 'wxid_acct_a')
    assert.ok(accA); assert.equal(accA.online, false); assert.notEqual(accA.status, 'active')
    const staleObj = find(d, 'wechat', 'wxid_acct_a', 'person', 'wxid_friend')
    assert.ok(staleObj); assert.equal(staleObj.canManage, false, '失联快照对象不可管理')
    let r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_acct_a', kind: 'person', rawId: 'wxid_friend', on: true }, { qqAccount: QA })
    assert.equal(r.ok, false); assert.match(r.error, /过期|不可用|仅展示|只展示|已失效/)
    assert.equal(isChannelPriority(root, 'wechat', 'wxid_acct_a', 'person', 'wxid_friend'), null, '失败写入不得留下无效偏好')

    // self 联系人暂缺但 /wx/people 正常：仍保留 A，标 unavailable，不创建 wechat-bridge
    people = [{ wxid: 'wxid_friend', name: '甲', relation: '朋友' }]
    await c.fetchPeople(true)
    assert.deepEqual(c.accountInfo(), { id: 'wxid_acct_a', label: '小蓝' })
    const snapMissing = c.directorySnapshot()
    assert.equal(snapMissing.account.id, 'wxid_acct_a')
    assert.notEqual(snapMissing.state, 'ready')
    await c.saveDirectorySnapshot(true)
    d = buildDirectory(root, { qqAccount: QA })
    assert.equal(d.accounts.some((a) => a.platform === 'wechat' && a.id === 'wechat-bridge'), false)
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).id, 'wxid_acct_a')

    // 新实例重启（同一私有状态）：还没拿到任何人物数据也必须沿用已锁定账号
    let down = new Error('bridge down')
    const restarted = makeChannel(root, stateDir, () => down)
    down = new Error('bridge down')
    await restarted.fetchPeople(true)
    assert.deepEqual(restarted.accountInfo(), { id: 'wxid_acct_a', label: '小蓝' })
    assert.notEqual(restarted.directorySnapshot().state, 'ready')
  })

  await ok('从未解析出自身账号时不得写出 ready 的 wechat-bridge 快照或目录账号', async () => {
    const root = join(tmp, 'r2'); mkdirSync(join(root, '.qqbot'), { recursive: true })
    const c = makeChannel(root, join(tmp, 's2'), () => [{ wxid: 'wxid_only_friend', name: '朋友' }])
    await c.fetchPeople(true)
    const snap = c.directorySnapshot()
    assert.notEqual(snap.state, 'ready')
    await c.saveDirectorySnapshot(true)
    const d = buildDirectory(root, { qqAccount: QA })
    assert.equal(d.accounts.some((a) => a.platform === 'wechat' && a.id === 'wechat-bridge'), false, '未确认身份不得误建本机桥账号')
    assert.equal(d.objects.some((o) => o.platform === 'wechat' && o.accountId === 'wechat-bridge'), false)
  })

  await ok('只有明确观察到不同真实账号才切 B：A 的会话/特别关心/记忆作用域不串到 B', async () => {
    const root = join(tmp, 'r3'); mkdirSync(join(root, '.qqbot'), { recursive: true })
    const stateDir = join(tmp, 's3')
    let people = [
      { wxid: 'wxid_acct_a', name: '旧号', relation: '小蓝自己的微信账号' },
      { wxid: 'wxid_same', name: '同一个人', facts: ['A 的事实'] },
    ]
    const c = makeChannel(root, stateDir, () => people)
    await c.fetchPeople(true)
    await c.saveDirectorySnapshot(true)
    let d = buildDirectory(root, { qqAccount: QA })
    let r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_acct_a', kind: 'person', rawId: 'wxid_same', on: true }, { qqAccount: QA })
    assert.equal(r.ok, true, r.error)
    c.sessionMap = { 'u:wxid_same': { sid: 'session-a', accountId: 'wxid_acct_a' }, 'g:room@chatroom': { sid: 'session-g', accountId: 'wxid_acct_a' } }
    const scopeA = c.scopeOf('wxid_same')
    assert.deepEqual(Object.keys(c.currentSessions()).sort(), ['g:room@chatroom', 'u:wxid_same'])

    people = [
      { wxid: 'wxid_acct_b', name: '新号', relation: '小蓝自己的微信账号' },
      { wxid: 'wxid_same', name: '同一个人', facts: ['B 的事实'] },
    ]
    await c.fetchPeople(true)
    assert.deepEqual(c.accountInfo(), { id: 'wxid_acct_b', label: '新号' })
    assert.equal(JSON.parse(readFileSync(join(stateDir, 'account-identity.json'), 'utf8')).id, 'wxid_acct_b')
    assert.notEqual(c.scopeOf('wxid_same'), scopeA, 'B 的会话/记忆 scope 必须与 A 不同')
    assert.deepEqual(c.currentSessions(), {}, 'A 的会话记录不得出现在 B')
    await c.saveDirectorySnapshot(true)
    d = buildDirectory(root, { qqAccount: QA })
    const bObj = find(d, 'wechat', 'wxid_acct_b', 'person', 'wxid_same')
    assert.ok(bObj); assert.equal(bObj.priority, false, 'A 的特别关心不得沿用到 B')
    assert.equal(bObj.canManage, true)
    assert.equal(isChannelPriority(root, 'wechat', 'wxid_acct_b', 'person', 'wxid_same'), null)
    assert.equal(isChannelPriority(root, 'wechat', 'wxid_acct_a', 'person', 'wxid_same'), true, 'A 自己的偏好记录保留但不串号')
    const aAcc = d.accounts.find((a) => a.platform === 'wechat' && a.id === 'wxid_acct_a')
    if (aAcc) assert.equal(aAcc.online, false, '切换后旧账号 A 不应仍显示当前在线')
    const aObj = find(d, 'wechat', 'wxid_acct_a', 'person', 'wxid_same')
    if (aObj) assert.equal(aObj.canManage, false)
  })

  await ok('旧 wechat: 台账/画像保守归 legacy，不挂到当前 fresh 账号；XTC 原生 facts 成卡；无小天才不出现本机桥账号', () => {
    const root = join(tmp, 'r4'); mkdirSync(join(root, '.qqbot', 'channel-directory'), { recursive: true })
    mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
    const db = new DatabaseSync(join(root, '.qqbot', 'memory.db'))
    db.exec('CREATE TABLE chat(scope TEXT,src TEXT,dir TEXT,ts INTEGER,sender TEXT,sender_id TEXT); CREATE TABLE persona(scope TEXT,ckey TEXT,cvalue TEXT,ts INTEGER);')
    const ac = db.prepare('INSERT INTO chat(scope,src,dir,ts,sender,sender_id) VALUES(?,?,?,?,?,?)')
    ac.run('wechat:wxid_oldfriend', 'wechat', 'in', 10, '旧友', 'wxid_oldfriend')
    ac.run('wechat:oldroom@chatroom', 'wechat', 'in', 11, '旧群友', 'wxid_x')
    ac.run(`c2c:${'A'.repeat(32)}`, 'wechat', 'in', 12, '显式关联', 'wxid_linked')
    ac.run('c2c:880012345', 'wechat', 'in', 13, '同数字但无平台证明', 'wxid_numlink')
    db.prepare('INSERT INTO persona(scope,ckey,cvalue,ts) VALUES(?,?,?,?)').run('wechat:wxid_oldfriend', 'card:旧友', '旧友：旧版本画像', 5)
    db.close()
    writeSnapshot(root, 'wechat', {
      plugin: 'dsh-wechat-muu', instanceId: 'i-wx', state: 'ready', account: { id: 'wxid_cur', label: '当前号' },
      contacts: [
        { rawId: 'wxid_linked', name: '显式关联', link: { qq: 'A'.repeat(32) }, facts: [] },
        { rawId: 'wxid_numlink', name: '同数字联系人', link: { qq: '880012345' }, facts: [] },
        { rawId: 'wxid_dup1', name: '同名人', facts: [] },
        { rawId: 'wxid_dup2', name: '同名人', facts: [] },
      ], groups: [],
    })
    writeSnapshot(root, 'xtc', {
      plugin: 'dsh-xtc-muu', instanceId: 'i-xtc', state: 'ready', account: { id: 'xtc-bridge', label: '小天才 · 本机桥' },
      contacts: [{ rawId: '880012345', name: '小朋友', facts: ['小天才原生事实一'] }], groups: [],
    })
    let d = buildDirectory(root, { qqAccount: QA })
    const legacyRow = find(d, 'wechat', 'wechat-legacy', 'person', 'wxid_oldfriend')
    assert.ok(legacyRow, '旧 wechat: 行应归历史 legacy 账号'); assert.equal(legacyRow.pluginState, 'historical'); assert.equal(legacyRow.canManage, false)
    assert.equal(find(d, 'wechat', 'wxid_cur', 'person', 'wxid_oldfriend'), undefined, '旧行不得挂到当前 fresh 账号')
    assert.equal(find(d, 'wechat', 'wxid_cur', 'group', 'oldroom@chatroom'), undefined)
    assert.ok(find(d, 'wechat', 'wechat-legacy', 'group', 'oldroom@chatroom'))
    const oldCard = d.cards.find((c) => c.scope === 'wechat:wxid_oldfriend')
    assert.ok(oldCard); assert.equal(oldCard.accountId, 'wechat-legacy'); assert.equal(oldCard.linked, true)
    // 显式 qqId 关联仍归微信联系人，不按同名/同数字乱绑
    assert.equal(find(d, 'wechat', 'wxid_cur', 'person', 'wxid_linked').activity.messages, 1)
    assert.equal(find(d, 'wechat', 'wxid_cur', 'person', 'wxid_numlink').activity.messages, 0, '数字 qqId 与小天才/未知数字同形且无 QQ 所有权证明时不得误绑 canonical 行')
    // XTC 原生 facts 必须进入统一卡片视图
    const xtcFacts = d.cards.find((c) => c.platform === 'xtc' && c.kind === 'facts' && c.rawId === '880012345')
    assert.ok(xtcFacts, 'XTC contacts.facts 应投影为渠道原生事实卡'); assert.match(xtcFacts.text, /小天才原生事实一/)
    assert.equal(find(d, 'xtc', 'xtc-bridge', 'person', '880012345').hasImpression, true)
    // 同名不同 openid 偏好互不影响
    let r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_cur', kind: 'person', rawId: 'wxid_dup1', on: true }, { qqAccount: QA })
    assert.equal(r.ok, true, r.error)
    assert.equal(find(r.directory, 'wechat', 'wxid_cur', 'person', 'wxid_dup1').priority, true)
    assert.equal(find(r.directory, 'wechat', 'wxid_cur', 'person', 'wxid_dup2').priority, false)

    // 完全没有小天才快照/peers/台账时，不应凭空出现 xtc-bridge 账号
    const empty = join(tmp, 'r-empty'); mkdirSync(join(empty, '.qqbot'), { recursive: true })
    const de = buildDirectory(empty, { qqAccount: QA })
    assert.equal(de.accounts.some((a) => a.platform === 'xtc'), false, '无小天才数据时不得凭空出现本机桥账号')
    assert.equal(de.objects.some((o) => o.platform === 'xtc'), false)
  })

  await ok('快照过期/不可用对象 canManage=false 且写入失败原因明确；不写无效偏好', async () => {
    const root = join(tmp, 'r5'); mkdirSync(join(root, '.qqbot', 'channel-directory'), { recursive: true })
    mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
    writeSnapshot(root, 'wechat', {
      plugin: 'dsh-wechat-muu', instanceId: 'old', state: 'ready', account: { id: 'wxid_expired', label: '过期号' },
      contacts: [{ rawId: 'wxid_old', name: '旧联系人' }], groups: [{ rawId: 'old@chatroom', name: '旧群' }],
    })
    // 把 updatedAt 改到 75s 以前，模拟过期快照
    const dir = join(root, '.qqbot', 'channel-directory')
    const f = (await import('node:fs')).readdirSync(dir).find((n) => n.startsWith('wechat-'))
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8')); j.updatedAt = Date.now() - 120_000
    writeFileSync(join(dir, f), JSON.stringify(j), 'utf8')
    let d = buildDirectory(root, { qqAccount: QA })
    const acc = d.accounts.find((a) => a.platform === 'wechat' && a.id === 'wxid_expired')
    assert.ok(acc); assert.equal(acc.online, false); assert.equal(acc.status, 'stale')
    const o = find(d, 'wechat', 'wxid_expired', 'person', 'wxid_old')
    assert.ok(o); assert.equal(o.canManage, false); assert.equal(o.historical, true)
    const r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_expired', kind: 'person', rawId: 'wxid_old', on: true }, { qqAccount: QA })
    assert.equal(r.ok, false); assert.match(r.error, /过期|不可用|失效|仅展示|只展示/)
    assert.equal(loadChannelPrefs(root).channels.wechat, undefined)

    // 非 ready 的 unavailable 新快照也不可管理
    writeSnapshot(root, 'wechat', {
      plugin: 'dsh-wechat-muu', instanceId: 'new', state: 'unavailable', account: { id: 'wxid_offline', label: '暂不可用号' },
      contacts: [{ rawId: 'wxid_tmp', name: '暂缺联系人' }], groups: [],
    })
    d = buildDirectory(root, { qqAccount: QA })
    const offAcc = d.accounts.find((a) => a.platform === 'wechat' && a.id === 'wxid_offline')
    assert.ok(offAcc); assert.equal(offAcc.online, false); assert.equal(offAcc.status, 'unavailable')
    const offObj = find(d, 'wechat', 'wxid_offline', 'person', 'wxid_tmp')
    assert.ok(offObj); assert.equal(offObj.canManage, false)
    const r2 = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_offline', kind: 'person', rawId: 'wxid_tmp', on: true }, { qqAccount: QA })
    assert.equal(r2.ok, false); assert.match(r2.error, /过期|不可用|失效|仅展示|只展示/)
  })

  await ok('旧 priorityWxids 里的群仍兼容；显式取消优先；默认档位 normal/compact；目录显示群 legacyPriority', async () => {
    const root = join(tmp, 'r6'); mkdirSync(join(root, '.qqbot'), { recursive: true })
    const c = makeChannel(root, join(tmp, 's6'), () => [
      { wxid: 'wxid_acct_a', name: '小蓝', relation: '小蓝自己的微信账号' },
      { wxid: 'wxid_g', name: '旧群里的联系人' },
    ])
    c.cfg.priorityOnly = true
    c.cfg.priorityWxids = ['legacy@chatroom']
    await c.fetchPeople(true)
    assert.equal(c.tierOf('legacy@chatroom'), 'priority', '旧 priorityWxids 里的群 id 应兼容为 priority')
    assert.equal(c.tierOf('unknown@chatroom'), 'normal', '默认档位应是 normal')
    assert.equal(c.tierPolicy('unknown@chatroom').profile, 'compact')
    await c.saveDirectorySnapshot(true)
    let d = buildDirectory(root, { qqAccount: QA })
    const g = find(d, 'wechat', 'wxid_acct_a', 'group', 'legacy@chatroom')
    assert.ok(g); assert.equal(g.priority, true); assert.equal(g.prioritySource, 'legacy-plugin-config')
    let r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_acct_a', kind: 'group', rawId: 'legacy@chatroom', on: false }, { qqAccount: QA })
    assert.equal(r.ok, true, r.error)
    assert.equal(c.tierOf('legacy@chatroom'), 'normal', '显式取消必须压过旧 priorityWxids')
    assert.equal(find(r.directory, 'wechat', 'wxid_acct_a', 'group', 'legacy@chatroom').priority, false)
    // 默认群等级策略（无配置）保持 normal/compact
    const rt = join(tmp, 'r-default'); mkdirSync(join(rt, '.qqbot-extensions', 'data'), { recursive: true })
    const tiers = loadGroupTiers(rt, {})
    assert.equal(tiers.defaultTier, 'normal'); assert.deepEqual(tiers.priority, [])
    assert.equal(policyFor('normal', {}).profile, 'compact'); assert.equal(policyFor('normal', {}).capture, false)
  })

  await ok('同群同名不同 openid：目录对象/特别关心/记忆作用域互不混淆', () => {
    const root = join(tmp, 'r7'); mkdirSync(join(root, '.qqbot', 'msg-history', 'g'), { recursive: true })
    mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
    const ID1 = '1'.repeat(32), ID2 = '2'.repeat(32), G = '3'.repeat(32)
    writeFileSync(join(root, '.qqbot', 'msg-history', 'g', '2026-12-29.jsonl'),
      [ID1, ID2].map((id) => JSON.stringify({ s: id, n: '同名群友' })).join('\n') + '\n')
    wj(join(root, '.qqbot', 'groups.json'), { [G]: { name: '同名测试群', lastAt: 100 } })
    const db = new DatabaseSync(join(root, '.qqbot', 'memory.db'))
    db.exec('CREATE TABLE chat(scope TEXT,src TEXT,dir TEXT,ts INTEGER,sender TEXT,sender_id TEXT); CREATE TABLE persona(scope TEXT,ckey TEXT,cvalue TEXT,ts INTEGER);')
    const ac = db.prepare('INSERT INTO chat(scope,src,dir,ts,sender,sender_id) VALUES(?,?,?,?,?,?)')
    ac.run(`group:${G}`, 'qq', 'in', 1, '同名群友', ID1)
    ac.run(`group:${G}`, 'qq', 'in', 2, '同名群友', ID2)
    ac.run(`c2c:${ID1}`, 'qq', 'in', 3, '同名群友', ID1)
    ac.run(`c2c:${ID2}`, 'qq', 'in', 4, '同名群友', ID2)
    db.close()
    let d = buildDirectory(root, { qqAccount: QA })
    const p1 = find(d, 'qq', QA.id, 'person', ID1), p2 = find(d, 'qq', QA.id, 'person', ID2)
    assert.ok(p1 && p2); assert.notEqual(p1.key, p2.key); assert.equal(p1.name, '同名群友'); assert.equal(p2.name, '同名群友')
    const r = setDirectoryPriority(root, { platform: 'qq', accountId: QA.id, kind: 'person', rawId: ID1, on: true }, { qqAccount: QA })
    assert.equal(r.ok, true, r.error)
    assert.equal(find(r.directory, 'qq', QA.id, 'person', ID1).priority, true)
    assert.equal(find(r.directory, 'qq', QA.id, 'person', ID2).priority, false)
  })

  console.log(`\nselftest-t4-identity-directory: ${pass} 项通过`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
