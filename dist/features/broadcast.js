import {assertCanSend} from './ha-authority.js';
/**
 * broadcast.ts — 群发任务队列(M3, 2026-09-10 新增, 设计见 参考文档/群组管理_设计稿_20260909.md §3.3)
 *
 * 群发不是即时操作, 是持久化任务状态机:
 *   draft → queued → sending → partial_failed → done / cancelled
 *   - 逐目标推进(串行), 单个失败进重试桶(指数退避, 上限 3), 可中止;
 *   - 已发消息记录 message_id, 2 分钟内可撤回(官方撤回窗口);
 *   - 文件: {dataDir}/.qqbot/broadcast-tasks.json(与 join-pending 同目录)。
 *
 * ⚠️ 本地手改功能: 同步纪律同 group-admin(改完保持 src 与部署 dist 一致)。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const TASK_TTL_MS = 7 * 24 * 3600 * 1000; // 任务记录保留 7 天(清理用)
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2_000; // 指数退避基数
function tasksPath(dataRoot) {
    return join(dataRoot, '.qqbot', 'broadcast-tasks.json');
}
function emptyStore() {
    return { tasks: [] };
}
/**
 * 读任务库，并把「首次使用」和「文件坏了」区分开。
 *
 * 2026-12-23 修：以前这里 catch 一切并 return emptyStore()，于是断电写一半 / 手改坏 /
 *   盘上那份不是 JSON 时，读到的都是「空库」；紧接着任何一次写都会把空库覆盖回去，
 *   已确认待发的群发队列就整批消失了（而且全程没有任何报错）。
 *   现在返回结构化的三态：
 *     · { ok:true,  reason:'missing', store:空库 }   —— 文件不在，首次使用，正常
 *     · { ok:true,  reason:'ok',      store:库   }   —— 读到且结构合法
 *     · { ok:false, reason:'corrupt', error:原因 }   —— 坏了：不许当空库用，不许覆盖
 *   另有一类 reason:'read_error'（有文件但读不动：权限/占用）同样按失败处理。
 * @param dataRoot 数据根
 */
export function loadStoreSafe(dataRoot) {
    const file = tasksPath(dataRoot);
    if (!existsSync(file))
        return { ok: true, reason: 'missing', store: emptyStore() };
    let raw;
    try {
        raw = readFileSync(file, 'utf8');
    }
    catch (e) {
        return { ok: false, reason: 'read_error', error: String(e?.message ?? e) };
    }
    let o;
    try {
        o = JSON.parse(raw);
    }
    catch (e) {
        return { ok: false, reason: 'corrupt', error: `JSON 解析失败: ${String(e?.message ?? e)}` };
    }
    if (!o || !Array.isArray(o.tasks))
        return { ok: false, reason: 'corrupt', error: 'tasks 字段不是数组' };
    return { ok: true, reason: 'ok', store: o };
}
/**
 * 读库的兼容入口：调用方大多只要一个能用的 store。
 * 损坏时**不返回空库**，而是抛错 —— 让写路径失败、让读路径如实报错，
 * 避免任何人拿着空库把盘上的数据覆盖掉。
 */
function loadStore(dataRoot) {
    const r = loadStoreSafe(dataRoot);
    if (!r.ok)
        throw new Error(`群发任务库不可用(${r.reason}): ${r.error}`);
    return r.store;
}
/** 落盘。失败**必须抛错**，由调用方决定是报给界面还是保留内存态。 */
function saveStore(dataRoot, store) {
    const dir = join(dataRoot, '.qqbot');
    if (!existsSync(dir))
        mkdirSync(dir, { recursive: true });
    const file = tasksPath(dataRoot);
    const tmp = file + '.tmp-' + Date.now();
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    try {
        renameSync(tmp, file);
    }
    catch (e) {
        // 替换失败：清掉临时文件再抛，别在目录里留垃圾
        try {
            unlinkSync(tmp);
        }
        catch { /* 清理失败不影响主错误 */ }
        throw e;
    }
}
/**
 * 只读安全版：坏了就返回 undefined，不抛错。
 * 给「列任务 / 看某任务」这类纯展示路径用，它们没资格在库坏掉时连页面一起崩。
 */
