// v39 回归：真实适配器代码（douyin.mjs）+ 隔离传输夹具，覆盖抖音评论自动回复分类/恢复/防重。
// 不访问真实抖音，不打印 Cookie / 用户 ID / 评论内容，仅用测试夹具。
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as dy from '../dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs'
import * as CW from '../dshqqbot/.qqbot-extensions/lib/comment-watch.mjs'
import { cycle } from '../dshqqbot/.qqbot-extensions/hooks/comment-watch.mjs'

// 隔离：abogus 签名库内部会发 webid 遥测请求，测试进程拦截 fetch，避免访问真实抖音域
try { globalThis.fetch = async () => new Response(JSON.stringify({ web_id: 'test-web-id' }), { status: 200, headers: { 'content-type': 'application/json' } }) } catch { /* ignore */ }

let passed = 0, failed = 0
function check(ok, msg) {
  if (ok) { passed++; console.log('  ✓', msg) } else { failed++; console.log('  ✗', msg) }
}
const roots = []
function makeRoot() { const r = mkdtempSync(join(tmpdir(), 'qq-v39-dy-')); roots.push(r); return r }
function cookie(root, uid, sid) { return dy.saveCookie(root, `sessionid=${sid}; uid_tt=${uid}; passport_csrf_token=abcdef123456`) }
function row(cid, extra = {}) {
  const notice = {
    type: 31, notice_group: '2',
    create_time: Math.floor((extra.at || Date.now()) / 1000),
    comment: { comment: {
      cid: String(cid), text: extra.text || ('评论-' + cid),
      aweme_id: extra.aweme || '1234567890123456789',
      user: { nickname: '网友' + String(cid).slice(-2), is_self: !!extra.self },
    } },
  }
  if (extra.parentId) notice.comment.parent_id = String(extra.parentId)
  return notice
}
const okFeed = (rows) => ({ status_code: 0, notice_list_v2: rows })

function makeTransport() {
  const state = { mode: 'ok', feedByGroup: {}, publish: null, calls: [], publishCalls: [], feedCalls: 0 }
  dy._setTransport(async (url, opts = {}) => {
    state.calls.push({ url, method: opts.method || 'GET', cookie: String((opts.headers || {}).cookie || '') })
    if (url.includes('/aweme/v1/web/notice/')) {
      state.feedCalls++
      const g = new URL(url).searchParams.get('notice_group') || '2'
      const m = state.feedByGroup[g] || state.feedByGroup['*']
      if (m) {
        if (m.throw) throw Object.assign(new Error('socket hang up'), { code: m.throw })
        if (m.httpStatus) return { httpStatus: m.httpStatus, text: m.text || '' }
        return { httpStatus: 200, text: typeof m.text === 'string' ? m.text : JSON.stringify(m.json) }
      }
      return { httpStatus: 200, text: JSON.stringify(okFeed(state.rows || [])) }
    }
    if (url.includes('/aweme/v1/web/comment/publish/')) {
      state.publishCalls.push({ url, body: String(opts.body || ''), cookie: String((opts.headers || {}).cookie || '') })
      if (typeof state.publishHook === 'function') state.publishHook()
      const p = state.publish
      if (p && p.throw) throw Object.assign(new Error(p.throw === 'ECONNREFUSED' ? 'connect ECONNREFUSED' : 'socket hang up'), { code: p.throw })
      if (p && p.httpStatus) return { httpStatus: p.httpStatus, text: p.text || '' }
      if (p && p.text != null) return { httpStatus: 200, text: p.text }
      if (p && p.json) return { httpStatus: 200, text: JSON.stringify(p.json) }
      return { httpStatus: 200, text: JSON.stringify({ status_code: 0, comment: { cid: '7000000000000000001' } }) }
    }
    return { httpStatus: 200, text: JSON.stringify({ status_code: 0 }) }
  })
  return state
}
function resetTransport(rows = []) {
  const t = makeTransport()
  t.rows = rows
  return t
}
async function runCycle(root, t, { generate, auto = true, maxNew = 3 } = {}) {
  let genCalls = 0
  const cfg = { enabled: true, douyinPatrol: { enabled: true, auto, autoAck: auto, via: 'local', maxNew } }
  const gen = generate || (async () => { genCalls++; return { text: '测试回复内容' } })
  const cw = { ...CW, douyinPatrol: (r, o) => CW.douyinPatrol(r, { ...o, generate: gen, pacing: false }) }
  const st = await cycle(root, 'douyin', { load: () => cfg, cw, logger: { info() {}, warn() {} } })
  st.__genCalls = genCalls
  return st
}
async function done() {
  dy._setTransport(null)
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }
  console.log(`\nselftest-v39-douyin: 通过 ${passed} 项，失败 ${failed} 项`)
  if (failed) process.exitCode = 1
}

