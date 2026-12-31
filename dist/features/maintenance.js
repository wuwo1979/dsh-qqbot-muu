// 长期运行维护：有界缓存、日志轮转、插件自有临时文件回收与 SQLite 健康检查。
// 只处理调用方明确给出的目录/文件；不做系统临时目录扫描；不删除用户附件、历史、长期记忆或数据库。
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join, basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 有界 Map：超过 max 时按插入顺序删除最旧项，返回删除数。 */
export function trimMap(map, max) {
  const cap = Math.max(0, Number(max) || 0);
  if (!(map instanceof Map) || cap <= 0 || map.size <= cap) return 0;
  let removed = 0;
  while (map.size > cap) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
    removed += 1;
  }
  return removed;
}

/** 超过 maxBytes 时把文件转为 .1 备份（只保留 1 份旧文件），返回是否轮转。 */
export function rotateIfLarge(file, { maxBytes = 2 * 1024 * 1024, now = Date.now() } = {}) {
  try {
    if (!file || !existsSync(file)) return false;
    const st = statSync(file);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const backup = file + '.1';
    try { if (existsSync(backup)) unlinkSync(backup); } catch { /* 旧备份清理失败不阻塞 */ }
    renameSync(file, backup);
    return true;
  } catch { return false; }
}

/**
 * 清理显式目录下的过期临时文件：只匹配文件名单一前缀/后缀，不跟随符号链接，不递归。
 * 用于 `.qqbot/tmp`、`queued` 里的 *.tmp 等插件自有临时目录。
 */
export function pruneExpiredTempFiles(dir, { maxAgeMs = 24 * 60 * 60 * 1000, prefix = '', suffix = '.tmp', now = Date.now() } = {}) {
  let removed = 0;
  let names = [];
  try { names = readdirSync(dir); } catch { return { removed: 0, skipped: 0 }; }
  for (const name of names) {
    if (prefix && !name.startsWith(prefix)) continue;
    if (suffix && !name.endsWith(suffix)) continue;
    const p = join(dir, name);
    try {
      const ls = lstatSync(p);
      if (!ls.isFile() || ls.isSymbolicLink()) continue;
      if (Number(now) - ls.mtimeMs > maxAgeMs) { unlinkSync(p); removed += 1; }
    } catch { /* 并发删除/读取失败忽略 */ }
  }
  return { removed, skipped: names.length - removed };
}

/** 已知插件自有日志：超限时轮转。不触碰用户附件/记忆数据库。 */
export function rotatePluginLogs(dataRoot, { maxBytes = 2 * 1024 * 1024, now = Date.now() } = {}) {
  const candidates = [
    join(String(dataRoot || ''), '.qqbot', 'auto-sticker-log.jsonl'),
    join(String(dataRoot || ''), '.qqbot', 'chat-feed-audit.jsonl'),
    join(String(dataRoot || ''), '.qqbot', 'memory-trace.jsonl'),
  ];
  let rotated = 0;
  for (const f of candidates) if (rotateIfLarge(f, { maxBytes, now })) rotated += 1;
  return { rotated };
}

/** SQLite 自带健康检查（quick_check）。db 为已打开的 DatabaseSync 兼容对象。 */
export function sqliteHealth(db) {
  try {
    const row = db.prepare('PRAGMA quick_check').get();
    const v = row ? Object.values(row)[0] : '';
    return { ok: String(v).toLowerCase() === 'ok', result: String(v || '') };
  } catch (e) { return { ok: false, result: String(e?.message || e) }; }
}

/**
 * 启动时可安全调用的一次性维护：只清理 {dataRoot}/.qqbot 下插件自己的过期 *.tmp（24h），
 * 轮转已知插件日志；不递归用户数据目录，不删除任何 .sqlite/.json/.jsonl 正文数据。
 */
export function runStartupMaintenance(dataRoot, { now = Date.now(), tempMaxAgeMs = 24 * 60 * 60 * 1000, maxLogBytes = 2 * 1024 * 1024 } = {}) {
  const root = String(dataRoot || '');
  if (!root) return { removedTemp: 0, rotated: 0 };
  const tmpDir = join(root, '.qqbot');
  const pr = pruneExpiredTempFiles(tmpDir, { maxAgeMs: tempMaxAgeMs, suffix: '.tmp', now });
  const lr = rotatePluginLogs(root, { maxBytes: maxLogBytes, now });
  return { removedTemp: pr.removed, rotated: lr.rotated };
}

export function maintenanceSummary(dataRoot, opts = {}) {
  const root = String(dataRoot || '');
  const out = { ok: false, tempDir: join(root, '.qqbot'), files: 0 };
  try {
    out.files = existsSync(out.tempDir) ? readdirSync(out.tempDir).filter((n) => n.endsWith('.tmp')).length : 0;
    out.ok = true;
  } catch { /* ignore */ }
  return out;
}

/** 对指定数据库文件执行只读 quick_check；不改变/不重建/不删除数据库。 */
export function checkDatabaseFile(file) {
  if (!file || !existsSync(file)) return { ok: true, skipped: true, file: String(file || '') };
  let db;
  try {
    db = new DatabaseSync(String(file), { readOnly: true });
    const r = sqliteHealth(db);
    return { ...r, file: String(file), skipped: false };
  } catch (e) {
    return { ok: false, file: String(file), result: String(e?.message || e), skipped: false };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** 周期性维护：临时文件/日志 + 已知 memory.db 只读健康检查；不扫描未知目录、不改数据库正文。 */
export function runPeriodicMaintenance(dataRoot, opts = {}) {
  const root = String(dataRoot || '');
  const base = runStartupMaintenance(root, opts);
  if (!root) return { ...base, dbHealth: { ok: true, skipped: true } };
  let dbHealth = { ok: true, skipped: true };
  try {
    const file = opts.dbFile || join(root, '.qqbot', 'memory.db');
    dbHealth = checkDatabaseFile(file);
  } catch (e) { dbHealth = { ok: false, result: String(e?.message || e), skipped: false }; }
  return { ...base, dbHealth };
}
