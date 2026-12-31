import {exclusive,targetKey,sameAccount} from '../douyin-ledger.mjs'
import {requireOutbound} from '../ha-outbound.mjs'
// 抖音平台适配 —— 登录走"官方页面 + 二维码 + 手工确认"，不伪造登录、不爆破接口。
// 写操作说明：旧版只有 a_bogus 的评论写请求会被 ticket-guard 拒绝（403）。现支持运营者从已登录
// 浏览器导出一次 ticket-guard 材料到运行时 SIGNING_KEY_FILE，本机用短期票据 + HMAC/dtrait 重签；
// 材料缺失时仍回退旧链路并如实报失败。所有写操作过 pacing 闸门，不并发刷。定位：
//   1) 给出可以扫的码（官方登录页）与登录状态检测；
//   2) 把"要上传什么"准备好，交给创作者中心网页上传（一键打开）；
//   3) 所有写操作都过 pacing 闸门，绝不并发刷。
import { unlinkSync, renameSync, existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import https from 'node:https'
import http from 'node:http'
import http2 from 'node:http2'
import { randomUUID, createHash, createHmac } from 'node:crypto'
import { gate, noteRisk, looksLikeRisk, platformState } from './pacing.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PLATFORM = 'douyin'

// ── v39 统一结果分类：区分授权、权限、风控/限流、网络、非 JSON、结构变化、模型、结果未知等 ──
// 兼容旧调用方：仍保留 ok / error / needLogin / needCookie / risk / cooling 等字段。
export const DOUYIN_RESULT_META = {
  ok: { retryable: false, action: '' },
  missing_credential: { retryable: false, action: '去账号管理粘贴抖音 Cookie' },
  not_logged_in: { retryable: false, action: '平台明确未登录：去账号管理重新授权' },
  credential_changed: { retryable: true, action: '凭据在任务中变化，已暂停；确认同一账号后下一轮有限恢复' },
  identity_unknown: { retryable: false, action: '无法确认仍是同一账号，已暂停；请到账号管理重新检测' },
  account_mismatch: { retryable: false, action: '检测到账号已切换，已停止；旧账号内容不会发给新账号' },
  no_permission: { retryable: false, action: '登录有效但评论请求被拒；查看账号评论权限或手动处理' },
  risk_control: { retryable: true, action: '触发平台验证/风控，按官方流程处理并等待冷却' },
  rate_limited: { retryable: true, action: '平台限流，等待冷却后再试' },
  network: { retryable: true, action: '网络异常，稍后自动重试' },
  non_json: { retryable: false, action: '接口返回非 JSON，可能触发验证或页面结构变化；先核对' },
  schema_changed: { retryable: false, action: '接口结构变化，先核对' },
  model_failed: { retryable: true, action: '模型生成失败，本轮未发送' },
  result_unknown: { retryable: false, action: '已发未确认，先核对作品评论区，勿重复发送' },
  missing_receipt: { retryable: false, action: '平台响应缺少评论回执，先核对，勿重复发送' },
  draft_failed: { retryable: false, action: '草稿持久化失败，未发送；检查磁盘后重试' },
  receipt_save_failed: { retryable: false, action: '已发送但回执写入失败；先核对台账，勿重复发送' },
  invalid_input: { retryable: false, action: '参数不完整' },
  signer_unavailable: { retryable: false, action: '本地签名库不可用' },
  signer_precheck_failed: { retryable: false, action: '发送前的本地签名/预检失败，请求未发出；修复后可用原草稿重试' },
  signer_account_mismatch: { retryable: false, action: '签名材料与当前 Cookie 账号不匹配，拒绝发送；请为当前账号重新导出材料' },
  ticket_invalid: { retryable: false, action: '平台明确拒绝当前 ticket-guard 票据；重新授权并导出同一账号材料后再试，勿当作普通无权限' },
  platform_error: { retryable: true, action: '平台暂时异常，稍后再试' },
  unknown: { retryable: false, action: '无法确认状态，先核对' },
}

export function makeResult(reason, extra = {}) {
  const key = String(reason || 'unknown')
  const meta = DOUYIN_RESULT_META[key] || DOUYIN_RESULT_META.unknown
  const ok = key === 'ok'
  return {
    ...extra,
    ok,
    reason: key,
    stage: String(extra.stage || ''),
    retryable: extra.retryable !== undefined ? !!extra.retryable : meta.retryable,
    wroteRequest: extra.wroteRequest === true,
    rejected: extra.rejected === true,
    confirmed: extra.confirmed === true,
    receipt: extra.receipt ? String(extra.receipt) : '',
    checkedAt: Number(extra.checkedAt) || Date.now(),
    accountTag: String(extra.accountTag || ''),
    action: String(extra.action || meta.action || ''),
    error: String(extra.error || ''),
  }
}

function __hashTag(v) {
  return createHash('sha256').update(String(v || '')).digest('hex').slice(0, 10)
}

/** 匿名账号标识（只用于本机区分是否同一账号，不暴露 Cookie/用户 ID）。 */
export function cookieIdentity(ck) {
  if (!ck || !ck.raw) return { known: false, key: '', tag: '', source: '' }
  const m = ck.map || {}
  const stable = m.uid_tt || m.uid_tt_ss || m.sec_uid || m.sec_user_id || ''
  if (stable) {
    const key = 'uid:' + __hashTag(stable)
    return { known: true, key, tag: 'dy-' + __hashTag(key).slice(0, 8), source: 'uid' }
  }
  const sess = m.sessionid || m.sessionid_ss || m.sid_tt || ''
  if (sess) {
    const key = 'sess:' + __hashTag(sess)
    return { known: true, key, tag: 'dy-' + __hashTag(key).slice(0, 8), source: 'session' }
  }
  return { known: false, key: '', tag: 'dy-' + __hashTag(ck.raw).slice(0, 8), source: 'raw' }
}
export function accountIdentityOf(ck) { return cookieIdentity(ck) }
export function accountTag(root) {
  try { return cookieIdentity(loadCookie(root)).tag } catch { return '' }
}

// 仅测试注入传输层（正常运行时为 null，仍走 netText 直连/代理）。
let __transport = null
export function _setTransport(fn) { __transport = typeof fn === 'function' ? fn : null }

function classifyHttpFailure(httpStatus, text, stage, tag, headers = {}) {
  const t = String(text || '')
  const base = { stage, accountTag: tag, httpStatus }
  if (httpStatus === 401) {
    return makeResult('not_logged_in', { ...base, needLogin: true, needCookie: true, wroteRequest: true, error: '平台返回 HTTP 401：登录态已失效，需要重新授权' })
  }
  if (httpStatus === 403) {
    const hs = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), v]))
    const guard = String(hs['bd-ticket-guard-result'] ?? hs['bd-ticket-guard-error-code'] ?? '').trim()
    if (guard && guard !== '0') {
      return makeResult('ticket_invalid', { ...base, wroteRequest: true, rejected: true, ticketGuardResult: guard.slice(0, 24), error: '平台拒绝当前 ticket-guard 票据（码 ' + guard.slice(0, 24) + '）；登录未必失效，请为当前账号重新导出签名材料' })
    }
    if (/验证|验证码|captcha|风控|verify|安全/i.test(t)) {
      return makeResult('risk_control', { ...base, risk: true, wroteRequest: true, error: '平台要求验证/触发风控（HTTP 403），按官方流程处理' })
    }
    return makeResult('no_permission', { ...base, wroteRequest: true, error: '平台返回 HTTP 403：登录未必失效，可能是无评论权限或被平台拒绝' })
  }
  if (httpStatus === 429 || httpStatus === 412) {
    return makeResult('rate_limited', { ...base, cooling: true, wroteRequest: true, error: '平台限流（HTTP ' + httpStatus + '），等待冷却后再试' })
  }
  if (httpStatus >= 500) {
    return makeResult('platform_error', { ...base, wroteRequest: true, error: '平台服务异常（HTTP ' + httpStatus + '）' })
  }
  if (looksLikeRisk(httpStatus, t)) {
    return makeResult('risk_control', { ...base, risk: true, wroteRequest: true, error: '平台风控/验证（HTTP ' + httpStatus + '）' })
  }
  return makeResult('platform_error', { ...base, wroteRequest: true, error: '平台返回 HTTP ' + httpStatus })
}

export const LOGIN_URL = 'https://www.douyin.com/'
// 2026-10-27 实测：creator.douyin.com / sso.douyin.com 在这台机器上 UND_ERR_CONNECT_TIMEOUT，
// but www.douyin.com/creator-micro/* 是 200 可达 ⇒ 统一走 www 前缀，链接才点得开。
// 2026-10-27：www.douyin.com/creator-micro/* 已全部 404（抖音把创作平台迁到 creator 域名）；
// 链接是给**浏览器**开的（宿主直连 creator 域名超时无所谓，浏览器走自己的通道）
export const CREATOR_URL = 'https://creator.douyin.com/creator-micro/home'
export const UPLOAD_URL = 'https://creator.douyin.com/creator-micro/content/upload'
export const COOKIE_FILE = (root) => join(root, 'douyin-cookie.json')
export const SIGNING_KEY_FILE = (root) => join(root, 'douyin-signing-key.json')

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 二维码：把官方地址编成 SVG（本地生成，不联网、不经过任何第三方）。 */
export async function qrSvg(text, opts = {}) {
  // vendored：.qqbot-extensions/vendor/qrcode（装在宿主可读位置，不依赖 node_modules 链）
  const vendored = join(HERE, '..', '..', 'vendor', 'qrcode', 'node_modules', 'qrcode', 'lib', 'index.js')
  const cands = [vendored, 'qrcode']
  let lastQrError = ''
  for (const c of cands) {
    try {
      const spec = c === 'qrcode' ? c : pathToFileURL(vendored).href
      const mod = await import(spec)
      const Q = mod.default || mod
      const svg = await Q.toString(String(text), {
        type: 'svg',
        margin: Number(opts.margin ?? 1),
        errorCorrectionLevel: opts.level || 'M',
        width: Number(opts.width || 260),
      })
      return { ok: true, svg }
    } catch (e) {
      lastQrError = e.message
    }
  }
  return { ok: false, error: `二维码库不可用：${lastQrError || 'qrcode 未安装'}`, url: String(text) }
}

