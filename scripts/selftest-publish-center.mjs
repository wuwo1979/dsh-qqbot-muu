// v24 双平台投稿中心隔离回归：不发真实请求、不打开浏览器、不写生产数据。
// 夹具覆盖：正确账号已有稿、草稿续传、同名错片、账号不符、登录失效、控件/写入失败、
// 封面检测中/上传未完成/人工确认、审核中/驳回、提交响应丢失、并发重复、重启恢复、旧稿迁移。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const modUrl = (rel) => pathToFileURL(join(ROOT, rel)).href
const PC = await import(modUrl('dshqqbot/.qqbot-extensions/lib/publish-center.mjs'))
const Ops = await import(modUrl('dshqqbot/.qqbot-extensions/lib/bili-ops.mjs'))
const Tool = await import(modUrl('dshqqbot/.qqbot-extensions/tools/publish_center.mjs'))
const { prepareDraft, authorizeSubmit, submitTask, queryTask, resumeTask, inspectCenter, migrateLegacyBili, centerPaths, withLock } = PC

const TMP = mkdtempSync(join(tmpdir(), 'qqbot-publish-v24-'))
let passed = 0
const failures = []
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name) } catch (e) { failures.push({ name, error: e }); console.error('  ✗ ' + name + '：' + (e?.stack || e)) }
}
const clean = (s) => String(s || '').replace(/\s+/g, ' ')

function fakeAdapter(platform, st) {
  const acceptedId = platform === 'douyin' ? '7390000000000000001' : 'BV1TEST23457'
  return {
    id: platform, capabilities: { submit: platform === 'douyin' ? { auto: 'configurable', modes: PC.PUBLISH_MODES } : { auto: st.auto !== false } },
    async account() { if (st.accountError) return st.accountError; return { ok: true, accountId: String(st.accountId), displayName: 'fixture' } },
    async prepareDraft() {
      const q = st.prepareQueue && st.prepareQueue.length ? st.prepareQueue.shift() : null
      if (q) return q
      return st.prepareResult || { ok: true, draftId: platform + '-draft-fixture', phase: st.auto === false ? 'awaiting_operator_confirmation' : 'prepared', draftState: st.draftState || null }
    },
    async upload() {
      st.uploadCalls++
      if (st.uploadDelay) await new Promise((r) => setTimeout(r, st.uploadDelay))
      const q = st.uploadQueue && st.uploadQueue.length ? st.uploadQueue.shift() : null
      if (q) return q
      return { ok: true, artifact: { token: `uploaded-fixture-${st.uploadCalls}`, coverUrl: 'https://fixture.invalid/cover' } }
    },
    async submit() {
      st.submitCalls++
      if (st.submitDelay) await new Promise((r) => setTimeout(r, st.submitDelay))
      const q = st.submitQueue && st.submitQueue.length ? st.submitQueue.shift() : null
      if (st.submitThrow) throw Object.assign(new Error('socket reset after request'), { code: 'ECONNRESET' })
      if (q) return q
      return { outcome: 'accepted', platformId: acceptedId, url: 'https://fixture.invalid/' + acceptedId, reviewStatus: 'submitted', submittedAt: 100, evidence: { source: 'fixture-submit', at: 100 } }
    },
    async query() {
      st.queryCalls++
      if (typeof st.queryResult === 'function') return st.queryResult(st)
      return st.queryResult || { ok: true, status: 'not_found', reviewStatus: 'not_submitted', evidence: { source: 'fixture-query' } }
    },
  }
}

function fixture(name, { accountId = '10001', douyinAccountId = '20002', platform = 'bili' } = {}) {
  const dir = join(TMP, name); const root = join(dir, 'data-root'); const assets = join(dir, 'episode')
  mkdirSync(root, { recursive: true }); mkdirSync(assets, { recursive: true })
  const file = join(assets, 'final.mp4'); const cover = join(assets, 'shot-01.png')
  writeFileSync(file, 'master-v1-' + name); writeFileSync(cover, 'cover-v1-' + name)
  const bili = { accountId, submitCalls: 0, uploadCalls: 0, queryCalls: 0, auto: true }
  const douyin = { accountId: douyinAccountId, submitCalls: 0, uploadCalls: 0, queryCalls: 0, auto: false }
  const adapters = { bili: fakeAdapter('bili', bili), douyin: fakeAdapter('douyin', douyin) }
  const probe = async () => ({ ok: true, durationSec: 61.13, size: statSync(file).size, width: 1280, height: 720, fps: 30, hasAudio: true, hasVideo: true, format: 'mov,mp4', streamCount: 2 })
  const deps = { adapters, probe, hashFile: async (p) => PC.sha256File(p) }
  const args = (over = {}) => ({ dataRoot: root, platform: 'bili', file, cover, title: '小肥鱼 0.1.37 冒泡了：陪伴不止一种样子', desc: '咕噜噜——冒泡啦！\n这次改了不少。\n陪伴不止一种样子。', tags: ['小蓝', '小肥鱼', 'DSH', '鲸鱼娘', '更新'], expectedAccountId: accountId, auth: { actorOpenid: 'owner-1', owners: ['owner-1'], isOwner: true, botId: 'bot-a' }, ...over })
  const ownerAuth = { actorOpenid: 'owner-1', owners: ['owner-1'], isOwner: true, botId: 'bot-a' }
  return { dir, root, assets, file, cover, bili, douyin, adapters, deps, args, ownerAuth, probe }
}

