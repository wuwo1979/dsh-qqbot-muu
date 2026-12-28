// publish-douyin.mjs — 抖音创作者中心真实网页投稿适配器。
// 只附加到明确绑定的创作者 page target；不猜标签页、不注入 Cookie、不拦截/伪造平台请求。
// 是否自动提交由运营者在运行时配置三选一；授权后由服务真实点击发布。平台要求短信/扫码/刷脸时停下交还运营者，绝不绕过。
import { accountRefOf, sha256File } from './publish-center.mjs'
import { createHash } from 'node:crypto'

export const id = 'douyin'
export const label = '抖音'
export const capabilities = {
  diagnose: { auto: true, how: '只读检查明确绑定的创作者页面、登录态、上传/转码/封面/文案状态' },
  prepare: { auto: true, how: '绑定已存在的抖音草稿并核对/填写标题、正文与原生话题，不触碰其他标签页' },
  upload: { auto: 'configurable', assisted: true, how: '运营者显式选择上传后在已绑定的空白上传页选取核验过的母版，已有稿件只接续' },
  submit: { auto: 'configurable', operatorFinal: false, modes: ['draft_only', 'confirm_after_upload', 'auto_after_authorization'], how: '运营者配置模式并明确授权后，服务点击绑定页的真实发布按钮；平台本人验证交还运营者' },
  query: { auto: true, readOnly: true, how: '只读回读已绑定页面的保存/检测/发布提示；不把 toast 当公开成功' },
  account: { auto: true, how: '在已绑定的 creator 页面同源只读 /aweme/v1/creator/pc/user/info/ 获取 uid' },
}

function err(code, message) { const e = new Error(message || code); e.code = code; return e }

function cdpBaseUrl(ctx, task, args) {
  const u = String(args?.cdpUrl || task?.adapterData?.cdpUrl || ctx?.options?.cdpUrl || process.env.QQBOT_DOUYIN_CDP_URL || '').trim()
  return u.replace(/\/+$/, '').replace(/\/json\/list$/i, '')
}

export function boundTargetId(ctx, task, args) {
  return String(args?.targetId || task?.adapterData?.targetId || ctx?.options?.targetId || '').trim()
}

class CdpPage {
  constructor(ws) { this.ws = ws; this.seq = 0; this.waiters = new Map(); this.closed = false; ws.addEventListener('message', (ev) => this._msg(ev)); ws.addEventListener('close', () => this._closed()) }
  _msg(ev) {
    let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
    const w = m.id && this.waiters.get(m.id); if (!w) return
    clearTimeout(w.timer); this.waiters.delete(m.id)
    if (m.error) w.reject(err('cdp_error', String(m.error.message || 'CDP 调用失败'))); else w.resolve(m.result || {})
  }
  _closed() { this.closed = true; for (const w of this.waiters.values()) { clearTimeout(w.timer); w.reject(err('browser_disconnected', '浏览器调试连接已断开')) } this.waiters.clear() }
  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(err('browser_disconnected', '浏览器调试连接已断开'))
    return new Promise((resolve, reject) => {
      const id = ++this.seq; const timer = setTimeout(() => { this.waiters.delete(id); reject(err('cdp_timeout', '浏览器操作超时：' + method)) }, Math.max(500, timeoutMs))
      this.waiters.set(id, { resolve, reject, timer })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (e) { clearTimeout(timer); this.waiters.delete(id); reject(err('browser_disconnected', '浏览器调试连接已断开')) }
    })
  }
  async eval(expression, timeoutMs = 10000) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, timeout: Math.max(1000, timeoutMs - 500) }, timeoutMs)
    if (r.exceptionDetails) throw err('page_script_error', String(r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面脚本执行失败').slice(0, 240))
    return r.result?.value
  }
  close() { try { this.ws.close() } catch { /* ignore */ } }
}

