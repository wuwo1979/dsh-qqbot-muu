/**
 * rotate-config.js — 会话轮数配置的唯一规则（v22）
 *
 * 产品口径（2026-12-26）：
 *   · 任务型合法范围 600–800，默认 700；
 *   · 聊天型合法范围 1000–1200，默认 1100；
 *   · 两端包含；轮数默认只作提醒/最小样本门槛（pressure-first），显式 strictTurns 才作硬上限；
 *   · 旧安装里的越界旧默认（任务 60/150/250、聊天 600）迁移到新默认；
 *   · 合法范围内的用户自定义值保留（例如聊天 1000 是合法下界，不擅自覆盖）。
 */

export const ROTATE_TURN_RANGES = Object.freeze({
    task: Object.freeze({ min: 600, max: 800, default: 700 }),
    chat: Object.freeze({ min: 1000, max: 1200, default: 1100 }),
});

// 历史版本写入过/框架填入过的旧默认（仅用于旧配置迁移判断）
const LEGACY_TURN_VALUES = Object.freeze({
    task: [60, 150, 250],
    chat: [600],
});

/**
 * 校验/规范化轮数设置。
 * @param {'task'|'chat'} mode
 * @param {unknown} raw
 * @param {{allowLegacy?: boolean}} opts allowLegacy=true 用于读取旧配置的运行时；false 用于设置页新保存
 * @returns {{ok:boolean, value:number, source:'default'|'config'|'migrated-legacy'|'clamped'|'invalid', warning:string, migratedFrom?:number, error?:string}}
 */
export function normalizeTurnLimit(mode, raw, { allowLegacy = false } = {}) {
    const r = ROTATE_TURN_RANGES[mode === 'task' ? 'task' : 'chat'];
    const empty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
    if (empty)
        return { ok: true, value: r.default, source: 'default', warning: '' };
    const num = typeof raw === 'number' ? raw : NaN;
    const isInt = Number.isFinite(num) && Number.isInteger(num);
    if (!isInt) {
        const warning = `轮数设置必须为整数，收到 ${JSON.stringify(raw)}；已${allowLegacy ? '回退默认值' : '拒绝保存'} ${r.default}`;
        if (!allowLegacy)
            return { ok: false, value: r.default, source: 'invalid', warning, error: warning };
        return { ok: true, value: r.default, source: 'invalid', warning };
    }
    if (num >= r.min && num <= r.max)
        return { ok: true, value: num, source: 'config', warning: '' };
    if (!allowLegacy) {
        const error = `${mode === 'task' ? '任务型' : '聊天型'}轮数必须在 ${r.min}–${r.max} 之间（含端点），收到 ${num}`;
        return { ok: false, value: r.default, source: 'invalid', warning: error, error };
    }
    if ((LEGACY_TURN_VALUES[mode === 'task' ? 'task' : 'chat'] || []).includes(num)) {
        return {
            ok: true, value: r.default, source: 'migrated-legacy', migratedFrom: num,
            warning: `旧轮数默认值 ${num} 已超出 ${r.min}–${r.max}，按新默认迁移为 ${r.default}`,
        };
    }
    const clamped = Math.min(r.max, Math.max(r.min, num));
    return {
        ok: true, value: clamped, source: 'clamped', migratedFrom: num,
        warning: `轮数 ${num} 超出合法范围 ${r.min}–${r.max}，运行时收拢为 ${clamped}（建议在设置页确认）`,
    };
}

/** strict 开关只接受布尔 true；字符串 'true' / 1 不静默开启，避免旧配置误开硬上限。 */
export function normalizeStrictTurns(raw) {
    if (raw === true)
        return { value: true, warning: '' };
    if (raw === undefined || raw === null || raw === false)
        return { value: false, warning: '' };
    return { value: false, warning: `严格轮数开关只接受布尔值，已忽略 ${JSON.stringify(raw)}（按关闭处理）` };
}

/** 设置页新保存校验（供服务端/前端共用）：任务/聊天分别校验，越界明确报错。 */
export function validateRotateSettingsInput({ taskTurns, chatTurns, strictTurns } = {}) {
    const errors = [];
    const task = normalizeTurnLimit('task', taskTurns, { allowLegacy: false });
    if (!task.ok) errors.push(task.error);
    const chat = normalizeTurnLimit('chat', chatTurns, { allowLegacy: false });
    if (!chat.ok) errors.push(chat.error);
    if (strictTurns !== undefined && typeof strictTurns !== 'boolean')
        errors.push('严格轮数开关必须是布尔值（true/false）');
    return {
        ok: errors.length === 0,
        errors,
        value: { taskTurns: task.value, chatTurns: chat.value, strictTurns: strictTurns === true },
        warnings: [task.warning, chat.warning].filter(Boolean),
    };
}
