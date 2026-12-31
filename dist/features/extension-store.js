/**
 * extension-store.ts — 用户扩展注册表(Phase 4 P4.1, 2026-09-08)
 *
 * 目的: 让用户/AI 能写【自定义斜杠命令】存在【插件包之外】的扩展目录,
 * 插件 npm 升级只换"引擎"(node_modules), 扩展目录永不覆盖 —— 用户资产与代码分离。
 *
 * 扩展目录(每账号独立, 与表情包/定时同理念): {config.cwd}/.qqbot-extensions/commands/*.js
 * 扩展文件格式(ESM, 与 SDK SlashCommand 对齐):
 *   export default {
 *     name: 'hello',                    // 或 name: ['hello','hi'](别名)
 *     description: '打招呼',
 *     usage: '/hello [名字]',
 *     handler: (ctx) => '你好呀~',       // 返回 string 或 {kind:'noop'}
 *   };
 *
 * 加载策略: 启动时同步列目录 + 逐个动态 import(fail-soft: 坏文件跳过不拖垮插件);
 * 注册接点: middleware-setup 把 loadExtensionCommands() 结果并入 buildCommandList →
 * 群聊前置解析 cmdMap + SDK slash 都覆盖 → /命令 重启后即用(宿主有 /bot-restart 一键重启)。
 * 热刷(不重启)留给 P4.2 dock 管理 UI。
 */
import { readdirSync, statSync, existsSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { absCwdOf } from '../util/abs-path.js';
import { scanExtFiles, isExtDisabled } from './ext-packs.js';
import { join, extname, dirname, basename, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
/** 扩展命令目录名(相对 cwd) */
export const EXT_COMMANDS_SUBDIR = join('.qqbot-extensions', 'commands');
/** 扩展工具目录名(相对 cwd) */
export const EXT_TOOLS_SUBDIR = join('.qqbot-extensions', 'tools');
/** botplay 自定义事件目录名(相对数据根; 2026-10-05 第三套扩展) */
export const EXT_BOTPLAY_SUBDIR = join('.qqbot-extensions', 'botplay');
/**
 * 启动钩子目录名(相对数据根; 2026-10-12 第四套扩展)。
 * 与前几套的区别: 钩子**不需要任何人触发** —— 插件启动(apply)时自动跑一次。
 * 引擎在 features/ext-hooks.ts(本文件只提供目录常量, 免得两边各写一份字符串写歪)。
 */
export const EXT_HOOKS_SUBDIR = join('.qqbot-extensions', 'hooks');
/**
 * 入站中间件目录名(相对数据根; 2026-10-12 第五套扩展)。
 * 与前几套的区别: 入站扩展**每条消息都跑一遍**, 且能读到/改写 ctx.state.mention、
 * 甚至不调 next() 把这条整条拦掉 —— 它是"影响入站"的扩展点。
 * 引擎在 features/ext-inbound.ts(本文件只提供目录常量, 免得两边各写一份字符串写歪)。
 */
export const EXT_INBOUND_SUBDIR = join('.qqbot-extensions', 'inbound');
/** 扩展文件允许的扩展名 */
const ALLOWED_EXT = new Set(['.js', '.mjs', '.cjs']);
/**
 * 扩展文件版本号(取文件 mtime)。
 * 2026-09-15 修复内存泄漏: 原用时间戳 query 做 cache-bust, 每次调用都生成全新 URL,
 * Node 的 ESM 模块注册表(ModuleMap)对每个 URL 永久强引用, 旧模块实例无法被 GC ——
 * 长时间运行(每次消息 mount / hotReload)会持续吃内存直至 OOM。
 * 改为按 mtime: 文件未改动 → URL 相同 → 复用缓存模块; 改动后自动加载新版本。
 *
 * 2026-12-24 补充: 只用**入口文件**的 mtime 不够, 有两个漏判:
 *   ① 只改入口依赖的 lib/*.mjs, 入口 mtime 不变 → 仍命中旧缓存, 读到旧逻辑;
 *   ② 用相同 mtime 替换入口(打包/解压/git checkout 常见) → 内容变了却仍命中旧缓存。
 * 因此版本号改为 **内容指纹**: 入口 + 它所在的扩展树里被 import 到的本地文件一起算哈希。
 * 关键: 内容没变时哈希完全稳定 → URL 不再无限增殖, 不会退回 OOM 老路。
 */
function fileVersion(p) {
    try {
        return String(Math.floor(statSync(p).mtimeMs));
    }
    catch {
        return String(Date.now());
    }
}
/** 读文件内容哈希(失败返回 null) */
function sha1Of(p) {
    try {
        return createHash('sha1').update(readFileSync(p)).digest('hex');
    }
    catch {
        return null;
    }
}
/**
 * 从入口源码里提取相对 import/require 目标(只做静态字符串匹配, 解析失败不影响加载)。
 * 不引第三方解析器: 扩展是我们自己写的, 相对导入就是 `from './x.mjs'` 这几种写法。
 */
function localSpecifiers(src) {
    const out = new Set();
    const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src))) out.add(m[1]);
    return out;
}
const _treeVerCache = new Map();
/**
 * 依赖文件路径(小写) → 内容哈希。
 *
 * 为什么要它: 光把**入口**的 URL 加上内容指纹还不够。Node 的 ESM 解析器对
 * 入口 `import '../lib/shared.mjs'` 会按**依赖自己的 URL**(不带我们的 query)去缓存 ——
 * 所以入口换了 key, 依赖仍是旧实例, 改了 lib 依旧读到旧逻辑。
 * 这里登记树的依赖哈希, 由 registerDepLoader() 在解析时把 `?v=<该依赖自身的哈希>`
 * 注入到依赖 URL 上; 依赖内容没变 → 哈希不变 → 仍是同一个 URL, 不会漏内存。
 */