/** 登录信息：给面板直接用（url + svg + 说明）。 */
export async function loginInfo() {
  const qr = await qrSvg(LOGIN_URL)
  return {
    platform: PLATFORM,
    label: '抖音',
    url: LOGIN_URL,
    creatorUrl: CREATOR_URL,
    uploadUrl: UPLOAD_URL,
    qr,
    howto: [
      '浏览器登录 douyin.com（抖音不开放扫码登录接口，硬算会被判风控）；',
      '用 Cookie-Editor 导出，或 F12 → Network → 任意请求 → 复制 Cookie 值：',
      '　· Cookie-Editor 的 Export As → Header String / JSON / Netscape 三种都能直接粘；',
      '　· 手抄也能用：`a=1; b=2; …` 这种 Header String 形式；',
      '把导出内容整段粘到下面输入框（JSON 数组、制表符表格都认），点「保存 Cookie」。',
    ],
    why: '这里只负责账号与互动。抖音投稿走 publish_center：持久专窗上传、选封面、运营者授权后点一次并回读作品；不要照旧提示手动另开网页重传。',
  }
}

export function loadCookie(root) {
  try {
    const f = COOKIE_FILE(root)
    if (!existsSync(f)) return null
    const j = JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
    if (!j || typeof j !== 'object') return null
    const raw = String(j.cookie || j.raw || '').trim()
    if (!raw) return null
    const pairs = raw
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const i = s.indexOf('=')
        return i > 0 ? { name: s.slice(0, i).trim(), value: s.slice(i + 1).trim() } : null
      })
      .filter((x) => x && x.name)
    const map = {}
    for (const p of pairs) map[p.name] = p.value
    const hasSid = pairs.some((p) => /^(sessionid|sessionid_ss|sid_tt)$/.test(p.name))
    return { raw, map, pairs, hasSid, savedAt: Number(j.savedAt || 0), note: String(j.note || '') }
  } catch {
    return null
  }
}

/**
 * 三种粘贴格式都认：
 *  1) Header String —— `a=1; b=2; ...`
 *  2) Cookie-Editor 的 JSON —— [{domain,name,value,...}, ...] / {"a":"1"} / {cookies:[...]}
 *  3) Netscape —— 制表符分隔七列，`#HttpOnly_` 前缀行也算
 * 返回 { ok, header, pairs, format, hasSid } 或 { ok:false, error }
 */
export function parseCookieInput(input) {
  let raw = String(input || '')
    .replace(/^\uFEFF/, '')
    .trim()
  if (!raw) return { ok: false, error: 'Cookie 是空的' }
  // 有人会把整段请求头粘进来，先切出 Cookie: 那一行的值
  const cookieLine = raw.match(/^cookie:\s*(.+)$/im)
  if (cookieLine) raw = cookieLine[1].trim()
  if (/HTTP\/1\.1|^(GET|POST|Host:|Accept:)/im.test(raw)) {
    return { ok: false, error: '这看起来是整段请求头，请只粘 Cookie 的值（或 Cookie-Editor 导出）' }
  }

  const META = new Set(['domain', 'path', 'expires', 'secure', 'httponly', 'samesite', 'hostonly', 'session', 'expirationdate', 'storeid'])
  const pairs = []
  const push = (name, value) => {
    const n = String(name || '').trim()
    if (!n) return
    if (META.has(n.toLowerCase())) return
    pairs.push({ name: n, value: String(value ?? '') })
  }

  let format = ''
  const looksJson = /^[[{]/.test(raw)
  if (looksJson) {
    try {
      const j = JSON.parse(raw)
      const arr = Array.isArray(j) ? j : Array.isArray(j.cookies) ? j.cookies : null
      if (arr) {
        for (const c of arr) if (c && c.name) push(c.name, c.value)
        format = 'json-array'
      } else if (j && typeof j === 'object') {
        for (const [k, v] of Object.entries(j)) {
          if (v && typeof v === 'object' && 'value' in v) push(k, v.value)
          else if (typeof v === 'string') push(k, v)
        }
        format = 'json-map'
      }
    } catch {
      return { ok: false, error: 'JSON 解析失败：检查是不是完整的数组/对象（Cookie-Editor 的 JSON 导出）' }
    }
  }

  if (!format && /\t/.test(raw)) {
    for (const line of raw.split(/\r?\n/)) {
      let ln = line.trim()
      if (!ln) continue
      if (ln.startsWith('#HttpOnly_')) ln = ln.slice('#HttpOnly_'.length)
      else if (ln.startsWith('#')) continue
      const cols = ln.split('\t')
      if (cols.length >= 7) push(cols[5], cols[6])
    }
    if (pairs.length) format = 'netscape'
  }

  if (!format) {
    for (const seg of raw.split(/;|\r?\n/)) {
      const s = seg.trim()
      if (!s) continue
      const i = s.indexOf('=')
      if (i > 0) push(s.slice(0, i), s.slice(i + 1))
    }
    if (pairs.length) format = 'header'
  }

  if (!pairs.length) {
    return { ok: false, error: '没解析出任何 cookie：支持 Header String（a=1; b=2）、Cookie-Editor 的 JSON、Netscape 三种' }
  }
  // 同名去重（后者优先）
  const map = new Map()
  for (const p of pairs) map.set(p.name, p.value)
  const list = [...map.entries()].map(([name, value]) => ({ name, value }))
  const header = list.map((p) => `${p.name}=${p.value}`).join('; ')
  const hasSid = list.some((p) => /^(sessionid|sessionid_ss|sid_tt|s_v_web_id)$/.test(p.name))
  return { ok: true, header, pairs: list, format, hasSid }
}

export function saveCookie(root, rawCookie, note = '') {
  const parsed = parseCookieInput(rawCookie)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const raw = parsed.header
  if (raw.length < 20) return { ok: false, error: '只解析出 ' + raw.length + ' 个字符，Cookie 可能不全（至少要含 sessionid）' }
  const f = COOKIE_FILE(root)
  const tmp = f+'.tmp-'+randomUUID()
  try {
    mkdirSync(dirname(f), { recursive: true })
    const prior = loadCookie(root)
    if (existsSync(f) && prior?.raw !== raw) {
      try {
        writeFileSync(`${f}.bak-${Date.now()}`, readFileSync(f, 'utf8'), {mode:0o600, flag:'wx'})
      } catch {}
    }
    writeFileSync(
      tmp,
      JSON.stringify(
        { savedAt: Math.max(Date.now(), (prior?.savedAt || 0) + 1), note: String(note || ''), format: parsed.format, cookie: raw, pairs: parsed.pairs },
        null,
        1,
      ),
      {mode:0o600,flag:'wx',flush:true},
    )
    renameSync(tmp,f)
    return { ok: true, path: f, bytes: raw.length, count: parsed.pairs.length, format: parsed.format, hasSid: parsed.hasSid }
  } catch (e) {
    try { unlinkSync(tmp) } catch {}
    return { ok: false, error: e.message }
  }
}

function headers(cookie) {
  const h = {
    'user-agent': UA,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    referer: CREATOR_URL,
    origin: 'https://creator.douyin.com',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
  }
  if (cookie) h.cookie = cookie
  return h
}

/**
 * 用 www.douyin.com 的 self profile 接口验登录态。
 * 实测（2026-10-27）：这个端点**不需要 a_bogus 签名**，带 Cookie 就回 status_code:0 + user；
 * 而 creator.douyin.com / sso.douyin.com 在这台机器上是 UND_ERR_CONNECT_TIMEOUT（连不上），
 * 所以核验只能走 www.douyin.com。
 */
/**
 * 双路 HTTP：宿主进程的网络栈和普通 Node 不一样（Electron 内嵌运行时），
 * global fetch 在宿主里对 douyin 域名全部超时（2026-10-27 实测：同一台机器
 * shell 直连 86-177ms，宿主 6s×3 全超时）。所以这里不用 fetch：
 *   ① node:https 直连（绕开任何 undici/代理拦截）
 *   ② 失败且环境里有 HTTPS_PROXY 时，手动 CONNECT 隧道再试（宿主可能只能出代理）
 * 返回 { httpStatus, text } 或 throw。
 */
function proxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const u = new URL(proxyUrl)
    if (!['http:', 'https:'].includes(u.protocol)) return reject(Error('unsupported proxy'))
    const req = (u.protocol === 'https:' ? https : http).request({
      host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), method: 'CONNECT', signal,
      path: targetHost + ':' + targetPort,
      headers: { host: targetHost + ':' + targetPort, 'user-agent': 'node' },
      timeout: timeoutMs,
    })
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) resolve(socket)
      else { socket.destroy(); reject(new Error('代理 CONNECT 失败（' + res.statusCode + '）')) }
    })
    req.on('timeout', () => { req.destroy(); reject(new Error('代理 CONNECT 超时')) })
    req.on('error', reject)
    req.end()
  })
}