// 辅助请求失败不能产生未处理拒绝，也不能把 Promise 当字符串缓存。
{
  const root = makeRoot(), t = resetTransport()
  cookie(root, 'test-user', 'test-session')
  const previous = globalThis.fetch
  let failures = 0
  try {
    globalThis.fetch = async () => { failures++; throw Error('fixture: webid timeout') }
    await dy.signedGet(root, '/aweme/v1/web/notice/', {})
    await new Promise(resolve => setImmediate(resolve))
    check(failures > 0 && t.calls.length === 1 && new URL(t.calls[0].url).searchParams.get('webid') !== '[object Promise]', 'webid 超时不污染请求，不导致宿主退出')
  } finally { globalThis.fetch = previous }
}

// [1] 缺少凭据：不误报平台拒绝，不发送
{
  console.log('[1] 缺少凭据')
  const root = makeRoot(), t = resetTransport()
  const st = await runCycle(root, t)
  const rep = dy.interactFeed(root, { group: '2', count: 5 })
  check(st && st.state === 'login_required' && st.reason === 'missing_credential', '状态 login_required 且 reason=missing_credential')
  check(t.feedCalls === 0 && t.publishCalls.length === 0, '未发任何请求/评论')
  const f = await rep
  check(f.ok === false && f.reason === 'missing_credential' && f.needCookie === true && f.wroteRequest === false, 'interactFeed 返回统一分类 missing_credential')
}

// [2] 平台明确未登录（真实过期）
{
  console.log('[2] 平台明确未登录/过期')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport(); t.feedByGroup['*'] = { json: { status_code: 8, status_msg: '用户未登录' } }
  const st = await runCycle(root, t)
  check(st && st.state === 'login_required' && st.reason === 'not_logged_in', '状态 login_required 且 reason=not_logged_in')
  check(t.publishCalls.length === 0, '未尝试写评论')
}

// [3] 同账号刷新：生成期间凭据变化 → 暂停、草稿落盘、下一轮有限恢复一次
{
  console.log('[3] 同账号刷新与下一轮恢复')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10001')])
  let genCalls = 0
  const st1 = await runCycle(root, t, { generate: async () => { genCalls++; cookie(root, 'userA', 'sess2'); return { text: '草稿内容A' } } })
  check(st1 && st1.state === 'paused' && st1.reason === 'credential_changed', '凭据变化不报登录失效，状态 paused/credential_changed')
  check(st1.drafts === 1 && st1.sent === 0 && t.publishCalls.length === 0, '本次暂停未发送，实际落盘草稿 1 条')
  const p1 = CW.douyinPending(root)
  check(p1.items.length === 1 && p1.items[0].retryable === true && p1.items[0].hasAccountBasis === true, '待处理可见且具备重试依据')
  // 下一轮：同账号（uid 相同，session 已刷新）自动补答一次，不再调用模型
  let gen2 = 0
  const st2 = await runCycle(root, t, { generate: async () => { gen2++; return { text: '不应重新生成' } } })
  check(st2 && st2.state === 'ok' && st2.sent === 1, '授权刷新后下一轮补答 1 条')
  check(gen2 === 0, '补答复用草稿，不重复调用模型')
  check(t.publishCalls.length === 1 && t.publishCalls[0].cookie.includes('sess2'), '写请求使用刷新后的凭据且只发一次')
  const st3 = await runCycle(root, t)
  check(st3 && st3.sent === 0 && t.publishCalls.length === 1, '再下一轮零重发（幂等）')
  check(dy.replyList(root, { all: true }).replies.some((x) => x.status === 'sent' && x.receipt), '已发送记录带确认回执')
}

// [4] 跨账号切换：立即停止，旧账号内容绝不发给新账号
{
  console.log('[4] 跨账号切换')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10002')])
  const st1 = await runCycle(root, t, { generate: async () => { cookie(root, 'userB', 'sess9'); return { text: '旧账号草稿' } } })
  check(st1 && st1.state === 'paused' && st1.reason === 'account_mismatch', '检测到切号，状态 paused/account_mismatch')
  check(t.publishCalls.length === 0 && st1.drafts === 0, '未写草稿、未发送')
  check(!CW.douyinPending(root).items.some((x) => x.draftText === '旧账号草稿'), '旧账号内容未进入新账号待处理')
}

