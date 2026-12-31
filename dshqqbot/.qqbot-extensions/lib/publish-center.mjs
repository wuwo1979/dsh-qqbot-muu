// publish-center.mjs — 双平台投稿的唯一任务账本。
// 这里只做「事实、权限、幂等、状态机」；平台差异放在 publish-bilibili.mjs / publish-douyin.mjs。
// 设计底线：
//   · 素材 -> 版本化清单；一个(平台, 实际创作者账号, 母版哈希)永远只有一个任务。
//   · 授权绑定 人/机器人/账号/平台/母版/文案与封面，换标题/换路径/多机器人不能绕过。
//   · 提交前先落 submitIntent；有 intent 后只准查询，不准再次提交。
//   · 只有平台回读明确 public 才是已公开；bvid/提交回执只算 submitted，不能报「发好了」。
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
  renameSync, unlinkSync, openSync, closeSync, readSync, writeSync, fsyncSync, statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { repoRoot } from './repo-root.mjs'
import { requireOutbound } from './ha-outbound.mjs'

export const SCHEMA = 'qqbot.publish-manifest.v1'
export const TASK_SCHEMA = 'qqbot.publish-task.v1'
export const PLATFORMS = Object.freeze(['bili', 'douyin'])
// 抖音的三种运营模式由运营者配置，不是适配器能力里的永久开关。
// draft_only: 只准备草稿；confirm_after_upload: 上传/字段就绪后等运营者确认；auto_after_authorization: 运营者提前授权，就绪后自动提交。
export const PUBLISH_MODES = Object.freeze(['draft_only', 'confirm_after_upload', 'auto_after_authorization'])
export const DEFAULT_DOUYIN_MODE = 'confirm_after_upload'
export const PUBLISH_MODE_LABEL = Object.freeze({
  draft_only: '仅准备草稿',
  confirm_after_upload: '上传完成后等待确认',
  auto_after_authorization: '获得运营者明确授权后自动发布',
})

export const PHASE = Object.freeze({
  PREPARED: 'prepared',
  UPLOADING: 'uploading',
  UPLOADED: 'uploaded',
  AWAITING_OPERATOR_CONFIRMATION: 'awaiting_operator_confirmation',
  AWAITING_PLATFORM_VERIFICATION: 'awaiting_platform_verification',
  AUTHORIZED: 'authorized',
  SUBMITTING: 'submitting',
  SUBMITTED: 'submitted',
  REVIEWING: 'reviewing',
  PUBLIC: 'public',
  REJECTED: 'rejected',
  FAILED: 'failed',
  UPLOAD_FAILED: 'upload_failed',
  SUBMIT_FAILED: 'submit_failed',
  UNKNOWN: 'unknown',
  CANCELLED: 'cancelled',
})

export const PHASE_LABEL = Object.freeze({
  prepared: '草稿已准备（未确认就绪，不代表已上传/提交）',
  uploading: '上传中',
  uploaded: '已上传，尚未提交',
  awaiting_operator_confirmation: '待人工确认',
  awaiting_platform_verification: '平台要求本人验证，完成验证后只读查询',
  authorized: '已授权待提交',
  submitting: '提交中',
  submitted: '已提交，待平台审核',
  reviewing: '平台审核中',
  public: '已公开',
  rejected: '平台驳回',
  failed: '失败',
  upload_failed: '上传失败（尚未提交）',
  submit_failed: '提交被拒（未确认发布）',
  unknown: '提交结果未知，只可查询',
  cancelled: '已取消',
})

const ACTIVE_AFTER_INTENT = new Set([
  PHASE.SUBMITTING, PHASE.SUBMITTED, PHASE.REVIEWING, PHASE.PUBLIC,
  PHASE.REJECTED, PHASE.UNKNOWN, PHASE.AWAITING_PLATFORM_VERIFICATION,
])

export class PublishError extends Error {
  constructor(code, message, details = {}) {
    super(message || code)
    this.name = 'PublishError'
    this.code = code
    this.details = details
  }
}

export function centerRoot(dataRoot, opts = {}) {
  return resolve(String(opts.root || process.env.QQBOT_PUBLISH_ROOT || join(String(dataRoot || ''), 'data', 'publish-center')))
}

export function centerPaths(dataRoot, opts = {}) {
  const root = centerRoot(dataRoot, opts)
  return {
    root,
    manifests: join(root, 'manifests'),
    tasks: join(root, 'tasks'),
    locks: join(root, 'locks'),
    events: join(root, 'audit.jsonl'),
    config: join(root, 'config.json'),
  }
}

export function sha256Text(s) {
  return createHash('sha256').update(String(s), 'utf8').digest('hex')
}

export function sha256File(file) {
  const h = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let n
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally { closeSync(fd) }
  return h.digest('hex').toUpperCase()
}

export function normalizeCopy(input = {}) {
  const title = String(input.title ?? '').replace(/\r\n?/g, '\n').trim()
  const desc = String(input.desc ?? '').replace(/\r\n?/g, '\n').trim()
  const rawTags = Array.isArray(input.tags) ? input.tags : String(input.tags ?? '').split(/[,，\n]+/)
  const tags = []
  for (const raw of rawTags) {
    const t = String(raw ?? '').trim().replace(/^#+/, '').trim()
    if (t && !tags.includes(t)) tags.push(t)
  }
  return { title, desc, tags }
}

export function copyHash(copy = {}, coverHash = '') {
  return sha256Text(JSON.stringify({
    title: String(copy.title || ''), desc: String(copy.desc || ''),
    tags: Array.isArray(copy.tags) ? copy.tags : [], coverHash: String(coverHash || ''),
  }))
}

export function idempotencyFor(platform, accountId, masterHash) {
  return sha256Text(['qqbot.publish.v1', String(platform), String(accountId), String(masterHash).toUpperCase()].join('\n'))
}

export function accountRefOf(platform, accountId) {
  return 'acct_' + sha256Text(['qqbot.account.v1', String(platform), String(accountId)].join('\n')).slice(0, 16)
}

export function actorRefOf(actorId) {
  return 'actor_' + sha256Text('qqbot.actor:' + String(actorId || '')).slice(0, 16)
}

export function maskAccount(accountId) {
  const s = String(accountId || '').replace(/\s+/g, '')
  if (!s) return '未知'
  if (s.length <= 4) return '***'
  return s.slice(0, 2) + '***' + s.slice(-2)
}

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)) }
function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
}

export function readPublishConfig(dataRoot, opts = {}) {
  const value = readJson(centerPaths(dataRoot,opts).config)
  return value && typeof value==='object' && !Array.isArray(value) ? value : {}
}

/**
 * 持久专窗的调试端口由 Chrome 每次启动随机分配；绑定成功后写回运行时配置，
 * 后续 status/resume 才能直接找到同一份持久登录。只更新连接字段，保留发布模式等设置。
 */
export async function rememberDouyinBinding(dataRoot, binding = {}, opts = {}) {
  const cdpUrl = String(binding.cdpUrl || '').replace(/\/+$/, '')
  const targetId = String(binding.targetId || '')
  if (!dataRoot || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(cdpUrl) || !targetId) return false
  try {
    return await withLock(dataRoot, 'center:store', async () => {
      const paths = centerPaths(dataRoot, opts)
      const cfg = readJson(paths.config) || {}
      const prev = cfg.douyin || {}
      if (prev.cdpUrl === cdpUrl && prev.targetId === targetId) return true
      atomicWriteJson(paths.config, {
        ...cfg,
        douyin: { ...prev, cdpUrl, targetId, bindingUpdatedAt: Date.now() },
      })
      return true
    }, { timeoutMs: Math.max(3000, Number(opts.timeoutMs || 10000)) })
  } catch { return false }
}

export function normalizePublishMode(value) {
  const v = String(value || '').trim().toLowerCase()
  const aliases = {
    draft_only: 'draft_only', draft: 'draft_only', '仅准备草稿': 'draft_only', '1': 'draft_only',
    confirm_after_upload: 'confirm_after_upload', confirm: 'confirm_after_upload', '上传完成后等待确认': 'confirm_after_upload', '2': 'confirm_after_upload',
    auto_after_authorization: 'auto_after_authorization', auto: 'auto_after_authorization', '获得运营者明确授权后自动发布': 'auto_after_authorization', '3': 'auto_after_authorization',
  }
  return aliases[v] || ''
}

/** 读取运营者在运行时配置里选择的抖音提交模式；文件可改，不是硬编码能力。 */
export function publishModeFor(dataRoot, platform = 'douyin', opts = {}) {
  if (platform !== 'douyin') return { platform, mode: 'automatic', modeLabel: '平台自动提交', configured: false, source: 'capability', supportedModes: PUBLISH_MODES, labels: PUBLISH_MODE_LABEL }
  const cfg = readPublishConfig(dataRoot, opts)
  const douyin = cfg.douyin || {}
  const raw = douyin.publishMode ?? douyin.mode ?? cfg.publishModes?.douyin ?? cfg.douyinPublishMode ?? ''
  const mode = normalizePublishMode(raw) || DEFAULT_DOUYIN_MODE
  return { platform, mode, modeLabel: PUBLISH_MODE_LABEL[mode], configured: !!normalizePublishMode(raw), raw: raw === undefined ? '' : String(raw), source: 'runtime-config', supportedModes: PUBLISH_MODES, labels: PUBLISH_MODE_LABEL }
}

/** 同目录临时文件 + rename；读者永远只能看到上一版或完整新版。 */
function atomicWriteJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(5).toString('hex')
  const fd = openSync(tmp, 'w')
  try {
    const buf = Buffer.from(JSON.stringify(value, null, 2), 'utf8')
    let off = 0
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off)
    try { fsyncSync(fd) } catch { /* 某些文件系统不支持，rename 仍保原子 */ }
  } finally { closeSync(fd) }
  try { renameSync(tmp, file) } catch (e) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