import { connect as tlsConnect } from 'node:tls'
import {routedRequest} from './douyin-network.mjs'
function httpsSend(urlStr, { headers = {}, timeoutMs = 8000, method = 'GET', body = null, socket = null, signal, routeIp = '' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const req = https.request({
      host: u.hostname, port: Number(u.port) || 443, path: u.pathname + u.search, method,
      headers, signal, timeout: timeoutMs,
      ...(routeIp ? {agent:false,servername:u.hostname,rejectUnauthorized:true,lookup:(_,o,cb)=>o.all?cb(null,[{address:routeIp,family:4}]):cb(null,routeIp,4)} : {}),
      // agent:false creates a fresh connection and bypasses the CONNECT socket.
      ...(socket ? { createConnection: () => tlsConnect({socket, servername:u.hostname, rejectUnauthorized:true}) } : {}),
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { data += c; if (data.length > 8 * 1024 * 1024) res.destroy() })
      res.on('end', () => resolve({ httpStatus: res.statusCode, text: data, headers: res.headers }))
      res.on('error',reject)
      res.on('aborted',()=>reject(new Error('响应中断')))
    })
    req.on('timeout', () => { req.destroy(); reject(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' })) })
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}

export async function netText(urlStr, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || 8000)
  let lastErr = null
  try {
    return await routedRequest(urlStr, { ...opts, timeoutMs },httpsSend)
  } catch (e) { lastErr = e }
  if (!['GET','HEAD'].includes(String(opts.method||'GET').toUpperCase())) throw lastErr
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  if (proxy && !opts.noProxy && !opts.signal?.aborted) {
    try {
      const u = new URL(urlStr)
      const socket = await proxyTunnel(proxy, u.hostname, Number(u.port) || 443, timeoutMs, opts.signal)
      return await httpsSend(urlStr, { ...opts, timeoutMs, socket })
    } catch (e) { lastErr = e }
  }
  throw lastErr || new Error('网络不可达')
}

export async function profileSelf(cookie, opts = {}) {
  const url = 'https://www.douyin.com/aweme/v1/web/user/profile/self/?device_platform=webapp&aid=6383'
  return (__transport || netText)(url, {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      referer: 'https://www.douyin.com/',
      cookie,
    },
    signal: opts.signal, timeoutMs: Number(opts.timeoutMs || 6000),
  })
}

/**
 * [qqbot-mod] dy-interact 2026-10-29 主人需求：抖音「互动消息」——
 *   对标 B 站消息中心：谁评论了我/回复了我，一个列表全看到（不用逐个视频扫评论）。
 * 端点：/aweme/v1/web/notice/（抖音 web 消息中心同款；数据在 notice_list_v2）。
 *   notice_group: 2=评论 3=点赞 401=粉丝 601=@我 520=弹幕 700=全部。
 * 只读：is_mark_read=0，不动用户 App 里的已读状态。
 * 字段结构以线上为准，这里做防御式提取（取不到的字段落 raw 兜底展示）。
 */
export async function interactFeed(root, { group = '2', count = 15, minTime = 0 } = {}) {
  const tag = accountTag(root)
  // [qqbot-mod] dy-interact 2026-10-29 主人实锤 read ECONNRESET：抖音这条通路（node:https 直连/代理隧道）
  //   偶发被重置，抖动重试三次（间隔 1s/2.5s），全灭才报错。
  let r = null
  let lastErr = ''
  let lastCode = ''
  for (let i = 0; i < 3; i += 1) {
    if (i > 0) await new Promise((res) => setTimeout(res, i === 1 ? 1000 : 2500))
    try {
      r = await signedGet(root, '/aweme/v1/web/notice/', {
        is_new_notice: '1', is_mark_read: '0', notice_group: String(group),
        count: String(Math.min(20, Number(count) || 15)),
        min_time: String(Number(minTime) || 0), max_time: '0',
      }, { referer: 'https://www.douyin.com/message' })
      if (r && r.ok) break
      if (r && (r.reason === 'missing_credential' || r.reason === 'signer_unavailable')) break
      lastErr = 'HTTP ' + r.httpStatus
      // 401/403/429/412 是平台明确回应，不再重试；200 留给解析；其余网络/5xx 才重试
      if (r && [401, 403, 429, 412, 200].includes(r.httpStatus)) break
    } catch (e) {
      lastCode = String((e && (e.code || (e.cause && e.cause.code))) || '')
      lastErr = String((e && (e.cause && e.cause.code)) || e.message || e)
      r = null
    }
  }
  if (!r) {
    return makeResult('network', { stage: 'read_feed', retryable: true, accountTag: tag, errorCode: lastCode, error: lastErr || '请求失败', needLogin: false, needCookie: false })
  }
  if (r.reason === 'missing_credential' || r.needCookie) {
    return makeResult('missing_credential', { stage: 'read_feed', accountTag: tag, needCookie: true, needLogin: false, wroteRequest: false, error: r.error || '还没保存抖音 Cookie，先去账号管理粘贴' })
  }
  if (r.reason === 'signer_unavailable') {
    return makeResult('signer_unavailable', { stage: 'read_feed', accountTag: tag, wroteRequest: false, error: r.error || '本地签名库不可用' })
  }
  if (!r.ok) return classifyHttpFailure(r.httpStatus, r.text, 'read_feed', tag)
  let j
  try { j = JSON.parse(r.text) } catch {
    return makeResult('non_json', { stage: 'read_feed', accountTag: tag, httpStatus: 200, error: '接口回了非 JSON（可能被风控或页面结构变化）' })
  }
  if (Number(j.status_code ?? 0) !== 0) {
    const code = Number(j.status_code)
    const msg = String(j.status_msg || ('code ' + j.status_code))
    if (code === 8 || /^(?:用户未登录|未登录|请先登录|not logged in|login required)[！!。.]?$/i.test(msg.trim())) {
      return makeResult('not_logged_in', { stage: 'read_feed', accountTag: tag, needLogin: true, needCookie: true, statusCode: code, error: msg })
    }
    if (/频繁|过快|限流|too\s*many|rate/i.test(msg)) {
      return makeResult('rate_limited', { stage: 'read_feed', accountTag: tag, cooling: true, statusCode: code, error: msg })
    }
    if (/验证|验证码|风控|风险|安全|verify/i.test(msg)) {
      return makeResult('risk_control', { stage: 'read_feed', accountTag: tag, risk: true, statusCode: code, error: msg })
    }
    return makeResult('platform_error', { stage: 'read_feed', accountTag: tag, statusCode: code, error: msg })
  }
  const hasV2 = Array.isArray(j.notice_list_v2)
  const hasV1 = Array.isArray(j.notice_list)
  if (!hasV2 && !hasV1) {
    return makeResult('schema_changed', { stage: 'read_feed', accountTag: tag, error: '互动消息接口结构变化（缺少 notice_list）' })
  }
  const list = hasV2 ? j.notice_list_v2 : j.notice_list
  const rows = list.map((n) => {
    // [qqbot-mod] dy-interact 2026-10-29 实测结构：type=31 评论通知的正文嵌在
    //   n.comment.comment（cid/text/aweme_id/user.nickname）；其它类型结构不同，逐层兜底。
    const noticeComment = n.comment && typeof n.comment === 'object' ? n.comment : {}
    const c = noticeComment.comment || noticeComment
    const u = c.user || n.user || {}
    const awemeId = String(c.aweme_id || n.aweme_id || (c.aweme && c.aweme.aweme_id) || '')
    const ts = Number(n.create_time || c.create_time || 0)
    const cid = String(c.cid || n.comment_id || n.cid || '')
    // 通知里的 cid 是“新发的那条回复”。只有顶层评论才能把它直接当 reply_id；
    // 楼中楼要保留 notification wrapper 的 parent_id 作为楼根，发送时 reply_id=楼根、reply_to_reply_id=该 cid。
    const rootRaw = [noticeComment.parent_id, n.parent_id, c.parent_id, c.root_id, c.reply_id]
      .find((v) => /^[1-9]\d{0,29}$/.test(String(v ?? '').trim()))
    const parentId = rootRaw ? String(rootRaw).trim() : ''
    return {
      nid: String(n.nid || ''),
      group: String(n.notice_group || group),
      type: Number(n.type || 0),
      isSelf: u.is_self===true || n.is_self===true,
      user: String(u.nickname || n.nickname || '').slice(0, 40),
      text: String(c.text ?? n.text ?? n.content ?? '').slice(0, 200),
      awemeId,
      cid,                                                 // 长 ID 始终按字符串保留
      parentId,                                           // 通知所属的楼根；顶层为空
      replyToReplyId: parentId ? cid : '',                 // 楼中楼真正被回复的回复 cid
      level: parentId ? 'reply' : 'root',
      at: ts > 0 && ts < 10 ** 12 ? ts * 1000 : ts,   // 秒→毫秒
      raw: JSON.stringify(n).slice(0, 400),            // 字段不认识时至少能看到原文
    }
  })
  return makeResult('ok', { stage: 'read_feed', accountTag: tag, rows, hasMore: Number(j.has_more || 0) === 1, minTime: Number(j.min_time || 0), error: '' })
}

/**
 * 登录态检测。抖音对裸请求很敏感，所以：
 *  - 没有 cookie → 直接 logged-out（不打扰服务器）；
 *  - 有 cookie → 只打一个只读接口，命中风控就记冷却并如实返回 blocked，绝不重试。
 */
const LAST_STATUS_FILE = (root) => join(root, 'data', 'douyin-ops', 'last-status.json')

function writeStatusCache(root, s) {
  try {
    mkdirSync(join(root, 'data', 'douyin-ops'), { recursive: true })
    writeFileSync(LAST_STATUS_FILE(root), JSON.stringify({ at: Date.now(), loggedIn: s.loggedIn, nickname: s.nickname, uid: s.uid, uniqueId: s.uniqueId, stats: s.stats }))
  } catch {}
}

function readStatusCache(root) {
  try { return JSON.parse(readFileSync(LAST_STATUS_FILE(root), 'utf8')) } catch { return null }
}

const checks = new Map()
export function probeFailureCategory(e) {
  const code = String(e?.cause?.code || e?.code || '')
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return 'dns'
  if (/CERT|TLS|SSL/.test(code)) return 'tls'
  if (/TIMEOUT|TIMEDOUT/.test(code)) return 'timeout'
  if (/代理|proxy/i.test(e?.message || '')) return 'proxy'
  return 'connection'
}
export function probeGeneration(root) {
  const ck = loadCookie(root)
  return ck ? createHash('sha256').update(ck.savedAt + ':' + ck.raw).digest('hex') : ''
}
export async function status(root, opts = {}) {
  const generation = probeGeneration(root)
  const old = checks.get(root)
  if (old?.generation === generation) return old.promise
  const current = () => generation === probeGeneration(root)
  const promise = checkProfile(root, opts, loadCookie(root), current).then(result => {
    if (!current()) return {platform:PLATFORM,ok:true,loggedIn:null,needLogin:false,reason:'superseded',hint:'授权已变化，请刷新'}
    return {...result, checkedAt:Date.now(),needLogin:result.reason === 'not_logged_in'}
  }).finally(() => { if (checks.get(root)?.promise === promise) checks.delete(root) })
  checks.set(root,{generation,promise})
  return promise
}
async function checkProfile(root, opts, ck, current) {
  const st = platformState(root, PLATFORM)
  const base = {
    platform: PLATFORM,
    label: '抖音',
    url: LOGIN_URL,
    creatorUrl: CREATOR_URL,
    uploadUrl: UPLOAD_URL,
    pacing: st,
    cookieAt: ck?.savedAt || 0,
    cookieBytes: ck?.raw?.length || 0,
    cookieCount: Array.isArray(ck?.pairs) ? ck.pairs.length : 0,
  }
  if (!ck) return { ...base, ok: true, loggedIn: false, reason: 'no-cookie', hint: '还没登录：把 Cookie-Editor 导出的内容（Header String / JSON / Netscape）粘到下面的框里保存；抖音不开放扫码登录' }
  if (st.cooling) {
    return {
      ...base,
      ok: true,
      loggedIn: null,
      reason: 'cooldown',
      hint: `平台在冷却中（到 ${new Date(st.backoffUntil).toLocaleTimeString()}），这段时间不探测也不操作`,
    }
  }
  try {
    // 网络瞬断重试（宿主进程偶发 UND_ERR_CONNECT_TIMEOUT / ETIMEDOUT，一次就报"状态未知"太误判；
    // 只对网络层错误重试）。
    // [qqbot-mod] budget-guard 2026-10-27：整个重试循环受「总预算」硬约束——
    // netText 失败后会再走代理隧道（CONNECT+发送≈2×单次超时），不做总预算的话
    // 3 次×18s≈56s，直接把账号总览拖过浮窗客户端的 HTTP 超时，出现"读取失败：空返回"。
    let httpStatus = 0
    let text = ''
    let netErr = null
    const budgetMs = Math.max(1,Math.min(Number(opts.budgetMs || 0) || 7000, 8000))
    const t0 = Date.now()
    const probe = { ...opts, timeoutMs: 6000 }
    for (let i = 0; i < 3; i++) {
      const remain = budgetMs - (Date.now() - t0)
      // 剩余预算不够再打一轮（单次最坏 = 直连+代理隧道 ≈ 3×单次超时）就收手，交给缓存兜底
      const attempt = Math.min(6000, Math.max(1500, Math.floor(remain / 3)))
      if (i && remain < 1600) break
      if (i) await new Promise((d) => setTimeout(d, 400 * i))
      if (!current()) return {}
      const controller = new AbortController()
      let timer
      try {
        const timeout = new Promise((_,reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(Error('probe timeout'),{code:'ETIMEDOUT'}))
            controller.abort()
          }, Math.max(1,budgetMs-(Date.now()-t0)))
        })
        ;({ httpStatus, text } = await Promise.race([profileSelf(ck.raw, { ...probe, timeoutMs: attempt, signal:controller.signal }),timeout]))
        netErr = null
        break
      } catch (e) {
        netErr = e
      } finally { clearTimeout(timer) }
    }
    if (netErr) throw netErr
    if (!current()) return {}
    if (httpStatus===401) return {...base,ok:true,loggedIn:false,reason:'not_logged_in',hint:'评论账号自检明确未登录，与创作者页面分开核对'}
    if ([403,412,429].includes(httpStatus) || httpStatus>=500) {
      const failure=classifyHttpFailure(httpStatus,text,'account_check',accountTag(root))
      if (failure.risk) noteRisk(root, PLATFORM, {code:httpStatus,message:'账号自检要求验证'})
      return {...base,ok:true,loggedIn:null,reason:failure.reason,hint:failure.error}
    }
    if (looksLikeRisk(httpStatus, text)) {
      noteRisk(root, PLATFORM, { code: httpStatus, message: text.slice(0, 160) })
      return { ...base, ok: true, loggedIn: null, reason: 'risk', hint: '抖音这边把请求判成风险了，已进入 30 分钟冷却，期间不再探测' }
    }
    let j = null
    try {
      j = JSON.parse(text)
    } catch {
      return { ...base, ok: true, loggedIn: null, reason: 'not-json', hint: `接口回了非 JSON（HTTP ${httpStatus}），可能页面结构变了` }
    }
    const code = Number(j?.status_code ?? j?.code ?? 0)
    if (code === 0 && j?.user && (j.user.uid || j.user.sec_uid)) {
      const u = j.user
      const out = {
        ...base,
        ok: true,
        loggedIn: true,
        nickname: String(u.nickname || ''),
        uid: String(u.uid || ''),
        uniqueId: String(u.unique_id || u.short_id || ''),
        secUid: String(u.sec_uid || ''),
        stats: {
          follower: Number(u.follower_count || 0),
          following: Number(u.following_count || 0),
          aweme: Number(u.aweme_count || 0),
          liked: Number(u.total_favorited || 0),
        },
        hint: '已登录（www.douyin.com 自检通过）',
      }
      writeStatusCache(root, out)
      return out
    }
    if (code===8 || /未登录/.test(String(j?.status_msg || ''))) {
      return {...base,ok:true,loggedIn:false,reason:'not_logged_in',hint:'评论账号自检明确未登录，请通过官方流程恢复评论授权'}
    }
    return {...base,ok:true,loggedIn:null,reason:code===0?'no-user':'platform_error',hint:'评论账号自检未确认身份，请核对互动读取与实际回执'}
  } catch (e) {
    const category = probeFailureCategory(e)
    const label = {dns:'DNS 解析失败',tls:'TLS 校验失败',timeout:'请求超时',proxy:'代理连接失败',connection:'连接中断'}[category]
    // Never carry a previous account's successful check across a failed probe.
    return {...base,ok:true,loggedIn:null,reason:'network',category,hint:'评论账号自检'+label+'，已保留授权。请检查网络后刷新，无需重复保存 Cookie'}
  }
}