const _depHashByPath = new Map();
/** 调试用: 导出当前登记的依赖路径(排查缓存键问题) */
export function __debugDepPaths() {
    return [..._depHashByPath.keys()];
}
/**
 * 扩展模块的缓存键: 入口内容 + 其扩展树内被引用的本地依赖内容。
 * 只在该扩展根目录内解析依赖(向上找 `.qqbot-extensions` 或 `commands`/`tools` 的父目录),
 * 碰到 node_modules / 非 js 一律忽略, 避免把整棵树都拖进来算哈希。
 * 结果按「入口路径 → 指纹」缓存, 同一轮重复 mount 只算一次, 不额外占内存。
 */
export function treeVersion(entryAbs) {
    try {
        const entryHash = sha1Of(entryAbs);
        if (!entryHash) return fileVersion(entryAbs);
        // 扩展根: 入口所在目录往上, 取到 ".qqbot-extensions" 那一层(或入口目录本身)
        let rootDir = dirname(entryAbs);
        for (let i = 0; i < 4; i++) {
            if (basename(rootDir) === '.qqbot-extensions') break;
            const up = dirname(rootDir);
            if (!up || up === rootDir) break;
            rootDir = up;
        }
        const seen = new Set();
        const queue = [entryAbs];
        const parts = [entryHash];
        let budget = 64;      // 硬上限: 单个扩展最多探 64 个依赖文件
        while (queue.length && budget-- > 0) {
            const cur = queue.shift();
            if (!cur || seen.has(cur)) continue;
            seen.add(cur);
            let src = '';
            try { src = readFileSync(cur, 'utf8'); } catch { continue; }
            for (const spec of localSpecifiers(src)) {
                let target = resolve(dirname(cur), spec.split('?')[0]);
                // 允许省略扩展名: 试 .mjs/.js/.cjs
                if (!existsSync(target)) {
                    const hit = ['.mjs', '.js', '.cjs'].map((e) => target + e).find((x) => existsSync(x));
                    if (!hit) continue;
                    target = hit;
                }
                if (!target.startsWith(join(rootDir, '/'))) continue;  // 出树的不管
                if (target.slice(rootDir.length).split(/[\\/]/).includes('node_modules')) continue;
                const h = sha1Of(target);
                if (!h) continue;
                // 统一成 loader 侧的比较格式: 正斜杠 + 去盘符前导斜杠。
                // Windows 大小写不敏感才转小写; Linux/macOS 路径大小写敏感, 整体转小写
                // 会让 loader 里的 hashOf 读不到文件, 依赖版本钩子静默失效。
                const depKey = process.platform === 'win32' ? target.toLowerCase().replace(/\\/g, '/') : target.replace(/\\/g, '/');
                _depHashByPath.set(depKey, h);
                parts.push(depKey + ':' + h);
                queue.push(target);
            }
        }
        const fp = createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
        _treeVerCache.set(entryAbs, fp);
        return fp;
    }
    catch {
        return fileVersion(entryAbs);
    }
}
// 只处理扩展内相对 ESM。按子树指纹复用共享依赖，避免不同工具各建一份单例。
const DEP_LOADER_SRC = [
    'let fingerprint;',
    'export async function initialize(data) { fingerprint = (await import(data.source)).treeVersion; }',
    'function norm(u) {',
    '  let p = decodeURIComponent(u.pathname);',
    '  if (/^\\/[A-Za-z]:/.test(p)) p = p.slice(1);',
    '  p = p.replace(/\\\\/g, "/");',
    '  return process.platform === "win32" ? p.toLowerCase() : p;',
    '}',
    'export async function resolve(spec, ctx, next) {',
    '  const r = await next(spec, ctx);',
    '  try {',
    '    if (!r || !r.url || !r.url.startsWith("file:") || r.url.includes("?v=")) return r;',
    '    const p = norm(new URL(r.url));',
    '    const parent = new URL(ctx.parentURL);',
    '    const v = parent.searchParams.get("v");',
    '    const marker = "/.qqbot-extensions/";',
    '    const from = norm(parent), at = from.lastIndexOf(marker);',
    '    if (!v || at < 0 || !spec.startsWith(".") || !p.startsWith(from.slice(0,at+marker.length)) || p.slice(at).includes("/node_modules/") || !/\\.m?js$/.test(p)) return r;',
    '    const h = fingerprint(p);',
    '    if (!h) return r;',
    '    const u = new URL(r.url); u.searchParams.set("v",h); return { ...r, shortCircuit: true, url:u.href };',
    '  } catch { return r; }',
    '}',
].join('\n');
let _depLoaderReady = null;
async function ensureDepLoader() {
    if (_depLoaderReady !== null) return _depLoaderReady;
    _depLoaderReady = (async () => {
        try {
            const Module = await import('node:module');
            const register = Module.register || Module.default?.register;
            if (typeof register !== 'function') return false;
            const href = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(DEP_LOADER_SRC);
            await register(href, import.meta.url, { data: { source: import.meta.url } });
            return true;
        }
        catch {
            return false;   // 降级: 只按入口指纹失效
        }
    })();
    return _depLoaderReady;
}
/** 归一化为 SDK SlashCommand: 支持 default 导出 或 具名 name/handler */
function normalizeModule(mod, file, logger) {
    try {
        const m = mod?.default ?? mod;
        const obj = m;
        if (!obj || typeof obj !== 'object') {
            logger.warn(`[ext] ${file}: 导出不是对象, 跳过`);
            return null;
        }
        const names = Array.isArray(obj.name) ? obj.name : [obj.name ?? ''];
        const finalNames = [...names, ...(Array.isArray(obj.aliases) ? obj.aliases : [])].filter(Boolean);
        if (finalNames.length === 0 || typeof obj.handler !== 'function') {
            logger.warn(`[ext] ${file}: 缺 name 或 handler, 跳过`);
            return null;
        }
        // 官方 SDK 的 SlashCommand 没有 onInteraction 字段 ⇒ 用**交叉类型**挂上去（不改第三方）。
        // 这样「扩展命令」也能像「扩展工具」那样收 `ext:<名字>:<卡id>:<按钮id>` 按钮回调。
        const cmd = {
            name: finalNames.length > 1 ? finalNames : finalNames[0],
            description: String(obj.description ?? '自定义扩展命令'),
            handler: obj.handler,
            // 2026-10-24：记住来源文件，供执行时把「该扩展自己的设置」塞进 ctx.config
            __file: file,
        };
        if (obj.usage)
            cmd.usage = obj.usage;
        if (typeof obj.authorized === 'function')
            cmd.authorized = obj.authorized;
        if (typeof obj.onInteraction === 'function')
            cmd.onInteraction = obj.onInteraction;
        return cmd;
    }
    catch (err) {
        logger.warn(`[ext] ${file}: 归一化失败 ${err instanceof Error ? err.message : String(err)}`);
        return null;
    }
}
/**
 * 扫描并加载扩展命令目录下的全部命令。
 * fail-soft: 单个文件坏/抛错只记日志, 不影响其它扩展与插件本体。
 */
