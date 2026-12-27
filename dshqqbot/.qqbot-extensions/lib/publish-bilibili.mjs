// publish-bilibili.mjs — B 站发布适配器（只由 publish-center 的授权状态机调用）。
// 上传可恢复；提交只调一次 /x/vu/web/add。回读用作者后台档案列表 + 公开 view 双证。
import { loadCookie, cookieHeader, UA, nav } from './bili-api.mjs'
import { accountRefOf } from './publish-center.mjs'
import { resolve } from 'node:path'

export const id = 'bili'
export const label = 'B站'
export const capabilities = {
  account: { auto: true, how: 'nav 登录态核验 mid' },
  prepare: { auto: true, how: '绑定已渲染任务卡/母版与文案，不渲染' },
  upload: { auto: true, how: 'upos 分片上传 + 封面接口' },
  submit: { auto: true, how: '运营者授权且摘要匹配后，单次调用稿件提交接口' },
  query: { auto: true, readOnly: true, how: '作者后台稿件列表 + 公开 view' },
}

const API = 'https://api.bilibili.com'
const MEMBER = 'https://member.bilibili.com'

async function getJson(url, cookie, timeoutMs = 15000) {
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'application/json, text/plain, */*', referer: 'https://member.bilibili.com/', ...(cookie ? { cookie } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    })
    let j = null
    try { j = await res.json() } catch { /* non-json */ }
    return { ok: true, status: res.status, json: j }
  } catch (e) { return { ok: false, error: e?.name === 'TimeoutError' ? '请求超时' : String(e?.message || e) } }
}

export async function account(ctx) {
  const root = ctx.dataRoot
  const r = await nav(root)
  if (!r.ok) return { ok: false, needLogin: !!r.needLogin || true, code: r.needLogin ? 'login_required' : 'account_unavailable', error: r.error || 'B 站登录态不可用' }
  const d = r.data || {}
  if (!d.mid) return { ok: false, code: 'account_unverified', error: 'B 站 nav 没返回 mid' }
  return { ok: true, accountId: String(d.mid), displayName: String(d.name || ''), evidence: { source: 'api.bilibili.com/x/web-interface/nav', level: d.level, at: Date.now() } }
}

export async function prepareDraft(ctx, { task, manifest }) {
  const jobId = String(task?.adapterData?.jobId || '')
  if (jobId) {
    const ops = await import('./bili-ops.mjs')
    const job = ops.getJob(ctx.dataRoot, jobId)
    if (!job) return { ok: false, code: 'job_not_found', error: '找不到要续投的 B 站任务' }
    if (job.video && resolve(job.video) !== resolve(manifest.assets.masterPath)) return { ok: false, code: 'job_source_mismatch', error: '任务卡视频路径与母版不一致' }
    if (job.published?.bvid) return { ok: false, code: 'already_has_receipt', error: '该旧任务已有 B 站投稿回执，按防重规则不能再投' }
    return { ok: true, draftId: jobId, phase: 'prepared', detail: '已绑定 B 站任务卡，未上传未提交' }
  }
  return { ok: true, draftId: 'bili:' + manifest.manifestId, phase: 'prepared', detail: '已准备 B 站发布草稿（直接上传模式）' }
}

export async function upload(ctx, { task, manifest }) {
  const ops = await import('./bili-ops.mjs')
  const file = manifest.assets.masterPath
  const filename = `${task.id}.mp4`
  const up = await ops.uploadVideoFile(ctx.dataRoot, file, filename)
  if (!up.ok) return { ok: false, code: 'upload_failed', error: `B站上传失败（${up.stage || 'upload'}）：${up.error || '未知原因'}` }
  let coverUrl = ''
  if (manifest.assets.coverPath) {
    const cv = await ops.uploadCover(ctx.dataRoot, manifest.assets.coverPath)
    if (!cv.ok || !cv.url) return { ok: false, code: 'cover_upload_failed', error: 'B站封面上传失败：' + String(cv.error || '没有返回封面 URL') }
    coverUrl = cv.url
  }
  return { ok: true, draftId: task.adapterData?.jobId || task.draftId || '', artifact: { uposUri: up.uposUri, addFilename: up.addFilename, bizId: up.bizId || '', coverUrl, chunks: up.chunks || 0, size: up.size || manifest.masterBytes || 0 } }
}

export async function submit(ctx, { task, manifest }) {
  const ops = await import('./bili-ops.mjs')
  const a = task.uploadArtifact || {}
  if (!a.uposUri || !a.addFilename) return { outcome: 'definite_failure', code: 'upload_artifact_missing', error: '上传凭据不存在，不能提交', reviewStatus: 'not_submitted' }
  const opsCfg = ops.loadOpsConfig(ctx.dataRoot)
  const sub = await ops.submitVideo(ctx.dataRoot, {
    title: task.copy.title, desc: task.copy.desc, tags: task.copy.tags, coverUrl: a.coverUrl || '',
    uposUri: a.uposUri, addFilename: a.addFilename,
    tid: opsCfg?.video?.tid ?? 21, copyright: opsCfg?.video?.copyright ?? 1,
  })
  if (!sub.ok) {
    return {
      outcome: sub.uncertain ? 'unknown' : 'definite_failure', code: sub.uncertain ? 'submit_outcome_unknown' : 'bili_rejected',
      error: sub.uncertain ? 'B站提交响应丢失/无法解析，结果未知，必须回读后再决定' : String(sub.error || 'B站拒绝提交'),
      evidence: { source: 'member.bilibili.com/x/vu/web/add', at: Date.now(), uncertain: !!sub.uncertain, code: sub.raw?.code },
    }
  }
  return {
    outcome: 'accepted', code: 'accepted', platformId: sub.bvid, url: 'https://www.bilibili.com/video/' + sub.bvid,
    aid: sub.aid, reviewStatus: 'submitted', submittedAt: Date.now(),
    evidence: { source: 'member.bilibili.com/x/vu/web/add', at: Date.now(), bvid: sub.bvid, aid: sub.aid, note: '接口回执只证明已接收，公开状态待回读' },
    summary: '平台接收稿件，尚未确认公开',
  }
}

