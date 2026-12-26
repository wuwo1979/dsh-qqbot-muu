// 模型故障恢复预算（执行书 v14 P0-B）。
// 统一区分「底层请求重试」与「整轮补答重试」；按真实服务与凭据引用隔离冷却，
// 预算落盘，重启不清零；临时断网/限流有限退避，鉴权/配额/配置错误停止空转。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const FILE = 'model-recovery.json';
const MAX_EXTRA_ROUNDS = 2;          // v13 上限：最多两次额外补答
const BASE_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 8 * 60_000;
const CIRCUIT_MS = 5 * 60_000;

const textOf = (err) => {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return [err.status, err.statusCode, err.response?.status, err.name, err.code, err.message, err?.error?.message, err?.data?.message]
    .filter(Boolean).join(' ');
};

/** 中文与英文报错都要识别，不只看英文 transport 关键字。 */
export function classifyModelFailure(err) {
  const s = textOf(err);
  if (/\b(?:401|403)\b|unauthorized|forbidden|invalid api key|鉴权|密钥无效|认证失败|无权限访问模型/i.test(s))
    return { kind: 'auth', retryable: false, reason: '模型鉴权失败，需修复凭据' };
  if (/\b(?:402|404)\b|quota|insufficient|余额不足|配额|欠费|额度用尽|模型不存在|未开通/i.test(s))
    return { kind: 'quota', retryable: false, reason: '配额或模型配置不可用，需人工处理' };
  if (/context length|token limit|max_tokens|上下文超长|超出上下文|超过.*长度|超出.*预算/i.test(s))
    return { kind: 'context', retryable: false, reason: '上下文超限，先压缩再试' };
  if (/\b(?:429)\b|rate limit|too many requests|限流|请求过于频繁|繁忙|稍后再试/i.test(s))
    return { kind: 'rate-limit', retryable: true, cooldownMs: 60_000, reason: '服务限流，按服务冷却后小量探测' };
  if (/transport|socket|timeout|etimedout|eai_again|econnreset|econnrefused|enotfound|network|unavailable|bad gateway|\b(?:502|503|504)\b|断网|连接失败|连接超时|网络异常|服务不可用|请求失败|messages transport failed/i.test(s))
    return { kind: 'transport', retryable: true, cooldownMs: BASE_COOLDOWN_MS, reason: '临时传输失败，有限重试' };
  return { kind: 'unknown', retryable: false, reason: '未知故障，停止自动重试待核对' };
}

/** 服务与凭据引用：只用宿主配置里的脱敏标识，绝不把密钥写进文件名或状态。 */
export function serviceRefOf({ appId, provider, model, credentialRef } = {}) {
  const parts = [String(appId || ''), String(provider || ''), String(model || ''), String(credentialRef || '')];
  return 's-' + createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 20);
}

function fileOf(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot', FILE);
}

function readStore(dataRoot) {
  try {
    const j = JSON.parse(readFileSync(fileOf(dataRoot), 'utf8'));
    if (j && j.version === 1 && j.services && typeof j.services === 'object') return j;
  } catch { /* 新库或损坏按空处理，不覆盖别的数据 */ }
  return { version: 1, services: {} };
}

function writeStore(dataRoot, store) {
  const p = fileOf(dataRoot);
  mkdirSync(join(p, '..'), { recursive: true });
  const tmp = `${p}.${process.pid}.${createHash('sha1').update(String(Math.random())).digest('hex').slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  renameSync(tmp, p);
}

/**
 * 决定一次整轮补答是否还能重试。
 * 返回 { retry, reason, nextAt, kind, attempts, cooldownMs }
 * 同一故障按服务+凭据引用隔离冷却，避免一个服务断网导致每个群同时探测。
 */
export function decideRetry(opts) {
  const { dataRoot, serviceRef, error, now = Date.now(), attempts = 0, budget = MAX_EXTRA_ROUNDS, ignoreCooldown = false } = opts;
  const cls = classifyModelFailure(error);
  if (!cls.retryable) return { retry: false, reason: cls.reason, kind: cls.kind, attempts };
  if (!dataRoot || !serviceRef) return { retry: false, reason: '缺少服务引用或数据根', kind: cls.kind, attempts };
  const store = readStore(dataRoot);
  const cur = store.services[serviceRef] || {};
  const cooldownUntil = Number(cur.cooldownUntil) || 0;
  if (!ignoreCooldown && now < cooldownUntil)
    return { retry: false, reason: '同一服务冷却中', kind: cls.kind, attempts, cooldownMs: cooldownUntil - now, nextAt: cooldownUntil };
  if (now - Number(cur.lastAt || 0) >= CIRCUIT_MS) cur.attempts = 0;
  // Queue callers own a durable per-message budget. Other callers use the service probe count.
  const used=opts.completedRetries ?? Number(cur.attempts || 0);
  if (used >= Number(budget ?? MAX_EXTRA_ROUNDS))
    return { retry: false, reason: '已达整轮重试上限', kind: cls.kind, attempts: cur.attempts };
  // 冷却按指数退避，并受服务提示限制；探测成功后由 recordSuccess 清零。
  const hint=Number(error?.retryAfterMs);
  const delay=Math.min(MAX_COOLDOWN_MS,(cls.cooldownMs || BASE_COOLDOWN_MS)*2**Math.min(used,3));
  const cooldownMs=Math.max(delay,Number.isFinite(hint)?hint:0);
  const next = { attempts: used + 1, cooldownUntil: now + cooldownMs, lastAt: now, kind: cls.kind };
  store.services[serviceRef] = next;
  writeStore(dataRoot, store);
  return { retry: true, reason: cls.reason, kind: cls.kind, attempts: next.attempts, cooldownMs, nextAt: next.cooldownUntil };
}

/** 小量探测成功：清零该服务冷却与预算，供后续按时间公平恢复。 */
export function recordSuccess({ dataRoot, serviceRef }) {
  if (!dataRoot || !serviceRef) return;
  const store = readStore(dataRoot);
  if (!store.services[serviceRef]) return;
  delete store.services[serviceRef];
  writeStore(dataRoot, store);
}

/** 运营者核对视图：只给脱敏服务引用与下次尝试时间，不含聊天内容。 */
export function recoveryStatus(dataRoot) {
  const store = readStore(dataRoot);
  const now = Date.now();
  return Object.entries(store.services).map(([ref, v]) => ({
    serviceRef: ref, attempts: Number(v.attempts || 0), kind: String(v.kind || ''),
    cooldownMs: Math.max(0, Number(v.cooldownUntil || 0) - now),
  }));
}

/** 兜底：同步回调可能先于 submitted 落库，用本函数做幂等保护。 */
export function isCooldownActive(dataRoot, serviceRef, now = Date.now()) {
  if (!dataRoot || !serviceRef) return false;
  const store = readStore(dataRoot);
  return now < Number(store.services[serviceRef]?.cooldownUntil || 0);
}