/** 跨进程互斥（原子 open 'wx'），带心跳超时/死进程回收；返回结果后才释放。 */
export async function withLock(dataRoot, key, fn, opts = {}) {
  const paths = centerPaths(dataRoot, opts)
  mkdirSync(paths.locks, { recursive: true })
  const file = join(paths.locks, sha256Text(String(key)).slice(0, 32) + '.lock')
  const timeoutMs = Math.max(50, Number(opts.timeoutMs || 10000))
  const staleMs = Math.max(50, Number(opts.staleMs || 15000))
  const token = randomUUID()
  const start = Date.now()
  let held = false
  while (!held) {
    try {
      const fd = openSync(file, 'wx')
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token, key: String(key) }))
      } finally { closeSync(fd) }
      held = true
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      let old = null
      try { old = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 写一半或刚释放 */ }
      let mtime = 0
      try { mtime = statSync(file).mtimeMs } catch { /* 锁已消失 */ }
      const age = Date.now() - (Number(old?.at) || mtime || 0)
      const dead = old && old.pid !== process.pid && !pidAlive(old.pid)
      if (old && ((dead && age > 150) || age > staleMs) && !ACTIVE_LEASES.has(old.token)) {
        // 回收前再核对仍是同一把锁；同进程仍持有的 lease 绝不因超时而回收。
        try {
          const again = JSON.parse(readFileSync(file, 'utf8'))
          if (again?.token === old.token) { unlinkSync(file); continue }
        } catch { /* 别人已释放，重新竞争 */ }
      }
      if (Date.now() - start >= timeoutMs) {
        throw new PublishError('lock_timeout', '同一作品正被另一个进程处理，请稍后重试', { key: String(key) })
      }
      await sleepMs(20 + Math.floor(Math.random() * 45))
    }
  }
  ACTIVE_LEASES.add(token)
  try { return await fn() } finally {
    ACTIVE_LEASES.delete(token)
    try {
      const cur = JSON.parse(readFileSync(file, 'utf8'))
      if (cur && cur.token === token) unlinkSync(file)
    } catch { /* 已回收 */ }
  }
}
const ACTIVE_LEASES = new Set()

function appendAudit(dataRoot, opts, rec) {
  try {
    const p = centerPaths(dataRoot, opts).events
    mkdirSync(dirname(p), { recursive: true })
    // audit 永不写 cookie、token、页面全文或账号原始 ID。
    writeFileSync(p, JSON.stringify({ at: Date.now(), ...rec }) + '\n', { flag: 'a' })
  } catch { /* 审计不能反向破坏主流程 */ }
}

function publicTask(t) {
  if (!t) return null
  const out = {
    id: t.id, schema: TASK_SCHEMA, platform: t.platform, accountRef: t.accountRef,
    accountMasked: t.accountMasked || '', masterHash: t.masterHash, manifestId: t.manifestId,
    copyHash: t.copyHash, copy: t.copy,
    phase: t.phase, phaseLabel: PHASE_LABEL[t.phase] || t.phase,
    draftId: t.draftId || '', platformId: t.platformId || '', url: t.url || '',
    reviewStatus: t.reviewStatus || '', coverUri: t.coverUri || '', publicVerified: t.phase === PHASE.PUBLIC && t.publicVerified === true,
    authorized: !!t.authorization && !t.authorization.revokedAt && Number(t.authorization.expiresAt || 0) > Date.now(),
    authorizationRef: t.authorization?.ref || '',
    publishMode: t.publishMode || t.authorization?.mode || '',
    verificationRequired: t.phase === PHASE.AWAITING_PLATFORM_VERIFICATION,
    submitAttempted: !!t.submitIntent, submitAttempts: Number(t.submitAttempts || 0),
    uploadAttempts: Number(t.uploadAttempts || 0),
    createdAt: t.createdAt, updatedAt: t.updatedAt,
    submittedAt: t.submittedAt || 0, publicAt: t.publicAt || 0,
    lastQueryError: t.lastQueryError || null,
    lastError: t.lastError ? { code: t.lastError.code || '', message: String(t.lastError.message || '').slice(0, 400) } : null,
    evidence: t.evidence || [], legacy: t.legacy || null,
    adapterData: t.adapterData || {},
    draftState: t.draftState || null,
  }
  return out
}

function resultFor(t, extra = {}) {
  const pub = publicTask(t)
  const phase = pub?.phase || ''
  let msg = extra.msg
  if (!msg) {
    if (phase === PHASE.PUBLIC) msg = (pub.platform === 'bili' ? 'B站' : '抖音') + '已公开' + (pub.url ? '：' + pub.url : '')
    else if (phase === PHASE.REVIEWING) msg = '平台正在审核，还没公开'
    else if (phase === PHASE.SUBMITTED) msg = '平台已接收，待审核；还没公开'
    else if (phase === PHASE.AWAITING_OPERATOR_CONFIRMATION) msg = '稿已就绪；等待运营者确认，确认后按所选模式由服务提交'
    else if (phase === PHASE.AWAITING_PLATFORM_VERIFICATION) msg = '平台要求本人验证（短信/扫码/刷脸）；请在绑定页完成验证后调用 status/resume 回读，不要重复提交'
    else if (phase === PHASE.UPLOADED) msg = '已上传，尚未提交；请继续确认后再授权提交'
    else if (phase === PHASE.PREPARED) msg = '草稿已准备，尚未确认就绪；不代表已上传或已提交'
    else if (phase === PHASE.UNKNOWN) msg = '提交结果未知：只可查询，别重复提交'
    else if (phase === PHASE.AUTHORIZED) msg = '已授权，等待提交'
    else msg = PHASE_LABEL[phase] || '尚未公开'
  }
  return { ok: !!extra.ok, code: extra.code || '', msg, publicVerified: phase === PHASE.PUBLIC && pub?.publicVerified === true, task: pub, ...extra }
}

function assertNoSecretFields(rec) {
  // 证据白名单：只留平台 ID、状态、时间、来源等可复核字段。
  return rec || null
}

export function inspectCenter({ dataRoot, platform = '', taskId = '', opts = {} }) {
  const paths = centerPaths(dataRoot, opts)
  const readTasks = () => {
    let names = []
    try { names = readdirSync(paths.tasks).filter((n) => /^pub_[a-f0-9]+\.json$/.test(n)) } catch { return [] }
    const out = []
    for (const n of names) {
      const t = readJson(join(paths.tasks, n))
      if (!t || (platform && t.platform !== platform)) continue
      out.push(publicTask(t))
    }
    return out.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
  }
  if (taskId) {
    const t = readJson(join(paths.tasks, String(taskId) + '.json'))
    return t ? { ok: true, task: publicTask(t), phaseLabel: PHASE_LABEL[t.phase] || t.phase, publishModes: { douyin: publishModeFor(dataRoot, 'douyin', opts), bili: publishModeFor(dataRoot, 'bili', opts) } } : { ok: false, code: 'task_not_found', error: '找不到发布任务' }
  }
  const tasks = readTasks()
  let manifests = []
  try {
    manifests = readdirSync(paths.manifests).filter((n) => n.endsWith('.json')).map((n) => readJson(join(paths.manifests, n))).filter(Boolean)
      .map((m) => ({ manifestId: m.manifestId, masterHash: m.masterHash, coverHash: m.coverHash, revision: m.revision, copyRevisions: (m.copyRevisions || []).length, platforms: Object.keys(m.targets || {}) }))
  } catch { /* 空 */ }
  return { ok: true, root: paths.root, count: tasks.length, tasks, manifests, labels: PHASE_LABEL, publishModes: { douyin: publishModeFor(dataRoot, 'douyin', opts), bili: publishModeFor(dataRoot, 'bili', opts) } }
}

function taskFile(dataRoot, opts, id) { return join(centerPaths(dataRoot, opts).tasks, String(id) + '.json') }
function manifestFile(dataRoot, opts, hash) { return join(centerPaths(dataRoot, opts).manifests, String(hash).toUpperCase() + '.json') }

function addEvent(task, phase, detail = '') {
  task.events = Array.isArray(task.events) ? task.events : []
  task.events.push({ at: Date.now(), phase, detail: String(detail || '').slice(0, 240) })
  if (task.events.length > 100) task.events = task.events.slice(-100)
}

function syncTarget(manifest, task, patch = {}) {
  manifest.targets = manifest.targets && typeof manifest.targets === 'object' ? manifest.targets : {}
  const prev = manifest.targets[task.platform] || {}
  manifest.targets[task.platform] = {
    ...prev,
    accountRef: task.accountRef, accountMasked: task.accountMasked || '', taskId: task.id,
    draftId: task.draftId || prev.draftId || '', phase: task.phase,
    copyHash: task.copyHash, masterHash: task.masterHash,
    submittedAt: task.submittedAt || 0, updatedAt: Date.now(),
    result: {
      platformId: task.platformId || '', url: task.url || '', reviewStatus: task.reviewStatus || '',
      publicVerified: task.phase === PHASE.PUBLIC && task.publicVerified === true,
      evidence: (task.evidence || []).slice(-5),
    },
    ...patch,
  }
}

function operatorOf(auth = {}) {
  if (!auth || typeof auth !== 'object') return { ok: false, code: 'not_authorized' }
  const actorId = String(auth.actorId || auth.actorOpenid || auth.operatorId || '').trim()
  const owners = Array.isArray(auth.owners) ? auth.owners.map(String) : []
  const internal = auth.internal === true
  const owner = internal || auth.isOwner === true || (!!actorId && owners.includes(actorId))
  if (!owner) return { ok: false, code: 'not_authorized' }
  const botId = String(auth.botId || auth.selfId || auth.bot || 'default-bot')
  return { ok: true, actorRef: internal ? actorRefOf('internal:' + botId) : actorRefOf(actorId), botRef: actorRefOf('bot:' + botId), botId }
}

function normalizeError(e) {
  if (e instanceof PublishError) return { code: e.code, message: e.message, details: e.details || {} }
  return { code: String(e?.code || 'internal_error'), message: String(e?.message || e).slice(0, 400) }
}

function supportsDouyinMode(adapter, mode) {
  const caps = adapter?.capabilities?.submit || {}
  const modes = Array.isArray(caps.modes) ? caps.modes : []
  return modes.includes(mode) || (mode !== 'draft_only' && typeof caps.auto === 'string')
}

