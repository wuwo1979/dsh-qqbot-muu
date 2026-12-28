// 人工回复单条评论的离线回归：只用临时目录和假发送器，不碰真实账号或评论。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mod = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const dy = await mod('dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs')
const cw = await mod('dshqqbot/.qqbot-extensions/lib/comment-watch.mjs')
const root = mkdtempSync(join(tmpdir(), 'qqbot-dy-reply-once-'))
const awemeId = '7723985337902435610'
const calls = []
let next = null
let delay = 0
const api = {
  loadCookie: () => ({ raw: 'fixture-only-never-sent' }),
  accountIdentityOf: () => ({ known: true, key: 'fixture-account-key', tag: 'fixture-tag' }),
  replyList: dy.replyList,
  replyDraft: dy.replyDraft,
  replyUpdate: dy.replyUpdate,
  publishComment: async (r, args) => { calls.push({ r, args }); if (delay) await new Promise((done) => setTimeout(done, delay)); return typeof next === 'function' ? next(args) : next },
}
const send = (extra = {}) => cw.replyDouyinOnce(root, { awemeId, text: '谢谢来冒泡，本鲸记住啦', replyId: '10001', api, ...extra })
try {
  next = { ok: false, reason: 'missing_credential', wroteRequest: false, error: 'fixture no credential' }
  let r = await send({ replyId: '' })
  assert.equal(r.ok, false); assert.equal(r.code, 'reply_target_required'); assert.equal(calls.length, 0)
  r = await send({ text: '  ' })
  assert.equal(r.code, 'invalid_input'); assert.equal(calls.length, 0)

  r = await send()
  assert.equal(r.ok, false); assert.equal(r.code, 'missing_credential'); assert.equal(r.retainedReservation, undefined); assert.equal(calls.length, 1)
  assert.equal(dy.replyList(root, { all: true }).replies[0].status, 'unwritten')
  next = { ok: true, cid: '7000000000000000001', signer: 'ticket_guard_v2' }
  r = await send()
  assert.equal(r.ok, true); assert.equal(r.confirmed, true); assert.equal(r.cid, '7000000000000000001'); assert.equal(r.receiptSaved, true); assert.equal(calls.length, 2)
  assert.equal(calls[1].args.replyId, '10001')
  r = await send({ text: '重试时换了文案' })
  assert.equal(r.ok, true); assert.equal(r.alreadySent, true); assert.equal(r.cid, '7000000000000000001'); assert.equal(calls.length, 2, '已有回执的目标不能再发')

  next = async () => ({ ok: true, cid: '7000000000000000002' }); delay = 40
  const [a, b] = await Promise.all([send({ replyId: '10002', text: '并发一' }), send({ replyId: '10002', text: '并发二' })])
  assert.equal([a, b].filter((x) => x.ok && x.idempotent !== true).length, 1)
  assert.equal([a, b].filter((x) => x.ok && x.idempotent === true).length, 1)
  assert.equal(calls.length, 3, '并发人工回复共用锁，同目标只发一次')
  delay = 0

  next = { ok: false, reason: 'result_unknown', wroteRequest: true, error: 'fixture timeout' }
  r = await send({ replyId: '10003', text: '结果未知' })
  assert.equal(r.ok, false); assert.equal(r.code, 'result_unknown'); assert.equal(r.retainedReservation, true); assert.equal(calls.length, 4)
  r = await send({ replyId: '10003', text: '未知不能重发' })
  assert.equal(r.ok, false); assert.equal(r.code, 'reply_already_reserved'); assert.equal(calls.length, 4)
  assert.equal(dy.replyList(root, { all: true }).replies.find((x) => x.cid === '10003').status, 'pending')

  next = { ok: true, cid: '7000000000000000004' }
  r = await send({ replyId: '10004', replyToReplyId: '100040', text: '楼中楼也保留父目标' })
  assert.equal(r.ok, true); assert.equal(calls.at(-1).args.replyId, '10004'); assert.equal(calls.at(-1).args.replyToReplyId, '100040')
  assert.equal(dy.replyList(root, { all: true }).replies.find((x) => x.cid === '10004').replyToReplyId, '100040')
  next = { ok: true, cid: '7000000000000000006' }
  const queued = dy.replyDraft(root, { awemeId, cid: '10006', rootId: '10006', replyToReplyId: '100060', text: '人工审过的楼中楼', nickname: '人工回复', accountKey: 'fixture-account-key', accountTag: 'fixture-tag', source: 'manual-queue' })
  const beforeQueued = calls.length
  r = await send({ replyId: '10006', text: '人工审过的楼中楼', draftId: queued.id })
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.replyTo, '10006'); assert.equal(r.replyToReplyId, '100060'); assert.equal(calls.length, beforeQueued + 1)
  assert.equal(calls.at(-1).args.replyId, '10006'); assert.equal(calls.at(-1).args.replyToReplyId, '100060')
  r = await send({ replyId: '10006', text: '人工审过的楼中楼', draftId: queued.id })
  assert.equal(r.ok, true); assert.equal(r.alreadySent, true); assert.equal(calls.length, beforeQueued + 1)
  const another = dy.replyDraft(root, { awemeId, cid: '10007', rootId: '10007', text: '切号保护', accountKey: 'fixture-account-key', source: 'manual-queue' })
  const switched = { ...api, accountIdentityOf: () => ({ known: true, key: 'other-account-key', tag: 'other' }) }
  r = await send({ replyId: '10007', text: '切号保护', draftId: another.id, api: switched })
  assert.equal(r.ok, false); assert.equal(r.code, 'draft_account_mismatch'); assert.equal(calls.length, beforeQueued + 1)
  const automatic = dy.replyDraft(root, { awemeId, cid: '10008', rootId: '', text: '自动草稿', accountKey: 'fixture-account-key', source: 'auto' })
  r = await send({ replyId: '10008', text: '自动草稿', draftId: automatic.id })
  assert.equal(r.ok, false); assert.equal(r.code, 'draft_source_not_manual'); assert.equal(calls.length, beforeQueued + 1)
  next = { ok: false, reason: 'result_unknown', wroteRequest: true, error: 'fixture queue timeout' }
  const uncertain = dy.replyDraft(root, { awemeId, cid: '10009', rootId: '10009', text: '审核后结果未知', accountKey: 'fixture-account-key', source: 'manual-queue' })
  r = await send({ replyId: '10009', text: '审核后结果未知', draftId: uncertain.id })
  assert.equal(r.ok, false); assert.equal(r.retainedReservation, true); assert.equal(calls.length, beforeQueued + 2)
  r = await send({ replyId: '10009', text: '审核后结果未知', draftId: uncertain.id })
  assert.equal(r.ok, false); assert.equal(r.code, 'reply_already_reserved'); assert.equal(calls.length, beforeQueued + 2, '队列发送结果未知后再次点审批也不能重发')
  next = { ok: true, cid: '7000000000000000007' }
  let generated = 0
  const listing = {
    parseVideoLink: dy.parseVideoLink,
    commentList: async () => ({ ok: true, total: 3, comments: [
      { cid: '10001', text: '已回过', nickname: '甲', replies: 1 },
      { cid: '10002', text: '并发目标', nickname: '乙', replies: 1 },
      { cid: '10005', text: '新评论', nickname: '丙', replies: 0 },
    ] }),
    replyList: dy.replyList, replyDraft: dy.replyDraft,
    videoDetail: async () => ({ ok: true, title: 'fixture' }),
  }
  const generate = async () => { generated++; return { text: '只生成一次的新草稿' } }
  const d1 = await cw.douyinCheck(root, { url: awemeId, api: listing, generate })
  assert.equal(d1.ok, true); assert.equal(d1.drafted, 1); assert.equal(generated, 1)
  const d2 = await cw.douyinCheck(root, { url: awemeId, api: listing, generate })
  assert.equal(d2.ok, true); assert.equal(d2.drafted, 0); assert.equal(generated, 1, '已回复或已有回执占位的评论不能重新起草')
  const fresh = dy.replyList(root, { all: true }).replies.find((x) => x.cid === '10005')
  assert.ok(fresh?.key.endsWith('|cid:10005'), '新草稿必须带目标 cid')
  const draftOnly = await cw.douyinGenOne(root, { awemeId, cid: '10010', user: '丁', comment: '只起草', generate: async () => ({ text: '收件箱文案' }) })
  assert.equal(draftOnly.ok, true); assert.ok(dy.replyList(root, { all: true }).replies.find((x) => x.id === draftOnly.draftId)?.key.endsWith('|cid:10010'))
  const noCid = await cw.douyinGenOne(root, { awemeId, user: '丁', comment: '只起草', generate: async () => { throw Error('缺 cid 不应调用生成器') } })
  assert.equal(noCid.ok, false); assert.equal(noCid.code, 'reply_target_required')
  console.log('PASS douyin reply once: target required, safe retry, receipt idempotency, concurrent single send, unknown retained, nested target, read drafts once')
} finally {
  rmSync(root, { recursive: true, force: true })
}