async function connectWs(wsUrl, timeoutMs = 8000) {
  if (typeof globalThis.WebSocket !== 'function') throw err('websocket_unavailable', '当前运行时没有 WebSocket')
  return await new Promise((resolve, reject) => {
    let ws
    try { ws = new globalThis.WebSocket(wsUrl) } catch (e) { reject(err('browser_unreachable', '浏览器调试连接不可用')); return }
    const timer = setTimeout(() => { try { ws.close() } catch { /* ignore */ } reject(err('browser_unreachable', '连接已绑定的浏览器页面超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws) }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(err('browser_unreachable', '连接已绑定的浏览器页面失败')) }, { once: true })
  })
}

async function jsonList(cdpUrl, timeoutMs = 6000) {
  if (!cdpUrl) throw err('browser_endpoint_not_configured', '没有配置已授权的抖音浏览器 CDP 端点（可在运行时配置/环境变量设置，不写死端口）')
  let res
  try { res = await fetch(cdpUrl + '/json/list', { signal: AbortSignal.timeout(timeoutMs) }) } catch { throw err('browser_unreachable', '无法连接发布中心绑定的浏览器，登录状态未知。请核对原投稿浏览器和连接地址，保留现有授权') }
  if (!res.ok) throw err('browser_unreachable', '抖音浏览器调试端点返回异常')
  let list
  try { list = await res.json() } catch { throw err('browser_unreachable', '抖音浏览器调试端点返回无法解析') }
  return Array.isArray(list) ? list : []
}

/** 只读列出 creator.douyin.com 的页面 target；只返回 id/url/title，不碰别的网站页面。 */
export async function listCreatorTargets(cdpUrl) {
  const list = await jsonList(String(cdpUrl || '').replace(/\/+$/, ''))
  return list.filter((t) => t && t.type === 'page' && /^https:\/\/creator\.douyin\.com\//i.test(String(t.url || ''))).map((t) => ({ id: String(t.id || ''), title: String(t.title || '').slice(0, 80), url: String(t.url || '').split('?')[0] }))
}

async function withBoundPage(ctx, task, args, fn) {
  const cdpUrl = cdpBaseUrl(ctx, task, args)
  const targetId = boundTargetId(ctx, task, args)
  if (!targetId) throw err('target_not_bound', '没有明确绑定抖音创作者页面 target，不会自动选第一个标签页')
  const list = await jsonList(cdpUrl)
  const target = list.find((t) => t && t.id === targetId)
  if (!target) throw err('target_not_found', '绑定的创作者页面已不存在，请重新确认 target（不会猜别的标签页）')
  if (target.type !== 'page' || !/^https:\/\/creator\.douyin\.com\//i.test(String(target.url || ''))) throw err('wrong_target', '绑定的 target 不是 creator.douyin.com 页面，拒绝操作')
  if (!target.webSocketDebuggerUrl) throw err('target_unavailable', '绑定页没有可用的调试连接')
  const ws = await connectWs(target.webSocketDebuggerUrl)
  const page = new CdpPage(ws)
  try { await page.send('Runtime.enable', {}, 5000); await page.send('Page.enable', {}, 5000); await page.send('DOM.enable', {}, 5000).catch(() => {}); return await fn(page, target) } finally { page.close() }
}

async function poll(fn, { timeoutMs = 15000, intervalMs = 250, signal = '' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    if (signal === 'aborted') return { ok: false, timeout: true, aborted: true, last }
    last = await fn()
    if (last) return { ok: true, value: last }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return { ok: false, timeout: true, last }
}

// 页面只读快照：只回结构化字段，不回页面全文/签名 URL/任何 cookie。
const SNAPSHOT_EXPR = `(() => {
  const vis = (e) => { try { const r=e.getBoundingClientRect(); const s=getComputedStyle(e); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden' } catch { return false } };
  const norm = (s) => String(s||'').replace(/\\u200b/g,'').replace(/\\u00a0/g,' ').replace(/\\r/g,'');
  const inputs = [...document.querySelectorAll('input')].filter(vis);
  const titleEl = inputs.find(x => /填写作品标题|作品标题/.test(x.placeholder||'') || /填写作品标题/.test(x.getAttribute('aria-label')||''));
  const editors = [...document.querySelectorAll('[contenteditable="true"]')].filter(vis);
  const ed = editors.sort((a,b)=>norm(a.innerText).length-norm(b.innerText).length)[0] || null;
  const lines = ed ? [...ed.querySelectorAll('.ace-line')].map(x=>norm(x.innerText).trim()).filter(Boolean) : [];
  const mentions = [...document.querySelectorAll('[data-mention]')].filter(vis).map(x=>norm(x.innerText).trim()).filter(Boolean);
  const imgInfo = (i) => { const r=i.getBoundingClientRect(); let nw=0,nh=0; try{nw=i.naturalWidth;nh=i.naturalHeight}catch{} return {host:(()=>{try{return new URL(i.src).hostname}catch{return ''}})(),path:(()=>{try{return new URL(i.src).pathname.split('/').pop()}catch{return ''}})(),complete:!!i.complete,natural:[nw,nh],visible:[Math.round(r.width),Math.round(r.height)]} };
  const coverImgs = [...document.querySelectorAll('.cover-Jg3T4p img')].filter(vis).map(imgInfo);
  const mediaImgs = [...document.querySelectorAll('img')].filter(i=>vis(i) && /creator-media-private|~tplv-jm8ajry58r-image/.test(i.src||'')).map(imgInfo).slice(-12);
  const videos = [...document.querySelectorAll('video')].map(v=>{ let d=0; try{d=Number(v.duration)||0}catch{} return {duration:d,readyState:v.readyState||0,hasSrc:!!(v.currentSrc||v.src)} }).filter(v=>v.hasSrc||v.duration>0).slice(0,6);
  const buttons = [...document.querySelectorAll('button')].filter(vis).map(e=>({text:norm(e.innerText).trim().slice(0,30),disabled:!!e.disabled})).filter(b=>b.text).slice(0,40);
  const body = norm(document.body.innerText || '');
  const path = location.pathname || '';
  // 2026-12-27 上传完成后的新编辑器地址是 /content/post/video；旧草稿/模板仍可能是 /content/publish。
  const pageKind = /\\/content\\/(publish|post\\/video)/.test(path) ? 'publish' : /\\/content\\/manage/.test(path) ? 'manage' : /\\/content\\/upload/.test(path) ? 'upload' : /login|passport/i.test(path) ? 'login' : 'unknown';
  const loginRequired = pageKind==='login' || [...document.querySelectorAll('[role="dialog"],form[action*="login"]')]
    .some(el=>vis(el) && /扫码登录|验证码登录|请先登录|登录已过期|重新登录/.test(norm(el.innerText)));
  const flags = {
    uploading: /(?<!还在)上传中|正在上传|视频上传中|转码中|视频处理中|处理中，请稍候|高清转码中/.test(body),
    publishing: /发布中|正在发布|提交发布/.test(body),
    publishSuccess: /发布成功|提交成功|作品发布成功/.test(body),
    coverDetecting: /封面检测中/.test(body),
    aiCoverGenerating: /AI智能推荐封面生成中|Ai智能推荐封面生成中|生成中/.test(body),
    coverFailed: /封面诊断失败|封面检测失败|封面检测未通过/.test(body),
    uploadFailed: /视频上传失败|上传失败[，,、 ]*重新上传|转码失败|视频处理失败/.test(body),
    hasRetryUpload: /重新上传/.test(body),
    hasUploadedVideo: /重新上传/.test(body) && !/上传失败|转码失败|视频处理失败/.test(body),
    hasPublishText: /点击发布后|立即发布|发布暂存离开/.test(body),
    reviewWords: (body.match(/审核中|已发布|已公开|开放浏览|未通过|审核不通过|仅自己可见/g)||[]).slice(0,12),
  };
  const anchors = [...document.querySelectorAll('a[href]')].filter(vis).map(a=>({href:a.getAttribute('href')||'',text:norm(a.innerText).trim().slice(0,80)})).filter(x=>/video|aweme|item/i.test(x.href)).slice(0,20).map(x=>{ const m=x.href.match(/(?:\\/video\\/|aweme_id=|item_id=|modal_id=)(\\d{15,25})/); return {awemeId:m?m[1]:'',text:x.text} });
  return { origin:location.origin, href:(location.origin+location.pathname), pageKind, loginRequired, titleValue:titleEl?titleEl.value:null, hasTitle:!!titleEl, hasEditor:!!ed, editor: ed ? {text:norm(ed.innerText).trim(), lines, mentions} : null, covers:coverImgs, coverLike:mediaImgs, videos, buttons, flags, anchors };
})()`

async function snapshot(page) { return await page.eval(SNAPSHOT_EXPR, 10000) }

function sameDesc(snap, desc) {
  const wantLines = String(desc || '').split('\n').map((s) => s.trim()).filter(Boolean)
  const lines = snap?.editor?.lines || []
  if (lines.length >= wantLines.length && wantLines.length > 0) {
    return wantLines.every((line, i) => lines[i] === line)
  }
  const plain = String(snap?.editor?.text || '').replace(/\u200b/g, '').replace(/\u00a0/g, ' ')
  return wantLines.every((line, i) => plain.split('\n')[i]?.trim() === line)
}

function draftDiff(snap, task, opts = {}) {
  const problems = []
  if (!snap || snap.pageKind !== 'publish') problems.push('not_publish_page')
  if (!snap?.hasTitle) problems.push('title_control_missing')
  if (!snap?.hasEditor) problems.push('editor_control_missing')
  if (snap?.hasTitle && snap.titleValue !== task.copy.title) problems.push('title_mismatch')
  if (snap?.hasEditor && !sameDesc(snap, task.copy.desc)) problems.push('description_mismatch')
  const mentions = [...new Set((snap?.editor?.mentions || []).map((x) => String(x).replace(/\s+/g, '')))]
  const wantTags = (task.copy.tags || []).map((t) => '#' + t)
  if (wantTags.some((t) => !mentions.includes(t))) problems.push('native_topics_missing')
  const covers = (snap?.covers || []).filter((i) => i.complete && i.natural?.[0] > 0)
  if (covers.length < 2) problems.push('cover_not_saved')
  if (snap?.flags?.coverDetecting) problems.push('cover_detecting')
  if (snap?.flags?.coverFailed) problems.push('cover_failed')
  if (snap?.flags?.uploadFailed) problems.push('upload_failed')
  if (!snap?.flags?.hasUploadedVideo) problems.push('video_not_confirmed')
  if (snap?.flags?.uploading) problems.push('upload_or_transcode_pending')
  if (snap?.flags?.publishing) problems.push('publishing_in_progress')
  if (opts.requireCover === false) { for (let i = problems.length - 1; i >= 0; i--) if (['cover_not_saved', 'cover_detecting', 'cover_failed'].includes(problems[i])) problems.splice(i, 1) }
  return problems
}

// 封面诊断/预览依赖私有图 CDN。未确认选过封面时，检测中/预览不可见都必须阻断；
// 只有当前文案/封面版本已回读到有效封面图片的 coverEvidence 才可放行；
// 点了完成或弹窗关闭不算成功（曾实测关闭后仍是占位图）。
// 同时把页面告警原样留在 draftState.problems 里，绝不把告警改写成“回读成功”。
const COVER_WARNINGS = new Set(['cover_not_saved', 'cover_detecting', 'cover_failed'])
export function blockingProblems(problems = [], coverEvidence = null, binding = null) {
  let coverSaved = coverEvidence?.saved === true && coverEvidence?.verified === true
  if (binding) {
    if (binding.copyHash && coverEvidence?.copyHash !== binding.copyHash) coverSaved = false
    if (binding.coverHash && String(coverEvidence?.coverHash || '').toUpperCase() !== String(binding.coverHash).toUpperCase()) coverSaved = false
    if (binding.targetId && coverEvidence?.targetId !== binding.targetId) coverSaved = false
    if (binding.draftId && coverEvidence?.draftId !== binding.draftId) coverSaved = false
  }
  return problems.filter((p) => !coverSaved || !COVER_WARNINGS.has(p))
}

/** 识别的是平台“必须本人完成”的验证，不尝试输入验证码、刷脸、绕过或更换风控。 */
export function verificationKind(text = '') {
  const s = String(text || '')
  if (/使用原设备扫码|使用「抖音\s*APP」扫码验证|扫码验证/.test(s) && /身份验证|本人操作|原设备/.test(s)) return 'qr'
  if (/短信验证码|接收短信验证|请输入.*验证码/.test(s) && /本人操作|身份验证|当前手机号/.test(s)) return 'sms'
  if (/刷脸验证|人脸验证/.test(s) && /身份验证|本人操作/.test(s)) return 'face'
  return ''
}

/** 抖音创作者中心作品列表接口（同源只读）的字段归一；不把未核实数字猜成公开。 */
export function resolvePlatformWork(task, payload, cardStatus = '') {
  const list = Array.isArray(payload?.aweme_list) ? payload.aweme_list : []
  const createdAt = Number(task?.createdAt || 0) / 1000
  const matches = list.filter((x) => {
    if (!x || !x.aweme_id) return false
    if (task?.platformId) return String(x.aweme_id) === String(task.platformId)
    if (!String(task?.copy?.title || '').trim()) return false
    if (String(x.item_title || '') !== String(task?.copy?.title || '')) return false
    // 只认本任务创建后的作品，避免误把很久以前同标题旧稿当成这次回执。
    return !createdAt || Number(x.create_time || 0) >= createdAt - 300
  }).sort((a, b) => Number(b.create_time || 0) - Number(a.create_time || 0))
  if (new Set(matches.map(x=>String(x.aweme_id))).size > 1)
    return {ok:false,code:'work_ambiguous',error:'存在多条同名作品，先核对原作品 ID，暂停上传和提交'}
  const item = matches[0]
  if (!item) return null
  const awemeId = String(item.aweme_id)
  const st = item.status || {}
  let kind = 'submitted'
  let reviewStatus = '平台已有作品记录'
  if (/审核不通过|审核未通过|未通过|已驳回|平台驳回/.test(cardStatus || '') || st.is_prohibited) { kind = 'rejected'; reviewStatus = '审核未通过' }
  else if ((/已发布|已公开|开放浏览/.test(cardStatus || '') && !/审核中/.test(cardStatus || '')) && st.is_private !== true && st.self_see !== true) { kind = 'public'; reviewStatus = '已公开' }
  else if (/审核中/.test(cardStatus || '') || Number(item.status_value) === 102) { kind = 'reviewing'; reviewStatus = '审核中' }
  else if (st.is_private === true || st.self_see === true) { reviewStatus = '仅自己可见' }
  return {
    ok: true, status: kind, reviewStatus, publicVerified: kind === 'public', platformId: awemeId,
    url: 'https://www.douyin.com/video/' + awemeId, title: String(item.item_title || '').slice(0, 120),
    durationSec: item.duration ? Math.round(Number(item.duration)) / 1000 : undefined,
    createTime: Number(item.create_time || 0), statusValue: item.status_value,
    coverUri: String(item.video?.cover?.uri || '').slice(0, 120),
    evidence: {
      source: 'creator.douyin.com/janus/douyin/creator/pc/work_list + bound manage DOM (read-only)',
      at: Date.now(), awemeId, statusValue: item.status_value, inReviewing: st.in_reviewing === true,
      reviewed: st.reviewed === true, isPrivate: st.is_private === true, selfSee: st.self_see === true,
      note: '以平台作品记录和可见审核文案回读；仅明确公开才置 publicVerified=true',
    },
  }
}

function cleanState(snap, problems, extra = {}) {
  return {
    pageKind: snap?.pageKind || 'unknown', loginRequired: !!snap?.loginRequired, titleSaved: !!snap?.hasTitle && !problems.includes('title_mismatch'),
    descriptionSaved: !!snap?.hasEditor && !problems.includes('description_mismatch'), nativeTopics: snap?.editor?.mentions || [],
    covers: snap?.covers || [], videoDurations: (snap?.videos || []).map((v) => Math.round(Number(v.duration || 0) * 100) / 100).filter((n) => n > 0),
    flags: snap?.flags || {}, problems, sourceFileHashVerified: false, sourceVerification: '创作者草稿页面不暴露已上传视频的文件哈希；只核对页面可见文案/时长等，不冒充源文件一致',
    checkedAt: Date.now(), ...extra,
  }
}

// Only explicit account evidence can trigger reauthorization. Do not conflate
// an inaccessible creator page, a denied capability and an expired session.
export function creatorFailure(r) {
  const status = Number(r?.http ?? r?.status)
  const code = Number(r?.statusCode)
  const fail = (code, error) => ({ok:false,code,error,needLogin:code==='login_required'})
  if (!r || r.err) return fail('account_unavailable','创作者页面暂时无法连接，请稍后复查当前绑定页')
  if (status===429) return fail('rate_limited','创作者接口限流，稍后只读复查')
  if (status>=500) return fail('platform_unavailable','创作者服务暂时异常，保留当前授权')
  if (status===401 || (status!==403 && code===8)) return fail('login_required','创作者服务明确返回未登录，请仅在绑定的官方创作者页面恢复登录')
  if (status===403) return fail('no_permission','创作者接口拒绝访问，请检查账号权限或页面验证提示')
  if (status>=400 || (r.statusCode!=null && code!==0)) return fail('creator_request_failed','创作者接口返回异常，未确认登录失效')
  return null
}

async function accountOnPage(page, target) {
  const r = await page.eval(`(async()=>{ try { const r=await fetch('/aweme/v1/creator/pc/user/info/',{credentials:'include',signal:AbortSignal.timeout(8000)}); const j=await r.json().catch(()=>null); return {status:r.status,uid:j&&j.uid!=null?String(j.uid):'',statusCode:j&&j.status_code,msg:j&&j.status_msg?String(j.status_msg).slice(0,80):''}; } catch(e) { return {err:String(e&&e.message||e).slice(0,120)}; } })()`, 12000)
  const failure = creatorFailure(r)
  if (failure) return failure
  if (!r.uid || String(r.uid)==='0') return {ok:false,code:'account_unverified',needLogin:false,error:'当前绑定页未返回可核对的创作者身份，请重新检测'}
  return { ok: true, accountId: String(r.uid), displayName: '', evidence: { source: 'creator.douyin.com/aweme/v1/creator/pc/user/info (page same-origin, read-only)', pageUrl: target.url.split('?')[0], at: Date.now() } }
}

const WORK_LIST_PATH = '/janus/douyin/creator/pc/work_list?status=0&count=12&max_cursor=0&scene=star_atlas&device_platform=android&creator_pc_work_manage_version=1&aid=1128'

/** 同源只读平台作品列表；用真实 aweme_id 回执，不靠 toast 或标题链接猜测。 */
async function readPlatformWork(page, task) {
  let r
  try {
    r = await page.eval(`(async()=>{try{const r=await fetch(${JSON.stringify(WORK_LIST_PATH)},{credentials:'include',signal:AbortSignal.timeout(9000)});const j=await r.json().catch(()=>null);return {http:r.status,statusCode:j&&j.status_code,statusMessage:j&&j.status_msg,payload:j};}catch(e){return {err:String(e&&e.message||e).slice(0,120)};}})()`, 12000)
  } catch (e) { return { ok: false, code: e.code || 'worklist_unavailable', error: e.message || '平台作品列表回读失败' } }
  if (!r || r.err) return { ok: false, code: 'worklist_unavailable', error: '平台作品列表回读失败' }
  const failure = creatorFailure(r)
  if (failure) return failure
  if (r.statusCode == null || !r.payload) return {ok:false,code:'worklist_unavailable',error:'平台作品列表未返回可核验的数据'}
  if (!Array.isArray(r.payload.aweme_list)) return {ok:false,code:'worklist_invalid',error:'作品列表结构异常，不能判定为未投稿'}
  let cardStatus = ''
  try {
    cardStatus = await page.eval(`(()=>{const norm=s=>String(s||'').replace(/\\u200b/g,'');const title=${JSON.stringify(String(task?.copy?.title || ''))};const a=[...document.querySelectorAll('article')].find(e=>norm(e.innerText||'').includes(title));return a?norm(a.innerText||'').slice(0,1200):'';})()`)
  } catch { /* API 的 status_value 仍可回读 */ }
  const found = resolvePlatformWork(task, r.payload, cardStatus)
  if (found) return found
  return { ok: false, code: 'work_not_found', notFound: true }
}

// Probe only the configured creator binding. Never ask for cookies or return browser identifiers.
export async function diagnoseCreator(ctx, task=null, probe=account) {
  const a=await probe(ctx,{task})
  const match=a.ok && task ? matchingAccount(a,task) : null
  const code=match===false?'account_mismatch':a.ok?'creator_verified':a.code||'account_unverified'
  const needLogin=code==='login_required'
  const pending=!!(task?.submitAttempted || task?.submitIntent || task?.platformId || task?.submitAttempts)
  const action=pending?'query_only':needLogin?'restore_creator_login':
    match===false?'check_account':a.ok?'check_draft':
    ['target_not_found','wrong_target','target_not_bound','browser_unreachable','browser_endpoint_not_configured'].includes(code)?'check_binding':'retry_read_only'
  return {ok:a.ok===true && match!==false,code,needLogin,creatorLogin:a.ok?'verified':needLogin?'required':'unknown',
    commentLogin:'not_checked',canPublish:'not_checked',pending,action,
    msg:(match===false?'绑定账号与任务不同，暂停操作':a.ok?'已确认创作者身份，未测试发布权限':a.error||'未核实创作者身份')+
      (pending?'。原任务已有提交记录，只查回执，禁止重投':'')}
}

export async function account(ctx, extra = {}) {
  try { return await withBoundPage(ctx, extra.task || null, extra.args || {}, async (page, target) => accountOnPage(page, target)) } catch (e) { return { ok: false, code: e.code || 'account_unavailable', error: e.message || '无法核验抖音登录账号', needLogin: e.code === 'login_required' } }
}

async function clickRect(page, rect, modifiers = []) {
  // CDP 的 modifiers 是整数位掩码（Alt=1/Ctrl=2/Meta=4/Shift=8），传 [] 会被新版 Chrome 判 Invalid parameters。
  const mask = Array.isArray(modifiers) ? modifiers.reduce((n, m) => n | ({ alt: 1, ctrl: 2, meta: 4, shift: 8 }[String(m).toLowerCase()] || 0), 0) : (Number(modifiers) || 0)
  const base = { x: Math.round(rect.x), y: Math.round(rect.y), button: 'left', clickCount: 1, ...(mask ? { modifiers: mask } : {}) }
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
}

async function controlRect(page, expr) {
  return await page.eval(`(() => { const el=${expr}; if(!el) return null; el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height,text:(el.innerText||el.value||'').trim().slice(0,50)}; })()`)
}

async function fillTitle(page, expected) {
  const r = await controlRect(page, `[...document.querySelectorAll('input')].find(x=>/填写作品标题|作品标题/.test(x.placeholder||'')||/填写作品标题/.test(x.getAttribute('aria-label')||''))`)
  if (!r) throw err('title_control_missing', '找不到抖音作品标题输入框')
  await clickRect(page, r)
  await page.eval(`(() => { const el=[...document.querySelectorAll('input')].find(x=>/填写作品标题|作品标题/.test(x.placeholder||'')||/填写作品标题/.test(x.getAttribute('aria-label')||'')); if(!el) return false; el.focus(); el.select(); return true; })()`)
  await page.send('Input.insertText', { text: expected })
  await page.eval(`(() => { const el=[...document.querySelectorAll('input')].find(x=>/填写作品标题|作品标题/.test(x.placeholder||'')||/填写作品标题/.test(x.getAttribute('aria-label')||'')); if(el) el.blur(); return true; })()`)
  const res = await poll(async () => { const s = await snapshot(page); return s.titleValue === expected ? s : null }, { timeoutMs: 5000 })
  if (!res.ok) throw err('title_write_failed', '标题写入后失焦回读不一致')
  return res.value
}

async function fillEditor(page, task) {
  const desc = task.copy.desc
  const tags = task.copy.tags || []
  const focusEditor = async () => await page.eval(`(() => { const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(x=>{const r=x.getBoundingClientRect();return r.width>0&&r.height>0}); if(!ed) return null; ed.scrollIntoView({block:'center'}); ed.focus(); const r=document.createRange(); r.selectNodeContents(ed); const s=getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`)
  if (!(await focusEditor())) throw err('editor_control_missing', '找不到抖音正文编辑框')
  await page.send('Input.insertText', { text: desc })
  const base = await poll(async () => { const s = await snapshot(page); return sameDesc(s, desc) ? s : null }, { timeoutMs: 8000 })
  if (!base.ok) throw err('description_write_failed', '正文写入后回读不一致')
  let snap = base.value
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i], hash = '#' + tag
    await page.send('Input.insertText', { text: (i === 0 ? '\n\n' : ' ') + hash })
    let chosen = null
    for (let k = 0; k < 24; k++) {
      const pick = await page.eval(`(() => { const els=[...document.querySelectorAll('[class*="tag-hash"]')].map(e=>({e,text:((e.innerText||'').trim().split('\\n')[0]||'').trim()})).filter(x=>x.text===${JSON.stringify(hash)} && (()=>{const r=x.e.getBoundingClientRect();return r.width>100&&r.height>15})()); if(!els.length) return null; const r=els[0].e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`)
      if (pick) { chosen = pick; break }
      await new Promise((r) => setTimeout(r, 250))
    }
    if (!chosen) {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      throw err('topic_not_found', '原生话题没有精确候选：' + hash)
    }
    await clickRect(page, chosen)
    const got = await poll(async () => { snap = await snapshot(page); return (snap.editor?.mentions || []).some((m) => String(m).replace(/\s+/g, '') === hash) ? snap : null }, { timeoutMs: 4000 })
    if (!got.ok) throw err('topic_not_applied', '话题点击后没有生效：' + hash)
    snap = got.value
  }
  // 失焦并等 DOM 稳定后回读。
  await page.eval(`(() => { const ed=[...document.querySelectorAll('[contenteditable="true"]')].find(x=>{const r=x.getBoundingClientRect();return r.width>0&&r.height>0}); if(ed) ed.blur(); return true; })()`)
  const final = await poll(async () => { const s = await snapshot(page); return sameDesc(s, desc) && tags.every((t) => (s.editor?.mentions || []).map((m) => String(m).replace(/\s+/g, '')).includes('#' + t)) ? s : null }, { timeoutMs: 5000 })
  if (!final.ok) throw err('editor_readback_failed', '正文/话题失焦回读不一致')
  return final.value
}

async function applyCover(page, file) {
  if (!await page.eval(`[...document.querySelectorAll('.dy-creator-content-modal-wrap')].some(m=>m.offsetWidth && m.innerText.includes('上传封面'))`)) {
    const open = await controlRect(page, `document.querySelector('.cover-Jg3T4p')`)
    if (!open) return { ok: false, code: 'cover_control_missing', error: '找不到封面设置入口' }
    await clickRect(page, open)
  }
  const dlg = await poll(async () => { const s = await page.eval(`(() => { const m=document.querySelector('.dy-creator-content-modal-wrap'); return m&&m.innerText?m.innerText.slice(0,160):'' })()`); return s ? s : null }, { timeoutMs: 6000 })
  if (!dlg.ok) return { ok: false, code: 'cover_dialog_missing', error: '封面设置弹窗没有打开' }
  const inputExpr = `[...document.querySelectorAll('.dy-creator-content-modal-wrap input[type=file]')].find(e=>e.closest('.semi-upload')?.offsetWidth>0 && e.closest('.semi-upload').innerText.includes('点击上传'))`
  let obj
  try { obj = await page.eval(`(() => { const e=${inputExpr}; return e ? (window.__qqbotCoverInputToken = (e.dataset.qqCoverToken = (e.dataset.qqCoverToken || String(Date.now()+Math.random()))), e.dataset.qqCoverToken) : ''; })()`) } catch { obj = '' }
  if (!obj) return { ok: false, code: 'cover_file_input_missing', error: '封面弹窗里找不到明确的上传控件（未使用其它文件控件）' }
  const doc = await page.send('DOM.getDocument', { depth: 1 })
  const found = await page.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: `input[data-qq-cover-token="${obj}"]` })
  if (!found?.nodeId) return { ok: false, code: 'cover_file_input_missing', error: '封面上传控件未能绑定' }
  await page.send('DOM.setFileInputFiles', { files: [file], nodeId: found.nodeId })
  await new Promise(resolve=>setTimeout(resolve,2800))
  const done = await poll(async () => { const r = await page.eval(`(() => { const m=document.querySelector('.dy-creator-content-modal-wrap'); if(!m) return null; const b=[...m.querySelectorAll('button')].find(x=>((x.innerText||'').trim()==='完成')&&!x.disabled); if(!b) return null; const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`); return r || null }, { timeoutMs: 30000 })
  if (!done.ok) return { ok: false, code: 'cover_upload_timeout', error: '封面上传后「完成」一直不可用' }
  await clickRect(page, done.value)
  const closed = await poll(async () => { const closed = await page.eval(`!document.querySelector('.dy-creator-content-modal-wrap')`); return closed ? true : null }, { timeoutMs: 12000 })
  if (!closed.ok) return { ok: false, code: 'cover_save_timeout', error: '点完成后封面弹窗未关闭' }
  const verified = await poll(async () => {
    const s = await snapshot(page)
    const loaded = (s.covers || []).filter((i) => i.complete && i.natural?.[0] > 0).length
    if (loaded >= 2 && !s.flags.coverDetecting && !s.flags.coverFailed) return { good: true, s }
    if (s.flags.coverFailed && !s.flags.coverDetecting) return { good: false, s }
    return null
  }, { timeoutMs: 30000, intervalMs: 500 })
  if (!verified.ok) return { ok: false, code: 'cover_not_ready', error: '封面未完成保存/检测（不把检测中当已保存）' }
  if (!verified.value.good) return { ok: false, code: 'cover_not_ready', error: '封面诊断失败；可能仅是无法回拉私有 CDN 预览，转入视频帧策略', snap: verified.value.s }
  return { ok: true, snap: verified.value.s, method: 'custom', detected: true, saved: true, verified: true }
}

/** 纯选择规则：请求哪帧就选哪帧；缺帧报错，绝不静默改成第 0 帧。 */
export function chooseVideoFrame(frames = [], frameIndex = 1) {
  const requested = Math.floor(Number(frameIndex === undefined || frameIndex === null ? 1 : frameIndex))
  if (!Number.isFinite(requested) || requested < 0) return { ok: false, code: 'invalid_frame_index', error: '视频帧序号必须是非负整数' }
  const chosen = (frames || []).find((f) => f.i === requested)
  if (!chosen) return { ok: false, code: 'video_frame_not_found', error: '平台没有请求的视频帧：' + requested + '；可用帧 ' + (frames || []).map((f) => f.i).join(',') }
  return { ok: true, chosen, requested }
}

/** 平台自带的视频帧封面：点击可用的清晰帧并完成，不截取/伪造平台响应。 */
async function applyVideoFrameCover(page, frameIndex = 1) {
  try {
    if (!(await page.eval(`!!document.querySelector('.dy-creator-content-modal-wrap')`))) {
      const open = await controlRect(page, `document.querySelector('.cover-Jg3T4p')`)
      if (!open) return { ok: false, code: 'cover_control_missing', error: '找不到封面设置入口' }
      await clickRect(page, open)
      const dlg = await poll(async () => await page.eval(`!!document.querySelector('.dy-creator-content-modal-wrap')`), { timeoutMs: 7000 })
      if (!dlg.ok) return { ok: false, code: 'cover_dialog_missing', error: '封面设置弹窗没有打开' }
    }
    const frames = await page.eval(`(()=>[...document.querySelectorAll('.dy-creator-content-modal-wrap .preview-frame-rt7Mc1')].map((e,i)=>{const r=e.getBoundingClientRect();return {i,x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}}).filter(x=>x.w>5&&x.h>5))()`)
    if (!frames.length) return { ok: false, code: 'video_frames_unavailable', error: '平台封面选择器没有可用的视频帧' }
    const picked = chooseVideoFrame(frames, frameIndex)
    if (!picked.ok) return picked
    const { chosen, requested } = picked
    await clickRect(page, chosen)
    await new Promise((r) => setTimeout(r, 900))
    const done = await page.eval(`(()=>{const m=document.querySelector('.dy-creator-content-modal-wrap');if(!m)return null;const b=[...m.querySelectorAll('button')].find(x=>(x.innerText||'').trim()==='完成'&&!x.disabled&&x.getBoundingClientRect().width>0);if(!b)return null;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`)
    if (!done) return { ok: false, code: 'cover_finish_missing', error: '选择视频帧后“完成”按钮不可用' }
    await clickRect(page, done)
    let declinedVerticalPromo = false
    const closed = await poll(async () => {
      // 只设了横封面时，平台会追加“设置竖封面获更多流量 / 暂不设置”的软引导；拒绝并不影响横封面已保存。
      const st = await page.eval(`(()=>{const m=document.querySelector('.dy-creator-content-modal-wrap');if(!m)return {closed:true,promo:false};const b=[...m.querySelectorAll('button')].find(x=>(x.innerText||'').trim()==='暂不设置'&&x.getBoundingClientRect().width>0);if(!b)return {closed:false,promo:false};const r=b.getBoundingClientRect();return {closed:false,promo:true,x:r.x+r.width/2,y:r.y+r.height/2};})()`)
      if (!st.closed && st.promo && !declinedVerticalPromo) { declinedVerticalPromo = true; await clickRect(page, st) }
      return st.closed
    }, { timeoutMs: 25000, intervalMs: 500 })
    if (!closed.ok) return { ok: false, code: 'cover_save_timeout', error: '选择视频帧后封面弹窗未关闭' }
    const snap = await snapshot(page)
    const detected = (snap.covers || []).filter((i) => i.complete && i.natural?.[0] > 0).length >= 2 && !snap.flags.coverDetecting && !snap.flags.coverFailed
    const evidence = { method: 'video_frame', uiClosed: true, requestedFrame: requested, frameIndex: chosen.i, detected, verified: detected, warning: detected ? '' : (snap.flags.coverFailed ? 'frame_selected_but_private_cover_cdn_detection_failed' : (snap.flags.coverDetecting ? 'frame_selected_but_private_cover_preview_pending' : 'frame_selected_but_cover_preview_not_verified')) }
    // “点过完成/弹窗关闭”不是保存证据：实测弹窗关闭后两处封面仍是“选择封面”占位。
    // 只有发布页真的回读出两张有效封面图且没有检测中/失败，才允许标记 verified/saved。
    if (!detected) return { ok: false, code: 'cover_not_verified', error: '已尝试选择视频帧，但发布页没有回读出已保存的封面；未确认，不进入可提交状态', ...evidence, saved: false, snap }
    return { ok: true, snap, ...evidence, saved: true, savedVerified: true }
  } catch (e) { return { ok: false, code: e.code || 'video_frame_cover_failed', error: String(e.message || e).slice(0, 200) } }
}

async function requireAccount(page,target,task) {
  const account=await accountOnPage(page,target)
  if(!account.ok) throw err(account.code,account.error)
  if(!matchingAccount(account,task)) throw err('account_mismatch','已核实绑定页与任务账号不同，暂停操作')
}
function matchingAccount(acct,task) {
  return acct.ok && accountRefOf('douyin',acct.accountId)===task.accountRef
}

// Only use the unique video input in a bound, empty creator upload page.
export async function uploadFromBlank(page,target,task,file){
  await requireAccount(page,target,task)
  if(sha256File(file)!==task.masterHash) throw err('master_hash_mismatch','上传前文件已变化')
  const doc=await page.send('DOM.getDocument',{depth:1})
  const {nodeIds}=await page.send('DOM.querySelectorAll',{nodeId:doc.root.nodeId,selector:'input[type="file"]:not([disabled]):is([accept*="video" i],[accept*=".mp4" i])'})
  if(nodeIds?.length!==1) throw err('video_input_ambiguous','没有唯一的视频上传框，保留原页面')
  const empty=await page.eval(`location.origin==='https://creator.douyin.com' && /[/]content[/]upload[/]?$/.test(location.pathname) && !Array.from(document.querySelectorAll('input[type=file]')).some(e=>e.files?.length)`)
  if(empty!==true) throw err('upload_not_empty','当前页面已有文件或已离开上传页')
  await page.send('DOM.setFileInputFiles',{nodeId:nodeIds[0],files:[file]})
  const done=await poll(async()=>{
    let state
    try {state=await snapshot(page)} catch(e){if(/context.*destroyed|context.*not found/i.test(e.message))return null; throw e}
    if(!state)return null
    if(state.origin!=='https://creator.douyin.com')throw err('wrong_target','绑定页面已切换，暂停上传')
    if(state.loginRequired)throw err('login_required','创作者页面正在要求登录')
    if(state.flags?.uploadFailed)throw err('upload_failed','平台提示上传失败，请检查当前稿件')
    return state.pageKind==='publish'&&state.hasTitle&&state.hasEditor&&state.flags?.hasUploadedVideo&&!state.flags.uploading ? state : null
  },{timeoutMs:180000,intervalMs:1000})
  if(!done.ok) throw err('upload_pending','未确认上传完成，请核对原页，勿重复上传')
  await requireAccount(page,target,task)
  return done.value
}

/** 新稿上传调用拿到已编辑页时，只有本任务已有 draftId 才允许继续；否则是其它任务的页面。 */
export function isUnownedPublishPage(snap, task, args = {}) {
  return snap?.pageKind === 'publish' && args.uploadVideo === true && !task?.draftId && !task?.submitIntent && !task?.platformId
}

export async function prepareDraft(ctx, { task, manifest, args = {} }) {
  if (Array.isArray(args.allowedVideoDurations) && args.allowedVideoDurations.length) { /* 保留扩展点：仅页面时长辅证 */ }
  if (args.uploadVideo===true && args.applyCover!==true) return { ok: false, code: 'cover_required', error: '上传新稿必须同时明确选择封面（applyCover:true）；不会先上传再用默认封面提交' }
  if (args.applyCover===true && manifest?.assets?.coverPath && manifest?.coverHash && sha256File(manifest.assets.coverPath).toUpperCase()!==String(manifest.coverHash).toUpperCase())
    return { ok:false, code:'cover_changed', error:'封面文件在准备期间已改变，请重新核对封面版本' }
  try {
    return await withBoundPage(ctx, task, args, async (page, target) => {
      await requireAccount(page,target,task)
      let snap0 = await snapshot(page)
      // 新任务还没有自己的 draftId，却拿到别的任务刚上传完的编辑页：绝不能接着改它的文案/封面。
      if (isUnownedPublishPage(snap0,task,args))
        return { ok:false, code:'draft_claimed_by_other', error:'绑定页是已完成上传的草稿，但本任务没有自己的 draftId；拒绝接管或覆盖，请重新取得独立上传页' }
      if (snap0.pageKind==='upload' && args.uploadVideo===true && !snap0.loginRequired) {
        if(snap0.flags?.uploading || snap0.flags?.hasUploadedVideo || task.submitIntent || task.platformId || task.draftId) throw err('draft_exists','已有稿件或正在上传，请继续原任务')
        const old=await readPlatformWork(page,task)
        if(old.ok || old.code!=='work_not_found') throw err(old.ok?'already_submitted_on_platform':old.code,'请先核对作品管理中的已有稿件或登录状态')
        snap0=await uploadFromBlank(page,target,task,args.file)
      }
      if (snap0.loginRequired) return { ok: false, code: 'login_required', error: '抖音登录已失效，请在已绑定页面人工重新登录' }
      if (snap0.pageKind !== 'publish') return { ok: false, code: 'draft_page_not_publish', error: '绑定页面当前不在作品发布编辑页（' + snap0.pageKind + '）' }
      let snap = snap0
      let coverEvidence = null
      if (args.applyCover === true) {
        const strategy = String(args.coverStrategy || ctx?.options?.coverStrategy || 'auto')
        let cr = { ok: true, skipped: true }
        if (strategy !== 'video_frame') cr = await applyCover(page, manifest.assets.coverPath)
        if (cr.ok && !cr.skipped) { snap = cr.snap; coverEvidence = { method: 'custom', saved: true, verified: true, detected: true, at: Date.now() } }
        if (!cr.ok || cr.skipped) {
          if (!cr.skipped && strategy === 'custom') return { ok: false, code: cr.code, error: cr.error, coverEvidence: { method:'custom', saved:false, verified:false, error:cr.code||'custom_unavailable', at:Date.now() } }
          const fb = await applyVideoFrameCover(page, args.frameIndex ?? ctx?.options?.frameIndex ?? 1)
          if (!fb.ok) return { ok: false, code: fb.code, error: fb.error, coverFailure: cr.code, coverEvidence: { method:'video_frame', saved:false, verified:false, uiClosed:fb.uiClosed===true, frameIndex:fb.frameIndex, requestedFrame:fb.requestedFrame, detected:false, fallbackFrom:cr.code||'custom_unavailable', warning:fb.warning||'', error:fb.code, at:Date.now() } }
          snap = fb.snap
          coverEvidence = { method: 'video_frame', saved: fb.saved===true, savedVerified: fb.savedVerified===true, uiClosed: true, verified: fb.verified===true, frameIndex: fb.frameIndex, requestedFrame: fb.requestedFrame, detected: fb.detected, fallbackFrom: cr.code || 'custom_unavailable', warning: fb.warning || '', at: Date.now() }
        }
      }
      if (coverEvidence) coverEvidence = { ...coverEvidence, copyHash: task.copyHash, coverHash: String(manifest.coverHash || '').toUpperCase(), targetId: target.id, draftId: 'douyin-cdp:' + target.id, observedAt: Date.now() }
      if (args.apply === true) {
        const d0 = draftDiff(snap, task, { requireCover: false })
        if (d0.includes('title_control_missing') || d0.includes('editor_control_missing')) return { ok: false, code: d0.includes('title_control_missing') ? 'title_control_missing' : 'editor_control_missing', error: '页面异步渲染后找不到明确的标题/正文控件，未写入' }
        try {
          if (snap.titleValue !== task.copy.title) snap = await fillTitle(page, task.copy.title)
          if (!sameDesc(snap, task.copy.desc) || !task.copy.tags.every((t) => (snap.editor?.mentions || []).map((x) => String(x).replace(/\s+/g, '')).includes('#' + t))) snap = await fillEditor(page, task)
        } catch (e) { return { ok: false, code: e.code || 'draft_write_failed', error: e.message || '草稿填写失败' } }
      }
      const problems = draftDiff(snap, task)
      const blocking = blockingProblems(problems, coverEvidence, { copyHash: task.copyHash, coverHash: manifest.coverHash, targetId: target.id, draftId: 'douyin-cdp:' + target.id })
      const state = cleanState(snap, problems, { targetId: target.id, pageUrl: snap.href, coversCount: (snap.covers || []).filter((i) => i.complete && i.natural?.[0] > 0).length, blockingProblems: blocking, readyForPublish: blocking.length === 0, coverEvidence })
      const ready = blocking.length === 0
      const fmsg = { title_mismatch: '标题未写入/不一致', description_mismatch: '正文未写入/不一致', native_topics_missing: '原生话题未全部生效', cover_not_saved: '封面未保存/预览不可见', cover_detecting: '封面检测中', cover_failed: '封面诊断失败（CDN 私有图预览不可达）', upload_or_transcode_pending: '上传/转码未完成', publishing_in_progress: '发布处理中' }
      const envNote = problems.length ? '；' + problems.map((p) => fmsg[p] || p).join('、') : ''
      const coverOnlyWarning = ready && problems.some((p) => COVER_WARNINGS.has(p))
      const coverNote = coverOnlyWarning && coverEvidence?.saved === true ? (coverEvidence?.method === 'custom' ? '；自定义封面已保存并回读有效图片' : '；视频帧封面已保存并回读有效图片，原始诊断告警保留') : ''
      const readyText = '标题/正文/原生话题/上传已就绪' + coverNote + '，等待运营者确认或授权后提交'
      return { ok: true, draftId: 'douyin-cdp:' + target.id, phase: ready ? 'awaiting_operator_confirmation' : 'prepared', draftState: state, adapterData: { targetId: target.id, cdpUrl: cdpBaseUrl(ctx, task, args), ...(coverEvidence ? { coverEvidence } : {}) }, detail: ready ? readyText + envNote : '已绑定草稿，但尚未就绪' + envNote, msg: ready ? '抖音稿已备好：' + readyText : '抖音草稿已绑定，但尚未就绪' + envNote }
    })
  } catch (e) { return { ok: false, code: e.code || 'draft_prepare_failed', error: e.message || '抖音草稿准备失败' } }
}

/** 提交前无副作用预检：不消耗提交意图，不点击发布。 */
export async function preflightSubmit(ctx, { task, manifest, args = {} }) {
  try {
    return await withBoundPage(ctx, task, args, async (page, target) => {
      const acct = await accountOnPage(page, target)
      if (!acct.ok) return { ...acct, requiresOperator: acct.needLogin || acct.code==='no_permission' }
      if (!matchingAccount(acct,task)) throw err('account_mismatch','当前登录账号与原任务不符')
      const existing = await readPlatformWork(page, task)
      if (existing.ok) return { ok: false, code: 'already_submitted_on_platform', error: '平台已有这道母版的作品记录，禁止重复发布', existing }
      if (existing.code !== 'work_not_found') return existing
      const snap = await snapshot(page)
      if (snap.loginRequired) return { ok: false, code: 'login_required', error: '抖音登录已失效，请重新登录后再提交', requiresOperator: true }
      if (snap.pageKind !== 'publish') return { ok: false, code: 'draft_page_not_publish', error: '绑定页面当前不在作品发布编辑页，未点击发布' }
      const problems = draftDiff(snap, task)
      const coverEvidence = task.adapterData?.coverEvidence || task.draftState?.coverEvidence || null
      const blocking = blockingProblems(problems, coverEvidence, { copyHash: task.copyHash, coverHash: manifest.coverHash, targetId: target.id, draftId: 'douyin-cdp:' + target.id })
      if (blocking.length) return { ok: false, code: 'draft_not_ready', error: '草稿仍有关键项未就绪，未点击发布：' + blocking.join('、'), problems }
      return { ok: true, targetId: target.id, coverWarnings: problems.filter((p) => COVER_WARNINGS.has(p)), coverEvidence }
    })
  } catch (e) { return { ok: false, code: e.code || 'preflight_failed', error: String(e.message || e).slice(0, 240) } }
}

/**
 * 只在已绑定页面执行一次真实发布点击。若平台要求本人验证，立即返回 verification_required，
 * 不填验证码、不绕过、不重复点击；验证完成后由 query/resume 回读真实作品记录。
 */
export async function submit(ctx, { task, manifest, args = {} }) {
  let clickStarted = false
  try {
    return await withBoundPage(ctx, task, args, async (page, target) => {
      const acct = await accountOnPage(page, { url: 'https://creator.douyin.com/' })
      if (!acct.ok) return { ...acct, outcome:'definite_failure', beforeClick:true }
      if (!matchingAccount(acct,task)) throw err('account_mismatch','当前登录账号与原任务不符')
      const existing = await readPlatformWork(page, task)
      if (!existing.ok && existing.code!=='work_not_found') return {outcome:'definite_failure',beforeClick:true,code:existing.code,error:'作品列表核验失败，未点击发布'}
      if (existing.ok) return { outcome: 'accepted', platformId: existing.platformId, url: existing.url, reviewStatus: existing.reviewStatus, coverUri: existing.coverUri || '', submittedAt: existing.createTime ? existing.createTime * 1000 : Date.now(), evidence: existing.evidence }
      const snap = await snapshot(page)
      const coverEvidence = task.adapterData?.coverEvidence || task.draftState?.coverEvidence || null
      const blocking = blockingProblems(draftDiff(snap, task), coverEvidence, { copyHash: task.copyHash, coverHash: manifest.coverHash, targetId: target.id, draftId: 'douyin-cdp:' + target.id })
      if (snap.pageKind !== 'publish' || blocking.length || snap.flags.publishing || snap.flags.uploading) return { outcome: 'definite_failure', beforeClick:true, code: 'draft_not_ready', error: '点击前复核未通过：页面/上传/关键字段尚未就绪' }
      await page.eval(`(()=>{const es=[...document.querySelectorAll('button')].filter(e=>(e.innerText||'').trim()==='发布'&&e.className.includes('primary'));if(es.length===1)es[0].scrollIntoView({block:'center'});})()`)
      await new Promise((r) => setTimeout(r, 800))
      const btn = await page.eval(`(()=>{const es=[...document.querySelectorAll('button')].filter(e=>(e.innerText||'').trim()==='发布'&&e.className.includes('primary'));if(es.length!==1)return {n:es.length};const e=es[0],r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);return {n:1,x,y,vw:innerWidth,vh:innerHeight,disabled:!!e.disabled,hit:hit===e||e.contains(hit)};})()`)
      if (btn.n !== 1 || btn.disabled || !btn.hit || btn.y < 0 || btn.y > btn.vh) return { outcome: 'definite_failure', beforeClick:true, code: 'publish_button_unavailable', error: '找不到可见且可点击的发布按钮，未提交' }
      clickStarted = true
      await clickRect(page, btn)
      const clickedAt = Date.now()
      let errorText = ''
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 500))
        const s = await page.eval(`({url:location.href,text:document.body.innerText.slice(-1800)})`)
        const kind = verificationKind(s.text)
        if (kind) return {
          outcome: 'verification_required', code: 'platform_verification_required',
          error: '平台要求本人完成身份验证（' + (kind === 'qr' ? '抖音 App 扫码' : kind === 'sms' ? '短信验证码' : '刷脸') + '）；请在绑定的创作者页面由运营者完成，然后只读查询，禁止重复提交',
          verification: { kind, methods: kind === 'sms' ? ['sms', 'face', 'qr'] : [kind], phoneMasked: kind === 'sms' ? (s.text.match(/1[3-9]\d\**\d{2}/)?.[0] || '') : '', pageUrl: s.url.split('?')[0], clickedAt },
          evidence: { source: 'bound creator publish DOM after real click', at: Date.now(), clickedAt, kind },
        }
        const err = s.text.match(/服务器\/网络开小差了[^\n]*|发布失败[^\n]*|提交失败[^\n]*|封面设置失败[^\n]*/)
        if (err && !/正在发布/.test(s.text.slice(-80))) errorText = err[0].slice(0, 160)
        if (/\/(content\/manage|content\/manage\/)/.test(s.url) || /发布成功|作品发布成功/.test(s.text)) {
          const work = await readPlatformWork(page, task)
          if (work.ok) return { outcome: 'accepted', platformId: work.platformId, url: work.url, reviewStatus: work.reviewStatus, coverUri: work.coverUri || '', submittedAt: work.createTime ? work.createTime * 1000 : Date.now(), evidence: work.evidence }
        }
      }
      const late = await readPlatformWork(page, task)
      if (late.ok) return { outcome: 'accepted', platformId: late.platformId, url: late.url, reviewStatus: late.reviewStatus, coverUri: late.coverUri || '', submittedAt: late.createTime ? late.createTime * 1000 : Date.now(), evidence: late.evidence }
      if (late.code !== 'work_not_found' || /网络|服务器|超时|稍后再试/.test(errorText)) return {
        outcome:'unknown', code:late.code==='work_not_found'?'submit_outcome_unknown':late.code,
        error:late.code==='work_not_found'?'点击后网络异常，尚无作品回执，请只读核对原稿':late.error,
        evidence:{source:'bound creator publish DOM after real click',at:Date.now(),clickedAt}
      }
      if (errorText) return { outcome: 'definite_failure', code: 'douyin_publish_rejected', error: errorText, evidence: { source: 'bound creator publish DOM after real click', at: Date.now(), clickedAt } }
      return { outcome: 'unknown', code: 'submit_outcome_unknown', error: '点击发布后未获得明确回执或验证提示；只读查询，禁止重复点击', evidence: { source: 'bound creator publish DOM after real click', at: Date.now(), clickedAt } }
    })
  } catch (e) { return { outcome: clickStarted?'unknown':'definite_failure', beforeClick:!clickStarted, code: e.code || (clickStarted?'submit_outcome_unknown':'preclick_failed'), error: String(e.message || e).slice(0, 240) } }
}