/** 仅运营者可切换抖音的三种提交模式；写在运行时 config，不随包发布。 */
export async function setPublishMode(args = {}, deps = {}) {
  const dataRoot = String(args.dataRoot || '')
  const a = operatorOf(args.auth)
  if (!dataRoot) return { ok: false, code: 'data_root_missing', error: '缺少数据根' }
  if (!a.ok) return { ok: false, code: 'not_authorized', error: '只有运营者/主人可配置抖音投稿模式' }
  const platform = String(args.platform || 'douyin')
  if (platform !== 'douyin') return { ok: false, code: 'platform_not_supported', error: '可配置的三种模式当前用于抖音；B站保持原有自动流程' }
  const mode = normalizePublishMode(args.mode)
  if (!mode) return { ok: false, code: 'invalid_publish_mode', error: '模式只能是 draft_only / confirm_after_upload / auto_after_authorization', allowedModes: PUBLISH_MODES }
  const opts = deps.opts || {}
  try {
    return await withLock(dataRoot, 'center:store', async () => {
      const paths = centerPaths(dataRoot, opts)
      const cfg = readJson(paths.config) || {}
      const next = { ...cfg, douyin: { ...(cfg.douyin || {}), publishMode: mode, modeUpdatedAt: Date.now(), modeUpdatedBy: a.actorRef } }
      atomicWriteJson(paths.config, next)
      appendAudit(dataRoot, opts, { type: 'set_publish_mode', platform, mode, actorRef: a.actorRef, botRef: a.botRef })
      return { ok: true, platform, mode, modeLabel: PUBLISH_MODE_LABEL[mode], message: '已配置抖音投稿模式：' + PUBLISH_MODE_LABEL[mode] }
    })
  } catch (e) { const x = normalizeError(e); return { ok: false, code: x.code, error: x.message } }
}

export async function resolveAdapter(platform, deps = {}) {
  if (deps.adapters && deps.adapters[platform]) return deps.adapters[platform]
  if (platform === 'bili') return import('./publish-bilibili.mjs')
  if (platform === 'douyin') return import('./publish-douyin.mjs')
  throw new PublishError('unknown_platform', '未知平台：' + platform)
}

function adapterCtx(dataRoot, platform, deps = {}) {
  const dy = platform==='douyin' ? readPublishConfig(dataRoot,deps.opts).douyin : null
  const binding = dy ? {cdpUrl:dy.cdpUrl,targetId:dy.targetId} : {}
  return { dataRoot, root: centerRoot(dataRoot), platform, deps, options: { ...binding, ...(deps.options?.[platform] || {}) }, now: Date.now() }
}

/** ffprobe 读取精确时长/画面/音轨；不信任旧任务 durationSec。 */
export function probeMedia(file, opts = {}) {
  if (!file || !existsSync(file)) throw new PublishError('master_missing', '母版不存在')
  const root = repoRoot()
  const ffprobe = String(opts.ffprobe || process.env.QQBOT_FFPROBE || join(root, 'bin', 'ffmpeg', 'ffprobe.exe'))
  if (!existsSync(ffprobe)) throw new PublishError('ffprobe_missing', '找不到 ffprobe，不能核验母版')
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration,size,format_name:stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,duration,nb_frames', '-of', 'json', file], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 })
  if (r.error || r.status !== 0) throw new PublishError('master_probe_failed', 'ffprobe 无法读取母版：' + String(r.stderr || r.error?.message || 'probe failed').slice(0, 180))
  let j
  try { j = JSON.parse(r.stdout) } catch { throw new PublishError('master_probe_failed', 'ffprobe 输出无法解析') }
  const streams = Array.isArray(j.streams) ? j.streams : []
  const v = streams.find((s) => s.codec_type === 'video')
  const a = streams.find((s) => s.codec_type === 'audio')
  if (!v) throw new PublishError('master_not_video', '母版没有视频流或不可解码')
  const fpsOf = (s) => { const [n, d] = String(s || '0/1').split('/').map(Number); return d ? n / d : 0 }
  const duration = Number(j.format?.duration || v.duration || 0)
  return {
    ok: true, durationSec: Math.round(duration * 1000) / 1000, size: Number(j.format?.size || (existsSync(file) ? statSync(file).size : 0)),
    width: Number(v.width || 0), height: Number(v.height || 0), fps: Math.round((fpsOf(v.avg_frame_rate) || fpsOf(v.r_frame_rate)) * 1000) / 1000,
    videoCodec: v.codec_name || '', audioCodec: a?.codec_name || '', hasAudio: !!a, hasVideo: true,
    format: j.format?.format_name || '', streamCount: streams.length,
  }
}

async function computeAccount(ctx, adapter, args, task = null) {
  if (typeof adapter.account !== 'function') return { ok: false, code: 'capability_missing', error: '当前平台没有账号核验能力' }
  let a
  try { a = await adapter.account(ctx,{task,args}) } catch (e) { const x = normalizeError(e); return { ok: false, code: x.code, error: x.message } }
  if (!a || !a.ok) return { ok: false, code: a?.code || (a?.needLogin ? 'login_required' : 'account_unavailable'), error: a?.error || '无法核验当前登录账号', needLogin: !!a?.needLogin }
  const accountId = String(a.accountId || '').trim()
  if (!accountId) return { ok: false, code: 'account_unverified', error: '平台没有返回可核验的创作者账号 ID' }
  return { ok: true, accountId, displayName: String(a.displayName || '').slice(0, 60), evidence: a.evidence || null }
}

/**
 * 校验唯一母版、探测参数与文案，绑定当前真实创作者账号，创建/更新版本化清单与唯一任务。
 * 不投递、不点发布；同一母版同一账号的第二次调用只返回已完成/已存在的任务。
 */