function tryLoadStore(dataRoot) {
    const r = loadStoreSafe(dataRoot);
    return r.ok ? r.store : undefined;
}
/**
 * 只把**一个任务**的最新快照合并进盘面，其它任务一律保留盘上现状。
 *
 * 2026-12-23 修（三个反例同源）：以前每个写操作都是 loadStore → 改 → saveStore 整库覆盖。
 *   只要中间有 await（发送网络请求是最长的那个），期间别人做的改动就被旧快照抹掉：
 *     · 取消期间推进回来 ⇒ 取消被覆盖，任务"复活"成 sending，下一个目标照发；
 *     · 推进期间新建草稿 ⇒ 新草稿凭空消失（草稿面板里点了没反应）。
 *   现在写盘前**重读一次盘面**，只替换我自己那一条，先读后写之间没有 await，不会互相截断。
 *   合并语义按"本次改动只影响自己这个任务"成立，这也是本模块唯一的写入口径。
 *
 * @param dataRoot 数据根
 * @param task 我手里这份（已改好的）任务对象
 * @returns 落盘后以盘面为准的这份任务
 */
function saveTask(dataRoot, task) {
    const latest = loadStore(dataRoot);
    const i = latest.tasks.findIndex((x) => x.task_id === task.task_id);
    if (i >= 0)
        latest.tasks[i] = task;
    else
        latest.tasks.unshift(task);
    saveStore(dataRoot, latest);
    return task;
}
/**
 * 写盘后确认真的落地了；落盘失败（目录当文件、盘满、无权限）就把任务从内存态撤掉并报告。
 * createTask 必须这样做：以前 saveStore 把错误吞掉，界面拿到 task_id 以为建成功了，
 * 刷新后草稿不存在、点确认啥也没发生。
 * @returns 成功返回该任务；失败返回 null 并清掉落盘失败留下的临时文件
 */
function saveTaskOrFail(dataRoot, task) {
    try {
        saveTask(dataRoot, task);
    }
    catch {
        // 库损坏 / 读不动 / 写不进：一律当作"没建成功"。
        // 这里**不能**顺手写空库去"修好"它 —— 那正是原来丢整批队列的路子。
        cleanTmp(dataRoot);
        return null;
    }
    const hit = loadStore(dataRoot).tasks.some((x) => x.task_id === task.task_id);
    if (!hit) {
        // 别动 tasksPath 本身：那里的东西不是我们刚写的半成品。只清自己失败留下的 tmp。
        cleanTmp(dataRoot);
        return null;
    }
    return task;
}
/** 清掉 saveStore 写一半留下的 tmp 文件（saveStore 失败时一般连 tmp 都没建起来） */
function cleanTmp(dataRoot) {
    try {
        const dir = join(dataRoot, '.qqbot');
        if (!existsSync(dir))
            return;
        for (const name of readdirSync(dir)) {
            if (name.startsWith('broadcast-tasks.json.tmp-'))
                unlinkSync(join(dir, name));
        }
    }
    catch { /* 尽力清理 */ }
}
/** 清理过期任务(保留 7 天; 每次 list 时顺手做) */
/**
 * 清理过期任务（保留 7 天）。
 *
 * ⚠️ 2026-10-05 修：原来返回 void，而调用它的 listTasks() 无条件存盘 ⇒
 *   **面板每 2 秒轮询一次 list，就无意义地写一次盘**（内容完全一样）——
 *   主人发现 broadcast-tasks.json 在没有任何消息入站时时间戳仍每 2 秒变。
 *   现改为返回"是否真的改动"，让调用方只在改动时落盘。
 * @returns 是否删掉了东西（true 才需要 save）
 */
