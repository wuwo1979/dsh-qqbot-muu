// 0.1.39 P1：QQ 与小天才同数字 ID 的跨渠道身份/记忆隔离回归。
// 全部使用临时目录 + 合成数据 + 假发送器；真实经过 person-link / memory.mjs / SQLite /
// channel-store / aa-memory-recall / XTC 插件 / memory-agent / profile-core /
// channel-directory / identity-migration / qq_send 等模块。只读真实源码，不碰生产数据。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const tmp = mkdtempSync(join(tmpdir(), 'qqbot-identity-iso-'))
const repo = join(tmp, 'repo')
const root = join(repo, 'dshqqbot')
mkdirSync(join(root, '.qqbot'), { recursive: true })
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
mkdirSync(join(repo, 'wechat-bridge'), { recursive: true })
mkdirSync(join(repo, 'xtc-bridge'), { recursive: true })

const ID = '880012345'            // 未绑定：QQ 与小天才同数字
const EXPLICIT = '770012345'      // 显式同人：overlay 明确绑定 qq+xtc 同数字
const CATCH_ID = '660012345'      // 补回夹具
const Q_OPENID = 'D'.repeat(32)
const WX_QQ = 'F'.repeat(32)
const XTC_WATCH = 'watch0001'
const cfg = { replyTimeoutMs: 2000, pollIntervalMs: 1000 }

// 所有合成人物/好友关系都放临时 repo；主仓库的 people.json 不参与本测试。
writeFileSync(join(repo, 'wechat-bridge', 'people.json'), JSON.stringify({ people: [
  { wxid: 'wxid_link_fixture', name: '微信显式绑定', qqId: WX_QQ },
] }))
writeFileSync(join(repo, 'xtc-bridge', 'people.json'), JSON.stringify({ people: [
  { xtcId: ID, name: '小天才小朋友', watchIds: [XTC_WATCH] },
  { xtcId: CATCH_ID, name: '补回小天才' },
] }))
const peersObj = { [ID]: '小天才小朋友', [CATCH_ID]: '补回小天才' }
writeFileSync(join(root, '.qqbot', 'xtc-peers.json'), JSON.stringify(peersObj))
writeFileSync(join(root, '.qqbot', 'persons.json'), JSON.stringify({ persons: [
  { id: 'explicit-same-person', name: '显式同人', aliases: { qq: [EXPLICIT], xtc: [EXPLICIT] } },
] }))

// 先以克隆仓库为模块根加载插件（QQ_DATA_ROOT 在模块加载时固化到 env），
// 加载完再把 person-link 的仓库根指向临时 repo（合成 people.json）。
delete process.env.QQBOT_REPO_ROOT
process.env.QQBOT_MEMORY_DATA_ROOT = root
const imp = (p) => import(new URL(p, import.meta.url).href)
const personLink = await imp('../dshqqbot/.qqbot-extensions/lib/person-link.mjs')
const memory = await imp('../dshqqbot/.qqbot-extensions/lib/memory.mjs')
const channelStore = await imp('../dshqqbot/.qqbot-extensions/lib/channel-store.mjs')
const memoryAgent = await imp('../dshqqbot/.qqbot-extensions/lib/memory-agent.mjs')
const profileCore = await imp('../dshqqbot/.qqbot-extensions/lib/profile-core.mjs')
const { XtcChannel } = await imp('../dsh-xtc-muu/index.mjs')
const recallMw = await imp('../dshqqbot/.qqbot-extensions/inbound/aa-memory-recall.mjs')
const channelDirectory = await imp('../dshqqbot/.qqbot-extensions/lib/channel-directory.mjs')
const groupTiers = await imp('../dshqqbot/.qqbot-extensions/lib/group-tiers.mjs')
const identityMigration = await imp('../dshqqbot/.qqbot-extensions/lib/identity-migration.mjs')
const qqSend = (await imp('../dshqqbot/.qqbot-extensions/tools/qq_send.mjs')).default
const memoryTool = (await imp('../dshqqbot/.qqbot-extensions/tools/memory.mjs')).default
const catchup = await imp('../dist/features/catchup.js')
process.env.QQBOT_REPO_ROOT = repo

let pass = 0
const ok = async (name, fn) => { await fn(); pass += 1; console.log('  ✓ ' + name) }
const sql = (dbFile, fn) => { const db = new DatabaseSync(dbFile); try { return fn(db) } finally { db.close() } }
const memoryDb = join(root, '.qqbot', 'memory.db')
const rowsWith = (scope, needle) => sql(memoryDb, (db) => {
  const m = db.prepare('SELECT text FROM mem WHERE scope = ?').all(scope).map((r) => String(r.text))
  const p = db.prepare('SELECT cvalue FROM persona WHERE scope = ?').all(scope).map((r) => String(r.cvalue))
  const c = db.prepare('SELECT text FROM chat WHERE scope = ?').all(scope).map((r) => String(r.text))
  return [...m, ...p, ...c].filter((t) => t.includes(needle))
})