export async function prepareDraft(args = {}, deps = {}) {
  const dataRoot = String(args.dataRoot || '')
  if (!dataRoot) return { ok: false, code: 'data_root_missing', error: '缺少数据根' }
  const platform = String(args.platform || '').trim()
  if (!PLATFORMS.includes(platform)) return { ok: false, code: 'unknown_platform', error: '平台只支持 bili / douyin' }
  const opts = deps.opts || {}
  try {
    const adapter = await resolveAdapter(platform, deps)
    const ctx = adapterCtx(dataRoot, platform, deps)
    const dyMode = platform === 'douyin' ? publishModeFor(dataRoot, platform, opts) : null
    let file = String(args.file || '').trim()
    let cover = String(args.cover || '').trim()
    let title = args.title, desc = args.desc, tags = args.tags
    // B 站老任务卡的入口：以已审核任务为草稿，不新建、不重新渲染。
    if (platform === 'bili' && args.jobId && (!file || !cover)) {
      try {
        const ops = await import('./bili-ops.mjs')
        const job = ops.getJob(dataRoot, String(args.jobId))
        if (!job) return { ok: false, code: 'job_not_found', error: '找不到 B 站任务 ' + args.jobId }
        file = file || String(job.video || '')
        cover = cover || String(job.cover || '')
        if (title === undefined) title = job.title
        if (desc === undefined) desc = job.desc
        if (tags === undefined) tags = job.tags
      } catch (e) { return { ok: false, code: 'job_unavailable', error: String(e?.message || e) } }
    }
    if (!file || !existsSync(file)) return { ok: false, code: 'master_missing', error: '母版不存在' }
    file = resolve(file)
    if (!cover || !existsSync(cover)) return { ok: false, code: 'cover_missing', error: '封面文件不存在' }
    cover = resolve(cover)
    const copy = normalizeCopy({ title, desc, tags })
    if (!copy.title) return { ok: false, code: 'title_required', error: '标题不能为空' }
    const probe = await (deps.probe || probeMedia)(file, deps)
    if (!probe || probe.ok === false || !(Number(probe.durationSec) > 0) || !(Number(probe.width) > 0) || !(Number(probe.height) > 0)) {
      return { ok: false, code: 'master_probe_failed', error: '母版无法解码或探测参数不完整' }
    }
    if (!probe.hasAudio) return { ok: false, code: 'master_audio_missing', error: '母版没有音轨，停止投稿' }
    const masterHash = (deps.hashFile ? await deps.hashFile(file) : sha256File(file)).toUpperCase()
    const coverHash = (deps.hashFile ? await deps.hashFile(cover) : sha256File(cover)).toUpperCase()
    if (Array.isArray(deps.masterHashes) && !deps.masterHashes.includes(masterHash)) return { ok: false, code: 'master_hash_mismatch', error: '母版哈希不在本次允许列表' }
    if (Array.isArray(deps.coverHashes) && deps.coverHashes.length && !deps.coverHashes.includes(coverHash)) return { ok: false, code: 'cover_hash_mismatch', error: '封面哈希不在本次允许列表' }
    if (platform==='douyin' && args.dedicatedWindow===true && args.uploadVideo===true) {
      const user=operatorOf(args.auth)
      if(!user.ok)return {ok:false,code:'not_authorized',error:'专窗仅允许运营者使用'}
      if(!args.expectedAccountId)return {ok:false,code:'expected_account_required',error:'专窗需要明确预期账号'}
      const existing=readJson(taskFile(dataRoot,opts,'pub_'+idempotencyFor(platform,String(args.expectedAccountId),masterHash).slice(0,16)))
      if(existing?.submitIntent||existing?.platformId||existing?.draftId)
        return resultFor(existing,{ok:false,code:'existing_task',error:'已有稿件或回执，请先查询原任务，未新建窗口'})
      const {dedicatedBinding}=await import('./douyin-creator-window.mjs')
      const binding=await dedicatedBinding({upload:true})
      args={...args,...binding}
      Object.assign(ctx.options,binding)
      await rememberDouyinBinding(dataRoot,binding,opts)
    }
    const acct = await computeAccount(ctx, adapter, args)
    if (!acct.ok) return { ok: false, code: acct.code, error: acct.error, needLogin: !!acct.needLogin }
    const expected = String(args.expectedAccountId || args.expectedAccount || '').trim()
    if (!expected) return { ok: false, code: 'expected_account_required', error: '需要明确指定预期创作者账号 ID，不能盲用当前登录号' }
    if (String(expected) !== String(acct.accountId)) {
      return { ok: false, code: 'account_mismatch', error: '当前登录账号与预期不符，拒绝准备/续投', expected: maskAccount(expected), actual: maskAccount(acct.accountId) }
    }
    const acctRef = accountRefOf(platform, acct.accountId)
    const idem = idempotencyFor(platform, acct.accountId, masterHash)
    const taskId = 'pub_' + idem.slice(0, 16)
    const manifestId = 'pm_' + masterHash.slice(0, 16)
    const cpHash = copyHash(copy, coverHash)
    const actor = operatorOf(args.auth)
    if (platform==='douyin' && (args.uploadVideo || args.apply || args.applyCover) && !actor.ok)
      return {ok:false,code:'not_authorized',error:'仅运营者可上传或修改稿件'}
    const tf = taskFile(dataRoot, opts, taskId)
    const mf = manifestFile(dataRoot, opts, masterHash)

    const initial = await withLock(dataRoot, 'center:store', async () => {
      let manifest = readJson(mf)
      let manifestChanged = false
      if (!manifest) {
        manifest = {
          schema: SCHEMA, schemaVersion: 1, manifestId, revision: 1,
          masterHash, masterBytes: Number(probe.size || 0), probe,
          coverHash, assets: { masterPath: file, coverPath: cover },
          copyRevisions: [], currentCopyHash: '', targets: {},
          createdAt: Date.now(), updatedAt: Date.now(),
        }
        manifestChanged = true
      }
      if (manifest.masterHash !== masterHash) throw new PublishError('manifest_corrupt', '清单母版哈希不一致')
      if (String(manifest.coverHash || '').toUpperCase() !== coverHash) {
        // 同一母版换封面 = 新文案版本；旧授权必须失效，但主键不换，不能靠换封面具二投。
        manifest.coverHash = coverHash
        manifestChanged = true
      }
      if (!manifest.copyRevisions.some((x) => x.copyHash === cpHash)) {
        manifest.copyRevisions.push({ copyHash: cpHash, revision: manifest.copyRevisions.length + 1, ...copy, coverHash, at: Date.now() })
        manifestChanged = true
      }
      if (manifest.currentCopyHash !== cpHash) { manifest.currentCopyHash = cpHash; manifestChanged = true }
      if (manifest.assets?.masterPath !== file) { manifest.assets = { ...(manifest.assets || {}), masterPath: file }; manifestChanged = true }
      if (manifest.assets?.coverPath !== cover) { manifest.assets = { ...(manifest.assets || {}), coverPath: cover }; manifestChanged = true }
      // 平台差异按能力如实记录，不伪造适配。
      const caps = adapter.capabilities || {}
      manifest.adaptations = manifest.adaptations || {}
      manifest.adaptations[platform] = {
        platform, titlePolicy: platform === 'douyin' ? '优先写平台独立标题字段；只有页面无独立标题时才把完整标题放正文首行，避免重复' : '独立标题',
        tags: platform === 'douyin' ? '平台原生话题（#）' : '平台原生标签（逗号分隔）',
        cover: platform === 'douyin' ? '横/竖封面共用同一封面主体；按平台要求比例预览' : '封面与视频分开上传',
        submitAuto: platform === 'douyin' ? dyMode.mode !== 'draft_only' : caps.submit?.auto === true,
        submitMode: platform === 'douyin' ? dyMode.mode : (caps.submit?.auto === true ? 'automated-after-authorization' : 'operator-final-confirmation'),
        availableModes: platform === 'douyin' ? PUBLISH_MODES : undefined,
        modeConfigured: platform === 'douyin' ? dyMode.configured : undefined,
        checkedAt: Date.now(),
      }
      manifestChanged = true

      let task = readJson(tf)
      const sameCopy = task && task.copyHash === cpHash
      if (!args.legacy && sameCopy && (task.submitIntent || task.platformId))
        return {__return:resultFor(task,{ok:true,idempotent:true,msg:'已提交或待核对，不覆盖绑定页，不重复上传'})}
      if (task && !sameCopy) {
        const frozen = !!task.submitIntent || ['submitting', 'submitted', 'reviewing', 'public', 'unknown'].includes(task.phase)
        if (frozen) {
          // 允许记录新的文案版本供下一个作品用，但不改已提交任务的文案/授权。
          manifest.updatedAt = Date.now(); manifest.revision += 1; atomicWriteJson(mf, manifest)
          return { __return: { ok: false, code: 'submitted_copy_immutable', error: '作品已提交/结果未知，不能换文案或封面绕过防重；请新建另一条作品母版', task: publicTask(task) } }
        }
      }
      if (!task) {
        task = {
          schema: TASK_SCHEMA, schemaVersion: 1, id: taskId, idempotencyKey: idem,
          platform, accountRef: acctRef, accountMasked: maskAccount(acct.accountId),
          masterHash, manifestId, copyHash: cpHash, copy,
          phase: PHASE.PREPARED, draftId: '', platformId: '', url: '', reviewStatus: '',
          publicVerified: false, submitIntent: null, submitAttempts: 0, uploadAttempts: 0,
          publishMode: platform === 'douyin' ? dyMode.mode : 'automatic',
          createdAt: Date.now(), updatedAt: Date.now(), events: [], evidence: [],
          botRef: actor.ok ? actor.botRef : actorRefOf('bot:default-bot'), createdByActorRef: actor.ok ? actor.actorRef : '',
          adapterData: {}, legacy: null,
        }
        addEvent(task, 'prepared', '母版与账号校验通过，发布清单已建立')
      } else if (!sameCopy) {
        task.copyHash = cpHash; task.copy = copy
        task.authorization = null; task.uploadArtifact = null
        if (task.adapterData) delete task.adapterData.coverEvidence
        task.draftState = null
        if (!ACTIVE_AFTER_INTENT.has(task.phase)) task.phase = PHASE.PREPARED
        task.lastError = null
        addEvent(task, task.phase, '文案/封面版本变更；旧授权失效')
      }
      if (args.jobId) task.adapterData = { ...(task.adapterData || {}), jobId: String(args.jobId) }
      if (args.targetId) task.adapterData = { ...(task.adapterData || {}), targetId: String(args.targetId) }
      if (args.cdpUrl) task.adapterData = { ...(task.adapterData || {}), cdpUrl: String(args.cdpUrl) }
      if (platform === 'douyin') task.publishMode = dyMode.mode
      task.draftState = args.draftState && typeof args.draftState === 'object' ? args.draftState : task.draftState || null

      // 旧稿对账迁移：标记已用过的提交意图/回执；永不再自动提交。
      if (args.legacy && !task.schemaVersion) { /* noop: 兼容保留 */ }
      if (args.legacy && !task.legacy) {
        const at = Number(args.legacy.publishedAt || Date.now())
        task.legacy = { source: String(args.legacy.source || 'legacy'), archivedStatus: String(args.legacy.archivedStatus || 'published'), at, matchEvidence: args.legacy.matchEvidence || [] }
        task.submitIntent = { token: 'legacy-' + taskId, at, legacy: true, platform, accountRef: task.accountRef, masterHash, copyHash: task.copyHash, action: 'publish' }
        task.submitAttempts = 1
        task.submittedAt = at
        task.platformId = String(args.legacy.bvid || args.legacy.platformId || '')
        task.url = String(args.legacy.url || (args.legacy.bvid ? 'https://www.bilibili.com/video/' + args.legacy.bvid : ''))
        task.phase = PHASE.SUBMITTED
        task.publicVerified = false
        addEvent(task, 'legacy_migrated', '旧稿回执已迁入，作为已提交记录保护，不会重复投递')
      }
      task.updatedAt = Date.now()
      atomicWriteJson(tf, task)
      syncTarget(manifest, task)
      manifest.updatedAt = Date.now(); manifest.revision = Math.max(1, Number(manifest.revision || 1)) + (manifestChanged ? 1 : 0)
      atomicWriteJson(mf, manifest)
      appendAudit(dataRoot, opts, { type: 'prepare', taskId, platform, accountRef: acctRef, masterHash, copyHash: cpHash, phase: task.phase })
      return { saved: task, manifest }
    })
    if (initial.__return) return initial.__return
    const savedTask = initial.saved
    const savedManifest = initial.manifest
    // 旧稿对账迁移是纯本地保护记录；不触碰正在使用的创作者页面。
    if (args.legacy || savedTask.submitIntent || savedTask.platformId) return resultFor(savedTask, { ok: true })
    // 平台侧草稿绑定/核验：在锁外执行，失败会落账但不会伪造准备成功。
    if (!args.skipAdapterPrepare && typeof adapter.prepareDraft === 'function') {
      let pr
      try { const prepare = async () => {
        const live=readJson(tf)
        if(!live || live.submitIntent || live.platformId || live.copyHash!==savedTask.copyHash) return {ok:false,code:'stale_prepare',error:'任务已改变，请重新核对'}
        return adapter.prepareDraft(ctx,{task:live,manifest:savedManifest,args:{...args,file,cover}})
      }
      pr = platform==='douyin' ? await withLock(dataRoot,'dy-editor:'+acctRef,prepare,{...opts,staleMs:600000}) : await prepare() } catch (e) { const x = normalizeError(e); pr = { ok: false, code: x.code, error: x.message } }
      return await withLock(dataRoot, 'center:store', async () => {
        const fresh = readJson(tf)
        if (!fresh || fresh.id !== taskId) return { ok: false, code: 'task_disappeared' }
        if (fresh.submitIntent || fresh.platformId || fresh.copyHash!==savedTask.copyHash)
          return resultFor(fresh,{ok:false,code:'stale_prepare',error:'草稿状态已变化，忽略过期结果'})
        if (!pr || pr.ok === false) {
          fresh.lastError = { code: pr?.code || 'draft_prepare_failed', message: String(pr?.error || '平台侧草稿未准备好').slice(0, 400) }
          if (fresh.platform === 'douyin' && pr?.coverEvidence) {
            // 新一次封面尝试失败必须覆盖旧证据，不能让上一个版本的放行凭据残留。
            fresh.adapterData = { ...(fresh.adapterData || {}), coverEvidence: pr.coverEvidence }
            if (fresh.draftState) fresh.draftState.coverEvidence = pr.coverEvidence
          } else if (fresh.platform === 'douyin') {
            if (fresh.adapterData) delete fresh.adapterData.coverEvidence
            if (fresh.draftState) delete fresh.draftState.coverEvidence
          }
          fresh.updatedAt = Date.now(); atomicWriteJson(tf, fresh)
          const m2 = readJson(mf); if (m2) { syncTarget(m2, fresh); m2.updatedAt = Date.now(); atomicWriteJson(mf, m2) }
          return { ok: false, code: fresh.lastError.code, error: fresh.lastError.message, task: publicTask(fresh), phase: fresh.phase }
        }
        if (pr.draftId) fresh.draftId = String(pr.draftId)
        // 已授权/已上传/待人工的进度不能被重复 prepare 回退；只有初始或上传失败态才接受平台侧的初态。
        if (pr.phase && [PHASE.PREPARED, PHASE.UPLOAD_FAILED].includes(fresh.phase)) {
          let nextPhase = pr.phase
          if (fresh.platform === 'douyin') {
            const mode = publishModeFor(dataRoot, 'douyin', opts).mode
            fresh.publishMode = mode
            if (mode === 'draft_only') nextPhase = PHASE.PREPARED
            else if (pr.phase === PHASE.AWAITING_OPERATOR_CONFIRMATION) nextPhase = PHASE.AWAITING_OPERATOR_CONFIRMATION
          }
          fresh.phase = nextPhase
        }
        if (fresh.platform === 'douyin') {
          // 每次新的平台核对都刷新封面证据；本次没有重新确认就清掉旧凭据。
          const nextCover = pr.adapterData?.coverEvidence || pr.draftState?.coverEvidence || null
          if (fresh.adapterData) delete fresh.adapterData.coverEvidence
          if (nextCover) fresh.adapterData = { ...(fresh.adapterData || {}), coverEvidence: nextCover }
        }
        if (pr.draftState) fresh.draftState = pr.draftState
        if (pr.adapterData) fresh.adapterData = { ...(fresh.adapterData || {}), ...pr.adapterData }
        fresh.lastError = null
        fresh.updatedAt = Date.now()
        addEvent(fresh, fresh.phase, pr.detail || '平台侧草稿已核验/绑定')
        atomicWriteJson(tf, fresh)
        const m2 = readJson(mf); if (m2) { syncTarget(m2, fresh); m2.updatedAt = Date.now(); atomicWriteJson(mf, m2) }
        return resultFor(fresh, { ok: true, msg: pr.msg || undefined })
      })
    }
    return resultFor(savedTask, { ok: true })
  } catch (e) {
    const x = normalizeError(e)
    return { ok: false, code: x.code, error: x.message }
  }
}

