import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { envTurnLimit, resourceGuardStatus } from './resource-budget.js';
import { protectionFor, selfGuardStatus } from './self-guard.js';

const owner = (cfg, id) => !!id && Array.isArray(cfg.groupAdmin?.owners) &&
    cfg.groupAdmin.owners.some(x => typeof x === 'string' && x.trim() === id && id !== '*');

// 只有同一账号、同一维护者的紧接下一条私聊能省略“并发”。群里始终要求完整指令。
const followups = new WeakMap();
function parse(text, followup) {
    if (typeof text !== 'string' || text.length > 100) return;
    const t = text.trim().replace(/^<@!?\w+>\s*/, '').trim();
    const compact = t.replace(/[ \t]+/g,'').replace(/[。！!]$/, '');
    const question = compact.replace(/[？?]+$/, '');
    if (/^(?:请问)?(?:你|你们|机器人)?(?:怎么|为什么|为啥|咋|怎么会)(?:你|你们|机器人)?(?:回(?:复|答|消息)?|响应)(?:的|得|速度)?(?:这么|那么|有点|很|太|这么的)?慢(?:了|啊|呀|呢|吗)?(?:[，,]?是并发(?:数)?(?:太低|的问题)?吗)?$/u.test(question)
        || /^(?:请问)?(?:查(?:看|询)?|看看|现在|当前)?(?:的)?(?:模型|回复)?并发(?:数|上限|状态)?(?:现在|当前)?(?:是|有)?(?:多少|几)?(?:啊|呀|呢)?$/u.test(question)
        || /^\/(?:并发|concurrency)(?:\s+status)?[?？]?$/i.test(t)) return {query:true};
    const short = followup && /^(?:那就|那)?(?:改成|调到|设为|调成)(\d{1,2}|自动)(?:吧)?$/.exec(compact);
    const set = short || /^\/(?:并发|concurrency)\s+(\S+)$/i.exec(t)
        || /^(?:请|麻烦)?(?:帮我)?(?:把|将)?(?:模型|回复)?并发(?:数|上限)?(?:设置为|设为|设成|改为|改成|改到|调到|调成|调为|调至|恢复到|恢复|设置成|设置到|提高到|降低到|降到|升到)(.+)$/u.exec(compact)
        || /^(?:设置|修改|调整)(?:模型|回复)?并发(?:数|上限)?(?:为|到)?(.+)$/u.exec(compact);
    if (!set && /^(?:恢复自动并发|并发自动|重置并发数?)$/.test(compact)) return {value:0};
    if (!set) return;
    if (/\d\s+\d/.test(t)) return {invalid:true};
    if (/^(?:自动档?|默认值?|auto)$/i.test(set[1])) return {value:0};
    return /^(?:[1-9]|1[0-6])$/.test(set[1]) ? {value:Number(set[1])} : {invalid:true};
}

