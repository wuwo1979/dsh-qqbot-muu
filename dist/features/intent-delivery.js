/**
 * 逐条意图交付台账（P0-A，2026-12-30）。
 *
 * 一条原始入站消息一个 traceId / 一行记录。模型结束、宿主接受、平台确认、明确无需回复、
 * 过载/拒绝/失败/待核对分别记录，互斥归类。模型结束绝不写成平台已送达；发送结果未知
 * 只记 uncertain，不自动重发。正文、附件与提示词不入库（只留脱敏标识与原因）。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const TERMINAL = new Set(['platform_confirmed', 'no_reply', 'cancelled', 'overloaded', 'rejected', 'failed']);
const CATEGORY = {
    platform_confirmed: 'platform_confirmed',
    no_reply: 'no_reply',
    cancelled: 'cancelled',
    overloaded: 'overloaded',
    rejected: 'rejected',
    failed: 'failed',
    uncertain: 'uncertain',
    pending_review: 'pending_review',
    received: 'waiting',
    queued: 'waiting',
    submitted: 'executing',
    model_completed: 'incomplete',
    model_interrupted: 'incomplete',
    send_failed: 'uncertain',
};

function dbPath(root, appId) {
    const id = createHash('sha256').update(String(appId ?? '')).digest('hex').slice(0, 24);
    return join(root, '.qqbot', 'intent-delivery-' + id + '.sqlite');
}

function open(root, appId) {
    const dir = join(root, '.qqbot');
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(dbPath(root, appId));
    try {
        db.exec("PRAGMA busy_timeout=500; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS intents(appId TEXT NOT NULL, scope TEXT NOT NULL, peer TEXT NOT NULL, msgId TEXT NOT NULL, traceId TEXT, requester TEXT, workId TEXT, state TEXT NOT NULL, reason TEXT, attempts INTEGER DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(appId,scope,peer,msgId)); CREATE INDEX IF NOT EXISTS intent_state ON intents(appId,state); CREATE INDEX IF NOT EXISTS intent_trace ON intents(traceId)");
        return db;
    }
    catch (e) {
        db.close();
        throw e;
    }
}

function withDb(root, appId, fn) {
    if (!root || !appId) return undefined;
    let db;
    try {
        db = open(root, appId);
        db.exec('BEGIN IMMEDIATE');
        try {
            const out = fn(db);
            db.exec('COMMIT');
            return out;
        }
        catch (e) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw e;
        }
    }
    catch {
        return undefined;
    }
    finally {
        try { db?.close(); } catch { /* ignore */ }
    }
}

export function traceIdFor({ appId, scope, peerId, msgId, traceId } = {}) {
    const given = String(traceId ?? '').trim();
    if (given) return given;
    const h = createHash('sha1').update(JSON.stringify([String(appId ?? ''), String(scope ?? ''), String(peerId ?? ''), String(msgId ?? '')])).digest('hex').slice(0, 16);
    return 'tr-' + h;
}