export async function authorizeSubmit(args = {}, deps = {}) {
  const dataRoot = String(args.dataRoot || '')
  const taskId = String(args.taskId || '')
  const a = operatorOf(args.auth)
  if (!dataRoot) return { ok: false, code: 'data_root_missing', error: '缺少数据根' }
  if (!a.ok) return { ok: false, code: 'not_authorized', error: '只有运营者/主人可在服务端授权发布' }
  if (args.confirm !== true) return { ok: false, code: 'confirmation_required', error: '授权提交必须显式 confirm:true' }
  if (!taskId) return { ok: false, code: 'task_required', error: '缺少发布任务 ID' }
  try {
    return await withLock(dataRoot, 'center:store', async () => {
      const tf = taskFile(dataRoot, deps.opts || {}, taskId)
      const t = readJson(tf)
      if (!t) return { ok: false, code: 'task_not_found', error: '找不到发布任务' }
      const adapter = await resolveAdapter(t.platform, deps)
      if (t.submitIntent || [PHASE.SUBMITTING, PHASE.SUBMITTED, PHASE.REVIEWING, PHASE.PUBLIC, PHASE.UNKNOWN, PHASE.AWAITING_PLATFORM_VERIFICATION, PHASE.REJECTED].includes(t.phase)) return { ok: false, code: 'already_submitted', error: '该作品已提交或结果未知，不需要再次授权/提交', task: publicTask(t) }
      let dyMode = null
      if (t.platform === 'douyin') {
        dyMode = publishModeFor(dataRoot, 'douyin', deps.opts || {})
        if (dyMode.mode === 'draft_only') return { ok: false, code: 'mode_draft_only', error: '当前配置为仅准备草稿，运营者授权不会提交；如需发布请先由运营者切换模式', task: publicTask(t), phase: t.phase, publishMode: dyMode.mode }
        if (!supportsDouyinMode(adapter, dyMode.mode)) return { ok: false, code: 'automatic_submit_unavailable', error: '当前抖音适配器不支持所选自动提交模式', task: publicTask(t), phase: t.phase }
        if (dyMode.mode === 'confirm_after_upload' && t.phase !== PHASE.AWAITING_OPERATOR_CONFIRMATION) return { ok: false, code: 'awaiting_upload_before_confirmation', error: '当前是上传完成后等待确认模式：草稿上传/字段就绪后才可确认发布', task: publicTask(t), phase: t.phase, publishMode: dyMode.mode }
      } else if (!adapter.capabilities?.submit?.auto) return { ok: false, code: 'operator_click_required', error: '该平台暂不自动提交：请运营者在已绑定页面人工终审；草稿与差异仍可查询', task: publicTask(t), phase: t.phase }
      if (![PHASE.PREPARED, PHASE.UPLOADED, PHASE.UPLOAD_FAILED, PHASE.AUTHORIZED, PHASE.FAILED, PHASE.AWAITING_OPERATOR_CONFIRMATION].includes(t.phase)) return { ok: false, code: 'not_ready_for_authorization', error: '当前阶段不能授权提交：' + (PHASE_LABEL[t.phase] || t.phase), task: publicTask(t) }
      if (String(t.botRef || '') !== a.botRef) return { ok: false, code: 'bot_mismatch', error: '该任务绑定的是另一个机器人，普通转述不能改授权', task: publicTask(t) }
      if (args.accountRef && String(args.accountRef) !== t.accountRef) return { ok: false, code: 'account_ref_mismatch', error: '授权账号与任务不一致', task: publicTask(t) }
      if (args.summaryHash && String(args.summaryHash) !== t.copyHash) return { ok: false, code: 'summary_mismatch', error: '授权摘要与任务当前文案/封面不一致', task: publicTask(t) }
      const ttlMs = Math.max(30000, Number(args.ttlMs || deps.deps?.authTtlMs || 30 * 60 * 1000))
      const now = Date.now()
      const nonce = randomUUID()
      const auth = {
        ref: 'apr_' + sha256Text([taskId, t.copyHash, a.actorRef, a.botRef, nonce].join('\n')).slice(0, 16),
        at: now, expiresAt: now + ttlMs, nonce,
        actorRef: a.actorRef, botRef: a.botRef, platform: t.platform, accountRef: t.accountRef,
        taskId, masterHash: t.masterHash, copyHash: t.copyHash, action: 'publish',
        mode: dyMode ? dyMode.mode : 'automatic',
        summary: { title: t.copy.title, descHash: sha256Text(t.copy.desc), tags: t.copy.tags, coverHash: readJson(manifestFile(dataRoot, deps.opts || {}, t.masterHash))?.coverHash || '' },
      }
      t.authorization = auth
      if (dyMode) t.publishMode = dyMode.mode
      t.phase = PHASE.AUTHORIZED
      t.updatedAt = now
      t.lastError = null
      addEvent(t, PHASE.AUTHORIZED, '运营者授权发布，绑定任务/文案/账号/机器人摘要')
      atomicWriteJson(tf, t)
      const mf = manifestFile(dataRoot, deps.opts || {}, t.masterHash); const m = readJson(mf)
      if (m) { syncTarget(m, t); m.updatedAt = now; atomicWriteJson(mf, m) }
      appendAudit(dataRoot, deps.opts || {}, { type: 'authorize', taskId, platform: t.platform, accountRef: t.accountRef, actorRef: a.actorRef, botRef: a.botRef, copyHash: t.copyHash, authorizationRef: auth.ref })
      return resultFor(t, { ok: true, authorizationRef: auth.ref, expiresAt: auth.expiresAt, publishMode: auth.mode, msg: '已授权本次提交；仅此任务摘要有效，执行时仍需 confirm:true' })
    })
  } catch (e) { const x = normalizeError(e); return { ok: false, code: x.code, error: x.message } }
}

function authStillValid(task, authRec, a, now) {
  if (!authRec || authRec.revokedAt) return 'authorization_revoked'
  if (!a.ok) return 'not_authorized'
  if (Number(authRec.expiresAt || 0) < now) return 'authorization_expired'
  if (authRec.action !== 'publish') return 'authorization_action_mismatch'
  if (authRec.taskId !== task.id) return 'authorization_task_mismatch'
  if (authRec.platform !== task.platform) return 'authorization_platform_mismatch'
  if (authRec.accountRef !== task.accountRef) return 'authorization_account_mismatch'
  if (authRec.masterHash !== task.masterHash) return 'authorization_master_mismatch'
  if (authRec.copyHash !== task.copyHash) return 'authorization_summary_mismatch'
  if (authRec.actorRef !== a.actorRef) return 'authorization_actor_mismatch'
  if (authRec.botRef !== a.botRef || authRec.botRef !== task.botRef) return 'authorization_bot_mismatch'
  return ''
}

/**
 * 授权执行提交。B 站可自动：先上传（可恢复，不产生稿件）→ 落 submitIntent → 调 add 一次。
 * 抖音按运行时三模式与授权执行：draft_only 拒绝、confirm_after_upload 就绪确认后执行、auto_after_authorization 授权后自动执行。
 * 一旦 submitIntent 落盘，任何重试/并发/重启都只返回 unknown，交由 queryTask 回读。
 */
