import {loadState as heartbeatLoad} from '../features/resource-budget.js';
import { fireWork } from '../features/work-goals.js';
import { queueFollowup } from '../features/queued-followup.js';
import { createUserMessage as makeWorkMessage } from '@deepseek-ai/dsh-llm';
import { existsSync as __existsSync } from 'node:fs'
const __repoRoot = (() => {
  let cached = ''
  const norm = (p) => String(p || '').split(String.fromCharCode(92)).join('/')
  return () => {
    if (cached) return cached
    const cands = []
    const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
    if (env) cands.push(norm(env))
    try {
      let here = decodeURIComponent(new URL('.', import.meta.url).pathname)
      if (here[0] === '/' && here[2] === ':') here = here.slice(1)
      here = norm(here).replace(/\/+$/, '')
      let d = here
      for (let i = 0; i < 6; i += 1) {
        if (!d) break
        cands.push(d)
        const k = d.lastIndexOf('/')
        d = k > 0 ? d.slice(0, k) : ''
      }
    } catch { /* noop */ }
    try { cands.push(norm(process.cwd())) } catch { /* noop */ }
    for (const c of cands) {
      try {
        if (c && (__existsSync(c + '/qqbot-mod/muu-shared.mjs') || __existsSync(c + '/dshqqbot'))) { cached = c; return cached }
      } catch { /* noop */ }
    }
    cached = norm(cands.find(Boolean) || '.')
    return cached
  }
})()
import { join, resolve, relative, isAbsolute, basename } from 'node:path';
import { readFileSync as qqReadFileSync, writeFileSync as qqWriteFileSync, appendFileSync as qqAppendFileSync, mkdirSync as qqMkdirSync, realpathSync as qqRealpathSync, existsSync as qqExistsSync, statSync as qqStatSync, unlinkSync as qqUnlinkSync, renameSync as qqRenameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn as qqSpawn } from 'node:child_process';

/** 项目根：dist/gateway → 上两级。
 *  2026-11-14：插件被 pnpm 复制进 profiles/web/node_modules/.pnpm/… 之后，上两级成了**包目录**而不是
 *  仓库根，媒体白名单（assets/media/tmp/render/voices）会整体指错。这里优先认「上两级里真有
 *  wechat-bridge/util.mjs」的那个，其次 QQBOT_REPO_ROOT，最后回落老部署 <仓库根>。 */
const QQBOT_ROOT = (() => {
    const up = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
    const cands = [up, String(process.env.QQBOT_REPO_ROOT || '').trim(), __repoRoot() + ""].filter(Boolean);
    return cands.find((p) => { try { return qqExistsSync(join(p, 'wechat-bridge', 'util.mjs')) } catch { return false } }) || up;
})();
/** scripts/ + data/net 所在的「真实仓库根」。
 *  2026-12-04：这一段推导已上移到 shared/paths.js（SCRIPTS_ROOT），
 *  与 config.js / features/local-models.js 共用同一套语义，避免三处各算一遍。 */
const QQBOT_SCRIPTS_ROOT = SCRIPTS_ROOT;
import { SCRIPTS_ROOT } from '../shared/paths.js';
import { readCareLists, accessScopeOf } from './access-care.js';
import { reviewFinalCopy } from '../features/outbound-review.js';
import { mergedMessages, confirmReply, receiptForBatch, originalMessage, catchupEnabled } from '../features/catchup.js';

/** 允许出站的本地媒体根目录（P0-4）：[MEDIA]/send_media 只能引用这些目录内的文件
 *  2026-11-28 加 'out'：统一产出目录（图/视频/音频/文本）在 out/ 下，不再走 media/。
 *  2026-12-02 加 'tmp'：搜索/下载下来的图常临时落在 tmp/ 与 tmp_xxx/（主人实测
 *  "查到了图却发不出"——白名单把 tmp_liang 拒了，正文里 [MEDIA] 被静默丢弃）。 */
const MEDIA_ALLOW_DIRS = ['out', 'assets', 'media', 'tmp', 'voices'];

/**
 * 本地媒体路径闸门（唯一咽喉，[MEDIA]标记 / send_media 工具 / ext 能力 / botplay 都汇于 sender.sendMedia）。
 * 规则：realpath 后必须落在允许根（含表情包库）内；显式拒绝 secrets/secret/.git 与凭证 json。
 * 越界抛错，由上层转 ok:false，不静默放行。
 */
function assertMediaPath(localPath, config) {
    const raw = String(localPath || '');
    if (!raw) throw new Error('媒体路径为空');
    let real;
    try { real = qqRealpathSync(resolve(raw)); }
    catch { throw new Error(`媒体文件不存在或不可读：${basename(raw)}`); }
    let stickerRoot = '';
    try { stickerRoot = resolve(stickerDirOf(config)); } catch { /* 配置不全时忽略 */ }
    let dataRoot = '';
    try { dataRoot = resolve(dataRootOf(config)); } catch { /* 配置不全时忽略 */ }
    const roots = [
        // 工作区根整体放行：模型把图放在 tmp_xxx/、downloads/ 这类临时目录是常态，
        // 逐个加白名单永远跟不上（2026-12-02 主人实测：tmp_liang 被拒 → 图静默丢失）。
        // 敏感目录/凭证在下面显式拒绝，不放行。
        //
        // ⚠️ 2026-12-02 修「查到了图却发不出」的根因：
        //   插件被 pnpm 复制进 profiles/desktop/node_modules/dsh-qqbot-muu 后，上面 QQBOT_ROOT
        //   的启发式会落在这个**安装副本**上（副本里既没有 wechat-bridge/ 也没有 out|media|tmp），
        //   于是老白名单的每个根都指向不存在的目录 ⇒ 任何本地图都被判「不在允许目录内」。
        //   QQBOT_SCRIPTS_ROOT 认 config/repo-root.json 指针（sync-plugin-copies 写的 F:/qqbot），
        //   是安装副本里唯一可靠的仓库根，媒体根必须两套都算上。
        resolve(QQBOT_ROOT),
        resolve(QQBOT_SCRIPTS_ROOT),
        ...MEDIA_ALLOW_DIRS.map((d) => resolve(QQBOT_SCRIPTS_ROOT, d)),
        ...MEDIA_ALLOW_DIRS.map((d) => resolve(QQBOT_ROOT, d)),
        stickerRoot,
        // 登录二维码与扩展自身产出的媒体（面板/桌宠/视频流水线的正常出口）
        dataRoot ? join(dataRoot, 'qun-login-qr.png') : '',
        dataRoot ? join(dataRoot, '.qqbot-extensions') : '',
    ].filter(Boolean);
    const rel = roots.map((r) => relative(r, real)).find((x) => !isAbsolute(x) && !x.startsWith('..'));
    if (rel === undefined) throw new Error(`媒体路径不在允许目录内：${basename(raw)}`);
    const low = real.toLowerCase().replace(/\\/g, '/');
    if (/\/secrets?\//.test(low) || /\/\.git\//.test(low) || /(bili|douyin)-cookie\.json$/.test(low)) {
        throw new Error('媒体路径命中敏感目录/凭证文件，已拒绝');
    }
    try { if (!qqStatSync(real).isFile()) throw new Error('not file'); }
    catch { throw new Error(`媒体路径不是文件：${basename(raw)}`); }
    return real;
}

/**
 * 私密媒体可见性闸门（2026-12-17）—— 与扩展侧 lib/privacy-media.mjs 同口径。
 *
 * 数据面：`<dataRoot>/.qqbot/private/**` 下的文件一律视为私密（出图隐私档就落在这里）。
 * 规则：只允许私聊（c2c）发给 主人（config.owners）或「特别关心的人」（group-tiers.json 的
 *       priorityPeople）；群聊（group）和非特别关心的 c2c 一律拒绝。
 * 为什么放在 sendMedia 这个唯一咽喉：模型可能绕开 draw 工具，用 [MEDIA]、qq_send、
 *       botplay 卡片等任何路径去发；只要走 sender.sendMedia 就逃不掉这一层。
 */
function assertPrivateMediaTarget(localPath, target, config) {
    let dr = '';
    try { dr = dataRootOf(config); } catch { /* config 不全时放行（没有数据根就没有私密目录） */ }
    if (!dr)
        return;
    let isPriv = false;
    try {
        const privRoot = resolve(dr, '.qqbot', 'private');
        const rel = relative(privRoot, resolve(String(localPath)));
        isPriv = !!rel && !rel.startsWith('..') && !isAbsolute(rel);
    }
    catch { /* 路径解析失败按非私密处理（assertMediaPath 已保证是文件） */ }
    if (!isPriv)
        return;
    const scope = String(target?.scope ?? '');
    const tid = String(target?.targetId ?? target?.peerId ?? target?.openid ?? '');
    if (scope !== 'c2c' || !tid)
        throw new Error('私密图像/数据只能私聊发给特别关心的人，不会发到群里');
    let owners = [];
    // 2026-12-22：schema 里 owners 在 groupAdmin.owners（顶层 owners 只有老配置/部分 profile 有）。
    // 只读顶层会让"群管 owner"被自己的隐私图闸门拒掉 —— 两处都认。
    try {
        const a = Array.isArray(config?.owners) ? config.owners : [];
        const b = Array.isArray(config?.groupAdmin?.owners) ? config.groupAdmin.owners : [];
        owners = [...new Set([...a, ...b].map(String).filter(Boolean))];
    } catch { /* ignore */ }
    let people = [];
    try { people = readCareLists(dr).people.slice(); } catch { /* 名单读不到=空名单 */ }
    if (!owners.includes(tid) && !people.includes(tid))
        throw new Error('私密图像/数据只允许主人或特别关心的人查看');
}
import { ensureSingleInstance } from '../../scripts/dsh-instance-guard.mjs';
import { runStartupMaintenance, runPeriodicMaintenance } from '../features/maintenance.js';
import { handlePlatformRecall } from '../features/recall-control.js';
// [qqbot-mod] bot-status —— bot ws 在线状态**事件驱动落盘**（2026-10-31 主人反馈"🟢 QQ 在线无效"）：
// ready/resumed/error/start-failed 每次都写 {dataRoot}/.qqbot/bot-status.json，
// 浮窗扩展页与桌宠 /pet 页读这份文件，替代扫日志猜状态（旧法会把几天前的 ready 当在线）。
function writeBotStatus(dataRoot, online, why, detail) {
    try {
        const dir = join(dataRoot, '.qqbot')
        try { qqMkdirSync(dir, { recursive: true }) } catch { }
        const target = join(dir, 'bot-status.json')
        // 原子写：面板/桌宠随时在读这个文件，直接覆盖会有概率读到半个 JSON，
        // 于是"在线"被解析失败当成"离线"（别的用户看到状态乱跳就是这个）。
        const tmp = `${target}.${process.pid}.tmp`
        qqWriteFileSync(tmp, JSON.stringify({ online: !!online, why: String(why || ''), detail: String(detail || ''), at: new Date().toISOString(), pid: process.pid }), 'utf8')
        qqRenameSync(tmp, target)
    } catch { }
}
// ── [qqbot-mod] conn-recover 2026-12-01 ─────────────────────────────────────
// 背景（主人报「明明能连上却一直离线 / 私聊发消息没反应」）：
//   DSH 0.14 把 profile 从 web 换成 desktop 之后，desktop 那份设置里的 appSecret
//   是错的 → /token 直接回 "invalid appid or secret" → bot.start() 立刻 reject，
//   而旧代码只写一个 start-failed 状态就不管了 ⇒ 一路离线到下次重启，且日志里
//   连原因都没有（失败信息只进了 logger，harness.log 里看不到插件 info 级日志）。
// 这里补三件事：
//   ① 每次启动/失败都写 {dataRoot}/.qqbot/qqbot-startup.log（原因 + 堆栈 + 重试计划）；
//   ② 失败后退避重试（凭据类 5 分钟一档，网络类 5s→300s 递增）；
//   ③ 命中「源IP不在白名单」时自动跑 scripts/qq-whitelist.py --headless，成功后重连；
//      另外每 30 分钟比对一次当前出口 IP 与 whitelist-applied.txt，变了就先修白名单。
// 面板/桌宠读 bot-status.json 的 why/detail 就能直接告诉人「为什么离线」。
function qqStartupLog(dataRoot, text) {
    try {
        const dir = join(dataRoot, '.qqbot')
        try { qqMkdirSync(dir, { recursive: true }) } catch { }
        qqAppendFileSync(join(dir, 'qqbot-startup.log'), `[${new Date().toISOString()}] ${text}\n`, 'utf8')
    }
    catch { /* 日志写不进去不影响连接 */ }
}
/** 日志脱敏：AppID 只留首尾，避免完整账号标识落盘/刷屏。 */
function maskLogId(v) {
    const s = String(v ?? '');
    if (s.length <= 4) return s ? '***' : '';
    return s.slice(0, 2) + '****' + s.slice(-2);
}
/** 把 SDK 的报错归类，决定后续自愈动作 */
function connectionErrorKind(msg) {
    const s = String(msg || '');
    if (/白名单|whitelist|源IP/i.test(s))
        return 'whitelist';
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network|aborted|timeout/i.test(s))
        return 'network';
    if (/invalid appid or secret|appid invalid|invalid appid|access_token|app_?secret/i.test(s))
        return 'credential';
    return 'other';
}
/** 跑 scripts/ 下的 python 脚本（统一解释器探测，避免每处各写一套 spawn） */
function runPyScript(scriptName, args, timeoutMs) {
    return new Promise((resolvePromise) => {
        // 脚本可能只存在于「真仓库」或「包目录」的其中一处：逐根找，找不到就明确报错。
        // 2026-12-04：旧代码直接 join(QQBOT_SCRIPTS_ROOT, ...) 去 spawn，路径不存在时
        // 只会得到 rc=2 + 一段 python traceback，启动自检日志里完全看不出是「脚本缺了」。
        const roots = [];
        for (const r of [QQBOT_SCRIPTS_ROOT, QQBOT_ROOT, String(process.env.QQBOT_REPO_ROOT || '').trim()]) {
            if (r && !roots.includes(r))
                roots.push(r);
        }
        let script = '';
        for (const r of roots) {
            try {
                const p = join(r, 'scripts', scriptName);
                if (qqExistsSync(p)) {
                    script = p;
                    break;
                }
            }
            catch { /* ignore */ }
        }
        if (!script) {
            resolvePromise({ code: -2, out: `找不到 scripts/${scriptName}（已查：${roots.join(' | ') || '无候选根'}）` });
            return;
        }
        // 解释器：环境变量 → python3 → python。
        // 不再写死作者机器的 E:/Anaconda/envs/ai25/python.exe（别的用户机器上必不存在）。
        const py = [String(process.env.QQBOT_PYTHON || '').trim(), 'python3', 'python'].filter(Boolean);
        const tryOne = (idx) => {
            if (idx >= py.length) {
                resolvePromise({ code: -1, out: 'no python interpreter' });
                return;
            }
            let out = '';
            let child;
            try {
                // PYTHONIOENCODING：脚本里的中文输出在 GBK 控制台会被写坏，
                // 启动日志里就变成乱码（用户反馈排查困难）。
                child = qqSpawn(py[idx], [script, ...args], {
                    windowsHide: true,
                    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
                });
            }
            catch (err) {
                if (idx + 1 < py.length)
                    tryOne(idx + 1);
                else
                    resolvePromise({ code: -3, out: err instanceof Error ? err.message : String(err) });
                return;
            }
            const killTimer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
            if (killTimer.unref) killTimer.unref();
            child.stdout?.on('data', (b) => { out += String(b); });
            child.stderr?.on('data', (b) => { out += String(b); });
            child.on('error', (err) => {
                clearTimeout(killTimer);
                // 解释器不存在（ENOENT）→ 换下一个候选
                if (String(err && err.code) === 'ENOENT' && idx + 1 < py.length)
                    tryOne(idx + 1);
                else
                    resolvePromise({ code: -4, out: out + (err instanceof Error ? err.message : String(err)) });
            });
            child.on('close', (code) => {
                clearTimeout(killTimer);
                resolvePromise({ code: typeof code === 'number' ? code : -5, out });
            });
        };
        tryOne(0);
    });
}