async function preparedReady(fx, over = {}) {
  const p = await prepareDraft(fx.args(over), fx.deps); assert.equal(p.ok, true, p.error || p.code); assert.ok(p.task)
  const a = await authorizeSubmit({ dataRoot: fx.root, taskId: p.task.id, confirm: true, summaryHash: p.task.copyHash, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true, a.error || a.code)
  return { p, id: p.task.id, authRef: a.authorizationRef }
}

try {
  console.log('\n=== v24 publish-center 隔离回归 ===')

  await t('正确账号准备唯一清单，检查输出脱敏且不漏原始账号', async () => {
    const fx = fixture('prepare-basic'); const r = await prepareDraft(fx.args(), fx.deps)
    assert.equal(r.ok, true, r.error); assert.equal(r.task.phase, 'prepared'); assert.match(r.task.id, /^pub_[a-f0-9]{16}$/)
    const ins = inspectCenter({ dataRoot: fx.root }); assert.equal(ins.count, 1); assert.equal(ins.manifests.length, 1)
    assert.ok(!JSON.stringify(ins).includes(fx.bili.accountId), '只读检查不能泄漏原始账号 ID')
    assert.ok(ins.tasks[0].accountMasked.includes('***'))
    const m = JSON.parse(readFileSync(join(centerPaths(fx.root).manifests, ins.manifests[0].masterHash + '.json'), 'utf8'))
    assert.equal(m.probe.durationSec, 61.13); assert.equal(m.schema, 'qqbot.publish-manifest.v1'); assert.equal(m.copyRevisions.length, 1)
    assert.equal(fx.bili.submitCalls + fx.douyin.submitCalls, 0)
    assert.ok(statSync(join(centerPaths(fx.root).manifests)).isDirectory())
  })

  await t('换路径同母版不新建；换标题/封面同任务只升文案版本并使旧授权失效', async () => {
    const fx = fixture('idempotency'); const r1 = await prepareDraft(fx.args(), fx.deps); assert.equal(r1.ok, true)
    const a = await authorizeSubmit({ dataRoot: fx.root, taskId: r1.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true)
    const other = join(fx.dir, '另一条路径.mp4'); writeFileSync(other, readFileSync(fx.file))
    const r2 = await prepareDraft(fx.args({ file: other }), fx.deps); assert.equal(r2.ok, true); assert.equal(r2.task.id, r1.task.id); assert.equal(r2.task.copyHash, r1.task.copyHash); assert.equal(r2.task.authorized, true)
    const r3 = await prepareDraft(fx.args({ title: '换了标题' }), fx.deps); assert.equal(r3.ok, true); assert.equal(r3.task.id, r1.task.id); assert.notEqual(r3.task.copyHash, r1.task.copyHash); assert.equal(r3.task.authorized, false); assert.equal(r3.task.phase, 'prepared')
    const s = await submitTask({ dataRoot: fx.root, taskId: r1.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(s.ok, false); assert.equal(fx.bili.submitCalls, 0)
    const otherCover = join(fx.dir, 'cover-new.png'); writeFileSync(otherCover, 'new-cover')
    const r4 = await prepareDraft(fx.args({ cover: otherCover, title: '换了标题' }), fx.deps); assert.equal(r4.ok, true); assert.notEqual(r4.task.copyHash, r3.task.copyHash)
    const ins = inspectCenter({ dataRoot: fx.root }); assert.equal(ins.count, 1)
    const m = JSON.parse(readFileSync(join(centerPaths(fx.root).manifests, ins.manifests[0].masterHash + '.json'), 'utf8')); assert.ok(m.copyRevisions.length >= 3)
    assert.equal(fx.bili.submitCalls, 0)
  })

  await t('同名错片按母版哈希分任务；预期账号不符直接拒绝且零任务', async () => {
    const fx = fixture('same-title-diff-master'); const r1 = await prepareDraft(fx.args(), fx.deps); assert.equal(r1.ok, true)
    const evil = join(fx.assets, '同名但别的片.mp4'); writeFileSync(evil, 'different-video-bytes')
    const r2 = await prepareDraft(fx.args({ file: evil, expectedAccountId: fx.bili.accountId }), fx.deps); assert.equal(r2.ok, true); assert.notEqual(r2.task.id, r1.task.id); assert.notEqual(r2.task.masterHash, r1.task.masterHash)
    assert.equal(inspectCenter({ dataRoot: fx.root }).count, 2)
    const fx2 = fixture('wrong-account-initial'); const bad = await prepareDraft(fx2.args({ expectedAccountId: '99999' }), fx2.deps)
    assert.equal(bad.ok, false); assert.equal(bad.code, 'account_mismatch'); assert.equal(inspectCenter({ dataRoot: fx2.root }).count, 0); assert.equal(fx2.bili.submitCalls + fx2.bili.uploadCalls, 0)
  })

  await t('提交前账号被切换 → account_mismatch，零上传零提交', async () => {
    const fx = fixture('wrong-account-at-submit'); const { id } = await preparedReady(fx)
    fx.bili.accountId = '88888'
    const r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps)
    assert.equal(r.ok, false); assert.equal(r.code, 'account_mismatch'); assert.equal(fx.bili.uploadCalls, 0); assert.equal(fx.bili.submitCalls, 0)
  })

  await t('B站授权提交一次；重复 submit 幂等；审核中不得报公开；公开回读后 publicVerified=true', async () => {
    const fx = fixture('submit-once'); const { id } = await preparedReady(fx)
    const r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps)
    assert.equal(r.ok, true, r.error); assert.equal(r.accepted, true); assert.equal(r.task.phase, 'submitted'); assert.equal(r.publicVerified, false)
    assert.equal(fx.bili.uploadCalls, 1); assert.equal(fx.bili.submitCalls, 1)
    assert.ok(!/已公开|发好了/.test(clean(r.msg)), '中间态不能报已公开：' + r.msg)
    const again = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(again.ok, true); assert.equal(again.alreadySubmitted, true); assert.equal(fx.bili.submitCalls, 1)
    fx.bili.queryResult = { ok: true, status: 'reviewing', reviewStatus: '审核中', publicVerified: false, evidence: { source: 'fixture-review' } }
    let q = await queryTask({ dataRoot: fx.root, taskId: id }, fx.deps); assert.equal(q.ok, true); assert.equal(q.task.phase, 'reviewing'); assert.equal(q.publicVerified, false); assert.ok(!/已公开|发好了/.test(clean(q.msg)))
    fx.bili.queryResult = { ok: true, status: 'public', reviewStatus: '开放浏览', publicVerified: true, platformId: 'BV1TEST23457', url: 'https://www.bilibili.com/video/BV1TEST23457', evidence: { source: 'fixture-public' } }
    q = await queryTask({ dataRoot: fx.root, taskId: id }, fx.deps); assert.equal(q.task.phase, 'public'); assert.equal(q.publicVerified, true)
    const again2 = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(fx.bili.submitCalls, 1); assert.equal(again2.ok, true)
    const ins = inspectCenter({ dataRoot: fx.root }); assert.equal(ins.manifests.length, 1)
  })

  await t('未授权/普通聊天/错摘要/错机器人/过期/母版被改：全部零提交', async () => {
    const fx = fixture('auth-denials'); const p = await prepareDraft(fx.args(), fx.deps); const id = p.task.id
    let r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, false); assert.equal(fx.bili.submitCalls, 0)
    const stranger = { actorOpenid: 'stranger', owners: ['owner-1'], isOwner: false, botId: 'bot-a' }
    r = await authorizeSubmit({ dataRoot: fx.root, taskId: id, confirm: true, auth: stranger }, fx.deps); assert.equal(r.code, 'not_authorized')
    r = await authorizeSubmit({ dataRoot: fx.root, taskId: id, confirm: true, summaryHash: 'not-the-summary', auth: fx.ownerAuth }, fx.deps); assert.equal(r.code, 'summary_mismatch')
    let a = await authorizeSubmit({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true)
    r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: { ...fx.ownerAuth, botId: 'bot-b' } }, fx.deps); assert.equal(r.ok, false); assert.equal(fx.bili.submitCalls, 0)
    r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: false, auth: fx.ownerAuth }, fx.deps); assert.equal(r.code, 'confirmation_required'); assert.equal(fx.bili.submitCalls, 0)
    const tf = join(centerPaths(fx.root).tasks, id + '.json'); const task = JSON.parse(readFileSync(tf, 'utf8')); task.authorization.expiresAt = Date.now() - 1; writeFileSync(tf, JSON.stringify(task))
    r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, false); assert.equal(r.code, 'authorization_expired'); assert.equal(fx.bili.submitCalls, 0)
    a = await authorizeSubmit({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true)
    writeFileSync(fx.file, 'master-was-swapped')
    r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, false); assert.equal(r.code, 'master_changed'); assert.equal(fx.bili.uploadCalls + fx.bili.submitCalls, 0)
  })

  await t('提交响应丢失/适配器抛错 → unknown；重试/并发/重启恢复只查询，提交次数仍 1', async () => {
    const fx = fixture('lost-response'); fx.bili.submitQueue = [{ outcome: 'unknown', error: 'socket reset' }]
    const { id } = await preparedReady(fx)
    let r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, false)
    // resultFor 的 code 优先 extra.code；核心返回 outcome_unknown
    assert.equal(r.task.phase, 'unknown'); assert.equal(fx.bili.submitCalls, 1)
    r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, false); assert.ok(['outcome_unknown', 'unknown'].includes(r.code)); assert.equal(fx.bili.submitCalls, 1)
    fx.bili.queryResult = { ok: true, status: 'not_found', reviewStatus: 'not_found', evidence: { source: 'fixture-not-found' } }
    let q = await resumeTask({ dataRoot: fx.root, taskId: id }, fx.deps); assert.equal(q.task.phase, 'unknown'); assert.equal(q.nextAction, 'query_only'); assert.equal(fx.bili.submitCalls, 1)
    // 模拟重启恢复：重新读模块/重新建依赖对象，状态只来自磁盘。
    const PC2 = await import(modUrl('dshqqbot/.qqbot-extensions/lib/publish-center.mjs') + '?restart=1')
    const r2 = await PC2.submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r2.ok, false); assert.equal(fx.bili.submitCalls, 1)
    const fx2 = fixture('submit-throws'); fx2.bili.submitThrow = true; const rr = await preparedReady(fx2)
    r = await submitTask({ dataRoot: fx2.root, taskId: rr.id, confirm: true, auth: fx2.ownerAuth }, fx2.deps); assert.equal(r.task.phase, 'unknown'); assert.equal(fx2.bili.submitCalls, 1)
    r = await submitTask({ dataRoot: fx2.root, taskId: rr.id, confirm: true, auth: fx2.ownerAuth }, fx2.deps); assert.equal(fx2.bili.submitCalls, 1)
  })

  await t('上传失败尚未提交可恢复；平台明确驳回进入 submit_failed 且此后重试零提交', async () => {
    const fx = fixture('upload-recover'); fx.bili.uploadQueue = [{ ok: false, code: 'upload_failed', error: '第 2 片断线' }]
    const { id } = await preparedReady(fx)
    let r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, false); assert.equal(r.task.phase, 'upload_failed'); assert.equal(fx.bili.uploadCalls, 1); assert.equal(fx.bili.submitCalls, 0)
    r = await submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(r.ok, true); assert.equal(r.task.phase, 'submitted'); assert.equal(fx.bili.uploadCalls, 2); assert.equal(fx.bili.submitCalls, 1)
    const fx2 = fixture('rejected-definite'); fx2.bili.submitQueue = [{ outcome: 'definite_failure', code: 'bili_rejected', error: '标题违规' }]
    const rr = await preparedReady(fx2); r = await submitTask({ dataRoot: fx2.root, taskId: rr.id, confirm: true, auth: fx2.ownerAuth }, fx2.deps); assert.equal(r.ok, false); assert.equal(r.task.phase, 'submit_failed'); assert.equal(fx2.bili.submitCalls, 1)
    r = await submitTask({ dataRoot: fx2.root, taskId: rr.id, confirm: true, auth: fx2.ownerAuth }, fx2.deps); assert.equal(r.ok, false); assert.equal(fx2.bili.submitCalls, 1)
  })

  await t('并发准备只有一个任务；并发授权提交抖音/B站都最多一次终态调用', async () => {
    const fx = fixture('concurrency')
    const ps = await Promise.all(Array.from({ length: 6 }, () => prepareDraft(fx.args(), fx.deps)))
    assert.ok(ps.every((x) => x.ok), JSON.stringify(ps.filter((x) => !x.ok)))
    assert.equal(new Set(ps.map((x) => x.task.id)).size, 1); assert.equal(inspectCenter({ dataRoot: fx.root }).count, 1)
    const id = ps[0].task.id; const a = await authorizeSubmit({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true)
    fx.bili.submitDelay = 180
    const rs = await Promise.all(Array.from({ length: 4 }, () => submitTask({ dataRoot: fx.root, taskId: id, confirm: true, auth: fx.ownerAuth }, fx.deps)))
    assert.equal(fx.bili.submitCalls, 1, '并发提交最多一次')
    assert.equal(rs.filter((x) => x.accepted === true).length, 1)
    assert.equal(inspectCenter({ dataRoot: fx.root, taskId: id }).task.phase, 'submitted')
  })

  await t('抖音默认确认模式：就绪后运营者确认→服务可自动上传/提交一次；公开仍需平台回读', async () => {
    const fx = fixture('douyin-confirm-mode', { platform: 'douyin', accountId: '30003', douyinAccountId: '40004' })
    const r = await prepareDraft(fx.args({ platform: 'douyin', expectedAccountId: fx.douyin.accountId }), fx.deps)
    assert.equal(r.ok, true, r.error); assert.equal(r.task.phase, 'awaiting_operator_confirmation'); assert.equal(r.task.publishMode, 'confirm_after_upload')
    const au = await authorizeSubmit({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(au.ok, true, au.error || au.code); assert.equal(au.task.authorizationRef.length > 0, true)
    const s = await submitTask({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps)
    assert.equal(s.ok, true, s.error || s.code); assert.equal(s.accepted, true); assert.equal(fx.douyin.submitCalls, 1); assert.equal(fx.douyin.uploadCalls, 1); assert.equal(s.publicVerified, false)
    assert.equal(fx.bili.submitCalls, 0, '抖音路径不得触碰 B 站提交'); assert.ok(!/已公开|发好了/.test(clean(s.msg)))
    fx.douyin.queryResult = { ok: true, status: 'public', reviewStatus: 'public', publicVerified: true, platformId: '7390000000000000001', url: 'https://www.douyin.com/video/7390000000000000001', evidence: { source: 'fixture-public-douyin' } }
    const q = await queryTask({ dataRoot: fx.root, taskId: r.task.id }, fx.deps); assert.equal(q.task.phase, 'public'); assert.equal(q.publicVerified, true)
    const api = readFileSync(join(ROOT, 'dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs'), 'utf8')
    assert.ok(api.includes('diagnose:') && api.includes('prepare:') && api.includes('upload:') && api.includes('submit:') && api.includes('query:'))
    assert.ok(/modes:\s*\[\s*'draft_only'/.test(api) && !/auto:\s*false,\s*operatorFinal:\s*true/.test(api), '抖音提交能力应为可配置三模式，不是永久关闭')
  })

  await t('抖音仅草稿模式：运营者配置后只能准备，授权和提交都零调用', async () => {
    const fx = fixture('douyin-draft-only', { platform: 'douyin', accountId: '30003', douyinAccountId: '40004' })
    let m = await PC.setPublishMode({ dataRoot: fx.root, platform: 'douyin', mode: 'draft_only', auth: fx.ownerAuth }, fx.deps); assert.equal(m.ok, true, m.error)
    const r = await prepareDraft(fx.args({ platform: 'douyin', expectedAccountId: fx.douyin.accountId }), fx.deps); assert.equal(r.ok, true, r.error); assert.equal(r.task.phase, 'prepared'); assert.equal(r.task.publishMode, 'draft_only')
    let a = await authorizeSubmit({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, false); assert.equal(a.code, 'mode_draft_only')
    let s = await submitTask({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(s.ok, false); assert.equal(s.code, 'mode_draft_only'); assert.equal(s.zeroSubmit, true)
    assert.equal(fx.douyin.uploadCalls + fx.douyin.submitCalls, 0)
    m = await PC.setPublishMode({ dataRoot: fx.root, platform: 'douyin', mode: 'not-a-mode', auth: fx.ownerAuth }, fx.deps); assert.equal(m.code, 'invalid_publish_mode')
  })

  await t('抖音自动授权模式：可提前授权；确认模式未就绪前不可授权；普通成员不能切模式', async () => {
    const fx = fixture('douyin-auto-mode', { platform: 'douyin', accountId: '30003', douyinAccountId: '40004' }); fx.douyin.auto = true
    let r = await prepareDraft(fx.args({ platform: 'douyin', expectedAccountId: fx.douyin.accountId }), fx.deps); assert.equal(r.ok, true, r.error); assert.equal(r.task.phase, 'prepared')
    let a = await authorizeSubmit({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, false); assert.equal(a.code, 'awaiting_upload_before_confirmation'); assert.equal(fx.douyin.submitCalls, 0)
    let m = await PC.setPublishMode({ dataRoot: fx.root, platform: 'douyin', mode: 'auto_after_authorization', auth: { actorOpenid: 'stranger', owners: ['owner-1'], isOwner: false, botId: 'bot-a' } }, fx.deps); assert.equal(m.code, 'not_authorized')
    m = await PC.setPublishMode({ dataRoot: fx.root, platform: 'douyin', mode: 'auto_after_authorization', auth: fx.ownerAuth }, fx.deps); assert.equal(m.ok, true, m.error); assert.equal(m.mode, 'auto_after_authorization')
    a = await authorizeSubmit({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true, a.error || a.code)
    let s = await submitTask({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(s.ok, true, s.error || s.code); assert.equal(fx.douyin.submitCalls, 1); assert.equal(fx.douyin.uploadCalls, 1); assert.equal(s.task.publicVerified, false)
  })

  await t('抖音点击前断线可重新授权，点击后断线只能核对回执', async () => {
    const fx=fixture('dy-preclick',{douyinAccountId:'40004'})
    fx.douyin.auto=true
    await PC.setPublishMode({dataRoot:fx.root,platform:'douyin',mode:'auto_after_authorization',auth:fx.ownerAuth},fx.deps)
    const r=await prepareDraft(fx.args({platform:'douyin',expectedAccountId:fx.douyin.accountId}),fx.deps)
    const args={dataRoot:fx.root,taskId:r.task.id,confirm:true,auth:fx.ownerAuth}
    assert.equal((await queryTask({...args,platform:'bili'},fx.deps)).code,'platform_mismatch')
    fx.douyin.submitQueue=[{outcome:'definite_failure',beforeClick:true,code:'browser_unreachable'},{outcome:'unknown',code:'network'}]
    assert.ok((await authorizeSubmit(args,fx.deps)).ok)
    const first=await submitTask(args,fx.deps)
    assert.equal(first.zeroSubmit,true)
    assert.equal(first.task.submitAttempted,false)
    assert.equal(first.task.submitAttempts,0)
    assert.ok((await authorizeSubmit(args,fx.deps)).ok)
    const second=await submitTask(args,fx.deps)
    assert.equal(second.task.phase,'unknown')
    fx.douyin.queryResult={ok:false,code:'browser_unreachable',error:'offline'}
    const failed=await PC.resumeTask(args,fx.deps)
    assert.equal(failed.recovered,false)
    assert.equal(failed.nextAction,'query_only')
    assert.equal(failed.task.lastQueryError.code,'browser_unreachable')
    assert.equal(failed.task.lastError.code,'network')
    fx.douyin.queryResult={ok:true,status:'draft'}
    assert.equal((await queryTask(args,fx.deps)).task.phase,'unknown')
    assert.equal((await submitTask(args,fx.deps)).zeroSubmit,true)
    assert.equal(fx.douyin.submitCalls,2)
  })

  await t('有效授权经只读 status/resume 不被降级，随后仍可一次提交；过期授权不再显示 authorized', async () => {
    const fx=fixture('dy-auth-not-downgraded',{platform:'douyin',douyinAccountId:'40004'})
    fx.douyin.prepareResult={ok:true,draftId:'douyin-cdp:fixture',phase:'awaiting_operator_confirmation',draftState:{problems:[]}}
    const r=await prepareDraft(fx.args({platform:'douyin',expectedAccountId:fx.douyin.accountId}),fx.deps)
    const a=await authorizeSubmit({dataRoot:fx.root,taskId:r.task.id,confirm:true,auth:fx.ownerAuth},fx.deps)
    assert.equal(a.ok,true,a.error||a.code); assert.equal(a.task.phase,'authorized')
    fx.douyin.queryResult={ok:true,status:'awaiting_operator_confirmation',reviewStatus:'awaiting_operator_confirmation',publicVerified:false,evidence:{source:'fixture-publish-page'}}
    const q=await queryTask({dataRoot:fx.root,taskId:r.task.id},fx.deps)
    assert.equal(q.ok,true); assert.equal(q.task.phase,'authorized','只读观察到 awaiting 不能清掉刚获得的授权')
    assert.equal(q.task.authorized,true)
    const s=await submitTask({dataRoot:fx.root,taskId:r.task.id,confirm:true,auth:fx.ownerAuth},fx.deps)
    assert.equal(s.ok,true,s.error||s.code); assert.equal(fx.douyin.submitCalls,1)
    const tf=join(centerPaths(fx.root).tasks,r.task.id+'.json'); const raw=JSON.parse(readFileSync(tf,'utf8')); raw.authorization.expiresAt=Date.now()-1; writeFileSync(tf,JSON.stringify(raw))
    assert.equal(inspectCenter({dataRoot:fx.root,taskId:r.task.id}).task.authorized,false,'过期授权不能显示为可提交')
  })

  await t('withLock：同进程仍持有的锁超过 staleMs 不可被第二个调用抢走', async () => {
    const fx=fixture('lock-lease-owner'); let releaseFirst; let firstEntered=false
    const first=withLock(fx.root,'same-lease',async()=>{firstEntered=true;await new Promise((done)=>{releaseFirst=done})},{staleMs:50,timeoutMs:1000})
    while(!firstEntered) await new Promise((done)=>setTimeout(done,5))
    await new Promise((done)=>setTimeout(done,80))
    await assert.rejects(withLock(fx.root,'same-lease',async()=>true,{staleMs:50,timeoutMs:120}),{code:'lock_timeout'})
    releaseFirst(); await first
    assert.equal(await withLock(fx.root,'same-lease',async()=>true,{staleMs:50,timeoutMs:500}),true)
  })

  await t('抖音平台本人验证：真实点击后需扫码/短信/刷脸→保存待验证且绝不重提；回读真实 ID 后进入审核', async () => {
    const fx = fixture('douyin-verification', { platform: 'douyin', accountId: '30003', douyinAccountId: '40004' }); fx.douyin.auto = true
    await PC.setPublishMode({ dataRoot: fx.root, platform: 'douyin', mode: 'auto_after_authorization', auth: fx.ownerAuth }, fx.deps)
    const r = await prepareDraft(fx.args({ platform: 'douyin', expectedAccountId: fx.douyin.accountId }), fx.deps); assert.equal(r.ok, true)
    const a = await authorizeSubmit({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(a.ok, true, a.error || a.code)
    fx.douyin.submitQueue = [{ outcome: 'verification_required', code: 'platform_verification_required', error: '请扫码完成本人验证', verification: { kind: 'qr' }, evidence: { source: 'fixture-qr' } }]
    let s = await submitTask({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps)
    assert.equal(s.ok, false); assert.equal(s.code, 'platform_verification_required'); assert.equal(s.requiresOperator, true); assert.equal(s.task.phase, 'awaiting_platform_verification'); assert.equal(s.task.verificationRequired, true); assert.equal(fx.douyin.submitCalls, 1)
    s = await submitTask({ dataRoot: fx.root, taskId: r.task.id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(s.ok, false); assert.equal(s.code, 'platform_verification_pending'); assert.equal(s.zeroSubmit, true); assert.equal(fx.douyin.submitCalls, 1)
    fx.douyin.queryResult = { ok: true, status: 'reviewing', reviewStatus: '审核中', publicVerified: false, platformId: '7390000000000000001', url: 'https://www.douyin.com/video/7390000000000000001', evidence: { source: 'fixture-real-work-list' } }
    const q = await queryTask({ dataRoot: fx.root, taskId: r.task.id }, fx.deps); assert.equal(q.ok, true); assert.equal(q.task.phase, 'reviewing'); assert.equal(q.task.platformId, '7390000000000000001'); assert.equal(q.publicVerified, false); assert.equal(fx.douyin.submitCalls, 1)
  })

  await t('抖音适配器纯逻辑：未确认封面必阻断；已选封面证据只放行封面预览告警；缺帧不偷换；验证类型与状态映射', async () => {
    const D = await import(modUrl('dshqqbot/.qqbot-extensions/lib/publish-douyin.mjs'))
    assert.equal(typeof D.preflightSubmit, 'function'); assert.equal(typeof D.submit, 'function')
    const coverProblems = ['cover_failed', 'title_mismatch', 'cover_not_saved', 'upload_or_transcode_pending', 'cover_detecting']
    assert.deepEqual(D.blockingProblems(coverProblems), coverProblems, '没有已选封面证据，任何封面问题都不能静默放行')
    assert.deepEqual(D.blockingProblems(coverProblems, { saved: false }), coverProblems)
    assert.deepEqual(D.blockingProblems(coverProblems, { method: 'video_frame', saved: true, verified: false, uiClosed: true }), coverProblems, '弹窗关闭/只点完成不是封面保存证据')
    assert.deepEqual(D.blockingProblems(coverProblems, { method: 'video_frame', saved: true, verified: true }), ['title_mismatch', 'upload_or_transcode_pending'])
    const boundEvidence = { method: 'custom', saved: true, verified: true, copyHash: 'copy-a', coverHash: 'cover-a', targetId: 'tab-a', draftId: 'douyin-cdp:tab-a' }
    const gateBinding = { copyHash: 'copy-a', coverHash: 'cover-a', targetId: 'tab-a', draftId: 'douyin-cdp:tab-a' }
    assert.ok(!D.blockingProblems(coverProblems, boundEvidence, gateBinding).includes('cover_not_saved'))
    for (const changed of [{ ...gateBinding, copyHash: 'copy-b' }, { ...gateBinding, coverHash: 'cover-b' }, { ...gateBinding, targetId: 'tab-b' }, { ...gateBinding, draftId: 'douyin-cdp:tab-b' }]) {
      assert.ok(D.blockingProblems(coverProblems, boundEvidence, changed).includes('cover_not_saved'), '旧版本/旧标签的封面证据不能放行：' + JSON.stringify(changed))
    }
    assert.equal(D.chooseVideoFrame([{ i: 0 }, { i: 1 }], 1).chosen.i, 1)
    assert.equal(D.chooseVideoFrame([{ i: 0 }, { i: 1 }], 9).code, 'video_frame_not_found', '请求帧缺失时不能偷偷选别的帧')
    assert.equal(D.chooseVideoFrame([{ i: 0 }, { i: 1 }], -1).code, 'invalid_frame_index')
    assert.equal(D.isUnownedPublishPage({ pageKind:'publish' }, {}, { uploadVideo:true }), true, '新任务无 draftId 不能接管别人的编辑页')
    assert.equal(D.isUnownedPublishPage({ pageKind:'publish' }, { draftId:'douyin-cdp:mine' }, { uploadVideo:true }), false)
    assert.equal(D.isUnownedPublishPage({ pageKind:'publish' }, { submitIntent:{token:'once'} }, { uploadVideo:true }), false)
    assert.equal(D.verificationKind('为确保是本人操作抖音账号，请输入当前手机号收到的短信验证码'), 'sms')
    assert.equal(D.verificationKind('身份验证 为保障账号安全，请使用「抖音 APP」扫码验证，以确保为本人操作'), 'qr')
    const task = { createdAt: 1798291350870, copy: { title: '小肥鱼 0.1.37 冒泡了：陪伴不止一种样子' } }
    assert.equal(D.resolvePlatformWork(task, { aweme_list: [{ aweme_id: '1', item_title: '别稿', create_time: 1798293258 }] }), null)
    const item = { aweme_id: '7723610673397189924', item_title: task.copy.title, create_time: 1798293258, duration: 61152, status_value: 102, status: { is_private: false, self_see: false, reviewed: false, in_reviewing: false }, video: { cover: { uri: 'tos-cn-i-dy/frame' } } }
    const other={...item,aweme_id:'7723610673397189925',create_time:item.create_time+1}
    const bound={...task,platformId:item.aweme_id}
    assert.equal(D.resolvePlatformWork(bound,{aweme_list:[other]}),null)
    assert.equal(D.resolvePlatformWork(bound,{aweme_list:[other,item]}).platformId,item.aweme_id)
    assert.equal(D.resolvePlatformWork(task,{aweme_list:[other,item]}).code,'work_ambiguous')
    let w = D.resolvePlatformWork(task, { aweme_list: [item] }, '小肥鱼 0.1.37 冒泡了：陪伴不止一种样子 审核中')
    assert.equal(w.status, 'reviewing'); assert.equal(w.publicVerified, false); assert.equal(w.platformId, item.aweme_id); assert.equal(w.reviewStatus, '审核中'); assert.equal(w.durationSec, 61.152)
    w = D.resolvePlatformWork(task, { aweme_list: [item] }, '已发布')
    assert.equal(w.status, 'public'); assert.equal(w.publicVerified, true)
    assert.equal(D.resolvePlatformWork(task, { aweme_list: [{ ...item, status_value: 102 }] }, '审核不通过').status, 'rejected')
  })

  await t('抖音回执回读不覆盖已保存的封面/文案证据；模型也能看到 adapterData.coverEvidence', async () => {
    const fx = fixture('dy-evidence-preserve', { platform: 'douyin', douyinAccountId: '40004' })
    const evidence = { method: 'video_frame', saved: false, uiClosed: true, frameIndex: 1, verified: false, warning: 'frame_selected_but_private_cover_preview_pending', at: 123 }
    fx.douyin.prepareResult = {
      ok: true, draftId: 'douyin-cdp:fixture-draft', phase: 'awaiting_operator_confirmation',
      draftState: { problems: ['cover_not_saved', 'cover_detecting'], coverEvidence: evidence, readyForPublish: true },
      adapterData: { targetId: 'fixture-draft', cdpUrl: 'http://127.0.0.1:7777', coverEvidence: evidence },
    }
    const r = await prepareDraft(fx.args({ platform: 'douyin', expectedAccountId: fx.douyin.accountId }), fx.deps)
    assert.equal(r.ok, true); assert.equal(r.task.phase, 'awaiting_operator_confirmation'); assert.equal(r.task.adapterData.coverEvidence.saved, false)
    fx.douyin.queryResult = { ok: true, status: 'reviewing', reviewStatus: '审核中', publicVerified: false, platformId: '7390000000000000001', url: 'https://fixture.invalid/video', coverUri: 'tos-cn-i-dy/final-cover', evidence: { source: 'fixture-work-list' } }
    const q = await queryTask({ dataRoot: fx.root, taskId: r.task.id }, fx.deps)
    assert.equal(q.ok, true); assert.equal(q.task.phase, 'reviewing'); assert.equal(q.task.adapterData.coverEvidence.uiClosed, true)
    assert.deepEqual(q.task.draftState.problems, ['cover_not_saved', 'cover_detecting'], '管理页回执不能覆盖发布草稿的封面证据')
    assert.equal(q.task.draftState.coverEvidence.method, 'video_frame')
    assert.equal(q.task.coverUri, 'tos-cn-i-dy/final-cover', '平台最终作品记录的封面引用要单独落账，不能拿它冒充已核对选定图')
  })

  await t('抖音新封面版本清除旧证据；授权后替换封面文件不得上传或提交', async () => {
    const fx = fixture('dy-cover-evidence-binding', { platform: 'douyin', douyinAccountId: '40004' })
    fx.douyin.prepareResult = { ok: true, draftId: 'douyin-cdp:fixture', phase: 'awaiting_operator_confirmation', draftState: { problems: ['cover_not_saved'], coverEvidence: { method: 'custom', saved: true, verified: true } }, adapterData: { coverEvidence: { method: 'custom', saved: true, verified: true } } }
    const r = await prepareDraft(fx.args({ platform: 'douyin', expectedAccountId: fx.douyin.accountId }), fx.deps)
    assert.equal(r.ok, true); assert.equal(r.task.adapterData.coverEvidence.saved, true)
    const otherCover = join(fx.dir, 'next-cover.png'); writeFileSync(otherCover, 'different-cover')
    fx.douyin.prepareResult = { ok: true, phase: 'prepared', draftState: { problems: ['cover_not_saved'] } }
    const r2 = await prepareDraft(fx.args({ platform: 'douyin', cover: otherCover, expectedAccountId: fx.douyin.accountId }), fx.deps)
    assert.equal(r2.ok, true); assert.notEqual(r2.task.copyHash, r.task.copyHash)
    assert.equal(r2.task.adapterData.coverEvidence, undefined, '换封面版本后旧 saved/verified 证据必须清除')
    assert.equal(r2.task.phase, 'prepared')

    const fx2 = fixture('dy-cover-file-swap', { platform: 'douyin', douyinAccountId: '40004' })
    fx2.douyin.prepareResult = { ok: true, draftId: 'douyin-cdp:fixture', phase: 'awaiting_operator_confirmation', draftState: { problems: [] } }
    const p = await prepareDraft(fx2.args({ platform: 'douyin', expectedAccountId: fx2.douyin.accountId }), fx2.deps)
    const au = await authorizeSubmit({ dataRoot: fx2.root, taskId: p.task.id, confirm: true, auth: fx2.ownerAuth }, fx2.deps); assert.equal(au.ok, true, au.error || au.code)
    writeFileSync(fx2.cover, 'cover-was-swapped-after-authorization')
    const s = await submitTask({ dataRoot: fx2.root, taskId: p.task.id, confirm: true, auth: fx2.ownerAuth }, fx2.deps)
    assert.equal(s.ok, false); assert.equal(s.code, 'cover_changed'); assert.equal(s.zeroSubmit, true)
    assert.equal(fx2.douyin.uploadCalls, 0); assert.equal(fx2.douyin.submitCalls, 0)
  })

  await t('登录失效→login_required；控件映射/标题正文写入失败/上传转码中/封面检测中/封面失败/人工确认都不得报已就绪或公开', async () => {
    const fx = fixture('douyin-states'); const base = { platform: 'douyin', expectedAccountId: fx.douyin.accountId }
    fx.douyin.accountError = { ok: false, code: 'login_required', needLogin: true, error: '登录态过期' }
    let r = await prepareDraft(fx.args(base), fx.deps); assert.equal(r.ok, false); assert.equal(r.code, 'login_required'); assert.equal(inspectCenter({ dataRoot: fx.root }).count, 0)
    fx.douyin.accountError = null
    fx.douyin.prepareQueue = [
      { ok: false, code: 'title_control_missing', error: '找不到标题控件' },
      { ok: false, code: 'description_write_failed', error: '正文失焦回读不一致' },
      { ok: true, phase: 'prepared', draftState: { problems: ['upload_or_transcode_pending', 'cover_detecting'] } },
      { ok: true, phase: 'prepared', draftState: { problems: ['cover_failed', 'title_mismatch'] } },
      { ok: true, phase: 'awaiting_operator_confirmation', draftState: { problems: [] } },
    ]
    r = await prepareDraft(fx.args(base), fx.deps); assert.equal(r.ok, false); assert.equal(r.code, 'title_control_missing')
    r = await prepareDraft(fx.args(base), fx.deps); assert.equal(r.ok, false); assert.equal(r.code, 'description_write_failed')
    r = await prepareDraft(fx.args(base), fx.deps); assert.equal(r.ok, true); assert.equal(r.task.phase, 'prepared'); assert.equal(r.task.authorized, false); assert.ok(!/已公开|发好了/.test(clean(r.msg)))
    r = await prepareDraft(fx.args(base), fx.deps); assert.equal(r.ok, true); assert.equal(r.task.phase, 'prepared'); assert.equal(r.task.authorized, false)
    r = await prepareDraft(fx.args(base), fx.deps); assert.equal(r.ok, true); assert.equal(r.task.phase, 'awaiting_operator_confirmation'); assert.ok(r.task.draftState && r.task.draftState.problems.length === 0)
    assert.equal(fx.bili.submitCalls + fx.douyin.submitCalls + fx.bili.uploadCalls + fx.douyin.uploadCalls, 0)
  })

  await t('真实工具入口：普通群成员不能 prepare/authorize/submit；默认 inspect 只读', async () => {
    const fx = fixture('tool-auth'); const p = await prepareDraft(fx.args(), fx.deps); const id = p.task.id
    const env = { caps: { dataRoot: fx.root }, actorOpenid: 'stranger', owners: ['owner-1'], scope: 'group:demo' }
    let r = await Tool.run({ action: 'inspect' }, env); assert.equal(r.ok, true); assert.equal(r.count, 1); assert.equal(r.tasks[0].id, id)
    r = await Tool.run({ action: 'prepare', platform: 'bili', jobId: 'x' }, env); assert.equal(r.ok, false); assert.equal(r.code, 'not_authorized')
    r = await Tool.run({ action: 'authorize', taskId: id, confirm: true }, env); assert.equal(r.code, 'not_authorized')
    r = await Tool.run({ action: 'submit', taskId: id, confirm: true }, env); assert.equal(r.ok, false); assert.equal(r.code, 'not_authorized'); assert.equal(r.zeroSubmit, true)
    r = await Tool.run({ action: 'set_mode', mode: 'auto_after_authorization' }, env); assert.equal(r.ok, false); assert.equal(r.code, 'not_authorized')
    assert.equal(fx.bili.submitCalls, 0)
    r = await Tool.run({}, env); assert.equal(r.ok, true, '默认 action 应为只读 inspect')
  })

  await t('旧稿对账迁移：只读旧台账+查询，不调用上传/提交，后续重试零提交', async () => {
    const fx = fixture('legacy-migrate')
    const oldRoot = join(fx.dir, 'old-root'); const opsRoot = join(fx.dir, 'old-ops'); mkdirSync(join(oldRoot, '.qqbot-extensions'), { recursive: true })
    writeFileSync(join(oldRoot, '.qqbot-extensions', 'bili-ops-config.json'), JSON.stringify({ enabled: true, storage: { root: opsRoot } }))
    const job = Ops.newJob(oldRoot, { topic: '旧稿', id: 'bb-legacy-fixture' })
    job.title = '小肥鱼 0.1.37 冒泡了：陪伴不止一种样子'; job.desc = '咕噜噜——冒泡啦！\n这次改了不少。\n陪伴不止一种样子。'; job.tags = ['小蓝', '小肥鱼', 'DSH', '鲸鱼娘', '更新']
    job.video = fx.file; job.cover = fx.cover; job.status = 'published'; job.published = { bvid: 'BV1TEST23457', aid: 123, at: 100 }
    assert.equal(Ops.saveJob(job), true)
    fx.bili.queryResult = { ok: true, status: 'public', reviewStatus: '开放浏览', publicVerified: true, platformId: 'BV1TEST23457', url: 'https://www.bilibili.com/video/BV1TEST23457', evidence: { source: 'fixture-legacy-public' } }
    const r = await migrateLegacyBili({ dataRoot: oldRoot, deps: { ...fx.deps, legacyExpectedAccountId: fx.bili.accountId, auth: fx.ownerAuth } })
    assert.equal(r.ok, true); assert.equal(r.count, 1, JSON.stringify(r)); assert.equal(r.results[0].ok, true, JSON.stringify(r.results[0]))
    assert.equal(fx.bili.uploadCalls, 0); assert.equal(fx.bili.submitCalls, 0)
    const ins = inspectCenter({ dataRoot: oldRoot }); assert.equal(ins.count, 1); assert.equal(ins.tasks[0].legacy.source, 'bili-ops.jobs/meta.json'); assert.equal(ins.tasks[0].submitAttempted, true)
    const again = await submitTask({ dataRoot: oldRoot, taskId: ins.tasks[0].id, confirm: true, auth: fx.ownerAuth }, fx.deps); assert.equal(fx.bili.submitCalls, 0); assert.equal(again.ok, true)
    const oldJob = Ops.getJob(oldRoot, 'bb-legacy-fixture'); assert.equal(oldJob.status, 'published'); assert.equal(oldJob.published.bvid, 'BV1TEST23457')
  })

} finally {
  try { rmSync(TMP, { recursive: true, force: true }) } catch {}
}

console.log(`\n=== v24 publish-center：${passed}/${passed + failures.length} 通过 ===`)
if (failures.length) { console.error('失败：' + failures.map((f) => f.name).join('；')); process.exitCode = 1 }
