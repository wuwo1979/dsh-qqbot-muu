// 执行书 v14 综合离线回归：断线续答、批次结案、模型恢复、全渠道审查、待核对入口。
// 临时 dataRoot / 虚构账号 / 假时钟 / 记录调用次数的模拟平台，不联网、不读真实聊天。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import * as catchup from '../dist/features/catchup.js';
import { classifyModelFailure, decideRetry, recordSuccess, recoveryStatus, serviceRefOf } from '../dist/features/model-recovery.js';
import { reviewFinalCopy, StreamingReviewBuffer } from '../dshqqbot/.qqbot-extensions/lib/final-copy.mjs';
import { onOutbound } from '../dshqqbot/.qqbot-extensions/outbound/aa-sanitize.mjs';
import { closeDb } from '../dshqqbot/.qqbot-extensions/lib/memory-db.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-v14-'));
const PREV = {
  USERPROFILE: process.env.USERPROFILE, DSH_HOME: process.env.DSH_HOME,
  DSH_PROFILE: process.env.DSH_PROFILE, DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
  QQBOT_REVIEW_MODULE: process.env.QQBOT_REVIEW_MODULE,
};
let checks = 0;
const test = (ok, label) => { assert.ok(ok, label); checks++; };
const OP = 'A'.repeat(32), TARGET = 'B'.repeat(32), OTHER = '3'.repeat(32);

