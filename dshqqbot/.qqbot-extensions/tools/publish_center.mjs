// tools/publish_center.mjs — 双平台投稿唯一入口（QQ 指令 / 宿主工具）。
// 默认 inspect 只读；prepare 只备稿；status/resume 只查询；authorize/submit 需服务端主人身份。
import * as Ops from '../lib/bili-ops.mjs'
import * as PC from '../lib/publish-center.mjs'
import { readFileSync } from 'node:fs'

export const name = 'publish_center'
export const description = '双平台投稿：inspect 只读检查；prepare 校验母版并准备抖音/B站草稿；status/resume 只读回读；set_mode 由运营者配置抖音三模式（仅草稿/上传后确认/授权后自动）；authorize/submit 仅运营者授权后执行，抖音在授权并确认后自动操作绑定页投稿，平台本人验证除外。所有中间态不会说已公开。'

export const inputSchema = {
  action: { type: 'string', enum: ['inspect', 'prepare', 'status', 'resume', 'authorize', 'submit', 'set_mode', 'migrate'], description: '默认 inspect。inspect=本地只读；prepare=准备草稿；status=平台回读；resume=继续上次；authorize/submit=运营者授权/提交；set_mode=运营者配置抖音模式；migrate=仅对账旧 B 站回执，不投递' },
  platform: { type: 'string', enum: ['bili', 'douyin'], description: '平台：bili / douyin' },
  taskId: { type: 'string', description: '发布任务 ID（status/resume/authorize/submit 必填）' },
  jobId: { type: 'string', description: 'B站已渲染任务 ID（prepare 时复用，不重新生成）' },
  uploadVideo: { type:'boolean', description:'仅运营者准备新稿时显式为 true，从绑定的空白上传页上传母版，不提交；已有编辑页不会覆盖视频' },
  file: { type: 'string', description: '唯一母版路径（B站可由 jobId 推导；抖音要显式给出以核对）' },
  cover: { type: 'string', description: '封面路径（B站可由 jobId 推导）' },
  title: { type: 'string', description: '标题' },
  desc: { type: 'string', description: '简介原文' },
  tags: { type: 'string', description: '逗号分隔标签，不带 #' },
  expectedAccountId: { type: 'string', description: '预期创作者账号 ID（必须与实际登录账号一致）' },
  accountRef: { type: 'string', description: '可选：授权/提交时复核的脱敏账号引用' },
  summaryHash: { type: 'string', description: '可选：授权绑定的文案+封面摘要' },
  targetId: { type: 'string', description: '抖音：明确绑定的 creator.douyin.com 页面 target ID；不会自动选第一个页' },
  cdpUrl: { type: 'string', description: '抖音已授权浏览器的 CDP 端点（不要写死/公开；一般由运行时配置提供）' },
  apply: { type: 'boolean', description: '抖音 prepare：在绑定草稿中实际填写标题/正文/原生话题；默认不写' },
  applyCover: { type: 'boolean', description: '抖音 prepare：在绑定草稿尝试上传封面；若自定义封面不可用可按策略选清晰视频帧，非必要封面不作为永久阻断' },
  coverStrategy: { type: 'string', enum: ['auto', 'custom', 'video_frame'], description: '抖音封面：auto 先自定义再回退视频帧；custom 仅自定义；video_frame 直接选平台内视频帧' },
  frameIndex: { type: 'number', description: '抖音视频帧封面序号（0 起，当前母版验证过 1 最接近原封面且清晰）' },
  mode: { type: 'string', enum: ['draft_only', 'confirm_after_upload', 'auto_after_authorization'], description: 'set_mode：1) 仅准备草稿；2) 上传完成后等待确认；3) 运营者明确授权后自动发布' },
  confirm: { type: 'boolean', description: 'authorize/submit 必填 true，明确授权/提交当前摘要' },
  ttlMs: { type: 'number', description: '授权有效毫秒数（默认 30 分钟）' },
}

function ownerOf(env, cfg) {
  if (env && env.internal === true) return true
  if (env && env.user && typeof env.user.isOwner === 'boolean') return env.user.isOwner
  const actor = String((env && (env.actorOpenid || env.senderId || env.userId)) || '').trim()
  if (!actor) return false
  return [...(Array.isArray(env?.owners) ? env.owners : []), ...(Array.isArray(cfg?.ownerOpenids) ? cfg.ownerOpenids : [])].map(String).includes(actor)
}

function authOf(env, cfg, args) {
  const actor = String(env?.actorOpenid || env?.senderId || env?.userId || env?.user?.id || '')
  return {
    actorId: actor || (env?.internal === true ? 'internal-tool' : ''),
    isOwner: ownerOf(env, cfg),
    owners: [...(Array.isArray(env?.owners) ? env.owners : []), ...(Array.isArray(cfg?.ownerOpenids) ? cfg.ownerOpenids : [])].map(String),
    internal: env?.internal === true,
    botId: String(env?.botId || env?.selfId || env?.bot?.id || args?.botId || actor || 'default-bot'),
  }
}