function prune(store, now = Date.now()) {
    if (store.tasks.length <= 50)
        return false; // 任务少时无所谓
    const before = store.tasks.length;
    store.tasks = store.tasks.filter((t) => now - (t.done_at ?? t.created_at) < TASK_TTL_MS);
    if (store.tasks.length === before)
        return false;
    store.tasks.sort((a, b) => b.created_at - a.created_at);
    return true;
}
export function createTask(dataRoot, input) {
    const task = {
        task_id: 'bc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        type: input.type,
        payload: { content: input.content, ...(input.keyboard ? { keyboard: input.keyboard } : {}) },
        targets: input.targets,
        state: 'draft',
        results: {}, // key = targetKey(scope, peerId)，见 targetKey
        retries: {}, // 同上
        created_at: Date.now(),
        created_by: input.created_by,
    };
    // 2026-12-23：写不进去就别报成功（原来 saveStore 吞错，界面拿到个不存在的 task_id）
    return saveTaskOrFail(dataRoot, task) ?? undefined;
}
export function confirmTask(dataRoot, taskId) {
    const store = loadStore(dataRoot);
    const t = store.tasks.find((x) => x.task_id === taskId);
    if (!t || t.state !== 'draft')
        return t;
    t.state = 'queued';
    t.confirmed_at = Date.now();
    return saveTask(dataRoot, t);
}
export function cancelTask(dataRoot, taskId, by = 'dock') {
    const store = loadStore(dataRoot);
    const t = store.tasks.find((x) => x.task_id === taskId);
    if (!t)
        return t;
    if (t.state === 'sending') {
        // 发送中: 标记取消, 由推进循环在下一个目标前停下
        t.state = 'cancelled';
        t.cancelled_by = by;
        t.done_at = Date.now();
    }
    else if (t.state === 'queued' || t.state === 'draft') {
        t.state = 'cancelled';
        t.cancelled_by = by;
        t.done_at = Date.now();
    }
    return saveTask(dataRoot, t);
}
export function listTasks(dataRoot) {
    // 展示路径：库坏了返回空列表（页面能打开、能看见"库损坏"提示），但绝不在损坏时写盘
    const store = tryLoadStore(dataRoot);
    if (!store)
        return [];
    // 只在 prune 真的删了东西时才落盘 —— 否则每次 list（面板每 2s 轮询）都会白写一次盘
    if (prune(store))
        saveStore(dataRoot, store);
    return store.tasks;
}
export function getTask(dataRoot, taskId) {
    // 展示/查询路径：同上，库坏了当作"查不到"，让调用方走各自的失败分支
    return tryLoadStore(dataRoot)?.tasks.find((x) => x.task_id === taskId);
}
// ── 目标键：scope + peerId ──────────────────────────────────────────────────
/**
 * 任务里"一个投递目标"的唯一键。
 *
 * 2026-12-23 修：以前 results/retries 直接拿 peerId 当 key，而群和私聊是两套 id 域，
 *   同一个字符串可以同时是"某个群"和"某个人的私聊"。两个目标共用一个格子，第一个发完
 *   第二个就被当成"已经有结果"跳过 —— 主人勾了群和私聊各一个，实际只发出去一条。
 *   现在一律用 scope:peerId。
 * @param scope 'group' | 'c2c'
 * @param peerId 群 openid / 私聊 openid
 */
export function targetKey(scope, peerId) {
    return `${scope === 'c2c' ? 'c2c' : 'group'}:${peerId}`;
}
/**
 * 读某个目标在任务里的结果。兼容改造前落盘的老任务（那时 key 只有 peerId）：
 *   老记录只有在"该 peerId 在这份任务里唯一对应一个目标"时才认，否则视为未发 ——
 *   宁可当成待发让主人核对，也不拿群的回执去冒充私聊的。
 * @param t 任务
 * @param tg 目标 {scope, peerId}
 */
export function targetResult(t, tg) {
    if (!t || !tg)
        return undefined;
    const hit = t.results?.[targetKey(tg.scope, tg.peerId)];
    if (hit)
        return hit;
    const legacy = t.results?.[tg.peerId];
    if (!legacy)
        return undefined;
    const samePeer = (t.targets || []).filter((x) => x.peerId === tg.peerId);
    return samePeer.length === 1 ? legacy : undefined;
}
/** 取某目标已用的重试次数（口径同 targetResult） */
export function targetRetries(t, tg) {
    if (!t || !tg)
        return 0;
    const k = targetKey(tg.scope, tg.peerId);
    if (t.retries?.[k] !== undefined)
        return t.retries[k];
    const legacy = t.retries?.[tg.peerId];
    if (legacy === undefined)
        return 0;
    const samePeer = (t.targets || []).filter((x) => x.peerId === tg.peerId);
    return samePeer.length === 1 ? legacy : 0;
}
/** 任务级推进锁(2026-09-10 修): host 后台定时器与 dock 的 list 请求可能同时推进同一任务,
 *  两边都读到「results 里该目标为空」→ 同一个目标被发两次(主人实测"点一次发两条")。
 *  用 Set 做进程内互斥: 同一任务同一时刻只允许一个推进在跑, 另一个直接返回当前快照。 */
const advancingTasks = new Set();
/**
 * 推进一个 queued/sending 任务(串行逐目标 + 失败退避重试)—— 带并发保护的外层入口。
 * 注意: 本函数是"单步推进"——由调用方(settings-host 定时器或每次请求)驱动,
 * 每步处理 1 个未完成目标; 若同一任务多次调用会串行推进, 天然限频。
 * 返回任务当前状态。
 */
