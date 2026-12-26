// Optional operator-owned policy. Grant records can activate one pre-approved
// capability only. Never write owners, group-tiers, host permission presets or config.
//
// 2026-12-25 · 执行书 v12 第一优先级 4/5：
//   · 授权「版本」不可回退：批准内容（含 version / 会签人）参与不可变指纹 key，
//     改对象、范围、期限或版本 ⇒ 新 key，旧启用记录不能继承。
//   · 撤销留墓碑（revocations.json）+ 单调 seq：同一策略被撤销后原样放回、
//     状态文件被回滚到旧副本、或旧 activate 请求异步晚到，都不能恢复启用。
//   · 执行前、写入前（CAS）、写入后、最终消费者（hasOperatorGrant）四处核验。
//   · 审计只记动作、能力、截短引用与拒绝原因，不记原始身份或发言。
import {readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync, appendFileSync} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

const validId = value => typeof value === 'string' && /^[a-fA-F0-9]{32}$/.test(value);
const capabilities = new Set(['care.recall', 'c2c.access']);
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const emptyState = () => ({enabled:false,seq:0,updatedAt:0,action:'',revokedSeq:0,activatedSeq:0});

function dirOf(dataRoot) {
    return join(dataRoot, '.qqbot', 'delegated-grants');
}

function policyOf({dataRoot,appId,owners}) {
    const path = process.env.QQBOT_OPERATOR_GRANTS_FILE;
    if (!path || !isAbsolute(path) || !dataRoot || !isAbsolute(dataRoot) || !appId || !Array.isArray(owners)) return null;
    try {
        const raw = readFileSync(path,'utf8');
        if (raw.length > 65536) return null;
        const policy = JSON.parse(raw.replace(/^\uFEFF/,''));
        if (policy?.version !== 1 || !Array.isArray(policy.approvals)) return null;
        return policy;
    } catch { return null; }
}

function quorumOf(policy, owners) {
    const q = policy?.quorum;
    if (q === undefined || q === null) return null;
    if (!q || typeof q !== 'object' || !Number.isSafeInteger(q.required) || q.required < 2 || q.required > 9)
        return 'invalid';
    const approvers = Array.isArray(q.approvers) ? q.approvers : [];
    if (approvers.length < q.required || approvers.some(id => !validId(id) || !owners.includes(id)) ||
        new Set(approvers.map(id => id.toUpperCase())).size !== approvers.length) return 'invalid';
    return {required:q.required, approvers};
}

function approvals({dataRoot,appId,owners}) {
    const policy = policyOf({dataRoot,appId,owners});
    if (!policy) return [];
    const quorum = quorumOf(policy, owners);
    if (quorum === 'invalid') return [];
    const ids = new Set(), result = [];
    const dir = dirOf(dataRoot);
    for (const row of policy.approvals) {
        if (typeof row?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(row.id) || ids.has(row.id)) return [];
        ids.add(row.id);
        if (row.version !== undefined && (typeof row.version !== 'string' || !/^[a-zA-Z0-9_.-]{1,48}$/.test(row.version))) continue;
        if (row.appId !== String(appId) || !isAbsolute(row.dataRoot) || resolve(row.dataRoot)!==resolve(dataRoot)) continue;
        if (!validId(row.operator) || !owners.includes(row.operator) || !validId(row.target)) continue;
        if (row.target.toUpperCase()===row.operator.toUpperCase() || !capabilities.has(row.capability)) continue;
        if (!Number.isSafeInteger(row.expiresAt) || row.expiresAt <= Date.now() || row.expiresAt > 8640000000000000) continue;
        // 多人会签：所有人表决的是同一份不可变版本；对象、能力、期限或版本一变，key 就变，旧启用/旧票数全部失效。
        let votes = [];
        if (quorum) {
            if (row.version === undefined || !quorum.approvers.includes(row.operator)) continue;
            votes = Array.isArray(row.votes) ? row.votes : [];
            if (votes.length < quorum.required ||
                votes.some(id => !validId(id) || !quorum.approvers.includes(id)) ||
                new Set(votes.map(id => id.toUpperCase())).size !== votes.length) continue;
            votes = [...votes].sort();
        }
        const key = fingerprint([row.id,row.version ?? null,row.appId,resolve(dataRoot),row.operator,row.target,row.capability,row.expiresAt,votes]);
        result.push({...row,key,dir,dataRoot:resolve(dataRoot),file:join(dir,key+'.json')});
    }
    return result;
}