// [5] 403：登录未必失效（权限不足），不报登录失效，不自动重发
{
  console.log('[5] HTTP 403 权限不足')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10003')])
  t.publish = { httpStatus: 403, text: 'forbidden' }
  const st1 = await runCycle(root, t)
  check(st1 && st1.state === 'paused' && st1.reason === 'no_permission', '403 分类 no_permission，不进入 login_required')
  check(st1.needLogin === false && st1.sent === 0 && st1.drafts === 1, 'needLogin=false, 草稿已落盘 1 条未发')
  const p = CW.douyinPending(root).items
  check(p.length === 1 && p[0].retryable === false, '403 草稿留待人工核对，不标记自动重发')
  const st2 = await runCycle(root, t)
  check(st2 && st2.sent === 0 && t.publishCalls.length === 1, '下一轮零重发')
}

// [6] 429 限流：尊重冷却，本轮立即停发
{
  console.log('[6] HTTP 429 限流')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10004'), row('10005')])
  t.publish = { httpStatus: 429, text: 'too many requests' }
  const st = await runCycle(root, t)
  check(st && st.state === 'paused' && st.reason === 'rate_limited', '429 分类 rate_limited/paused')
  check(t.publishCalls.length === 1 && st.sent === 0, '限流后本轮不再尝试第二条评论')
  const p = CW.douyinPending(root).items
  check(p.length === 1 && p[0].retryable === false, '限流任务留待冷却，不标记自动重发')
}

{
  const root=makeRoot(); cookie(root,'userA','sess1')
  const t=resetTransport()
  t.feedByGroup['*']={json:{status_code:123,status_msg:'login verify required'}}
  const f=await dy.interactFeed(root,{group:'2',count:1})
  check(!f.ok && !f.needLogin && f.reason==='risk_control','含 login 的验证提示不误报掉登录')
}

// [7] 网络断开（读互动）
{
  console.log('[7] 网络断开')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport(); t.feedByGroup['*'] = { throw: 'ECONNRESET' }
  const st = await runCycle(root, t)
  check(st && st.state === 'read_failed' && st.reason === 'network', '读互动网络断开 → read_failed/network')
  check(st.needLogin === false && t.publishCalls.length === 0, '网络错误不误报登录失效、不发送')
  const f = await dy.interactFeed(root, { group: '2', count: 5 })
  check(f.ok === false && f.reason === 'network' && f.retryable === true, 'interactFeed 网络错误可重试分类')
}

// [8] 非 JSON 响应（读互动 + 写评论）
{
  console.log('[8] 非 JSON 响应')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport(); t.feedByGroup['*'] = { httpStatus: 200, text: '<html>verify</html>' }
  const st = await runCycle(root, t)
  check(st && st.state === 'read_failed' && st.reason === 'non_json', '读互动非 JSON → non_json')
  check(st.needLogin === false && t.publishCalls.length === 0, '非 JSON 不误报登录失效')
  // 写评论非 JSON：已发未确认，保留预留不自动重发
  const root2 = makeRoot(); cookie(root2, 'userA', 'sess1')
  const t2 = resetTransport([row('10006')]); t2.publish = { text: '<html>verify</html>' }
  const st2 = await runCycle(root2, t2)
  check(st2 && st2.state === 'paused' && st2.reason === 'non_json', '写评论非 JSON → paused/non_json')
  check(st2.sent === 0 && CW.douyinPending(root2).items[0].retryable === false, '结果未确认不标记自动重发')
  const st3 = await runCycle(root2, t2)
  check(st3.sent === 0 && t2.publishCalls.length === 1, '下一轮零重发')
}

// [9] 模型生成失败
{
  console.log('[9] 模型生成失败')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10007')])
  const st = await runCycle(root, t, { generate: async () => ({ text: '', fallback: true }) })
  check(st && st.state === 'partial' && st.sent === 0 && st.drafts === 0, '模型失败不计数草稿、不发送')
  check(t.publishCalls.length === 0, '未触发写请求')
  const p = CW.douyinPending(root).items
  check(p.length === 0, '未落草稿')
}