function depsFrom(env, args, dataRoot) {
  let runtime = {}
  try { runtime = JSON.parse(readFileSync(PC.centerPaths(dataRoot).config, 'utf8')) || {} } catch {}
  const dy = runtime?.douyin || {}
  const cdpUrl = String(args.cdpUrl || env?.publishCenter?.douyinCdpUrl || process.env.QQBOT_DOUYIN_CDP_URL || dy.cdpUrl || '').trim()
  const targetId = String(args.targetId || env?.publishCenter?.douyinTargetId || process.env.QQBOT_DOUYIN_TARGET_ID || dy.targetId || '').trim()
  return { options: { douyin: { ...(cdpUrl ? { cdpUrl } : {}), ...(targetId ? { targetId } : {}) } } }
}

export async function run(args = {}, env = {}) {
  const dataRoot = String(env?.caps?.dataRoot || Ops.dataRootOf(env || {}))
  const cfg = Ops.loadOpsConfig(dataRoot)
  const auth = authOf(env, cfg, args)
  const deps = depsFrom(env, args, dataRoot)
  const action = String(args.action || 'inspect').trim()
  try {
    if (action === 'inspect') {
      const r = PC.inspectCenter({ dataRoot, platform: args.platform || '', taskId: args.taskId || '' })
      if (!r.ok) return r
      return { ...r, msg: r.task ? `${r.task.phaseLabel}${r.task.platformId ? ' · ' + r.task.platformId : ''}` : `发布任务 ${r.count} 条，只读检查` }
    }
    if (action === 'prepare') {
      if (!auth.isOwner) return { ok: false, code: 'not_authorized', error: '只有主人/运营者可准备并绑定投稿草稿' }
      return await PC.prepareDraft({ dataRoot, platform: args.platform, jobId: args.jobId, file: args.file, cover: args.cover, title: args.title, desc: args.desc, tags: args.tags,
        expectedAccountId: args.expectedAccountId, targetId: args.targetId || deps.options.douyin.targetId, cdpUrl: deps.options.douyin.cdpUrl,
        uploadVideo: args.uploadVideo === true, apply: args.apply === true, applyCover: args.applyCover === true, coverStrategy: args.coverStrategy || 'auto', frameIndex: args.frameIndex, auth }, deps)
    }
    if (action === 'set_mode') return await PC.setPublishMode({ dataRoot, platform: args.platform || 'douyin', mode: args.mode, auth }, deps)
    if (action === 'status') return await PC.queryTask({ dataRoot, taskId: args.taskId, platform: args.platform }, deps)
    if (action === 'resume') return await PC.resumeTask({ dataRoot, taskId: args.taskId, platform: args.platform }, deps)
    if (action === 'authorize') return await PC.authorizeSubmit({ dataRoot, taskId: args.taskId, accountRef: args.accountRef, summaryHash: args.summaryHash, confirm: args.confirm === true, ttlMs: args.ttlMs, auth }, deps)
    if (action === 'submit') {
      if (!auth.isOwner) return { ok: false, code: 'not_authorized', error: '未授权的提交请求被拒绝', zeroSubmit: true }
      if (args.confirm !== true) return { ok: false, code: 'confirmation_required', error: '提交需要明确 confirm:true', zeroSubmit: true }
      const cur = PC.inspectCenter({ dataRoot, taskId: args.taskId || '' })
      if (!cur.ok) return cur
      // 仅当任务尚未带有效授权且仍在可授权阶段，才做一次服务端授权绑定；unknown 永远只查询。
      if (!cur.task.authorized && ['prepared', 'awaiting_operator_confirmation', 'uploaded', 'upload_failed', 'failed'].includes(cur.task.phase)) {
        const a = await PC.authorizeSubmit({ dataRoot, taskId: args.taskId, accountRef: args.accountRef, summaryHash: args.summaryHash, confirm: true, ttlMs: args.ttlMs, auth }, deps)
        if (!a.ok) return a
      }
      return await PC.submitTask({ dataRoot, taskId: args.taskId, accountRef: args.accountRef, confirm: true, auth }, deps)
    }
    if (action === 'migrate') {
      if (!auth.isOwner) return { ok: false, code: 'not_authorized', error: '只有运营者可对账迁移旧稿记录' }
      return await PC.migrateLegacyBili({ dataRoot, deps: { ...deps, legacyExpectedAccountId: args.expectedAccountId, auth } })
    }
    return { ok: false, code: 'unknown_action', error: '未知 action：' + action }
  } catch (e) { return { ok: false, code: e?.code || 'publish_center_error', error: String(e?.message || e).slice(0, 300) } }
}

export default { name, description, inputSchema, run, expose: 'qq' }