function readState(row) {
    try {
        const s = JSON.parse(readFileSync(row.file,'utf8'));
        if (!s || typeof s !== 'object' || !Number.isSafeInteger(s.seq) || s.seq < 1) return emptyState();
        return {
            enabled: s.enabled === true,
            seq: s.seq,
            updatedAt: Number(s.updatedAt) || 0,
            action: String(s.action || ''),
            revokedSeq: Number.isSafeInteger(s.revokedSeq) ? s.revokedSeq : 0,
            activatedSeq: Number.isSafeInteger(s.activatedSeq) ? s.activatedSeq : 0,
        };
    } catch { return emptyState(); }
}

// 撤销墓碑：append-only 记录每个版本的最后一次撤销 seq。即使状态文件被旧副本覆盖，
// 只要 activatedSeq 不大于墓碑 seq，消费者仍判定未启用。
function revocationSeqOf(dataRoot, key) {
    try {
        const j = JSON.parse(readFileSync(join(dirOf(dataRoot),'revocations.json'),'utf8'));
        const rec = j && Array.isArray(j.revoked) ? j.revoked.find(x => x && x.key === key) : null;
        return rec && Number.isSafeInteger(rec.seq) ? rec.seq : 0;
    } catch { return 0; }
}

function addRevocation(dataRoot, key, seq) {
    const dir = dirOf(dataRoot);
    mkdirSync(dir,{recursive:true});
    const file = join(dir,'revocations.json');
    let revoked = [];
    try {
        const j = JSON.parse(readFileSync(file,'utf8'));
        if (j && Array.isArray(j.revoked)) revoked = j.revoked;
    } catch { /* 坏文件不覆盖：宁可拒绝后续写入也不抹掉墓碑 */ }
    if (revoked.some(x => x && x.key === key && x.seq >= seq)) return;
    revoked = revoked.filter(x => x && x.key !== key);
    revoked.push({key,seq,at:Date.now()});
    const temp = file+'.'+randomUUID()+'.tmp';
    writeFileSync(temp,JSON.stringify({version:1,revoked}),{flag:'wx',mode:0o600});
    renameSync(temp,file);
}

function audit(context, entry) {
    try {
        const dir = dirOf(context.dataRoot);
        mkdirSync(dir,{recursive:true});
        appendFileSync(join(dir,'audit.jsonl'),JSON.stringify({ts:Date.now(),...entry})+'\n',{mode:0o600});
    } catch { /* 审计失败不影响主流程 */ }
}

function active(row) {
    if (!row || row.expiresAt <= Date.now()) return false;
    const s = readState(row);
    const tomb = revocationSeqOf(row.dataRoot, row.key);
    return s.enabled === true && s.seq > 0 && s.activatedSeq > s.revokedSeq &&
        s.activatedSeq > tomb && s.seq >= s.activatedSeq;
}

// Consumers recheck expiry, operator status, revocation tombstone and the live approval on every use.
export function hasOperatorGrant(context, target, capability) {
    if (!validId(target) || !capabilities.has(capability)) return false;
    return approvals(context).some(row => row.target===target && row.capability===capability && active(row));
}

/** 供产品入口与回归使用的状态视图：只返回脱敏信息，不含原始身份或发言。 */
export function grantStatus(context, approvalId) {
    const rows = approvals(context);
    const row = rows.find(x => x.id === approvalId);
    const actor = context.actorOpenid;
    const isOperator = validId(actor) && context.scope==='c2c' && context.peerId===actor &&
        Array.isArray(context.owners) && context.owners.includes(actor);
    if (!row) {
        const policy = policyOf(context);
        const expired = (policy?.approvals || []).some(x => x?.id === approvalId &&
            x.appId === String(context.appId) && x.expiresAt > 0 && x.expiresAt <= Date.now());
        return {ok:false,status:expired?'expired':'unapproved',canManage:isOperator};
    }
    const s = readState(row);
    let status;
    if (row.expiresAt <= Date.now()) status = 'expired';
    else if (s.revokedSeq > 0 && s.activatedSeq <= s.revokedSeq) status = 'revoked';
    else if (active(row)) status = 'active';
    else status = 'approved-pending';
    // 撤销委托只移除这一来源；若人工名单里本来就有这个人，实际准入仍可能成立。
    let otherSource = false;
    try {
        const j = JSON.parse(readFileSync(join(context.dataRoot,'.qqbot-extensions','data','group-tiers.json'),'utf8'));
        otherSource = Array.isArray(j?.priorityPeople) && j.priorityPeople.includes(row.target);
    } catch { /* 无人工名单 */ }
    return {
        ok:true,status,otherSource,
        id:row.id,capability:row.capability,version:row.version ?? null,
        targetMasked:row.target.slice(0,4)+'…'+row.target.slice(-4),
        expiresAt:row.expiresAt,updatedAt:s.updatedAt || null,
        quorum:row.votes?.length || 0,
        canManage:isOperator && (row.operator === actor || row.votes?.includes(actor) === true),
    };
}