// ═══ [[douyin-sign] 只读数据：vendored abogus 本地生成 a_bogus 签名 ═══
// 实测（2026-10-27，本机 + 真实 Cookie）：
//   · /aweme/v1/web/comment/list/  —— 带本地 a_bogus 签名即可用（code 0，真实评论）✅
//   · /aweme/v1/web/aweme/post/    —— ArgusSecurityPlugin "Signature Not Found" ❌（签名之外还要设备票）
//   · /aweme/v1/web/aweme/detail/  —— 同上 ❌
// 所以"作品列表"自动拉不到，让用户把抖音 App 的分享链接粘进浮窗即可。
const __req = createRequire(join(HERE, 'noop.js'))
let __AB = null
function ab() {
  if (__AB !== null) return __AB
  for (const c of [join(HERE, '..', '..', 'vendor', 'abogus', 'node_modules', 'abogus'), 'abogus']) {
    try { __AB = __req(c); break } catch {}
  }
  if (!__AB) __AB = false
  return __AB
}

let __msToken = ''
async function msToken() {
  if (__msToken) return __msToken
  try { __msToken = await ab().getValidMsToken(UA) } catch {}
  if (!__msToken) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    __msToken = encodeURIComponent(Array.from({ length: 116 }, () => chars[(Math.random() * chars.length) | 0]).join(''))
  }
  return __msToken
}

let __webid = ''
async function webid() {
  if (!__webid) {
    try {
      const value = await ab().getWebid(UA)
      if (value) __webid = String(value)
    } catch { /* 可选请求超时，保留空值供下一轮重试 */ }
  }
  return __webid
}

/** 带签名的只读 GET。签名与请求用同一个 UA（指纹里含 UA，对不上会被拒）。 */
export async function signedGet(root, path, extra, opts = {}) {
  const AB = ab()
  if (!AB) return { ok: false, reason: 'signer_unavailable', wroteRequest: false, error: '本地签名库没装上（.qqbot-extensions/vendor/abogus）' }
  const ck = loadCookie(root)
  if (!ck || !ck.raw) return { ok: false, needCookie: true, reason: 'missing_credential', wroteRequest: false, error: '还没保存抖音 Cookie，先在「账号管理」里粘一次' }
  const url = 'https://www.douyin.com' + path
  const params = {
    device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web',
    version_code: '170400', version_name: '17.4.0',
    cookie_enabled: 'true', screen_width: '1920', screen_height: '1080',
    browser_language: 'zh-CN', browser_platform: 'Win32', browser_name: 'Chrome',
    browser_version: '126.0.0.0', browser_online: 'true', engine_name: 'Blink', engine_version: '126.0.0.0',
    os_name: 'Windows', os_version: '10', cpu_core_num: '8', device_memory: '8', platform: 'PC',
    downlink: '10', effective_type: '4g', round_trip_time: '50',
    webid: await webid(), uifid: (ck.map && ck.map.UIFID) || '', msToken: (ck.map && ck.map.msToken) || (await msToken()),
    ...extra,
  }
  const { searchParams, aBogus } = AB.signParams(params, { url, body: '', userAgent: UA })
  searchParams.set('a_bogus', aBogus)
  // 走双路 netText（node:https 直连 + 代理隧道回退），不走 global fetch——
  // 宿主进程里 fetch 对 douyin 全超时（2026-10-27 实测），评论/状态共用这条通路
  const r = await (__transport || netText)(url + '?' + searchParams.toString(), {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      referer: opts.referer || 'https://www.douyin.com/',
      cookie: ck.raw,
    },
    timeoutMs: Number(opts.timeoutMs || 12000),
  })
  return { ok: r.httpStatus === 200, httpStatus: r.httpStatus, text: r.text }
}