/** 只读回读绑定页与真实作品列表；不点发布、不猜其他 tab。 */
export async function query(ctx, { task }) {
  try {
    return await withBoundPage(ctx, task, {}, async (page, target) => {
      const snap = await snapshot(page)
      const problems = draftDiff(snap, task)
      const blocking = blockingProblems(problems, task.draftState?.coverEvidence || task.adapterData?.coverEvidence, { copyHash: task.copyHash, targetId: target.id, draftId: 'douyin-cdp:' + target.id })
      const state = cleanState(snap, problems, { targetId: target.id, pageUrl: snap.href, blockingProblems: blocking })
      if (snap.loginRequired) return { ok: false, code: 'login_required', error: '抖音登录已失效，无法回读页面' }
      await requireAccount(page,target,task)
      // 先读真实平台作品列表；即使页面仍停在编辑页，已有回执也能升级状态并阻止再投。
      const work = await readPlatformWork(page, task)
      const binding = { targetId: target.id, cdpUrl: cdpBaseUrl(ctx, task, {}) }
      // 管理页的 draftDiff 必然缺编辑控件；它是作品回执页，不是草稿快照。
      // 只附上发布编辑页的真实快照，避免把先前封面/文案证据覆盖成管理页的假告警。
      if (work.ok) return { ...work, ...(snap.pageKind === 'publish' ? { draftState: state } : {}), draftId: 'douyin-cdp:' + target.id, adapterData: binding }
      if (work.code !== 'work_not_found') return work
      if (snap.pageKind === 'publish') {
        const awaiting = blocking.length === 0
        return { ok: true, status: awaiting ? 'awaiting_operator_confirmation' : 'not_submitted', reviewStatus: awaiting ? 'awaiting_operator_confirmation' : 'draft_with_differences', publicVerified: false, draftState: state, draftId: 'douyin-cdp:' + target.id, adapterData: binding, evidence: { source: 'bound creator publish DOM (read-only)', at: Date.now(), pageKind: snap.pageKind, problems, flags: snap.flags, publicVerified: false } }
      }
      if (snap.pageKind === 'manage') {
        return { ok: true, status: 'unknown', reviewStatus: 'needs_platform_readback', publicVerified: false, adapterData: binding, evidence: { source: 'bound creator manage DOM (read-only)', at: Date.now(), note: '管理页未找到与本任务标题/创建时间对应的作品列表记录，不把泛化提示当成功' } }
      }
      if (snap.pageKind === 'upload') return { ok: true, status: 'uploading', reviewStatus: 'upload_page', publicVerified: false, adapterData: binding, evidence: { source: 'bound creator upload DOM (read-only)', at: Date.now() } }
      return { ok: true, status: 'unknown', reviewStatus: 'unbound_page_kind:' + snap.pageKind, publicVerified: false, adapterData: binding, evidence: { source: 'bound creator DOM (read-only)', at: Date.now(), pageKind: snap.pageKind } }
    })
  } catch (e) {
    // Only the saved replacement binding may supply a receipt. Never rebind a draft for writing.
    if (e.code === 'target_not_found' && ctx.options?.targetId &&
        ctx.options.targetId !== task.adapterData?.targetId && ctx.options.cdpUrl) {
      try {
        return await withBoundPage(ctx, null, {}, async (page, target) => {
          await requireAccount(page, target, task)
          const r = await readPlatformWork(page, task)
          return r.ok ? { ...r, adapterData: { cdpUrl: ctx.options.cdpUrl, targetId: target.id } } : r
        })
      } catch (next) { e = next }
    }
    return { ok: false, code: e.code || 'query_failed', error: e.message || '抖音页面回读失败' }
  }
}

/** 保留辅助入口：只读诊断。 */
export async function inspectBound(ctx, task, args = {}) {
  try { return await withBoundPage(ctx, task, args, async (page, target) => ({ ok: true, target: { id: target.id, url: target.url.split('?')[0] }, snapshot: await snapshot(page) })) } catch (e) { return { ok: false, code: e.code || 'inspect_failed', error: e.message || '页面诊断失败' } }
}