// [10] 两组重复 + 一组失败不抹掉另一组成功
{
  console.log('[10] 互动组 2/601 重复与单组失败')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport()
  const r = row('10008')
  t.feedByGroup['2'] = { json: okFeed([r]) }
  t.feedByGroup['601'] = { json: okFeed([r]) }
  const st = await runCycle(root, t)
  check(st && st.sent === 1 && t.publishCalls.length === 1, '两组返回同一评论只发送一次')
  check(st.groups.length === 2 && st.groups.every((g) => g.ok), '两组巡检结果都记录')
  // 组 2 失败、组 601 成功
  const root2 = makeRoot(); cookie(root2, 'userA', 'sess1')
  const t2 = resetTransport()
  t2.feedByGroup['2'] = { json: { status_code: 99, status_msg: '服务异常' } }
  t2.feedByGroup['601'] = { json: okFeed([row('10009')]) }
  const st2 = await runCycle(root2, t2)
  check(st2 && st2.sent === 1 && st2.state === 'partial', '组 2 异常时组 601 仍成功，状态 partial')
  check(t2.publishCalls.length === 1, '成功的组正常发送一次')
}

// [11] 重登后补回一条（发布返回明确未登录 → 重登后自动补答一次，再下一轮零重发）
{
  console.log('[11] 重登后补回')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10010')])
  t.publish = { json: { status_code: 8, status_msg: '未登录' } }
  let genCalls = 0
  const st1 = await runCycle(root, t, { generate: async () => { genCalls++; return { text: '待补答草稿' } } })
  check(st1 && st1.state === 'login_required' && st1.reason === 'not_logged_in', '明确未登录 → login_required')
  check(st1.drafts === 1 && st1.sent === 0 && t.publishCalls.length === 1, '草稿落盘且未发')
  check(CW.douyinPending(root).items[0].retryable === true, '待处理标记可在恢复后补答')
  for (let i=0;i<2;i++) {
    const paused=await runCycle(root,t)
    check(paused.reason==='write_auth_paused' && t.publishCalls.length===1,'失效会话不重复发起评论写入')
  }
  // 重登同账号
  cookie(root, 'userA', 'sess2')
  t.publish = null
  const st2 = await runCycle(root, t, { generate: async () => { genCalls++; return { text: '不应生成' } } })
  check(st2 && st2.sent === 1 && st2.state === 'ok', '重登后补答 1 条')
  check(genCalls === 1, '补答复用原草稿不重复调用模型')
  const st3 = await runCycle(root, t)
  check(st3 && st3.sent === 0 && t.publishCalls.length === 2, '再下一轮零重发')
}

// [12] 重载与并发：同一评论并发任务只发一次
{
  console.log('[12] 并发任务共用预留/回执')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10011')])
  let genCalls = 0
  const gen = async () => { genCalls++; await new Promise((r) => setTimeout(r, 30)); return { text: '并发草稿' } }
  const cfg = { enabled: true, douyinPatrol: { enabled: true, auto: true, autoAck: true, via: 'local', maxNew: 3 } }
  const cw = { ...CW, douyinPatrol: (r, o) => CW.douyinPatrol(r, { ...o, generate: gen }) }
  await Promise.all([
    cycle(root, 'douyin', { load: () => cfg, cw, logger: { info() {}, warn() {} } }),
    cycle(root, 'douyin', { load: () => cfg, cw, logger: { info() {}, warn() {} } }),
  ])
  check(t.publishCalls.length === 1, '两个并发巡检只有一个写请求')
  const sentRows = dy.replyList(root, { all: true }).replies.filter((x) => x.status === 'sent')
  check(sentRows.length === 1 && sentRows[0].receipt, '台账只有一条已发送记录且带确认回执')
}

// [13] 回执未知/缺失：已发未确认不自动重发
{
  console.log('[13] 回执未知/缺失')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10012')])
  t.publish = { json: { status_code: 0, comment: {} } }
  const st1 = await runCycle(root, t)
  check(st1 && st1.state === 'partial' && st1.sent === 0, '缺少 cid → partial，不算已发')
  const p = CW.douyinPending(root).items
  check(p.length === 1 && p[0].retryable === false, '缺回执草稿留待核对，不标记自动重发')
  const st2 = await runCycle(root, t)
  check(st2.sent === 0 && t.publishCalls.length === 1, '下一轮零重发')
  // 回执落盘失败：已发但写盘失败，暂停且不自动重发
  const root2 = makeRoot(); cookie(root2, 'userA', 'sess1')
  const t2 = resetTransport([row('10013')])
  const block = join(root2, 'data', 'douyin-ops', 'replies.jsonl.' + process.pid + '.tmp')
  let blocked = false
  // 草稿写盘完成后、平台已接收写请求时，用同名目录阻塞"回执写盘"（只影响回执落盘）
  t2.publishHook = () => { try { mkdirSync(block, { recursive: true }); blocked = true } catch {} }
  const st3 = await runCycle(root2, t2)
  check(blocked && st3 && st3.state === 'paused' && st3.reason === 'receipt_save_failed', '回执写盘失败 → paused/receipt_save_failed')
  check(st3.sent === 1 && st3.drafts === 1 && t2.publishCalls.length === 1, '已实际落盘 1 条草稿、已发 1 条但回执失败')
  const st4 = await runCycle(root2, t2)
  check(st4.sent === 0 && t2.publishCalls.length === 1, '回执失败后下一轮零重发')
}