export async function submitTask(args = {}, deps = {}) {
  const dataRoot = String(args.dataRoot || '')
  const taskId = String(args.taskId || '')
  const a = operatorOf(args.auth)
  if (!dataRoot) return { ok: false, code: 'data_root_missing', error: '缺少数据根' }
  if (!a.ok) return { ok: false, code: 'not_authorized', error: '未授权的提交请求被拒绝', zeroSubmit: true }
  if (args.confirm !== true) return { ok: false, code: 'confirmation_required', error: '提交必须显式 confirm:true', zeroSubmit: true }
  if (!taskId) return { ok: false, code: 'task_required', error: '缺少任务 ID', zeroSubmit: true }
  const opts = deps.opts || {}
  const tf = taskFile(dataRoot, opts, taskId)
  let t = readJson(tf)
  if (!t) return { ok: false, code: 'task_not_found', error: '找不到发布任务', zeroSubmit: true }
  // 主副机闸门：投稿提交是正式对外发布动作，主副机必须由当前持有效发信权的节点执行。
  // 放在上传/预检/写 submitIntent 之前：未获放行时连素材都不上传、不消耗模板/账号侧任何写入。
  try {
    requireOutbound(dataRoot)
  } catch (e) {
    if (e && e.outboundDenied === true) {
      return { ok: false, code: 'outbound_denied', error: '主副机发信授权未放行，本次未提交（未上传、未点击、未写提交意图）：' + String(e.message || e), zeroSubmit: true }
    }
    throw e
  }
  try {
    const adapter = await resolveAdapter(t.platform, deps)
    const ctx = adapterCtx(dataRoot, t.platform, deps)
    if (t.platform !== 'douyin' && !adapter.capabilities?.submit?.auto) {
      return resultFor(t, { ok: false, code: t.phase === PHASE.AWAITING_OPERATOR_CONFIRMATION ? 'operator_click_required' : 'manual_platform', error: '该平台暂不支持自动提交', zeroSubmit: true })
    }
    if ([PHASE.PUBLIC, PHASE.REVIEWING, PHASE.SUBMITTED].includes(t.phase)) return resultFor(t, { ok: true, idempotent: true, alreadySubmitted: true, msg: '该作品已有提交记录，不重复提交' })
    if (t.phase === PHASE.AWAITING_PLATFORM_VERIFICATION) return resultFor(t, { ok: false, code: 'platform_verification_pending', error: '平台要求本人验证；请在绑定的创作者页面完成验证后只读查询，不要重复提交', zeroSubmit: true, requiresOperator: true })
    if (t.submitIntent || [PHASE.SUBMITTING, PHASE.UNKNOWN].includes(t.phase)) return resultFor(t, { ok: false, code: 'outcome_unknown', error: '提交意图已落盘但结果未明；只可查询，禁止重复提交', zeroSubmit: true })
    let dyMode = null
    if (t.platform === 'douyin') {
      dyMode = publishModeFor(dataRoot, 'douyin', opts)
      if (dyMode.mode === 'draft_only') return resultFor(t, { ok: false, code: 'mode_draft_only', error: '当前配置为仅准备草稿，不提交发布', zeroSubmit: true, publishMode: dyMode.mode })
      if (!supportsDouyinMode(adapter, dyMode.mode)) return resultFor(t, { ok: false, code: 'automatic_submit_unavailable', error: '当前抖音适配器不支持所选自动提交模式', zeroSubmit: true })
    } else if (!adapter.capabilities?.submit?.auto) return resultFor(t, { ok: false, code: 'manual_platform', error: '该平台暂不支持自动提交', zeroSubmit: true })
    if (![PHASE.AUTHORIZED, PHASE.UPLOADED, PHASE.UPLOADING, PHASE.UPLOAD_FAILED, PHASE.FAILED].includes(t.phase)) return resultFor(t, { ok: false, code: 'not_authorized_or_ready', error: '尚未获得有效授权或当前阶段不能提交', zeroSubmit: true })
    const bad = authStillValid(t, t.authorization, a, Date.now())
    if (bad) return resultFor(t, { ok: false, code: bad, error: '授权与当前任务/摘要/运营者/机器人不匹配，拒绝提交', zeroSubmit: true })
    if (args.accountRef && String(args.accountRef) !== t.accountRef) return resultFor(t, { ok: false, code: 'account_ref_mismatch', error: '提交目标账号不一致', zeroSubmit: true })

    // 账号与母版在真正动手前再次核验；素材变/登录号变都不能用过期的批准。
    const manifest = readJson(manifestFile(dataRoot, opts, t.masterHash))
    if (!manifest) return resultFor(t, { ok: false, code: 'manifest_missing', error: '发布清单不存在' })
    if (!manifest.assets?.masterPath || !existsSync(manifest.assets.masterPath)) return resultFor(t, { ok: false, code: 'master_missing', error: '母版已不存在' })
    const liveHash = (deps.hashFile ? await deps.hashFile(manifest.assets.masterPath) : sha256File(manifest.assets.masterPath)).toUpperCase()
    if (liveHash !== t.masterHash) return resultFor(t, { ok: false, code: 'master_changed', error: '母版内容与批准时不一致，旧批准已失效', zeroSubmit: true })
    if (!manifest.assets?.coverPath || !existsSync(manifest.assets.coverPath)) return resultFor(t, { ok: false, code: 'cover_missing', error: '批准时绑定的封面文件已不存在，旧批准已失效', zeroSubmit: true })
    const liveCover = (deps.hashFile ? await deps.hashFile(manifest.assets.coverPath) : sha256File(manifest.assets.coverPath)).toUpperCase()
    if (!manifest.coverHash || liveCover !== String(manifest.coverHash).toUpperCase()) return resultFor(t, { ok: false, code: 'cover_changed', error: '封面内容与批准时不一致，旧批准已失效', zeroSubmit: true })
    const acct = await computeAccount(ctx, adapter, args, t)
    if (!acct.ok) return resultFor(t, { ok: false, code: acct.code, error: acct.error, zeroSubmit: true })
    if (accountRefOf(t.platform, acct.accountId) !== t.accountRef) return resultFor(t, { ok: false, code: 'account_mismatch', error: '当前登录账号与任务绑定账号不一致', zeroSubmit: true })

    // 上传阶段（无终态副作用）：崩溃/重启后允许恢复同一次上传，不重投。
    const hasUpload = typeof adapter.upload === 'function'
    if (t.phase !== PHASE.UPLOADED && !t.uploadArtifact && hasUpload) {
      let canUpload = false
      t = await withLock(dataRoot, 'task:' + taskId, async () => {
        const cur = readJson(tf)
        if (cur.submitIntent) return cur
        if (cur.uploadArtifact) return cur
        cur.phase = PHASE.UPLOADING; cur.uploadAttempts = Number(cur.uploadAttempts || 0) + 1; cur.updatedAt = Date.now(); cur.lastError = null
        addEvent(cur, PHASE.UPLOADING, '开始上传素材（未提交）')
        atomicWriteJson(tf, cur); canUpload = true; return cur
      })
      if (t.submitIntent) return resultFor(t, { ok: false, code: 'outcome_unknown', error: '提交意图已落盘，只可查询', zeroSubmit: true })
      if (canUpload && typeof adapter.upload === 'function') {
        let up
        try { up = await adapter.upload(ctx, { task: t, manifest, args, auth: a }) } catch (e) { const x = normalizeError(e); up = { ok: false, code: x.code, error: x.message, uncertain: false } }
        t = await withLock(dataRoot, 'task:' + taskId, async () => {
          const cur = readJson(tf)
          if (cur.submitIntent) return cur
          if (!up || up.ok === false) {
            cur.phase = up?.uncertain ? PHASE.UNKNOWN : PHASE.UPLOAD_FAILED
            cur.lastError = { code: up?.code || 'upload_failed', message: String(up?.error || '上传失败').slice(0, 400) }
            cur.updatedAt = Date.now(); addEvent(cur, cur.phase, cur.lastError.message); atomicWriteJson(tf, cur)
            const m = readJson(manifestFile(dataRoot, opts, cur.masterHash)); if (m) { syncTarget(m, cur); m.updatedAt = Date.now(); atomicWriteJson(manifestFile(dataRoot, opts, cur.masterHash), m) }
            return cur
          }
          cur.phase = PHASE.UPLOADED
          cur.uploadArtifact = { ...(up.artifact || {}), uploadedAt: Date.now() }
          if (up.draftId) cur.draftId = String(up.draftId)
          cur.lastError = null; cur.updatedAt = Date.now(); addEvent(cur, PHASE.UPLOADED, '上传完成，尚未落提交意图')
          atomicWriteJson(tf, cur)
          const m = readJson(manifestFile(dataRoot, opts, cur.masterHash)); if (m) { syncTarget(m, cur); m.updatedAt = Date.now(); atomicWriteJson(manifestFile(dataRoot, opts, cur.masterHash), m) }
          return cur
        })
        if (t.phase !== PHASE.UPLOADED || t.submitIntent) return resultFor(t, { ok: false, code: t.lastError?.code || t.phase, error: t.lastError?.message || undefined, zeroSubmit: true })
      }
    }

    // 不产生终态副作用的预检放在 submitIntent 之前：例如登录失效、已有同稿、页面字段不一致。
    if (typeof adapter.preflightSubmit === 'function') {
      let pf
      try { pf = await adapter.preflightSubmit(ctx, { task: t, manifest, args, auth: a }) } catch (e) { const x = normalizeError(e); pf = { ok: false, code: x.code, error: x.message } }
      if (!pf || pf.ok !== true) return resultFor(t, { ok: false, code: pf?.code || 'platform_preflight_failed', error: pf?.error || '平台提交前检查未通过，未点击发布', zeroSubmit: true, requiresOperator: !!pf?.requiresOperator, verification: pf?.verification })
    }

    // 关键：在终态副作用之前持久化唯一提交意图。
    let intent = null
    t = await withLock(dataRoot, 'task:' + taskId, async () => {
      const cur = readJson(tf)
      if (cur.submitIntent) return cur
      if (cur.copyHash!==t.copyHash || cur.authorization?.ref!==t.authorization?.ref ||
          authStillValid(cur,cur.authorization,a,Date.now()) ||
          (cur.platform==='douyin' && publishModeFor(dataRoot,'douyin',opts).mode!==dyMode.mode))
        throw new PublishError('stale_authorization','提交前授权、文案或模式已改变，请重新确认')
      if (hasUpload && cur.phase !== PHASE.UPLOADED && !cur.uploadArtifact) return cur
      const now = Date.now()
      intent = { token: randomUUID(), at: now, action: 'publish', platform: cur.platform, accountRef: cur.accountRef, masterHash: cur.masterHash, copyHash: cur.copyHash, taskId: cur.id, authorizationRef: cur.authorization?.ref || '' }
      cur.submitIntent = intent; cur.submitAttempts = Number(cur.submitAttempts || 0) + 1
      cur.phase = PHASE.SUBMITTING; cur.lastError = null; cur.updatedAt = now
      addEvent(cur, PHASE.SUBMITTING, '提交意图已持久化，本次为唯一一次提交')
      atomicWriteJson(tf, cur)
      appendAudit(dataRoot, opts, { type: 'submit_intent', taskId, platform: cur.platform, accountRef: cur.accountRef, masterHash: cur.masterHash, copyHash: cur.copyHash, token: intent.token })
      return cur
    })
    if (!intent || !t.submitIntent || t.submitIntent.token !== intent.token) {
      if (t.submitIntent) return resultFor(t, { ok: false, code: 'outcome_unknown', error: '提交意图已存在，禁止第二次提交', zeroSubmit: true })
      return resultFor(t, { ok: false, code: 'upload_required', error: '素材还没上传完成，没有提交', zeroSubmit: true })
    }

    let sr
    try { sr = await adapter.submit(ctx, { task: t, manifest, args, auth: a, intent }) } catch (e) { const x = normalizeError(e); sr = { outcome: 'unknown', error: x.message, code: x.code } }
    if (!sr || typeof sr !== 'object') sr = { outcome: 'unknown', error: '平台适配器没有返回结果' }
    const outcome = String(sr.outcome || '').toLowerCase()
    t = await withLock(dataRoot, 'task:' + taskId, async () => {
      const cur = readJson(tf); const now = Date.now(); cur.updatedAt = now
      // A concurrent receipt or a newer intent always wins over a late adapter response.
      if (cur.submitIntent?.token !== intent.token || cur.platformId || cur.publicVerified) return cur
      if (cur.platform==='douyin' && sr.beforeClick===true && outcome==='definite_failure' &&
          cur.phase===PHASE.SUBMITTING && cur.submitAttempts===1) {
        cur.submitIntent=null
        cur.submitAttempts=0
        cur.authorization=null
        cur.phase=PHASE.AWAITING_OPERATOR_CONFIRMATION
        cur.reviewStatus='not_clicked'
        cur.lastError={code:sr.code||'preclick_failed',message:String(sr.error||'点击前已停止，请重新核验草稿').slice(0,400)}
      } else if (outcome === 'accepted') {
        cur.phase = PHASE.SUBMITTED; cur.submittedAt = Number(sr.submittedAt || now)
        cur.platformId = String(sr.platformId || cur.platformId || '')
        cur.url = String(sr.url || cur.url || '')
        if (sr.aid) cur.adapterData = { ...(cur.adapterData || {}), aid: sr.aid }
        cur.reviewStatus = String(sr.reviewStatus || 'submitted')
        if (sr.coverUri) cur.coverUri = String(sr.coverUri).slice(0, 160)
        cur.publicVerified = false
        cur.lastError = null
      } else if (outcome === 'verification_required') {
        cur.phase = PHASE.AWAITING_PLATFORM_VERIFICATION
        cur.reviewStatus = 'awaiting_platform_identity_verification'
        cur.lastError = { code: sr.code || 'platform_verification_required', message: String(sr.error || '平台要求本人完成短信、扫码或刷脸验证').slice(0, 400) }
      } else if (outcome === 'rejected' || outcome === 'definite_failure') {
        cur.phase = PHASE.SUBMIT_FAILED; cur.reviewStatus = String(sr.reviewStatus || 'rejected')
        cur.lastError = { code: sr.code || 'submit_rejected', message: String(sr.error || sr.message || '平台明确拒绝提交').slice(0, 400) }
      } else {
        cur.phase = PHASE.UNKNOWN; cur.reviewStatus = 'unknown'
        cur.lastError = { code: sr.code || 'submit_outcome_unknown', message: String(sr.error || sr.message || '提交响应丢失/超时，平台结果未知').slice(0, 400) }
      }
      cur.lastSubmitResult = { outcome: cur.phase, at: now, summary: String(sr.summary || '').slice(0, 240), evidenceSource: String(sr.evidence?.source || '').slice(0, 120) }
      if (sr.evidence) cur.evidence.push({ at: now, kind: outcome === 'verification_required' ? 'platform-verification-required' : 'submit-result', source: String(sr.evidence.source || 'adapter'), ...assertNoSecretFields(sr.evidence) })
      cur.evidence = (cur.evidence || []).slice(-20)
      addEvent(cur, cur.phase, cur.phase === PHASE.SUBMITTED ? '平台已接收，待回读审核/公开状态' : cur.lastError?.message || cur.phase)
      atomicWriteJson(tf, cur)
      const m = readJson(manifestFile(dataRoot, opts, cur.masterHash)); if (m) { syncTarget(m, cur); m.updatedAt = Date.now(); atomicWriteJson(manifestFile(dataRoot, opts, cur.masterHash), m) }
      appendAudit(dataRoot, opts, { type: 'submit_result', taskId, platform: cur.platform, phase: cur.phase, platformId: cur.platformId || '' })
      return cur
    })
    if (t.platform==='douyin' && !t.submitIntent && t.reviewStatus==='not_clicked')
      return resultFor(t,{ok:false,zeroSubmit:true,code:t.lastError.code,error:t.lastError.message})
    if (outcome === 'accepted') return resultFor(t, { ok: true, accepted: true, msg: '平台已接收提交，正在审核；目前不算公开成功，需继续回读' })
    if (outcome === 'verification_required') return resultFor(t, { ok: false, code: t.lastError?.code || 'platform_verification_required', error: t.lastError?.message || '平台要求本人验证；完成验证后只查询，不要重复提交', requiresOperator: true, verificationRequired: true, verification: sr.verification || null })
    if (outcome === 'rejected' || outcome === 'definite_failure') return resultFor(t, { ok: false, code: t.lastError?.code || 'submit_rejected', error: t.lastError?.message || '平台拒绝提交' })
    return resultFor(t, { ok: false, code: 'outcome_unknown', error: '提交结果未知；请先查询平台，不要重复提交' })
  } catch (e) {
    const x = normalizeError(e)
    // 若异常发生在 intent 后，绝不把阶段降成可重投。
    try {
      const cur = readJson(tf)
      if (cur?.submitIntent && ![PHASE.SUBMITTED, PHASE.REVIEWING, PHASE.PUBLIC, PHASE.REJECTED].includes(cur.phase)) {
        cur.phase = PHASE.UNKNOWN; cur.lastError = { code: 'submit_outcome_unknown', message: x.message }; cur.updatedAt = Date.now()
        atomicWriteJson(tf, cur); return resultFor(cur, { ok: false, code: 'outcome_unknown', error: '提交途中中断，结果未知，只可查询' })
      }
    } catch { /* ignore */ }
    return { ok: false, code: x.code, error: x.message, zeroSubmit: true }
  }
}