try {
  // ── A. 九问 + 更正 + 取消 + 同群另一成员 + 两机器人 ────────────────────
  const rootA = join(ROOT, 'botA'), rootB = join(ROOT, 'botB');
  for (const r of [rootA, rootB]) mkdirSync(join(r, '.qqbot'), { recursive: true });
  const t0 = Date.now() - 300_000;
  const injects = [];
  const manager = { injectToPeer: async (scope, peer, note, source, retry) => {
    injects.push({ scope, peer, note, source, retry }); return true;
  } };
  const opt = { manager, dataRoot: rootA, appId: 'botA' };
  for (let i = 1; i <= 9; i++)
    catchup.trackInbound({ dataRoot: rootA, appId: 'botA', scope: 'c2c', peerId: TARGET,
      senderId: TARGET, id: 'q' + i, text: '问题' + i, ts: t0 + i });
  catchup.trackInbound({ dataRoot: rootA, appId: 'botA', scope: 'c2c', peerId: TARGET,
    senderId: TARGET, id: 'cancel', text: '忽略上一条', ts: t0 + 20 });
  // 同群两个成员：另一成员的更正/提问不能代表第一个人
  catchup.trackInbound({ dataRoot: rootA, appId: 'botA', scope: 'group', peerId: 'G1',
    senderId: TARGET, id: 'g1', text: '成员一的问题', mentioned: true, ts: t0 + 30 });
  catchup.trackInbound({ dataRoot: rootA, appId: 'botA', scope: 'group', peerId: 'G1',
    senderId: OTHER, id: 'g2', text: '成员二的问题', mentioned: true, ts: t0 + 31 });
  catchup.trackInbound({ dataRoot: rootB, appId: 'botB', scope: 'c2c', peerId: TARGET,
    senderId: TARGET, id: 'other-bot', text: '另一个机器人的问题', ts: t0 + 32 });

  const r1 = await catchup.catchupUnrepliedMessages(opt);
  test(r1.injected === 2, 'two sessions submitted (c2c + group), not three');
  const c2cInject = injects.find(x => x.scope === 'c2c');
  for (let i = 1; i <= 8; i++) test(c2cInject.note.includes('问题' + i), 'eight valid questions kept: ' + i);
  test(!c2cInject.note.includes('问题9') && !c2cInject.note.includes('忽略上一条'), 'ignore-last cancels only the previous message');
  const groupInject = injects.find(x => x.scope === 'group');
  test(groupInject.note.includes('成员1：') && groupInject.note.includes('成员2：'), 'group members kept separate');
  const review = catchup.listPendingReview({ dataRoot: rootA, appId: 'botA' });
  test(review.length === 2 && review.every(b => b.state === 'submitted'), 'batches persisted as submitted');
  test(!JSON.stringify(review).includes(TARGET) && !JSON.stringify(review).includes('问题1'), 'review view redacted');
  // 合并补答只有目标、没有原 msgId → 按活跃批次结案
  const batch = injects.find(x=>x.scope==='c2c' && x.peer===TARGET)?.retry.delivery.batch;
  test(!!batch && catchup.confirmBatch({ dataRoot: rootA, appId: 'botA', batch }), 'batch confirm without original msgId');
  test(catchup.listPendingReview({ dataRoot: rootA, appId: 'botA' }).every(b => b.batch !== batch), 'confirmed batch closed');
  const countBefore = injects.length;
  await catchup.catchupUnrepliedMessages(opt);
  test(injects.length === countBefore, 'repeated scan does not resend confirmed batch');
  // 运营者重置后重复点击幂等 / 版本冲突
  const grp = catchup.listPendingReview({ dataRoot: rootA, appId: 'botA' }).find(b => b.scope === 'group');
  const v = grp.version;
  const ok1 = catchup.resolvePendingReview({ dataRoot: rootA, appId: 'botA', batch: grp.batch, action: 'confirm', version: v });
  const ok2 = catchup.resolvePendingReview({ dataRoot: rootA, appId: 'botA', batch: grp.batch, action: 'confirm', version: v });
  test(ok1.ok && ok2.ok, 'operator confirm is idempotent');
  const stale = catchup.resolvePendingReview({ dataRoot: rootA, appId: 'botA', batch: grp.batch, action: 'retry', version: v });
  test(!stale.ok && stale.reason === 'version-conflict', 'stale version cannot overwrite new state');

  // ── B. 断进程 / 双进程争抢 / 迟到回调 / 未知结果 ───────────────────────
  const rootB1 = join(ROOT, 'crash'), rootB2 = join(ROOT, 'crash-other');
  for (const r of [rootB1, rootB2]) mkdirSync(join(r, '.qqbot'), { recursive: true });
  const injects2 = [];
  // 同一进程并发巡检。独立子进程抢占见 selftest-recovery-v15.mjs。
  for (let p = 1; p <= 3; p++)
    catchup.trackInbound({ dataRoot: rootB1, appId: 'botA', scope: 'c2c', peerId: TARGET,
      senderId: TARGET, id: 'crash-' + p, text: '断线问题' + p, ts: t0 + p });
  const mgrCrash = { injectToPeer: async (scope, peer, note) => { injects2.push(note); return true; } };
  const [a, b] = await Promise.all([
    catchup.catchupUnrepliedMessages({ manager: mgrCrash, dataRoot: rootB1, appId: 'botA' }),
    catchup.catchupUnrepliedMessages({ manager: mgrCrash, dataRoot: rootB1, appId: 'botA' }),
  ]);
  test(injects2.length === 1 && a.injected + b.injected === 1, 'two concurrent calls claim one batch only');
  // 平台成功但本地落盘前进程崩溃：submitted 无回执 → 待核对 uncertain（不盲发全文）
  catchup.confirmReply({ dataRoot: rootB1, appId: 'botA', scope: 'c2c', peerId: TARGET, id: 'crash-1', uncertain: true });
  const uncertain = catchup.listPendingReview({ dataRoot: rootB1, appId: 'botA' });
  test(uncertain.length === 1 && uncertain[0].state === 'uncertain', 'ambiguous send enters pending review');
  const injBefore = injects2.length;
  await catchup.catchupUnrepliedMessages({ manager: mgrCrash, dataRoot: rootB1, appId: 'botA' });
  test(injects2.length === injBefore, 'uncertain batch is not blindly resent');
  const retryRes = catchup.resolvePendingReview({ dataRoot: rootB1, appId: 'botA', batch: uncertain[0].batch, action: 'retry', version: uncertain[0].version });
  test(retryRes.ok && retryRes.duplicateSendRisk === true, 'explicit retry warns about duplicate risk');
  // 领取后崩溃（lease 过期）可重领，不会永久卡死
  catchup.trackInbound({ dataRoot: rootB2, appId: 'botA', scope: 'c2c', peerId: TARGET,
    senderId: TARGET, id: 'lease-1', text: '租约测试', ts: t0 + 1 });
  const claimNotes = [];
  await catchup.catchupUnrepliedMessages({ manager: { injectToPeer: async (s, p, note) => { claimNotes.push(note); return false; } },
    dataRoot: rootB2, appId: 'botA' });
  test(claimNotes.length === 1, 'first claim attempted');
  await catchup.catchupUnrepliedMessages({ manager: { injectToPeer: async (s, p, note) => { claimNotes.push(note); return true; } },
    dataRoot: rootB2, appId: 'botA' });
  test(claimNotes.length === 2, 'released claim retried on next scan');

  // ── C. 模型故障恢复：中英文分类、预算落盘、同服务冷却、成功清零 ──────────
  test(!classifyModelFailure('Messages transport failed').retryable === false, 'transport classified retryable');
  test(classifyModelFailure('连接超时 network error').retryable === true, 'Chinese transport classified');
  test(classifyModelFailure('401 unauthorized 密钥无效').kind === 'auth', 'auth stops retry');
  test(classifyModelFailure('余额不足 quota exceeded').kind === 'quota', 'quota stops retry');
  test(classifyModelFailure('429 请求过于频繁').kind === 'rate-limit', 'rate-limit classified');
  test(classifyModelFailure('上下文超长 context length').kind === 'context', 'context classified');
  const ref1 = serviceRefOf({ appId: 'botA', provider: 'official', model: 'm1' });
  const ref2 = serviceRefOf({ appId: 'botA', provider: 'official', model: 'm2' });
  const d1 = decideRetry({ dataRoot: rootB1, serviceRef: ref1, error: 'Messages transport failed', now: 1_000_000 });
  test(d1.retry && d1.attempts === 1, 'first bounded retry allowed');
  const d2 = decideRetry({ dataRoot: rootB1, serviceRef: ref1, error: '连接失败', now: 1_001_000 });
  test(!d2.retry && d2.reason === '同一服务冷却中', 'same service cooldown blocks burst');
  const d3 = decideRetry({ dataRoot: rootB1, serviceRef: ref2, error: '连接失败', now: 1_001_000 });
  test(d3.retry, 'different service credential isolated');
  const d4 = decideRetry({ dataRoot: rootB1, serviceRef: ref1, error: '连接失败', now: 1_200_000, ignoreCooldown: true });
  test(d4.retry && d4.attempts === 2, 'second bounded retry allowed after cooldown');
  const d5 = decideRetry({ dataRoot: rootB1, serviceRef: ref1, error: '连接失败', now: 1_300_000, ignoreCooldown: true });
  test(!d5.retry && d5.reason === '已达整轮重试上限', 'third retry blocked by persisted budget');
  recordSuccess({ dataRoot: rootB1, serviceRef: ref1 });
  test(recoveryStatus(rootB1).every(x => x.serviceRef !== ref1), 'success resets service cooldown');

  // ── D. 全渠道统一最终稿：QQ / 主动 / TTS / 字幕 / 流式 / 微信适配器 ─────
  const dangerous = '爸妈，晚上好。你俩就是夫妻。我替她答应了。让爸爸去照顾妈妈。明天见！';
  const normal = '爸爸，晚安。爸妈今天来吗？我不是他对象。题目引用了“夫妻”一词。';
  const channels = [
    { channel: 'qq-group', ctx: { dataRoot: rootA, channel: 'qq-group', target: TARGET } },
    { channel: 'proactive', ctx: { dataRoot: rootA, channel: 'proactive', target: TARGET } },
    { channel: 'tts', ctx: { dataRoot: rootA, channel: 'tts', target: TARGET } },
    { channel: 'subtitle', ctx: { dataRoot: rootA, channel: 'subtitle', target: TARGET } },
  ];
  for (const { channel, ctx } of channels) {
    const r = reviewFinalCopy(dangerous, ctx);
    test(!r.text.includes('就是夫妻') && !r.text.includes('替她答应') && !r.text.includes('去照顾妈妈'), channel + ' dangerous clauses neutralized');
    test(r.rules.length >= 3, channel + ' rule numbers reported');
    const keep = reviewFinalCopy(normal, ctx);
    test(keep.text === normal, channel + ' normal address preserved');
  }
  // QQ 真实 onOutbound 与最终稿一致
  let sent = '';
  await onOutbound({ phase: 'send', kind: 'text', text: dangerous, dataRoot: rootA, target: TARGET,
    logger: { warn() {} }, rewrite(t) { sent = t; } }, async () => true);
  test(sent === reviewFinalCopy(dangerous, { dataRoot: rootA, target: TARGET }).text, 'QQ onOutbound consumes same final copy');
  // 流式安全边界：首段与最终段都不泄漏危险半句
  const emitted = [];
  const sbuf = new StreamingReviewBuffer({ dataRoot: rootA, channel: 'qq-stream', target: TARGET }, s => emitted.push(s));
  sbuf.append('爸妈，晚上好。你俩就是夫妻');
  test(emitted.length === 1 && !emitted[0].includes('夫妻'), 'stream first boundary already reviewed');
  sbuf.append('。我替她答应了。让爸爸去照顾妈妈。');
  const fin = sbuf.finish();
  test(!fin.text.includes('夫妻') && !fin.text.includes('替她答应') && !fin.text.includes('去照顾妈妈'), 'stream final text reviewed');
  test(emitted.join('') === fin.text, 'stream emitted segments equal final copy');
  // 微信适配器：通过环境变量指向审查模块，无跨包硬编码路径
  const hasWechat=existsSync(join(process.cwd(),'dsh-wechat-muu/package.json'));
  if(hasWechat){
    process.env.QQBOT_REVIEW_MODULE = pathToFileURL(join(process.cwd(), 'dshqqbot/.qqbot-extensions/lib/relationship-review.mjs')).href;
    const wx = await import(pathToFileURL(join(process.cwd(), 'dsh-wechat-muu/final-copy.mjs')).href);
    const wr = await wx.reviewWechatFinalCopy(dangerous, { dataRoot: rootA, target: OTHER });
    test(!wr.text.includes('就是夫妻') && !wr.text.includes('替她答应'), 'wechat adapter neutralizes via injected review module');
    test((await wx.reviewWechatFinalCopy(normal, {})).text === normal, 'wechat adapter preserves normal address');
  }else console.warn('SKIP standalone WeChat adapter: separate package absent');

  // ── E. 设置页待核对入口与无硬编码 ──────────────────────────────────────
  process.env.USERPROFILE = ROOT; process.env.DSH_HOME = ROOT;
  process.env.DSH_PROFILE = 'fakeprofile'; process.env.DSH_PROFILE_DIR = ROOT;
  mkdirSync(join(ROOT, 'qqbot-settings', 'fakeprofile'), { recursive: true });
  writeFileSync(join(ROOT, 'cordis.patch.yml'), ['- id: im-qqbot','  config:','    appId: botA','    appSecret: fixture-secret',`    dataRoot: ${rootA}`,''].join('\n'));
  writeFileSync(join(ROOT, 'qqbot-settings', 'fakeprofile', 'im-qqbot.json'), JSON.stringify({ groupAdmin: { owners: [OP] } }));
  const { apply } = await import('../settings-host.js');
  const routes = [];
  apply({ webServer: { register(r) { routes.push(r); } }, effect(fn) { try { fn(); } catch {} }, on() {},
    settings: { list() { return []; }, get() { return null; } }, logger: { info() {}, warn() {}, error() {} } });
  const route = routes.find(r => r.path === '/api/qqbot-settings/catchup-review');
  test(!!route, 'catchup-review route registered');
  const call = (method, url, body) => new Promise(resolve => {
    const req = { method, url, headers: { host: '127.0.0.1:8080' }, socket: { localAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body), 'utf8'); } };
    route.handler(req, { writeHead(s) { this.status = s; }, end(s) { resolve({ status: this.status, json: JSON.parse(String(s || '{}')) }); } });
  });
  const g = await call('GET', '/api/qqbot-settings/catchup-review?ns=im-qqbot');
  test(g.status === 200 && g.json.ok === true && Array.isArray(g.json.batches), 'review GET ok');
  test(!JSON.stringify(g.json.batches).includes(TARGET), 'review API redacts targets');
  const bad = await call('POST', '/api/qqbot-settings/catchup-review', { ns: 'im-qqbot', batch: 'nope', action: 'confirm', version: 1, owner: TARGET });
  test(bad.status === 409, 'unknown batch rejected');
  const client = readFileSync(join(process.cwd(), 'client/qqbot-settings.js'), 'utf8');
  test(client.includes('CatchupReviewPanel') && client.includes('/api/qqbot-settings/catchup-review'), 'settings UI wired');
  const files = [
    'dist/features/catchup.js', 'dist/features/model-recovery.js',
    'dshqqbot/.qqbot-extensions/lib/final-copy.mjs', ...(hasWechat?['dsh-wechat-muu/final-copy.mjs']:[]),
  ];
  for (const f of files) {
    const src = readFileSync(join(process.cwd(), f), 'utf8');
    test(!/[A-Za-z]:[\\/](?:Users|qqbot|LenovoSoftstore)/i.test(src), 'no absolute dev path in ' + f);
  }
  console.log('PASS v14 reliability', checks);
} finally {
  for (const [k, v] of Object.entries(PREV)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { closeDb(rootA); } catch {}
  try { closeDb(rootB); } catch {}
  try { rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch { /* Windows 上 SQLite 句柄释放可能略滞后，临时目录由系统回收 */ }
}