export async function advanceTask(dataRoot, taskId, client, opts) {
    assertCanSend({dataRoot,node:process.env.DSH_HA_NODE||'pc',appId:client?.opts?.appId});
    if (advancingTasks.has(taskId)) {
        // 重入只是回一份当前快照，库坏了就当查不到，别把锁外的异常带出去
        return getTask(dataRoot, taskId);
    }
    advancingTasks.add(taskId);
    try {
        return await advanceTaskInner(dataRoot, taskId, client, opts);
    }
    finally {
        advancingTasks.delete(taskId);
    }
}
/** 实际推进逻辑(仅由带锁的 advanceTask 调用) */
async function advanceTaskInner(dataRoot, taskId, client, opts) {
    const store = loadStore(dataRoot);
    const t = store.tasks.find((x) => x.task_id === taskId);
    if (!t)
        return t;
    if (t.state === 'cancelled' || t.state === 'done')
        return t;
    if (t.state === 'draft')
        return t; // 未确认不推进
    // T2-2：若上次进程在"意图已落盘、回执未落盘"间退出，重启后不得盲目重发；转 unknown 待人工核对。
    {
        let changed = false;
        for (const tg of t.targets) {
            if (targetResult(t, tg)) continue;
            const k = targetKey(tg.scope, tg.peerId);
            const it = t.intents?.[k];
            if (it && (it.state === 'sending' || it.state === 'unknown')) {
                t.results = t.results || {};
                t.results[k] = { ok: false, unknown: true, err: it.state === 'sending'
                    ? '上次发送前意图已落盘但无回执，结果未知，需人工核对'
                    : '平台回执丢失，结果未知，需人工核对' };
                t.intents = { ...t.intents, [k]: { ...it, state: 'unknown' } };
                changed = true;
            }
        }
        if (changed) saveTask(dataRoot, t);
    }
    // 找第一个未完成且未超重试的目标
    let idx = -1;
    for (let i = 0; i < t.targets.length; i++) {
        const tg = t.targets[i];
        const r = targetResult(t, tg);
        if (!r) {
            idx = i;
            break;
        }
        if (!r.ok && !r.unknown && targetRetries(t, tg) < MAX_RETRIES) {
            idx = i;
            break;
        }
    }
    if (idx === -1) {
        // 全部目标处理完(或全部失败达上限) → 终态
        const allOk = t.targets.every((tg2) => targetResult(t, tg2)?.ok);
        const anyUnknown = t.targets.some((tg2) => targetResult(t, tg2)?.unknown === true);
        // T2-2：结果未知的目标不自动重发，交运营者核对，避免重复外发。
        t.state = allOk ? 'done' : (anyUnknown ? 'pending_review' : 'partial_failed');
        t.done_at = Date.now();
        return saveTask(dataRoot, t);
    }
    if (t.state === 'queued')
        t.state = 'sending';
    const tg = t.targets[idx];
    // 退避: 第 n 次重试前等 RETRY_BASE_MS * 2^(n-1)(首次失败的重试也适用)
    const rn = targetRetries(t, tg);
    if (rn > 0) {
        const wait = RETRY_BASE_MS * Math.pow(2, rn - 1);
        await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 30_000)));
    }
    if (opts?.isCancelled?.()) {
        t.state = 'cancelled';
        t.cancelled_by = 'operator';
        t.done_at = Date.now();
        return saveTask(dataRoot, t);
    }
    const key = targetKey(tg.scope, tg.peerId);
    // T2-2：发送前先持久化"该任务+目标"意图；意图落盘失败则不发送，避免重启/重试重复外发。
    t.intents = t.intents || {};
    t.intents[key] = { state: 'sending', at: Date.now() };
    saveTask(dataRoot, t);
    try {
        // card 类型(markdown+按钮)走卡片接口; 其余走文本接口(2026-09-10)
        const sr = t.type === 'card'
            ? (tg.scope === 'group'
                ? await client.sendGroupCard(tg.peerId, t.payload.content, t.payload.keyboard)
                : await client.sendC2cCard(tg.peerId, t.payload.content, t.payload.keyboard))
            : (tg.scope === 'group'
                ? await client.sendGroupText(tg.peerId, t.payload.content)
                : await client.sendC2cText(tg.peerId, t.payload.content));
        if (sr.ok) {
            // 2026-12-23：记下**这一条**真正发出去的时刻。以前只留整批的 done_at，
            //   批量发十个目标拖过两分钟时，最早那条明明还在窗口内也会被判超时、拒绝撤回。
            t.results[key] = { ok: true, message_id: sr.data?.id, sent_at: Date.now() };
            t.intents[key] = { state: 'accepted', at: Date.now(), message_id: sr.data?.id };
        }
        else {
            t.retries[key] = (t.retries[key] || 0) + 1;
            t.results[key] = { ok: false, err: sr.err.human };
            t.intents[key] = { state: 'rejected', at: Date.now() };
        }
    }
    catch (e) {
        // 请求可能已被平台受理后回包丢失：标记未知并转核对，不自动重试。
        t.results[key] = { ok: false, unknown: true, err: String(e?.message ?? e) };
        t.intents[key] = { state: 'unknown', at: Date.now() };
    }
    // 2026-12-23：写盘前重读盘面 —— 上面那个 await 期间主人可能刚点了"中止"。
    //   取消是终态：这一条已经发出去了（回执连同 message_id 如实记下），但状态保持 cancelled，
    //   不再把 state 写回 sending、也不会推进下一个目标。
    const latest = getTask(dataRoot, taskId);
    if (!latest)
        return undefined;
    if (latest.state === 'cancelled' || latest.state === 'done') {
        latest.results = { ...(latest.results || {}), ...(t.results[key] ? { [key]: t.results[key] } : {}) };
        if (t.retries[key] !== undefined)
            latest.retries = { ...(latest.retries || {}), [key]: t.retries[key] };
        if (t.intents?.[key] !== undefined)
            latest.intents = { ...(latest.intents || {}), [key]: t.intents[key] };
        return saveTask(dataRoot, latest);
    }
    return saveTask(dataRoot, t);
}
/**
 * 撤回某任务发给指定目标的某条消息(2 分钟窗口, 由调用方做权限判断)。
 * @param dataRoot 数据根
 * @param taskId 任务号
 * @param peerId 目标 id
 * @param client 群客户端
 * @param scope 可选，'group' | 'c2c'。群和私聊可能出现同一个 id，
 *              不传时只在"该 peerId 在这份任务里唯一"时生效，有歧义就报错让调用方带上 scope
 */