// 一个最小可用的 XtcChannel 替身：真实原型方法，仅替换宿主 agent 与会话事件循环。
function makeXtc(extra = {}) {
  const captured = []
  const sent = []
  const ch = Object.create(XtcChannel.prototype)
  Object.assign(ch, {
    cfg,
    status: {},
    collectors: new Map(),
    pending: new Map(),
    sessionMap: {},
    recentReplies: new Map(),
    recentReplies: new Map(),
    _reflecting: new Set(),
    pushLog() {},
    reflectTurn: async () => {},
    sendTo: async (id, text) => { sent.push([id, text]); return true },
    ...extra,
  })
  ch.ensureAgentFor = async (key, id) => {
    const sid = 'xtc-session-' + id
    return {
      intro: '',
      agent: {
        id: sid,
        followup: (msg) => {
          captured.push(String(msg?.content?.[0]?.text || ''))
          setTimeout(() => {
            ch.handleSessionEvent({ id: sid }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '小天才回复：收到' }] } } })
            ch.handleSessionEvent({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
          }, 0)
        },
      },
    }
  }
  return { ch, captured, sent }
}

try {
  // ── 1. person-link 平台命名空间与显式绑定 ───────────────────────────────
  await ok('person-link：同数字 QQ/XTC 写读 scope 不交叉；显式绑定与 watchId 仍可用', () => {
    const qScope = personLink.scopeFor(root, 'qq', ID)
    const xScope = personLink.scopeFor(root, 'xtc', ID)
    assert.equal(qScope, `c2c:${ID}`)
    assert.equal(xScope, `xtc:c2c:${ID}`)
    assert.notEqual(qScope, xScope)
    assert.equal(personLink.scopeFor(root, 'xtc', XTC_WATCH), xScope, 'watchId 归同一 XTC person')
    assert.deepEqual(personLink.aliasesFor(root, qScope), [qScope], '裸 c2c 数字不并小天才')
    assert.deepEqual(personLink.aliasesFor(root, xScope), [xScope], '小天才读侧不带回裸 c2c 数字')
    assert.equal(personLink.personFor(root, 'qq', ID), null)
    assert.equal(personLink.personFor(root, 'xtc', ID)?.scope, xScope)
    // 显式 overlay：同数字人工确认同人 → 合法共用
    const eScope = personLink.scopeFor(root, 'xtc', EXPLICIT)
    assert.equal(eScope, `c2c:${EXPLICIT}`)
    assert.equal(personLink.scopeFor(root, 'qq', EXPLICIT), eScope)
    const eAliases = personLink.aliasesFor(root, eScope)
    assert.ok(eAliases.includes(`c2c:${EXPLICIT}`) && eAliases.includes(`xtc:c2c:${EXPLICIT}`))
    // 微信 qqId 显式绑定仍是原来的 canonical 行为
    assert.equal(personLink.scopeFor(root, 'wechat', 'wxid_link_fixture'), `c2c:${WX_QQ}`)
    assert.ok(personLink.aliasesFor(root, `c2c:${WX_QQ}`).includes('wechat:wxid_link_fixture'))
    assert.ok(!personLink.aliasesFor(root, `c2c:${WX_QQ}`).includes(`xtc:c2c:${ID}`))
  })

  // ── 2. 入站写入 + 回忆检索（QQ 真中间件 / XTC 真插件）──────────────────
  await ok('入站写入/回忆：QQ 与小天才同数字 ID 不同私密词互不可见（真实模块+SQLite）', async () => {
    const qqSecret = 'QQ私密暗号：绿色狐狸住在松林'
    const xtcSecret = 'XTC私密暗号：蓝色海豚住在海湾'
    const rewrites = []
    const makeCtx = (text) => ({
      text,
      message: { kind: 'c2c', senderId: ID, senderName: 'QQ同数字联系人' },
      caps: {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      rewrite(o) { rewrites.push(String(o?.text || '')) },
    })
    const next = async () => {}
    recallMw._testResetRecallMemo()
    await recallMw.onInbound(makeCtx(qqSecret), next)
    const { ch, captured } = makeXtc()
    await ch.processInbound(ID, xtcSecret)
    const xScope = `xtc:c2c:${ID}`, qScope = `c2c:${ID}`
    assert.ok(rowsWith(qScope, '绿色狐狸').length > 0, 'QQ 私密词写入 QQ scope')
    assert.equal(rowsWith(qScope, '蓝色海豚').length, 0, 'QQ scope 不含小天才私密词')
    assert.ok(rowsWith(xScope, '蓝色海豚').length > 0, '小天才私密词写入 xtc scope')
    assert.equal(rowsWith(xScope, '绿色狐狸').length, 0, '小天才 scope 不含 QQ 私密词')

    // 通用记忆库直接按 scope 召回：不串
    const mcfg = memory.loadConfig(root)
    const qHitX = await memory.recall(root, qScope, '蓝色海豚', mcfg)
    const xHitQ = await memory.recall(root, xScope, '绿色狐狸', mcfg)
    assert.ok(!JSON.stringify(qHitX || []).includes('蓝色海豚'), 'QQ scope 召回不到小天才私密词')
    assert.ok(!JSON.stringify(xHitQ || []).includes('绿色狐狸'), '小天才 scope 召回不到 QQ 私密词')

    // QQ 中间件召回：查小天才词不出现；查自己词能出现（真实 onInbound 路径）
    recallMw._testResetRecallMemo()
    rewrites.length = 0
    await recallMw.onInbound(makeCtx('小天才的暗号是什么'), next)
    assert.ok(!rewrites.join('\n').includes('蓝色海豚'), 'QQ 入站注入不泄露小天才私密词')
    recallMw._testResetRecallMemo()
    rewrites.length = 0
    await recallMw.onInbound(makeCtx('绿色狐狸住在哪里'), next)
    assert.ok(rewrites.join('\n').includes('绿色狐狸'), 'QQ 入站召回自己的旧事正常')

    // XTC 插件 prompt：查 QQ 词不出现；查自己词能出现
    await ch.processInbound(ID, 'QQ的暗号是什么')
    assert.ok(!captured.at(-1).includes('绿色狐狸'), '小天才 prompt 不泄露 QQ 私密词')
    await ch.processInbound(ID, '蓝色海豚住在哪里')
    assert.ok(captured.at(-1).includes('蓝色海豚'), '小天才 prompt 召回自己的旧事正常')
  })

  // 显式绑定同人：XTC 写入可以在 QQ 侧按同一 canonical scope 读到（合法的同人关联）
  await ok('显式绑定同人仍共享记忆，但不会波及其他数字 ID', async () => {
    const eScope = `c2c:${EXPLICIT}`
    const { ch } = makeXtc()
    await ch.processInbound(EXPLICIT, '显式同人的共同暗号：金色凤凰')
    assert.ok(rowsWith(eScope, '金色凤凰').length > 0, '显式绑定 XTC 写入共享 canonical scope')
    const hits = await memory.recall(root, eScope, '金色凤凰', memory.loadConfig(root))
    assert.ok(JSON.stringify(hits).includes('金色凤凰'), '显式同人 QQ 侧可读')
    assert.equal(rowsWith(`xtc:c2c:${EXPLICIT}`, '金色凤凰').length, 0, '显式同人不另写一份隔离 scope')
    assert.equal(rowsWith(`c2c:${ID}`, '金色凤凰').length, 0)
  })

  // ── 3. 画像/熟识度/事实读取（memory-agent + profile-core）────────────────
  await ok('画像/事实：memory-agent 写卡与熟识度按平台隔离；QQ 与小天才互不可见', async () => {
    const xScope = `xtc:c2c:${ID}`, qScope = `c2c:${ID}`
    // 给两个 scope 各造 3 条入站 + 1 条出站，供真实 runTurnAgent 读取
    for (let i = 0; i < 3; i++) {
      await channelStore.recordChat(memory, root, { platform: 'xtc', convId: ID, dir: 'in', text: `小天才聊天${i} 我喜欢蓝色海豚`, senderId: ID, sender: '小明', ts: Date.now() - 5000 + i * 100, src: 'xtc' })
      await channelStore.recordChat(memory, root, { platform: 'qq', convId: ID, dir: 'in', text: `QQ聊天${i} 我喜欢绿色狐狸`, senderId: ID, sender: '小明', ts: Date.now() - 5000 + i * 100, src: 'qq' })
    }
    const agentCfg = { memoryAgent: { enabled: true, minIntervalMs: 0, minNewMessages: 1, ingest: false, log: false, timeoutMs: 1000 } }
    const xtcRun = await memoryAgent.runTurnAgent({
      dataRoot: root, scope: xScope, cfg: agentCfg, llmCfg: {},
      chatImpl: async () => ({ ok: true, text: JSON.stringify({
        facts: [{ text: '小天才事实：蓝色海豚是好朋友', kind: 'fact' }],
        cards: [{ name: '小明', card: '小天才画像：只喜欢蓝色海豚' }],
        mood: '开心', relation: { name: '小明', delta: 1, note: '聊得开心' }, traits: { warmth: 0.2 },
      }) }),
    })
    assert.equal(xtcRun.ok, true, JSON.stringify(xtcRun))
    assert.ok(rowsWith(xScope, '小天才画像').length > 0, 'XTC 卡写到自己的平台 scope')
    assert.ok(rowsWith(xScope, '小天才事实').length > 0, 'XTC 事实写到自己的平台 scope')
    assert.equal(sql(memoryDb, (db) => db.prepare("SELECT COUNT(*) n FROM persona WHERE scope = '__global__' AND cvalue LIKE '%蓝色海豚%'").get().n), 0, 'XTC 卡不写进 QQ __global__')
    assert.equal(rowsWith(qScope, '蓝色海豚').length, 0, 'QQ scope 无 XTC 画像/事实')

    const qqRun = await memoryAgent.runTurnAgent({
      dataRoot: root, scope: qScope, cfg: agentCfg, llmCfg: {},
      chatImpl: async () => ({ ok: true, text: JSON.stringify({
        facts: [{ text: 'QQ事实：绿色狐狸是好朋友', kind: 'fact' }],
        cards: [{ name: '小明', card: 'QQ画像：只喜欢绿色狐狸' }],
        mood: '平静', relation: { name: '小明', delta: 1, note: '熟人' }, traits: { warmth: 0.1 },
      }) }),
    })
    assert.equal(qqRun.ok, true, JSON.stringify(qqRun))
    assert.ok(rowsWith(qScope, 'QQ画像').length > 0 || sql(memoryDb, (db) => db.prepare("SELECT COUNT(*) n FROM persona WHERE scope='__global__' AND cvalue LIKE '%绿色狐狸%'").get().n) > 0)

    // QQ 读：只看到 QQ 卡/熟识度，不含蓝色海豚
    const qBlock = profileCore.familiarityBlockFor(root, qScope, { senderId: ID, senderName: '小明' }, {})
    assert.ok(qBlock.includes('绿色狐狸'), 'QQ 画像块包含自己的卡：' + qBlock)
    assert.ok(!qBlock.includes('蓝色海豚'), 'QQ 画像块不泄露小天才卡：' + qBlock)
    // XTC 读：只看到小天才卡/熟识度，不含绿色狐狸
    const xBlock = profileCore.familiarityBlockFor(root, xScope, { senderId: ID, senderName: '小明' }, {})
    assert.ok(xBlock.includes('蓝色海豚'), 'XTC 画像块包含自己的卡：' + xBlock)
    assert.ok(!xBlock.includes('绿色狐狸'), 'XTC 画像块不泄露 QQ 卡：' + xBlock)
    assert.equal(profileCore.getProfileCard(root, qScope, { senderId: ID, senderName: '小明' })?.text.includes('蓝色海豚') || false, false)
    assert.equal(profileCore.getProfileCard(root, xScope, { senderId: ID, senderName: '小明' })?.text.includes('绿色狐狸') || false, false)
    // 旧识画像只读 person:qq:<id>，不吸收 XTC 的 fact
    const pp = memory.personProfile(root, ID)
    assert.ok(!JSON.stringify(pp).includes('蓝色海豚'))
  })

  // ── 4. 历史补回：XTC 补回只取 src=xtc*；QQ 补回不把 xtc 行当 QQ ──────────
  await ok('历史补回：同数字旧 c2c scope 中只取 XTC 来源行；QQ 补回不吞 XTC 行', async () => {
    const old = Date.now() - 300000
    // 旧库形式：同一个 c2c:<CATCH_ID> 混有 QQ(src msg-history) 与 XTC(src xtc)
    await memory.appendChat(root, { scope: `c2c:${CATCH_ID}`, ts: old, dir: 'in', senderId: CATCH_ID, sender: 'QQ', text: 'QQ旧历史秘密：绿色狐狸', kind: 'text', src: 'msg-history' })
    await memory.appendChat(root, { scope: `c2c:${CATCH_ID}`, ts: old + 10, dir: 'in', senderId: CATCH_ID, sender: '小天才', text: 'XTC旧历史秘密：蓝色海豚', kind: 'text', src: 'xtc' })
    await memory.appendChat(root, { scope: `xtc:c2c:${CATCH_ID}`, ts: old - 100, dir: 'out', senderId: 'bot', sender: '小蓝', text: '早先回过', kind: 'text', src: 'xtc' })
    // 收尾前面画像夹具里 ID 的 XTC 会话，避免它也被当成未回复积压
    await memory.appendChat(root, { scope: `xtc:c2c:${ID}`, ts: Date.now(), dir: 'out', senderId: 'bot', sender: '小蓝', text: '画像夹具已回复', kind: 'text', src: 'xtc' })
    const got = []
    const { ch } = makeXtc({ cfg: { ...cfg, catchupLookbackMs: 24 * 3600 * 1000 } })
    ch.linkFresh = () => true
    ch.processInbound = async (id, note) => { got.push({ id, note }) }
    await ch._catchup({ lookbackMs: 24 * 3600 * 1000 })
    assert.equal(got.length, 1, '应补回一个 XTC 会话')
    assert.equal(got[0].id, CATCH_ID)
    assert.ok(got[0].note.includes('XTC旧历史秘密：蓝色海豚'), '补回包含 XTC 来源旧消息')
    assert.ok(!got[0].note.includes('QQ旧历史秘密：绿色狐狸'), '补回绝不包含同 scope 的 QQ 消息')
    await ch._catchup({ lookbackMs: 24 * 3600 * 1000 })
    assert.equal(got.length, 1, '补回水位落盘，幂等不重复')
    // 新 scope 里再来一条仍可补回
    await memory.appendChat(root, { scope: `xtc:c2c:${CATCH_ID}`, ts: old + 50, dir: 'in', senderId: CATCH_ID, sender: '小天才', text: 'XTC新scope补回消息', kind: 'text', src: 'xtc' })
    await ch._catchup({ lookbackMs: 24 * 3600 * 1000 })
    assert.equal(got.length, 2)
    assert.ok(got[1].note.includes('XTC新scope补回消息') && !got[1].note.includes('QQ旧历史秘密'))

    // QQ catchup 的 legacy 导入只吃 src=msg-history，不会把 XTC 行导入成 QQ 补答
    const qqRoot = join(tmp, 'qqcatch')
    mkdirSync(join(qqRoot, '.qqbot'), { recursive: true })
    const qdb = new DatabaseSync(join(qqRoot, '.qqbot', 'memory.db'))
    qdb.exec('CREATE TABLE chat(scope TEXT, sender_id TEXT, sender TEXT, text TEXT, ts INTEGER, dir TEXT, src TEXT, msg_id TEXT, kind TEXT)')
    qdb.prepare('INSERT INTO chat VALUES(?,?,?,?,?,?,?,?,?)').run(`c2c:${ID}`, ID, '小天才', 'XTC不该被QQ补回：蓝色海豚', old, 'in', 'xtc', 'x1', 'text')
    qdb.close()
    const qqNotes = []
    await catchup.catchupUnrepliedMessages({ manager: { injectToPeer: async (...a) => { qqNotes.push(a); return true } }, dataRoot: qqRoot, appId: 'iso-qq', legacyPrivate: true })
    assert.equal(qqNotes.length, 0, 'QQ 补回不会把 xtc 来源行当成 QQ 消息')
  })

  // ── 5. 迁移：旧 scope 拆分、歧义隔离保留、不丢历史、幂等 ────────────────
  await ok('迁移：XTC-only 旧数据搬到 xtc scope；混合 scope 歧义记录隔离保留；显式绑定照常迁移', async () => {
    const migRepo = join(tmp, 'migrepo')
    const migRoot = join(migRepo, 'dshqqbot')
    mkdirSync(join(migRoot, '.qqbot', 'msg-history', 'c2c'), { recursive: true })
    mkdirSync(join(migRoot, '.qqbot-extensions', 'data'), { recursive: true })
    const C1 = '100001', C2 = '100002', C3 = '100003'
    const QX = 'E'.repeat(32)
    writeFileSync(join(migRoot, '.qqbot', 'xtc-peers.json'), JSON.stringify({ [C1]: '小朋友一', [C2]: '同数字' }))
    writeFileSync(join(migRoot, '.qqbot', 'persons.json'), JSON.stringify({ persons: [
      { id: 'explicit-mig', name: '显式迁移同人', aliases: { qq: [QX], xtc: [C3] } },
    ] }))
    // 造全表：真实 remember/setPersona/appendChat 会建表并写 mem/mem_tok/mem_tag/mem_fts/persona/chat/chat_person
    await memory.remember(migRoot, `c2c:${C1}`, { text: '小天才旧记忆：蓝色海豚住在海湾' })
    memory.setPersona(migRoot, `c2c:${C1}`, { ckey: 'card:小朋友一', cvalue: '小朋友一：旧画像蓝色海豚', weight: 2 })
    memory.appendChat(migRoot, { scope: `c2c:${C1}`, ts: 1000, dir: 'in', senderId: C1, sender: '小朋友一', text: '小天才旧聊天蓝色海豚', kind: 'text', src: 'xtc' })
    await memory.remember(migRoot, `c2c:${C2}`, { text: '归属不明旧记忆：紫色考拉' })
    memory.setPersona(migRoot, `c2c:${C2}`, { ckey: 'card:同数字', cvalue: '同数字：归属不明画像紫色考拉', weight: 2 })
    memory.appendChat(migRoot, { scope: `c2c:${C2}`, ts: 1100, dir: 'in', senderId: C2, sender: '小天才', text: 'XTC侧聊天蓝色海豚C2', kind: 'text', src: 'xtc' })
    memory.appendChat(migRoot, { scope: `c2c:${C2}`, ts: 1200, dir: 'in', senderId: C2, sender: 'QQ', text: 'QQ侧聊天绿色狐狸C2', kind: 'text', src: 'msg-history' })
    await memory.remember(migRoot, `c2c:${C3}`, { text: '显式旧记忆：金色凤凰' })
    memory.appendChat(migRoot, { scope: `c2c:${C3}`, ts: 1300, dir: 'in', senderId: C3, sender: '小天才', text: '显式旧聊天', kind: 'text', src: 'xtc' })
    const migDb = join(migRoot, '.qqbot', 'memory.db')
    const migRows = (scope, needle) => sql(migDb, (db) => {
      const m = db.prepare('SELECT text FROM mem WHERE scope = ?').all(scope).map((r) => String(r.text))
      const p = db.prepare('SELECT cvalue FROM persona WHERE scope = ?').all(scope).map((r) => String(r.cvalue))
      const c = db.prepare('SELECT text FROM chat WHERE scope = ?').all(scope).map((r) => String(r.text))
      return [...m, ...p, ...c].filter((t) => t.includes(needle))
    })
    const snapshotCounts = () => sql(migDb, (db) => Object.fromEntries(['mem', 'persona', 'chat', 'mem_tok', 'mem_fts'].map((t) => [t, db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n])))

    const before = snapshotCounts()
    const dry = identityMigration.planIdentityMigration(migRoot)
    assert.equal(dry.ok, true)
    assert.deepEqual(dry.plans.map((p) => p.xtcId).sort(), [C1, C2, C3].sort())
    assert.deepEqual(snapshotCounts(), before, 'dry-run 不写库')
    const pC1 = dry.plans.find((p) => p.xtcId === C1)
    const pC2 = dry.plans.find((p) => p.xtcId === C2)
    const pC3 = dry.plans.find((p) => p.xtcId === C3)
    assert.equal(pC1.target, `xtc:c2c:${C1}`); assert.equal(pC1.ambiguous, false)
    assert.equal(pC2.target, `xtc:c2c:${C2}`); assert.equal(pC2.ambiguous, true); assert.ok(pC2.reasons.some((r) => r.startsWith('chat-non-xtc')))
    assert.equal(pC3.target, `c2c:${QX}`); assert.equal(pC3.ambiguous, false)

    const applied = identityMigration.migrateIdentityScopes(migRoot, { apply: true })
    assert.equal(applied.applied, true, JSON.stringify(applied))
    assert.ok(applied.backup && existsSync(applied.backup), '迁移前备份 memory.db')
    assert.ok(applied.changed > 0)
    // C1 全部迁到 xtc:c2c:C1，历史保留
    assert.equal(migRows(`c2c:${C1}`, '蓝色海豚').length, 0, '旧 c2c scope 不残留 XTC-only 数据')
    assert.ok(migRows(`xtc:c2c:${C1}`, '蓝色海豚').length >= 3, '新 xtc scope 保留记忆/画像/聊天')
    assert.ok(sql(migDb, (db) => db.prepare('SELECT COUNT(*) n FROM mem_tok WHERE scope = ?').get(`xtc:c2c:${C1}`).n) > 0, '倒排索引随迁移')
    assert.equal(sql(migDb, (db) => db.prepare('SELECT COUNT(*) n FROM mem_fts WHERE scope = ?').get(`c2c:${C1}`).n), 0, 'FTS 旧 scope 清空')
    assert.ok(sql(migDb, (db) => db.prepare('SELECT COUNT(*) n FROM mem_fts WHERE scope = ?').get(`xtc:c2c:${C1}`).n) > 0, 'FTS 新 scope 有索引')
    // C2：chat 按 src 拆分；mem/persona 歧义进隔离 scope，不丢不串
    assert.ok(sql(migDb, (db) => db.prepare('SELECT COUNT(*) n FROM chat WHERE scope = ?').get(`xtc:c2c:${C2}`).n) === 1)
    assert.ok(sql(migDb, (db) => db.prepare("SELECT COUNT(*) n FROM chat WHERE scope = ? AND text LIKE '%绿色狐狸%'").get(`c2c:${C2}`).n) === 1, 'QQ chat 保留原位')
    assert.equal(migRows(`c2c:${C2}`, '紫色考拉').length, 0, '歧义记忆不再留在 QQ scope')
    assert.equal(migRows(`xtc:c2c:${C2}`, '紫色考拉').length, 0, '歧义记忆不归给 XTC')
    assert.ok(migRows(`ambiguous:c2c:${C2}`, '紫色考拉').length >= 2, '歧义记忆/画像隔离保留原文')
    assert.equal(migRows(`ambiguous:c2c:${C2}`, '归属不明画像').length, 1)
    // 通用召回：QQ/XTC 两侧都读不到歧义记忆
    const hQ = await memory.recall(migRoot, `c2c:${C2}`, '紫色考拉', memory.loadConfig(migRoot))
    const hX = await memory.recall(migRoot, `xtc:c2c:${C2}`, '紫色考拉', memory.loadConfig(migRoot))
    assert.ok(!JSON.stringify(hQ).includes('紫色考拉') && !JSON.stringify(hX).includes('紫色考拉'))
    // C3 显式绑定 → 迁移到共享 canonical scope，QQ 可读
    assert.ok(migRows(`c2c:${QX}`, '金色凤凰').length > 0, '显式绑定旧数据迁到共享 scope')
    assert.equal(migRows(`c2c:${C3}`, '金色凤凰').length, 0)
    // 幂等重复执行
    const backups = readdirSync(join(migRoot, '.qqbot')).filter((f) => f.includes('.pre-identity-migrate-'))
    assert.equal(backups.length, 1)
    const again = identityMigration.migrateIdentityScopes(migRoot, { apply: true })
    assert.equal(again.plans.length, 0)
    assert.equal(again.applied, false)
    assert.equal(readdirSync(join(migRoot, '.qqbot')).filter((f) => f.includes('.pre-identity-migrate-')).length, 1)
    // 目录归属：QQ/XTC 活动各算各的；XTC 新 scope 卡归 XTC；隔离卡未归属
    const dir = channelDirectory.buildDirectory(migRoot, { qqAccount: { id: 'qq:iso', label: 'QQ测试' } })
    const findObj = (p, k, r) => dir.objects.find((o) => o.platform === p && o.kind === k && o.rawId === r)
    assert.equal(findObj('xtc', 'person', C2).activity.messages, 1, 'XTC 对象只统计 XTC 来源行')
    assert.equal(findObj('qq', 'person', C2).activity.messages, 1, 'QQ 对象只统计 QQ 来源行')
    assert.equal(findObj('xtc', 'person', C1).activity.messages, 1)
    const c1Card = dir.cards.find((c) => c.name === '小朋友一')
    assert.ok(c1Card && c1Card.platform === 'xtc' && c1Card.linked === true)
    const quarantinedCard = dir.cards.find((c) => c.scope === `ambiguous:c2c:${C2}`)
    assert.ok(quarantinedCard && quarantinedCard.platform === 'unknown' && quarantinedCard.linked === false && /隔离/.test(quarantinedCard.warning || ''))
  })

  // ── 6. 目录 / 特别关心偏好 / canManage 平台隔离 ─────────────────────────
  await ok('特别关心与目录：XTC 数字 ID 不向 QQ 授权；偏好按平台+账号分桶；未知项不可管理', async () => {
    // QQ 旧名单里放同数字 ID：QQ 与小天才未显式绑定 → QQ 侧不生效
    writeFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify({
      defaultTier: 'normal', priority: [], priorityPeople: [ID, Q_OPENID], normal: [],
    }))
    assert.equal(groupTiers.isPriorityPerson(root, ID), false, '同数字 XTC 联系人不被 QQ 旧名单误授权')
    assert.equal(groupTiers.isPriorityPerson(root, Q_OPENID), true, '真正的 QQ 特别关心仍生效')
    // 小天才只有在线快照可管理；历史台账/过期快照只能展示。先写入当前 ready 快照再验证显式偏好。
    const snap = channelDirectory.writeSnapshot(root, 'xtc', {
      plugin: 'dsh-xtc-muu', instanceId: 'iso-fixture', loadedAt: Date.now(), state: 'ready',
      account: { id: 'xtc-bridge', label: '小天才 · 本机桥' },
      contacts: [{ rawId: ID, name: '小天才小朋友', relation: '', facts: [] }], groups: [],
    })
    assert.equal(snap.ok, true, snap.error)
    // 目录对象：把同数字 XTC 联系人设为特别关心，只写 xtc/xtc-bridge 偏好，不影响 QQ
    const qa = { id: 'qq:iso', label: 'QQ测试' }
    let r = channelDirectory.setDirectoryPriority(root, { platform: 'xtc', accountId: 'xtc-bridge', kind: 'person', rawId: ID, on: true }, { qqAccount: qa })
    assert.equal(r.ok, true, r.error)
    assert.equal(channelDirectory.isChannelPriority(root, 'xtc', 'xtc-bridge', 'person', ID), true)
    assert.equal(channelDirectory.isChannelPriority(root, 'wechat', 'wxid_self', 'person', ID), null)
    assert.equal(groupTiers.isPriorityPerson(root, ID), false, 'XTC 偏好不会反向授权 QQ')
    const pref = channelDirectory.loadChannelPrefs(root)
    assert.ok(pref.channels.xtc['xtc-bridge'].people[ID].priority === true)
    assert.equal(pref.channels.qq, undefined, '未往 QQ 分桶写外部渠道偏好')
    // 旧名单里的歧义项目录展示为 unknown/canManage=false
    const dir = channelDirectory.buildDirectory(root, { qqAccount: qa })
    const legacy = dir.objects.find((o) => o.platform === 'unknown' && o.rawId === ID)
    assert.ok(legacy && legacy.canManage === false && legacy.priority === true)
    // 同数字的 QQ 对象与小天才对象 key 不同、各自独立
    const qObj = dir.objects.find((o) => o.platform === 'qq' && o.kind === 'person' && o.rawId === ID)
    const xObj = dir.objects.find((o) => o.platform === 'xtc' && o.accountId === 'xtc-bridge' && o.rawId === ID)
    assert.ok(xObj); assert.notEqual(xObj.key, (qObj || {}).key)
  })

  // ── 7. 工具/发送目标：假发送器捕获真实目标 ─────────────────────────────
  await ok('工具与发送：QQ fake sender 只收 QQ c2c；XTC fake bridge 只收 /xtc/send；memory 工具保留平台 scope', async () => {
    // QQ qq_send 真实工具 + 假 env.qq
    const qqCalls = []
    const xtcCalls = []
    const fakeQQ = {
      preset: 'iso-test', groups: [], c2c: [{ openid: ID, name: 'QQ同数字联系人' }],
      sendText: async (scope, id, text) => { qqCalls.push(['text', scope, id, text]); return true },
      sendMarkdown: async () => true, sendImage: async () => true,
    }
    const sendRes = await qqSend.run({ action: 'send', target: ID, scope: 'c2c', text: '这是QQ消息' }, { qq: fakeQQ })
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes))
    assert.deepEqual(qqCalls, [['text', 'c2c', ID, '这是QQ消息']])
    // XTC 真实 sendTo 方法 + 假 bridge HTTP
    const { ch } = makeXtc({
      sendTo: XtcChannel.prototype.sendTo,
      _sentXtc: new Map(),
      http: async (path, opt) => { xtcCalls.push([path, opt?.body]); return { ok: true, status: 200, json: { ok: true } } },
      recordOutbound: async () => {},
    })
    const okSend = await ch.sendTo(ID, '这是小天才消息')
    assert.equal(okSend, true)
    assert.deepEqual(xtcCalls, [['/xtc/send', { to: ID, text: '这是小天才消息' }]])
    assert.equal(qqCalls.length, 1, 'XTC 发送不会调用 QQ fake sender')
    // XTC 工具目标：xtcIdOfAgent 按真实 sessionMap 映射，不拿 QQ 发送对象
    const { ch: ch2 } = makeXtc({ sessionMap: { [`u:${ID}`]: { sid: 'sid-xtc-tool' } } })
    assert.equal(ch2.xtcIdOfAgent('sid-xtc-tool'), ID)
    assert.equal(ch2.xtcIdOfAgent('sid-qq'), null)
    // memory 工具：环境带完整平台 scope 时保留，不回落 c2c 数字
    await memoryTool.run({ action: 'add', text: '工具写入XTC暗号蓝色海豚' }, { caps: { dataRoot: root, peer: { scope: `xtc:c2c:${ID}`, peerId: ID } }, message: { senderId: ID }, logger: { warn() {} } })
    await memoryTool.run({ action: 'add', text: '工具写入QQ暗号绿色狐狸' }, { caps: { dataRoot: root, peer: { scope: 'c2c', peerId: ID } }, message: { senderId: ID }, logger: { warn() {} } })
    assert.ok(rowsWith(`xtc:c2c:${ID}`, '工具写入XTC暗号').length > 0, '工具写入 XTC scope')
    assert.equal(rowsWith(`c2c:${ID}`, '工具写入XTC暗号').length, 0)
    assert.ok(rowsWith(`c2c:${ID}`, '工具写入QQ暗号').length > 0, '工具写入 QQ scope')
    assert.equal(rowsWith(`xtc:c2c:${ID}`, '工具写入QQ暗号').length, 0)
  })

  console.log(`\nselftest-xtc-qq-id-isolation: ${pass}/${pass} 通过`)
} finally {
  for (const r of [root, join(tmp, 'migrepo', 'dshqqbot'), join(tmp, 'qqcatch')]) {
    try { memory.closeDb(r) } catch { /* ignore */ }
  }
  try { rmSync(tmp, { recursive: true, force: true }) } catch { /* Windows 上缓存句柄偶尔延迟释放，临时目录留给系统清理 */ }
}
