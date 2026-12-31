#!/usr/bin/env node
/**
 * selftest-t5t6-hardening.mjs — T5 视觉/性能 与 T6 加载/隐私复核回归
 *
 * 全部离线：本地假 Ollama、临时目录、合成 AppID/openid；不 contact 真实模型/平台/账号。
 * 覆盖：
 *  T5-1 视觉缓存键含端点：同模型换端点不得命中旧缓存；CLI 模板变更换缓存键
 *  T5-2 模型拒绝文本不写入 30 天成功缓存；失败退避；TTL 过期后重新分析
 *  T5-3 打标写盘失败必须退避重试（内存成功但磁盘失败不能算完成）
 *  T5-4 dispose 中断在途视觉请求且旧代结果不回写 store
 *  T6-1 applyExtDisabledRestrict 在 ESM 下可用、按作用域保存/释放 deny 句柄，且已接入 apply
 *  T6-2 双 Bot 共用 dataRoot 时同 messageId 不互相去重，持久化不互相覆盖
 *  T6-3 多 Bot reloader / 版本覆盖 / 分发隐私守卫的源码不变量
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { register } from 'node:module';

// channel-tools 静态 import 的宿主包在隔离测试/CI 里可能没装；只替换为最小 stub。
const stubUrl = (s) => 'data:text/javascript,' + encodeURIComponent(s);
register(stubUrl("export async function resolve(name,ctx,next){if(name==='@deepseek-ai/dsh-tools')return {shortCircuit:true,url:" + JSON.stringify(stubUrl('export const defineTool=(x)=>x; export default {defineTool};')) + "};if(name==='@deepseek-ai/dsh-llm')return {shortCircuit:true,url:" + JSON.stringify(stubUrl('export const createUserMessage=(x)=>x;')) + "};return next(name,ctx);}"));

const HERE = decodeURIComponent(new URL('.', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const REPO = join(HERE, '..');
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href);

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.error(`  ✗ ${name}: ${e?.stack || e?.message || e}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, timeoutMs = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (await pred()) return true; await sleep(20); }
  return false;
};
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const ONE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const temps = [];
function newRoot() { const d = mkdtempSync(join(tmpdir(), 'qqbot-t5t6-')); temps.push(d); return d; }
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function fakeOllama(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const call = { model: j.model, prompt: j.messages?.[0]?.content || '', images: j.messages?.[0]?.images || [] };
      calls.push(call);
      let out;
      try { out = await handler(call, calls.length); } catch (e) { out = { status: 500, error: String(e) }; }
      if (res.writableEnded || res.destroyed) return;
      if (typeof out === 'string') out = { content: out };
      if (out.status && out.status !== 200) { res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: out.error || 'fake error' })); return; }
      const content = out.content ?? JSON.stringify(out.json ?? { desc: '默认描述', tags: ['默认'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { content }, prompt_eval_count: 80, eval_count: 20 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

function makeLibrary(buf) {
  const dataRoot = newRoot();
  const stickerDir = join(dataRoot, '表情包');
  mkdirSync(join(stickerDir, 'lib', 'candidate'), { recursive: true });
  const storeModPromise = imp('dist/features/sticker-store.js');
  return { dataRoot, stickerDir, buf, storeModPromise };
}
async function makeLibraryReady(buf) {
  const { getStickerStore } = await imp('dist/features/sticker-store.js');
  const { dataRoot, stickerDir, buf: bytes } = makeLibrary(buf);
  const store = getStickerStore(stickerDir, logger);
  const id = createHash('sha1').update(bytes).digest('hex').slice(0, 12);
  const meta = { id, layer: 'candidate', hash: id, ext: 'png', size: bytes.length, tags: [], desc: undefined, needsDescribe: true, capturedAt: Date.now(), firstSeenAt: Date.now(), lastSeenAt: Date.now(), useCount: 0 };
  const file = store.filePathOf(meta);
  writeFileSync(file, bytes);
  store.items.set(id, meta);
  store.save();
  store.flush();
  return { dataRoot, stickerDir, store, id, file };
}

const vision = await imp('dshqqbot/.qqbot-extensions/lib/vision.mjs');
const tagger = await imp('dist/features/sticker-tagger.js');
const queue = await imp('dist/features/sticker-tag-queue.js');

console.log('[T5-1] 缓存键：端点 / CLI 模板变更');
await ok('同模型换端点必须重新分析，不得复用旧端点缓存', async () => {
  const s1 = await fakeOllama(() => JSON.stringify({ desc: '端点一的描述', tags: ['一'] }));
  const s2 = await fakeOllama(() => JSON.stringify({ desc: '端点二的描述', tags: ['二'] }));
  try {
    const root = newRoot(); const f = join(root, 'ep.png'); writeFileSync(f, ONE_PNG);
    const a = await vision.describeImage(root, f, { endpoint: s1.url, model: 'same-model' });
    assert.equal(a.ok, true); assert.equal(a.cached, false); assert.equal(a.text, '端点一的描述');
    const b = await vision.describeImage(root, f, { endpoint: s2.url, model: 'same-model' });
    assert.equal(b.ok, true); assert.equal(b.cached, false, '换端点仍命中旧缓存');
    assert.equal(b.text, '端点二的描述');
    assert.equal(s1.calls.length, 1); assert.equal(s2.calls.length, 1);
    const b2 = await vision.describeImage(root, f, { endpoint: s2.url, model: 'same-model' });
    assert.equal(b2.cached, true); assert.equal(s2.calls.length, 1);
    const keyA = vision.analysisCacheKey({ model: 'same-model', scope: 'local', contentHash: sha(ONE_PNG), endpoint: s1.url });
    const keyB = vision.analysisCacheKey({ model: 'same-model', scope: 'local', contentHash: sha(ONE_PNG), endpoint: s2.url });
    assert.notEqual(keyA, keyB);
  } finally { await s1.close(); await s2.close(); }
});
await ok('CLI 模板变更换缓存键；同模板命中缓存不重复调用', async () => {
  const root = newRoot(); const outFile = join(root, 'calls.log'); const img = join(root, 'a.png'); writeFileSync(img, Buffer.concat([ONE_PNG, Buffer.from('clikey')]));
  const cli = join(root, 'cli.cjs');
  writeFileSync(cli, "const fs=require('fs');const out=process.argv[2],img=process.argv[3],tag=process.argv[4];fs.appendFileSync(out,tag+'\\n');const st=fs.statSync(img);console.log(JSON.stringify({result:{summary:'【标签】'+tag+'\\n【描述】描述-'+tag+' size='+st.size}}));");
  const mkTpl = (tag) => [process.execPath, cli, outFile, '{img}', tag].map((x) => JSON.stringify(x)).join(' ');
  const a = await tagger.autoTagImage(img, mkTpl('TPL_A'), logger, { dataRoot: root });
  assert.match(a.desc, /^描述-TPL_A/);
  const a2 = await tagger.autoTagImage(img, mkTpl('TPL_A'), logger, { dataRoot: root });
  assert.equal(a2.cached, true);
  const b = await tagger.autoTagImage(img, mkTpl('TPL_B'), logger, { dataRoot: root });
  assert.match(b.desc, /^描述-TPL_B/);
  const calls = readFileSync(outFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['TPL_A', 'TPL_B'], '模板变更必须重新调用且同模板只调一次');
});

console.log('[T5-2] 拒绝文本不缓存 / TTL 过期');
await ok('模型 HTTP 200 返回拒绝文本：不写成功缓存、记失败退避、恢复后可重试', async () => {
  const srv = await fakeOllama((call, n) => n === 1 ? '抱歉，我无法识别这张图片中的内容' : JSON.stringify({ desc: '一只正常的猫', tags: ['猫'] }));
  try {
    const root = newRoot(); const f = join(root, 'refuse.png'); writeFileSync(f, Buffer.concat([ONE_PNG, Buffer.from('REFUSE')]));
    const r1 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(r1.ok, false, '拒绝文本不能算成功'); assert.equal(srv.calls.length, 1);
    const cacheDir = join(root, '.qqbot', 'vision-cache');
    const files1 = existsSync(cacheDir) ? readdirSync(cacheDir) : [];
    assert.equal(files1.filter((x) => x.startsWith('a-')).length, 0, '拒绝文本不得写成功缓存');
    assert.equal(files1.filter((x) => x.startsWith('f-')).length, 1, '应记录失败退避');
    const r2 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(r2.ok, false); assert.equal(r2.backingOff, true); assert.equal(srv.calls.length, 1);
    const r3 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv', ignoreBackoff: true });
    assert.equal(r3.ok, true); assert.equal(r3.text, '一只正常的猫'); assert.equal(r3.cached, false);
    assert.equal(srv.calls.length, 2);
    const r4 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(r4.cached, true); assert.equal(r4.text, '一只正常的猫'); assert.equal(srv.calls.length, 2);
    // 打标侧同样不缓存拒绝文本
    const { dataRoot, file } = await makeLibraryReady(Buffer.concat([ONE_PNG, Buffer.from('REFUSE2')]));
    const srv2 = await fakeOllama(() => 'I am sorry, I cannot view this image.');
    try {
      const t = await tagger.autoTagImage(file, '', logger, { dataRoot, endpoint: srv2.url, model: 'tv2' });
      assert.equal(t, null);
      const dir2 = join(dataRoot, '.qqbot', 'vision-cache');
      const fs2 = existsSync(dir2) ? readdirSync(dir2) : [];
      assert.equal(fs2.filter((x) => x.startsWith('a-')).length, 0);
    } finally { await srv2.close(); }
  } finally { await srv.close(); }
});
await ok('缓存 TTL 过期后重新调用模型并刷新描述', async () => {
  const srv = await fakeOllama((call, n) => JSON.stringify({ desc: '第' + n + '次描述', tags: ['t' + n] }));
  try {
    const root = newRoot(); const f = join(root, 'ttl.png'); writeFileSync(f, Buffer.concat([ONE_PNG, Buffer.from('TTL')]));
    const a = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(a.text, '第1次描述'); assert.equal(a.cached, false);
    const b = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(b.cached, true); assert.equal(srv.calls.length, 1);
    const c = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv', now: () => Date.now() + 31 * 24 * 3600 * 1000 });
    assert.equal(c.cached, false); assert.equal(c.text, '第2次描述'); assert.equal(srv.calls.length, 2);
  } finally { await srv.close(); }
});

console.log('[T5-3/4] 打标写失败退避 / dispose 不回写');
await ok('index.json 写盘失败：队列不计完成、安排退避；故障恢复后可写入磁盘', async () => {
  const srv = await fakeOllama(() => JSON.stringify({ desc: '写失败图', tags: ['写失败'] }));
  const savedUrl = process.env.QQBOT_VISION_URL, savedModel = process.env.QQBOT_VISION_MODEL;
  process.env.QQBOT_VISION_URL = srv.url; process.env.QQBOT_VISION_MODEL = 'tv-write-fail';
  try {
    const { dataRoot, stickerDir, store, id, file } = await makeLibraryReady(Buffer.concat([ONE_PNG, Buffer.from('WRITEFAIL')]));
    const indexPath = join(stickerDir, 'index.json');
    rmSync(indexPath, { force: true }); mkdirSync(indexPath);
    queue.beginStickerTagSession(stickerDir);
    const enqueued = queue.enqueueStickerTag({ dataDir: stickerDir, store, id, path: file, dataRoot, logger, reason: 'write-fail-test' });
    assert.equal(enqueued, true);
    const settled = await waitFor(() => srv.calls.length === 1 && queue.stickerTagQueueStats(stickerDir).active === 0 && queue.stickerTagQueueStats(stickerDir).failed >= 1, 3000);
    assert.equal(settled, true);
    const st = queue.stickerTagQueueStats(stickerDir);
    assert.equal(st.done, 0, '磁盘没写成不能算 done'); assert.equal(st.failed, 1); assert.ok(st.failures >= 1); assert.ok(st.queued >= 1, '应保留退避重试任务');
    assert.equal(existsSync(join(stickerDir, 'index.json')), true);
    // 故障解除：清掉占位目录，强制重试（避免等 30s 退避），必须真正写入磁盘
    rmSync(indexPath, { recursive: true, force: true });
    queue.disposeStickerTagSession(stickerDir);
    queue.beginStickerTagSession(stickerDir);
    const again = queue.enqueueStickerTag({ dataDir: stickerDir, store, id, path: file, dataRoot, logger, reason: 'retry', force: true });
    assert.equal(again, true);
    const recovered = await waitFor(() => { try { const j = JSON.parse(readFileSync(indexPath, 'utf8')); return j.items?.some((x) => x.id === id && (x.tags || []).includes('写失败')); } catch { return false; } }, 3000);
    assert.equal(recovered, true, '故障解除后重试应把标签落盘');
    queue.disposeStickerTagSession(stickerDir);
  } finally {
    if (savedUrl === undefined) delete process.env.QQBOT_VISION_URL; else process.env.QQBOT_VISION_URL = savedUrl;
    if (savedModel === undefined) delete process.env.QQBOT_VISION_MODEL; else process.env.QQBOT_VISION_MODEL = savedModel;
    await srv.close();
  }
});
await ok('dispose 中断在途请求：旧代结果不回写 store', async () => {
  const srv = await fakeOllama(async () => { await sleep(250); return JSON.stringify({ desc: '迟到结果', tags: ['迟到'] }); });
  const savedUrl = process.env.QQBOT_VISION_URL, savedModel = process.env.QQBOT_VISION_MODEL;
  process.env.QQBOT_VISION_URL = srv.url; process.env.QQBOT_VISION_MODEL = 'tv-dispose';
  try {
    const { dataRoot, stickerDir, store, id, file } = await makeLibraryReady(Buffer.concat([ONE_PNG, Buffer.from('DISPOSE')]));
    queue.beginStickerTagSession(stickerDir);
    queue.enqueueStickerTag({ dataDir: stickerDir, store, id, path: file, dataRoot, logger, reason: 'dispose-test' });
    assert.equal(await waitFor(() => srv.calls.length === 1, 2000), true);
    const t0 = Date.now();
    queue.disposeStickerTagSession(stickerDir);
    assert.equal(await waitFor(() => queue.stickerTagQueueStats(stickerDir).active === 0, 1500), true, 'dispose 后应尽快结束在途任务');
    assert.ok(Date.now() - t0 < 2000);
    await sleep(80);
    const cur = store.items.get(id);
    assert.deepEqual(cur.tags || [], [], 'disposed 旧代结果不得写回'); assert.equal(cur.needsDescribe, true);
    assert.ok(queue.stickerTagQueueStats(stickerDir).skipped >= 1);
  } finally {
    if (savedUrl === undefined) delete process.env.QQBOT_VISION_URL; else process.env.QQBOT_VISION_URL = savedUrl;
    if (savedModel === undefined) delete process.env.QQBOT_VISION_MODEL; else process.env.QQBOT_VISION_MODEL = savedModel;
    await srv.close();
  }
});

console.log('[T6-1] 扩展工具停用 / ESM require');
await ok('applyExtDisabledRestrict：ESM 可用、按作用域 deny、切换时释放旧句柄', async () => {
  let chMod;
  try { chMod = await imp('dist/channel-tools.js'); }
  catch (e) {
    // channel-tools 静态 import 宿主工具包；没有依赖时 stubbed import 也不算通过，直接报出来。
    throw new Error('无法加载 dist/channel-tools.js: ' + (e?.message || e));
  }
  const { applyExtDisabledRestrict } = chMod;
  const ep = await imp('dist/features/ext-packs.js');
  const root = newRoot();
  const abs = join(root, '.qqbot-extensions', 'tools', 'a.mjs');
  mkdirSync(join(root, '.qqbot-extensions', 'tools'), { recursive: true });
  writeFileSync(abs, 'export default {name:"toolA",run(){}}\n');
  ep.writeDisabledKeys(root, [ep.extDisabledKey(root, abs)]);
  const calls = []; let disposed = 0;
  const mkCtx = () => ({ tools: { restrict(opts) { calls.push(opts); return () => { disposed += 1; }; } } });
  const c1 = mkCtx();
  applyExtDisabledRestrict(c1, root, [`toolA\u0000${abs}`]);
  assert.deepEqual(calls, [{ deny: ['toolA'] }], '应实际调用 restrict 并 deny 停用工具');
  const c2 = mkCtx();
  applyExtDisabledRestrict(c2, root, [`toolA\u0000${abs}`]);
  assert.equal(disposed, 0, '另一个作用域的 deny 不能撤掉第一个作用域的限制');
  assert.equal(calls.length, 2);
  ep.writeDisabledKeys(root, []);
  applyExtDisabledRestrict(c1, root, [`toolA\u0000${abs}`]);
  assert.equal(disposed, 1, '同一作用域重新应用时应先释放旧 restriction');
  const src = readFileSync(join(REPO, 'dist/channel-tools.js'), 'utf8');
  assert.equal(/require\(['"]\.\.\/features\/ext-packs/.test(src), false, 'ESM 模块内不得再用 require');
  assert.match(src, /applyExtDisabledRestrict\(ctx, extRoot, extEntriesForRoot\(extRoot\)\)/, 'apply 必须实际调用停用剪枝');
  assert.match(src, /pruneStaleGlobalExtTools\(inst\.dataRoot/, '全局 expose 工具停用后必须回收');

  // 全局 expose:'all' 工具：停用后旧注册必须被回收（不能只靠扫描时跳过）。
  const { registerSessionManager } = await imp('dist/features/session-registry.js');
  const groot = newRoot();
  const toolsDir = join(groot, '.qqbot-extensions', 'tools');
  mkdirSync(toolsDir, { recursive: true });
  const staleAbs = join(toolsDir, 'exp.mjs');
  writeFileSync(staleAbs, 'export default {name:"exp_tool",expose:"all",run(){}}\n');
  ep.writeDisabledKeys(groot, [ep.extDisabledKey(groot, staleAbs)]);
  const reg = new Map();
  reg.set('exp_tool__tag1', { dispose: () => { disposed += 1; }, mtime: 0, dataRoot: groot, abs: staleAbs });
  globalThis.__qqbotExtToolsGlobal = reg;
  registerSessionManager('t5t6-hardening-test', { dataRoot: groot, cwd: groot, config: { preset: 'tag1' }, listSessions: () => [] });
  try {
    chMod.ensureExtToolsGlobal({ get: (n) => (n === 'tools' ? { register: () => () => {} } : undefined), logger });
    assert.equal(await waitFor(() => !reg.has('exp_tool__tag1') && disposed >= 2, 1500), true, '停用的全局 expose 工具应被回收');
  } finally { registerSessionManager('t5t6-hardening-test', undefined); delete globalThis.__qqbotExtToolsGlobal; }
});

console.log('[T6-2] 双 Bot 同 messageId');
await ok('两个 Bot 共用 dataRoot：同 messageId 各自放行、各自去重、落盘不互相覆盖', async () => {
  const { InboundDedupe } = await imp('dist/features/inbound-dedupe.js');
  const root = newRoot();
  const a = new InboundDedupe({ dataRoot: root, ttlSec: 120, appId: 'bot-A' });
  const b = new InboundDedupe({ dataRoot: root, ttlSec: 120, appId: 'bot-B' });
  const m = { messageId: 'SHARED-MSG-ID', senderId: 'sender-1', timestamp: '2026-12-30T10:00:00.000Z', content: '同一条群消息' };
  assert.equal(a.hit(m), false, 'Bot A 首次应放行');
  assert.equal(b.hit({ ...m }), false, 'Bot B 收到同 messageId 不能被 A 的去重误杀');
  assert.equal(a.hit({ ...m }), true, 'Bot A 自己的重复帧仍要去重');
  assert.equal(b.hit({ ...m }), true, 'Bot B 自己的重复帧仍要去重');
  // 重新加载：文件里两个 Bot 的键都在，谁后写都不能覆盖先写的
  const a2 = new InboundDedupe({ dataRoot: root, ttlSec: 120, appId: 'bot-A' });
  const b2 = new InboundDedupe({ dataRoot: root, ttlSec: 120, appId: 'bot-B' });
  assert.equal(a2.hit({ ...m }), true, '重启后 Bot A 去重记录仍在');
  assert.equal(b2.hit({ ...m }), true, '重启后 Bot B 去重记录仍在');
  const raw = JSON.parse(readFileSync(join(root, '.qqbot', 'inbound-dedupe.json'), 'utf8'));
  assert.ok(Object.keys(raw).some((k) => k.startsWith('bot-A|')) && Object.keys(raw).some((k) => k.startsWith('bot-B|')));
  const dbg = readFileSync(join(REPO, 'dist/gateway/debounce.js'), 'utf8');
  assert.match(dbg, /dispatchScope = String\(config\?\.appId/);
  // P0-A 已把仅按 messageId 的局部 dispatchKey 升级为带账号/会话/通道命名空间的派发台账；
  // 仍必须由实例作用域参与键构造并在派发前同步认领，不能退回裸 messageId。
  assert.match(dbg, /debounceDispatchKey\(dispatchScope,/);
  assert.match(dbg, /claimDispatchedKeys\(batchKeys(?:All)?\)/);
});

console.log('[T6-3] 多 Bot 热重载 / 版本覆盖 / 分发守卫');
await ok('附件文件名净化：路径分隔符/穿越/控制字符不能逃出附件目录', async () => {
  const { sanitizeFilename } = await imp('dist/transport/attachment.js');
  for (const bad of ['../../evil.txt', '..\\..\\evil.txt', 'a/b/c.png', 'a\\b\\c.png', '.hidden', '\u0000bad\nname.txt']) {
    const safe = sanitizeFilename(bad);
    assert.equal(/[\\/]/.test(safe), false, `仍含路径分隔符: ${bad} -> ${safe}`);
    assert.equal(safe.startsWith('.'), false, `仍以点开头: ${bad} -> ${safe}`);
    assert.equal(/[\u0000-\u001f]/.test(safe), false, `仍含控制字符: ${bad} -> ${safe}`);
    assert.ok(safe.length > 0);
  }
});
await ok('日志脱敏：启动日志不再打印完整 appId / groupAdmin openid 列表 / 原始消息体', async () => {
  const bs = readFileSync(join(REPO, 'dist/gateway/bootstrap.js'), 'utf8');
  assert.equal(/Bot ready! appId=\$\{config\.appId\}/.test(bs), false);
  assert.match(bs, /Bot ready! appId=\$\{maskLogId\(config\.appId\)\}/);
  assert.equal(/JSON\.stringify\(config\.groupAdmin\)/.test(bs), false);
  assert.equal(/JSON\.stringify\(msg, null, 2\)/.test(bs), false);
});
await ok('多 Bot reloader 注册为列表且面板逐个调用；版本覆盖包含运行入口；打包守卫覆盖 ps1 与盘符', async () => {
  const mw = readFileSync(join(REPO, 'dist/gateway/middleware-setup.js'), 'utf8');
  assert.match(mw, /Array\.isArray\(prev\)/, 'reloader 必须保留数组而不是后注册覆盖前者');
  assert.match(mw, /disposeSetupMiddlewares/);
  const sh = readFileSync(join(REPO, 'settings-host.js'), 'utf8');
  assert.match(sh, /for \(const fn of fns\)/, '设置页热重载必须遍历全部实例 reloader');
  const vb = readFileSync(join(REPO, 'dist/shared/version-build.js'), 'utf8');
  for (const d of ['inbound', 'outbound', 'tools', 'commands', 'botplay', 'live']) assert.match(vb, new RegExp(`'${d}'`));
  const packTest = readFileSync(join(REPO, 'scripts/selftest-pack-contents.mjs'), 'utf8');
  assert.match(packTest, /ps1/); assert.match(packTest, /config\/repo-root\.json/);
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('!config/repo-root.json'));
  const rc = readFileSync(join(REPO, 'scripts/release-check.mjs'), 'utf8');
  assert.match(rc, /pkgHasLocalRootPointer/); assert.match(rc, /APPID_LITERAL/);
});

// 清理临时根目录（保留日志里的失败证据到退出）
for (const d of temps) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exitCode = fail ? 1 : 0;
