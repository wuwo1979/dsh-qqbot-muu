/**
 * paths.js — 全项目「根目录 / 外部依赖位置」的唯一来源（路径中心化）
 *
 * 为什么要有这个文件（2026-12-04）：
 *   在这之前，"包根"和"真仓库根"至少被推导了三遍 ——
 *     dist/config.js、dist/features/local-models.js、dist/gateway/bootstrap.js
 *   各写一套，改一处漏两处；出图脚本、模型目录、产物目录就分别指着不同的根。
 *   这里把它们收成一个叶子模块（只依赖 node 内置），谁需要就 import，别再自己算。
 *
 * 语义（三种安装形态都要成立）：
 *   ① 源码直跑：PKG_ROOT = REPO_ROOT = 仓库根
 *   ② pnpm 装进 DSH profile：PKG_ROOT = node_modules/<pkg>，REPO_ROOT 由 config/repo-root.json 指回真仓库
 *   ③ 纯 npm 发布包：没有真仓库，REPO_ROOT 回落到 PKG_ROOT（包内自带 scripts/**）
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

/** 包根。dist/shared → 上两级。 */
export const PKG_ROOT = (() => {
    try {
        return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    }
    catch {
        return process.cwd();
    }
})();

/** 真仓库根：安装副本里 scripts/、.models/、.venv-draw/ 只在真仓库。 */
export const REPO_ROOT = (() => {
    try {
        const j = JSON.parse(readFileSync(join(PKG_ROOT, 'config', 'repo-root.json'), 'utf8'));
        if (j && j.root && existsSync(String(j.root)))
            return String(j.root);
    }
    catch { /* 没有指针就是源码直跑 / 纯发布包 */ }
    // 环境变量兜底：容器/CI 里可以用 QQBOT_REPO_ROOT 指到挂载目录
    const env = String(process.env.QQBOT_REPO_ROOT || '').trim();
    if (env) {
        try {
            if (existsSync(env))
                return env;
        }
        catch { /* ignore */ }
    }
    return PKG_ROOT;
})();

/** scripts/ 所在根：真仓库优先，其次包内（files 已包含 scripts/**）。 */
export const SCRIPTS_ROOT = (() => {
    const cands = [String(process.env.QQBOT_REPO_ROOT || '').trim(), String(process.env.QQBOT_ROOT || '').trim(), REPO_ROOT, PKG_ROOT].filter(Boolean);
    for (const c of cands) {
        try {
            if (existsSync(join(c, 'scripts')))
                return c;
        }
        catch { /* ignore */ }
    }
    return REPO_ROOT;
})();

/**
 * DSH 宿主的候选家目录（按新→旧）。
 * 2026-12-04：DSH 0.14 把设置从 ~/.dsh 搬到 %APPDATA%/dsh-desktop/harness；
 * 非 Windows 没有 %APPDATA%，之前会直接掉回 ~/.dsh 导致读不到设置。
 * Go 版/自定义 harness 只要设 QQBOT_DSH_HOME 或 DSH_HOME 即可，不用改代码。
 */
export function dshHomeCandidates() {
    const out = [];
    const push = (p) => {
        const v = String(p || '').trim();
        if (v && !out.includes(v))
            out.push(v);
    };
    push(process.env.QQBOT_DSH_HOME);
    const appData = String(process.env.APPDATA || '').trim();
    if (appData)
        push(join(appData, 'dsh-desktop', 'harness'));
    push(process.env.DSH_HOME);
    const xdg = String(process.env.XDG_CONFIG_HOME || '').trim();
    if (xdg)
        push(join(xdg, 'dsh-desktop', 'harness'));
    try { push(join(homedir(), '.config', 'dsh-desktop', 'harness')); } catch { /* ignore */ }
    try { push(join(homedir(), '.dsh')); } catch { /* ignore */ }
    return out;
}

/** 第一个真实存在的 DSH 家目录（都不存在就交回仓库根，至少路径可拼） */
export function dshHome() {
    for (const c of dshHomeCandidates()) {
        try {
            if (existsSync(c))
                return c;
        }
        catch { /* ignore */ }
    }
    return PKG_ROOT;
}

/** 统一产出根：任何形式产出的图/视频/音频/文本只落这里，不再各占一块。 */
export const OUT_ROOT = join(PKG_ROOT, 'out');

/**
 * 可选的本机 Python 候选（2026-12-14）：把作者机器的 conda 路径从代码搬到
 * 不入库的 config/local-python.json，既保留本机行为，又不把硬编码路径带进发布包。
 * 文件格式：{ "candidates": ["E:/Anaconda/envs/ai25/python.exe"] }
 */
function localPythonCandidates() {
    const out = [];
    for (const root of [PKG_ROOT, REPO_ROOT]) {
        try {
            const j = JSON.parse(readFileSync(join(root, 'config', 'local-python.json'), 'utf8'));
            if (Array.isArray(j?.candidates))
                for (const c of j.candidates) {
                    if (typeof c !== 'string' || !c.trim())
                        continue;
                    const v = c.trim();
                    // 2026-12-19：只有带路径分隔符的相对值才按仓库根展开；
                    // 裸命令名（python / py -3）保持原样交给 PATH 解析
                    const isBare = !/[\\/]/.test(v);
                    out.push(isBare || isAbsolute(v) ? v : join(root, v));
                }
        }
        catch { /* 没配置就用系统 python */ }
    }
    return out;
}

/**
 * Python 解释器候选（按顺序试，第一个存在的胜出）。
 * 本机的 conda 路径放 config/local-python.json（不入库），别的用户机器上自动落到 python3 / python。
 * 想指定自己的解释器：设环境变量 QQBOT_PYTHON。
 */
export function pythonCandidates(extra = []) {
    const env = String(process.env.QQBOT_PYTHON || '').trim();
    // 2026-12-19：仓库自带的 .venv-draw 优先，本机配置次之，PATH 最后
    const venv = [join(REPO_ROOT, '.venv-draw', 'Scripts', 'python.exe'), join(REPO_ROOT, '.venv-draw', 'bin', 'python')]
        .filter((p) => { try { return existsSync(p); } catch { return false; } });
    const list = [env, ...extra, ...venv, ...localPythonCandidates(), 'python3', 'python'].filter(Boolean);
    return [...new Set(list)];
}

/** 挑第一个存在的解释器（找不到就交回 python，让 spawn 报 ENOENT 而不是静默走错） */
export function pickPython(extra = []) {
    for (const p of pythonCandidates(extra)) {
        if (p === 'python' || p === 'python3')
            continue;
        try {
            if (existsSync(p))
                return p;
        }
        catch { /* ignore */ }
    }
    // Windows 上通常只有 python，Unix 上通常只有 python3
    return process.platform === 'win32' ? 'python' : 'python3';
}
