/**
 * settings-io.js — 找到 dsh 的 qqbot 设置文件（2026-12-01）
 *
 * 背景：DSH Desktop 0.14 把 profile 从 `web` 换成 `desktop`，设置数据也从
 *   `~/.dsh/qqbot-settings/<profile>/<ns>.json`
 * 搬到了
 *   `%APPDATA%/dsh-desktop/harness/qqbot-settings/<profile>/<ns>.json`
 *
 * 插件里还有几处写死 `~/.dsh/.../web` 的读法（autoRecall 热读、autoRecall 工具），
 * 升级后全部读到"文件不存在"。这里统一解析：环境变量 > AppData harness > ~/.dsh。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * dsh home（能直接拼 `qqbot-settings/…` 的那一层）。
 * DSH Desktop 0.14 的真实位置是 `%APPDATA%/dsh-desktop/harness`，而环境变量 DSH_HOME
 * 只在 shell/工具调用时临时注入，插件进程里通常是空 —— 以前这里回落 ~/.dsh 就永远读不到设置。
 */
export function settingsHome() {
    const appData = String(process.env.APPDATA || '').trim();
    if (appData) {
        const h = join(appData, 'dsh-desktop', 'harness');
        try { if (existsSync(join(h, 'qqbot-settings'))) return h; } catch { /* ignore */ }
    }
    const dshHome = String(process.env.DSH_HOME || '').trim();
    if (dshHome) {
        try { if (existsSync(join(dshHome, 'qqbot-settings'))) return dshHome; } catch { /* ignore */ }
    }
    try { return join(homedir(), '.dsh'); } catch { return process.cwd(); }
}

/** 可能的 settings 根目录（按新→旧） */export function settingsRoots() {
    const out = [];
    const appData = String(process.env.APPDATA || '').trim();
    if (appData) out.push(join(appData, 'dsh-desktop', 'harness', 'qqbot-settings'));
    const dshHome = String(process.env.DSH_HOME || '').trim();
    if (dshHome) out.push(join(dshHome, 'qqbot-settings'));
    try { out.push(join(homedir(), '.dsh', 'qqbot-settings')); } catch { /* ignore */ }
    return out.filter((p) => { try { return existsSync(p); } catch { return false; } });
}

/** 该目录下最新修改的 im-qqbot-*.json（同一 profile 里可能有多个命名空间） */
function newestNsFile(dir) {
    try {
        const cands = readdirSync(dir).filter((f) => /^im-qqbot-.*\.json$/.test(f));
        if (!cands.length) return '';
        cands.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
        return join(dir, String(cands[0]));
    } catch { return ''; }
}

/**
 * 找设置文件：`ns` 精确命中优先；找不到再退到该 profile 下最新的 im-qqbot-*.json。
 * @param {string} ns 例如 'im-qqbot' / 'im-qqbot-2'
 * @returns {string} 绝对路径；找不到返回 ''
 */
export function findSettingsFile(ns) {
    const name = String(ns || 'im-qqbot').replace(/\.json$/i, '');
    const profEnv = String(process.env.DSH_PROFILE || '').trim();
    for (const root of settingsRoots()) {
        let profiles = [];
        try { profiles = readdirSync(root).filter((p) => { try { return statSync(join(root, p)).isDirectory(); } catch { return false; } }); }
        catch { continue; }
        // 显式 DSH_PROFILE 优先，其余按“布局新→旧”：desktop 先于 web
        profiles.sort((a, b) => {
            const rank = (x) => (x === profEnv ? 0 : x === 'desktop' ? 1 : x === 'web' ? 2 : 3);
            return rank(a) - rank(b);
        });
        for (const p of profiles) {
            const dir = join(root, p);
            const exact = join(dir, name + '.json');
            if (existsSync(exact)) return exact;
        }
        // 没精确命中：取任意 profile 下最新的（老配置命名不稳定时兜底）
        for (const p of profiles) {
            const f = newestNsFile(join(root, p));
            if (f) return f;
        }
    }
    return '';
}