/** 带签名的 POST（写操作：发评论）。body 也要参与 a_bogus 计算，UA 必须与请求一致。 */
export async function signedPost(root, path, body, opts = {}) {
  requireOutbound(root)
  const AB = ab()
  if (!AB) return { ok: false, reason: 'signer_unavailable', wroteRequest: false, error: '本地签名库没装上（.qqbot-extensions/vendor/abogus）' }
  const ck = loadCookie(root)
  if (!ck || !ck.raw) return { ok: false, needCookie: true, reason: 'missing_credential', wroteRequest: false, error: '还没保存抖音 Cookie，先在「账号管理」里粘一次' }
  const url = 'https://www.douyin.com' + path
  const params = {
    device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web',
    version_code: '170400', version_name: '17.4.0',
    cookie_enabled: 'true', screen_width: '1920', screen_height: '1080',
    browser_language: 'zh-CN', browser_platform: 'Win32', browser_name: 'Chrome',
    browser_version: '126.0.0.0', browser_online: 'true', engine_name: 'Blink', engine_version: '126.0.0.0',
    os_name: 'Windows', os_version: '10', cpu_core_num: '8', device_memory: '8', platform: 'PC',
    downlink: '10', effective_type: '4g', round_trip_time: '50',
    webid: await webid(), uifid: (ck.map && ck.map.UIFID) || '',
    msToken: (ck.map && ck.map.msToken) || (await msToken()),
  }
  const bodyStr = String(body || '')
  const { searchParams, aBogus } = AB.signParams(params, { url, body: bodyStr, userAgent: UA })
  searchParams.set('a_bogus', aBogus)
  // 写接口还要 secsdk 的 webSign：uifid_timestamp_盐值_query 的 MD5，挂在 URL 上
  // （只读 GET 不需要；少了它 POST 会被 WAF 直接 403 空 body）
  let url2 = url + '?' + searchParams.toString()
  try {
    const uifid = (ck.map && (ck.map.UIFID || ck.map.uifid)) || ''
    if (typeof AB.signWebUrl === 'function') url2 = AB.signWebUrl(url2, { uifid })
  } catch { /* 签名失败就按原 URL 发，让服务端决定 */ }
  const r = await (__transport || netText)(url2, {
    method: 'POST',
    body: bodyStr,
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      referer: opts.referer || 'https://www.douyin.com/',
      origin: 'https://www.douyin.com',
      'x-requested-with': 'XMLHttpRequest',
      // 写接口（发评论）还要 BD ticket guard，缺了直接 403 空 body
      'bd-ticket-guard-client-data': String(AB.bd_ticket_guard_client_data || ''),
      'bd-ticket-guard-version': '2',
      'bd-ticket-guard-iteration-version': '1',
      'bd-ticket-guard-web-version': String(AB.bd_ticket_guard_client_web_domain || '2'),
      cookie: ck.raw,
    },
    timeoutMs: Number(opts.timeoutMs || 12000),
  })
  return { ok: r.httpStatus === 200, httpStatus: r.httpStatus, text: r.text }
}

// ── 2026-12-27 评论写接口：ticket-guard 材料（一次浏览器导出，之后本机重签） ──
// 安全材料只在运行时 dataRoot 的 douyin-signing-key.json，不进仓库/包/日志。
// 协议参考 MIT 项目 xqe-bkflda/douyinopencli-reimplement（vendor/douyin-write），只读取并调用评论发布。
export function loadSigningMaterial(root) {
  try {
    const p = SIGNING_KEY_FILE(root)
    if (!existsSync(p)) return null
    const j = JSON.parse(readFileSync(p, 'utf8'))
    if (!j || typeof j !== 'object') return null
    if (!j.ecdh_key || Buffer.from(String(j.ecdh_key), 'base64').length !== 32) return null
    if (!j.ticket || !j.ts_sign || !j.aes_sign_safari) return null
    if (!/PRIVATE KEY/.test(String(j.ec_privateKey || ''))) return null
    return j
  } catch { return null }
}
function commentMsToken(n = 150) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_'
  let m = ''; for (let i = 0; i < n; i++) m += a[Math.floor(Math.random() * a.length)]
  return m
}
const COMMENT_SIGN_ENV = {
  aid: 6383, pageId: 11881,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  platform: 'Linux aarch64',
  screen: { width: 381, height: 845, availWidth: 381, availHeight: 845 },
  viewport: { innerWidth: 381, innerHeight: 845, outerWidth: 381, outerHeight: 845 },
  probe: 1, track: 8, random: [132, 1, 1, 0, 1], tampered: true, browser: 'Chrome',
}
let __dyWriteAb = null
let __dyDtrait = null
async function richCommentPost(root, { ck, awemeId, text, replyId = '', replyToReplyId = '' }) {
  requireOutbound(root)
  let request
  try {
    const sm = loadSigningMaterial(root)
    if (!sm) return null
    if (!__dyWriteAb) __dyWriteAb = await import(pathToFileURL(join(HERE, '..', '..', 'vendor', 'douyin-write', 'abogus.mjs')).href)
    if (!__dyDtrait) __dyDtrait = __req(join(HERE, '..', '..', 'vendor', 'douyin-write', 'dtrait.cjs'))
    const AB = __dyWriteAb
    const ui = ck.map.UIFID || ck.map.uifid || ''
    if (!ui) throw Object.assign(new Error('cookie 缺 UIFID'), { code: 'missing_uifid' })
    let WEBID = ''
    try {
      const jwt = ck.map.web_sign_token || ''
      if (jwt) WEBID = String(JSON.parse(Buffer.from(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()).id || '')
    } catch { /* 无 webid 时留空，服务端会决定 */ }
    const ts = Math.floor(Date.now() / 1000)
    const reqSign = createHmac('sha256', Buffer.from(String(sm.ecdh_key), 'base64'))
      .update(`ticket=${sm.ticket}&path=/aweme/v1/web/comment/publish&timestamp=${ts}`).digest('base64')
    const clientData = Buffer.from(JSON.stringify({
      ts_sign: sm.ts_sign, req_content: 'ticket,path,timestamp', req_sign: reqSign,
      aes_sign_safari: sm.aes_sign_safari, timestamp: ts, t_trust: 1,
    })).toString('base64')
    const cellSend = String(Math.floor(Math.random() * 9000) + 100)
    const cellVideo = String(Math.floor(Math.random() * 18000) + 100)
    const f = new URLSearchParams({
      aweme_id: String(awemeId), comment_send_celltime: cellSend, comment_video_celltime: cellVideo,
      one_level_comment_rank: '-1', paste_edit_method: 'non_paste', text, text_extra: '[]',
    })
    if (replyId) {
      f.set('reply_id', String(replyId))
      if (replyToReplyId) f.set('reply_to_reply_id', String(replyToReplyId))
    }
    const bodyStr = f.toString()
    // 参数顺序、设备档位、UA 必须和 abogus 档位配套；此为评论写接口的单独档位，不与只读搜索混用。
    const P = [
    ['app_name', 'aweme'], ['enter_from', 'video_detail'], ['previous_page', 'video_detail'],
    ['device_platform', 'webapp'], ['aid', '6383'], ['channel', 'channel_pc_web'],
    ['pc_client_type', '1'], ['pc_libra_divert', 'Linux'], ['update_version_code', '170400'],
    ['support_h265', '1'], ['support_dash', '1'], ['version_code', '170400'], ['version_name', '17.4.0'], ['cookie_enabled', 'true'],
    ['screen_width', '381'], ['screen_height', '845'], ['browser_language', 'zh-CN'],
    ['browser_platform', 'Linux+aarch64'], ['browser_name', 'Chrome'], ['browser_version', '148.0.0.0'],
    ['browser_online', 'true'], ['engine_name', 'Blink'], ['engine_version', '148.0.0.0'],
    ['os_name', 'Windows'], ['os_version', '10'], ['cpu_core_num', '8'], ['device_memory', '8'],
    ['platform', 'PC'], ['downlink', '10'], ['effective_type', '4g'], ['round_trip_time', '0'],
    ['webid', WEBID], ['uifid', ui], ['msToken', commentMsToken()],
    ]
    const sp = new URLSearchParams(P)
    sp.append('a_bogus', AB.abogus(sp.toString(), bodyStr, { env: COMMENT_SIGN_ENV }))
    const fp = ck.map.s_v_web_id || ''
    if (fp) { sp.append('verifyFp', fp); sp.append('fp', fp) }
    const url = 'https://www.douyin.com/aweme/v1/web/comment/publish/?' + sp.toString()
    const headers = {
    accept: 'application/json, text/plain, */*', 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    uifid: ui, 'bd-ticket-guard-ree-public-key': transientPubKey(sm), 'bd-ticket-guard-web-version': '2',
    'bd-ticket-guard-web-sign-type': '1', 'bd-ticket-guard-version': '2', 'bd-ticket-guard-client-data': clientData,
    'x-tt-session-dtrait': __dyDtrait.buildSessionDtrait('/aweme/v1/web/comment/publish', __dyDtrait.buildBlob(__dyDtrait.profile(), 0)).header,
    'x-secsdk-csrf-token': 'DOWNGRADE', 'user-agent': COMMENT_SIGN_ENV.userAgent,
    origin: 'https://www.douyin.com', referer: 'https://www.douyin.com/video/' + String(awemeId), cookie: ck.raw,
    }
    request = { url, bodyStr, headers }
  } catch (cause) {
    // 这段全部发生在本机：缺 UIFID、私钥/票据解析、签名库报错都还没有写请求。
    const e = cause && typeof cause === 'object' ? cause : new Error(String(cause))
    e.code = e.code && !/^ERR_|^MODULE_/.test(String(e.code)) ? e.code : 'signer_precheck_failed'
    e.wroteRequest = false
    e.presend = true
    throw e
  }
  const { url, bodyStr, headers } = request
  const r = await (__transport || netText)(url, { method: 'POST', body: bodyStr, headers, timeoutMs: 15000 })
  return { ok: r.httpStatus === 200, httpStatus: r.httpStatus, text: r.text, headers: r.headers || {} }
}
let __dyPubKeyCache = null
function transientPubKey(sm) {
  if (__dyPubKeyCache && __dyPubKeyCache.for === sm.ec_privateKey) return __dyPubKeyCache.value
  // 与浏览器导出的 EC 私钥对应、注册给服务端的未压缩 P-256 公钥点（base64）。
  const crypto = __req('node:crypto')
  const der = crypto.createPublicKey(sm.ec_privateKey).export({ type: 'spki', format: 'der' })
  const prefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex')
  const i = der.indexOf(prefix)
  if (i < 0) throw new Error('signing key is not P-256')
  const value = Buffer.concat([Buffer.from([4]), der.subarray(i + prefix.length, i + prefix.length + 64)]).toString('base64')
  __dyPubKeyCache = { for: sm.ec_privateKey, value }
  return value
}

/**
 * 发评论（写操作）。replyId 传了就是「回复某条评论」，不传是发顶层评论。
 * 说明：a_bogus 是前端 JS 算出的一次性签名，这里用本地 vendored abogus 复现；
 * 抖音对写接口校验更严，失败时把 status_code/status_msg 原样带回来，别自己编成功。
 */
export async function publishComment(root, { awemeId, text, replyId = '', replyToReplyId = '' } = {}) {
  requireOutbound(root)
  const tag = accountTag(root)
  const id = String(awemeId || '').trim()
  if (!/^\d{15,25}$/.test(id)) return makeResult('invalid_input', { stage: 'validate', accountTag: tag, wroteRequest: false, error: '视频 ID 不对：' + id.slice(0, 40) })
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t) return makeResult('invalid_input', { stage: 'validate', accountTag: tag, wroteRequest: false, error: '评论内容不能是空的' })
  if (t.length > 200) return makeResult('invalid_input', { stage: 'validate', accountTag: tag, wroteRequest: false, error: '太长了（抖音评论上限 200 字）' })
  const ck0 = loadCookie(root)
  if (!ck0 || !ck0.raw) {
    return makeResult('missing_credential', { stage: 'publish', accountTag: tag, needCookie: true, wroteRequest: false, error: '还没保存抖音 Cookie，先在账号管理粘贴' })
  }
  if (!ab()) {
    return makeResult('signer_unavailable', { stage: 'publish', accountTag: tag, wroteRequest: false, error: '本地签名库没装上（.qqbot-extensions/vendor/abogus）' })
  }
  const p = new URLSearchParams()
  p.set('aweme_id', id)
  p.set('text', t)
  p.set('text_extra', JSON.stringify([{ type: 0, text: t }]))
  p.set('comment_type', replyId ? '1' : '0')
  if (replyId) {
    p.set('reply_id', String(replyId))
    if (replyToReplyId) p.set('reply_to_reply_id', String(replyToReplyId))
  }
  let r
  const sm = loadSigningMaterial(root)
  if (sm) {
    const m = ck0.map || {}
    const cookieUids = [m.uid_tt, m.uid_tt_ss, m.uid, m.user_id].map((v) => String(v || '').trim()).filter(Boolean)
    if (!sm.uid || !cookieUids.includes(String(sm.uid).trim())) {
      return makeResult('signer_account_mismatch', { stage: 'signer_precheck', accountTag: tag, wroteRequest: false, confirmed: false, retryable: false, error: '签名材料不属于当前登录账号；没有发请求，请为当前账号重新导出材料' })
    }
  }
  const rich = !!sm
  try {
    // 有新 ticket-guard 签名材料时走已验证的纯 Node 写链路；没有材料才保留旧签名回退。
    r = rich
      ? await richCommentPost(root, { ck: ck0, awemeId: id, text: t, replyId: String(replyId || ''), replyToReplyId: String(replyToReplyId || '') })
      : await signedPost(root, '/aweme/v1/web/comment/publish/', p.toString(), {
        referer: 'https://www.douyin.com/video/' + id,
      })
  } catch (e) {
    if (e && (e.presend === true || e.wroteRequest === false)) {
      return makeResult('signer_precheck_failed', { stage: 'signer_precheck', accountTag: tag, wroteRequest: false, confirmed: false, retryable: false, error: '发送前的本地签名/材料预检失败，请求尚未发出；' + String(e.code || e.message || '').slice(0, 120) })
    }
    const code = String((e && (e.code || (e.cause && e.cause.code))) || '')
    const msg = code || (e && e.message) || String(e)
    const definitelyNotSent = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)
    const reason = definitelyNotSent ? 'network' : 'result_unknown'
    return makeResult(reason, {
      stage: 'publish', accountTag: tag, wroteRequest: true, confirmed: false,
      retryable: definitelyNotSent, errorCode: code, error: msg,
      ...(definitelyNotSent ? {} : { action: '发送结果未知：先核对作品评论区，勿重复发送' }),
    })
  }
  if (r && (r.reason === 'missing_credential' || r.needCookie)) {
    return makeResult('missing_credential', { stage: 'publish', accountTag: tag, needCookie: true, wroteRequest: false, error: r.error || '还没保存抖音 Cookie' })
  }
  if (r && r.reason === 'signer_unavailable') {
    return makeResult('signer_unavailable', { stage: 'publish', accountTag: tag, wroteRequest: false, error: r.error || '本地签名库不可用' })
  }
  if (!r.ok) {
    const out = classifyHttpFailure(r.httpStatus, r.text, 'publish', tag, r.headers)
    if (out.risk || out.cooling) noteRisk(root, PLATFORM, { code: r.httpStatus, message: String(r.text || '').slice(0, 160) })
    return out
  }
  let j = null
  try { j = JSON.parse(r.text) } catch { /* 非 JSON */ }
  if (!j || typeof j !== 'object') {
    return makeResult('non_json', { stage: 'publish', accountTag: tag, httpStatus: r.httpStatus, wroteRequest: true, confirmed: false, error: '抖音没返回 JSON（可能被风控/要求验证，未确认发出）' })
  }
  const code = Number(j.status_code ?? 0)
  if (code !== 0) {
    const msg = String(j.status_msg || ('code ' + code))
    const base = { stage: 'publish', accountTag: tag, wroteRequest: true, confirmed: false, statusCode: code }
    if (code === 8 || /^(?:用户未登录|未登录|请先登录|not logged in|login required)[！!。.]?$/i.test(msg.trim())) {
      return makeResult('not_logged_in', { ...base, needLogin: true, needCookie: true, error: '抖音明确未登录（status_code=' + code + '）' })
    }
    if (/验证|验证码|captcha|风控|风险|安全|verify/i.test(msg)) {
      return makeResult('risk_control', { ...base, risk: true, error: '抖音要求验证/风控（status_code=' + code + '）' })
    }
    if (/频繁|过快|限流|too\s*many|rate/i.test(msg)) {
      return makeResult('rate_limited', { ...base, cooling: true, error: '抖音限流（status_code=' + code + '）' })
    }
    if (/权限|禁止|forbidden|permission/i.test(msg)) {
      return makeResult('no_permission', { ...base, error: '抖音拒绝（status_code=' + code + '：' + msg + '）' })
    }
    return makeResult('platform_error', { ...base, error: '抖音拒了（status_code=' + code + '：' + msg + '）' })
  }
  const cmt = j.comment || {}
  const cid = String(cmt.cid || cmt.comment_id || '')
  if (!cid) {
    return makeResult('missing_receipt', { stage: 'publish', accountTag: tag, wroteRequest: true, confirmed: false, error: '平台响应缺少评论回执，先核对，勿重复发送' })
  }
  try { opsLog(root, 'comment-publish', { awemeId: id, cid, replyId: replyId || undefined, textLen: t.length }) } catch { /* 记账失败不影响结果 */ }
  return makeResult('ok', { stage: 'publish', accountTag: tag, wroteRequest: true, confirmed: true, receipt: cid, cid, awemeId: id, text: t, replyTo: replyId || undefined, signer: rich ? 'ticket_guard_v2' : 'legacy_abogus', error: '' })
}