/** 只读：先在作者后台列表定位本稿的 state_desc，再看公开 view 是否真的可见。 */
export async function query(ctx, { task }) {
  const bvid = String(task.platformId || (String(task.url || '').match(/BV[0-9A-Za-z]+/) || [])[0] || '')
  if (!bvid) return { ok: true, status: 'not_found', reviewStatus: 'not_submitted', evidence: { source: 'publish-center', at: Date.now(), note: '尚无平台稿件 ID，无可回读对象' } }
  const ck = loadCookie(ctx.dataRoot)
  if (!ck) return { ok: false, code: 'login_required', error: 'B站登录已失效，无法回读作者后台状态' }
  const cookie = cookieHeader(ck.cookies)
  let archive = null
  if (ck.cookies?.DedeUserID) {
    for (let pn = 1; pn <= 3 && !archive; pn++) {
      const r = await getJson(`${MEMBER}/x/web/archives?state=all&pn=${pn}&ps=50`, cookie)
      if (!r.ok) return { ok: false, code: 'query_failed', error: 'B站作者后台不可达：' + r.error }
      const j = r.json
      if (!j || Number(j.code) !== 0) return { ok: false, code: 'query_failed', error: 'B站作者后台返回异常：' + String(j?.message || j?.msg || r.status) }
      const list = Array.isArray(j.data?.arc_audits) ? j.data.arc_audits : []
      archive = list.map((x) => x.Archive).find((x) => x && x.bvid === bvid) || null
      if (list.length < 50) break
    }
  }
  const pub = await getJson(`${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, cookie)
  const pj = pub.ok ? pub.json : null
  const pv = pj && Number(pj.code) === 0 ? pj.data : null
  const stateDesc = String(archive?.state_desc || archive?.state_descv3?.state_tag || '')
  const ownerMid = String(archive?.mid || pv?.owner?.mid || '')
  const ownerMatches = ownerMid ? (!task.accountRef || accountRefOf('bili', ownerMid) === task.accountRef) : false
  const publicOk = !!(pv && Number(pv.state) === 0 && pv.owner?.mid && ownerMatches)
  let status = 'not_found'
  if (publicOk) status = 'public'
  else if (archive) {
    if (/开放|公开/.test(stateDesc) && !/未|不/.test(stateDesc)) status = 'submitted'
    else if (/审核|审核中|稿件处理中/.test(stateDesc)) status = 'reviewing'
    else if (/未通过|驳回|不通过|锁定|违规|不可见/.test(stateDesc)) status = 'rejected'
    else status = 'submitted'
  } else if (pv) status = 'submitted'

  const liveTitle = String(pv?.title || archive?.title || '')
  const liveDesc = String(pv?.desc || archive?.desc || '')
  const liveTags = String(archive?.tag || '').split(',').map((x) => x.trim()).filter(Boolean)
  return {
    ok: true, status,
    reviewStatus: stateDesc || (pv ? 'state:' + pv.state : 'not_found'),
    publicVerified: status === 'public',
    platformId: bvid, url: 'https://www.bilibili.com/video/' + bvid,
    title: liveTitle || undefined, durationSec: Number(pv?.duration || archive?.duration || 0) || undefined,
    evidence: {
      source: 'member.bilibili.com/x/web/archives + api.bilibili.com/x/web-interface/view', at: Date.now(),
      memberState: archive?.state, stateDesc, publicView: !!pv, publicState: pj ? pj.state ?? pj.code : undefined,
      ownerMatches, titleMatches: !!liveTitle && liveTitle === task.copy.title, descMatches: !!liveDesc && liveDesc === task.copy.desc,
      tagsMatches: liveTags.length ? JSON.stringify(liveTags) === JSON.stringify(task.copy.tags) : undefined,
      liveTags, coverUrl: String(pv?.pic || '').replace(/^http:/, 'https:'), durationSec: Number(pv?.duration || archive?.duration || 0) || undefined,
      note: '平台转码后时长是取整秒；公开 view 的 state=0 且作者后台 state_desc 用于公开判定',
    },
  }
}

// 巡检只接受当前创作者后台确认的公开作品。收件箱里可能包含他人的视频。
export async function publicWorks(root) {
  const ck = loadCookie(root)
  const mid = String(ck?.cookies?.DedeUserID || '')
  if (!mid) return { ok: false, needLogin: true, error: 'B站需登录' }
  const r = await getJson(MEMBER + '/x/web/archives?state=all&pn=1&ps=50', cookieHeader(ck.cookies))
  const list = r.json?.data?.arc_audits
  if (r.json?.code !== 0 || !Array.isArray(list)) {
    return { ok: false, needLogin: r.json?.code === -101 || r.status === 401, error: '作者后台作品读取失败' }
  }
  const rows = list.map(x => x.Archive).filter(a => a?.aid && a.bvid && a.state === 0 && String(a.mid) === mid)
    .map(({ aid, bvid, title }) => ({ aid, bvid, title }))
  return { ok: true, rows, mid, total: list.length }
}
