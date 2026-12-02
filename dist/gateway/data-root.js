/**
 * data-root.ts — 插件数据根目录(2026-09-08)
 *
 * 目标(2026-09-12 起是**通用默认**, 不再要求用户手动配置): 插件运行数据
 * (表情包 / .qqbot / .qqbot-extensions / botplay-events.json / schedule-state.json) 一律挂到**数据根**下,
 * 与工作区其他文件分离 —— **任何用户**装了这个插件, 工作目录都能保持干净。
 *   数据根 = config.dataRoot(显式配置) > `{cwd}/dshqqbot`(新默认) > 进程 cwd。
 * 想保留"数据就放工作目录"的老行为: 显式配 `dataRoot: <cwd>`。
 *
 * 迁移: 首次启动时, 若 cwd 下存在旧数据目录而数据根下还没有, 自动整目录搬移(rename, 同盘瞬时完成), 不覆盖已有目标。
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { absCwdOf } from '../util/abs-path.js';
/** 旧版数据直接落在 agent cwd 的清单(与数据根对应的相对布局; 目录+散文件) */
export const DATA_SUBDIRS = ['表情包', '.qqbot', '.qqbot-extensions', 'schedule-state.json', 'botplay-events.json'];
/** 未配置 dataRoot 时的默认数据子目录名(通用设计: 让工作目录保持干净) */
export const DEFAULT_DATA_SUBDIR = 'dshqqbot';
const _writableCache = new Map();
/** cwdRoot → 最终数据根（回退决策缓存，见 dataRootOf） */
const _fallbackCache = new Map();
/**
 * 0.1.14：数据根落点兜底。
 * 用户反馈「装上就报路径错误」的根因之一：插件从只读目录/系统目录启动时，
 * {cwd}/dshqqbot 建不出来（EPERM/EACCES），之后所有读写全炸。
 * 先试首选目录；建不出来就退到用户主目录下的 .dsh-qqbot，并只 warn 一次。
 */
function pickWritableRoot(preferred) {
    const hit = _writableCache.get(preferred);
    if (hit)
        return hit;
    let chosen = preferred;
    try {
        mkdirSync(preferred, { recursive: true });
        accessSync(preferred, constants.W_OK);
    }
    catch {
        const fallback = join(homedir(), '.dsh-qqbot');
        try {
            mkdirSync(fallback, { recursive: true });
            chosen = fallback;
            console.warn(`[data-root] ${preferred} 不可写，数据改存 ${fallback}（可用 dataRoot 指定位置）`);
        }
        catch {
            chosen = preferred;
        }
    }
    _writableCache.set(preferred, chosen);
    return chosen;
}
/**
 * 2026-12-01 DSH 0.14 升级兼容：profile 从 web 换成 desktop 后，agent cwd 变成了
 * `…/harness/profiles/desktop`，于是 `{cwd}/dshqqbot` 指向一个**全新的空数据根** ——
 * 记忆库、人设、表情包、扩展配置全部"消失"（表现：QQBot 功能缺失、不认人）。
 *
 * 这里做一次**保守**的自动回退：只有在
 *   ① 没显式配 dataRoot；
 *   ② 当前 cwd 数据根没有"真实数据"；
 *   ③ 插件包旁边（或 config/repo-root.json 指向的仓库）确实有一份真实数据
 * 三条同时成立时才切换，并打一行 warn。用户显式配了 dataRoot 就永远以配置为准。
 */
function hasRealData(root) {
    try {
        const db = join(root, '.qqbot', 'memory.db');
        if (statSync(db).size > 200 * 1024)
            return true;
    }
    catch { /* 还没建库 */ }
    // 老用户即使没记忆，也一定有台账/群表/表情包其中之一
    for (const rel of ['.qqbot/known-chats.jsonl', '.qqbot/groups.json', '表情包']) {
        try {
            if (existsSync(join(root, rel)))
                return true;
        }
        catch { /* ignore */ }
    }
    return false;
}
let _repoHint;
function repoRootHint() {
    if (_repoHint !== undefined)
        return _repoHint;
    _repoHint = '';
    let pkgRoot = '';
    try {
        pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
    }
    catch { /* ignore */ }
    if (!pkgRoot)
        return _repoHint;
    // 安装副本里同步脚本写的"真实仓库根"指针优先
    try {
        const j = JSON.parse(readFileSync(join(pkgRoot, 'config', 'repo-root.json'), 'utf8'));
        if (j && j.root && existsSync(String(j.root))) { _repoHint = String(j.root); return _repoHint; }
    }
    catch { /* 没有指针 */ }
    if (hasRealData(join(pkgRoot, 'dshqqbot')))
        _repoHint = pkgRoot;
    return _repoHint;
}
/**
 * 插件数据根: config.dataRoot(绝对化) > `{cwd}/dshqqbot` > 进程 cwd。
 *
 * 2026-09-12 通用设计(主人要求: **任何用户**用这个插件, 工作目录都要保持干净):
 * 未配置 dataRoot 时**默认**落到 `{cwd}/dshqqbot`, 不再把 `.qqbot / 表情包 / .qqbot-extensions`
 * 直接倒在工作目录里。老用户 cwd 下的旧数据由 migrateLegacyData() 首次启动自动搬进来;
 * 想保留"数据就在工作目录"的老行为, 显式配 `dataRoot: <cwd>` 即可。
 */
