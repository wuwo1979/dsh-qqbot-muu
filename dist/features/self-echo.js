/**
 * self-echo.js — 精确识别「本实例自己发出去、又被平台作为入站事件回放」的消息。
 *
 * 为什么不直接用 SDK 的 messageFilter({ skipSelfEcho: true })：
 *   它的实现是“senderIsBot === true 就丢”，会把**群里别的机器人**也当成自己的回声。
 *   机器人有多种，群里也不止一个；本实例只应丢掉自己发出去的那几条。
 *
 * 判据：出站发送成功后拿到的 messageId。不同消息 ID 唯一，不会把别的机器人的消息认成自己。
 * 注册由 bootstrap 的 pushSent() 负责；入站侧在 middleware-setup 的最前面用 isOwnEcho() 拦。
 */
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const own = new Map();

function prune(now) {
  for (const [id, exp] of own) {
    if (exp <= now) own.delete(id);
    else if (own.size <= 4000) break;
  }
}

/** 记住一条本实例出站、已经拿到的 messageId（scope 建议传 appId，避免多 Bot 同 ID 串扰）。 */
export function rememberOwnMessage(id, ttlMs = DEFAULT_TTL_MS, scope = '') {
    const key = String(id ?? '');
    if (!key) return;
    const now = Date.now();
    if (own.size >= 4000) prune(now);
    const scoped = String(scope ?? '').trim() ? String(scope).trim() + '\u0000' + key : key;
    own.set(scoped, now + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS));
}

/** 这一条入站是不是本实例自己发出去的回声？（只按 messageId，不按 senderIsBot 一刀切） */
export function isOwnEcho(msg, scope = '') {
    const id = String(msg?.messageId ?? '');
    if (!id) return false;
    const scoped = String(scope ?? '').trim() ? String(scope).trim() + '\u0000' + id : id;
    const exp = own.get(scoped);
    if (!exp) return false;
    if (exp <= Date.now()) {
        own.delete(scoped);
        return false;
    }
    return true;
}

/** 仅测试/实例拆卸用。 */
export function clearOwnMessages() {
  own.clear();
}
