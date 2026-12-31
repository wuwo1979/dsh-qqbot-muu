/**
 * 隔离模拟演练：主副机状态机、授权闸门、双工日志、业务增量合并。
 * 不接触真实账号、设备或网关，不修改生产数据库。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  defaultHaState, loadHaState, saveHaState, transition, assertCanSend,
  isSendAllowed, assertIdentity, describeStatus, HAError,
} from '../dist/features/ha-authority.js';
import { openDuplexJournal, exchangeDuplex } from './dsh-duplex-core.mjs';
import { exportBusinessDelta, applyBusinessDelta, mergeRecoveryArchive, businessStats } from './dsh-business-merge.mjs';
import { bindBusinessAppId } from './dsh-ha.mjs';

const root = mkdtempSync(join(tmpdir(), 'dsh-ha-'));
const pcRoot = join(root, 'pc'), phoneRoot = join(root, 'phone');
for (const d of [pcRoot, phoneRoot]) mkdirSync(join(d, '.qqbot'), { recursive: true });
const identity = { deployment: 'muu', primary: 'pc', node: 'pc' };
const state0 = defaultHaState({ ...identity, standby: 'x21a', node: 'pc' });
saveHaState(pcRoot, state0);
assert.equal(loadHaState(pcRoot).owner, 'pc');
assert.equal(isSendAllowed(state0, 'pc').ok, true);
assert.equal(isSendAllowed(state0, 'x21a').ok, false);
assertCanSend({ dataRoot: pcRoot, node: 'pc', deployment: 'muu' });
assert.throws(() => assertCanSend({ dataRoot: pcRoot, node: 'x21a', deployment: 'muu' }), /HA_SEND_DENIED/);
assert.throws(() => assertIdentity(state0, { primary: 'x21a' }), /PRIMARY_IMMUTABLE/);
assert.throws(() => assertIdentity(state0, { deployment: 'other' }), /DEPLOYMENT_MISMATCH/);

// 1a. 配对配置的 appId=mock 不能写进正式发信授权：必须绑定真实 QQ AppID，
//     否则所有发送都会在 assertCanSend 处报 APP_MISMATCH（线上表现就是「没反应」）。
const savedAppdata = process.env.APPDATA;
const fakeAppdata = join(root, 'appdata');
const settingsDir = join(fakeAppdata, 'dsh-desktop', 'harness', 'qqbot-settings', 'desktop');
mkdirSync(settingsDir, { recursive: true });
writeFileSync(join(settingsDir, 'im-qqbot.json'), JSON.stringify({ appId: '1905888395' }));
process.env.APPDATA = fakeAppdata;
try {
  const bound = bindBusinessAppId({ ...state0, appId: 'mock' }, { appId: 'mock' });
  assert.equal(bound.appId, '1905888395');
  saveHaState(pcRoot, bound);
  assert.equal(assertCanSend({ dataRoot: pcRoot, node: 'pc', deployment: 'muu', appId: '1905888395' }).ok, true);
  assert.throws(() => assertCanSend({ dataRoot: pcRoot, node: 'pc', deployment: 'muu', appId: 'other' }), /APP_MISMATCH/);
} finally {
  if (savedAppdata === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = savedAppdata;
  saveHaState(pcRoot, state0);
}

// 1. 人工暂停全部业务：两端均不得自行恢复发信
let s = transition(state0, 'PAUSE_ALL', { pause: 'pause-all', reason: '维护者暂停' });
saveHaState(pcRoot, s);
assert.throws(() => assertCanSend({ dataRoot: pcRoot, node: 'pc' }), /HA_SEND_DENIED/);
assert.throws(() => transition(s, 'TAKEOVER_GRANTED', { epoch: 1, releasedByPrimary: true }), /PAUSED/);
assert.equal(describeStatus(s).labels.pause, '维护者已暂停全部业务');
assert.equal(describeStatus(s).labels.state, '禁止业务发信');
s = transition(s, 'RESUME', {});

// 2. 意外宕机：先疑似、再确认；无释放凭证/仲裁授权绝不抢发
s = transition(s, 'PRIMARY_SUSPECT', identity);
assert.equal(s.state, 'SUSPECT');
s = transition(s, 'PRIMARY_CONFIRMED_DOWN', identity);
assert.equal(s.autoTakeover, false);
assert.throws(() => transition(s, 'TAKEOVER_GRANTED', { epoch: 1 }), /NO_RELEASE_PROOF/);
assert.throws(() => transition(s, 'TAKEOVER_GRANTED', { epoch: 0, releasedByPrimary: true }), /STALE_EPOCH/);

// 3. 有明确释放凭证的临时接管：owner 与 primary 分离，永久身份不变
s = transition(s, 'TAKEOVER_GRANTED', {
  ...identity, epoch: 1, releasedByPrimary: true, leaseExpiresAt: Date.now() + 60000,
});
saveHaState(pcRoot, s);
assert.equal(s.owner, 'x21a');
assert.equal(s.primary, 'pc');
assert.equal(s.state, 'ACTIVE');
assert.equal(assertCanSend({ dataRoot: pcRoot, node: 'x21a' }).ok, true);
assert.throws(() => assertCanSend({ dataRoot: pcRoot, node: 'pc' }), /HA_SEND_DENIED/);
assert.match(describeStatus(s).labels.active, /X21A/);

// 租约过期立即停发
const expired = { ...s, leaseExpiresAt: Date.now() - 1 };
saveHaState(pcRoot, expired);
assert.throws(() => assertCanSend({ dataRoot: pcRoot, node: 'x21a' }), /LEASE_EXPIRED/);
saveHaState(pcRoot, s);

// 4. 主机恢复：先追平数据再交还；有待同步/在途任务时禁止抢占
s = transition(s, 'PRIMARY_RECOVERED', identity);
assert.equal(s.state, 'RECOVERING');
assert.equal(s.owner, 'x21a');
s = transition(s, 'CATCHUP_COMPLETE', identity);
assert.equal(s.state, 'HANDING_BACK');
s = transition(s, 'HEARTBEAT', { sync: { pending: 2 }, inFlight: { count: 1 } });
assert.throws(() => transition(s, 'HANDBACK_COMPLETE', { ...identity, epoch: 2 }), /SYNC_PENDING/);
s = transition(s, 'HEARTBEAT', { sync: { pending: 0 }, inFlight: { count: 0 } });
s = transition(s, 'HANDBACK_COMPLETE', { ...identity, epoch: 2 });
saveHaState(pcRoot, s);
assert.equal(s.owner, 'pc');
assert.equal(s.primary, 'pc');
assert.equal(s.state, 'ACTIVE');
assert.equal(assertCanSend({ dataRoot: pcRoot, node: 'pc' }).ok, true);

// 5. 持久全双工日志：双向事件、重传去重、序号缺口、冲突、敏感信息拒绝
const pcDb = openDuplexJournal(join(root, 'pc-duplex.sqlite'));
const phoneDb = openDuplexJournal(join(root, 'phone-duplex.sqlite'));
try {
  const frameToPhone = { v: 1, deployment: 'muu', node: 'pc', peer: 'x21a', ack: 0,
    events: [{ seq: 1, kind: 'heartbeat', body: '{"owner":"pc"}' }] };
  let reply = exchangeDuplex(phoneDb, frameToPhone, { deployment: 'muu', node: 'x21a', peer: 'pc' });
  assert.equal(reply.ack, 1);
  const back = exchangeDuplex(pcDb, reply, { deployment: 'muu', node: 'pc', peer: 'x21a' });
  assert.equal(back.ack, 0);
  // 重传同一帧幂等
  reply = exchangeDuplex(phoneDb, frameToPhone, { deployment: 'muu', node: 'x21a', peer: 'pc' });
  assert.equal(reply.ack, 1);
  assert.throws(() => exchangeDuplex(phoneDb,
    { ...frameToPhone, events: [{ seq: 1, kind: 'heartbeat', body: '{"owner":"x21a"}' }] },
    { deployment: 'muu', node: 'x21a', peer: 'pc' }), /conflicting duplicate/);
  assert.throws(() => exchangeDuplex(phoneDb,
    { ...frameToPhone, events: [{ seq: 3, kind: 'heartbeat', body: '{}' }] },
    { deployment: 'muu', node: 'x21a', peer: 'pc' }), /sequence gap/);
  assert.throws(() => exchangeDuplex(phoneDb,
    { ...frameToPhone, events: [{ seq: 2, kind: 'note', body: 'appsecret=abc' }] },
    { deployment: 'muu', node: 'x21a', peer: 'pc' }), /invalid event/);
  assert.throws(() => exchangeDuplex(phoneDb, { ...frameToPhone, deployment: 'other' },
    { deployment: 'muu', node: 'x21a', peer: 'pc' }), /identity mismatch/);
} finally { pcDb.close(); phoneDb.close(); }

// 6. 真实业务数据增量合并：聊天/记忆/人物，幂等且不覆盖主机权威记录
function seedMemory(dir, rows) {
  const p = join(dir, '.qqbot', 'memory.db');
  const db = new DatabaseSync(p);
  db.exec(`CREATE TABLE IF NOT EXISTS chat(fp TEXT PRIMARY KEY,scope TEXT,ts INTEGER,dir TEXT,sender_id TEXT,sender TEXT,kind TEXT,text TEXT,media TEXT,msg_id TEXT,src TEXT);
    CREATE TABLE IF NOT EXISTS mem(id TEXT PRIMARY KEY,scope TEXT,kind TEXT,subj TEXT,text TEXT,vec BLOB,ts INTEGER,hits INTEGER DEFAULT 0,last_hit INTEGER,src TEXT,pinned_at INTEGER DEFAULT 0,priority INTEGER DEFAULT 0,supersedes TEXT DEFAULT '',superseded_by TEXT DEFAULT '',src_msg_id TEXT DEFAULT '');
    CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(id UNINDEXED, scope UNINDEXED, text);
    CREATE TABLE IF NOT EXISTS persona(id TEXT PRIMARY KEY,scope TEXT,ckey TEXT,cvalue TEXT,weight REAL DEFAULT 1,ts INTEGER);
    CREATE TABLE IF NOT EXISTS promise(id TEXT PRIMARY KEY,scope TEXT,text TEXT,due_ts INTEGER,created_ts INTEGER,status TEXT DEFAULT 'pending',settled_ts INTEGER,note TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS mem_entity(scope TEXT,name TEXT,kind TEXT,ts INTEGER,hits INTEGER DEFAULT 0,PRIMARY KEY(scope,name));
    CREATE TABLE IF NOT EXISTS mem_edge(scope TEXT,src TEXT,rel TEXT,dst TEXT,mem_id TEXT,ts INTEGER,valid_from INTEGER,valid_to INTEGER,status TEXT DEFAULT 'active',superseded_by TEXT,src_kind TEXT DEFAULT 'rule',PRIMARY KEY(scope,src,rel,dst,mem_id));`);
  for (const [table, values] of Object.entries(rows)) {
    const cols = Object.keys(values[0]);
    const stmt = db.prepare(`INSERT OR IGNORE INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`);
    for (const row of values) stmt.run(...cols.map((c) => row[c]));
  }
  db.close();
}
const chatRow = { fp: 'id:group:g1:msg-1', scope: 'group:g1', ts: 1798533091696, dir: 'in',
  sender_id: 'u1', sender: '用户甲', kind: 'text', text: '电脑断电时发的消息', media: null, msg_id: 'msg-1', src: 'msg-history' };
const memRow = { id: 'm_phone_1', scope: 'group:g1', kind: 'say', subj: '小蓝',
  text: '离线期间新增记忆', vec: null, ts: 1798533092000, hits: 0, last_hit: null, src: '',
  pinned_at: 0, priority: 0, supersedes: '', superseded_by: '', src_msg_id: '' };
seedMemory(phoneRoot, { chat: [chatRow], mem: [memRow], persona: [{ id: 'p1', scope: 'group:g1', ckey: 'k', cvalue: 'v', weight: 1, ts: 1 }] });
seedMemory(pcRoot, { chat: [{ ...chatRow, fp: 'id:group:g1:msg-0', msg_id: 'msg-0', text: '主机原有消息' }] });
const delta = exportBusinessDelta({ dataRoot: phoneRoot });
delta.id = 'a'.repeat(32);
const applied = applyBusinessDelta({ dataRoot: pcRoot, delta, origin: 'x21a' });
assert.equal(applied.added.chat, 1);
assert.equal(applied.added.mem, 1);
assert.equal(applied.added.persona, 1);
assert.equal(applyBusinessDelta({ dataRoot: pcRoot, delta, origin: 'x21a' }).duplicate, true);
const pcDb2 = new DatabaseSync(join(pcRoot, '.qqbot', 'memory.db'), { readOnly: true });
assert.equal(pcDb2.prepare('SELECT count(*) n FROM chat').get().n, 2);
assert.equal(pcDb2.prepare('SELECT text FROM chat WHERE msg_id=?').get('msg-0').text, '主机原有消息');
assert.equal(pcDb2.prepare('SELECT count(*) n FROM mem_fts WHERE id=?').get('m_phone_1').n, 1);
pcDb2.close();

// recovery.sqlite 归档合并（手机接管期间的消息进入正式 chat 表）
const recPath = join(root, 'recovery.sqlite');
const rec = new DatabaseSync(recPath);
rec.exec('CREATE TABLE mobile_messages(account TEXT,scope TEXT,peer TEXT,id TEXT,outgoing INTEGER,ts INTEGER,record TEXT,PRIMARY KEY(account,scope,peer,id,outgoing))');
rec.prepare('INSERT INTO mobile_messages VALUES(?,?,?,?,?,?,?)').run('acct', 'c2c', 'u9', 'msg-9', 1, 1798533100000,
  JSON.stringify({ id: 'msg-9', s: 'self', n: '机器人', t: 1798533100000, k: 'text', x: '手机已回复' }));
rec.exec("INSERT INTO mobile_messages SELECT 'other',scope,'foreign',id,outgoing,ts,record FROM mobile_messages");
rec.close();
assert.throws(()=>mergeRecoveryArchive({dataRoot:pcRoot,recoveryPath:recPath}),/account required/);
assert.equal(mergeRecoveryArchive({ dataRoot: pcRoot, recoveryPath: recPath, account:'acct' }).added, 1);
assert.equal(mergeRecoveryArchive({ dataRoot: pcRoot, recoveryPath: recPath, account:'acct' }).added, 0);
assert.ok(businessStats({ dataRoot: pcRoot }).chat >= 3);

rmSync(root, { recursive: true, force: true });
console.log('PASS 主副机状态机、暂停/宕机区分、租约与代次、双工序号去重、业务增量与归档合并');