export function dataRootOf(config) {
    const r = config && config.dataRoot ? resolve(config.dataRoot) : '';
    if (r)
        return r;
    // ⚠️ cwd 必须绝对化：安卓/设置页可能给出 "storage\emulated\0\大肥鱼" 这种相对路径，
    //    直接 join 会被解析到 process.cwd() 下，凭空多出一套幽灵数据根（issue #18）。
    const cwdRoot = join(absCwdOf(config && config.cwd) || process.cwd(), DEFAULT_DATA_SUBDIR);
    // 2026-12-01：回退决策要缓存 —— 这个函数每条消息都会调，而 hasRealData 是 3 次 statSync；
    //   不缓存还会把「自动改用仓库数据根」的 warn 每轮刷一遍。
    const cached = _fallbackCache.get(cwdRoot);
    if (cached)
        return cached;
    try {
        const repo = repoRootHint();
        if (repo) {
            const repoData = join(repo, 'dshqqbot');
            if (resolve(repoData) !== resolve(cwdRoot) && hasRealData(repoData) && !hasRealData(cwdRoot)) {
                console.warn(`[data-root] 当前数据根 ${cwdRoot} 是空的，自动改用仓库数据根 ${repoData}（DSH 升级换 profile 后常见；显式配 dataRoot 可覆盖）`);
                const chosen = pickWritableRoot(repoData);
                _fallbackCache.set(cwdRoot, chosen);
                return chosen;
            }
        }
    }
    catch { /* 探测失败按老逻辑 */ }
    const chosen = pickWritableRoot(cwdRoot);
    _fallbackCache.set(cwdRoot, chosen);
    return chosen;
}
/** 图库/台账/活性计数等通用数据目录: config.sticker.dataDir 覆盖 > {dataRoot}/表情包 */
export function stickerDirOf(config) {
    if (config.sticker?.dataDir)
        return config.sticker.dataDir;
    return join(dataRootOf(config), '表情包');
}
/**
 * 启动早期调用(bootstrap 最先、任何数据目录初始化之前):
 * 把 cwd 下的旧数据目录搬进数据根(`{cwd}/dshqqbot` 或显式 dataRoot)。
 * 幂等: 目标已存在则跳过该子目录(视为已迁移/已有新数据), 绝不覆盖。
 */
export function migrateLegacyData(config, logger) {
    // 2026-09-12: 未配置 dataRoot 时现在**也有**默认数据根(`{cwd}/dshqqbot`) → 旧数据同样要搬;
    // 只有用户把 dataRoot 显式指到 cwd 本身(想保持旧行为)时, 下面的 srcBase === root 会自然跳过。
    const root = resolve(dataRootOf(config));
    const srcBase = config.cwd ? resolve(config.cwd) : process.cwd();
    if (srcBase === root)
        return;
    for (const sub of DATA_SUBDIRS) {
        const from = join(srcBase, sub);
        const to = join(root, sub);
        try {
            if (!existsSync(from))
                continue;
            if (existsSync(to)) {
                logger?.warn(`[data-root] ${sub}: 目标已存在, 保留 ${to}(跳过迁移)`);
                continue;
            }
            mkdirSync(root, { recursive: true });
            renameSync(from, to);
            logger?.info(`[data-root] 已迁移 ${from} → ${to}`);
        }
        catch (err) {
            logger?.warn(`[data-root] 迁移 ${sub} 失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}
//# sourceMappingURL=data-root.js.map