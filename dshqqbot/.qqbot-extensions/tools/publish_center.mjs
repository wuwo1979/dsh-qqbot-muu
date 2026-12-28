// tools/publish_center.mjs — 双平台投稿唯一入口（QQ 指令 / 宿主工具）。
// 默认 inspect 只读；prepare 只备稿；status/resume 只查询；authorize/submit 需服务端主人身份。
import * as Ops from '../lib/bili-ops.mjs'
import * as PC from '../lib/publish-center.mjs'


export const name = 'publish_center'
export const description = '双平台投稿唯一入口：先 inspect 复用任务；抖音 diagnose 只读核验投稿专窗，只有 needLogin=true 才需恢复登录（评论授权另查）。新抖音稿用 dedicatedWindow:true、uploadVideo:true、apply:true、applyCover:true（默认封面策略 auto 或显式 video_frame）；已有稿只 status/resume，不重复 prepare/上传。authorize/submit 仅运营者确认后一次提交；已提交/审核中不等于公开。'

export const inputSchema = {
  action: { type: 'string', enum: ['inspect', 'diagnose', 'prepare', 'status', 'resume', 'authorize', 'submit', 'set_mode', 'migrate'], description: '默认 inspect。inspect=本地只读；prepare=准备草稿；status=平台回读；resume=继续上次；authorize/submit=运营者授权/提交；set_mode=运营者配置抖音模式；migrate=仅对账旧 B 站回执，不投递' },
  platform: { type: 'string', enum: ['bili', 'douyin'], description: '平台：bili / douyin' },
  taskId: { type: 'string', description: '发布任务 ID（status/resume/authorize/submit 必填）' },
  jobId: { type: 'string', description: 'B站已渲染任务 ID（prepare 时复用，不重新生成）' },
  dedicatedWindow: {type:'boolean',description:'使用持久登录专窗，自动检测网络。需要明确预期账号和 uploadVideo，旧稿只读核对。'},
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
  applyCover: { type: 'boolean', description: '抖音 prepare：默认 true，通过平台界面选定封面；显式 false 仅用于不要求就绪的核对，绝不会就绪或提交' },
  coverStrategy: { type: 'string', enum: ['auto', 'custom', 'video_frame'], description: '抖音封面：auto 先自定义失败后回退视频帧；custom 只接受回读成功的自定义封面；video_frame 直接选平台指定帧' },
  frameIndex: { type: 'number', description: '抖音视频帧封面序号（0 起，默认 1）；请求帧不存在会失败，不偷偷改选别的帧' },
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
  const runtime = PC.readPublishConfig(dataRoot)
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
    if (action === 'diagnose') {
      if (!auth.isOwner) return {ok:false,code:'not_authorized',error:'仅运营者可核验创作者绑定'}
      const task=args.taskId?PC.inspectCenter({dataRoot,taskId:args.taskId}).task:null
      if ((args.taskId && !task) || (task && task.platform!=='douyin') || (args.platform && args.platform!=='douyin'))
        return {ok:false,code:'douyin_task_required',error:'请核对抖音任务'}
      const dy=await import('../lib/publish-douyin.mjs')
      let options={...depsFrom(env,{},dataRoot).options.douyin}
      // 有 taskId 时优先使用该任务真实绑定的页面；显式传来的 args 再覆盖。
      if (task?.adapterData?.cdpUrl) options.cdpUrl=task.adapterData.cdpUrl
      if (task?.adapterData?.targetId) options.targetId=task.adapterData.targetId
      if (args.cdpUrl) options.cdpUrl=String(args.cdpUrl).trim()
      if (args.targetId) options.targetId=String(args.targetId).trim()
      let result=await dy.diagnoseCreator({options},task)
      if (!result.ok && ['browser_unreachable','browser_endpoint_not_configured','target_not_found','target_not_bound'].includes(result.code)) {
        try {
          const {dedicatedBinding}=await import('../lib/douyin-creator-window.mjs')
          const binding=await dedicatedBinding({upload:false})
          await PC.rememberDouyinBinding(dataRoot,binding)
          options={...options,...binding}
          result=await dy.diagnoseCreator({options},task)
        } catch (e) { return {ok:false,code:e.code||'dedicated_binding_failed',error:String(e.message||e).slice(0,240)} }
      }
      return result
    }
    if (action === 'inspect') {
      const r = PC.inspectCenter({ dataRoot, platform: args.platform || '', taskId: args.taskId || '' })
      if (!r.ok) return r
      return { ...r, msg: r.task ? `${r.task.phaseLabel}${r.task.platformId ? ' · ' + r.task.platformId : ''}` : `发布任务 ${r.count} 条，只读检查` }
    }
    if (action === 'prepare') {
      if (!auth.isOwner) return { ok: false, code: 'not_authorized', error: '只有主人/运营者可准备并绑定投稿草稿' }
      const applyCover = args.platform === 'douyin' ? args.applyCover !== false : args.applyCover === true
      return await PC.prepareDraft({ dataRoot, platform: args.platform, jobId: args.jobId, file: args.file, cover: args.cover, title: args.title, desc: args.desc, tags: args.tags,
        expectedAccountId: args.expectedAccountId, targetId: args.targetId || deps.options.douyin.targetId, cdpUrl: deps.options.douyin.cdpUrl,
        dedicatedWindow: args.dedicatedWindow === true, uploadVideo: args.uploadVideo === true, apply: args.apply === true, applyCover, coverStrategy: args.coverStrategy || 'auto', frameIndex: args.frameIndex, auth }, deps)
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