/**
 * 认视频链接。三种输入都行：
 *  1) 抖音 App 分享短链：https://v.douyin.com/xxxx/（302 跳转里带真实 ID）
 *  2) 完整链接：https://www.douyin.com/video/7xxx（或 ?modal_id=7xxx）
 *  3) 纯数字视频 ID
 */
export async function parseVideoLink(text) {
  const s = String(text || '').trim()
  if (!s) return { ok: false, error: '把抖音 App 的分享内容整段粘进来（App 里点「复制链接」后直接粘，不用手拣）' }
  // 宽松匹配（2026-10-27 主人要求）：分享文本混着文案/表情也照收，只从里面抠链接或 ID
  // ① 显式视频路径：/video/6532… /note/… ?modal_id=… ?item_ids=… aweme_id=… awemeId=…
  const m1 = s.match(/(?:video|modal_id|note|item_ids|aweme_id|awemeId)[=/](\d{15,25})/)
  if (m1) return { ok: true, awemeId: m1[1] }
  // ② 纯 ID
  if (/^\d{15,25}$/.test(s)) return { ok: true, awemeId: s }
  // ③ 短链（v.douyin.com/xxx，分享文本里最常见，可能被文案包着）
  const m2 = s.match(/v\.douyin\.com\/([A-Za-z0-9_-]+)/)
  if (m2) return expandShort(m2[1])
  // ④ iesdouyin 老版分享页
  const m4 = s.match(/iesdouyin\.com\/share\/(?:video|note|general)\/(\d{15,25})/)
  if (m4) return { ok: true, awemeId: m4[1], via: 'iesdouyin' }
  // ⑤ 兜底：文本里独立的 7 开头 18-19 位数字串（aweme id 形态）
  const m5 = s.match(/(?:^|\D)(7\d{16,19})(?:\D|$)/)
  if (m5) return { ok: true, awemeId: m5[1], via: 'loose-digits' }
  return { ok: false, error: '没认出视频链接：在抖音 App 里点「分享 → 复制链接」，把整段内容粘进来即可（文案带表情也没关系）；或粘 /video/ 链接、纯数字 ID' }
}

/** HTTP/2 GET：v.douyin.com 只认 h2（2026-10-27 实测：TCP 51ms 通，但 h1.1 请求被静默黑洞；浏览器能用就是因为 h2）。 */
function h2Get(urlStr, { headers = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const session = http2.connect(u.origin, { settings: { enablePush: false } })
    session.on('error', (e) => { try { session.close() } catch {} ; reject(e) })
    const timer = setTimeout(() => { try { session.close() } catch {} ; reject(Object.assign(new Error('h2 请求超时'), { code: 'ETIMEDOUT' })) }, timeoutMs)
    const req = session.request({
      ':method': 'GET', ':path': u.pathname + u.search, ':authority': u.host, ':scheme': 'https',
      'user-agent': headers['user-agent'] || UA, accept: headers.accept || '*/*',
      ...(headers.cookie ? { cookie: headers.cookie } : {}),
      ...(headers.referer ? { referer: headers.referer } : {}),
    })
    let status = 0
    let loc = ''
    let text = ''
    req.on('response', (h) => { status = Number(h[':status'] || 0); loc = String(h.location || '') })
    req.setEncoding('utf8')
    req.on('data', (c) => { text += c; if (text.length > 4 * 1024 * 1024) req.close() })
    req.on('error', (e) => { clearTimeout(timer); try { session.close() } catch {} ; reject(e) })
    req.on('close', () => {
      clearTimeout(timer)
      try { session.close() } catch {}
      resolve({ httpStatus: status, text, headers: { location: loc } })
    })
    req.end()
  })
}