export async function recallTaskMessage(dataRoot, taskId, peerId, client, scope) {
    const t = getTask(dataRoot, taskId);
    if (!t)
        return { ok: false, err: '任务不存在' };
    const hits = (t.targets || []).filter((x) => x.peerId === peerId && (!scope || x.scope === scope));
    if (hits.length > 1)
        return { ok: false, err: '该 id 同时是群和私聊, 请指定 scope' };
    const tg = hits[0] ?? { scope: scope ?? 'group', peerId };
    const r = targetResult(t, tg);
    if (!r?.ok || !r.message_id)
        return { ok: false, err: '该目标没有可撤回的已发消息(未成功/无 message_id)' };
    // 官方撤回窗口 2 分钟。
    // 2026-12-23 修：用**这条消息自己的发送时刻**（r.sent_at）算年龄。
    //   以前拿整批 t.done_at 代替 —— 批量发得慢一点，先发出去的那几条就被判成"超时"，
    //   明明还在 2 分钟内却撤回不了；反过来 done_at 缺失时又拿 now 兜底，等于永远放行。
    const sentAt = typeof r.sent_at === 'number' ? r.sent_at
        : (typeof t.done_at === 'number' ? t.done_at : undefined);
    if (sentAt === undefined)
        return { ok: false, err: '这条消息没有发送时刻记录, 无法确认是否还在 2 分钟内, 请到客户端手动撤回' };
    const age = Date.now() - sentAt;
    if (age > 2 * 60 * 1000)
        return { ok: false, err: '超过 2 分钟撤回窗口' };
    // 撤回路径按场景分(群/私聊): 用目标自己的 scope, 猜错会把撤回请求打到错的路由
    const tgScope = tg.scope === 'c2c' ? 'c2c' : 'group';
    try {
        const sr = await client.recallMessage(peerId, r.message_id, tgScope);
        return sr.ok ? { ok: true, message_id: r.message_id } : { ok: false, err: sr.err.human, message_id: r.message_id };
    }
    catch (e) {
        return { ok: false, err: String(e?.message ?? e), message_id: r.message_id };
    }
}
//# sourceMappingURL=broadcast.js.map