export async function loadExtensionCommands(cwd, logger) {
    // ★ 2026-10-24：内置 commands 目录 + 所有扩展包的 commands/
    const base = cwd || process.cwd();
    await ensureDepLoader();
    const hits = scanExtFiles(base, 'commands', ALLOWED_EXT);
    const out = [];
    for (const hit of hits) {
        const f = hit.name;
        const abs = hit.abs;
        try {
            // Windows 绝对路径必须转 file:// URL 再动态 import(版本号=mtime, 见 fileVersion)
            const url = pathToFileURL(abs).href + `?v=${treeVersion(abs)}`;
            const mod = await import(url);
            const cmd = normalizeModule(mod, f, logger);
            if (cmd) {
                out.push(cmd);
                logger.info(`[ext] 已加载扩展命令: ${f} → /${Array.isArray(cmd.name) ? cmd.name.join('|') : cmd.name}`);
            }
        }
        catch (err) {
            logger.warn(`[ext] ${f} 加载失败(已跳过, 不影响其它): ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return out;
}
/** 扩展目录路径(cwd 不存在时 undefined; dock/工具展示用) */
export function extensionCommandsDir(cwd) {
    return cwd ? join(cwd, EXT_COMMANDS_SUBDIR) : join(process.cwd(), EXT_COMMANDS_SUBDIR);
}
/** 扩展工具目录路径(dock/工具展示用) */
export function extensionToolsDir(cwd) {
    return cwd ? join(absCwdOf(cwd) || cwd, EXT_TOOLS_SUBDIR) : join(process.cwd(), EXT_TOOLS_SUBDIR);
}
function normalizeToolModule(mod, file, logger) {
    try {
        const m = mod?.default ?? mod;
        const obj = m;
        const name = String(obj?.name ?? '').trim();
        if (!name || typeof obj?.run !== 'function') {
            logger.warn(`[ext-tool] ${file}: 缺 name 或 run, 跳过`);
            return null;
        }
        const onInteraction = typeof obj?.onInteraction === 'function' ? obj.onInteraction : undefined;
        return {
            file,
            name,
            description: String(obj.description ?? '用户扩展工具'),
            inputSchema: obj.inputSchema ?? obj.parameters ?? {},
            run: obj.run,
            // 有才挂：让"不接收交互的工具"与老版本行为完全一致
            ...(onInteraction ? { onInteraction } : {}),
            // 同上：不声明 expose 的工具，行为与老版本一模一样
            ...(obj?.expose === 'all' ? { expose: 'all' } : {}),
        };
    }
    catch (err) {
        logger.warn(`[ext-tool] ${file}: 归一化失败 ${err instanceof Error ? err.message : String(err)}`);
        return null;
    }
}
/** 扫描并加载扩展工具目录(P4.2; 由 channel-tools 在注册时调用) */
const lastGoodTools = new Map();
export async function loadExtensionTools(cwd, logger) {
    // ★ 2026-10-24：内置 tools 目录 + 所有扩展包的 tools/（cwd 实参 = 插件数据根 dataRoot）
    const base = cwd || process.cwd();
    const hits = scanExtFiles(base, 'tools', ALLOWED_EXT);
    const out = [];
    await ensureDepLoader();
    const current = new Map();
    const previous = lastGoodTools.get(base);
    for (const {name:f,abs} of hits) {
        try {
            // 停用清单参与装载：停用的工具不再进入可调用集合。
            if (isExtDisabled(base, abs)) continue;
            const version = treeVersion(abs);
            const mod = await import(pathToFileURL(abs).href + '?v=' + version);
            const def = normalizeToolModule(mod, f, logger);
            if (!def) throw Error('工具定义无效');
            // 记录真实文件路径：全局 expose 工具停用/删除后的回收、以及按作用域 deny 都需要它。
            def.abs = abs;
            // 旧实例也必须在每次实际调用前按 Bot 根复核停用状态，停用后不再执行原函数副作用。
            const _origRun = def.run;
            def.run = function (...args) {
                try { if (isExtDisabled(base, abs)) return { ok: false, msg: '工具已停用' }; } catch { /* 检查失败按可用处理 */ }
                return _origRun.apply(this, args);
            };
            if (typeof def.onInteraction === 'function') {
                const _origInteract = def.onInteraction;
                def.onInteraction = function (...args) {
                    try { if (isExtDisabled(base, abs)) return { ok: false, msg: '工具已停用' }; } catch { /* ignore */ }
                    return _origInteract.apply(this, args);
                };
            }
            // 注册表用数值比较。取 52 位，避免 JS 整数精度丢失。
            def.mtime = Number.parseInt(version.slice(0,13),16) || 0;
            current.set(abs,def);
            out.push(def);
        } catch (err) {
            const old = previous?.get(abs);
            if (old) { current.set(abs,old); out.push(old); }
            logger.warn(`[ext-tool] ${f} 加载失败(${old?'保留上一可用版本':'跳过'}): ${err instanceof Error?err.message:String(err)}`);
        }
    }
    lastGoodTools.set(base,current);
    return out;
}
// ── botplay 自定义事件模块(2026-10-05) ─────────────────────────────────
// 契约与 ctx 能力见 features/botplay-ext.ts 头部注释; 这里只负责"按文件名加载一个模块"。
// 与上面两套扩展的两点不同(为什么不能直接复用 loadExtensionTools):
//   ① 扫描根是**数据根**(dataRoot)不是 agent cwd —— botplay 事件本身就是 dataRoot 下的文件;
//   ② 是"按需单文件加载"(事件 JSON 的 file 字段点名), 而且**必须能把错误带回去给面板**,
//      所以这里不做 fail-soft 吞错: 抛出/返回 error 由调用方(botplay 控制器)决定降级方式。
/** botplay 自定义事件模块目录(相对数据根) */
export function botplayExtensionsDir(dataRoot) {
    return join(dataRoot, EXT_BOTPLAY_SUBDIR);
}
/**
 * 文件名安全校验(防 `../` 逃逸出扩展目录):
 * 只允许"纯文件名", 不允许任何路径分隔符(Windows 反斜杠也算)。
 * 说明: 允许子目录会带来逃逸面, 而主人的使用场景(一个事件一个模块)根本不需要子目录。
 */
export function safeBotplayFileName(file) {
    const f = String(file ?? '').trim();
    if (!f)
        return null;
    if (f.includes('/') || f.includes('\\') || f.includes('..'))
        return null;
    if (!/^[A-Za-z0-9._@-]+$/.test(f))
        return null;
    if (!ALLOWED_EXT.has(extname(f).toLowerCase()))
        return null;
    return f;
}
/** 校验模块至少导出了一个钩子(全空的模块必然是写错了, 早点报错比静默不响应好) */
const BOTPLAY_HOOKS = ['onInit', 'onClick', 'onTick', 'onExpire', 'onDispose'];
function normalizeBotplayModule(mod) {
    const m = (mod?.default ?? mod);
    if (!m || typeof m !== 'object')
        return { error: '模块没有 default 导出对象(应 export default { onInit, onClick, … })' };
    const hooks = BOTPLAY_HOOKS.filter((h) => typeof m[h] === 'function');
    if (hooks.length === 0) {
        return { error: `模块没有导出任何钩子(至少要有 ${BOTPLAY_HOOKS.join(' / ')} 之一)` };
    }
    return { mod: m, name: String(m.name ?? '').trim() };
}
/**
 * 加载(或热重载)一个 botplay 自定义事件模块。
 *
 * 热重载靠 `?v=<mtime>` 做 cache-bust —— 与 extension-store 的 fileVersion 同款
 * (⚠️ 别改回时间戳: 每次新 URL 会让 Node ESM ModuleMap 永久强引用旧模块, 长跑吃内存直至 OOM,
 *  2026-09-15 那次扩展工具内存泄漏就是这个坑)。
 */
export async function loadBotplayExtensionModule(dataRoot, file, logger) {
    const safe = safeBotplayFileName(file);
    const dir = botplayExtensionsDir(dataRoot);
    if (!safe) {
        return { ok: false, error: `文件名不安全/扩展名不支持: ${file}(只允许 .mjs/.js/.cjs 的纯文件名)`, path: join(dir, String(file ?? '')) };
    }
    const abs = join(dir, safe);
    let mtime = 0;
    try {
        mtime = statSync(abs).mtimeMs;
    }
    catch (err) {
        return {
            ok: false,
            error: `模块文件不存在或读不到: ${abs}(${err instanceof Error ? err.message : String(err)})`,
            path: abs,
        };
    }
    try {
        const url = pathToFileURL(abs).href + `?v=${treeVersion(abs)}`;
        const raw = await import(url);
        const norm = normalizeBotplayModule(raw);
        if ('error' in norm)
            return { ok: false, error: `${safe}: ${norm.error}`, path: abs };
        logger.info(`[botplay-ext] 已加载模块: ${safe} (mtime=${Math.floor(mtime)})`);
        return {
            ok: true,
            loaded: {
                file: safe,
                path: abs,
                mtime: Math.floor(mtime),
                name: norm.name || safe.replace(/\.(mjs?|cjs)$/i, ''),
                mod: norm.mod,
            },
        };
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`[botplay-ext] ${safe} 加载失败: ${msg}`);
        return { ok: false, error: `${safe}: ${msg}`, path: abs };
    }
}
/**
 * 首次运行"送个见面礼"：把本包自带的扩展示例（`examples/ext-tools/*.mjs`）
 * 铺到用户的扩展目录 `{dataRoot}/.qqbot-extensions/tools/`。
 *
 * 场景（2026-10-10 主人定）：新用户装上插件、工作目录里生成 `dshqqbot/` 之后，
 * **不用自己手动搬示例** —— 插件启动时自动铺一份可跑的工具示例进去。
 *
 * ⚠️ 三条纪律：
 *   ① **只补不存在**的文件，绝不覆盖用户改过/写过的同名文件；
 *   ② 失败静默（示例只是见面礼，绝不能影响插件启动）；
 *   ③ 返回本次铺设的数量（便于日志/诊断）。
 */
export function seedExampleTools(dataRoot, logger) {
    let n = 0;
    try {
        // 项目里**所有**扩展示例都要送（2026-10-10 主人定）：工具示例 + botplay 卡片示例
        // 2026-10-12 追加第三套：启动钩子示例（examples/ext-hooks/ → .qqbot-extensions/hooks/）。
        //   与 seed 同一时机铺设 ⇒ **首次安装当次启动就能跑到示例钩子**（不用重启宿主）。
        // 2026-10-12 追加第五套：入站中间件示例（examples/ext-inbound/ → .qqbot-extensions/inbound/）。
        //   ⚠️ 2026-10-12 主人定：**这一套只铺"最无害的那个"** —— 见下面第三个元素（文件名白名单）。
        //   理由：入站扩展能影响**每一条**消息（消灭/改写/禁言），自动铺一个"会真动手"的规则到用户目录
        //   等于替他做决定、还会往他数据目录里写状态文件。示例是给人**看和抄**的，不该自己跑起来。
        const sets = [
            ['../../examples/ext-tools/', join(dataRoot, EXT_TOOLS_SUBDIR)],
            ['../../examples/botplay/', join(dataRoot, EXT_BOTPLAY_SUBDIR)],
            ['../../examples/ext-hooks/', join(dataRoot, EXT_HOOKS_SUBDIR)],
            // 2026-10-13 追加：跨会话**命令**示例（`/子会话` 卡片向导）。
            //   纪律同前：copyExampleTree **只补不存在**，绝不覆盖用户改过的同名命令。
            //   它 import `../tools/session_create.mjs`（同批铺进 tools/），所以两者必须一起发版。
            ['../../examples/ext-commands/', join(dataRoot, EXT_COMMANDS_SUBDIR)],
            //   只铺这一个：它只在"引用一条子会话转发消息"时改一下 @ 判定，不改内容、不写状态、不动手。
            ['../../examples/ext-inbound/', join(dataRoot, EXT_INBOUND_SUBDIR), ['no-wake-on-child-quote.mjs']],
        ];
        // 2026-10-12：改成**递归**铺设（原来 readdirSync 只取直接子文件）。
        //   起因：跨会话工具示例（session_create / session_watch）把可变逻辑放在 `lib/*.mjs` 子目录里
        //   （按 mtime 版本化加载），非递归就只搬主文件、`lib/` 不跟着走 → 用户拿到的是 import 不到库的残废示例。
        //   `lib/` 这类子目录**不参与工具扫描**（扫描只看 tools/ 根下的直接子文件），所以铺进去是安全的。
        for (const [rel, dstDir, allow] of sets) {
            try {
                const srcDir = fileURLToPath(new URL(rel, import.meta.url));
                if (!existsSync(srcDir))
                    continue;
                n += copyExampleTree(srcDir, dstDir, allow);
            }
            catch { /* 单套失败继续下一套 */ }
        }
        if (n > 0)
            logger.info?.(`[ext-tools] 已自动铺 ${n} 个扩展示例（tools + botplay + hooks + inbound）`);
    }
    catch (err) {
        logger.debug?.('[ext-tools] 示例铺设跳过: ' + (err instanceof Error ? err.message : String(err)));
    }
    return n;
}
/**
 * 递归把一个示例目录铺到目标目录，返回本次真正复制的文件数。
 *
 * 纪律与 `seedExampleTools` 一致：**只补不存在**（绝不覆盖用户改过/写过的同名文件）、
 * 任何一步失败都只跳过那一个文件，绝不抛出（示例只是见面礼，不能影响插件启动）。
 *
 * `allowFiles`（可选）：**顶层文件名白名单** —— 只搬名单里的文件，其余跳过。
 * 用于"这一套示例里只有某个是安全的"的场合（见 `seedExampleTools` 里 inbound 那条注释）。
 * 子目录（`lib/` 之类）不受白名单限制，照旧整棵搬。
 */
function copyExampleTree(srcDir, dstDir, allowFiles) {
    let n = 0;
    try {
        mkdirSync(dstDir, { recursive: true });
    }
    catch {
        return 0;
    }
    const entries = (() => {
        try {
            return readdirSync(srcDir, { withFileTypes: true });
        }
        catch {
            return [];
        }
    })();
    for (const ent of entries) {
        const src = join(srcDir, ent.name);
        const dst = join(dstDir, ent.name);
        if (ent.isDirectory()) {
            n += copyExampleTree(src, dst); // 子目录（如 lib/）一并搬
            continue;
        }
        if (allowFiles && !allowFiles.includes(ent.name))
            continue; // ★ 顶层白名单：不在名单里就不搬
        if (!ALLOWED_EXT.has(extname(ent.name).toLowerCase()))
            continue;
        if (existsSync(dst))
            continue; // ★ 不覆盖用户已有的（也就不会重复搬）
        try {
            copyFileSync(src, dst);
            n += 1;
        }
        catch { /* 单个失败继续 */ }
    }
    return n;
}
//# sourceMappingURL=extension-store.js.map
