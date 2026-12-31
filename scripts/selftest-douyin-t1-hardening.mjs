// selftest-douyin-t1-hardening.mjs — T1 抖音回复/审批/巡检/发布对抗性复核回归。
// 全部使用临时目录、合成字典/通知、假发送器/假适配器、真实跨进程本地 SQLite；不访问真实抖音/创作者后台，
// 不使用真实 Cookie、签名材料、真实账号，也不写生产树。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, symlinkSync, copyFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
// 让 repoRoot()/ha-outbound 只读本隔离克隆的 dist/features/ha-authority.js；不探测生产树。
process.env.QQBOT_ROOT = ROOT
delete process.env.DSH_HA_EPOCH
delete process.env.DSH_HA_NODE
// 隔离：vendored 签名库偶尔会拉 webid 遥测，测试进程一律拦截 fetch，绝不访问真实域名。
try { globalThis.fetch = async () => new Response(JSON.stringify({ web_id: 'test-web-id' }), { status: 200, headers: { 'content-type': 'application/json' } }) } catch { /* ignore */ }

const mod = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const dy = await mod('dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs')
const cw = await mod('dshqqbot/.qqbot-extensions/lib/comment-watch.mjs')
const PC = await mod('dshqqbot/.qqbot-extensions/lib/publish-center.mjs')
const HA = await mod('dist/features/ha-authority.js')
const { exclusive } = await mod('dshqqbot/.qqbot-extensions/lib/douyin-ledger.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const roots = []
const mkRoot = () => { const r = mkdtempSync(join(tmpdir(), 'qqbot-dy-t1-')); roots.push(r); return r }
const AWEME = '7723985337902435610'
const KEY = 'fixture-account-key'
let passed = 0, failed = 0
const FAIL = []
function check(ok, msg) {
  if (ok) { passed++; console.log('  ✓ ' + msg) } else { failed++; FAIL.push(msg); console.log('  ✗ ' + msg) }
}
function fakeApi({ key = KEY, tag = 'T', publish, identity } = {}) {
  const calls = []
  const api = {
    calls,
    loadCookie: () => ({ raw: 'fixture-only-never-sent' }),
    accountIdentityOf: () => (identity || { known: true, key, tag }),
    replyList: dy.replyList,
    replyDraft: dy.replyDraft,
    replyUpdate: dy.replyUpdate,
    publishComment: async (root, args) => {
      calls.push(args)
      try { return publish ? await publish(root, args) : { ok: true, cid: '700000000000000000' + String(calls.length) } }
      catch (e) { throw e }
    },
  }
  return api
}
const tmpPath = (root) => join(root, 'data', 'douyin-ops', 'replies.jsonl.' + process.pid + '.tmp')

// ─────────────────────────────────────────────────────────────────────────────
// [1] 同账号跨进程竞争：两个真实进程共用同一数据根，只有一个平台写请求。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[1] 同账号跨进程竞争（真实子进程 + 本地 SQLite 写锁）')
{
  const root = mkRoot()
  const workerFile = join(root, 'xproc-worker.mjs')
  writeFileSync(workerFile, [
    "import { appendFileSync, writeFileSync } from 'node:fs'",
    "import { pathToFileURL } from 'node:url'",
    "const [, , repo, root, awemeId, replyId, label, logFile, markerFile, holdMs] = process.argv",
    "process.env.QQBOT_ROOT = repo",
    "delete process.env.DSH_HA_EPOCH",
    "delete process.env.DSH_HA_NODE",
    "globalThis.fetch = async () => new Response(JSON.stringify({ web_id: 'test-web-id' }), { status: 200, headers: { 'content-type': 'application/json' } })",
    "const cw = await import(pathToFileURL(repo + '/dshqqbot/.qqbot-extensions/lib/comment-watch.mjs').href)",
    "const dy = await import(pathToFileURL(repo + '/dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs').href)",
    "const api = {",
    "  loadCookie: () => ({ raw: 'fixture-only-never-sent' }),",
    "  accountIdentityOf: () => ({ known: true, key: 'fixture-account-key', tag: 'T' }),",
    "  replyList: dy.replyList, replyDraft: dy.replyDraft, replyUpdate: dy.replyUpdate,",
    "  publishComment: async (r, args) => {",
    "    appendFileSync(logFile, JSON.stringify({ label, pid: process.pid, replyId: args.replyId }) + '\\n')",
    "    try { writeFileSync(markerFile, label) } catch {}",
    "    await new Promise((res) => setTimeout(res, Number(holdMs) || 0))",
    "    return { ok: true, cid: '70000000000000' + label }",
    "  },",
    "}",
    "let r",
    "try { r = await cw.replyDouyinOnce(root, { awemeId, text: 'xproc ' + label, replyId, api }) }",
    "catch (e) { r = { threw: String((e && e.message) || e) } }",
    "process.stdout.write(JSON.stringify({ label, r }) + '\\n')",
  ].join('\n'))
  const logFile = join(root, 'sends.log')
  const marker = join(root, 'holder-entered.marker')
  const runWorker = (label, holdMs) => new Promise((resolveDone) => {
    const c = spawn(process.execPath, [workerFile, ROOT, root, AWEME, '11001', label, logFile, marker, String(holdMs)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, QQBOT_ROOT: ROOT } })
    let out = '', err = ''
    c.stdout.on('data', (d) => out += d)
    c.stderr.on('data', (d) => err += d)
    c.on('close', (code) => resolveDone({ code, out: out.trim(), err: err.trim(), parsed: (() => { try { return JSON.parse(out.trim().split('\n').pop()) } catch { return null } })() }))
  })
  // A 先进入 publishComment 并持有锁；B 在 A 发送中途（500ms）启动。
  const pA = runWorker('A', 1400)
  let waited = 0
  while (!existsSync(marker) && waited < 8000) { await sleep(25); waited += 25 }
  const pB = runWorker('B', 40)
  const [ra, rb] = await Promise.all([pA, pB])
  const logLines = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s)) : []
  check(ra.parsed && ra.parsed.r && ra.parsed.r.ok === true && ra.parsed.r.confirmed === true && ra.parsed.r.receipt === '70000000000000A', '进程 A 正常取得回执 cid')
  check(logLines.length === 1 && logLines[0].label === 'A', '两个进程并发时平台写请求只发生 1 次（只有 A）')
  check(rb.parsed && rb.parsed.r && rb.parsed.r.ok === false && rb.parsed.r.code === 'ledger_busy' && rb.parsed.r.wroteRequest === false && rb.parsed.r.retryable === true && !rb.parsed.r.threw, '进程 B 拿到结构化 ledger_busy：本次未发送、非异常、可稍后重试')
  check(!('threw' in (rb.parsed?.r || {})), '进程 B 不再以抛异常/回复流程异常冒充结果未知')
  // A 结束后再调用：只读回执幂等，不再写。
  const parentApi = fakeApi()
  const after = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: 'xproc A', replyId: '11001', api: parentApi })
  check(after.ok === true && after.idempotent === true && after.alreadySent === true && after.receipt === '70000000000000A' && parentApi.calls.length === 0, 'A 结束后同目标再调用：alreadySent 返回 A 的回执，零新写请求')
  const rows = dy.replyList(root, { all: true }).replies.filter((x) => x.cid === '11001')
  check(rows.length === 1 && rows[0].status === 'sent' && rows[0].receipt === '70000000000000A', '跨进程竞争后台账只有一条 sent，无重复预留/重复回执')

  // 同进程：在已持有的 exclusive 异步事务里重入公开同步 API 与 replyDouyinOnce（ALS 重入，不应死锁）。
  const inner = await Promise.race([
    exclusive(root, async () => {
      await sleep(30)
      const d = dy.replyDraft(root, { awemeId: AWEME, cid: '11002', rootId: '11002', text: '重入发送', accountKey: KEY, source: 'manual-queue' })
      if (!d.ok) return { ok: false, why: 'draft' }
      const api = fakeApi()
      const r = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '重入发送', replyId: '11002', draftId: d.id, api })
      return r
    }),
    sleep(5000).then(() => ({ timeout: true })),
  ])
  check(inner && inner.ok === true && inner.confirmed === true && inner.receipt, '已持有 exclusive 的异步事务里重入 replyDraft/replyDouyinOnce 正常完成且不死锁')

  // 同进程重入：巡检持有 withDouyinLock 期间，generate 回调里再触发一条人工回复（不同目标），不能等待自己而死锁。
  {
    const rootR = mkRoot()
    let nested = null
    let genCalls = 0
    const apiR = fakeApi()
    apiR.interactFeed = async () => ({ ok: true, hasMore: false, rows: [{ awemeId: AWEME, cid: '12001', text: '巡检目标', user: 'u', at: Date.now() }] })
    const result = await Promise.race([
      cw.douyinPatrol(rootR, { auto: true, api: apiR, maxNew: 2, generate: async () => {
        genCalls++
        if (genCalls === 1) nested = await cw.replyDouyinOnce(rootR, { awemeId: AWEME, text: '回调里的人工回复', replyId: '12002', api: apiR })
        return { text: '巡检回复' }
      } }),
      sleep(8000).then(() => ({ timeout: true })),
    ])
    const rowsR = dy.replyList(rootR, { all: true }).replies
    check(!result.timeout && result.sent === 1 && nested && nested.ok === true && nested.confirmed === true, '巡检持锁期间的 generate 回调里再调用 replyDouyinOnce：复用同一把锁完成，不发生自等待死锁')
    check(rowsR.filter((x) => x.status === 'sent').length === 2 && apiR.calls.length === 2 && genCalls === 1, '重入后两个不同目标各有自己的 sent 回执（巡检目标 12001 + 回调人工目标 12002），无重复发送')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// [2] 同根不同子评论：人工待审队列与顶层楼各自独立回执，互不吞并、不重复发送。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[2] 同根不同子评论（人工审批队列 + 顶层回复）')
{
  const root = mkRoot()
  const api = fakeApi()
  const rootId = '880001'
  const mkQueue = (child, text) => dy.replyDraft(root, { awemeId: AWEME, cid: rootId, rootId, replyToReplyId: child, nickname: '人工回复', comment: '楼中楼', text, accountKey: KEY, accountTag: 'T', source: 'manual-queue' })
  const q1 = mkQueue('8800011', '回子评论一')
  const q2 = mkQueue('8800012', '回子评论二')
  check(q1.ok === true && q2.ok === true && q1.id !== q2.id, '同一楼根下两个子评论各自保留独立待审草稿')
  const badChild = dy.replyDraft(root, { awemeId: AWEME, cid: rootId, rootId, replyToReplyId: 'not-a-cid', text: '坏目标', accountKey: KEY, source: 'manual-queue' })
  check(badChild.ok === false && !dy.replyList(root, { all: true }).replies.some((x) => x.replyToReplyId === 'not-a-cid'), '非法楼中楼目标 cid 不能写入待审草稿（入参校验与发送入口一致）')
  const r1 = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回子评论一', replyId: rootId, draftId: q1.id, api })
  const r2 = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回子评论二', replyId: rootId, draftId: q2.id, api })
  check(r1.ok === true && r1.replyTo === rootId && r1.replyToReplyId === '8800011' && r1.receipt === '7000000000000000001', '子评论一回执独立，reply_id=楼根 880001、reply_to_reply_id=子评论一')
  check(r2.ok === true && r2.replyTo === rootId && r2.replyToReplyId === '8800012' && r2.receipt === '7000000000000000002' && r2.receipt !== r1.receipt, '子评论二回执独立，不串用子评论一的回执')
  check(api.calls.length === 2 && api.calls[0].replyId === rootId && api.calls[0].replyToReplyId === '8800011' && api.calls[1].replyId === rootId && api.calls[1].replyToReplyId === '8800012', '两次平台写请求目标分别为 (楼根,子1)/(楼根,子2)')
  const again = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回子评论一', replyId: rootId, draftId: q1.id, api })
  check(again.ok === true && again.alreadySent === true && again.receipt === r1.receipt && api.calls.length === 2, '再次审批子评论一：幂等返回自己的回执，零新增写请求')
  // 对楼根本身的顶层回复是第三个目标，不与被回复的子评论混淆。
  const top = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回楼根顶层', replyId: rootId, api })
  check(top.ok === true && top.replyTo === rootId && top.replyToReplyId === undefined && api.calls.length === 3 && api.calls[2].replyId === rootId && !api.calls[2].replyToReplyId, '对楼根的顶层回复是独立目标：只传 reply_id=楼根，不误带 reply_to_reply_id')
  const topAgain = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回楼根顶层', replyId: rootId, api })
  check(topAgain.ok === true && topAgain.alreadySent === true && api.calls.length === 3, '顶层回复再次调用幂等，不重发')
  const sent = dy.replyList(root, { all: true }).replies.filter((x) => x.status === 'sent')
  check(sent.length === 3 && new Set(sent.map((x) => x.receipt)).size === 3, '台账三条 sent 各有自己的平台回执')
  check(sent.find((x) => x.cid === '8800011') || sent.some((x) => x.replyToReplyId === '8800011' && x.rootId === rootId), '子评论草稿/回执绑定 stable 目标（rootId/replyToReplyId）')
}

// ─────────────────────────────────────────────────────────────────────────────
// [3] 巡检分页：重复游标、游标回环、乱序重叠（同 cid 丢 parentId）、中途失败、中途切号、五页上限。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[3] 互动列表分页稳定性与防重复回复')
{
  // 3a. 重复游标：只翻两页就停，不因重复页重复回复。
  {
    const root = mkRoot()
    const pages = []
    const api = fakeApi({ publish: async () => ({ ok: true, cid: '7100000000000000' + String(api.calls.length + 1) }) })
    api.interactFeed = async (r, { minTime }) => {
      pages.push(minTime)
      if (minTime === 0) return { ok: true, hasMore: true, minTime: 100, rows: [{ awemeId: AWEME, cid: '9001', text: 'a', user: 'u', at: Date.now() }, { awemeId: AWEME, cid: '9002', text: 'b', user: 'u', at: Date.now() }] }
      if (minTime === 100) return { ok: true, hasMore: true, minTime: 100, rows: [{ awemeId: AWEME, cid: '9002', text: 'b', user: 'u', at: Date.now() }, { awemeId: AWEME, cid: '9003', text: 'c', user: 'u', at: Date.now() }] }
      return { ok: false, reason: 'unexpected_cursor' }
    }
    let gen = 0
    const st = await cw.douyinPatrol(root, { auto: true, api, maxNew: 5, generate: async () => { gen++; return { text: '回' } } })
    check(pages.length === 2 && pages[0] === 0 && pages[1] === 100, '重复游标（minTime 100 再次出现）立即停止：只请求 0/100 两页')
    check(st.ok === true && st.sent === 3 && api.calls.length === 3 && gen === 3, '两页去重后 3 条各回复一次（重叠的 9002 不重复生成/发送）')
    const st2 = await cw.douyinPatrol(root, { auto: true, api, maxNew: 5, generate: async () => { gen++; return { text: '回' } } })
    check(st2.sent === 0 && api.calls.length === 3 && gen === 3, '下一轮巡检：已有 sent，零生成零写请求')
  }
  // 3b. 游标回环 500 -> 700 -> 500：遇已用游标停，不无限翻页。
  {
    const root = mkRoot()
    const pages = []
    const api = fakeApi()
    api.interactFeed = async (r, { minTime }) => {
      pages.push(minTime)
      if (minTime === 0) return { ok: true, hasMore: true, minTime: 500, rows: [{ awemeId: AWEME, cid: '9101', text: 'a', user: 'u', at: Date.now() }] }
      if (minTime === 500) return { ok: true, hasMore: true, minTime: 700, rows: [{ awemeId: AWEME, cid: '9102', text: 'b', user: 'u', at: Date.now() }] }
      if (minTime === 700) return { ok: true, hasMore: true, minTime: 500, rows: [{ awemeId: AWEME, cid: '9103', text: 'c', user: 'u', at: Date.now() }] }
      return { ok: false, reason: 'unexpected_cursor' }
    }
    const st = await cw.douyinPatrol(root, { auto: true, api, maxNew: 5, generate: async () => ({ text: '回' }) })
    check(pages.length === 3 && pages.join(',') === '0,500,700', '游标回环到旧游标时停止（0→500→700 共三页，不再请求第三次 500）')
    check(st.sent === 3 && api.calls.length === 3 && new Set(api.calls.map((x) => x.replyId)).size === 3, '回环场景下三页去重后的 3 条各回一次、目标不串')
  }
  // 3c. 翻页乱序重叠：同一 cid 第 1 页是带楼根的子评论，第 2 页重复成“无 parentId 顶层”版本 → 必须保留带楼根版本。
  {
    const root = mkRoot()
    const api = fakeApi()
    api.interactFeed = async (r, { minTime }) => {
      if (minTime === 0) return { ok: true, hasMore: true, minTime: 500, rows: [{ awemeId: AWEME, cid: '50001', parentId: '50000', replyToReplyId: '50001', text: '子评论1', user: 'u1' }] }
      if (minTime === 500) return { ok: true, hasMore: false, minTime: 0, rows: [{ awemeId: AWEME, cid: '50001', parentId: '', replyToReplyId: '', text: '子评论1', user: 'u1' }, { awemeId: AWEME, cid: '50002', parentId: '50000', replyToReplyId: '50002', text: '子评论2', user: 'u2' }] }
      return { ok: false, reason: 'unexpected_cursor' }
    }
    const st = await cw.douyinPatrol(root, { auto: true, api, maxNew: 5, generate: async () => ({ text: '回' }) })
    const dests = api.calls.map((x) => [x.replyId, x.replyToReplyId || ''])
    check(st.sent === 2 && api.calls.length === 2, '重叠页去重后只发 2 条（子评论1 只发一次）')
    check(dests.some(([a, b]) => a === '50000' && b === '50001') && dests.some(([a, b]) => a === '50000' && b === '50002') && !dests.some(([a, b]) => a === '50001' && !b), '同 cid 的无 parentId 重复行不覆盖带楼根版本：两条都按 (50000,子 cid) 挂楼，不错挂成顶层')
  }
  // 3d. 中途翻页失败：不处理已读到的第 1 页（不猜测无遗漏，也不先发后报错）。
  {
    const root = mkRoot()
    const api = fakeApi()
    let firstRows = 0
    api.interactFeed = async (r, { minTime }) => {
      if (minTime === 0) { firstRows = 1; return { ok: true, hasMore: true, minTime: 300, rows: [{ awemeId: AWEME, cid: '9201', text: 'a', user: 'u', at: Date.now() }] } }
      return { ok: false, reason: 'network', error: 'fixture page2 down' }
    }
    let gen = 0
    const st = await cw.douyinPatrol(root, { auto: true, api, maxNew: 5, generate: async () => { gen++; return { text: '回' } } })
    check(firstRows === 1 && st.ok === false && st.sent === 0 && st.drafted === 0 && api.calls.length === 0 && gen === 0, '翻页中途读失败：本轮零生成、零草稿、零写请求（不把半页当完整列表处理）')
    check(dy.replyList(root, { all: true }).total === 0, '翻页失败时不落任何半截草稿/占位')
  }
  // 3e. 翻页中途切号（响应 accountTag 变化 / 响应缺 accountTag 但 Cookie 已变）→ account_mismatch，零发送。
  {
    const root = mkRoot()
    let cur = 'A'
    const api = {
      calls: [],
      loadCookie: () => ({ raw: 'fixture-' + cur }),
      accountIdentityOf: () => ({ known: true, key: 'acct-' + cur, tag: cur }),
      replyList: dy.replyList, replyDraft: dy.replyDraft, replyUpdate: dy.replyUpdate,
      publishComment: async (r, a) => { api.calls.push(a); return { ok: true, cid: 'x' } },
      interactFeed: async (r, { minTime }) => {
        if (minTime === 0) { cur = 'B'; return { ok: true, hasMore: true, minTime: 50, accountTag: 'A', rows: [{ awemeId: AWEME, cid: '9301', text: 'a', user: 'u', at: Date.now() }] } }
        return { ok: true, hasMore: false, minTime: 0, accountTag: 'B', rows: [{ awemeId: AWEME, cid: '9302', text: 'b', user: 'u', at: Date.now() }] }
      },
    }
    const st = await cw.douyinPatrol(root, { auto: true, api, maxNew: 5, generate: async () => ({ text: '回' }) })
    check(st.ok === false && st.reason === 'account_mismatch' && api.calls.length === 0 && dy.replyList(root, { all: true }).total === 0, '第 1 页读到一半切号：返回 account_mismatch，不发 A 也不发 B 的任何回复')
    // 缺 accountTag 时靠最后再读 Cookie 身份兜底。
    const root2 = mkRoot()
    let cur2 = 'A'
    const api2 = {
      calls: [],
      loadCookie: () => ({ raw: 'fixture-' + cur2 }),
      accountIdentityOf: () => ({ known: true, key: 'acct-' + cur2, tag: cur2 }),
      replyList: dy.replyList, replyDraft: dy.replyDraft, replyUpdate: dy.replyUpdate,
      publishComment: async (r, a) => { api2.calls.push(a); return { ok: true, cid: 'x' } },
      interactFeed: async (r, { minTime }) => {
        if (minTime === 0) return { ok: true, hasMore: true, minTime: 50, rows: [{ awemeId: AWEME, cid: '9311', text: 'a', user: 'u', at: Date.now() }] }
        cur2 = 'B'
        return { ok: true, hasMore: false, minTime: 0, rows: [{ awemeId: AWEME, cid: '9312', text: 'b', user: 'u', at: Date.now() }] }
      },
    }
    const feed = await cw.douyinInteract(root2, { api: api2 })
    check(feed.ok === false && feed.reason === 'account_mismatch' && api2.calls.length === 0, '页响应无 accountTag、第 2 页加载时 Cookie 已切到 B：最终身份复核仍判 account_mismatch')
  }
  // 3f. 最多五页：hasMore 永远真、游标一直新鲜也只取 5 页。
  {
    const root = mkRoot()
    let n = 0
    const pages = []
    const api = fakeApi()
    api.interactFeed = async (r, { minTime }) => {
      pages.push(minTime)
      n++
      return { ok: true, hasMore: true, minTime: 1000 + n, rows: [{ awemeId: AWEME, cid: String(9400 + n), text: 't' + n, user: 'u', at: Date.now() }] }
    }
    const feed = await cw.douyinInteract(root, { api })
    check(feed.ok === true && pages.length === 5 && feed.rows.length === 5 && feed.hasMore === true, '互动列表单次最多 5 页；hasMore 仍为真时不虚报已穷尽')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// [4] 切号：旧回执/旧草稿不跨账号；待处理列表与只读评论列表不展示/不冒认其他账号。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[4] 切号隔离：旧回执、旧草稿、待处理摘要、只读评论状态')
{
  const root = mkRoot()
  let abSeq = 0
  const mkP = () => ({ ok: true, cid: '76000000000000000' + String(++abSeq).padStart(2, '0') })
  const apiA = fakeApi({ key: 'acct-A', tag: 'A', publish: mkP })
  const apiB = fakeApi({ key: 'acct-B', tag: 'B', publish: mkP })
  const t1 = '7001'
  const a1 = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: 'A 的回复', replyId: t1, api: apiA })
  const b1 = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: 'B 的回复', replyId: t1, api: apiB })
  check(a1.ok === true && a1.receipt === '7600000000000000001' && a1.idempotent !== true, '账号 A 回复目标 7001 得到 A 的回执')
  check(b1.ok === true && b1.receipt === '7600000000000000002' && b1.idempotent !== true && b1.receipt !== a1.receipt, '切到账号 B 回同一目标：不冒用 A 的回执，作为 B 自己发一次拿 B 的回执')
  const bAgain = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: 'B 的回复', replyId: t1, api: apiB })
  const aAgain = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: 'A 的回复', replyId: t1, api: apiA })
  check(bAgain.ok === true && bAgain.alreadySent === true && bAgain.receipt === b1.receipt, 'B 再调用只返回 B 自己的回执')
  check(aAgain.ok === true && aAgain.alreadySent === true && aAgain.receipt === a1.receipt, 'A 再调用只返回 A 自己的回执（切号不串回执）')
  const mineA = dy.replyList(root, { all: true }).replies.filter((x) => x.cid === t1 && x.accountKey === 'acct-A')
  const mineB = dy.replyList(root, { all: true }).replies.filter((x) => x.cid === t1 && x.accountKey === 'acct-B')
  check(mineA.length === 1 && mineA[0].receipt === a1.receipt && mineB.length === 1 && mineB[0].receipt === b1.receipt, '同目标两账号各一条带账号归属的 sent 回执，不互相覆盖')
  // A 的待审草稿切到 B 后审批：拒绝，零发送。
  const qA = dy.replyDraft(root, { awemeId: AWEME, cid: '7002', rootId: '7002', text: 'A 待审稿', nickname: '人工回复', comment: '', accountKey: 'acct-A', accountTag: 'A', source: 'manual-queue' })
  const before = apiB.calls.length
  const cross = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: 'A 待审稿', replyId: '7002', draftId: qA.id, api: apiB })
  check(cross.ok === false && cross.code === 'draft_account_mismatch' && apiB.calls.length === before && cross.wroteRequest === false, '账号 B 审批 A 的草稿：draft_account_mismatch，零发送')
  const still = dy.replyList(root, { all: true }).replies.find((x) => x.id === qA.id)
  check(still.status === 'pending' && !still.attemptedAt && still.accountKey === 'acct-A', '被拒后 A 的草稿原样保留（未被 B 标记 attempted，未被改写）')
  // 无账号依据旧稿不得被新账号接管/改绑。
  const legacy = dy.replyDraft(root, { awemeId: AWEME, cid: '7003', rootId: '7003', text: '无归属旧稿', nickname: '旧', source: 'manual-queue' })
  const rebind = dy.replyDraft(root, { awemeId: AWEME, cid: '7003', rootId: '7003', text: 'B 想覆盖', accountKey: 'acct-B', source: 'manual-queue' })
  check(rebind.ok === false && dy.replyList(root, { all: true }).replies.find((x) => x.id === legacy.id).text === '无归属旧稿', '无账号依据旧稿不能被新账号改绑或改文案')
  const crossLegacy = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '无归属旧稿', replyId: '7003', draftId: legacy.id, api: apiB })
  check(crossLegacy.ok === false && apiB.calls.length === before, '无账号依据旧稿不能由 B 人工审批发送')
  // 自动重试草稿属 A：切到 B 后绝不会用 A 草稿补答；A 切回后仍可用自己的草稿补答一次。
  // 用独立数据根精确构造“A 的待补答草稿”状态。
  {
    const root2 = mkRoot()
    const dA = dy.replyDraft(root2, { awemeId: AWEME, cid: '7101', rootId: '', replyToReplyId: '', text: 'A 的自动补答稿', nickname: 'u', comment: 'c', accountKey: 'acct-A', accountTag: 'A', source: 'auto' })
    dy.replyUpdate(root2, { id: dA.id, retryLogin: true, retryReason: 'credential_refresh' })
    const feedRow = () => ({ ok: true, hasMore: false, rows: [{ awemeId: AWEME, cid: '7101', text: 'c', user: 'u', at: Date.now() }] })
    const apiB2 = fakeApi({ key: 'acct-B', tag: 'B' }); apiB2.interactFeed = async () => feedRow()
    const genB = []
    const stB = await cw.douyinPatrol(root2, { auto: true, api: apiB2, generate: async () => { genB.push(1); return { text: 'B 自己起草' } } })
    const afterB = dy.replyList(root2, { all: true }).replies
    const oldA = afterB.find((x) => x.id === dA.id)
    const newB = afterB.find((x) => x.accountKey === 'acct-B' && x.status === 'sent')
    check(stB.sent === 1 && apiB2.calls.length === 1 && apiB2.calls[0].text === 'B 自己起草', 'B 巡检不会复用 A 的待补答草稿/文案，只能以 B 自己生成的内容发送')
    check(oldA.status === 'pending' && oldA.retryLogin === true && oldA.text === 'A 的自动补答稿', 'A 的补答草稿在 B 轮次中原样保留（未被标记、未被发送）')
    check(newB && newB.text === 'B 自己起草' && newB.receipt, 'B 的新回复单独记账为 B 账号的 sent 回执')
    const apiA2 = fakeApi({ key: 'acct-A', tag: 'A' }); apiA2.interactFeed = async () => feedRow()
    let genA = 0
    const stA = await cw.douyinPatrol(root2, { auto: true, api: apiA2, generate: async () => { genA++; return { text: '不应重新生成' } } })
    check(stA.sent === 1 && apiA2.calls.length === 1 && apiA2.calls[0].text === 'A 的自动补答稿' && genA === 0, '切回 A 后仅用 A 自己的补答草稿补答一次（复用文案、不重复生成）')
    const doneA = dy.replyList(root2, { all: true }).replies.find((x) => x.id === dA.id)
    check(doneA.status === 'sent' && doneA.receipt, 'A 的草稿补答后得到平台回执并转 sent')
    const stA2 = await cw.douyinPatrol(root2, { auto: true, api: apiA2, generate: async () => ({ text: 'no' }) })
    check(stA2.sent === 0 && apiA2.calls.length === 1, 'A 下一轮零重发')
  }
  // douyinPending / 待处理摘要：按当前 Cookie 账号过滤；未知账号不展示有归属草稿。
  {
    const rootP = mkRoot()
    dy.saveCookie(rootP, 'sessionid=sess-PA; uid_tt=uidPA; passport_csrf_token=abcdef123456')
    const idA = dy.accountIdentityOf(dy.loadCookie(rootP)).key
    dy.saveCookie(rootP, 'sessionid=sess-PB; uid_tt=uidPB; passport_csrf_token=abcdef123456')
    const idB = dy.accountIdentityOf(dy.loadCookie(rootP)).key
    check(idA && idB && idA !== idB, '夹具：两个 Cookie 的匿名账号 key 不同')
    dy.saveCookie(rootP, 'sessionid=sess-PA; uid_tt=uidPA; passport_csrf_token=abcdef123456')
    dy.replyDraft(rootP, { awemeId: AWEME, cid: '7201', rootId: '7201', text: 'A 的草稿正文', nickname: '甲', accountKey: idA, source: 'manual-queue' })
    dy.replyDraft(rootP, { awemeId: AWEME, cid: '7202', rootId: '7202', text: 'B 的草稿正文', nickname: '乙', accountKey: idB, source: 'manual-queue' })
    dy.replyDraft(rootP, { awemeId: AWEME, cid: '7203', rootId: '7203', text: '无归属旧稿正文', nickname: '旧', source: 'manual-queue' })
    const asA = cw.douyinPending(rootP)
    check(asA.ok === true && asA.items.some((x) => x.cid === '7201') && asA.items.some((x) => x.cid === '7203') && !asA.items.some((x) => x.cid === '7202') && !JSON.stringify(asA).includes('B 的草稿正文'), 'Cookie=A 时待处理只展示 A 自己与无归属旧稿，不泄露 B 的草稿')
    check(asA.items.find((x) => x.cid === '7203')?.hasAccountBasis === false, '无归属旧稿明确标记 hasAccountBasis=false（只能待核对）')
    dy.saveCookie(rootP, 'sessionid=sess-PB; uid_tt=uidPB; passport_csrf_token=abcdef123456')
    const asB = cw.douyinPending(rootP)
    check(asB.items.some((x) => x.cid === '7202') && !asB.items.some((x) => x.cid === '7201') && !JSON.stringify(asB).includes('A 的草稿正文'), 'Cookie=B 时待处理只展示 B 自己与无归属旧稿，不泄露 A 的草稿')
    unlinkSync(dy.COOKIE_FILE(rootP))
    const asUnknown = cw.douyinPending(rootP)
    const unkText = JSON.stringify(asUnknown)
    check(!unkText.includes('A 的草稿正文') && !unkText.includes('B 的草稿正文') && asUnknown.items.some((x) => x.cid === '7203'), '无 Cookie/未知账号时待处理不展示任何有归属草稿，只保留无归属旧稿待核对')
  }
  // 只读评论状态对齐（tools/accounts douyin-comments）：跨账号旧回执不显示；楼中楼草稿不冒充是针对楼根的回复。
  {
    const rootT = mkRoot()
    symlinkSync(join(ROOT, 'dshqqbot', '.qqbot-extensions'), join(rootT, '.qqbot-extensions'), 'junction')
    dy.saveCookie(rootT, 'sessionid=sess-TA; uid_tt=uidTA; passport_csrf_token=abcdef123456')
    const idTA = dy.accountIdentityOf(dy.loadCookie(rootT)).key
    dy.saveCookie(rootT, 'sessionid=sess-TB; uid_tt=uidTB; passport_csrf_token=abcdef123456')
    const idTB = dy.accountIdentityOf(dy.loadCookie(rootT)).key
    dy.saveCookie(rootT, 'sessionid=sess-TA; uid_tt=uidTA; passport_csrf_token=abcdef123456')
    dy.replyDraft(rootT, { awemeId: AWEME, cid: '1001', rootId: '1001', text: 'A 顶层待审', accountKey: idTA, source: 'manual-queue' })
    dy.replyDraft(rootT, { awemeId: AWEME, cid: '1002', rootId: '1002', replyToReplyId: '100201', text: 'A 回楼中楼子评论', accountKey: idTA, source: 'manual-queue' })
    dy.replyDraft(rootT, { awemeId: AWEME, cid: '1002', rootId: '1002', text: 'B 回楼根', accountKey: idTB, source: 'manual-queue' })
    dy._setTransport(async (url) => {
      if (url.includes('/comment/list/')) return { httpStatus: 200, text: JSON.stringify({ status_code: 0, comments: [{ cid: '1001', text: 'root1', user: { nickname: 'x' } }, { cid: '1002', text: 'root2', user: { nickname: 'y' } }] }) }
      return { httpStatus: 200, text: '{}' }
    })
    let toolRes
    try {
      process.env.QQBOT_MEMORY_DATA_ROOT = rootT
      const accounts = await mod('dshqqbot/.qqbot-extensions/tools/accounts.mjs')
      toolRes = await accounts.run({ action: 'douyin-comments', link: AWEME })
      const tRows = (toolRes && Array.isArray(toolRes.rows)) ? toolRes.rows : []
      check(toolRes && toolRes.ok === true && tRows.length === 2, '只读评论列表：读取到 2 条顶层评论')
      const s1 = tRows.find((x) => x.cid === '1001')?.replyState
      const s2 = tRows.find((x) => x.cid === '1002')?.replyState
      check(s1 === 'pending', '当前账号 A 自己针对楼根 1001 的草稿显示 pending')
      check(s2 === 'not_replied', 'A 的草稿目标其实是子评论 100201、B 的 pending 又是别账号：楼根 1002 不冒充 pending')
    } finally {
      delete process.env.QQBOT_MEMORY_DATA_ROOT
      dy._setTransport(null)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// [5] 回执/预留/attempted 写盘失败、平台已受理但本地未落盘、状态机任意状态绕过。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[5] 回执/预留写盘失败、平台已受理未落盘、pending/attempted/unknown/sent 状态机')
{
  const root = mkRoot()
  const calls = []
  let next = { ok: true, cid: '7700000000000000001' }
  let hook = null
  const api = {
    loadCookie: () => ({ raw: 'fixture-only-never-sent' }),
    accountIdentityOf: () => ({ known: true, key: KEY, tag: 'T' }),
    replyList: dy.replyList, replyDraft: dy.replyDraft, replyUpdate: dy.replyUpdate,
    publishComment: async (r, args) => { calls.push(args); if (hook) hook(); return next },
  }
  const block = tmpPath(root)

  // (a) 新预留落盘失败 → 不发请求，返回 draft_failed。
  mkdirSync(block, { recursive: true })
  let r = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '预留写盘失败', replyId: '50001', api })
  check(r.ok === false && r.code === 'draft_failed' && r.wroteRequest === false && calls.length === 0, '新预留落盘失败：返回 draft_failed/wroteRequest:false，publishComment 零调用')
  rmSync(block, { recursive: true, force: true })

  // (b) 人工待审草稿：attempted 标记写盘失败 → 不发请求，台账仍 pending 且无 attemptedAt，之后还能审批。
  const q0 = dy.replyDraft(root, { awemeId: AWEME, cid: '50002', rootId: '50002', text: '队列尝试标记失败', nickname: '人工回复', accountKey: KEY, source: 'manual-queue' })
  mkdirSync(block, { recursive: true })
  r = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '队列尝试标记失败', replyId: '50002', draftId: q0.id, api })
  rmSync(block, { recursive: true, force: true })
  let row = dy.replyList(root, { all: true }).replies.find((x) => x.id === q0.id)
  check(r.ok === false && r.code === 'draft_failed' && calls.length === 0, '发送前 attempted 标记写盘失败：返回 draft_failed，零写请求')
  check(row.status === 'pending' && !row.attemptedAt, 'attempted 标记失败后台账未被污染（无 attemptedAt，仍是可再次审批的 pending）')
  next = { ok: true, cid: '7700000000000000002' }
  r = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '队列尝试标记失败', replyId: '50002', draftId: q0.id, api })
  check(r.ok === true && r.receipt === '7700000000000000002' && calls.length === 1, '写盘恢复后同一待审草稿可正常审批一次并取得回执')

  // (c) 人工单次回复：平台已返回 cid 但回执落盘失败 → receipt_save_failed + 保留占位，不盲重发。
  next = { ok: true, cid: '7700000000000000003' }
  hook = () => mkdirSync(block, { recursive: true })
  r = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回执写盘失败', replyId: '50003', api })
  hook = null
  rmSync(block, { recursive: true, force: true })
  row = dy.replyList(root, { all: true }).replies.find((x) => x.cid === '50003')
  check(r.ok === false && r.code === 'receipt_save_failed' && r.wroteRequest === true && r.retainedReservation === true && r.receiptSaved === false && r.retryable === false, '平台已确认但回执落盘失败：receipt_save_failed / wroteRequest:true / retainedReservation，不当作成功')
  check(calls.length === 2, '回执落盘失败前平台写请求只发生 1 次（加上前一段成功共 2）')
  check(row && row.status === 'pending' && !row.receipt, '回执未落盘：台账磁盘上保留 pending 预留、没有伪回执')
  let before = calls.length
  const again = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '回执写盘失败', replyId: '50003', api })
  check(again.ok === false && again.code === 'reply_already_reserved' && again.wroteRequest === false && calls.length === before, '回执落盘失败后重试同目标：reply_already_reserved，只读核对，零重发')

  // (d) 人工待审队列：attempted 已落盘、平台已回 cid、回执落盘失败 → 再点审批（带/不带 draftId）都拒绝。
  const q1 = dy.replyDraft(root, { awemeId: AWEME, cid: '50004', rootId: '50004', text: '队列回执失败', nickname: '人工回复', accountKey: KEY, source: 'manual-queue' })
  next = { ok: true, cid: '7700000000000000004' }
  hook = () => mkdirSync(block, { recursive: true })
  r = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '队列回执失败', replyId: '50004', draftId: q1.id, api })
  hook = null
  rmSync(block, { recursive: true, force: true })
  row = dy.replyList(root, { all: true }).replies.find((x) => x.id === q1.id)
  check(r.ok === false && r.code === 'receipt_save_failed' && r.retainedReservation === true && calls.length === 3, '队列审批后回执落盘失败：receipt_save_failed，保留发送事实')
  check(row.status === 'pending' && Number(row.attemptedAt) > 0 && !row.receipt, '队列草稿的 attemptedAt 在发送前已落盘：磁盘记录为 attempted 的 pending 占位')
  before = calls.length
  const retryDraft = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '队列回执失败', replyId: '50004', draftId: q1.id, api })
  const retryPlain = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '队列回执失败', replyId: '50004', api })
  check(retryDraft.ok === false && retryDraft.code === 'reply_already_reserved' && retryDraft.retainedReservation === true && calls.length === before, '带 draftId 再点审批：reply_already_reserved + retainedReservation，零重发')
  check(retryPlain.ok === false && retryPlain.code === 'reply_already_reserved' && calls.length === before, '不带 draftId 再调同目标：同样 reply_already_reserved，零重发')

  // (e) 模拟“平台已受理但本地进程未来得及落盘”（pending + attemptedAt 留在磁盘）→ 只查回执，不重发。
  const q2 = dy.replyDraft(root, { awemeId: AWEME, cid: '50005', rootId: '50005', text: '崩溃边界', nickname: '人工回复', accountKey: KEY, source: 'manual-queue' })
  dy.replyUpdate(root, { id: q2.id, attempted: true })
  before = calls.length
  const crash1 = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '崩溃边界', replyId: '50005', draftId: q2.id, api })
  const crash2 = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '崩溃边界', replyId: '50005', api })
  check(crash1.ok === false && crash1.code === 'reply_already_reserved' && crash1.retainedReservation === true && crash2.ok === false && crash2.code === 'reply_already_reserved' && calls.length === before, '平台已受理但本地未落盘的进程崩溃边界：attempted+pending 只允许只读核对，带/不带 draftId 均零重发')

  // (f) 自动巡检草稿写盘失败 → 不发送；回执写盘失败 → 下轮不再发。
  {
    const rootA = mkRoot()
    dy.saveCookie(rootA, 'sessionid=sess-FW; uid_tt=uidFW; passport_csrf_token=abcdef123456')
    let feedN = 0, pubN = 0
    let pubMode = 'ok'
    dy._setTransport(async (url) => {
      if (url.includes('/aweme/v1/web/notice/')) { feedN++; return { httpStatus: 200, text: JSON.stringify({ status_code: 0, notice_list_v2: [{ type: 31, notice_group: '2', create_time: Math.floor(Date.now() / 1000), comment: { comment: { cid: '51001', text: 'x', aweme_id: '1234567890123456789', user: { nickname: 'u' } } } }] }) } }
      if (url.includes('/aweme/v1/web/comment/publish/')) { pubN++; if (pubMode === 'block') { try { mkdirSync(tmpPath(rootA), { recursive: true }) } catch {} } return { httpStatus: 200, text: JSON.stringify({ status_code: 0, comment: { cid: '7700000000000000099' } }) } }
      return { httpStatus: 200, text: '{}' }
    })
    try {
      // 先用目录堵住台账临时文件 → 自动预留写盘失败。
      mkdirSync(tmpPath(rootA), { recursive: true })
      let gen = 0
      const stFail = await cw.douyinPatrol(rootA, { auto: true, pacing: false, generate: async () => { gen++; return { text: '草稿' } } })
      rmSync(tmpPath(rootA), { recursive: true, force: true })
      check(stFail.sent === 0 && stFail.drafted === 0 && pubN === 0 && stFail.paused === true && stFail.reason === 'draft_failed', '巡检：预留写盘失败计入 draft_failed、不计数 drafted、不发写请求')
      check(dy.replyList(rootA, { all: true }).total === 0, '巡检：预留写盘失败不留任何半截草稿')
      pubMode = 'block'
      const stR = await cw.douyinPatrol(rootA, { auto: true, pacing: false, generate: async () => { gen++; return { text: '草稿' } } })
      rmSync(tmpPath(rootA), { recursive: true, force: true })
      const rowsAfter = dy.replyList(rootA, { all: true }).replies
      check(stR.sent === 1 && stR.drafted === 1 && stR.paused === true && stR.reason === 'receipt_save_failed' && pubN === 1, '巡检：平台已回 cid 但回执落盘失败 → sent=1 保留发送计数、drafted=1、paused/receipt_save_failed')
      check(rowsAfter.length === 1 && rowsAfter[0].status === 'pending' && !rowsAfter[0].receipt, '巡检：回执失败后台账保留 pending（没有伪 sent/伪回执）')
      const stNext = await cw.douyinPatrol(rootA, { auto: true, pacing: false, generate: async () => { gen++; return { text: '草稿' } } })
      check(stNext.sent === 0 && stNext.drafted === 0 && pubN === 1, '巡检：回执失败后的下一轮零重发（pending 占位拦住）')
    } finally { dy._setTransport(null) }
  }

  // (g) replyUpdate 状态机：任意状态字符串/空串都不能改已发或待核对记录；只有明确的 pending→sent(带回执) / pending→unwritten 允许。
  {
    const rootS = mkRoot()
    const apiS = fakeApi()
    const s1 = await cw.replyDouyinOnce(rootS, { awemeId: AWEME, text: '已有回执', replyId: '52001', api: apiS })
    const sentRow = dy.replyList(rootS, { all: true }).replies.find((x) => x.cid === '52001')
    check(s1.ok === true && sentRow.status === 'sent', '夹具：先产生一条 sent 回执')
    const u1 = dy.replyUpdate(rootS, { id: sentRow.id, status: '' })
    const sAfter1 = dy.replyList(rootS, { all: true }).replies.find((x) => x.id === sentRow.id)
    check(u1.ok === false && sAfter1.status === 'sent', '空串状态不能绕过 sent 保护（以前 status="" 会把 sent 改成无状态）')
    const u2 = dy.replyUpdate(rootS, { id: sentRow.id, status: 'pending' })
    const u3 = dy.replyUpdate(rootS, { id: sentRow.id, status: 'unknown' })
    const u4 = dy.replyUpdate(rootS, { id: sentRow.id, text: '篡改已发文案' })
    const sAfter2 = dy.replyList(rootS, { all: true }).replies.find((x) => x.id === sentRow.id)
    check(u2.ok === false && u3.ok === false && u4.ok === false && sAfter2.status === 'sent' && sAfter2.text === '已有回执' && sAfter2.receipt === sentRow.receipt, 'sent 后不能改成 pending/unknown，也不能改文案')
    const reDraft = dy.replyDraft(rootS, { awemeId: AWEME, cid: '52001', rootId: '52001', text: '再起草', accountKey: KEY, source: 'manual-queue' })
    check(reDraft.ok === false && String(reDraft.error || '').includes('已有回复回执'), 'sent 后同一账号同一目标不能重新进待审（已有回复回执）')
    const reSend = await cw.replyDouyinOnce(rootS, { awemeId: AWEME, text: '再发', replyId: '52001', api: apiS })
    check(reSend.ok === true && reSend.alreadySent === true && apiS.calls.length === 1, 'sent 后再调用回复：idempotent 返回原回执、零新请求')
    // 待核对记录
    const callsS = apiS.calls.length
    apiS.publishComment = async (r, a) => { apiS.calls.push(a); return { ok: false, reason: 'result_unknown', wroteRequest: true, error: 'timeout' } }
    const un = await cw.replyDouyinOnce(rootS, { awemeId: AWEME, text: '结果未知', replyId: '52002', api: apiS })
    const pendRow = dy.replyList(rootS, { all: true }).replies.find((x) => x.cid === '52002')
    check(un.ok === false && un.retainedReservation === true && pendRow.status === 'pending', '夹具：产生一条 pending（结果未知）记录')
    const p1 = dy.replyUpdate(rootS, { id: pendRow.id, status: 'pending' })
    const p2 = dy.replyUpdate(rootS, { id: pendRow.id, status: 'unknown' })
    const p3 = dy.replyUpdate(rootS, { id: pendRow.id, status: 'bogus' })
    const p4 = dy.replyUpdate(rootS, { id: pendRow.id, status: 'sent' })
    const p5 = dy.replyUpdate(rootS, { id: pendRow.id, status: 'sent', receipt: '' })
    const sAfterP = dy.replyList(rootS, { all: true }).replies.find((x) => x.id === pendRow.id)
    check(p1.ok === false && p2.ok === false && p3.ok === false && p4.ok === false && p5.ok === false && sAfterP.status === 'pending' && !sAfterP.receipt, 'pending 只能凭非空回执→sent 或→unwritten；pending/unknown/bogus/无回执 sent 全部拒绝且记录保持 pending')
    apiS.publishComment = async (r, a) => { apiS.calls.push(a); return { ok: true, cid: '7700000000000000321' } }
    const p6 = await cw.replyDouyinOnce(rootS, { awemeId: AWEME, text: '再来', replyId: '52002', api: apiS })
    check(p6.ok === false && p6.code === 'reply_already_reserved' && apiS.calls.length === callsS + 1, '被拒的状态变更尝试后 pending 仍拦住同目标（零新增写请求）')
    // pending→sent 走正常平台回执：新的目标成功；pending→unwritten 仅由内部明确未接受路径使用。
    const okRow = await cw.replyDouyinOnce(rootS, { awemeId: AWEME, text: '明确未登录', replyId: '52003', api: { ...fakeApi(), publishComment: async () => ({ ok: false, reason: 'missing_credential', wroteRequest: false, error: 'fixture' }) } })
    const wRow = dy.replyList(rootS, { all: true }).replies.find((x) => x.cid === '52003')
    check(okRow.ok === false && okRow.code === 'missing_credential' && okRow.retryable === true && wRow.status === 'unwritten', '明确未接受的发送结果：pending→unwritten，人工可重新起草（按手册）')
    const uPend = dy.replyUpdate(rootS, { id: wRow.id, status: 'pending' })
    check(uPend.ok === false && dy.replyList(rootS, { all: true }).replies.find((x) => x.id === wRow.id).status === 'unwritten', 'unwritten 不能再被改回 pending')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// [6] 自动补答（凭据刷新）沿用草稿里的 rootId/replyToReplyId：通知行形状变化也不把楼中楼错挂顶层。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[6] 自动补答目标稳定（草稿 rootId/replyToReplyId 优先于易变的通知行）')
{
  const root = mkRoot()
  dy.saveCookie(root, 'sessionid=sessG1; uid_tt=uidG; passport_csrf_token=abcdef123456')
  const pubBodies = []
  let feedN = 0
  dy._setTransport(async (url, opts = {}) => {
    if (url.includes('/aweme/v1/web/notice/')) {
      feedN++
      const row = { type: 31, notice_group: '2', create_time: Math.floor(Date.now() / 1000), comment: { comment: { cid: '30001', text: '子评论', aweme_id: '1234567890123456789', user: { nickname: '网友' } } } }
      if (feedN === 1) row.comment.parent_id = '30000' // 首轮是带楼根的子评论通知；补答轮通知行丢了 parent_id
      return { httpStatus: 200, text: JSON.stringify({ status_code: 0, notice_list_v2: [row] }) }
    }
    if (url.includes('/aweme/v1/web/comment/publish/')) { pubBodies.push(String(opts.body || '')); return { httpStatus: 200, text: JSON.stringify({ status_code: 0, comment: { cid: '7000000000000000123' } }) } }
    return { httpStatus: 200, text: '{}' }
  })
  try {
    let gen = 0
    const st1 = await cw.douyinPatrol(root, { auto: true, pacing: false, generate: async () => { gen++; dy.saveCookie(root, 'sessionid=sessG2; uid_tt=uidG; passport_csrf_token=abcdef123456'); return { text: '草稿G' } } })
    const draft = dy.replyList(root, { all: true }).replies.find((x) => x.cid === '30001')
    check(st1.paused === true && st1.reason === 'credential_changed' && st1.drafted === 1 && pubBodies.length === 0, '同账号凭据刷新：本轮暂停并仅落草稿（未发送）')
    check(draft && draft.rootId === '30000' && draft.replyToReplyId === '30001' && draft.retryLogin === true && draft.accountKey, '草稿保存了楼根 rootId=30000、目标 replyToReplyId=30001 与账号依据')
    const st2 = await cw.douyinPatrol(root, { auto: true, pacing: false, generate: async () => { gen++; return { text: '不应重新生成' } } })
    const body = new URLSearchParams(pubBodies[0] || '')
    check(st2.sent === 1 && pubBodies.length === 1 && gen === 1, '补答轮：复用原草稿发送一次、不重新生成')
    check(body.get('reply_id') === '30000' && body.get('reply_to_reply_id') === '30001', '补答请求体仍为 reply_id=楼根 30000 & reply_to_reply_id=子评论 30001（即使通知行丢了 parent_id）')
    const after = dy.replyList(root, { all: true }).replies.find((x) => x.id === draft.id)
    check(after.status === 'sent' && after.receipt === '7000000000000000123', '补答后草稿凭平台 cid 转 sent 并带自己的回执')
    check(feedN === 2, '两轮各读一次互动列表（夹具核对）')
  } finally { dy._setTransport(null) }
}

// ─────────────────────────────────────────────────────────────────────────────
// [7] 主副机闸门：未持发信权时人工/自动/发布都不发；台账/锁不跨设备，切机靠台账合并+唯一发信权。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[7] 主副机闸门与跨机边界（本地锁不跨设备；切机靠唯一发信权 + 台账合并/对账）')
{
  const root = mkRoot()
  dy.saveCookie(root, 'sessionid=sessHA; uid_tt=uidHA; passport_csrf_token=abcdef123456')
  const realKey = dy.accountIdentityOf(dy.loadCookie(root)).key
  let httpWrites = 0, httpFeed = 0, httpPublish = 0
  dy._setTransport(async (url) => {
    if (url.includes('/aweme/v1/web/notice/')) {
      httpFeed++
      return { httpStatus: 200, text: JSON.stringify({ status_code: 0, notice_list_v2: [{ type: 31, notice_group: '2', create_time: Math.floor(Date.now() / 1000), comment: { comment: { cid: '60001', text: 'x', aweme_id: '1234567890123456789', user: { nickname: 'u' } } } }] }) }
    }
    if (url.includes('/aweme/v1/web/comment/publish/')) { httpPublish++; httpWrites++; return { httpStatus: 200, text: JSON.stringify({ status_code: 0, comment: { cid: '7000000000000000777' } }) } }
    return { httpStatus: 200, text: '{}' }
  })
  try {
    // 副机 X21A 持权、主机 PC 未持权。
    HA.saveHaState(root, { ...HA.defaultHaState(), node: 'pc', owner: 'x21a', state: 'ACTIVE', epoch: 2, leaseExpiresAt: Date.now() + 600000 })
    let denied = null
    try { denied = await cw.replyDouyinOnce(root, { awemeId: '1234567890123456789', text: '主机未持权', replyId: '60010' }) } catch (e) { denied = { threw: String(e && e.message || e) } }
    check(denied && denied.ok === false && denied.code === 'outbound_denied' && denied.wroteRequest === false && denied.retryable === true && !denied.threw, '主机未持权（x21a 持权）人工回复：返回结构化 outbound_denied（未发送、可重试），不再是流程异常')
    check(httpWrites === 0 && dy.replyList(root, { all: true }).total === 0, '未持权人工回复：零 HTTP 写请求、零台账预留')
    let gen = 0
    let stP = null
    stP = await cw.douyinPatrol(root, { auto: true, pacing: false, generate: async () => { gen++; return { text: '草稿' } } })
    check(stP && stP.ok === false && stP.paused === true && stP.reason === 'outbound_denied' && stP.sent === 0 && stP.drafted === 0 && stP.results.length === 0, '未持权自动巡检：先过闸门，paused/outbound_denied，零生成零草稿零发送')
    check(gen === 0 && httpPublish === 0 && dy.replyList(root, { all: true }).total === 0 && httpFeed >= 1, '未持权巡检只做只读读取；零模型调用、零写请求、零预留')
    // 主机重新持权（新代次）→ 正常发送一次
    HA.saveHaState(root, { ...HA.defaultHaState(), node: 'pc', owner: 'pc', state: 'ACTIVE', epoch: 3 })
    gen = 0
    stP = await cw.douyinPatrol(root, { auto: true, pacing: false, generate: async () => { gen++; return { text: '恢复后的回复' } } })
    check(stP.ok === true && stP.sent === 1 && httpPublish === 1 && gen === 1, '主机恢复持权后巡检正常发送一次')
    const man = await cw.replyDouyinOnce(root, { awemeId: '1234567890123456789', text: '恢复后人工回复', replyId: '60011' })
    check(man.ok === true && man.confirmed === true && httpPublish === 2, '主机恢复持权后人工回复正常发送一次')
    // FENCED 状态也不能写。
    HA.saveHaState(root, { ...HA.defaultHaState(), node: 'pc', owner: 'pc', state: 'FENCED' })
    const fenced = await cw.replyDouyinOnce(root, { awemeId: '1234567890123456789', text: '隔离态', replyId: '60012' })
    check(fenced.ok === false && fenced.code === 'outbound_denied' && fenced.wroteRequest === false && httpPublish === 2, 'FENCED 隔离态：outbound_denied，零新增写请求')
    // 切机边界：台账不自动跨设备；合并台账后新的机器才能凭回执幂等。本地锁文件不提供跨设备记忆。
    const rootB = mkRoot()
    HA.saveHaState(rootB, { ...HA.defaultHaState(), node: 'pc', owner: 'pc', state: 'ACTIVE', epoch: 4 })
    mkdirSync(join(rootB, 'data', 'douyin-ops'), { recursive: true })
    copyFileSync(join(root, 'data', 'douyin-ops', 'replies.jsonl'), join(rootB, 'data', 'douyin-ops', 'replies.jsonl'))
    const apiB = fakeApi({ key: realKey, tag: 'T' })
    const merged = await cw.replyDouyinOnce(rootB, { awemeId: '1234567890123456789', text: '切机后试图再回', replyId: '60011', api: apiB })
    check(merged.ok === true && merged.idempotent === true && merged.alreadySent === true && merged.receipt === man.receipt && apiB.calls.length === 0, '切机后把台账合并到新机：凭旧机回执直接 alreadySent，零写请求')
    const rootC = mkRoot()
    HA.saveHaState(rootC, { ...HA.defaultHaState(), node: 'pc', owner: 'x21a', state: 'ACTIVE', epoch: 5, leaseExpiresAt: Date.now() + 600000 })
    const apiC = fakeApi({ key: realKey, tag: 'T' })
    const deniedC = await cw.replyDouyinOnce(rootC, { awemeId: '1234567890123456789', text: '未持权新机', replyId: '60011', api: apiC })
    check(deniedC.ok === false && deniedC.code === 'outbound_denied' && apiC.calls.length === 0, '切机到未持权机器（即使本地没有旧台账）：唯一发信权闸门拒绝，零写请求')
    // 文档化边界：如果新机器既没有合并台账、又持发信权，本地锁/空台账无法知道旧机发过，会重发；所以跨机防重只能靠“唯一发信权+台账合并/对账”。
    const rootD = mkRoot()
    HA.saveHaState(rootD, { ...HA.defaultHaState(), node: 'pc', owner: 'pc', state: 'ACTIVE', epoch: 6 })
    const apiD = fakeApi({ key: realKey, tag: 'T' })
    const noLedger = await cw.replyDouyinOnce(rootD, { awemeId: '1234567890123456789', text: '未合并台账的新机', replyId: '60011', api: apiD })
    check(noLedger.ok === true && apiD.calls.length === 1, '边界：新机未合并旧台账时本地锁/空文件不跨设备，无法知道旧机发过 → 必须先合并/对账台账再发放发信权（本测试固定该边界）')
  } finally { dy._setTransport(null) }
  // 发布路径（publish-center submitTask）同样受发信权闸门约束：未持权时不加载适配器、不上传、不点发布、不写 submitIntent。
  {
    const dir = mkRoot()
    const dataRoot = join(dir, 'data-root')
    const assets = join(dir, 'assets')
    mkdirSync(dataRoot, { recursive: true }); mkdirSync(assets, { recursive: true })
    const file = join(assets, 'final.mp4'), cover = join(assets, 'cover.png')
    writeFileSync(file, 'fixture-master-bytes'); writeFileSync(cover, 'fixture-cover-bytes')
    const st = { accountId: '40004', submitCalls: 0, uploadCalls: 0 }
    const adapter = {
      id: 'douyin', capabilities: { submit: { auto: 'configurable', modes: PC.PUBLISH_MODES } },
      async account() { return { ok: true, accountId: st.accountId, displayName: 'fixture' } },
      async prepareDraft() { return { ok: true, draftId: 'douyin-cdp:fixture', phase: 'awaiting_operator_confirmation', draftState: { problems: [] } } },
      async upload() { st.uploadCalls++; return { ok: true, artifact: { token: 'fixture-tok', coverUrl: 'https://fixture.invalid/cover' } } },
      async submit() { st.submitCalls++; return { outcome: 'accepted', platformId: '7390000000000000001', url: 'https://fixture.invalid/7390000000000000001', reviewStatus: 'submitted', submittedAt: 100, evidence: { source: 'fixture-submit', at: 100 } } },
      async query() { return { ok: true, status: 'not_found', reviewStatus: 'not_submitted', evidence: { source: 'fixture-query' } } },
    }
    const probe = async () => ({ ok: true, durationSec: 61.13, size: statSync(file).size, width: 1280, height: 720, fps: 30, hasAudio: true, hasVideo: true, format: 'mov,mp4', streamCount: 2 })
    const deps = { adapters: { douyin: adapter }, probe, hashFile: async (p) => PC.sha256File(p) }
    const owner = { actorOpenid: 'owner-1', owners: ['owner-1'], isOwner: true, botId: 'bot-a' }
    const prepared = await PC.prepareDraft({ dataRoot, platform: 'douyin', file, cover, title: 'fixture-title', desc: 'fixture-desc', tags: ['x'], expectedAccountId: st.accountId, auth: owner }, deps)
    check(prepared.ok === true && prepared.task && prepared.task.phase === 'awaiting_operator_confirmation', '投稿夹具：准备阶段（未持权闸门只管提交，准备仍可做）')
    const authorized = await PC.authorizeSubmit({ dataRoot, taskId: prepared.task.id, confirm: true, auth: owner }, deps)
    check(authorized.ok === true, '投稿夹具：运营者授权成功')
    HA.saveHaState(dataRoot, { ...HA.defaultHaState(), node: 'pc', owner: 'x21a', state: 'ACTIVE', epoch: 7, leaseExpiresAt: Date.now() + 600000 })
    const subDenied = await PC.submitTask({ dataRoot, taskId: prepared.task.id, confirm: true, auth: owner }, deps)
    const insDenied = PC.inspectCenter({ dataRoot, taskId: prepared.task.id })
    check(subDenied.ok === false && subDenied.code === 'outbound_denied' && subDenied.zeroSubmit === true, '投稿提交：未持发信权时返回 outbound_denied/zeroSubmit，不冒充平台拒绝或成功')
    check(st.submitCalls === 0 && st.uploadCalls === 0 && !insDenied.task.submitIntent && Number(insDenied.task.submitAttempts || 0) === 0, '未持权提交：零上传、零点击发布、未写 submitIntent/未增加 submitAttempts')
    HA.saveHaState(dataRoot, { ...HA.defaultHaState(), node: 'pc', owner: 'pc', state: 'ACTIVE', epoch: 8 })
    const subOk = await PC.submitTask({ dataRoot, taskId: prepared.task.id, confirm: true, auth: owner }, deps)
    check(subOk.ok === true && subOk.accepted === true && st.submitCalls === 1 && st.uploadCalls === 1, '主机恢复持权后同一任务正常上传并提交一次')
    const subAgain = await PC.submitTask({ dataRoot, taskId: prepared.task.id, confirm: true, auth: owner }, deps)
    check(st.submitCalls === 1 && subAgain.alreadySubmitted === true, '再次 submit 幂等，不二次点击发布')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// [8] >1000 行台账不截断；巡检草稿只对合法 cid/视频起草；douyinCheck 预留写盘失败不虚报 drafted。
// ─────────────────────────────────────────────────────────────────────────────
console.log('[8] 超过 1000 行台账、无 cid/坏 cid 通知、出草稿写盘失败回报')
{
  // 8a. 1200 行台账：最老的 sent/pending/第 1100 行的 pending 仍然生效。
  {
    const root = mkRoot()
    const lines = []
    for (let i = 1; i <= 1200; i++) {
      const cid = '9' + String(i).padStart(6, '0')
      const status = i === 1 ? 'sent' : (i === 2 || i === 1100 ? 'pending' : 'unwritten')
      const row = { id: 'seed-' + i, key: AWEME + '|cid:' + cid, cid, awemeId: AWEME, nickname: 'n' + i, comment: 'c' + i, text: 't' + i, videoUrl: '', status, source: 'manual-queue', accountKey: KEY, accountTag: 'T', createdAt: i, updatedAt: i }
      if (status === 'sent') row.receipt = 'old-receipt-1'
      lines.push(JSON.stringify(row))
    }
    mkdirSync(join(root, 'data', 'douyin-ops'), { recursive: true })
    writeFileSync(join(root, 'data', 'douyin-ops', 'replies.jsonl'), lines.join('\n'))
    const list = dy.replyList(root, { all: true })
    check(list.total === 1200 && list.replies.length === 1200 && list.replies.some((x) => x.id === 'seed-1') && list.replies.some((x) => x.id === 'seed-1200'), '台账 1200 行：all:true 完整返回，不截断到 1000/60 行')
    const api = fakeApi()
    const rOldSent = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '再回老的', replyId: '9000001', api })
    check(rOldSent.ok === true && rOldSent.alreadySent === true && rOldSent.receipt === 'old-receipt-1' && api.calls.length === 0, '第 1 行（最老）的 sent 回执仍拦住重发')
    const rOldPend = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '再回老的', replyId: '9000002', api })
    check(rOldPend.ok === false && rOldPend.code === 'reply_already_reserved' && api.calls.length === 0, '第 2 行的 pending 占位仍拦住重发')
    const rNew = await cw.replyDouyinOnce(root, { awemeId: AWEME, text: '新目标', replyId: '9999999', api })
    check(rNew.ok === true && api.calls.length === 1 && dy.replyList(root, { all: true }).total === 1201, '新目标在 1200 行台账之后正常预留并发送（1201 行）')
    const reDraftOld = dy.replyDraft(root, { awemeId: AWEME, cid: '9000001', rootId: '9000001', text: 'x', accountKey: KEY, source: 'manual-queue' })
    check(reDraftOld.ok === false && String(reDraftOld.error || '').includes('已有回复回执'), '第 1 行已发回执仍禁止重新进待审（不被前 1000 行窗口遗漏）')
    // 巡检：feed 里第 1100 行的 pending（同账号）继续 reserved；第 1200 行 unwritten 可起草发送。
    const feedApi = fakeApi()
    feedApi.interactFeed = async () => ({ ok: true, hasMore: false, status: 0, rows: [
      { awemeId: AWEME, cid: '9001100', text: 'c1100', user: 'u', at: Date.now() },
      { awemeId: AWEME, cid: '9001200', text: 'c1200', user: 'u', at: Date.now() },
    ] })
    let gen = 0
    const st = await cw.douyinPatrol(root, { auto: true, api: feedApi, maxNew: 5, generate: async () => { gen++; return { text: '新回复' } } })
    check(st.sent === 1 && feedApi.calls.length === 1 && feedApi.calls[0].replyId === '9001200' && gen === 1, '巡检在 1200 行台账下：第 1100 行 pending 仍被认作已预留，只回第 1200 行')
  }
  // 8b. 无 cid / 非数字 cid / 坏 awemeId 的通知在草稿模式也不起草、不调模型。
  {
    const root = mkRoot()
    let gen = 0
    const api = fakeApi()
    api.interactFeed = async () => ({ ok: true, hasMore: false, rows: [
      { awemeId: AWEME, cid: '', text: '缺 cid', user: 'u' },
      { awemeId: AWEME, cid: 'abc', text: '坏 cid', user: 'u' },
      { awemeId: AWEME, cid: '0', text: '零 cid', user: 'u' },
      { awemeId: 'short', cid: '96001', text: '坏视频 ID', user: 'u' },
      { awemeId: AWEME, cid: '96002', text: '合法目标', user: 'u' },
    ] })
    const st = await cw.douyinPatrol(root, { auto: false, api, generate: async () => { gen++; return { text: '草稿' } } })
    const rows = dy.replyList(root, { all: true }).replies
    check(st.ok === true && gen === 1 && st.drafted === 1 && rows.length === 1 && rows[0].cid === '96002' && rows[0].key === AWEME + '|cid:96002', '草稿模式只对合法视频 ID + 正整数目标 cid 起草（缺/坏 cid、坏 awemeId 不调模型、不落无 cid 旧式草稿）')
  }
  // 8c. douyinCheck（手动出草稿）：replyDraft 写盘失败不虚报 drafted。
  {
    const root = mkRoot()
    let gen = 0
    const listingApi = {
      parseVideoLink: dy.parseVideoLink,
      commentList: async () => ({ ok: true, total: 2, comments: [{ cid: '95001', text: 'c1', nickname: '甲', replies: 0 }, { cid: '95002', text: 'c2', nickname: '乙', replies: 0 }] }),
      replyList: dy.replyList,
      replyDraft: (r, args) => args.cid === '95001' ? { ok: false, error: '台账忙' } : dy.replyDraft(r, args),
      videoDetail: async () => ({ ok: true, title: 'fixture' }),
    }
    const d = await cw.douyinCheck(root, { url: AWEME, api: listingApi, generate: async () => { gen++; return { text: '草稿' } } })
    const failedItem = (d.results || []).find((x) => x.user === '甲')
    const okItem = (d.results || []).find((x) => x.user === '乙')
    check(d.ok === true && gen === 2 && d.drafted === 1, 'douyinCheck：两条新评论，一条预留写盘失败时 drafted 只计成功的那 1 条')
    check(failedItem && failedItem.error && !failedItem.reply && okItem && okItem.reply === '草稿', '预留失败的那条在 results 中带 error（不冒充已起草）')
    const stored = dy.replyList(root, { all: true }).replies
    check(stored.length === 1 && stored[0].cid === '95002', '磁盘上只有成功预留的 95002 草稿')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
try {
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }
  try { dy._setTransport(null) } catch {}
  console.log(`\nselftest-douyin-t1-hardening: 通过 ${passed} 项，失败 ${failed} 项` + (failed ? '\n失败项：\n- ' + FAIL.join('\n- ') : ''))
  if (failed) process.exitCode = 1
} catch (e) {
  console.error(e)
  process.exitCode = 1
}