/** 展开 v.douyin.com 短链：h2 优先（唯一能通的协议），回退 h1/代理隧道，最后如实报错。 */
async function expandShort(code) {
  const url = 'https://v.douyin.com/' + code + '/'
  const pick = (loc, via) => {
    const m = String(loc || '').match(/(?:video|modal_id|note|item_ids|aweme_id)[=/](\d{15,25})/)
    return m ? { ok: true, awemeId: m[1], via } : null
  }
  // ① h2
  try {
    const r = await h2Get(url, { headers: { 'user-agent': UA }, timeoutMs: 8000 })
    const hit = pick(r.headers.location, 'short-link-h2')
      || (r.httpStatus === 200 ? pick(String(r.text || '').match(/(?:video|modal_id|note|item_ids|aweme_id)[=/](\d{15,25})/), 'short-link-h2-html') : null)
    if (hit) return hit
  } catch {}
  // ② h1 + 代理隧道
  try {
    const r = await netText(url, { headers: { 'user-agent': UA }, timeoutMs: 6000 })
    const hit = pick(r.headers && r.headers.location, 'short-link-h1')
    if (hit) return hit
  } catch {}
  return { ok: false, error: '短链这台机器解析不了（douyin 短链只认浏览器同款 h2 通道）：在浏览器里打开短链，等跳到 /video/… 后把地址栏完整链接粘进来；或直接粘作品数字 ID' }
}

/** 拉评论列表（只读，不发送任何评论）。按接口原序返回；上层要按赞排序自己排。 */
export async function commentList(root, awemeId, opts = {}) {
  const id = String(awemeId || '')
  if (!/^\d{15,25}$/.test(id)) return { ok: false, error: '视频 ID 不对：' + id.slice(0, 40) }
  const st = platformState(root, PLATFORM)
  if (st.cooling) return { ok: false, cooling: true, error: '平台在冷却中（到 ' + new Date(st.backoffUntil).toLocaleTimeString() + '），先歇一会儿' }
  try {
    const r = await signedGet(root, '/aweme/v1/web/comment/list/', {
      aweme_id: id,
      cursor: String(Number(opts.cursor || 0) || 0),
      count: String(Math.min(50, Number(opts.count || 20) || 20)),
      item_type: '0',
    }, { referer: 'https://www.douyin.com/video/' + id })
    if (!r.ok && r.httpStatus !== 200) {
      if (looksLikeRisk(r.httpStatus, r.text)) {
        noteRisk(root, PLATFORM, { code: r.httpStatus, message: r.text.slice(0, 160) })
        return { ok: false, risk: true, error: '被风控了（HTTP ' + r.httpStatus + '），已进 30 分钟冷却，期间不再探测' }
      }
      return { ok: false, error: '拉评论失败：HTTP ' + r.httpStatus }
    }
    let j = null
    try { j = JSON.parse(r.text) } catch { return { ok: false, error: '接口回了非 JSON（HTTP ' + r.httpStatus + '），可能被风控，稍后再试' } }
    if (Number(j.status_code ?? 0) !== 0) return { ok: false, error: '接口报错 status_code=' + j.status_code }
    const list = (j.comments || []).filter(Boolean).map((c) => ({
      cid: String(c.cid || ''),
      text: String(c.text || '').slice(0, 500),
      nickname: String((c.user && c.user.nickname) || '').slice(0, 40),
      digg: Number(c.digg_count || 0),
      at: Number(c.create_time || 0) * 1000,
      replies: Number(c.reply_comment_total || 0),
    }))
    return {
      ok: true,
      awemeId: id,
      total: Number(j.total || list.length),
      cursor: Number(j.cursor || 0),
      hasMore: Number(j.has_more || 0) === 1,
      comments: list,
    }
  } catch (e) {
    return { ok: false, error: (e.cause && e.cause.code) || e.message }
  }
}

/**
 * [qqbot-mod] video-detail 2026-10-27：视频详情（视频雷达用）。
 * 走与 comment/list 同一条 a_bogus 签名通路；失败时退回分享页 HTML 抠标题。
 */
export async function videoDetail(root, awemeId, opts = {}) {
  const id = String(awemeId || '')
  if (!/^\d{15,25}$/.test(id)) return { ok: false, error: '视频 ID 不对：' + id.slice(0, 40) }
  try {
    const r = await signedGet(root, '/aweme/v1/web/aweme/detail/', {
      aweme_id: id,
    }, { referer: 'https://www.douyin.com/video/' + id, timeoutMs: Number(opts.timeoutMs || 10000) })
    if (r.ok) {
      try {
        const j = JSON.parse(r.text)
        const a = j && j.aweme_detail
        if (a) {
          const st = a.statistics || {}
          return {
            ok: true,
            id,
            title: String(a.desc || '').slice(0, 200),
            author: String((a.author && a.author.nickname) || '').slice(0, 40),
            url: 'https://www.douyin.com/video/' + id,
            stats: {
              digg: Number(st.digg_count || 0), comment: Number(st.comment_count || 0),
              share: Number(st.share_count || 0), play: Number(st.play_count || 0),
            },
            durationMs: Number(a.duration || 0),
            cover: String((a.video && a.video.cover && (a.video.cover.url_list || [])[0]) || ''),
          }
        }
      } catch { /* 落到 HTML 兜底 */ }
    }
    // 兜底：分享页抠 desc（不签名、只读）
    const h = await netText('https://www.douyin.com/video/' + id, {
      headers: { 'user-agent': UA, accept: 'text/html', cookie: (loadCookie(root) || {}).raw || '' },
      timeoutMs: 8000,
    })
    if (h.httpStatus === 200) {
      const m = String(h.text || '').match(/<title[^>]*>([^<]{2,200})<\/title>/)
      if (m) {
        return { ok: true, id, title: m[1].replace(/ - 抖音$/, '').trim(), author: '', url: 'https://www.douyin.com/video/' + id, stats: null, via: 'html' }
      }
    }
    return { ok: false, error: '拉视频详情失败（HTTP ' + r.httpStatus + '）' }
  } catch (e) {
    return { ok: false, error: (e.cause && e.cause.code) || e.message }
  }
}

/**
 * 操作记账：追加一条到 data/douyin-ops/records.jsonl（与 B 站 bili-ops 的 records 同构）。
 * 只记本地动作（存 cookie / 拉评论 / 起草 / 打开创作者中心），抖音线上状态一律不伪造。
 */