// [14] 无新增评论 / 自评过滤
{
  console.log('[14] 无新增评论与自评过滤')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10014', { self: true }), { ...row(''), comment: { comment: { cid: '', text: 'x', aweme_id: '1234567890123456789', user: { nickname: 'u' } } } }])
  const st = await runCycle(root, t)
  check(st && st.state === 'ok' && st.sent === 0 && st.drafts === 0, '自评/无有效 cid 不生成草稿不发送')
  check(t.publishCalls.length === 0 && st.errors === 0, '无写请求、无错误')
}

// [15] 手动与定时任务并发 + 账号更新后旧任务迟到不覆盖新状态
{
  console.log('[15] 手动/定时并发与账号更新代次')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10015')])
  const gen = async () => { await new Promise((r) => setTimeout(r, 25)); return { text: '并发手动草稿' } }
  const cfg = { enabled: true, douyinPatrol: { enabled: true, auto: true, autoAck: true, via: 'local', maxNew: 3 } }
  const cw = { ...CW, douyinPatrol: (r, o) => CW.douyinPatrol(r, { ...o, generate: gen }) }
  await Promise.all([
    CW.douyinPatrol(root, { auto: false, api: dy, generate: gen }),
    cycle(root, 'douyin', { load: () => cfg, cw, logger: { info() {}, warn() {} } }),
  ])
  const reps = dy.replyList(root, { all: true }).replies
  check(reps.length === 1 && reps[0].status === 'pending' || reps.length === 1 && reps[0].status === 'sent', '手动与定时并发只产生一条草稿/发送记录')
  check(t.publishCalls.length <= 1, '并发任务共享预留与回执，写请求不超过 1 次')
  check(CW.douyinPending(root).items.length <= 1, '待处理队列无重复草稿')

  // 账号更新后旧周期迟到：不得覆盖新状态文件
  const root2 = makeRoot(); cookie(root2, 'userA', 'sess1')
  const t2 = resetTransport([row('10016')])
  let releaseGen
  const gate = new Promise((r) => { releaseGen = r })
  const cfg2 = { enabled: true, douyinPatrol: { enabled: true, auto: true, autoAck: true, via: 'local', maxNew: 3 } }
  const cw2 = { ...CW, douyinPatrol: (r, o) => CW.douyinPatrol(r, { ...o, generate: async () => { await gate; return { text: '旧周期草稿' } } }) }
  const pCycle = cycle(root2, 'douyin', { load: () => cfg2, cw: cw2, logger: { info() {}, warn() {} } })
  await new Promise((r) => setTimeout(r, 20))
  CW.bumpAuthGeneration(root2)
  releaseGen()
  const oldStatus = await pCycle
  const fs = await import('node:fs')
  check(oldStatus === undefined && !fs.existsSync(join(root2, 'data', 'comment-watch', 'douyin.json')), '授权代次更新后旧周期结果被丢弃，不覆盖新状态')
  void t2
}

// [16] v40：目标评论已删除/平台拒绝——留草稿待核对，不自动重发
{
  console.log('[16] 目标评论已删除（平台拒绝）')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10017')])
  t.publish = { json: { status_code: 2021, status_msg: '评论不存在或已删除' } }
  const st1 = await runCycle(root, t)
  check(t.publishCalls.length === 1 && st1 && st1.drafts === 1 && st1.sent === 0, '只尝试一次写请求，已落草稿不算已发')
  check(st1 && st1.state === 'paused' && st1.reason === 'platform_error', '已删除按平台拒绝暂停，不误报登录失效')
  const p = CW.douyinPending(root).items
  check(p.length === 1 && p[0].retryable === false, '草稿留待人工核对，不标记自动重发')
  const st2 = await runCycle(root, t)
  check(st2.sent === 0 && t.publishCalls.length === 1, '下一轮零重发')
}