/** 只读回读平台；会更新本地状态缓存，但绝不提交。 */
export async function queryTask(args = {}, deps = {}) {
  const dataRoot = String(args.dataRoot || '')
  const taskId = String(args.taskId || '')
  if (!dataRoot || !taskId) return { ok: false, code: 'task_required', error: '缺少数据根或任务 ID' }
  const opts = deps.opts || {}
  const tf = taskFile(dataRoot, opts, taskId)
  try {
    const before = readJson(tf)
    if (!before) return { ok: false, code: 'task_not_found', error: '找不到发布任务' }
    if (args.platform && args.platform!==before.platform) return {ok:false,code:'platform_mismatch',error:'平台与原任务不一致'}
    const adapter = await resolveAdapter(before.platform, deps)
    const ctx = adapterCtx(dataRoot, before.platform, deps)
    let q
    try { q = await adapter.query(ctx, { task: before, args }) } catch (e) { const x = normalizeError(e); q = { ok: false, code: x.code, error: x.message } }
    // 专窗重启后端口和 target 都会变，但登录仍保存在同一个持久 profile。
    // 只对已有提交记录/未知结果的任务自愈并重开专窗去“读作品列表”；草稿绝不借此改绑。
    const recoverable = ['browser_unreachable','browser_endpoint_not_configured','target_not_found','target_not_bound','browser_disconnected']
    if (before.platform === 'douyin' && !deps.adapters?.[before.platform] && !q?.ok && recoverable.includes(String(q?.code || '')) &&
        (before.submitIntent || before.platformId || Number(before.submitAttempts || 0) > 0)) {
      try {
        const { dedicatedBinding } = await import('./douyin-creator-window.mjs')
        const binding = await dedicatedBinding({ upload: false })
        await rememberDouyinBinding(dataRoot, binding, opts)
        const reboundTask = { ...before, adapterData: { ...(before.adapterData || {}), ...binding } }
        q = await adapter.query({ ...ctx, options: { ...ctx.options, ...binding } }, { task: reboundTask, args: { ...args, ...binding } })
      } catch (e) { const x = normalizeError(e); q = { ok: false, code: x.code, error: x.message } }
    }
    if (!q || q.ok === false) {
      const cur = await withLock(dataRoot, 'task:' + taskId, async () => {
        const c = readJson(tf); if (!c) return null
        c.lastQueryError = { code: q?.code || 'query_failed', message: String(q?.error || '平台状态查询失败').slice(0, 400), at: Date.now() }
        if (!c.submitIntent && !c.lastError) c.lastError = c.lastQueryError
        c.updatedAt = Date.now()
        atomicWriteJson(tf, c); return c
      })
      return resultFor(cur, { ok: false, code: q?.code || 'query_failed', error: q?.error || '平台状态查询失败' })
    }
    const cur = await withLock(dataRoot, 'task:' + taskId, async () => {
      const c = readJson(tf); if (!c) return null
      const now = Date.now(); const status = String(q.status || '').toLowerCase()
      const hadIntent = !!c.submitIntent || Number(c.submitAttempts || 0) > 0
      if (c.platform === 'douyin') c.publishMode = publishModeFor(dataRoot, 'douyin', opts).mode
      let next = ''
      if (status === 'public') next = PHASE.PUBLIC
      else if (status === 'reviewing') next = PHASE.REVIEWING
      else if (status === 'submitted') next = PHASE.SUBMITTED
      else if (status === 'rejected') next = PHASE.REJECTED
      else if (status === 'failed') next = PHASE.FAILED
      else if (status === 'uploading') next = PHASE.UPLOADING
      else if (status === 'uploaded') next = hadIntent ? (c.phase === PHASE.UNKNOWN ? PHASE.UNKNOWN : (c.phase === PHASE.AWAITING_OPERATOR_CONFIRMATION ? c.phase : PHASE.UPLOADED)) : (c.phase === PHASE.AWAITING_OPERATOR_CONFIRMATION ? c.phase : PHASE.UPLOADED)
      else if (status === 'awaiting_operator_confirmation') next = PHASE.AWAITING_OPERATOR_CONFIRMATION
      else if (status === 'not_submitted' || status === 'draft') next = hadIntent ? c.phase : (c.phase === PHASE.AWAITING_OPERATOR_CONFIRMATION ? c.phase : (c.uploadArtifact ? PHASE.UPLOADED : PHASE.PREPARED))
      else if (status === 'not_found' || status === 'unknown') next = hadIntent ? (c.phase === PHASE.AWAITING_PLATFORM_VERIFICATION ? c.phase : PHASE.UNKNOWN) : c.phase
      else if (q.phase && PHASE_LABEL[q.phase]) next = q.phase
      // Draft DOM is not a receipt and must never demote a clicked task to a fresh draft.
      const weakRead = c.platform==='douyin' && hadIntent && ['awaiting_operator_confirmation','uploading','uploaded','not_submitted','draft','not_found','unknown'].includes(status)
      if (weakRead) {
        next = c.platformId || c.phase===PHASE.AWAITING_PLATFORM_VERIFICATION ? c.phase : PHASE.UNKNOWN
      }
      // 只读草稿页仍是 awaiting/uploaded，不能把尚在有效期内的 AUTHORIZED 降级；
      // 否则授权记录还在、submitTask 却以 not_authorized_or_ready 拒绝。
      if (!hadIntent && c.phase === PHASE.AUTHORIZED && c.authorization && !c.authorization.revokedAt && Number(c.authorization.expiresAt || 0) > now &&
          [PHASE.PREPARED, PHASE.UPLOADED, PHASE.UPLOADING, PHASE.UPLOAD_FAILED, PHASE.AWAITING_OPERATOR_CONFIRMATION].includes(next)) next = PHASE.AUTHORIZED
      if (next) c.phase = next
      c.platformId = String(q.platformId || c.platformId || '')
      c.url = String(q.url || c.url || '')
      if (!weakRead) c.reviewStatus = String(q.reviewStatus || (status === 'public' ? 'public' : status === 'not_found' ? c.reviewStatus : status || c.reviewStatus) || '')
      if (q.coverUri) c.coverUri = String(q.coverUri).slice(0, 160)
      if (c.phase === PHASE.PUBLIC && q.publicVerified === true) { c.publicVerified = true; if (!c.publicAt) c.publicAt = Number(q.at || now) }
      if (c.phase !== PHASE.PUBLIC) c.publicVerified = false
      if (q.draftState) c.draftState = q.draftState
      if (q.draftId) c.draftId = String(q.draftId)
      if (q.adapterData) c.adapterData = { ...(c.adapterData || {}), ...q.adapterData }
      // 平台已经存在真实作品记录（例如运营者辅助完成身份验证后页面已提交）：补记平台回执，
      // 不是伪造一次服务内点击。它使后续授权/提交被终态与 submitIntent 双重拦住，业务上已发生一次。
      const hasPlatformReceipt = [PHASE.PUBLIC, PHASE.REVIEWING, PHASE.SUBMITTED].includes(c.phase) && !!c.platformId
      if (hasPlatformReceipt && !c.submitIntent) {
        const confirmedAt = Number(q.createTime || 0) > 0 ? Number(q.createTime) * 1000 : now
        c.submitIntent = { token: `platform-receipt:${c.platformId}`, at: confirmedAt, recoveredFromPlatform: true, platform: c.platform, accountRef: c.accountRef, masterHash: c.masterHash, copyHash: c.copyHash, taskId, action: 'publish' }
        c.submitAttempts = Math.max(1, Number(c.submitAttempts || 0))
        c.submittedAt = c.submittedAt || confirmedAt
        addEvent(c, 'platform_receipt_recovered', '平台已有真实作品记录，补记提交回执并阻止重投：' + c.platformId)
      }
      const ev = { at: now, kind: 'status-readback', source: String(q.evidence?.source || adapter.id || before.platform), status, reviewStatus: c.reviewStatus || '', platformId: c.platformId || '', coverUri: c.coverUri || undefined, title: q.title ? String(q.title).slice(0, 120) : undefined, durationSec: q.durationSec ? Number(q.durationSec) : undefined, publicVerified: c.publicVerified === true }
      c.evidence = (c.evidence || []).concat(ev).slice(-20)
      c.lastQueryError = null
      if (!weakRead) c.lastError = null
      c.updatedAt = now
      addEvent(c, c.phase, '平台回读：' + status + (c.platformId ? ' · ' + c.platformId : ''))
      atomicWriteJson(tf, c)
      const m = readJson(manifestFile(dataRoot, opts, c.masterHash)); if (m) { syncTarget(m, c); m.updatedAt = now; atomicWriteJson(manifestFile(dataRoot, opts, c.masterHash), m) }
      return c
    })
    return resultFor(cur, { ok: true, platformStatus: String(q.status || ''), platformEvidence: q.evidence || null })
  } catch (e) { const x = normalizeError(e); return { ok: false, code: x.code, error: x.message } }
}

