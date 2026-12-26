/**
 * turn-error-kind.js — 回合失败归类（v21）
 *
 * 背景：出站曾用 /context|too long|maximum|token limit|413|超长|超出/ 这样的大宽词判断
 * 「上下文溢出」，把请求取消（context canceled）、重试耗尽（maximum retries exceeded）、
 * 附件过大（HTTP 413 attachment too large）、限流（请求超出速率限制）都误判成溢出并换新会话。
 *
 * 规则：
 *   1. 先排除网络/取消/限流/鉴权/附件/上传/重试耗尽等非上下文错误（含状态码 401/403/408/413/429）。
 *   2. 只认结构化上下文错误码（context_length_exceeded 等，可来自嵌套 error/cause/details）。
 *   3. 没有结构化码时，只认各供应商明确的「上下文长度超限」诊断短语（中英文）；
 *      不认单独的 context / maximum / too long / 413 / 超出。
 */

const OVERFLOW_CODES = new Set([
    'context_length_exceeded', 'context_length_exceeded_error', 'context_window_exceeded',
    'model_context_window_exceeded', 'maximum_context_length_exceeded', 'max_context_length_exceeded',
    'context_overflow', 'context_too_long', 'prompt_too_long', 'input_too_long', 'tokens_too_long',
]);

const NON_OVERFLOW_CODES = new Set([
    'context_canceled', 'context_cancelled', 'canceled', 'cancelled', 'aborted', 'abort',
    'rate_limit_exceeded', 'rate_limited', 'too_many_requests', 'quota_exceeded', 'insufficient_quota',
    'attachment_too_large', 'file_too_large', 'payload_too_large', 'request_too_large', 'image_too_large',
    'max_retries_exceeded', 'maximum_retries_exceeded', 'retry_exhausted', 'retries_exhausted',
    'timeout', 'request_timeout', 'etimedout', 'econnreset', 'econnrefused', 'network_error', 'transport',
    'unauthorized', 'invalid_api_key', 'authentication_error', 'permission_denied', 'forbidden',
    'model_not_found', 'no_adapter', 'invalid_request_error', 'bad_request',
]);

// 严格短语：必须明确在说「上下文/提示词长度超过模型窗口」，不能是附件/请求体/限流。
const OVERFLOW_STRICT = [
    /context[ _-]?length[ _-]?exceeded/i,
    /maximum context length/i,
    /context window.{0,24}(?:exceeded|too (?:small|long)|limit)/i,
    /prompt is too long/i,
    /input (?:is )?too long for (?:the )?(?:requested )?model/i,
    /reduce the length of the messages/i,
    /(?:exceeds?|exceeded).{0,24}context (?:length|window|limit)/i,
    /超出.{0,8}上下文(?:长度|窗口)(?:限制)?/,
    /上下文(?:长度|窗口).{0,8}(?:超限|超长|超出|超过)/,
    /提示词.{0,8}(?:超出|超过).{0,8}上下文/,
];

const HARD_EXCLUDE = [
    /attachment/i, /附件/, /上传/, /图片.{0,6}(?:过大|太大|超限)/, /(?:file|image|payload|request(?: entity)?)\s+too\s+large/i,
    /rate[ _-]?limit/i, /too many requests/i, /速率限制/, /限流/,
    /\bcancel(?:ed|led)?\b/i, /取消/, /\babort(?:ed)?\b/i,
    /timed?\s*out/i, /timeout/i, /econnreset|econnrefused|socket hang up/i,
    /unauthori[sz]ed|invalid api key|forbidden/i, /未授权|鉴权/,
    /max(?:imum)?\s+retries?\s+exceeded/i, /retry(?:ies)?\s+exhausted/i, /重试.{0,4}耗尽/,
];

const EXCLUDE_STATUS = new Set([401, 403, 408, 413, 429]);

function collectCodes(node, out, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 6)
        return;
    for (const key of ['code', 'errorCode', 'error_code', 'type', 'name']) {
        const v = node[key];
        if (typeof v === 'string' && v.trim())
            out.add(v.trim().toLowerCase());
    }
    for (const key of ['error', 'cause', 'failure', 'details', 'detail', 'data', 'response', 'body', 'inner', 'originalError']) {
        if (node[key] && typeof node[key] === 'object')
            collectCodes(node[key], out, depth + 1);
    }
}

function collectStrings(node, out, depth = 0) {
    if (node === null || node === undefined || depth > 6)
        return;
    if (typeof node === 'string') {
        if (node.length <= 4000)
            out.push(node);
        return;
    }
    if (typeof node !== 'object')
        return;
    for (const key of ['message', 'msg', 'detail', 'description', 'reason', 'error', 'cause', 'failure', 'data', 'body', 'response']) {
        if (node[key] !== undefined)
            collectStrings(node[key], out, depth + 1);
    }
}

function statusOf(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 5)
        return 0;
    for (const key of ['status', 'statusCode', 'httpStatus']) {
        const n = Number(node[key]);
        if (Number.isFinite(n) && n >= 100 && n <= 599)
            return Math.round(n);
    }
    for (const key of ['error', 'cause', 'failure', 'details', 'detail', 'data', 'response', 'body']) {
        if (node[key] && typeof node[key] === 'object') {
            const n = statusOf(node[key], depth + 1);
            if (n)
                return n;
        }
    }
    return 0;
}

/**
 * @param reason turn/end 的 reason 或 {code,message,status} 失败对象
 * @returns {{overflow:boolean, matched:'code'|'message'|'excluded'|'none', code:string, status:number, nonOverflowCode:string, detail:string}}
 */
export function classifyTurnFailure(reason) {
    const codes = new Set();
    collectCodes(reason, codes);
    // 失败对象自身的顶层 code 也收进去（例如 TRANSPORT / context_length_exceeded）
    if (reason && typeof reason === 'object' && typeof reason.code === 'string')
        codes.add(reason.code.trim().toLowerCase());
    const status = statusOf(reason);
    const strings = [];
    collectStrings(reason, strings);
    const text = strings.join(' \n ');

    let nonOverflowCode = '';
    for (const c of codes) {
        if (NON_OVERFLOW_CODES.has(c)) { nonOverflowCode = c; break; }
    }
    if (EXCLUDE_STATUS.has(status) || HARD_EXCLUDE.some((re) => re.test(text))) {
        return { overflow: false, matched: 'excluded', code: '', status, nonOverflowCode: nonOverflowCode || (EXCLUDE_STATUS.has(status) ? 'status_' + status : 'excluded_text'), detail: 'non-context failure excluded' };
    }
    for (const c of codes) {
        if (OVERFLOW_CODES.has(c))
            return { overflow: true, matched: 'code', code: c, status, nonOverflowCode, detail: 'structured context code' };
    }
    for (const re of OVERFLOW_STRICT) {
        const m = re.exec(text);
        if (m)
            return { overflow: true, matched: 'message', code: '', status, nonOverflowCode, detail: m[0] };
    }
    return { overflow: false, matched: 'none', code: '', status, nonOverflowCode, detail: 'no context-length evidence' };
}