function readSettings(file) {
    try {
        const value = JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid settings');
        return value;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function save(token, id, value) {
    // Use the exact namespace/profile bound at startup. Never fall back to the newest account.
    const {file, legacyFile, writerFile, profile} = token.paths;
    const prev = writerFile && readSettings(writerFile)?.profile;
    if (prev && prev !== 'unknown' && profile !== 'unknown' && prev !== profile) return false;
    const data = readSettings(file) ?? readSettings(legacyFile) ?? {};
    if ((data.appId && String(data.appId) !== String(token.config.appId)) ||
        (data.groupAdmin?.owners !== undefined && !owner(data,id))) return false;
    mkdirSync(dirname(file),{recursive:true});
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
        writeFileSync(tmp, JSON.stringify({...data,turnConcurrency:value},null,2),{flag:'wx',mode:0o600});
        renameSync(tmp,file);
    } finally { try {unlinkSync(tmp);} catch {} }
    if (writerFile) {
        try {writeFileSync(writerFile,JSON.stringify({profile,at:Date.now(),file}),{mode:0o600});} catch {}
    }
    token.config.turnConcurrency = value;
    token.sync();
    return true;
}

function describe(cfg, group, mentioned, admin) {
    const {enabled,source,hardware,limits,auto,state,pausedUntil} = resourceGuardStatus();
    const mode = {env:'环境变量',settings:'手动',auto:'自动'}[source];
    const lines = [enabled ? '当前模型并发上限 ' + limits.turns + '（' + mode + '）' : '并发保护已关闭，模型回合不限并发'];
    lines.push('正在处理 ' + state.active + ' 个回合，排队 ' + state.waiting + ' 个，入站等待 ' + state.pending + ' 条。');
    if (pausedUntil > Date.now()) lines.push('资源保护正在暂停派发，先等恢复。');
    else if (state.waiting || state.pending) lines.push('有消息在等处理。同一会话仍会依次回复。');
    else lines.push('目前这两个队列都没积压。也可能在等模型、工具或同一会话的上一轮回复。');
    const d = cfg.behavior?.debounce;
    const seconds = d?.silenceSec ?? 3;
    if ((d ? d.enabled : true) && !(mentioned && d?.mentionDelayed === false) && seconds>0)
        lines.push('普通文字会等你停说 ' + seconds + ' 秒再合并处理。');
    const interval = mentioned ? cfg.behavior?.mentionIntervalSec : cfg.behavior?.freeIntervalSec;
    if (group && interval>0) lines.push('这类群消息的回复间隔配置为 ' + interval + ' 秒。');
    if (admin) {
        const local = Number.isInteger(cfg.turnConcurrency) && cfg.turnConcurrency>0 ? cfg.turnConcurrency : '自动';
        lines.push('本账号设置为' + local + '，同进程账号共享上限。');
        lines.push('可用 ' + hardware.cpu + ' 核、' + (hardware.bytes/2**30).toFixed(1) + ' GiB，自动档 ' + auto.turns + '。');
        const {currentRss,peakRss}=selfGuardStatus();
        if (currentRss && peakRss) lines.push('宿主当前内存 ' + Math.round(currentRss/2**20) +
            ' MiB，启动以来峰值 ' + Math.round(peakRss/2**20) + ' MiB。');
        if (auto.small) lines.push('小规格建议用 1，调高可能增加内存压力。');
        if (!enabled || cfg.resourceGuard === false) lines.push('本账号需先开启并发保护才能调整。');
        else if (source==='env') lines.push('由 QQBOT_TURN_CONCURRENCY 固定。');
        else if (enabled && cfg.resourceGuard !== false) lines.push('要调整请说“把并发数改成 1”或“恢复自动并发”。');
    }
    return lines.join('\n');
}

export function resourceReply(config, message, mentioned=false) {
    if (!message || !['group','c2c'].includes(message.kind) || message.senderIsBot) return;
    const admin = owner(config,message.senderId);
    const privateAdmin = admin && message.kind==='c2c';
    const previous = privateAdmin && followups.get(config);
    if (privateAdmin) followups.delete(config);
    if (message.attachments?.length) return;
    const action = parse(message.content,previous && previous.id===message.senderId && previous.until>Date.now());
    if (!action) return;
    if (action.query) {
        if (privateAdmin) followups.set(config,{id:message.senderId,until:Date.now()+60000});
        return describe(config,message.kind==='group',mentioned,admin);
    }
    if (!admin) return '只有已配置的维护者可以调整并发数，设置未变。';
    if (action.invalid) return '设置未变。请明确指定 1 到 16 的整数，或说“恢复自动并发”。';
    const token = protectionFor(config);
    if (!token?.paths) return '当前账号未绑定设置文件，设置未变。';
    const before = resourceGuardStatus();
    if (!before.enabled || !token.guard) return '并发保护已关闭，请先在低配保护页启用。设置未变。';
    if (envTurnLimit()) return '环境变量 QQBOT_TURN_CONCURRENCY 固定为 ' + envTurnLimit() + '，设置未变。';
    if ((action.value || before.auto.turns) > before.limits.turns && (before.pausedUntil>Date.now() || selfGuardStatus().criticalTicks>0))
        return '资源正在吃紧，暂不提高并发。当前上限 ' + before.limits.turns + '。';
    try {
        if (!save(token,message.senderId,action.value)) return '账号、配置目录或权限已变化，设置未变。';
    } catch { return '无法确认并发设置已保存，请检查本账号的设置文件并重新查询。'; }
    const after = resourceGuardStatus();
    const target = action.value || after.auto.turns;
    return '本账号已保存' + (action.value ? '并发 ' + action.value : '自动档') +
        '。进程实际并发上限 ' + before.limits.turns + ' → ' + after.limits.turns + '。' +
        (target !== after.limits.turns ? '多账号共用进程，按最小的手动值生效。' : '') +
        (after.state.active > after.limits.turns ? '在跑的回合会自然结束。' : '') +
        (after.limits.turns > after.auto.turns ? '已高于硬件建议值 ' + after.auto.turns + '，请留意内存。' : '');
}
