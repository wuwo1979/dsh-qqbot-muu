/**
 * SettingsReader — settings.yaml 只读解析
 *
 * 从 ~/.dsh/settings.yaml 中读取模型配置信息。
 * 只读，不修改 settings.yaml。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';
import { dshHomeCandidates } from '../shared/paths.js';

/**
 * 读 settings.yaml，并兼容 DSH 内核的「改名 + 搬家」行为。
 *
 * 2026-12-04（别的用户反馈的 bug）：DSH 内核每次启动会把 settings.yaml 改名成
 * settings.yaml.imported 再写一份新的；只认 settings.yaml 的插件就读不到
 * im-qqbot.groupAdmin，owner/群管权限整体失效。
 * 另一处变化：DSH 0.14 起设置根从 ~/.dsh 搬到 %APPDATA%/dsh-desktop/harness，
 * 只认 ~/.dsh 的读法在新版上同样读不到。
 *
 * 现在的做法：把所有候选目录（paths.js dshHomeCandidates + DSH_CONFIG_DIR）里的
 * settings.yaml / settings.yaml.imported / settings.imported / settings.yml 全收进来，
 * 按文件修改时间从新到旧合并（新的优先，旧的只补缺的键）。
 * 改名不改 mtime，所以「刚写的新 settings.yaml」自然排在「被改名的旧 .imported」前面。
 */
export function settingsDir() {
    // 目录本身也可能被宿主改：DSH_HOME / DSH_CONFIG_DIR 优先，其次 ~/.dsh。
    const env = process.env;
    const dir = String(env.DSH_HOME || env.DSH_CONFIG_DIR || '').trim();
    if (dir)
        return dir;
    const cands = dshHomeCandidates();
    for (const c of cands) {
        try {
            if (existsSync(c))
                return c;
        }
        catch { /* ignore */ }
    }
    return cands[0] || resolve('.');
}
/** 所有候选目录（按新→旧），显式指定的环境变量排最前 */
function settingsDirs() {
    const out = [];
    const push = (p) => {
        const v = String(p || '').trim();
        if (v && !out.includes(v))
            out.push(v);
    };
    push(process.env.DSH_CONFIG_DIR);
    push(process.env.DSH_HOME);
    for (const c of dshHomeCandidates())
        push(c);
    push(settingsDir());
    return out;
}
const SETTINGS_NAMES = ['settings.yaml', 'settings.yaml.imported', 'settings.imported', 'settings.yml'];
/** 收集现存候选文件，按 mtime 新→旧 */
function settingsFiles() {
    const list = [];
    const seen = new Set();
    for (const dir of settingsDirs()) {
        for (const name of SETTINGS_NAMES) {
            const f = resolve(dir, name);
            if (seen.has(f))
                continue;
            seen.add(f);
            try {
                if (!existsSync(f))
                    continue;
                list.push({ f, mtime: statSync(f).mtimeMs || 0 });
            }
            catch { /* 没权限 → 跳过 */ }
        }
    }
    list.sort((a, b) => b.mtime - a.mtime);
    return list.map((x) => x.f);
}
function readSettingsMerged() {
    const files = settingsFiles();
    let merged = null;
    let found = false;
    for (const f of files) {
        try {
            const j = yaml.load(readFileSync(f, 'utf8'));
            if (!j || typeof j !== 'object')
                continue;
            found = true;
            merged = merged ? mergeFill(merged, j) : j;
        }
        catch { /* 单个文件坏了不影响其它候选 */ }
    }
    return found ? merged : null;
}

/** 深合并：a 已有的键优先，b 只补 a 缺的（所以 settings.yaml 优先于 .imported） */
function mergeFill(a, b) {
    if (!a || typeof a !== 'object' || !b || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b))
        return a;
    for (const [k, v] of Object.entries(b)) {
        if (a[k] === undefined)
            a[k] = v;
        else if (a[k] && typeof a[k] === 'object' && v && typeof v === 'object')
            mergeFill(a[k], v);
    }
    return a;
}
export class SettingsReader {
    /** settings.yaml 缓存 */
    settingsCache;
    /**
     * 从 settings.yaml 的 agent-default-model 字段读取默认模型路由
     */
    readDefaultRoute() {
        const settings = this.loadSettings();
        if (!settings)
            return undefined;
        const defaultModel = settings['agent-default-model'];
        if (defaultModel?.provider && defaultModel?.model) {
            return { provider: defaultModel.provider, model: defaultModel.model };
        }
        return undefined;
    }
    /**
     * 列出 settings.yaml 中配置的所有模型
     */
    readModels() {
        const settings = this.loadSettings();
        if (!settings)
            return [];
        const models = [];
        const llmPiAi = settings['llm-pi-ai'];
        if (llmPiAi?.providers) {
            for (const [providerName, providerConfig] of Object.entries(llmPiAi.providers)) {
                if (Array.isArray(providerConfig?.models)) {
                    for (const m of providerConfig.models) {
                        if (m.id) {
                            models.push({ provider: providerName, id: m.id, name: m.name || undefined });
                        }
                    }
                }
            }
        }
        return models;
    }
    /**
     * 列出 settings.yaml 中配置的 provider 名称
     */
    readProviders() {
        const settings = this.loadSettings();
        const llmPiAi = settings?.['llm-pi-ai'];
        return llmPiAi?.providers ? Object.keys(llmPiAi.providers) : [];
    }
    /**
     * 从 settings.yaml 的 <ns> 段读取 groupAdmin 配置。
     * 解决"QQBot 构造时 intents 一次性读取"的时序坑: settings 服务的 Web 可视化配置
     * (写 settings.yaml)是异步注入, 晚于 gateway 构造 → 启动期读文件才能在构造前拿到值。
     * 返回 undefined = settings.yaml 无该 ns 或 ns 无 groupAdmin。
     */
    readGroupAdmin(ns) {
        const settings = this.loadSettings();
        if (!settings)
            return undefined;
        const nsBlock = settings[ns];
        const ga = nsBlock?.groupAdmin;
        return ga && typeof ga === 'object' ? ga : undefined;
    }
    /**
     * 从 settings.yaml 的 <ns> 段读取群守则 groupPrompt(热更新用)。
     * fresh=true 时绕过缓存现读磁盘(每次 system prompt 渲染调用, 使 Web 改完即时生效);
     * 返回 undefined = 无该 ns / 无 groupPrompt / 空串。
     */
    readGroupPrompt(ns, fresh = false) {
        const settings = this.loadSettings(fresh);
        if (!settings)
            return undefined;
        const nsBlock = settings[ns];
        const gp = nsBlock?.groupPrompt;
        return typeof gp === 'string' && gp.trim() ? gp.trim() : undefined;
    }
    loadSettings(fresh = false) {
        if (!fresh && this.settingsCache !== undefined)
            return this.settingsCache;
        try {
            this.settingsCache = readSettingsMerged();
            return this.settingsCache;
        }
        catch {
            this.settingsCache = null;
            return null;
        }
    }
}
//# sourceMappingURL=settings-reader.js.map