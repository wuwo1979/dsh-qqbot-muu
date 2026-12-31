// 跨渠道统一管理：隔离夹具覆盖命名空间、偏好写回、旧名单迁移、同名/同数字 ID、快照过期。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  buildDirectory, setDirectoryPriority, migrateLegacyTiers, writeSnapshot,
  isChannelPriority, loadChannelPrefs,
} from '../dshqqbot/.qqbot-extensions/lib/channel-directory.mjs'
import { loadPeople, scopeFor, aliasesFor, personFor } from '../dshqqbot/.qqbot-extensions/lib/person-link.mjs'
import { WechatChannel } from '../dsh-wechat-muu/index.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'qqbot-dir-'))
const root = join(tmp, 'dshqqbot')
const Q1 = 'A'.repeat(32), Q3 = 'B'.repeat(32), G1 = 'C'.repeat(32)
const Q2 = '1357912345' // 故意与 XTC 联系人同数字 ID，同时也是 QQ 数字联系人
const XTC = '880012345'
let pass = 0
const ok = (name, fn) => { fn(); pass += 1; console.log('  ✓ ' + name) }
const wj = (p, o) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2), 'utf8') }

try {
  mkdirSync(join(root, '.qqbot', 'msg-history', 'g'), { recursive: true })
  mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
  mkdirSync(join(root, '.qqbot', 'channel-directory'), { recursive: true })
  writeFileSync(join(root, '.qqbot', 'msg-history', 'g', '2026-12-29.jsonl'), [
    { s: Q1, n: '联系人甲' }, { s: Q2, n: '同名人' }, { s: Q3, n: '联系人乙' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  wj(join(root, '.qqbot', 'groups.json'), { [G1]: { name: 'QQ家庭群', lastAt: 1000 } })
  wj(join(root, '.qqbot', 'xtc-peers.json'), { [XTC]: '同名人', [Q2]: '同名人' })
  wj(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), {
    defaultTier: 'normal', priority: [G1], priorityPeople: [Q1, Q2, Q3], normal: [],
  })
  const db = new DatabaseSync(join(root, '.qqbot', 'memory.db'))
  db.exec(`CREATE TABLE chat(scope TEXT, src TEXT, dir TEXT, ts INTEGER, sender TEXT, sender_id TEXT);
    CREATE TABLE persona(scope TEXT, ckey TEXT, cvalue TEXT, ts INTEGER);`)
  const ac = db.prepare('INSERT INTO chat(scope,src,dir,ts,sender,sender_id) VALUES(?,?,?,?,?,?)')
  ac.run(`c2c:${Q1}`, 'msg-history', 'in', 10, '联系人甲', Q1)
  ac.run(`c2c:${Q2}`, 'msg-history', 'in', 11, '同名人', Q2)
  ac.run(`c2c:${Q3}`, 'msg-history', 'in', 12, '联系人乙', Q3)
  ac.run(`group:${G1}`, 'msg-history', 'in', 13, '群友', Q1)
  ac.run('group:FAKE', 'ha-recovery', 'out', 14, '测试', 'bot')
  for (let i = 0; i < 7; i++) ac.run(`c2c:${Q3}`, 'wechat', i % 2 ? 'out' : 'in', 20 + i, i % 2 ? '小蓝' : '联系人乙', i % 2 ? 'bot' : 'wxid_mu')
  ac.run('wechat:wxid_duo', 'wechat', 'in', 30, '同名人', 'wxid_duo')
  ac.run('wechat:111@chatroom', 'wechat', 'in', 31, '群友', 'wxid_mu')
  ac.run('wechat:111@chatroom', 'wechat', 'out', 32, '小蓝', 'bot')
  for (let i = 0; i < 6; i++) ac.run(`c2c:${XTC}`, 'xtc', i % 2 ? 'out' : 'in', 40 + i, i % 2 ? '小蓝' : '同名人', i % 2 ? 'bot' : XTC)
  const af = db.prepare('INSERT INTO persona(scope,ckey,cvalue,ts) VALUES(?,?,?,?)')
  af.run('__global__', 'card:联系人乙', '联系人乙：QQ 全局卡', 1)
  af.run('__global__', 'card:联系人甲', '联系人甲：QQ 全局卡', 2)
  af.run(`c2c:${Q2}`, 'card:同名人', '同名人：同数字 scope 的卡', 3) // c2c:Q2 同时有 QQ/XTC 台账 → 必须无法归属
  af.run('wechat:wxid_duo', 'card:同名人', '同名人：微信卡', 4)
  af.run(`c2c:${XTC}`, 'card:同名人', '同名人：小天才卡', 5)
  af.run('c2c:DEADBEEF', 'card:无主卡', '无主卡：不知道归谁', 6)
  db.close()

  writeSnapshot(root, 'wechat', {
    plugin: 'dsh-wechat-muu', instanceId: 'i-wx', loadedAt: Date.now(), state: 'ready',
    account: { id: 'wxid_self', label: '测试微信账号' },
    capabilities: { completeGroupList: true, groupListReason: 'WCX 返回 2 个群' },
    contacts: [
      { rawId: 'wxid_duo', name: '同名人', relation: '微信侧', facts: ['微信侧事实'], legacyPriority: true },
      { rawId: 'wxid_other', name: '同名人', relation: '同名另一位', facts: [] },
      { rawId: 'wxid_mu', name: '联系人乙', link: { qq: Q3 }, facts: ['喜欢测试'] },
      { rawId: 'wxid_legacy', name: '旧兼容', legacyPriority: true },
    ],
    groups: [
      { rawId: '111@chatroom', name: '家庭群', legacyPriority: true, source: 'watch' },
      { rawId: '222@chatroom', name: '只有分组列表有，没发过言', legacyPriority: false, source: 'wcx-contacts' },
    ],
  })
  writeSnapshot(root, 'xtc', {
    plugin: 'dsh-xtc-muu', instanceId: 'i-xtc', loadedAt: Date.now(), state: 'ready',
    account: { id: 'xtc-bridge', label: '小天才 · 本机桥' }, capabilities: { completeGroupList: false, groupListReason: '一对一，无群聊' },
    contacts: [{ rawId: Q2, name: '同名人', facts: [] }, { rawId: XTC, name: '同名人', facts: [] }], groups: [],
  })

  const qa = { id: 'qq:test01', label: 'QQ · 测试主账号' }
  let d = buildDirectory(root, { qqAccount: qa })
  const find = (dir, p, a, k, r) => dir.objects.find((o) => o.platform === p && o.accountId === a && o.kind === k && o.rawId === r)
  ok('QQ-only 数据完整，ha-recovery 假群不进入目录', () => {
    assert.ok(find(d, 'qq', qa.id, 'group', G1)); assert.ok(find(d, 'qq', qa.id, 'person', Q1));
    assert.equal(d.objects.some((o) => o.rawId === 'FAKE'), false)
    assert.equal(find(d, 'qq', qa.id, 'group', G1).priority, true)
    assert.equal(find(d, 'qq', qa.id, 'person', Q1).priority, true)
  })
  ok('同名同名人分属 QQ/微信两个 wxid/小天才，各有独立 key', () => {
    const w1 = find(d, 'wechat', 'wxid_self', 'person', 'wxid_duo')
    const w2 = find(d, 'wechat', 'wxid_self', 'person', 'wxid_other')
    const x = find(d, 'xtc', 'xtc-bridge', 'person', XTC)
    assert.ok(w1 && w2 && x); assert.notEqual(w1.key, w2.key); assert.notEqual(w1.key, x.key)
    assert.equal(w1.name, '同名人'); assert.equal(w2.name, '同名人'); assert.equal(x.name, '同名人')
  })
  ok('同数字 ID 1357912345：QQ 对象与小天才对象分开，旧名单项无法判定 → unknown 保留不绑定', () => {
    const q = find(d, 'qq', qa.id, 'person', Q2), x = find(d, 'xtc', 'xtc-bridge', 'person', Q2)
    assert.ok(q && x); assert.notEqual(q.key, x.key)
    assert.equal(q.priority, false, '数字 ID 冲突时不能把旧 QQ 名单当作已确认 QQ 特别关心')
    const u = find(d, 'unknown', 'qq-legacy', 'person', Q2)
    assert.ok(u, '旧名单原始项应以 unknown 展示'); assert.equal(u.priority, true); assert.equal(u.canManage, false)
    assert.match(u.warning, /同时存在于 QQ 与 XTC/)
  })
  ok('微信完整群列表（含未发言群）+ 观察群；群与个人都是独立对象', () => {
    assert.ok(find(d, 'wechat', 'wxid_self', 'group', '111@chatroom'))
    assert.ok(find(d, 'wechat', 'wxid_self', 'group', '222@chatroom'))
    assert.equal(find(d, 'wechat', 'wxid_self', 'group', '222@chatroom').activity.messages, 0)
    assert.equal(find(d, 'wechat', 'wxid_self', 'group', '111@chatroom').activity.messages, 0, '旧版无账号前缀群台账不挂到当前 fresh 账号')
    assert.equal(find(d, 'wechat', 'wechat-legacy', 'group', '111@chatroom').activity.messages, 2, '旧群台账归历史 legacy 账号')
    assert.equal(d.accounts.find((a) => a.platform === 'wechat').capabilities.completeGroupList, true)
    assert.equal(find(d, 'wechat', 'wxid_self', 'person', 'wxid_mu').activity.messages, 7, '显式 qqId 关联的 canonical 私聊台账归到微信联系人')
    assert.equal(find(d, 'qq', qa.id, 'person', Q3).activity.messages, 1, 'QQ 对象只统计 QQ 台账，不混入微信 7 条')
  })
  ok('印象卡按来源/作用域归位；同名不合并，歧义卡未归属，global 卡不硬绑', () => {
    const wx = d.cards.filter((c) => c.source === 'memory.persona' && c.platform === 'wechat')
    assert.equal(wx.length, 1); assert.equal(wx[0].rawId, 'wxid_duo'); assert.equal(wx[0].accountId, 'wechat-legacy'); assert.equal(wx[0].linked, true)
    const xt = d.cards.filter((c) => c.source === 'memory.persona' && c.platform === 'xtc')
    assert.equal(xt.length, 1); assert.equal(xt[0].rawId, XTC); assert.equal(xt[0].linked, true)
    const amb = d.cards.find((c) => c.scope === `c2c:${Q2}`)
    assert.equal(amb.platform, 'unknown'); assert.equal(amb.linked, false); assert.match(amb.warning, /无法确认/)
    const glob = d.cards.find((c) => c.scope === '__global__'); assert.equal(glob.platform, 'global'); assert.equal(glob.linked, false)
    const dead = d.cards.find((c) => c.scope === 'c2c:DEADBEEF'); assert.equal(dead.linked, false); assert.equal(dead.platform, 'unknown')
    const wxFacts = d.cards.filter((c) => c.platform === 'wechat' && c.source === 'wechat-bridge/people.json')
    assert.ok(wxFacts.some((c) => c.rawId === 'wxid_duo' && c.text.includes('微信侧事实')))
    assert.equal(find(d, 'xtc', 'xtc-bridge', 'person', XTC).impressionCount, 1)
    assert.equal(find(d, 'wechat', 'wxid_self', 'person', 'wxid_duo').hasImpression, true)
  })
  ok('偏好：显式取消旧 legacyPriority=true 生效；显式恢复生效；跨平台互不影响', () => {
    let r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_self', kind: 'group', rawId: '111@chatroom', on: false, revision: d.revision }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error)
    assert.equal(isChannelPriority(root, 'wechat', 'wxid_self', 'group', '111@chatroom'), false)
    assert.equal(find(r.directory, 'wechat', 'wxid_self', 'group', '111@chatroom').priority, false)
    assert.equal(find(r.directory, 'wechat', 'wxid_self', 'person', 'wxid_legacy').priority, true, '另一对象旧配置不被误改')
    assert.equal(find(r.directory, 'xtc', 'xtc-bridge', 'person', XTC).priority, false, '微信偏好不影响小天才')
    r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_self', kind: 'group', rawId: '111@chatroom', on: true }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error); assert.equal(find(r.directory, 'wechat', 'wxid_self', 'group', '111@chatroom').priority, true)
    r = setDirectoryPriority(root, { platform: 'wechat', accountId: 'wxid_self', kind: 'person', rawId: 'wxid_duo', on: false }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error); assert.equal(isChannelPriority(root, 'wechat', 'wxid_self', 'person', 'wxid_duo'), false)
    r = setDirectoryPriority(root, { platform: 'xtc', accountId: 'xtc-bridge', kind: 'person', rawId: XTC, on: true }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error); assert.equal(isChannelPriority(root, 'xtc', 'xtc-bridge', 'person', XTC), true)
    assert.equal(find(r.directory, 'qq', qa.id, 'person', Q1).priority, true)
  })
  ok('偏好写入拒绝错账号/不存在对象/旧 revision/非法 ID/unknown 项', () => {
    const bad = (ch, re) => { const r = setDirectoryPriority(root, ch, { qqAccount: qa }); assert.equal(r.ok, false); if (re) assert.match(r.error, re) }
    bad({ platform: 'wechat', accountId: 'wxid_self', kind: 'group', rawId: '111@chatroom', on: true, revision: 'stale' }, /刷新/)
    bad({ platform: 'wechat', accountId: 'wxid_OTHER', kind: 'group', rawId: '111@chatroom', on: true }, /不在当前/)
    bad({ platform: 'xtc', accountId: 'other', kind: 'person', rawId: XTC, on: true }, /不在当前/)
    bad({ platform: 'wechat', accountId: 'wxid_self', kind: 'group', rawId: '999@chatroom', on: true }, /不在当前/)
    bad({ platform: 'unknown', accountId: 'qq-legacy', kind: 'person', rawId: Q2, on: false }, /无效/)
    bad({ platform: 'qq', accountId: qa.id, kind: 'group', rawId: '../' + G1, on: true }, /无效|不在当前/)
  })
  ok('QQ 统一入口写回旧 group-tiers，只改目标；QQ 原名单保持格式', () => {
    let r = setDirectoryPriority(root, { platform: 'qq', accountId: qa.id, kind: 'group', rawId: G1, on: false }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error); assert.equal(find(r.directory, 'qq', qa.id, 'group', G1).priority, false)
    r = setDirectoryPriority(root, { platform: 'qq', accountId: qa.id, kind: 'person', rawId: Q1, on: false }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error); assert.equal(find(r.directory, 'qq', qa.id, 'person', Q1).priority, false)
    assert.equal(find(r.directory, 'qq', qa.id, 'person', Q3).priority, true)
    const tiers = JSON.parse(readFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), 'utf8'))
    assert.ok(!tiers.priorityPeople.includes(Q1)); assert.ok(tiers.priorityPeople.includes(Q3))
  })
  ok('微信插件真实读取共享偏好：tierOf/isPriority 即时覆盖旧 priorityGroups；账号来自 self 联系人', () => {
    const c = Object.create(WechatChannel.prototype)
    c.cfg = { priorityOnly: true, priorityGroups: ['111@chatroom'], priorityWxids: ['wxid_duo', 'wxid_legacy'], privateBlocklist: [] }
    c.people = { people: [{ wxid: 'wxid_self', name: '小蓝', relation: '小蓝自己的微信账号' }, { wxid: 'wxid_duo', name: '同名人', facts: ['微信侧事实'] }, { wxid: 'wxid_mu', name: '联系人乙', qqId: Q3 }] }
    c._dirRoot = root; c._groupsDiscovery = { ok: true, count: 2 }; c._discoveredGroups = [{ rawId: '222@chatroom', name: '列表群' }]; c.watchLabels = new Map([['111@chatroom', '家庭群']]); c._instanceId = 'i-test'; c._loadedAt = Date.now(); c.stopped = false
    assert.deepEqual(c.accountInfo(), { id: 'wxid_self', label: '小蓝' })
    assert.equal(c.tierOf('111@chatroom'), 'priority') // 当前 prefs=true（上上条已设为 true）
    assert.equal(c._isPriorityWechatPerson('wxid_duo'), false) // prefs 显式 false 覆盖旧配置 true
    assert.equal(c._isPriorityWechatPerson('wxid_legacy'), true) // 没设过 → 旧配置照常生效
    assert.equal(c._isPriorityWechatPerson('wxid_mu'), false)
    const snap = c.directorySnapshot()
    assert.equal(snap.contacts.some((x) => x.rawId === 'wxid_self'), false, '快照不包含机器人自己的账号当联系人')
    assert.equal(snap.groups.length, 2); assert.equal(snap.capabilities.completeGroupList, true)
    assert.deepEqual(snap.contacts.find((x) => x.rawId === 'wxid_mu').link, { qq: Q3 })
    assert.equal(snap.contacts.find((x) => x.rawId === 'wxid_duo').facts[0], '微信侧事实')
  })
  ok('快照过期/stopped 不冒充在线当前，仍保留最后已知对象', async () => {
    // 使用另一账号，避免覆盖当前 active 快照
    writeSnapshot(root, 'wechat', { plugin: 'dsh-wechat-muu', instanceId: 'old', state: 'stopped', account: { id: 'wxid_old', label: '旧微信账号' }, contacts: [{ rawId: 'wxid_old_friend', name: '旧账号的人' }], groups: [{ rawId: 'old@chatroom', name: '旧群' }] })
    const dd = buildDirectory(root, { qqAccount: qa })
    const acc = dd.accounts.find((a) => a.platform === 'wechat' && a.id === 'wxid_old')
    assert.ok(acc); assert.equal(acc.online, false)
    const o = find(dd, 'wechat', 'wxid_old', 'person', 'wxid_old_friend'); assert.ok(o); assert.equal(o.pluginState, 'stale'); assert.equal(o.historical, true)
    // 旧账号对象不进入当前账号
    assert.equal(find(dd, 'wechat', 'wxid_self', 'person', 'wxid_old_friend'), undefined)
    assert.equal(find(dd, 'wechat', 'wxid_old', 'person', 'wxid_old_friend').accountId, 'wxid_old')
  })

  ok('迁移：XTC 数字 ID 归位、QQ/未知保留、画像与聊天记录不删、备份存在、幂等', () => {
    const r2 = join(tmp, 'dshqqbot-mig')
    mkdirSync(join(r2, '.qqbot-extensions', 'data'), { recursive: true })
    mkdirSync(join(r2, '.qqbot', 'msg-history', 'g'), { recursive: true })
    writeFileSync(join(r2, '.qqbot', 'msg-history', 'g', '2026-12-29.jsonl'), JSON.stringify({ s: Q1, n: '联系人甲' }) + '\n')
    wj(join(r2, '.qqbot', 'xtc-peers.json'), { [XTC]: '同名人' })
    wj(join(r2, '.qqbot-extensions', 'data', 'group-tiers.json'), { defaultTier: 'normal', priority: [], priorityPeople: [Q1, Q2, XTC, '999999999'], normal: [] })
    const db2 = new DatabaseSync(join(r2, '.qqbot', 'memory.db'))
    db2.exec('CREATE TABLE chat(scope TEXT,src TEXT,dir TEXT,ts INTEGER,sender TEXT,sender_id TEXT); CREATE TABLE persona(scope TEXT,ckey TEXT,cvalue TEXT,ts INTEGER);')
    db2.prepare('INSERT INTO persona VALUES(?,?,?,?)').run(`c2c:${XTC}`, 'card:同名人', '同名人：要保留的画像', 7)
    db2.prepare('INSERT INTO chat VALUES(?,?,?,?,?,?)').run(`c2c:${XTC}`, 'xtc', 'in', 8, '同名人', XTC)
    db2.close()
    const hb=join(r2,'.qqbot','gateway-heartbeat.json')
    wj(hb,{pid:process.pid,at:new Date(0)})
    assert.equal(migrateLegacyTiers(r2,{qqAccount:qa}).ok,false)
    wj(hb,{pid:2147483647,at:new Date(0)})
    const m1 = migrateLegacyTiers(r2, { qqAccount: qa })
    assert.equal(m1.ok, true, m1.error); assert.deepEqual(m1.moved.map((x) => x.rawId), [XTC]); assert.deepEqual(m1.unknown, [Q2, '999999999'])
    const tiersFile = join(r2, '.qqbot-extensions', 'data', 'group-tiers.json')
    const bak = readdirSync(join(r2, '.qqbot-extensions', 'data')).filter((f) => /group-tiers\.json\.pre-channel-migrate-.*\.bak$/.test(f))
    assert.equal(bak.length, 1, '必须存在带时间戳迁移前备份')
    assert.ok(JSON.parse(readFileSync(join(r2, '.qqbot-extensions', 'data', bak[0]), 'utf8')).priorityPeople.includes(XTC), '备份保留原记录')
    const t = JSON.parse(readFileSync(tiersFile, 'utf8')).priorityPeople
    assert.ok(!t.includes(XTC), 'XTC ID 已从 QQ 名单归位'); assert.ok(t.includes(Q1)); assert.ok(t.includes(Q2)); assert.ok(t.includes('999999999'))
    const p = loadChannelPrefs(r2)
    assert.equal(p.channels.xtc['xtc-bridge'].people[XTC].priority, true)
    const db3 = new DatabaseSync(join(r2, '.qqbot', 'memory.db'), { readOnly: true })
    assert.equal(db3.prepare('SELECT COUNT(*) n FROM persona').get().n, 1); assert.equal(db3.prepare('SELECT COUNT(*) n FROM chat').get().n, 1)
    db3.close()
    const d2 = buildDirectory(r2, { qqAccount: qa })
    assert.equal(find(d2, 'xtc', 'xtc-bridge', 'person', XTC).priority, true)
    assert.equal(d2.cards.find((c) => c.rawId === XTC).platform, 'xtc')
    assert.equal(find(d2, 'unknown', 'qq-legacy', 'person', Q2).canManage, false)
    assert.equal(find(d2, 'unknown', 'qq-legacy', 'person', '999999999').canManage, false)
    const m2 = migrateLegacyTiers(r2, { qqAccount: qa })
    assert.equal(m2.ok, true); assert.equal(m2.unchanged, true); assert.deepEqual(m2.moved, [])
  })
  ok('person-link：同名同名人(微信 wxid vs 小天才数字)不合并；显式 qqId 仍关联；昵称不进入别名索引', () => {
    const repo = join(tmp, 'repo')
    const dr = join(repo, 'dshqqbot')
    mkdirSync(join(repo, 'wechat-bridge'), { recursive: true }); mkdirSync(join(repo, 'xtc-bridge'), { recursive: true }); mkdirSync(join(dr, '.qqbot'), { recursive: true })
    writeFileSync(join(repo, 'wechat-bridge', 'people.json'), JSON.stringify({ people: [
      { wxid: 'wxid_duo', name: '同名人', relation: '微信侧' },
      { wxid: 'wxid_mu', name: '联系人乙', qqId: Q3 },
    ] }))
    writeFileSync(join(repo, 'xtc-bridge', 'people.json'), JSON.stringify({ people: [
      { xtcId: XTC, name: '同名人', aliases: ['同名人', '别名乙'], watchIds: ['watch0001'] },
    ] }))
    const reg = loadPeople(dr)
    const names = reg.persons.filter((x) => x.name === '同名人')
    assert.equal(names.length, 2, '同名不同平台的同名人必须是两个人')
    assert.equal(scopeFor(dr, 'wechat', 'wxid_duo'), 'c2c:wxid_duo')
    assert.equal(scopeFor(dr, 'xtc', XTC), `xtc:c2c:${XTC}`, '独立小天才必须使用平台命名空间，不得回落裸 c2c 数字')
    assert.equal(scopeFor(dr, 'xtc', 'watch0001'), `xtc:c2c:${XTC}`, '同一 XTC 人的 watchId 归到同一个 xtc scope')
    assert.deepEqual(aliasesFor(dr, `c2c:${XTC}`), [`c2c:${XTC}`], '裸 c2c 数字只属于 QQ，不能解析到同数字 XTC 人')
    assert.ok(!aliasesFor(dr, `c2c:${XTC}`).includes('c2c:wxid_duo'))
    assert.ok(aliasesFor(dr, `xtc:c2c:${XTC}`).includes(`xtc:c2c:${XTC}`))
    assert.ok(!aliasesFor(dr, `xtc:c2c:${XTC}`).includes(`c2c:${XTC}`), 'XTC 读侧不得带回裸 c2c 数字')
    assert.ok(!aliasesFor(dr, 'wechat:wxid_duo').includes(`xtc:c2c:${XTC}`))
    assert.ok(!aliasesFor(dr, 'wechat:wxid_duo').includes(`c2c:${XTC}`))
    assert.equal(personFor(dr, 'wechat', '同名人'), null)
    assert.equal(personFor(dr, 'xtc', '同名人'), null)
    assert.equal(scopeFor(dr, 'wechat', 'wxid_mu'), `c2c:${Q3}`)
    assert.ok(aliasesFor(dr, `c2c:${Q3}`).includes('wechat:wxid_mu'))
    const pD = reg.persons.find((x) => x.name === '同名人' && x.id === 'wxid_duo')
    assert.ok(pD && pD.aliases.wechat.includes('wxid_duo')); assert.equal(pD.aliases.xtc.length, 0)
    const pX = reg.persons.find((x) => x.name === '同名人' && x.id === XTC)
    assert.ok(pX && pX.aliases.xtc.includes(XTC)); assert.equal(pX.aliases.wechat.length, 0)
  })
  console.log(`\nselftest-channel-directory: ${pass}/${pass} 通过`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