function updateOne(db, key, state, reason, traceId, requester, workId) {
    const now = Date.now();
    const row = db.prepare('SELECT state,reason,traceId FROM intents WHERE appId=? AND scope=? AND peer=? AND msgId=?').get(...key);
    if (!row) {
        db.prepare('INSERT INTO intents(appId,scope,peer,msgId,traceId,requester,workId,state,reason,attempts,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(...key, traceId || null, requester || null, workId || null, state, reason || '', 1, now, now);
        return;
    }
    if (row.state === 'platform_confirmed') return;
    if (TERMINAL.has(row.state) && state !== 'platform_confirmed' && row.state !== state) return;
    if (state === 'no_reply' && TERMINAL.has(row.state) && row.state !== 'no_reply') return;
    const attempts = state === 'submitted' || state === 'rejected' ? 1 : 0;
    db.prepare('UPDATE intents SET state=?,reason=?,attempts=attempts+?,updatedAt=?,traceId=COALESCE(?,traceId),requester=COALESCE(?,requester),workId=COALESCE(?,workId) WHERE appId=? AND scope=? AND peer=? AND msgId=?')
        .run(state, String(reason ?? ''), attempts, now, traceId || null, requester || null, workId || null, ...key);
}

/** 入站登记（幂等；重复帧不重置已有终态）。 */
export function registerIntent({ dataRoot, appId, scope, peerId, msgId, traceId, requester, workId } = {}) {
    const id = String(msgId ?? '').trim();
    if (!dataRoot || !appId || !scope || !peerId || !id) return;
    const key = [String(appId), String(scope), String(peerId), id];
    withDb(dataRoot, appId, db => {
        const now = Date.now();
        // 幂等登记：已存在的记录（可能已经排队/提交/确认）绝不被重复帧降级回 received。
        db.prepare('INSERT OR IGNORE INTO intents(appId,scope,peer,msgId,traceId,requester,workId,state,reason,attempts,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(...key, String(traceId ?? '') || null, String(requester ?? '') || null, workId ? String(workId) : null, 'received', 'received', 0, now, now);
    });
}

/** 更新一条或多条原始消息状态；终态不会被后续非平台确认覆盖。 */
export function recordIntentState({ dataRoot, appId, scope, peerId, ids, msgId, state, reason, traceId, requester, workId } = {}) {
    if (!dataRoot || !appId || !scope || !peerId || !state) return;
    const list = [...new Set((Array.isArray(ids) ? ids : [ids ?? msgId]).map(x => String(x ?? '').trim()).filter(Boolean))];
    if (!list.length) return;
    withDb(dataRoot, appId, db => {
        for (const id of list) updateOne(db, [String(appId), String(scope), String(peerId), id], state, reason, traceId, requester, workId);
    });
}

function originalsOf(target) {
    const list = Array.isArray(target?.originals) ? target.originals : [];
    if (list.length) {
        return list.map(o => ({
            msgId: String(o?.msgId ?? o?.messageId ?? ''),
            scope: String(o?.scope ?? target?.scope ?? ''),
            targetId: String(o?.targetId ?? target?.targetId ?? ''),
            requester: String(o?.requester ?? o?.senderId ?? ''),
            workId: String(o?.workId ?? o?.workRun ?? ''),
            traceId: String(o?.traceId ?? ''),
            role: String(o?.role ?? 'current'),
        }));
    }
    const id = String(target?.msgId ?? '').trim();
    if (!id) return [];
    return [{
        msgId: id,
        scope: String(target?.scope ?? ''),
        targetId: String(target?.targetId ?? ''),
        requester: String(target?.requester ?? target?.[Symbol.for('qqbot.turn.actor.v1')] ?? ''),
        workId: String(target?.workId ?? target?.[Symbol.for('qqbot.work.turn.v1')]?.run ?? target?.[Symbol.for('qqbot.work.turn.v1')]?.id ?? ''),
        traceId: String(target?.traceId ?? ''),
        role: 'current',
    }];
}

/**
 * 模型回合结束：只记模型事实，不当平台送达。未收到平台确认的保持未完成/未确认。
 */
export function recordModelTurnEnd({ dataRoot, appId, target, reasonKind } = {}) {
    if (!dataRoot || !appId || !target) return;
    const failed = reasonKind && !['completed', 'success', 'stop'].includes(String(reasonKind));
    const originals = originalsOf(target);
    if (!originals.length) return;
    withDb(dataRoot, appId, db => {
        for (const o of originals) {
            if (!o.msgId || !o.scope || !o.targetId) continue;
            const key = [String(appId), o.scope, o.targetId, o.msgId];
            const state = failed ? 'model_interrupted' : 'model_completed';
            const reason = failed ? 'model_' + String(reasonKind) : 'model_ended_awaiting_platform_receipt';
            // 模型结束不覆盖平台确认/已拒绝等终态；只把非终态或已提交推进到模型事实。
            const row = db.prepare('SELECT state FROM intents WHERE appId=? AND scope=? AND peer=? AND msgId=?').get(...key);
            if (!row) {
                updateOne(db, key, state, reason, o.traceId, o.requester, o.workId);
                continue;
            }
            // 已有终态、待核对或结果未知的记录不被“模型结束”覆盖成未完成之外的任何成功态。
            if (row.state === 'platform_confirmed' || row.state === 'pending_review' || row.state === 'uncertain'
                || (TERMINAL.has(row.state) && row.state !== state)) continue;
            updateOne(db, key, state, reason, o.traceId, o.requester, o.workId);
        }
    });
}

/**
 * 平台确认：仅当整批原消息属于同一请求者/同一任务目标时才把全部原消息标成 platform_confirmed。
 * 若发现一批里混入多个请求者或不同任务（异常归并），拒绝记为送达，全部保留待核对。
 * 合并上下文条目（role=context）在整批平台确认后按业务规则记 no_reply。
 */
export function confirmPlatformDelivery({ dataRoot, appId, target } = {}) {
    if (!dataRoot || !appId || !target) return { confirmed: false, reason: 'missing-target' };
    const originals = originalsOf(target).filter(o => o.msgId && o.scope && o.targetId);
    if (!originals.length) return { confirmed: false, reason: 'no-originals' };
    const primary = originals.filter(o => o.role !== 'context');
    if (!primary.length) return { confirmed: false, reason: 'no-primary' };
    const requesters = [...new Set(primary.map(o => o.requester).filter(Boolean))];
    const workIds = [...new Set(primary.map(o => o.workId).filter(Boolean))];
    const destinations = [...new Set(primary.map(o => JSON.stringify([o.scope, o.targetId])))];
    const ambiguous = requesters.length > 1 || workIds.length > 1 || destinations.length > 1;
    let result = { confirmed: !ambiguous, reason: ambiguous ? 'ambiguous-batch-attribution' : 'platform_accepted' };
    withDb(dataRoot, appId, db => {
        const now = Date.now();
        for (const o of originals) {
            const key = [String(appId), o.scope, o.targetId, o.msgId];
            if (ambiguous) {
                // 不把无法归属的批次写成任何人的成功回执；保留待核对。
                db.prepare('UPDATE intents SET state=?,reason=?,updatedAt=? WHERE appId=? AND scope=? AND peer=? AND msgId=? AND state!=?')
                    .run('pending_review', 'ambiguous-batch-attribution', now, ...key, 'platform_confirmed');
                continue;
            }
            if (o.role === 'context') {
                db.prepare('UPDATE intents SET state=?,reason=?,updatedAt=? WHERE appId=? AND scope=? AND peer=? AND msgId=? AND state NOT IN (?,?)')
                    .run('no_reply', 'debounce-batch-context', now, ...key, 'platform_confirmed', 'no_reply');
                continue;
            }
            db.prepare('UPDATE intents SET state=?,reason=?,attempts=attempts+1,updatedAt=?,traceId=COALESCE(?,traceId),requester=COALESCE(?,requester),workId=COALESCE(?,workId) WHERE appId=? AND scope=? AND peer=? AND msgId=? AND state!=?')
                .run('platform_confirmed', 'platform_accepted', now, o.traceId || null, o.requester || null, o.workId || null, ...key, 'platform_confirmed');
        }
    });
    return result;
}

/** 发送抛错/结果未知：记 uncertain，不自动重发。 */
export function recordSendUncertain({ dataRoot, appId, target, reason } = {}) {
    if (!dataRoot || !appId || !target) return;
    const originals = originalsOf(target).filter(o => o.msgId && o.scope && o.targetId && o.role !== 'context');
    if (!originals.length) return;
    withDb(dataRoot, appId, db => {
        const now = Date.now();
        for (const o of originals) {
            db.prepare('UPDATE intents SET state=?,reason=?,updatedAt=? WHERE appId=? AND scope=? AND peer=? AND msgId=? AND state NOT IN (?,?)')
                .run('uncertain', String(reason ?? 'send_failed_unknown'), now, String(appId), o.scope, o.targetId, o.msgId, 'platform_confirmed', 'no_reply');
        }
    });
}

export function listIntents({ dataRoot, appId, scope, peerId } = {}) {
    if (!dataRoot || !appId) return [];
    return withDb(dataRoot, appId, db => {
        const where = ['appId=?'];
        const args = [String(appId)];
        if (scope) { where.push('scope=?'); args.push(String(scope)); }
        if (peerId) { where.push('peer=?'); args.push(String(peerId)); }
        return db.prepare('SELECT appId,scope,peer,msgId,traceId,requester,workId,state,reason,attempts,createdAt,updatedAt FROM intents WHERE ' + where.join(' AND ') + ' ORDER BY createdAt,msgId').all(...args)
            .map(r => ({ ...r, category: CATEGORY[r.state] || 'pending_review' }));
    });
}

export function intentSummary({ dataRoot, appId, scope, peerId } = {}) {
    const rows = listIntents({ dataRoot, appId, scope, peerId });
    const counts = {};
    for (const r of rows) counts[r.category] = (counts[r.category] || 0) + 1;
    return { total: rows.length, counts, rows };
}