export function opsLog(root, type, detail = {}) {
  const dir = join(root, 'data', 'douyin-ops')
  const file = join(dir, 'records.jsonl')
  try {
    mkdirSync(dir, { recursive: true })
    const rec = { at: new Date().toISOString(), type, ...detail }
    appendFileSync(file, JSON.stringify(rec) + '\n')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

export function opsRead(root, { limit = 50 } = {}) {
  const file = join(root, 'data', 'douyin-ops', 'records.jsonl')
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter((s) => s.trim())
    return { ok: true, records: lines.slice(-limit).reverse().map((s) => { try { return JSON.parse(s) } catch { return null } }).filter(Boolean), total: lines.length }
  } catch {
    return { ok: true, records: [], total: 0 }
  }
}

/**
 * [qqbot-mod] douyin-like 2026-10-28：给抖音视频点赞 / 取消赞（尽力而为）。
 *
 * 实测结论（`tmp/probe-dy-actions.mjs` / `probe-dy-actions2.mjs`）：
 *  · `/aweme/v1/web/commit/item/digg/` 在 a_bogus 签名下回 **403（空 body）**，
 *    与 `/aweme/v1/web/aweme/post/` 的 `Blocked by ArgusSecurityPlugin Signature Not Found` 同类；
 *  · 也就是说"点赞"这条写路径还要 Argus/X-Bogus 级签名，本机只有 a_bogus；
 *  · 所以本函数会把 403 明确翻成"需要更强签名"的人话，不当成"网络错误"。
 * 只读路径（视频详情 / 评论列表）是通的，喜欢就先用它们。
 */
export async function diggVideo(root, { awemeId, like = true } = {}) {
  requireOutbound(root)
  const id = String(awemeId || '').trim()
  if (!/^\d{15,25}$/.test(id)) return { ok: false, error: '视频 ID 不对：' + id.slice(0, 40) }
  const st = platformState(root, PLATFORM)
  if (st.cooling) return { ok: false, cooling: true, error: '抖音在冷却中（到 ' + new Date(st.backoffUntil).toLocaleTimeString() + '），先歇一会儿' }
  try {
    const r = await signedGet(root, '/aweme/v1/web/commit/item/digg/', {
      aweme_id: id,
      type: like ? '1' : '0',
      channel_id: '0',
    }, { referer: 'https://www.douyin.com/video/' + id })
    if (r.httpStatus === 403) {
      return {
        ok: false,
        blocked: true,
        httpStatus: 403,
        error: '抖音点赞被签名挡住（403 / ArgusSecurityPlugin）——a_bogus 不够，得 X-Bogus/Argus 那种设备票；这条路径暂时做不了，建议在 App 里手动点，或把视频链给我由我打开页面',
      }
    }
    if (!r.ok) {
      if (looksLikeRisk(r.httpStatus, r.text)) {
        noteRisk(root, PLATFORM, { code: r.httpStatus, message: String(r.text || '').slice(0, 160) })
        return { ok: false, risk: true, error: '被风控了（HTTP ' + r.httpStatus + '），已进 30 分钟冷却' }
      }
      return { ok: false, error: '点赞失败：HTTP ' + r.httpStatus }
    }
    let j = null
    try { j = JSON.parse(r.text) } catch { return { ok: false, error: '接口回了非 JSON（可能被风控）' } }
    if (Number(j.status_code ?? 0) !== 0) return { ok: false, error: '接口报错 status_code=' + j.status_code + ' ' + String(j.status_msg || '') }
    return { ok: true, awemeId: id, liked: !!like, msg: like ? '已点赞' : '已取消赞' }
  } catch (e) {
    return { ok: false, error: (e.cause && e.cause.code) || e.message }
  }
}

/**
 * 我关注/互关的人（只读）。实测 `/aweme/v1/web/im/spotlight/relation/` 会回 JSON（status_code 0），
 * 但对方账号 followings 常常是空数组 —— 拿得到就拿，拿不到就老实说"平台没给"。
 */
export async function followingList(root, { count = 20 } = {}) {
  try {
    const r = await signedGet(root, '/aweme/v1/web/im/spotlight/relation/', { count: String(count), cursor: '0' })
    if (!r.ok) return { ok: false, httpStatus: r.httpStatus, error: '拉关注列表失败：HTTP ' + r.httpStatus, users: [] }
    let j = null
    try { j = JSON.parse(r.text) } catch { return { ok: false, error: '接口回了非 JSON', users: [] } }
    const arr = Array.isArray(j.followings) ? j.followings : []
    return {
      ok: true,
      total: arr.length,
      users: arr.map((u) => ({
        nickname: String(u.nickname || '').slice(0, 40),
        uniqueId: String(u.unique_id || ''),
        secUid: String(u.sec_uid || ''),
      })),
      note: arr.length === 0 ? '平台这次没给关注列表（接口 200 但 followings 为空），私信只能去 App 里手动发' : '',
    }
  } catch (e) {
    return { ok: false, error: (e.cause && e.cause.code) || e.message, users: [] }
  }
}

// ── [[douyin-replies] 回复回执台账：自动巡检与人工回复共用的唯一事实源 ──
// pending=已预留可能发出；sent=有平台 cid 回执；unwritten=明确未发出（可重新起草）。
const REPLIES_FILE = (root) => join(root, 'data', 'douyin-ops', 'replies.jsonl')

function __repliesRead(root) {
  try {
    return readFileSync(REPLIES_FILE(root), 'utf8').split('\n').filter((s) => s.trim())
      .map(s => JSON.parse(s))
  } catch (err) {
    if (err.code==='ENOENT') return []
    throw new Error('抖音回复台账不可读，暂停写入')
  }
}

/** 起草一条回复进待审（同一评论重复起草会更新原草稿而不是堆重复）。 */
export function replyDraft(root, args) {
  try {return exclusive(root,()=>replyDraftLocked(root,args))}
  catch {return {ok:false,error:'台账忙或不可读，暂停写入'}}
}
function replyDraftLocked(root, { awemeId, cid, rootId, replyToReplyId, nickname, comment, text, videoUrl, accountKey, accountTag, botId, source } = {}) {
  const list = __repliesRead(root)
  if (replyToReplyId != null && String(replyToReplyId).trim() !== '' && !/^\d{1,30}$/.test(String(replyToReplyId))) return { ok: false, error: '被回复的楼中楼 cid 不正确' }
  const key = String(awemeId || '') + '|' + (cid ? 'cid:'+(replyToReplyId || cid) : String(comment || '').slice(0, 60))
  const matches=r=>(cid ? targetKey(r) : r.key)===key && sameAccount(r,accountKey)
  if(list.some(r=>matches(r) && r.status==='sent'))return {ok:false,error:'已有回复回执'}
  const prev = list.find((r) => matches(r) && r.status === 'pending')
  if (prev) {
    if(prev.attemptedAt || !prev.accountKey || prev.accountKey!==accountKey || prev.source!==source ||
       !(source==='manual-queue'||(source==='auto' && prev.retryLogin===true)))
      return {ok:false,error:'已预留或待核对，不能改绑'}
    if (text) prev.text = String(text).slice(0, 300)
    if (accountKey) prev.accountKey = String(accountKey)
    if (accountTag) prev.accountTag = String(accountTag)
    if (botId) prev.botId = String(botId)
    if (rootId) prev.rootId = String(rootId)
    if (replyToReplyId) prev.replyToReplyId = String(replyToReplyId)
    if (source) prev.source = String(source)
    delete prev.retryLogin
    delete prev.retryReason
    prev.updatedAt = Date.now()
  } else {
    list.push({
      id: 'dy-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
      key, cid: String(cid || ''),
      ...(rootId ? { rootId: String(rootId) } : {}),
      ...(replyToReplyId ? { replyToReplyId: String(replyToReplyId) } : {}),
      awemeId: String(awemeId || ''),
      nickname: String(nickname || ''),
      comment: String(comment || '').slice(0, 300),
      text: String(text || '').slice(0, 300),
      videoUrl: String(videoUrl || ''),
      status: 'pending',
      source: String(source || 'manual-legacy'),
      ...(accountKey ? { accountKey: String(accountKey) } : {}),
      ...(accountTag ? { accountTag: String(accountTag) } : {}),
      ...(botId ? { botId: String(botId) } : {}),
      createdAt: Date.now(),
    })
  }
  try {
    mkdirSync(join(root, 'data', 'douyin-ops'), { recursive: true })
    saveReplies(root,list)
    return { ok: true, id:(prev || list[list.length - 1]).id }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

function saveReplies(root,list) {
  const f=REPLIES_FILE(root), tmp=f+'.'+process.pid+'.tmp'
  writeFileSync(tmp,list.map(x=>JSON.stringify(x)).join('\n'))
  renameSync(tmp,f)
}

export function replyList(root, {all=false}={}) {
  const list = __repliesRead(root)
  return { ok: true, replies: (all?list:list.slice(-60)).reverse(), total: list.length }
}

/** 更新待审回复：改文字 / 标记已发 / 标记可在授权恢复后有限重试。 */
export function replyUpdate(root, args) {
  try {return exclusive(root,()=>replyUpdateLocked(root,args))}
  catch {return {ok:false,error:'台账忙或不可读，暂停写入'}}
}
function replyUpdateLocked(root, { id, text, status, retryLogin, retryReason, receipt, attempted } = {}) {
  const list = __repliesRead(root)
  const r = list.find((x) => x.id === id)
  if (!r) return { ok: false, error: '找不到这条待审回复' }
  // 状态机只认得明确转换：pending -> sent（必须带平台回执）或 pending -> unwritten（明确未被平台接受）。
  // 其他状态字符串（空串、pending、unknown 等）一律拒绝：空串曾能绕过上面的 sent 保护，
  // 把已发回执改成“无状态”后就能重新起草并二次发送。
  if (r.status === 'sent' && (status != null || text != null)) return { ok: false, error: '已发回执不可变更' }
  if (status != null) {
    const from = String(r.status || '')
    const to = String(status)
    if (to === 'sent') {
      if (from !== 'pending') return { ok: false, error: '只有待发送的预留才能凭回执记为已发' }
      if (!receipt) return { ok: false, error: '缺少回执' }
    } else if (to === 'unwritten') {
      if (from !== 'pending') return { ok: false, error: '只有待发送的预留才能标记为未发出' }
    } else {
      return { ok: false, error: '不允许的状态变更' }
    }
  }
  if (text != null) {
    if (r.attemptedAt) return { ok: false, error: '已尝试发送，禁止编辑' }
    if (r.status !== 'pending') return { ok: false, error: '只有待发送的草稿可以编辑' }
  }
  if (attempted === true && r.status !== 'pending') return { ok: false, error: '只有待发送的草稿可以记录尝试标记' }
  if (retryLogin===true && r.status==='pending') {
    r.retryLogin = true
    if (retryReason) r.retryReason = String(retryReason).slice(0, 40)
  } else {
    delete r.retryLogin
    delete r.retryReason
  }
  if (receipt && status==='sent') r.receipt=String(receipt)
  if (text != null) r.text = String(text).slice(0, 300)
  if (status != null) r.status = String(status)
  if (status === 'sent') r.sentAt = Date.now()
  if (attempted === true) r.attemptedAt = Date.now()
  r.updatedAt = Date.now()
  try {
    saveReplies(root,list)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

/** 旧互动写入口的配额闸门；评论回复的持久防重/回执走 replyDouyinOnce 与 comment-watch。 */
export async function gateAction(root, kind, opts = {}) {
  return gate(root, PLATFORM, kind, opts)
}
export function noteCommentRisk(root, hit = {}) {
  return noteRisk(root, PLATFORM, hit)
}

export const CAPABILITIES = {
  login: { auto: false, how: '官方登录页 + 二维码 + 手工粘 Cookie' },
  // 投稿只走 publish_center 的持久专窗：上传→填稿/选封面→运营者授权→真实点击一次→作品列表回读。
  // 诊断/查询只读；平台本人验证交给运营者；审核中不等于已公开。
  diagnose: { auto: true, how: '只读检查明确绑定的创作者页面、登录态、上传/转码/封面/文案状态' },
  prepare: { auto: true, how: '在已绑定的草稿页核对/填写标题、正文与原生话题，不打开其它标签页' },
  upload: { auto: 'configurable', assisted: true, how: 'publish-center 在持久专窗的空白上传页核验账号/母版哈希后上传一次；新稿必须同时选定封面' },
  submit: { auto: 'configurable', operatorFinal: false, modes: ['draft_only', 'confirm_after_upload', 'auto_after_authorization'], defaultMode: 'confirm_after_upload', how: '由运营者配置三种模式；运营者授权并确认后，服务在绑定的创作者页面真实点击发布；平台本人验证（短信/扫码/刷脸）由运营者完成，绝不绕过' },
  query: { auto: true, readOnly: true, how: '只读回读绑定页面状态；自动接口受签名/权限限制' },
  upload_legacy: { auto: false, deprecated: true, how: '旧手动上传入口已停用，仅保留历史调用说明' },
  publish: { auto: 'configurable', how: '同 submit：是否自动提交由运营者模式配置与任务授权共同决定' },
  comment: { auto: true, write: true, signer: 'ticket_guard_v2 + a_bogus + session-dtrait', how: '只读评论可用；运营者导出 ticket-guard 材料后，可由 comment-watch 自动回复自己作品下的评论并取得平台 cid 回执' },
  analytics: { auto: false, how: '登录态与账号统计可见；作品级数据要设备票，暂不自动拉' },
}