// 2026-12-04：runWhitelistScript() 已删除 —— 全项目没有任何调用点，
// 而它指向的 qq-whitelist.py 早就因为后台改版永远 rc=20，留着只会让后来的人接错线。
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { FULL_INTENTS } from '@tencent-connect/qqbot-nodejs/protocol';
import { SessionManager } from '../session/index.js';
import { handleInbound, createOutboundHandler } from '../transport/index.js';
import { parseStreamFrame } from '../transport/events.js';
import { setMaterialTargetFactory, rewriteLocalMarkdownImages, lastMediaRewrite } from '../features/md-media-rewrite.js';
import { rollFire, matchEventJobs, bumpActivation } from '../features/schedule-events.js';
import { buildUserAgent } from '../shared/index.js';
import { setupMiddlewares, disposeSetupMiddlewares } from './middleware-setup.js';
import { configureDiag, diagWrite } from '../shared/diag.js';
import { assertCanSend,guardQqClient } from '../features/ha-authority.js';
import { dataRootOf, migrateLegacyData, stickerDirOf } from './data-root.js';
import { configureStickerStore } from '../features/sticker-store.js';
import { initStickerGate, bindStickerGates, flushStickerGate, getStickerGate, StickerGateDenied } from '../features/sticker-gate.js';
import { startScheduler } from '../features/scheduler.js';
import { startJoinRequestPolling } from '../features/poll-join-requests.js';
import { configureScheduleStore, getScheduleStore } from '../features/schedule-store.js';
import { initContextlessStore, traceContextless, describeStorePath } from '../features/contextless-store.js';
import { rememberInbound, rememberSelf } from '../features/msg-recent.js';
import { initMsgHistory, appendMsgHistory } from '../features/msg-history.js';
import { rememberOwnMessage } from '../features/self-echo.js';
import { setChannelBridge } from '../channel-tools.js';
import { QqApprovalController, setApprovalDispatch, makeApprovalListener, registerApprovalController } from '../features/qq-approval.js';
import { QqUserQuestionsController, registerQuestionController } from '../features/qq-user-questions.js';
import { handleGroupJoinRequestEvent } from '../features/group-join-request.js';
import { handleGroupMemberAddEvent, handleGroupAddRobotEvent } from '../features/group-hub.js';
import { registerSessionManager, setBotOnline } from '../features/session-registry.js';
import { BotplayController, registerBotplayController, setBotplayTriggerImpl, setBotplayCatalogImpl } from '../features/botplay.js';
import { createCardCallbackController } from '../features/card-callback.js';
import { createExtToolInteractionController } from '../features/ext-tool-interaction.js';
import { makeExtCaps } from '../features/ext-capabilities.js';
import { readBotplayEvents } from '../features/botplay-store.js';
import { PresetSwitcherController, setPresetCardImpl } from '../features/preset-switcher.js';
import { buildCommandList } from '../commands/index.js';
import { SettingsReader } from '../model/settings-reader.js';
/** 从 interaction 事件推出"回复目标"(回执发到按钮所在群/私聊)。scope 由事件 chat_type/scene 推断 */
function replyTargetOfInteraction(event, _ctx, _manager) {
    const e = event;
    if (e?.group_openid)
        return { scope: 'group', targetId: e.group_openid };
    if (e?.user_openid)
        return { scope: 'c2c', targetId: e.user_openid };
    // 兜底: 群聊 member_openid 只能推群, 但没有 group_openid 无法构造 → 空 target(上层会忽略)
    return { scope: (e?.chat_type === 1 || e?.scene === 'group') ? 'group' : 'c2c', targetId: e?.group_member_openid ?? '' };
}
/** 宿主 cordis-plugin-timer 可用时使用 ctx.interval（随 fiber 自动释放），仅在宿主缺服务时退回原生定时器。 */
export function hostInterval(ctx, fn, ms) {
    if (ctx && typeof ctx.interval === 'function') {
        try {
            const dispose = ctx.interval(fn, ms);
            try { globalThis.__qqbotHostCapabilities = { ...(globalThis.__qqbotHostCapabilities || {}), timer: 'cordis-plugin-timer' }; } catch { /* 诊断标记失败不影响定时器 */ }
            return { host: true, dispose };
        }
        catch { /* 退回原生定时器 */ }
    }
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return { host: false, dispose: () => clearInterval(timer) };
}
export function stopHostInterval(handle) {
    if (!handle) return;
    try {
        if (typeof handle.dispose === 'function') handle.dispose();
        else clearInterval(handle);
    }
    catch { /* 清理失败不影响后续拆卸 */ }
}
export async function bootstrapGateway(ctx, agents, config, logger, hooks) {
    const manager = new SessionManager(ctx, agents, config, logger);
    // 2026-10-22: 账号包要用机器人 token 通道（素材上传），这里把凭据放全局供 pack 读取
    try {
        globalThis.__qqbotAppCred = {
            appId: String(config.appId ?? ''),
            appSecret: String(config.appSecret ?? ''),
        };
    }
    catch { /* ignore */ }
    // 2026-10-21: 出站自动传图用 —— 给 md-media-rewrite 一个拿得到 token 的句柄
    try {
        setMaterialTargetFactory(() => {
            const c = manager.groupAdmin;
            return c ? { apiCall: c.apiCall.bind(c) } : undefined;
        });
    }
    catch { /* ignore */ }
    // 实例标识(settingsNs), 全 bootstrap 共用: 注册表按 ns 隔离(B类修复 2026-09-11)
    const myNs = config.settingsNs?.trim() || 'im-qqbot';
    // 长期运行维护：只清理插件自有 .qqbot/*.tmp（24h）、轮转已知插件日志，并对 memory.db 做只读 quick_check。
    let maintenanceTimer;
    try {
        const _m = runPeriodicMaintenance(dataRootOf(config));
        if (_m.removedTemp || _m.rotated || (_m.dbHealth && _m.dbHealth.ok === false)) logger.info(`[maintenance] 启动回收 temp=${_m.removedTemp} rotated=${_m.rotated} db=${_m.dbHealth?.ok === false ? '异常' : '正常'}`);
        // 每 6 小时一次；不逐条消息执行，异常只记录诊断不自动改库。
        maintenanceTimer = hostInterval(ctx, () => {
            try {
                const r = runPeriodicMaintenance(dataRootOf(config));
                if (r.dbHealth && r.dbHealth.ok === false) logger.warn(`[maintenance] memory.db 健康检查异常（未自动修改数据库）: ${String(r.dbHealth.result || '').slice(0, 120)}`);
            } catch { /* 周期维护失败不影响聊天 */ }
        }, 6 * 60 * 60 * 1000);
    } catch { /* 维护失败不影响启动 */ }
    // ★★ 0.1.6 首装补丁（只缺省才写 + 只补缺失文件，绝不覆盖用户改动）★★
    //   为什么放在这里：settings 服务此时可用，且早于 bot 连接 —— 扩展必须在网关起链之前就位，
    //   否则新装用户第一条消息就落在"没有扩展"的链上（分句/卡片/记忆都没有）。
    //   两步都 fail-soft：任何异常只 warn，绝不影响登录。
    try {
        const { configureRuntimeTuning } = await import('../features/runtime-tuning.js');
        configureRuntimeTuning(config.runtime ?? {});
    }
    catch (err) {
        logger.warn(`im-qqbot: 运行时调优未生效(用内置默认): ${err instanceof Error ? err.message : String(err)}`);
    }
    // 本地模型能力层（2026-11-25）：把 config.localModels 灌进能力层单例。
    // 默认全关 —— 这里只是搬配置，不做任何网络探测，启动零开销。
    try {
        const { configureLocalModels } = await import('../features/local-models.js');
        const _lm = configureLocalModels(config.localModels ?? {});
        logger.info(`im-qqbot: 本地模型开关 总=${_lm.enabled ? '开' : '关'} asr=${_lm.asr ? 1 : 0} ocr=${_lm.ocr ? 1 : 0} tts=${_lm.tts ? 1 : 0} llm=${_lm.llm ? 1 : 0} image=${_lm.image ? 1 : 0}`);
    }
    catch (err) {
        logger.warn(`im-qqbot: 本地模型能力层未生效(用内置默认全关): ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
        const { applyDefaultsPatch, seedExtensions } = await import('../features/firstrun.js');
        const _seedDataRoot = dataRootOf(config);
        let _svc;
        try {
            _svc = ctx?.get?.('settings');
        }
        catch { /* 拿不到就走自有存储 */ }
        const _patch = await applyDefaultsPatch({ ns: myNs, dataRoot: _seedDataRoot, logger, settingsService: _svc });
        // settings 服务写成功时把新值并回内存 config，保证本次启动就按新默认值跑
        if (_patch.written && Object.keys(_patch.written).length > 0) {
            try {
                const { setPath } = await import('../features/firstrun.js');
                for (const [k, v] of Object.entries(_patch.written))
                    setPath(config, k, v);
            }
            catch { /* ignore */ }
        }
        if (_seedDataRoot)
            seedExtensions({ pkgRoot: QQBOT_ROOT, dataRoot: _seedDataRoot, logger });
    }
    catch (err) {
        logger.warn(`im-qqbot: 首装补丁失败(不影响启动): ${err instanceof Error ? err.message : String(err)}`);
    }
    // [qqbot-mod 2026-10-31] appSecret 自愈 + secrets 镜像刷新（在 new QQBot 之前，时序保证）。
    //   事故背景：设置页保存曾把掩码 '********' 写进自有存储 → bot 全天 100016 掉线。
    //   三件事：
    //     ① config.appSecret 是掩码/空 → 从 <cwd>/secrets/runtime/qqbot-account-<ns>.json 取回真身，
    //        并顺手把自有存储文件里的掩码修掉（下次 /read 就是对的）；
    //     ② 真 secret 在手 → 刷新 secrets 镜像（savedAt 滚动，永远有一份可恢复）；
    //     ③ 两者都没有 → 打一行明确的 error（不带任何 secret 内容），别再让人猜一整天。
    //   纪律：绝不打日志泄露 secret 内容；任何失败静默，不影响启动。
    try {
        const _sec = String(config.appSecret ?? '');
        const _cwd = String(config.cwd ?? '').trim() || __repoRoot() + "";
        const _nsSafe = myNs.replace(/[^\w.-]/g, '_');
        const _mirrorPath = join(_cwd, 'secrets', 'runtime', `qqbot-account-${_nsSafe}.json`);
        // 自有存储路径（与 settings-host ns-guard 同规则）：<DSH_HOME>/qqbot-settings/<profile>/<ns>.json
        //   profile 名进程内可能拿不到（DSH_PROFILE 只在 shell 注入）→ 扫一层子目录 + 老布局兜底。
        const _ownCandidates = [];
        try {
            const _qsRoot = join(process.env.DSH_HOME || '', 'qqbot-settings');
            const { readdirSync: _rd } = await import('node:fs');
            for (const e of _rd(_qsRoot, { withFileTypes: true })) {
                if (e.isDirectory())
                    _ownCandidates.push(join(_qsRoot, e.name, `${myNs}.json`));
            }
        }
        catch { /* 目录扫不了就只试老布局 */ }
        _ownCandidates.push(join(process.env.DSH_HOME || '', 'qqbot-settings', `${myNs}.json`));
        const _isMask = (s) => !s || /^[*]+$/.test(s);
        if (_isMask(_sec)) {
            let healed = '';
            try {
                const m = JSON.parse(qqReadFileSync(_mirrorPath, 'utf8'));
                const ms = String(m?.appSecret ?? '');
                if (ms && !/^[*]+$/.test(ms) && ms.length >= 16)
                    healed = ms;
            }
            catch { /* 无镜像/读失败 → 走告警 */ }
            if (healed) {
                config.appSecret = healed;
                logger.warn(`[im-qqbot] appSecret 自愈: 自有存储里的值是掩码，已从 secrets 镜像恢复 (len=${healed.length}, ns=${myNs})`);
                try {
                    for (const _op of _ownCandidates) {
                        try {
                            const o = JSON.parse(qqReadFileSync(_op, 'utf8'));
                            if (o && typeof o === 'object' && _isMask(String(o.appSecret ?? ''))) {
                                o.appSecret = healed;
                                qqWriteFileSync(_op, JSON.stringify(o, null, 2), 'utf8');
                                logger.warn(`[im-qqbot] appSecret 自愈: 自有存储已同步修复 (${basename(_op)})`);
                            }
                        }
                        catch { /* 单个候选失败继续下一个 */ }
                    }
                }
                catch { /* 自有存储修不动不阻塞（config 内存里已是对的） */ }
            }
            else {
                logger.error(`[im-qqbot] appSecret 是掩码/空且 secrets 镜像缺失(${_mirrorPath})，Bot 将连不上(100016)。请在账号页重新保存真 secret。`);
            }
        }
        else if (_sec.length >= 16) {
            // 真 secret 在手 → 刷新镜像（幂等；失败不影响启动）
            try {
                const { mkdirSync: _md, writeFileSync: _wf } = await import('node:fs');
                _md(join(_cwd, 'secrets', 'runtime'), { recursive: true });
                _wf(_mirrorPath, JSON.stringify({ appId: String(config.appId ?? ''), appSecret: _sec, savedAt: new Date().toISOString() }, null, 2), 'utf8');
            }
            catch { /* 镜像写失败静默 */ }
        }
    }
    catch { /* 自愈整体失败不阻塞启动 */ }
    // ★ 2026-10-06 诊断日志总开关（默认关）：开了才写 {DSH_HOME|~/.dsh}/*.log。
    //   以前各功能各写各的、零上限（contextless-trace 涨到 25MB），现在统一走 shared/diag.ts。
    //   也可用环境变量 DSH_QQBOT_DIAG=1 临时打开。
    try {
        configureDiag({ enabled: config.diagLog === true });
    }
    catch { /* ignore */ }
    // ── dataRoot 启动迁移: 若配置了 dataRoot(如 cwd/dshqqbot), 先把 cwd 下的旧数据目录
    //    搬进去(幂等, 不覆盖); 必须在任何数据目录初始化/写入之前执行。──
    migrateLegacyData(config, logger);
    // QQ 远程审批控制器(enableApprovals 时创建; 定义在 sender 就绪后, 此处先声明供入站回调引用)
    let approvalController;
    let questionController;
    // botplay 互动事件控制器(事件配置 live 现读 config.botplayEvents; 定义在 sender 就绪后)
    let botplayController;
    /** 自定义卡片(📝 卡片编辑器)按钮回调兜底处理器; 见 features/card-callback.ts */
    let cardCallbackController;
    // 扩展工具按钮回调(2026-10-08): data 前缀 `ext:` → 派发给该工具的 onInteraction
    let extToolInteractionController;
    // ── 表情包图库单例预初始化(防目录分裂) ──
    // ⚠️ 单例时序坑：谁先 getStickerStore 谁定路径。必须在启动早期按数据根
    //    初始化，否则 list_stickers(无参)会以 process.cwd 建错目录(线上踩坑:C盘幽灵库)。
    const stickerDataDir = stickerDirOf(config);
    const stickerStore = configureStickerStore(stickerDataDir, logger, myNs);
    // 启动维护: 清理损坏/空文件 + 物理清除超30天回收站条目
    try {
        const broken = stickerStore.cleanupBroken();
        // 回收站上限（2026-10-05）：启动时顺手清一次，把历史堆积的旧 trash 收口
        try {
            const trashed = stickerStore.cleanupTrash(800);
            if (trashed > 0)
                logger.info?.(`[sticker] 回收站超限，已物理清理 ${trashed} 张旧图`);
        }
        catch { /* ignore */ }
        const purged = stickerStore.purgeTrashed();
        if (broken > 0 || purged > 0)
            logger.info(`[sticker] 启动维护: 清损坏${broken} 清回收站${purged}`);
    }
    catch { /* ignore */ }
    logger.info(`[sticker] 图库目录: ${stickerDataDir}`);
    // ⚠️ 2026-09-13 **撤下**「启动后台回填 dHash」: 它会在**启动路径上**调 sharp/libvips ——
    //    实测宿主启动时刷 GLib-GObject-CRITICAL("...property 'space' of type 'VipsInterpretation'"),
    //    并把 dsh 拖到启动不了。改为: dHash **只在真正需要判重时(图片消息预检)惰性计算**,
    //    任何失败都只算"判不了", 绝不进入启动路径; 老库回填改由独立脚本按需跑。
    // ── 表情包发送闸门单例预初始化(P1): 与图库同 dataDir, 绑定 live config getter ──
    // 配置现读(getter 每次判定取 config.sticker.gates), Web 设置热更新即时生效。
    initStickerGate(stickerDataDir, logger, myNs);
    bindStickerGates(() => config.sticker.gates);
    const stickerGate = getStickerGate(stickerDataDir, logger, myNs);
    // ── 会话自设定时任务单例预初始化(schedule_timer 工具用) ──
    // 落盘 {cwd}/.qqbot/timers.json; 与图库同策略: 启动早期按 config.cwd 定路径防分裂。
    const scheduleDataDir = join(dataRootOf(config), '.qqbot');
    configureScheduleStore(scheduleDataDir, logger, myNs);
    // ── 无上下文模式(2026-09-27): 会话级开关存 {dataRoot}/.qqbot/contextless.json ──
    //   开启后该会话每轮丢掉历史(只带 @ 前 N 条 + 系统规则), 大幅省 token。
    try {
        const _dr = dataRootOf(config);
        initContextlessStore(_dr);
        traceContextless('bootstrap 初始化: dataRoot=' + _dr + ' → store文件=' + describeStorePath());
    }
    catch (e) {
        traceContextless('bootstrap 初始化失败: ' + (e instanceof Error ? e.message : String(e)));
    }
    // ── 初始化 QQ Bot SDK ──
    const userAgent = buildUserAgent();
    // 启动期合并 settings.yaml 的 groupAdmin(Web 可视化设置那份):
    // QQBot 构造时 intents 一次性读取 config.groupAdmin; 而 settings 服务注入是异步的,
    // 晚于 gateway 构造 → 仅靠 settings 同步拿不到值, 曾导致 watchJoinRequests 改完不生效
    // (2026-09-09 复盘: 只能改 cordis.patch.yml 绕坑)。这里启动时直接读文件, 让
    // Web 设置(存 settings.yaml)重启即生效, 无需手改 yml —— 通用且时序安全。
    try {
        const reader = new SettingsReader();
        const ga = reader.readGroupAdmin(config.settingsNs?.trim() || 'im-qqbot');
        if (ga) {
            config.groupAdmin = { ...(config.groupAdmin ?? {}), ...ga };
            logger.info(`[im-qqbot] 启动合并 groupAdmin（settings.yaml / .imported 兜底）: enabled=${!!config.groupAdmin?.enabled} owners=${Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin.owners.length : 0}`);
        }
    }
    catch (err) {
        logger.warn?.(`[im-qqbot] settings.yaml groupAdmin 合并跳过: ${err instanceof Error ? err.message : String(err)}`);
    }
    // 入群申请事件(GROUP_JOIN_REQUEST)订阅: intent GROUP_MEMBER_EVENT = 1<<24, SDK 默认 FULL_INTENTS 不含它。
    // ⚠️ 只在"群管理开启 + watchJoinRequests"时扩展 intents(Identify 携带未授权 intent 可能被拒连 4914/4915);
    //    该值在 gateway 连接建立时确定 → 修改 config 后需重启才生效(非 live)。
    const watchJoinRequests = !!config.groupAdmin?.enabled && !!config.groupAdmin?.watchJoinRequests;
    const bot = new QQBot({
        appId: config.appId,
        appSecret: config.appSecret,
        transport: 'websocket',
        baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
        tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
        userAgent,
        ...(watchJoinRequests ? { intents: FULL_INTENTS | (1 << 24) } : {}),
        // 调试隔离时可用 QQBOT_DEBUG_CONSOLE=1 让 QQBot 日志直出 stdout，便于定位
        logger: process.env.QQBOT_DEBUG_CONSOLE ? console : logger,
    });
    guardQqClient(bot,{dataRoot:dataRootOf(config),node:process.env.DSH_HA_NODE||config.haNode||'pc',deployment:config.haDeployment,appId:config.appId});
    logger.info(`QQBot SDK initialized (UA: ${userAgent})${watchJoinRequests ? ' [watchJoinRequests: GROUP_MEMBER_EVENT 已订阅]' : ''}`);
    // ── 中间件链 ──
    await setupMiddlewares(bot, config, manager, logger, ctx);
    // 2026-10-20: 消息历史台账（落盘、按会话一个文件）
    initMsgHistory(dataRootOf(config));
    // ── 入站：经过中间件链后的消息交给 dsh agent ──
    bot.on('message', async (mCtx) => {
        const msg = mCtx.message;
        // 2026-10-20 主人需求: 先判消息类型 + 记进「最近 2 分钟」内存缓冲（不落盘）
        let inKind = 'text';
        let inText = '';
        try {
            const anyMsg = msg;
            const atts = anyMsg.attachments ?? [];
            const ct = (a) => String(a.content_type ?? a.type ?? '');
            inKind = atts.length === 0
                ? 'text'
                : atts.some((a) => /image/i.test(ct(a))) ? 'image'
                    : atts.some((a) => /audio|voice|silk/i.test(ct(a))) ? 'voice'
                        : atts.some((a) => /video/i.test(ct(a))) ? 'video'
                            : 'file';
            inText = inKind === 'text' ? String(anyMsg.content ?? '') : `[${inKind}]`;
            const rScope = String(msg.groupOpenid ?? '') !== '' ? 'group' : 'c2c';
            const rPeer = rScope === 'group' ? (msg.groupOpenid ?? msg.senderId ?? '') : (msg.senderId ?? '');
            rememberInbound(rScope, String(rPeer ?? ''), {
                msgId: String(msg.messageId ?? ''),
                senderId: String(msg.senderId ?? ''),
                senderName: String(msg.senderName ?? msg.senderId ?? ''),
                senderIsBot: msg.senderIsBot === true,
                at: Date.now(),
                text: inText,
                kind: inKind,
            });
        }
        catch { /* 缓冲失败不影响主流程 */ }
        // 自动撤回（2026-10-20 主人定）: 命中关键词/附件类型 → **立刻撤回**（不等 AI）。
        // ★ 位置说明: 这里已经是**中间件链 + 入站扩展全部跑完之后**，所以 mode='drop' 只决定
        //   "这条消息要不要进 agent"，不改变扩展收到的 ctx、也不改扩展执行顺序 —— 不破坏扩展契约。
        let autoDropped = false;
        try {
            const ar = config.autoRecall;
            const msgId = String(msg.messageId ?? '');
            if (ar?.enabled === true && String(msg.groupOpenid ?? '') !== '' && msgId !== '') {
                const kws = (ar.keywords ?? []).map((k) => String(k).trim()).filter(Boolean);
                const kinds = (ar.kinds ?? []).map(String);
                const textLower = String(msg.content ?? '').toLowerCase();
                const hitKw = kws.find((k) => textLower.includes(k.toLowerCase()));
                const hitKind = kinds.includes(inKind);
                if (hitKw !== undefined || hitKind) {
                    const gid = String(msg.groupOpenid ?? '');
                    const ga = manager.groupAdmin;
                    const dry = ar.dryRun === true;
                    logger.info(`auto-recall hit: gid=…${gid.slice(-4)} kind=${inKind} kw=${hitKw ?? '-'} dry=${dry} mode=${ar.mode ?? 'keep'}`);
                    if (!dry && ga && gid) {
                        void ga.recallMessage(gid, msgId, 'group').catch(() => undefined);
                        const secs = Math.max(0, Math.round(Number(ar.muteSeconds) || 0));
                        const sid = String(msg.senderId ?? '');
                        if (secs > 0 && /^[0-9A-Za-z]{32}$/u.test(sid)) {
                            const pad = (n) => String(n).padStart(2, '0');
                            const ex = new Date(Date.now() + secs * 1000);
                            const rfc = `${ex.getFullYear()}-${pad(ex.getMonth() + 1)}-${pad(ex.getDate())}T${pad(ex.getHours())}:${pad(ex.getMinutes())}:${pad(ex.getSeconds())}+08:00`;
                            void ga.setMemberMute(gid, sid, rfc).catch(() => undefined);
                        }
                    }
                    if ((ar.mode ?? 'keep') === 'drop')
                        autoDropped = true;
                }
            }
        }
        catch (err) {
            logger.warn(`auto-recall error: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (autoDropped) {
            logger.debug('auto-recall drop: 该消息不进 agent（扩展已执行完）');
            return;
        }
        // QQ 远程审批: /approve|/deny CODE 最先拦截(消费后不再进 agent/普通聊天)
        if (approvalController) {
            const scope = msg.kind === 'group' ? 'group' : 'c2c';
            const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
            try {
                const consumed = await approvalController.handleInbound(msg, {
                    scope, targetId: peerId, msgId: msg.messageId,
                });
                if (consumed)
                    return;
            }
            catch (err) {
                logger.warn(`approval inbound error: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        // QQ 远程提问的**文字兜底**(2026-09-11 主人定): 有待答提问时, 发起者发来的文字也算回答 ——
        // 字母/序号/选项原文 → 选中选项(支持多选); 其它文字 → 作为自由回答(custom)透传给 AI。
        // 没有待答提问时该方法立即返回 false, 零副作用(消息照常进 agent)。
        if (questionController) {
            const qScope = msg.kind === 'group' ? 'group' : 'c2c';
            const qPeerId = qScope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
            try {
                const consumed = await questionController.handleInbound(msg, {
                    scope: qScope, targetId: qPeerId, msgId: msg.messageId,
                });
                if (consumed)
                    return;
            }
            catch (err) {
                logger.warn(`question inbound error: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (config.debug) {
            logger.debug(`← message (post-middleware): kind=${String(msg?.kind ?? '')} messageId=${String(msg?.messageId ?? '').slice(0, 8)} contentLen=${String(msg?.content ?? '').length} attachments=${Array.isArray(msg?.attachments) ? msg.attachments.length : 0}`);
        }
        await handleInbound(msg, manager, config, logger, mCtx.state);
    });
    // ── 出站：dsh session/event → QQ 消息 ──
    // 获取 tools 服务（工具结果结构化展示，参考 dsh-TUI presentResult），可选
    let toolsRegistry;
    try {
        toolsRegistry = ctx.get('tools');
    }
    catch {
        toolsRegistry = undefined;
    }
    // 发送适配器：将 QQBot 实例适配为 QQBotSender（openStream 参数形态不同）
    // 记录 bot 发给每个 peer 的最近消息历史，供 agent [RECALL(:N)] 按序号撤回自身消息。
    const HISTORY_LIMIT = 10;
    const sentByPeer = new Map();
    const keyOf = (t) => `${t.scope}:${t.targetId}`;
    const pushSent = (target, id, text, kind) => {
        if (!id)
            return;
        // 本实例自己的出站 messageId：入站回声只按它精确过滤（不能把所有 bot 都当自己）。
        rememberOwnMessage(id, undefined, String(config.appId ?? ''));
        const replyId = target.msgId || target[originalMessage];
        if (text && !String(text).includes('本轮异常结束') && config.catchup?.enabled !== false) {
            // Only the exact outbound turn may collect this receipt.
            if (target[receiptForBatch]) target[receiptForBatch](id);
            else if (replyId) confirmReply({dataRoot:dataRootOf(config),appId:config.appId,scope:target.scope,
                peerId:target.targetId,id:replyId,mergedIds:target[mergedMessages],logger});
        }
        const k = keyOf(target);
        let arr = sentByPeer.get(k);
        if (!arr) {
            arr = [];
            sentByPeer.set(k, arr);
        }
        arr.unshift({ target, id }); // 最新在前
        if (arr.length > HISTORY_LIMIT)
            arr.length = HISTORY_LIMIT;
        // 2026-10-20 主人需求: 机器人自己发的消息也进 msg-recent 缓冲,
        // 这样「自动撤回/按关键词搜索消息」也能覆盖自己发的。
        try {
            const sc = String(target.scope ?? 'group') === 'c2c' ? 'c2c' : 'group';
            rememberSelf(sc, String(target.targetId ?? ''), { msgId: id, text, kind: kind ?? 'text' });
            appendMsgHistory(sc, String(target.targetId ?? ''), { id, s: 'self', n: '机器人', t: Date.now(), k: kind ?? 'text', x: text ?? '', me: true });
        }
        catch { /* 记不了不影响发送 */ }
    };
    const doRecall = async (target, index) => {
        const arr = sentByPeer.get(keyOf(target));
        if (!arr)
            return false;
        const item = arr[index - 1];
        if (!item)
            return false;
        try {
            await bot.recallMessage(item.target, item.id);
            arr.splice(index - 1, 1);
            if (!arr.length)
                sentByPeer.delete(keyOf(target));
            return true;
        }
        catch (err) {
            logger.error(`recall(${index}) failed: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    };
    // 出站富媒体降级判定: 内容无 markdown 语法(且无 @提及/qqbot 标签)→ 走纯文本通道(msg_type:0),
    // 避开 QQ 对 markdown 富媒体的严格频控(实测连发 5 条 markdown 后静默被拦)。
    const hasMarkdownSyntax = (text) => {
        const t = String(text || '');
        return (/<@[A-Za-z0-9]+>|<qqbot-at-user|<qqbot-at-everyone|<emoji:|<#/.test(t) ||
            t.includes('```') || t.includes('`') ||
            /(^|\n)\s*(#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)/.test(t) ||
            /\*\*[^*]+\*\*/.test(t) ||
            /\[([^\]\n]+)\]\(https?:[^)\n]+\)/.test(t) ||
            /~~[^~\n]+~~/.test(t));
    };
    // 主副机唯一发信闸门（所有正式 QQ 发送路径的咽喉）：
    // ha-state.json 不存在时按固定主服务器身份放行；存在且当前节点无权发信时立即拒绝，
    // 防止故障切换或网络分区期间双端同时发信。详见 dist/features/ha-authority.js。
    const haDataRoot = dataRootOf(config);
    const haNode = String(process.env.DSH_HA_NODE || config.haNode || 'pc').trim();
    const haGuard = (channel) => {
        try {
            assertCanSend({ dataRoot: haDataRoot, node: haNode, deployment: config.haDeployment, appId: config.appId });
        }
        catch (err) {
            logger.error(`[HA] ${channel} 发信被拒: ${err instanceof Error ? err.message : String(err)}`);
            diagWrite('ha-send-diag', `[${new Date().toISOString()}] deny channel=${channel} node=${haNode} ${err instanceof Error ? err.message : String(err)}`);
            throw err;
        }
    };
    const sender = {
        sendMarkdown: async (target, content) => {
            haGuard('sendMarkdown');
            // Protect direct tools and all fallback sends, including the original Markdown branch.
            content = reviewFinalCopy(content,{channel:'qq-sender',logger,dataRoot:dataRootOf(config)}).text;
            try {
                let rawText = String(content || '');
                // 2026-10-21: markdown 通道也要自动传本地图 ——
                //   扩展工具 send_md / 卡片 / sendText 都直接走这个 sender.sendMarkdown，
                //   绕过了 OutboundRouter.send() 里的那次重写，所以这里必须再来一次。
                if (rawText.indexOf('![') >= 0) {
                    try {
                        const ga = manager.groupAdmin;
                        if (ga)
                            rawText = await rewriteLocalMarkdownImages(rawText, { apiCall: ga.apiCall.bind(ga) });
                        // 2026-10-21（主人定）：markdown 卡片通道里，本地图没传成功就**不发送**这条（正文不受影响，正文走 send()）
                        {
                            const rw = lastMediaRewrite();
                            if (rw && Number(rw.failed || 0) > 0) {
                                throw new Error('图上传失败 ' + rw.failed + '/' + rw.matched + '，本条未发送');
                            }
                        }
                    }
                    catch { /* 失败保留原样 */ }
                }
                // 引用消息(2026-09-13 主人定): AI 写 [rf:短号] → 台账查表还原 msg_id, 出站带 message_reference 以"引用"形式发出
                const refId = target.referenceMessageId;
                if (refId) {
                    // 保留 target(含 msgId 被动回复)+ 加引用 —— SDK send(): body.msg_id 与 body.message_reference 并存,
                    // 2026-09-13 修: 之前用 tgtNoMsg 去 msgId 变纯主动, 主动消息易被 QQ 静默拦, 主人测试看不到引用
                    const hasMd = hasMarkdownSyntax(rawText);
                    const refBody = hasMd
                        ? { target, msgType: 2, markdown: { content: rawText }, messageReference: { message_id: refId } }
                        : { target, msgType: 0, content: rawText, messageReference: { message_id: refId } };
                    try {
                        const resp = (await bot.send(refBody));
                        pushSent(target, resp?.id, rawText);
                        return resp;
                    }
                    catch (refErr) {
                        logger.warn(`引用消息发送失败, 降级为普通发送: ${refErr instanceof Error ? refErr.message : String(refErr)}`);
                        // fallthrough: 去掉引用, 走原有发送路径
                    }
                }
                // 纯文本降级: 无 markdown 语法/@标签 → 直接纯文本通道, 省富媒体额度与频控
                if (!hasMarkdownSyntax(rawText)) {
                    const respT = (await bot.sendText(target, rawText));
                    pushSent(target, respT?.id, rawText);
                    return respT;
                }
                const resp = (await bot.sendMarkdown(target, content));
                pushSent(target, resp?.id, rawText);
                return resp;
            }
            catch (err) {
                const firstErr = err instanceof Error ? err.message : String(err);
                // 出站失败落盘（2026-10-08 加）：以后"某个会话发不出消息"能直接查这条日志，不用靠猜。
                diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] sendMarkdown 失败: scope=${target.scope} target=${String(target.targetId ?? '').slice(0, 12)}… msgId=${target.msgId ? `…${String(target.msgId).slice(-8)}` : '(无)'} err=${firstErr}`);
                // ── ① 被动回复(msgId) 被拒 → **去掉 msgId 转主动重试一次** ──────────────────
                //   ⚠️ 2026-10-08 修（主人实测：崩溃重启后"那个会话再也发不出消息，得新开会话才行"）：
                //     passive 模式下**所有**出站都带 msgId（见 outbound.ts 的 effectiveTarget），
                //     msgId 一旦失效（过期 / 被动回复配额用尽 / 崩溃重启残留的陈旧 id），
                //     原来这里**直接 throw** ⇒ outbound 只记一行日志 ⇒ 消息静默丢失 ⇒ 整个会话像哑了。
                //     转主动只多花一点主动额度，远好过彻底发不出去；成败都落盘，便于事后溯源。
                if (target.msgId) {
                    try {
                        const act = { scope: target.scope, targetId: target.targetId };
                        const r0 = (await bot.sendMarkdown(act, content));
                        pushSent(target, r0?.id, content);
                        logger.warn(`被动回复被拒(msgId 失效) → 已去掉 msgId 转主动发送成功: ${firstErr}`);
                        diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] 已降级为主动发送成功 target=${String(target.targetId ?? '').slice(0, 12)}…`);
                        return r0;
                    }
                    catch (errA) {
                        const secondErr = errA instanceof Error ? errA.message : String(errA);
                        logger.error(`被动回复被拒且转主动也失败: 被动轮=${firstErr} / 主动轮=${secondErr}`);
                        diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] 转主动仍失败 target=${String(target.targetId ?? '').slice(0, 12)}… err=${secondErr}`);
                        throw errA;
                    }
                }
                // ── ② 纯主动(无 msgId) → 原有降级链: markdown → 纯文本 → c2c is_wakeup ──
                {
                    // ⚠️ 清洗仅针对 markdown 语法字符; QQ at 标签必须原样保留——
                    // 实测(2026-09-06): 高亮 @ 用 `<@openid>`(无斜杠)或 `<qqbot-at-user id="openid" />`;
                    // 剥掉 '>' 会把标签弄残 → QQ 不渲染。这里先把两类 at 标签暂存, 清洗完再恢复。
                    const plain = String(content || '')
                        .replace(/<qqbot-at-user\s+id="([A-Za-z0-9]+)"\s*\/>/g, '\u0001ATQ:$1\u0001')
                        .replace(/<@([A-Za-z0-9]+)>/g, '\u0001ATA:$1\u0001')
                        .replace(/[#*`_~>]/g, '')
                        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
                        .replace(/\u0001ATQ:([A-Za-z0-9]+)\u0001/g, '<qqbot-at-user id="$1" />')
                        .replace(/\u0001ATA:([A-Za-z0-9]+)\u0001/g, '<@$1>')
                        .trim();
                    if (plain) {
                        try {
                            const r2 = (await bot.sendText(target, plain));
                            pushSent(target, r2?.id, plain);
                            logger.warn(`主动推送 markdown 被拒, 已降级纯文本发送: ${firstErr}`);
                            return r2;
                        }
                        catch (err2) {
                            if (target.scope === 'c2c') {
                                try {
                                    const r3 = (await bot.sendWakeup(target, plain));
                                    pushSent(target, r3?.id, plain);
                                    logger.warn(`主动纯文本被拒, 已降级 is_wakeup 召回通道: ${err2 instanceof Error ? err2.message : String(err2)}`);
                                    return r3;
                                }
                                catch (err3) {
                                    logger.error(`主动推送三通道全拒: md=${firstErr} / text=${err2 instanceof Error ? err2.message : String(err2)} / wakeup=${err3 instanceof Error ? err3.message : String(err3)}`);
                                    throw err3;
                                }
                            }
                            logger.error(`主动推送两通道被拒: md=${firstErr} / text=${err2 instanceof Error ? err2.message : String(err2)}`);
                            throw err2;
                        }
                    }
                }
                throw err;
            }
        },
        sendMarkdownWithKeyboard: async (target, content, keyboard) => {
            haGuard('sendMarkdownWithKeyboard');
            content = reviewFinalCopy(content,{channel:'qq-card',logger,dataRoot:dataRootOf(config)}).text;
            // 卡片按钮(审批/提问): bot.send 显式 msg_type=2 + keyboard。
            // 失败直接抛(不静默降级)——由调用方决定文本兜底, 避免"卡片+文本码"双发。
            const resp = (await bot.send({ target, msgType: 2, markdown: { content }, keyboard: keyboard }));
            pushSent(target, resp?.id);
            return resp;
        },
        openStream: (target) => {
            haGuard('openStream');
            return bot.openStream({
                target: {
                    scope: target.scope,
                    targetId: target.targetId,
                    msgId: target.msgId,
                },
            });
        },
        sendMedia: async (target, kind, source) => {
            haGuard('sendMedia');
            // ── P0-4 本地媒体路径闸门：任意绝对路径 → 只允许项目内媒体/表情包目录 ──
            if (source?.localPath) source = { ...source, localPath: assertMediaPath(source.localPath, config) };
            // ── 私密媒体闸门（2026-12-17）：.qqbot/private 下只允许私聊发给主人/特别关心的人 ──
            if (source?.localPath) assertPrivateMediaTarget(source.localPath, target, config);
            // ── P1 表情包闸门(唯一咽喉, [MEDIA]标记 与 send_media 工具都汇于此) ──
            // 只对"库内图片的主动发送"生效; URL/非库路径/语音视频文件放行。
            let gateHit = false;
            if (kind === 'image' && source.localPath) {
                const groupId = target.scope === 'group' ? target.targetId : undefined;
                const verdict = stickerGate.checkMedia({ groupId, kind, localPath: source.localPath });
                if (!verdict.allowed) {
                    throw new StickerGateDenied(verdict.reason ?? '被闸门拦截');
                }
                gateHit = verdict.isSticker && !!groupId;
            }
            const srcOpt = source.url
                ? { url: source.url }
                : source.localPath
                    ? { localPath: source.localPath }
                    : {};
            const sendOnce = async (t) => {
                if (kind === 'image')
                    return await bot.sendImage(t, srcOpt);
                if (kind === 'video')
                    return await bot.sendVideo(t, srcOpt);
                if (kind === 'voice')
                    return await bot.sendVoice(t, srcOpt);
                return await bot.sendFile(t, srcOpt);
            };
            let usedTarget = target;
            let out;
            try {
                out = await sendOnce(target);
            }
            catch (err) {
                // 2026-12-17：长任务（高清出图/小剧场）画完时原被动 msgId 往往已经过期，
                // 原来 sendMedia 直接抛错 ⇒ 图白画。这里和 sendMarkdown 一样：去掉 msgId 主动重试一次。
                if (!target?.msgId)
                    throw err;
                const act = { ...target };
                for (const k of ['msgId', 'msg_id', 'messageId', 'referenceMessageId'])
                    delete act[k];
                logger.warn(`sendMedia 被动回复失败，去 msgId 转主动重试: ${err instanceof Error ? err.message : String(err)}`);
                out = await sendOnce(act);
                usedTarget = act;
            }
            const id = out?.message?.id;
            pushSent(usedTarget, id);
            // 发送成功后才记录(失败不占预算/去重); 库内图且群内才算表情包发送
            if (gateHit && id !== undefined && source.localPath) {
                try {
                    stickerGate.noteSent(usedTarget.scope === 'group' ? usedTarget.targetId : undefined, source.localPath);
                }
                catch { /* 记录失败不影响发送 */ }
            }
            return { id };
        },
        recallLast: (target) => doRecall(target, 1),
        recallByIndex: (target, index) => doRecall(target, index),
        // c2c 主动召回(官方 is_wakeup:true; 群聊调用会抛, 由调用方保证只用于 c2c)
        sendC2cWakeup: async (target, content) => {
            haGuard('sendC2cWakeup');
            const r = await bot.sendWakeup(target, content);
            pushSent(target, r?.id);
            return r;
        },
    };
    // 把发送能力注入 SessionManager，供 QQ 会话 provide qqChannel 服务给通道工具
    manager.installChannelSender(sender);
    // 全局桥: 通道工具 execute 的兜底解析(不依赖 setup/provide, 防重启后 setup 未跑)
    setChannelBridge({ manager, sender });
    // ── 群事件(M2 群组管理器 + P2.5): rawEvent 分发 ──
    //  · GROUP_JOIN_REQUEST / GROUP_MEMBER_ADD: intent GROUP_MEMBER_EVENT(1<<24), 需 watchJoinRequests 已扩 intents;
    //  · GROUP_ADD_ROBOT: intent GROUP_AND_C2C_EVENT(1<<25, SDK FULL_INTENTS 基础订阅即收)。
    // 同一 bot 仅一个群管理实例; 事件带 group_openid, 天然按群路由。
    bot.on('rawEvent', (rawCtx) => {
        const et = String(rawCtx?.eventType ?? '');
        if (/MESSAGE_DELETE|MSG_DELETE|RECALL/i.test(et)) {
            void Promise.resolve(handlePlatformRecall({ data: rawCtx?.data, config, dataRoot: dataRootOf(config), logger, manager })).catch((err) => {
                logger.warn(`[recall] 事件处理异常: ${err instanceof Error ? err.message : String(err)}`);
            });
            return;
        }
        if (et === 'GROUP_JOIN_REQUEST') {
            logger.info(`[group-join] rawEvent GROUP_JOIN_REQUEST 到达`);
            void handleGroupJoinRequestEvent(rawCtx.data, { sender, config, logger, manager }).catch((err) => {
                logger.error(`[group-join] 事件处理异常: ${err instanceof Error ? err.message : String(err)}`);
            });
            return;
        }
        if (et === 'GROUP_MEMBER_ADD') {
            logger.info(`[group-hub] rawEvent GROUP_MEMBER_ADD 到达`);
            void handleGroupMemberAddEvent(rawCtx.data, { config, logger, manager }).catch((err) => {
                logger.error(`[group-hub] member_add 处理异常: ${err instanceof Error ? err.message : String(err)}`);
            });
            return;
        }
        if (et === 'GROUP_ADD_ROBOT') {
            logger.info(`[group-hub] rawEvent GROUP_ADD_ROBOT 到达`);
            void handleGroupAddRobotEvent(rawCtx.data, { config, logger, manager }).catch((err) => {
                logger.error(`[group-hub] add_robot 处理异常: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
    });
    // ── QQ 远程审批: ACP 模式接入(专家考古实证, 见 qq-approval.ts 头注) ──
    // ①dispatch: ownership(只处理本 bot 的 agent)+ enableApprovals 闸门;
    // ②监听: 注册在插件 apply ctx, 用 {prepend:true} 插到链首(抢在宿主 GUI 转发器 dsh-api-remotes 之前)。
    approvalController = new QqApprovalController(manager, sender, logger, () => config.approvalTimeoutMs);
    // 注册进 ns 注册表(Web 审批浮层经 settings-host 同源路由读写); ns 取 settingsNs 与 index.ts 一致(myNs 见顶部)
    registerApprovalController(myNs, approvalController);
    registerSessionManager(myNs, manager);
    // ⚠️ 2026-09-11 多实例修复: dispatch 不再走模块级单例(会被多实例覆盖) —— 直接把本实例的
    //    处理逻辑作为 handler 传入 makeApprovalListener(闭包捕获本实例 manager/controller)。
    const myApprovalHandler = ((request, next) => {
        const diagA = (line) => { try {
            globalThis.qqApprovalDiag = (globalThis.qqApprovalDiag || []);
            globalThis.qqApprovalDiag.push('[' + new Date().toISOString() + '] ' + line);
        }
        catch { /* 忽略 */ } };
        diagA('dispatch enter enable=' + config.enableApprovals);
        if (!config.enableApprovals) {
            diagA('dispatch next: disabled');
            return next();
        }
        const reqAgent = request.agent;
        const rec = reqAgent ? manager.findByAgent(reqAgent) : undefined;
        diagA('dispatch find=' + (rec ? 'hit(' + rec.scope + ')' : 'miss'));
        if (!reqAgent || !rec)
            return next(); // 非本 bot agent → 放行给 GUI/ACP
        diagA('dispatch -> request()');
        return approvalController.request(request, next);
    });
    setApprovalDispatch(myNs, myApprovalHandler);
    // 挂到宿主根 ctx(与 Web GUI 审批转发器同层)并 prepend 插链首 —— 保证本 bot 的审批先被 QQ 通道接管
    // 2026-12-12 修（DSH Next 0.2.x / 新 cordis 实证）：
    //   新内核下 `ctx.root` 属于"需要 inject 才能取的服务" —— 直接读会抛
    //   `cannot get property "root" without inject`。旧代码在 bootstrap 主线上裸读，
    //   于是**整个网关启动失败**（日志：凭据热更新后启动网关失败 / 此后无 Bot ready）。
    //   这里退回当前 ctx 即可：审批监听仍然注册得上，最坏只是挂的层级浅一层。
    let approvalCtx = ctx;
    try {
        approvalCtx = (ctx.root || ctx);
    }
    catch { /* 未 inject root：退回当前 ctx */ }
    approvalCtx.on('approval/request', makeApprovalListener(myApprovalHandler), { prepend: true });
    // ── expose:'all' 的扩展工具：**启动即注册**（2026-10-10 主人定）────────────
    //  ⚠️ 之前它只挂在 agent/pre-step 上（那是"每个 QQ 会话每步"才触发）⇒
    //     QQ 不活跃时永远注册不上（主人原话："不能 qq 不活跃也注册吗" —— 对）。
    //  现在：插件启动就注册一次，并每 5 秒重试（最多 12 次，约 1 分钟）兜住"实例/扩展目录稍后才就绪"。
    //  用动态 import 避免与 channel-tools 的循环依赖；函数内部自己 `ctx.root ?? ctx`，幂等 + 节流。
    //  工具名 = `<name>__<人设id>`（分隔符只能是 [a-zA-Z0-9_-]，`@` 会被 LLM API 拒 —— 见 channel-tools 注释）。
    void (async () => {
        for (let i = 0; i < 12; i++) {
            try {
                const ct = await import('../channel-tools.js');
                ct.ensureExtToolsGlobal(ctx);
            }
            catch { /* 单次失败继续重试 */ }
            await new Promise((r) => setTimeout(r, 5000));
        }
    })();
    logger.info('[im-qqbot] expose:all 扩展工具：启动即注册（含重试）已启动');
    // ── 首次运行"见面礼"：把本包自带的扩展示例铺到用户的扩展目录（2026-10-10 主人定）──
    //   用户的工作目录里生成 `dshqqbot/` 之后，不用自己手动搬示例 ——
    //   插件启动就把 examples/ext-tools/*.mjs 补进 `{dataRoot}/.qqbot-extensions/tools/`。
    //   ⚠️ 只补不覆盖（用户改过的同名文件一律不动），失败静默，绝不影响启动。
    void (async () => {
        try {
            const es = await import('../features/extension-store.js');
            const n = es.seedExampleTools(dataRootOf(config), logger);
            if (n > 0)
                logger.info(`[im-qqbot] 已自动铺设 ${n} 个扩展示例`);
        }
        catch { /* 静默 */ }
    })();
    // ── 启动钩子（ext-hooks，第四套扩展；2026-10-12）────────────────────────────
    //   `{dataRoot}/.qqbot-extensions/hooks/*.mjs` 里的模块在**插件启动时自动跑一次**
    //   （不需要任何调用方触发）—— 用途：恢复上次没跑完的长期任务、注册监听、起定时器、预取数据。
    //
    //   ⚠️ 三条硬纪律（实现都在 features/ext-hooks.ts，这里只负责接线）：
    //     ① 单钩子独立 try/catch ⇒ 抛错绝不影响插件启动、也不影响其它钩子；
    //     ② 单钩子 30s 超时 ⇒ 异步钩子不会把启动拖死（超时只告警并放行）；
    //     ③ 目录缺失/为空完全安静 ⇒ 不报错、不打日志。
    //   放在 seedExampleTools 之后 ⇒ **首次安装当次启动**就能跑到刚铺进去的示例钩子（不用重启宿主）。
    //   与 seed 同为 fire-and-forget：不阻塞启动、永不抛出。
    void (async () => {
        try {
            const hooks = await import('../features/ext-hooks.js');
            const r = await hooks.runStartupHooks({ dataRoot: dataRootOf(config), logger, ctx, config });
            if (r.total > 0) {
                logger.info(`[im-qqbot] 启动钩子: ${r.total} 个（成功 ${r.ok} / 失败 ${r.failed} / 超时 ${r.timedOut}）`);
            }
        }
        catch (err) {
            // 引擎内部已经永不抛出；真走到这里说明连 import 都失败了 —— 仍只告警
            logger.warn?.(`[im-qqbot] 启动钩子装载异常(已忽略, 不影响插件启动): ${err instanceof Error ? err.message : String(err)}`);
        }
    })();
    logger.info(`[im-qqbot] QQ 远程审批接线就绪(${config.enableApprovals ? '已启用' : '默认关闭, Web 设置可热开'})`);
    // ── QQ 远程提问(按钮卡片版): ask_user_question → QQ 卡片按钮 ──
    // 宿主 user-questions/request 是 Agent 作用域 waterfall(同 approval), Web UI 答案器
    // 在宿主引导期注册 → 本监听同样 {prepend:true} 抢链首。enableQuestions 默认开(与审批独立开关)。
    const enableUserQuestions = config.enableUserQuestions !== false;
    questionController = new QqUserQuestionsController(manager, sender, logger, () => config.approvalTimeoutMs || 120000, 
    // 提问工作方式(现读/live 热更): 'async'=后台(默认, 卡片发出即返回, 不卡回合) / 'blocking'=旧行为
    () => (config.questionsMode === 'blocking' ? 'blocking' : 'async'), 
    // openid → 昵称：延迟求值（botplayController 在本段之后才创建）
    (target, openid) => {
        try {
            return botplayController?.memberName(target, openid) || '';
        }
        catch {
            return '';
        }
    });
    registerQuestionController(myNs, questionController);
    ctx.on('user-questions/request', (async (request, next) => {
        if (!enableUserQuestions)
            return next();
        const reqAgent = request.agent;
        if (!reqAgent || !manager.findByAgent(reqAgent))
            return next(); // 非本 bot agent → GUI 兜底
        try {
            return await questionController.request(request, next);
        }
        catch (err) {
            logger.warn(`[qq-questions] request 异常: ${err instanceof Error ? err.message : String(err)}`);
            return next();
        }
    }), { prepend: true });
    logger.info(`[im-qqbot] QQ 远程提问接线就绪(${enableUserQuestions ? '启用' : '关闭'})`);
    // ── botplay 互动事件装配器(2026-09-08, Phase1 MVP) ──
    // 事件配置真相源 = {dataRoot}/botplay-events.json (2026-09-10 M4.3 起, 控制器现读支持热更)。
    // ⚠️ 修复: 启动时把文件内容回填 config.botplayEvents —— 命令层/其他消费者仍读该字段,
    //    而 settings 层自迁移后已被清空(空数组), 若不回填会导致 /botplay 查不到任何事件。
    try {
        const seeded = readBotplayEvents(dataRootOf(config), () => (Array.isArray(config.botplayEvents) ? config.botplayEvents : []));
        if (Array.isArray(seeded) && seeded.length > 0) {
            config.botplayEvents = seeded;
            logger.info(`[im-qqbot] botplay 事件已从文件装载: ${seeded.length} 个`);
        }
    }
    catch (err) {
        logger.warn?.(`[im-qqbot] botplay 事件文件装载失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    // /botplay 命令 → triggerBotplay 模块级注册表 → 这里实现(带 sender/manager)发卡。
    botplayController = new BotplayController(manager, sender, logger, 
    // 事件配置从 {dataRoot}/.qqbot/botplay-events.json 现读(2026-09-10 M4.3 独立存储,
    // 自动迁移 settings 旧数据; 文件缺失回退 settings 现值)
    () => readBotplayEvents(dataRootOf(config), () => (Array.isArray(config.botplayEvents) ? config.botplayEvents : [])), () => (Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin.owners : []), () => stickerDataDir, 
    // 数据根(2026-10-05): botplay 自定义事件模块放 {dataRoot}/.qqbot-extensions/botplay/
    // ⚠️ 必须与事件文件同源(dataRootOf), 否则面板报的路径与实际加载的不是一处, 主人改错文件还找不到原因
    () => dataRootOf(config));
    registerBotplayController(myNs, botplayController);
    // ★ 内核句柄：把插件 ctx 交给 botplay（卡片 ctx.kernel / 与扩展工具·命令对齐）
    botplayController.setKernel(ctx);
    // 昵称兜底(2026-10-05 主人定: "兜底的时候用 api，其余的时候用台账"):
    //   台账/会话壳都查不到时, 后台调官方「获取群成员信息」接口拿 username。
    //   ⚠️ 该接口官方标注「内邀接入中」(11253=无权限) ⇒ 失败静默、只记一行日志。
    //   借 manager.groupAdmin(懒建; groupAdmin.enabled=false 时为 undefined ⇒ 自动跳过)。
    botplayController.setGroupAdminGetter(() => manager.groupAdmin);
    // 卡片(= .mjs 代码)需要"钥匙"而不是"被包好的能力": 直接把 appId/appSecret 给它,
    // 它就能自己换 access_token 调任意官方 API(查成员/发消息/上传媒体/禁言…)。
    botplayController.setCredentialsGetter(() => ({
        appId: String(config.appId ?? ''),
        appSecret: String(config.appSecret ?? ''),
    }));
    setBotplayTriggerImpl(myNs, (target, eventId, triggererId) => botplayController.trigger(target, eventId, triggererId));
    setBotplayCatalogImpl(myNs, (target, page) => botplayController.sendCatalog(target, page));
    // 预设切换卡片(2026-09-10): /preset 无参发按钮卡, 点击热切人格(仿 botplay 翻页)
    const presetSwitcher = new PresetSwitcherController(manager, sender, logger);
    setPresetCardImpl(myNs, (target, scope, peerId, page) => presetSwitcher.sendCard(target, scope, peerId, page ?? 0));
    // 指令型按钮(Phase2): 点击后执行斜杠命令(不经 AI)。复用 buildCommandList 的 handler,
    // 模拟一个最小命令 ctx(command 名称/空参 + 消息壳), 返回 handler 结果文本。
    // 指令型按钮(Phase2): 点击后执行斜杠命令(不经 AI)。复用 buildCommandList 的 handler,
    // 模拟一个最小命令 ctx(command 名称/空参 + 消息壳), 返回 handler 结果文本。
    // ⚠️ 2026-09-10: 抽成具名函数 —— botplay 卡片(bp:) 与「📝 卡片」编辑器发的自定义卡(bpk:)
    //    共用同一条命令执行链路(见 features/card-callback.ts)。
    // ⚠️ 2026-10-08 修：`senderId` 原为**写死空串** ⇒ 指令型按钮执行时拿不到"谁点的"
    //    （签到、按人统计这类场景全部做不了）。交互事件里本来就有点击者 openid
    //    （`group_member_openid` / `user_openid`），这里补成可选第三参 `actorOpenid`。
    const runButtonCommand = async (cmdName, target, actorOpenid) => {
        const cmdList = buildCommandList({ manager, config });
        const cmd = cmdList.find((c) => (Array.isArray(c.name) ? c.name : [c.name]).map(String).includes(cmdName));
        if (!cmd)
            return `未知指令「${cmdName}」(指令型按钮可用的: ${cmdList.filter((c) => !c.hidden).map((c) => (Array.isArray(c.name) ? c.name[0] : c.name)).join(', ')})`;
        const fakeCtx = {
            message: { kind: target.scope === 'group' ? 'group' : 'c2c', senderId: String(actorOpenid ?? ''), groupOpenid: target.scope === 'group' ? target.targetId : undefined },
            replyTarget: target,
            command: { name: cmdName, args: [], raw: '' },
            // 2026-10-25 兼容别名：与 middleware-setup 保持一致（按钮触发的命令没有参数）
            args: '',
            rawArgs: '',
            // 部分命令(如 /bot-help)直接经 cmdCtx.bot.sendMarkdown 分段发消息 → 桥到真实 sender
            bot: { sendMarkdown: async (t, c) => sender.sendMarkdown(t || target, c) },
        };
        const result = await cmd.handler(fakeCtx);
        if (typeof result === 'string')
            return result;
        if (result && typeof result === 'object') {
            const r = result;
            if (r.kind === 'text' && r.content)
                return r.content;
        }
        return '';
    };
    botplayController.setCommandExecutor(runButtonCommand);
    // 自定义卡片按钮回调(2026-09-10 主人要求: 卡片按钮支持「回文本 / 跳链接 / 执行命令」)。
    // 「📝 卡片」编辑器发的卡是裸卡、没有 botplay 事件挂靠 → 由本控制器兜底处理点击
    // (host 发卡时把按钮动作写进 {dataRoot}/.qqbot/card-callbacks.json, data 前缀 bpk:)。
    cardCallbackController = createCardCallbackController({
        dataRoot: dataRootOf(config),
        sendText: async (target, text) => { await sender.sendMarkdown(target || target, text); },
        commandExecutor: (cmdName, target, actorOpenid) => runButtonCommand(cmdName, target, actorOpenid),
        logger,
    });
    // ── 扩展工具按钮回调（2026-10-08 新增）──────────────────────────────
    //   让 `{dataRoot}/.qqbot-extensions/tools/*.mjs` 发出的
    //   `ext:<工具名>:<卡id>:<按钮id>` 回调按钮，能被派发给该工具的 `onInteraction(ctx, info)`
    //   （卡片注册表 features/ext-tool-cards.ts；工具契约 extension-store.ts 的 ExtensionToolDef）。
    //   ctx 用 makeExtCaps **现场组装** —— 保证"点按钮时拿到的能力"与"run() 时拿到的能力"同一套。
    extToolInteractionController = createExtToolInteractionController({
        dataRoot: dataRootOf(config),
        logger,
        makeCtx: ({ toolName, replyTarget, actor, scope, peerId, clickedBefore }) => {
            const owners = Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin.owners.map(String) : [];
            const caps = makeExtCaps({
                dataRoot: dataRootOf(config),
                logger,
                appId: String(config.appId ?? ''),
                appSecret: String(config.appSecret ?? ''),
                sender: sender,
                replyTarget,
                scope,
                peerId,
                actorOpenid: actor.openid,
                selfName: toolName,
                owners,
                kind: 'tools',
                // ⚠️ 2026-10-08 补（主人实测：回执说"已通知 AI"，AI 那边什么都没收到）：
                //   caps.appendWake 靠 **该会话的 agent.followup** 才能唤醒；漏传时它会静默 return false
                //   （fail-soft 恰好把失败吞掉）⇒ 症状就是"嘴上说通知了、上下文里啥也没有"。
                //   与 channel-tools 里给扩展工具 run() 的 env 保持一致（那边本来就传了 agent）。
                agent: (manager.findByPeer(scope === 'group' ? 'group' : 'c2c', peerId)?.agent ?? undefined),
            });
            // 点击者身份（与 botplay 同口径：owners 白名单判 isOwner）
            // name 暂留空（事件里只有 openid）；需要昵称的模块可自行查群成员台账
            caps['performer'] = { openid: actor.openid, name: '', isOwner: !!actor.openid && owners.includes(actor.openid) };
            caps['clickedBefore'] = clickedBefore; // 内存态提示；权威判重请用 caps.store 落盘
            return caps;
        },
        sendReceipt: async (target, text) => {
            try {
                await sender.sendMarkdown(target || target, text);
            }
            catch { /* ignore */ }
        },
    });
    logger.info('[im-qqbot] botplay 互动事件接线就绪(/botplay 触发发卡, dock🎮装配, 保存即热更; 指令型按钮已接命令层)');
    // ── 按钮回调(INTERACTION_CREATE, type=11): 审批/提问卡片共用分发 ──
    // SDK 事件: bot.on('interaction', (ctx, event) => …); 需 PUT /interactions/{id} 回应防 loading。
    if (typeof bot.on === 'function') {
        bot.on('interaction', (async (ctx, event) => {
            const ev = event;
            // 诊断落盘(排查按钮回调是否到达; ~/.dsh/botplay-diag.log)
            try {
                const line = `[${new Date().toISOString()}] interaction id=${ev?.id ?? '?'} type=${ev?.data?.type ?? '?'} btn=${ev?.data?.resolved?.button_data ?? '(none)'} group_member=${event.group_member_openid ?? ''} user=${event.user_openid ?? ''}`;
                diagWrite('botplay-diag', line);
            }
            catch { /* 诊断失败忽略 */ }
            if (ev?.data?.type !== 11)
                return; // 只处理消息按钮回调
            const target = replyTargetOfInteraction(ev, ctx, manager);
            let consumed = false;
            try {
                if (presetSwitcher) {
                    const scope = target.scope === 'group' ? 'group' : 'c2c';
                    consumed = await presetSwitcher.handleInteraction(ev, target, scope, target.targetId);
                }
                if (!consumed && approvalController)
                    consumed = await approvalController.handleInteraction(ev, target);
                if (!consumed && questionController)
                    consumed = await questionController.handleInteraction(ev, target);
                if (!consumed && botplayController)
                    consumed = await botplayController.handleInteraction(ev, target);
                // 扩展工具按钮(2026-10-08): data=ext:<工具名>:<卡id>:<按钮id> → 派发给该工具的 onInteraction
                if (!consumed && extToolInteractionController)
                    consumed = await extToolInteractionController.handleInteraction(ev, target);
                // 自定义卡片(📝 卡片编辑器发的裸卡, data=bpk:<cardId>:<btnId>)兜底:
                // 查 {dataRoot}/.qqbot/card-callbacks.json → 回文本 / 执行命令 / 跳转提示
                if (!consumed && cardCallbackController)
                    consumed = await cardCallbackController.handleInteraction(ev, target);
            }
            catch (err) {
                logger.warn(`[qq-interaction] 处理异常: ${err instanceof Error ? err.message : String(err)}`);
            }
            // 回应 loading(无论是否消费都要 ack; 防客户端一直转圈)
            try {
                await bot.acknowledgeInteraction(ev.id ?? '');
            }
            catch { /* ack 失败不致命 */ }
        }));
        logger.info('[im-qqbot] interaction(按钮回调)分发就绪');
    }
    const outboundHandler = createOutboundHandler(manager, sender, config, logger, toolsRegistry);
    ctx
        .on('session/event', outboundHandler);
    // ── 出站流式：agent/assistant-stream（瞬态帧，不落 session log） ──
    //   2026-10-20 对齐上游 c8b9158：老的 durable `assistant/chunk` 宿主早就不发了，
    //   只监听它 = 流式永远收不到帧。该事件按 agent 作用域派发，根作用域必须 { global: true }。
    ctx.on('agent/assistant-stream', (payload) => {
        const parsed = parseStreamFrame(payload);
        if (parsed !== undefined)
            outboundHandler.routeStreamFrame(parsed.agentId, parsed.delta);
    }, { global: true });
    bot.on('error', (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const kind = connectionErrorKind(msg);
        logger.error(`bot error: ${msg}`);
        botConnOnline = false;
        setBotOnline(myNs, false);
        writeBotStatus(dataRootOf(config), false, kind === 'whitelist' ? 'ip-whitelist' : 'bot-error', msg);
        qqStartupLog(dataRootOf(config), `BOT ERROR kind=${kind} msg=${msg}`);
        // 「源IP不在白名单」可以运行期自愈：IP 换了就自动改白名单再重连，
        // 否则 SDK 会每 60 秒撞一次同样的错、永远连不上（2026-12-01 主人实测一整晚都这样）。
        if (kind === 'whitelist') void selfHeal('whitelist');
    });
    bot.on('resumed', () => {
        retryStep = 0;
        botConnOnline = true;
        setBotOnline(myNs, true);
        writeBotStatus(dataRootOf(config), true, 'resumed');
        qqStartupLog(dataRootOf(config), 'RESUMED（连接恢复）');
    });
    bot.on('ready', () => {
        retryStep = 0;
        botConnOnline = true;
        setBotOnline(myNs, true);
        writeBotStatus(dataRootOf(config), true, 'ready');
        qqStartupLog(dataRootOf(config), `READY appId=${maskLogId(config.appId)}`);
        console.log(`[im-qqbot] Bot ready! appId=${maskLogId(config.appId)}`);
    });
    // ── 生命周期 ──
    let stopScheduler;
    let stopJoinPoll;
    let catchupTimer;
    let catchupKick;
    // 会话自设定时任务(schedule-store 系, schedule_timer 工具创建)
    let scheduleTicker;
    const scheduleInFlight = new Set();
    const scheduleMissed = new Map();
    // ── 连接自愈状态（说明见文件头部 conn-recover 2026-12-01）──
    const connDataRoot = dataRootOf(config);
    let botConnOnline = false;
    let gatewayHeartbeatTimer;
    const writeGatewayHeartbeat = () => {
        try {
            const dir = join(connDataRoot, '.qqbot');
            try { qqMkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
            const target = join(dir, 'gateway-heartbeat.json');
            const tmp = `${target}.${process.pid}.tmp`;
            qqWriteFileSync(tmp, JSON.stringify({
                online: botConnOnline && !botStopped, stopping: botStopped, at: new Date().toISOString(), pid: process.pid,
                instance: myNs, appId: String(config.appId ?? ''), queue: heartbeatLoad(),
            }), 'utf8');
            qqRenameSync(tmp, target);
        } catch { /* 心跳写失败不影响网关 */ }
    };
    let botStopped = false;
    let botStarting = false;
    let retryTimer;
    let retryStep = 0;
    let healBusy = false;
    let ipWatchTimer;
    let requestTimer;
    const RETRY_DELAYS = [5000, 15000, 60000, 180000, 300000];
    const scheduleRetry = (delayMs, why) => {
        if (botStopped)
            return;
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => { void startBotWithRecovery('retry(' + why + ')'); }, delayMs);
        if (retryTimer.unref)
            retryTimer.unref();
        qqStartupLog(connDataRoot, `计划 ${Math.round(delayMs / 1000)}s 后重连（${why}）`);
    };
    let resumedQueues = false;
    const startBotWithRecovery = async (why) => {
        if (botStopped || botStarting)
            return;
        botStarting = true;
        qqStartupLog(connDataRoot, `START (${why}) appId=${maskLogId(config.appId)}`);
        try {
            await bot.start();
            botStarting = false;
            if (!resumedQueues) {
                resumedQueues = true;
                try {
                    const { resumePersistedQueues } = await import('../features/queued-followup.js');
                    const result = await resumePersistedQueues({ dataRoot: dataRootOf(config), appId: config.appId, manager, logger });
                    if (result.restored || result.pendingReview)
                        logger.info(`[queued-followup] 启动队列恢复 restored=${result.restored} pendingReview=${result.pendingReview}`);
                }
                catch (err) {
                    resumedQueues = false;
                    logger.warn(`[queued-followup] 启动队列恢复失败: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        catch (err) {
            botStarting = false;
            if (botStopped)
                return;
            const msg = err instanceof Error ? err.message : String(err);
            const kind = connectionErrorKind(msg);
            const statusWhy = kind === 'whitelist' ? 'ip-whitelist' : kind === 'credential' ? 'credential-invalid' : 'start-failed';
            logger.error(`Bot start failed(${kind}): ${msg}`);
            qqStartupLog(connDataRoot, `START FAILED kind=${kind} msg=${msg}\n${err instanceof Error && err.stack ? err.stack : ''}`);
            writeBotStatus(connDataRoot, false, statusWhy, msg);
            botConnOnline = false;
            setBotOnline(myNs, false);
            if (kind === 'whitelist')
                void selfHeal('whitelist');
            if (kind === 'credential') {
                // 凭据错着重试再快也没用；但面板里可能刚被改好 —— 5 分钟再看一眼
                scheduleRetry(300000, 'credential');
                return;
            }
            const delay = RETRY_DELAYS[Math.min(retryStep, RETRY_DELAYS.length - 1)];
            retryStep += 1;
            scheduleRetry(delay, kind);
        }
    };
    const forceReconnect = async (why) => {
        if (botStopped)
            return;
        try {
            bot.stop();
        }
        catch { /* ignore */ }
        // 等 SDK 释放连接再起（stop 是同步释放，但旧 start() 的 promise 结算需要一拍）
        await new Promise((r) => setTimeout(r, 1500));
        if (botStopped || botStarting)
            return;
        await startBotWithRecovery(why);
    };
    const selfHeal = async (kind) => {
        if (botStopped || healBusy)
            return;
        healBusy = true;
        try {
            if (kind === 'whitelist') {
                // 2026-12-03：旧 qq-whitelist.py 走的是已下线的 /qqbot/dashboard/（302 回首页，
                // 永远 rc=20）。换成 qq-ip-sync.py：先探 gateway，通了就什么都不做；
                // 不通才开控制台（新地址 manage/<appId>?sec=dev-settings）加 IP，再复核。
                qqStartupLog(connDataRoot, '检测到 IP 白名单问题 -> 运行 scripts/qq-ip-sync.py --sync');
                const r = await runPyScript('qq-ip-sync.py', ['--sync'], 420000);
                qqStartupLog(connDataRoot, `白名单自愈 rc=${r.code} ${String(r.out || '').replace(/\s+/g, ' ').slice(-400)}`);
                if (r.code === 0) {
                    retryStep = 0;
                    await forceReconnect('whitelist-fixed');
                }
                else if (r.code === 3) {
                    // 控制台要登录（一次即可）；别每 5 分钟刷一次浏览器
                    scheduleRetry(900000, 'whitelist-need-manual');
                }
                else {
                    scheduleRetry(300000, 'whitelist-sync-failed');
                }
            }
        }
        finally {
            healBusy = false;
        }
    };
    /** 每 30 分钟比对「当前出口 IP」和「已确认写进白名单的 IP」，变了就先修再连 */
    const checkIpDrift = async () => {
        if (botStopped || healBusy)
            return;
        const r = await runPyScript('qq-ip-sync.py', ['--print-ip'], 30000);
        const ip = String(r.out || '').split(/\r?\n/).map((x) => x.trim()).filter((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x)).pop() || '';
        if (!ip) {
            qqStartupLog(connDataRoot, `出口 IP 探测失败 rc=${r.code} ${String(r.out || '').slice(0, 120)}`);
            return;
        }
        let applied = '';
        try {
            applied = qqReadFileSync(join(QQBOT_SCRIPTS_ROOT, 'data', 'net', 'whitelist-applied.txt'), 'utf8').trim();
        }
        catch { applied = ''; }
        if (applied && applied !== ip) {
            qqStartupLog(connDataRoot, `出口 IP 变化 ${applied} -> ${ip}，自动更新白名单`);
            await selfHeal('whitelist');
        }
    };
    let botplaySweeper;
    const startGatewayTasks = () => {
        // 启动即自检（2026-12-03）：宽带重播后出口 IP 会变，先静默跑一次白名单自愈，
        // 免得第一条消息就撞「源IP不在白名单」再退避重试。通了就是两次 HTTP，几乎无感。
        void (async () => {
            try {
                const r = await runPyScript('qq-ip-sync.py', ['--sync'], 420000);
                if (r.code !== 0)
                    qqStartupLog(connDataRoot, `启动自检：白名单自愈 rc=${r.code} ${String(r.out || '').replace(/\s+/g, ' ').slice(-300)}`);
            }
            catch { /* 自检失败不影响正常启动流程 */ }
        })();
        void startBotWithRecovery('boot');
        // 实时心跳证据（5s）：bot-status.json 只在 ready/resumed/error 事件时写，
        // 长时间在线时其时间戳会变旧。心跳独立落盘，供主副机状态判定与设置页区分
        // 「实时心跳在线」与「历史事件在线」，不把 ready 当成永久在线凭证。
        gatewayHeartbeatTimer = hostInterval(ctx, writeGatewayHeartbeat, 5000);
        writeGatewayHeartbeat();
        // 面板「立即重连 / 修白名单后重连」：settings-host 只写一个请求文件，这里消费
        requestTimer = hostInterval(ctx, () => {
            const f = join(connDataRoot, '.qqbot', 'reconnect-request.json');
            try {
                if (!qqExistsSync(f))
                    return;
                qqUnlinkSync(f);
            }
            catch { return; }
            qqStartupLog(connDataRoot, '收到面板「立即重连」请求');
            retryStep = 0;
            void forceReconnect('panel-request');
        }, 5000);
        // 校园网出口 IP 会漂 —— 30 分钟核一次，别等断了 60 秒一轮才发现
        ipWatchTimer = hostInterval(ctx, () => { void checkIpDrift(); }, 30 * 60 * 1000);
        // M3 定时唤醒调度器(与 bot 同生命周期; 任务到点 followup → 回复经出站链路主动推送)
        stopScheduler = startScheduler(manager, config, logger);
        // 2026-11-18（v0.1.7）：profile 依赖自检 —— 老用户升级后如果 profile 里还是
        // "file:<仓库根>" 这种绝对盘符写法，pnpm 会把它当相对路径拼到 profile 目录下、
        // 直接 ENOENT → dshmarket 基线立不起来 → 整机进安全模式（2026-11-13 事故一）。
        // 这里只在运行期【检测 + 记日志 + 落标记】，不擅自改 profile（改配置会让市场重装，
        // 正在跑的实例更危险）；真正的修复交给 scripts/dsh-profile-links.mjs。
        void (async () => {
            try {
                const { readFileSync: _rf, writeFileSync: _wf, existsSync: _ex } = await import('node:fs');
                const { join: _join } = await import('node:path');
                const home = process.env.APPDATA || '';
                if (!home) return;
                // 2026-12-01：0.14 起活动 profile 可能是 desktop（web 仍在），这里扫全部 profile
                const fsMod = await import('node:fs');
                const base = _join(home, 'dsh-desktop', 'harness', 'profiles');
                if (!_ex(base)) return;
                let names = [];
                try { names = fsMod.readdirSync(base).filter((n) => !n.startsWith('.')); } catch { return; }
                let bad = [];
                let firstProf = '';
                for (const name of names) {
                    const prof = _join(base, name, 'package.json');
                    if (!_ex(prof)) continue;
                    let man;
                    try { man = JSON.parse(_rf(prof, 'utf8')); } catch { continue; }
                    const deps = { ...(man.dependencies || {}), ...(man.devDependencies || {}) };
                    const rows = Object.entries(deps).filter(([, v]) => typeof v === 'string' && /^file:[A-Za-z]:[\/]/.test(v));
                    if (rows.length) { bad = bad.concat(rows); if (!firstProf) firstProf = prof; }
                }
                if (!bad.length) return;
                logger.warn(`[profile] 检测到 ${bad.length} 个绝对盘符 file: 依赖（升级后可能进安全模式）：${bad.map(([k]) => k).join(',')}`);
                logger.warn('[profile] 修复：node scripts/dsh-profile-links.mjs（详见 docs/运维-DSH安全模式与profile依赖.md）');
                try {
                    const dir = _join(dataRootOf(config), '.qqbot');
                    const mark = _join(dir, 'profile-fix-needed.json');
                    _wf(mark, JSON.stringify({ at: Date.now(), profile: firstProf, bad: bad.map(([k, v]) => ({ name: k, spec: v })) }, null, 2));
                } catch { }
            } catch (e) {
                logger.warn(`[profile] 依赖自检失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
            }
        })();
        // 积压消息补回(2026-11-13): 重启/掉线期间没人回的消息，合成一条注入会话让 agent 自己接话。
        // 只处理 QQ 的 c2c:/group: scope；微信/小天才由各自插件负责。全流程 fail-soft。
        // 每两分钟巡检。补答不能绕过当前访问策略或被动回复限制。
        let _catchupBusy = false;
        const runQqCatchup = async () => {
            if (_catchupBusy) return;
            _catchupBusy = true;
            try {
                const { catchupUnrepliedMessages } = await import('../features/catchup.js');
                await catchupUnrepliedMessages({
                    dataRoot: dataRootOf(config),
                    appId: config.appId,
                    enabled: catchupEnabled(config),
                    stopped: () => botStopped || !catchupEnabled(config),
                    legacyPrivate: config.catchup?.legacyPrivate === true,
                    allowed: (kind, peer) => {
                        const mode = config.access?.[kind+'Mode'] ?? 'care';
                        if (mode === 'open') return true;
                        if (mode !== 'allowlist' && mode !== 'care') return false;
                        const rule = accessScopeOf(kind, mode, config.access?.[kind+'Allow'] ?? [], dataRootOf(config), [], config);
                        return rule.allow.some(v => typeof v === 'function'
                            ? v({message:{senderId:peer,groupOpenid:peer}}) : v === peer || v === '*');
                    },
                    manager,
                    logger,
                    maxAgeMs: Number(config?.catchup?.maxAgeHours || 24) * 3600_000,
                });
            } catch (e) {
                logger.warn(`[catchup] 积压补回失败（忽略）: ${e instanceof Error ? e.message : String(e)}`);
            } finally {
                _catchupBusy = false;
            }
        };
        // 重启后尽快补一次（10s 内），之后每 2 分钟巡检：积压必须自己冒出来，不能等人催。
        catchupKick = setTimeout(() => { void runQqCatchup(); }, 10_000);
        catchupKick.unref?.();
        catchupTimer = hostInterval(ctx, () => { void runQqCatchup(); }, 2 * 60_000);
        // 入群申请轮询(2026-09-09 主人定, 事件驱动兜底): 定时拉各群审批列表,
        // 有新增就唤醒 LLM 提醒主人; live config 控制(Web 设置热更, 无需重启)。
        stopJoinPoll = startJoinRequestPolling(manager, config, logger);
        // 会话自设定时任务 ticker(30s): due → injectToPeer 注入原会话 → 成功 markDone;
        // 失败(会话不在)连续≥3次自动停用; once 到期滞留 >24h 清理防堆积。
        const launchWork = job => {
            if(job.work.app!==String(config.appId) || scheduleInFlight.has(job.id)) return;
            scheduleInFlight.add(job.id);
            void fireWork(job,scheduleDataDir,config,manager,(record,replyTarget,text)=>queueFollowup({
                record,agent:record.agent,key:record.sessionId,replyTarget,text,makeMessage:makeWorkMessage,
                sourceKind:'subagent-settled',dedupeMs:0,logger
            })).catch(()=>logger.warn('[schedule] 目标投递失败')).finally(()=>scheduleInFlight.delete(job.id));
        };
        const tickSchedule = () => {
            try {
                const store = getScheduleStore(scheduleDataDir);
                const now = Date.now();
                for (const job of store.list()) {
                    if (job.work && job.work.app!==String(config.appId)) continue;
                    if (job.kind === 'once' && job.dueAt !== undefined && now - job.dueAt > 24 * 3600_000) {
                        store.remove(job.id);
                        scheduleInFlight.delete(job.id);
                        scheduleMissed.delete(job.id);
                        logger.warn(`[schedule] 一次性任务过期清理 id=${job.id}`);
                    }
                }
                for (const job of store.due(now)) {
                    if(job.work) { launchWork(job); continue; }
                    if (scheduleInFlight.has(job.id))
                        continue;
                    scheduleInFlight.add(job.id);
                    void (async () => {
                        try {
                            // 窗口/天气任务：到点先判断该不该开口（不合适就顺延，不打扰）
                            const { passesGuard } = await import('../features/schedule-guard.js');
                            if (!(await passesGuard(job, { logger }))) {
                                store.markDone(job.id);
                                logger.info(`[schedule] guard 判定不开口 job=${job.id}（已顺延下一个点）`);
                                return;
                            }
                            // 窗口任务按权重摇一次：不是每个点都非说不可，说多了自然淡（weight 由入站回涨）
                            if (job.kind === 'window' && !rollFire(job)) {
                                store.markDone(job.id);
                                logger.info(`[schedule] 窗口任务这次不说 job=${job.id} weight=${Number(job.weight).toFixed(2)}（已顺延）`);
                                return;
                            }
                            // 2026-11-14：注入失败不再 3 次就静默停用（人看到的是「任务没发就没了」）。
                            // 先补一次会话（重启后会话表可能是空的），再重试；给 4 分钟窗口，
                            // 真失败也把原因写在 job 上，面板显示 + 可点「重试」。
                            let ok = await manager.injectToPeer(job.scope, job.peerId, `[定时任务] ${job.prompt}`, 'subagent-settled');
                            if (!ok) {
                                try {
                                    manager.getOrCreate?.(job.scope, job.peerId, 'schedule', { scope: job.scope, targetId: job.peerId });
                                    ok = await manager.injectToPeer(job.scope, job.peerId, `[定时任务] ${job.prompt}`, 'subagent-settled');
                                }
                                catch { /* 建会话失败按失败处理 */ }
                            }
                            if (ok) {
                                scheduleMissed.delete(job.id);
                                store.reportFire(job.id);
                                store.markDone(job.id);
                                logger.info(`[schedule] 触发 ok job=${job.id} kind=${job.kind} → ${job.scope}:${job.peerId}`);
                            }
                            else {
                                const n = (scheduleMissed.get(job.id) ?? 0) + 1;
                                store.reportFail(job.id, `会话不在/注入失败（第 ${n} 次）`);
                                if (n >= 8) {
                                    scheduleMissed.delete(job.id);
                                    store.setEnabled(job.id, false);
                                    store.reportFail(job.id, '连续 8 次投递失败，已暂停；可点「重试」补发');
                                    logger.warn(`[schedule] job=${job.id} 连续${n}次会话不在/注入失败, 已自动停用(可在设置点重试)`);
                                }
                                else {
                                    scheduleMissed.set(job.id, n);
                                    logger.warn(`[schedule] job=${job.id} 会话不在/注入失败 第${n}次, 下轮重试`);
                                }
                            }
                        }
                        catch (err) {
                            logger.warn?.(`[schedule] 触发异常 job=${job.id}: ${err instanceof Error ? err.message : String(err)}`);
                        }
                        finally {
                            scheduleInFlight.delete(job.id);
                        }
                    })();
                }
                // 事件型任务 + 权重激活（2026-11-13）：不看点到没到，看聊天里有没有那件事。
                // 说了就进冷却、权重往下淡；对方真回话（同 scope 有入站）权重往上回涨。
                try {
                    bumpActivation(store, { dataRoot: dataRootOf(config), now });
                    for (const { job, hits, samples } of matchEventJobs(store, { dataRoot: dataRootOf(config), now, appId:config.appId })) {
                        if(job.work) { launchWork(job); continue; }
                        if (scheduleInFlight.has(job.id))
                            continue;
                        if (!rollFire(job)) {
                            store.markDone(job.id);
                            logger.info(`[schedule] 事件任务这次不说 job=${job.id} weight=${Number(job.weight).toFixed(2)}（进冷却）`);
                            continue;
                        }
                        scheduleInFlight.add(job.id);
                        void (async () => {
                            try {
                                const hint = `刚才聊天里出现了「${hits.join('/')}」：${samples.join(' / ')}`;
                                let ok = await manager.injectToPeer(job.scope, job.peerId, `[事件任务] ${hint}。${job.prompt}`, 'subagent-settled');
                                if (!ok) {
                                    try {
                                        manager.getOrCreate?.(job.scope, job.peerId, 'schedule', { scope: job.scope, targetId: job.peerId });
                                        ok = await manager.injectToPeer(job.scope, job.peerId, `[事件任务] ${hint}。${job.prompt}`, 'subagent-settled');
                                    }
                                    catch { /* 建会话失败按失败处理 */ }
                                }
                                if (ok) {
                                    scheduleMissed.delete(job.id);
                                    store.reportFire(job.id);
                                    store.markDone(job.id);
                                    logger.info(`[schedule] 事件触发 ok job=${job.id} hits=${hits.join(',')} → ${job.scope}:${job.peerId}`);
                                }
                                else {
                                    const n = (scheduleMissed.get(job.id) ?? 0) + 1;
                                    store.reportFail(job.id, `事件注入失败（第 ${n} 次）`);
                                    if (n >= 8) {
                                        scheduleMissed.delete(job.id);
                                        store.setEnabled(job.id, false);
                                        store.reportFail(job.id, '连续 8 次注入失败，已暂停；可点「重试」补发');
                                        logger.warn(`[schedule] 事件任务 job=${job.id} 连续${n}次注入失败, 已自动停用`);
                                    }
                                    else {
                                        scheduleMissed.set(job.id, n);
                                        logger.warn(`[schedule] 事件任务 job=${job.id} 注入失败 第${n}次, 下轮重试`);
                                    }
                                }
                            }
                            catch (err) {
                                logger.warn?.(`[schedule] 事件任务触发异常 job=${job.id}: ${err instanceof Error ? err.message : String(err)}`);
                            }
                            finally {
                                scheduleInFlight.delete(job.id);
                            }
                        })();
                    }
                }
                catch (err) {
                    logger.warn?.(`[schedule] 事件任务评估异常: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            catch (err) {
                logger.warn?.(`[schedule] tick 异常: ${err instanceof Error ? err.message : String(err)}`);
            }
        };
        // 会话自设定时 ticker: 5s 粒度(原 30s → 一次性任务延迟上限 30s 太大, 主人实测 11:35 任务 11:36 才发;
        // 任务量小 store 内存读, 5s 开销可忽略) → 延迟压到 ≤5s。
        scheduleTicker = hostInterval(ctx, tickSchedule, 5_000);
        logger.info(`[schedule] ticker 启动 (5s, dataDir=${scheduleDataDir})`);
        // botplay 过期卡定期清理(Phase2): 60s 扫一次, 防内存积压(卡默认最长 600s 存活)
        botplaySweeper = hostInterval(ctx, () => {
            try {
                botplayController?.sweepExpired();
            }
            catch { /* ignore */ }
        }, 60_000);
    };
    ctx.effect(() => {
        let hostLease, hostRetry;
        const connectWhenReady = async () => {
            if (botStopped || hostLease) return;
            const lease = await ensureSingleInstance({ dataRoot: connDataRoot });
            if (botStopped) { lease.release?.(); return; }
            if (!lease.ok) {
                logger.warn('[instance] 暂缓连接和定时任务，20 秒后重新检查实例锁：' + lease.reason);
                hostRetry = setTimeout(connectWhenReady, 20000);
                hostRetry.unref?.();
                return;
            }
            hostLease = lease;
            logger.info('[instance] 已取得实例锁，协调端口 ' + lease.port);
            try { startGatewayTasks(); }
            catch (e) {
                logger.error('[instance] 启动网关任务失败：' + e.message);
                await dispose();
            }
        };
        // 2026-10-12：拆成**幂等的 dispose**。它现在有两条调用路径：
        //   ① cordis 作用域销毁（把返回值交给 'im-qqbot.lifecycle'）
        //   ② 保存了「连接相关设置」后的"先拆后建"（index.ts 通过 hooks.onDisposer 拿到它）
        // 幂等守卫是必需的：两条路都可能触发，重复 dispose 会把 manager/bot 拆两次。
        let disposed = false;
        const dispose = async () => {
            if (disposed)
                return;
            disposed = true;
            // 先停自愈定时器，否则拆卸过程中还可能触发一次 start()
            botStopped = true;
            writeGatewayHeartbeat();
            clearTimeout(hostRetry);
            clearTimeout(retryTimer);
            stopHostInterval(gatewayHeartbeatTimer);
            stopHostInterval(ipWatchTimer);
            stopHostInterval(requestTimer);
            clearTimeout(catchupKick);
            stopHostInterval(catchupTimer);
            stopHostInterval(maintenanceTimer);
            logger.info('Shutting down');
            registerApprovalController(myNs, undefined);
            registerQuestionController(myNs, undefined);
            registerBotplayController(myNs, undefined);
            setBotplayTriggerImpl(myNs, undefined);
            setBotplayCatalogImpl(myNs, undefined);
            registerSessionManager(myNs, undefined);
            approvalController?.dispose();
            questionController?.dispose();
            botplayController?.clear();
            stopScheduler?.();
            stopJoinPoll?.();
            outboundHandler.dispose?.();
            if (scheduleTicker) {
                stopHostInterval(scheduleTicker);
                scheduleTicker = undefined;
            }
            stopHostInterval(botplaySweeper);
            flushStickerGate();
            try { await disposeSetupMiddlewares(manager); } catch { /* 清理失败不影响拆卸 */ }
            try {
                const reg = globalThis.__qqbotReloaders;
                if (reg instanceof Map) {
                    for (const [k, v] of [...reg.entries()]) {
                        const arr = (Array.isArray(v) ? v : [v]).filter((fn) => typeof fn === 'function' && fn.__qqbotManager !== manager);
                        if (arr.length) reg.set(k, arr);
                        else reg.delete(k);
                    }
                }
            }
            catch { /* ignore */ }
            // ── 启动钩子（ext-hooks）：卸载 / 宿主退出 / 保存连接设置后重建网关时清理本实例登记项 ──
            //    钩子可能在启动时注册了监听、定时器、订阅 —— 不清理就会在重建网关时不断累积（历史上踩过这个坑）。
            //    引擎内部逐个 try/catch + 逆序执行，单个清理失败只告警，绝不阻断其余拆卸步骤。
            try {
                const hooks = await import('../features/ext-hooks.js');
                await hooks.disposeStartupHooks(logger);
            }
            catch (err) {
                logger.warn?.(`[ext-hook] 清理启动钩子异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
            }
            // ── 入站中间件扩展（ext-inbound，第五套扩展；2026-10-12）──────────────────────
            //    与启动钩子同一时机：卸载 / 宿主退出 / 保存连接设置后重建网关时，
            //    调各扩展可选导出的 dispose()，并把热重载入口摘掉（否则它会指向已经死掉的实例）。
            //    引擎内部逆序 + 逐个 try/catch，单个失败只告警，绝不阻断其余拆卸步骤。
            try {
                const inbound = await import('../features/ext-inbound.js');
                await inbound.disposeInboundExtensions(logger);
            }
            catch (err) {
                logger.warn?.(`[ext-inbound] 清理入站扩展异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
            }
            try { await manager.disposeAll(); }
            finally {
                try { await bot.stop(); }
                finally { hostLease?.release(); }
            }
        };
        try {
            hooks?.onDisposer?.(dispose);
        }
        catch (e) {
            logger.warn?.(`bootstrap hooks.onDisposer 失败: ${e instanceof Error ? e.message : String(e)}`);
        }
        void connectWhenReady();
        return dispose;
    }, 'im-qqbot.lifecycle');
}
//# sourceMappingURL=bootstrap.js.map