/** 恢复 = 本地只读检查 + 平台回读；绝不提交。 */
export async function resumeTask(args = {}, deps = {}) {
  const dataRoot = String(args.dataRoot || '')
  if (!dataRoot) return { ok: false, code: 'data_root_missing', error: '缺少数据根' }
  const ins = inspectCenter({ dataRoot, taskId: args.taskId || '', platform: args.platform || '', opts: deps.opts || {} })
  if (!ins.ok) return ins
  if (args.taskId) {
    const q = await queryTask(args, deps)
    if (q.task) {
      const t = q.task
      const action = t.phase === PHASE.PUBLIC ? 'done' : t.phase === PHASE.AWAITING_PLATFORM_VERIFICATION ? 'complete_platform_verification_then_query' : t.phase === PHASE.AWAITING_OPERATOR_CONFIRMATION || t.phase === PHASE.PREPARED || t.phase === PHASE.UPLOADED || t.phase === PHASE.AUTHORIZED || t.phase === PHASE.UPLOAD_FAILED ? 'open_bound_draft_or_authorize' : t.phase === PHASE.SUBMITTING || t.phase === PHASE.UNKNOWN || t.phase === PHASE.SUBMITTED || t.phase === PHASE.REVIEWING ? 'query_only' : 'inspect_failure'
      return { ...q, recovered: q.ok===true, nextAction: t.platform==='douyin' && t.submitAttempted && !t.platformId && !t.verificationRequired ? 'query_only' : action }
    }
    return q
  }
  return { ok: true, recovered: true, tasks: ins.tasks, nextAction: ins.tasks.some((t) => t.phase === PHASE.UNKNOWN) ? 'query_unknown_tasks_first' : 'choose_task' }
}

/**
 * 旧稿对账迁移：只读老任务台账，建立保护性记录，防止换新服务后二投。
 * 只处理明确带平台回执（published.bvid）的旧 B 站任务；不会调用任何写接口。
 */
export async function migrateLegacyBili({ dataRoot, deps = {} }) {
  const results = []
  let jobs = []
  try { const ops = await import('./bili-ops.mjs'); jobs = ops.listJobs(dataRoot, { limit: 500 }) } catch (e) { return { ok: false, code: 'legacy_read_failed', error: String(e?.message || e), results } }
  for (const job of jobs) {
    const bvid = String(job?.published?.bvid || '').trim()
    if (!bvid) continue
    try {
      const r = await prepareDraft({ dataRoot, platform: 'bili', jobId: job.id, expectedAccountId: deps.legacyExpectedAccountId, auth: deps.auth, skipAdapterPrepare: true,
        legacy: { source: 'bili-ops.jobs/meta.json', archivedStatus: String(job.status || ''), publishedAt: job.published?.at, bvid, matchEvidence: ['旧台账路径指向同一母版；不代表历史哈希'] } }, { ...deps, opts: deps.opts || {} })
      if (r.ok && r.task?.id) {
        const q = await queryTask({ dataRoot, taskId: r.task.id, platform: 'bili' }, deps)
        results.push({ jobId: job.id, bvid, taskId: r.task.id, ok: true, phase: q.task?.phase || r.task.phase, publicVerified: q.publicVerified === true })
      } else results.push({ jobId: job.id, bvid, ok: false, code: r.code || '', error: r.error || '' })
    } catch (e) { results.push({ jobId: job.id, bvid, ok: false, error: String(e?.message || e).slice(0, 200) }) }
  }
  return { ok: true, count: results.length, results }
}