/** 列出当前机器人/数据根下的全部预授权（脱敏视图，供可信运营端展示）。 */
export function listOperatorGrants(context) {
    return approvals(context).map(row => grantStatus(context, row.id));
}

export function manageOperatorGrant(context, input) {
    const deny = (reason) => {
        context.logger?.warn?.('[operator-grant] denied: '+reason);
        audit(context,{action:String(input?.action || 'unknown'),capability:'',ref:'',result:'denied',reason});
        return {ok:false,msg:reason};
    };
    const actor = context.actorOpenid;
    if (!validId(actor) || context.scope!=='c2c' || context.peerId!==actor || !context.owners?.includes(actor))
        return deny('仅限已核验的主运营者本人私聊。');
    const {action, approvalId} = input ?? {};
    if (!input || Object.keys(input).some(k=>!['action','approvalId'].includes(k)) ||
        !['list','activate','revoke'].includes(action)) return deny('只接受操作和批准编号。');
    const choices = approvals(context).filter(row=>row.operator===actor || row.votes?.includes(actor)===true);
    if (!choices.length) return deny('当前机器人没有适用的预授权，或预授权已过期。');
    if (action==='list') {
        audit(context,{action:'list',capability:'',ref:'',result:'ok',reason:''});
        return {ok:true,msg:choices.map(row=>{
            const s = readState(row);
            let state = active(row) ? '已启用' : (s.revokedSeq > 0 && s.activatedSeq <= s.revokedSeq ? '已撤销' : '未启用');
            return [row.id,row.capability,row.target.slice(0,4)+'…'+row.target.slice(-4),state,new Date(row.expiresAt).toISOString()].join(' ');
        }).join('\n')};
    }
    const row = choices.find(item=>item.id===approvalId);
    if (!row) return deny('批准编号不可用。');
    if (action==='activate' && row.expiresAt <= Date.now()) return deny('批准已过期。');
    // 写入前 CAS：先取当前 seq，写前由宿主守卫（若有）执行，再重读确认 seq 未变。
    // 这样旧 activate 在异步返回后不能盖过已经发生的 revoke。
    const before = readState(row);
    try { context.grantWriteGuard?.({action,approvalId:row.id,key:row.key,observedSeq:before.seq}); }
    catch (err) { return deny('授权状态已变更，拒绝覆盖较新的操作。'); }
    const live = readState(row);
    if (live.seq !== before.seq) return deny('授权状态已变更，拒绝覆盖较新的操作。');
    const enable = action==='activate';
    const nextSeq = live.seq + 1;
    const next = {
        enabled:enable, seq:nextSeq, updatedAt:Date.now(), action,
        revokedSeq: enable ? (live.revokedSeq || 0) : nextSeq,
        activatedSeq: enable ? nextSeq : (live.activatedSeq || 0),
    };
    const temp = row.file+'.'+randomUUID()+'.tmp';
    try {
        mkdirSync(row.dir,{recursive:true});
        writeFileSync(temp,JSON.stringify(next),{flag:'wx',mode:0o600});
        renameSync(temp,row.file);
        if (!enable) addRevocation(context.dataRoot,row.key,nextSeq);
        const saved = readState(row);
        if (saved.seq!==nextSeq || saved.enabled!==enable ||
            (enable && !approvals(context).some(x=>x.key===row.key && active(x))))
            return deny('授权状态未确认，请重新查询。');
    } catch {
        try { unlinkSync(temp); } catch {}
        return deny('授权记录写入失败。');
    }
    context.logger?.info?.('[operator-grant] '+action+' '+row.capability+' ref='+row.key.slice(0,12)+' seq='+nextSeq);
    audit(context,{action,capability:row.capability,ref:row.key.slice(0,12),result:'ok',reason:''});
    return {ok:true,msg:row.id+' '+row.capability+(enable?' 已启用本项委托':' 已撤销本项委托')+'，其他独立授权不变。'};
}