// [17] v40：旧草稿（无账号身份依据）不得自动转为发送；下一轮仍不重发
{
  console.log('[17] 旧草稿不自动发送')
  const root = makeRoot(); cookie(root, 'userA', 'sess1')
  const t = resetTransport([row('10018')])
  const old = dy.replyDraft(root, { awemeId: '1234567890123456789', cid: '10018', nickname: '网友18', comment: '评论-10018', text: '旧草稿内容' })
  check(old.ok && old.id, '夹具：已存在旧 pending 草稿（缺少 accountKey）')
  const st1 = await runCycle(root, t)
  check(t.publishCalls.length === 0 && st1.sent === 0, '旧草稿对应评论不会再生成/发送')
  const p1 = CW.douyinPending(root).items
  check(p1.length === 1 && p1[0].retryable === false && p1[0].hasAccountBasis === false, '旧草稿保持待人工核对，无账号依据')
  // 即使旧草稿被错误标记为 retryLogin，缺少账号身份依据也不能自动发出
  dy.replyUpdate(root, { id: old.id, retryLogin: true, retryReason: 'credential_refresh' })
  const st2 = await runCycle(root, t)
  check(t.publishCalls.length === 0 && st2.sent === 0 && st2.state === 'paused' && st2.reason === 'identity_unknown', '旧草稿缺身份依据 → identity_unknown，不发送')
  const st3 = await runCycle(root, t)
  check(t.publishCalls.length === 0 && st3.sent === 0, '后续轮次仍零重发')
}

// [18] v43：楼中楼通知的 parent_id 是楼根，不能拿新回复 cid 当 reply_id 挂错层
{
  console.log('[18] 楼中楼与顶层回复目标')
  const nestedRoot = makeRoot(); cookie(nestedRoot, 'userA', 'sess-nested')
  const nested = resetTransport([row('10019', { parentId: '10010' })])
  const nestedStatus = await runCycle(nestedRoot, nested)
  check(nestedStatus.sent === 1 && nested.publishCalls.length === 1, '楼中楼通知发一次并取得回执')
  const nb = new URLSearchParams(nested.publishCalls[0]?.body || '')
  check(nb.get('reply_id') === '10010' && nb.get('reply_to_reply_id') === '10019', '楼中楼：reply_id=楼根 parent_id，reply_to_reply_id=真正被回复的 cid')
  const savedNested = dy.replyList(nestedRoot, { all: true }).replies.find((d) => d.cid === '10019')
  check(savedNested?.rootId === '10010' && savedNested?.replyToReplyId === '10019' && savedNested?.receipt === '7000000000000000001', '草稿保留楼根/目标且 sent 只凭平台 cid 回执')
  const rootOnly = makeRoot(); cookie(rootOnly, 'userA', 'sess-root')
  const top = resetTransport([row('10020')])
  await runCycle(rootOnly, top)
  const tb = new URLSearchParams(top.publishCalls[0]?.body || '')
  check(tb.get('reply_id') === '10020' && !tb.has('reply_to_reply_id'), '顶层评论仍只传 reply_id=cid，不误带楼中楼参数')
}

// [19] v43：真实默认入口接入既有 pacing 日配额/最小间隔；拒绝时不调模型也不写第二次
{
  console.log('[19] 评论真实写入节奏器')
  const root = makeRoot(); cookie(root, 'userA', 'sess-paced')
  const t = resetTransport([row('10021'), row('10022')])
  let generated = 0
  const opts = { auto: true, via: 'local', maxNew: 2, generate: async () => { generated++; return { text: '配速回复' } } }
  const first = await CW.douyinPatrol(root, opts)
  check(first.sent === 1 && t.publishCalls.length === 1 && generated === 1, '一轮只实际发一条，其余受最小间隔约束')
  const second = await CW.douyinPatrol(root, opts)
  check(second.sent === 0 && second.paused === true && second.reason === 'rate_limited' && t.publishCalls.length === 1 && generated === 1, '间隔未到不调用模型、不写请求、不落新稿')
  const third = await CW.douyinPatrol(root, opts)
  check(third.sent === 0 && third.reason === 'rate_limited' && t.publishCalls.length === 1, '冷却/间隔仍生效，不会因下一轮定时又马上写')
}

await done()
