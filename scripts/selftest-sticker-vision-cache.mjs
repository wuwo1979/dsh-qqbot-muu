/**
 * selftest-sticker-vision-cache.mjs — 表情包/识图低 Token 链路回归（2026-12-29）
 *
 * 全部离线：起一个本地假 Ollama（127.0.0.1 随机端口）统计 /api/chat 调用次数并返回可控 JSON；
 * 不触碰真实表情包库、不调用真实模型、不联系 QQ。
 *
 * 覆盖：
 *  1. 内容哈希缓存：同图换路径/换 URL 仍命中；同路径替换为等长不同内容不误命中
 *  2. 并发的同一张图只发起一次视觉请求（跨入口/跨调用单任务）
 *  3. 失败退避：一次失败后不因再次看到同一张图就反复调用；退避到期才允许下一次
 *  4. 打标 ↔ 聊天识图共用同一条分析结果：谁先分析，另一个零模型调用直接复用
 *  5. 自动打标不覆盖人工标签；扩展侧手工写入（index.json）在插件落盘时被合并保留
 *  6. 新图收藏只入队一次（旧版“新图分支 + 无标签补打分支”双触发 → 只调用一次视觉模型）
 *  7. 历史补标走同一队列；重复注册（热重载）不重复打标
 *  8. 自动打标与人工打标并发：人工标签优先
 *  9. 模型不可用：保留待补标、不反复调用
 * 10. 多图消息逐张状态：一张成功一张失败不再用整条布尔值误判；ac-image-see 只补没处理过的图
 * 11. 非本地视觉端点未授权时拒绝发送图片（不外传），本地失败不回退云端
 * 12. 与 vision.mjs 的双侧常量/键算法一致
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { register } from 'node:module';

const REPO = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
// inbound.js 静态 import 宿主包 @deepseek-ai/dsh-llm（只用到 createUserMessage）；离线测试用 stub。
const stubUrl = (s) => 'data:text/javascript,' + encodeURIComponent(s);
const hostStub = stubUrl('export const createUserMessage = (x) => x;');
register(stubUrl("export async function resolve(name, ctx, next) { return name === '@deepseek-ai/dsh-llm' ? { shortCircuit: true, url: " + JSON.stringify(hostStub) + " } : next(name, ctx); }"));
const vision = await import(new URL('../dshqqbot/.qqbot-extensions/lib/vision.mjs', import.meta.url).href);
const tagger = await import(new URL('../dist/features/sticker-tagger.js', import.meta.url).href);
const queue = await import(new URL('../dist/features/sticker-tag-queue.js', import.meta.url).href);
const captureMod = await import(new URL('../dist/middleware/sticker-capture.js', import.meta.url).href);
const { getStickerStore } = await import(new URL('../dist/features/sticker-store.js', import.meta.url).href);
const { rememberImagePath } = await import(new URL('../dist/features/image-path-cache.js', import.meta.url).href);
const inbound = await import(new URL('../dist/transport/inbound.js', import.meta.url).href);
const hookVision = await import(new URL('../dshqqbot/.qqbot-extensions/inbound/00-vision.mjs', import.meta.url).href);
const hookSee = await import(new URL('../dshqqbot/.qqbot-extensions/inbound/ac-image-see.mjs', import.meta.url).href);

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.error(`  ✗ ${name}: ${e.stack || e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, timeoutMs = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (await pred()) return true; await sleep(20); }
  return false;
};
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
// 1x1 透明 PNG（base64 形式，避免源文件里出现被隐私扫描误认成 openid 的长 hex 串）
const ONE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const tmpRoots = [];
function newRoot() { const d = mkdtempSync(join(tmpdir(), 'qqbot-sticker-')); tmpRoots.push(d); return d; }

/** 假 Ollama：calls[] 记录每次 /api/chat；handler(call, n) 返回 {status?, content?|json?} 或字符串 */
async function fakeOllama(handler = () => JSON.stringify({ desc: '默认描述', tags: ['默认'] })) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const call = { model: j.model, prompt: j.messages?.[0]?.content || '', images: j.messages?.[0]?.images || [], format: j.format, options: j.options || {} };
      calls.push(call);
      let out;
      try { out = await handler(call, calls.length); } catch (e) { out = { status: 500, error: String(e) }; }
      if (typeof out === 'string') out = { content: out };
      if (out.status && out.status !== 200) { res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: out.error || 'fake error' })); return; }
      const content = out.content ?? JSON.stringify(out.json ?? { desc: '默认描述', tags: ['默认'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { content }, prompt_eval_count: 120, eval_count: 30 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

/** 在临时数据根里建一个表情包库，并把一张图放进候选区。返回 {dataRoot, stickerDir, store, id, file} */
function makeLibrary(buf, idHint) {
  const dataRoot = newRoot();
  const stickerDir = join(dataRoot, '表情包');
  mkdirSync(join(stickerDir, 'lib', 'candidate'), { recursive: true });
  const store = getStickerStore(stickerDir, logger);
  // 真实 StickerStore 的 id = sha1(字节).slice(0,12)（内容寻址）；预检/查库按这个 id 命中。
  const id = idHint || createHash('sha1').update(buf).digest('hex').slice(0, 12);
  const meta = { id, layer: 'candidate', hash: id, ext: 'png', size: buf.length, tags: [], desc: undefined, needsDescribe: true,
    capturedAt: Date.now(), firstSeenAt: Date.now(), lastSeenAt: Date.now(), useCount: 0 };
  const file = store.filePathOf(meta);
  mkdirSync(join(stickerDir, 'lib', 'candidate'), { recursive: true });
  writeFileSync(file, buf);
  store.items.set(id, meta);
  store.save();
  store.flush();
  return { dataRoot, stickerDir, store, id, file };
}

console.log('[1] 内容哈希缓存（真入口：vision.mjs）');
await ok('同图换路径（以及换 URL/data URI）仍命中缓存，不再调用模型', async () => {
  const srv = await fakeOllama(() => JSON.stringify({ desc: '一只开心的猫', tags: ['猫', '开心'] }));
  try {
    const root = newRoot();
    const a = join(root, 'a.png'), b = join(root, 'sub', 'b.png');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(a, ONE_PNG); writeFileSync(b, ONE_PNG);
    const r1 = await vision.describeImage(root, a, { endpoint: srv.url, model: 'tv' });
    assert.equal(r1.ok, true); assert.equal(r1.cached, false); assert.equal(r1.text, '一只开心的猫');
    const r2 = await vision.describeImage(root, b, { endpoint: srv.url, model: 'tv' });
    assert.equal(r2.ok, true); assert.equal(r2.cached, true); assert.equal(r2.text, '一只开心的猫');
    const dataUri = 'data:image/png;base64,' + ONE_PNG.toString('base64');
    const r3 = await vision.describeImage(root, dataUri, { endpoint: srv.url, model: 'tv' });
    assert.equal(r3.cached, true);
    assert.equal(srv.calls.length, 1, '同内容只允许一次模型调用');
    assert.equal(r3.tags.join('/'), '猫/开心', '标签也从同一份结果复用');
  } finally { await srv.close(); }
});
await ok('同一路径替换为等长不同内容不会误命中旧描述', async () => {
  const srv = await fakeOllama((call, n) => JSON.stringify({ desc: n === 1 ? '旧图描述' : '新图描述', tags: [n === 1 ? '旧' : '新'] }));
  try {
    const root = newRoot(); const f = join(root, 'same.png');
    const A = Buffer.concat([ONE_PNG, Buffer.from('AAAA')]);
    const B = Buffer.concat([ONE_PNG, Buffer.from('BBBB')]); // 与 A 等长、内容不同
    assert.equal(A.length, B.length);
    const r1 = await vision.describeImage(root, f.replace(/same\.png$/, 'x.png'), { endpoint: srv.url, model: 'tv' });
    assert.equal(r1.ok, false, '文件不存在时不调用'); assert.equal(srv.calls.length, 0);
    writeFileSync(f, A);
    const a = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(a.text, '旧图描述'); assert.equal(a.cached, false);
    writeFileSync(f, B);
    const b = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(b.ok, true); assert.equal(b.cached, false, '内容变了必须换一份缓存'); assert.equal(b.text, '新图描述');
    assert.equal(srv.calls.length, 2);
  } finally { await srv.close(); }
});
await ok('缓存键包含模型/提示词版本/隐私范围：换模型会重新分析，换范围互不命中', async () => {
  const srv = await fakeOllama((call) => JSON.stringify({ desc: '模型=' + call.model + ' p=' + call.options.num_ctx, tags: ['t'] }));
  try {
    const root = newRoot(); const f = join(root, 'm.png'); writeFileSync(f, ONE_PNG);
    await vision.describeImage(root, f, { endpoint: srv.url, model: 'model-a' });
    const again = await vision.describeImage(root, f, { endpoint: srv.url, model: 'model-a' });
    assert.equal(again.cached, true);
    const other = await vision.describeImage(root, f, { endpoint: srv.url, model: 'model-b' });
    assert.equal(other.cached, false); assert.match(other.text, /model-b/);
    const scoped = await vision.describeImage(root, f, { endpoint: srv.url, model: 'model-a', scope: 'other' });
    assert.equal(scoped.cached, false);
    assert.equal(srv.calls.length, 3);
  } finally { await srv.close(); }
});

console.log('[2] 并发去重 / 失败退避');
await ok('5 个并发的同一图片请求只发一次视觉模型', async () => {
  const srv = await fakeOllama(async () => { await sleep(80); return JSON.stringify({ desc: '并发图', tags: ['并发'] }); });
  try {
    const root = newRoot(); const f = join(root, 'c.png'); writeFileSync(f, ONE_PNG);
    const rs = await Promise.all(Array.from({ length: 5 }, () => vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' })));
    assert.equal(rs.every((r) => r.ok && r.text === '并发图'), true);
    assert.equal(srv.calls.length, 1, '并发只允许一次 /api/chat');
  } finally { await srv.close(); }
});
await ok('失败一次后退避，不会每看到一次就重调；退避到期才重试', async () => {
  const srv = await fakeOllama((call, n) => (n === 1 ? { status: 500, error: 'boom' } : JSON.stringify({ desc: '恢复后成功', tags: ['好'] })));
  try {
    const root = newRoot(); const f = join(root, 'f.png'); writeFileSync(f, ONE_PNG);
    const r1 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv', timeoutMs: 3000 });
    assert.equal(r1.ok, false); assert.equal(srv.calls.length, 1);
    const r2 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(r2.ok, false); assert.equal(r2.backingOff, true); assert.equal(srv.calls.length, 1, '退避期内零模型调用');
    assert.ok(r2.retryAt > Date.now());
    const r3 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv', now: () => Date.now() + 61_000 });
    assert.equal(r3.ok, true); assert.equal(r3.text, '恢复后成功'); assert.equal(srv.calls.length, 2);
    const r4 = await vision.describeImage(root, f, { endpoint: srv.url, model: 'tv' });
    assert.equal(r4.cached, true); assert.equal(srv.calls.length, 2);
  } finally { await srv.close(); }
});

console.log('[3] 打标 ↔ 聊天识图 共用同一份分析结果');
await ok('聊天与打标同时冷启动只推理一次，不同数据根绝不合并', async () => {
  const srv = await fakeOllama(async () => { await sleep(50); return JSON.stringify({desc:'橘猫',tags:['猫']}); });
  try {
    for (const reverse of [false,true]) {
      const bytes=Buffer.concat([ONE_PNG,Buffer.from(String(reverse))]);
      const {dataRoot,file}=makeLibrary(bytes);
      const opts={dataRoot,endpoint:srv.url,model:'tv'};
      const tag=()=>tagger.autoTagImage(file,'',logger,opts);
      const chat=()=>vision.analyzeImageBytes(dataRoot,bytes,opts);
      const before=srv.calls.length;
      const [a,b]=await Promise.all(reverse?[tag(),chat()]:[chat(),tag()]);
      assert.equal((reverse?a:b).desc,'橘猫');
      assert.equal((reverse?b:a).text,'橘猫');
      assert.equal(srv.calls.length-before,1);
    }
    const before=srv.calls.length;
    await Promise.all([newRoot(),newRoot()].map(r=>vision.analyzeImageBytes(r,ONE_PNG,{endpoint:srv.url,model:'tv'})));
    assert.equal(srv.calls.length-before,2);
  } finally { await srv.close(); }
});
await ok('手动批量工具复用缓存和规则，不覆盖人工或运行期间的编辑', async () => {
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {dataRoot,stickerDir,file,id}=makeLibrary(ONE_PNG);
  const index=join(stickerDir,'index.json');
  const manual={id:'locked',tags:['修订'],tagsSource:'manual',needsDescribe:true};
  const rule={id:'rule',tags:['开心'],desc:'开心大笑'};
  const race={id:'race',layer:'candidate',ext:'png'};
  writeFileSync(join(stickerDir,'lib','candidate','race.png'),Buffer.concat([ONE_PNG,Buffer.from('race')]));
  const items=[{id,layer:'candidate',ext:'png'},manual,rule,race];
  writeFileSync(index,JSON.stringify({items}));
  const srv=await fakeOllama((call,n)=>{
    if(n===2){
      const latest=JSON.parse(readFileSync(index));
      Object.assign(latest.items[3],{tags:['刚编辑'],manualTags:true});
      writeFileSync(index,JSON.stringify(latest));
    }
    return JSON.stringify({desc:'开心大笑',tags:['开心']});
  });
  try {
    await vision.describeImage(dataRoot,file,{endpoint:srv.url,model:'tv'});
    await promisify(execFile)(process.execPath,[join(REPO,'scripts/stickers/auto-tag.mjs'),'--model','tv'],{
      env:{...process.env,QQBOT_MEMORY_DATA_ROOT:dataRoot,QQBOT_VISION_URL:srv.url}});
    const after=JSON.parse(readFileSync(index)).items;
    assert.equal(srv.calls.length,2);
    assert.equal(after[0].desc,'开心大笑');
    assert.deepEqual(after[1],manual);
    assert.ok(after[2].facets.emotion.length);
    assert.deepEqual(after[3].tags,['刚编辑']);
  } finally {await srv.close()}
});
await ok('自动打标先跑：聊天识图零调用复用同一描述/标签', async () => {
  const srv = await fakeOllama(() => JSON.stringify({ desc: '橘猫摊手', tags: ['橘猫', '摊手', '无语'] }));
  try {
    const { dataRoot, file } = makeLibrary(Buffer.concat([ONE_PNG, Buffer.from('T1')]));
    const t = await tagger.autoTagImage(file, '', logger, { dataRoot, endpoint: srv.url, model: 'tv' });
    assert.deepEqual(t.tags, ['橘猫', '摊手', '无语']); assert.equal(t.desc, '橘猫摊手'); assert.equal(srv.calls.length, 1);
    const d = await vision.describeImage(dataRoot, file, { endpoint: srv.url, model: 'tv' });
    assert.equal(d.ok, true); assert.equal(d.cached, true); assert.equal(d.text, '橘猫摊手');
    assert.deepEqual(d.tags, ['橘猫', '摊手', '无语']);
    assert.equal(srv.calls.length, 1, '打标后再识图不得再调模型');
  } finally { await srv.close(); }
});
await ok('聊天识图先跑：自动打标零调用复用同一结果', async () => {
  const srv = await fakeOllama(() => JSON.stringify({ desc: '猫猫震惊脸', tags: ['震惊', '猫'] }));
  try {
    const { dataRoot, file } = makeLibrary(Buffer.concat([ONE_PNG, Buffer.from('T2')]));
    const d = await vision.describeImage(dataRoot, file, { endpoint: srv.url, model: 'tv' });
    assert.equal(d.ok, true); assert.equal(d.cached, false);
    const t = await tagger.autoTagImage(file, '', logger, { dataRoot, endpoint: srv.url, model: 'tv' });
    assert.equal(t.cached, true); assert.deepEqual(t.tags, ['震惊', '猫']); assert.equal(t.desc, '猫猫震惊脸');
    assert.equal(srv.calls.length, 1, '识图后再打标不得再调模型');
  } finally { await srv.close(); }
});
await ok('vision.mjs 与 sticker-tagger.js 的提示词/键算法一致（同一内容同一模型同 key）', async () => {
  assert.equal(vision.VISION_PROMPT, tagger.VISION_PROMPT);
  assert.equal(vision.VISION_PROMPT_REV, tagger.VISION_PROMPT_REV);
  const contentHash = sha(ONE_PNG);
  const a = vision.analysisCacheKey({ model: 'tv', promptRev: vision.VISION_PROMPT_REV, scope: 'local', contentHash });
  const b = tagger.analysisCacheKey({ model: 'tv', promptRev: tagger.VISION_PROMPT_REV, scope: 'local', contentHash });
  assert.equal(a, b);
  assert.notEqual(a, vision.analysisCacheKey({ model: 'tv2', promptRev: vision.VISION_PROMPT_REV, scope: 'local', contentHash }));
  assert.notEqual(a, vision.analysisCacheKey({ model: 'tv', promptRev: 'other', scope: 'local', contentHash }));
  assert.notEqual(a, vision.analysisCacheKey({ model: 'tv', promptRev: vision.VISION_PROMPT_REV, scope: 'cloud', contentHash }));
});

console.log('[4] 人工标签保护');
await ok('自动补标不覆盖人工 setDescTags（source:auto 被人工锁挡住）', async () => {
  const { store, id } = makeLibrary(Buffer.concat([ONE_PNG, Buffer.from('M1')]));
  store.setDescTags(id, ['手工标签'], '手工写的描述', { source: 'manual' });
  store.setDescTags(id, ['自动标签'], '自动描述', { source: 'auto' });
  const cur = store.items.get(id);
  assert.deepEqual(cur.tags, ['手工标签']); assert.equal(cur.desc, '手工写的描述');
  assert.equal(cur.tagsSource, 'manual');
});
await ok('扩展侧直接改 index.json（manual 标记）在插件落盘时被合并保留', async () => {
  const { store, id, stickerDir } = makeLibrary(Buffer.concat([ONE_PNG, Buffer.from('M2')]));
  const idx = join(stickerDir, 'index.json');
  const disk = JSON.parse(readFileSync(idx, 'utf8'));
  const it = disk.items.find((x) => x.id === id);
  it.tags = ['外部手工']; it.desc = '人工修过'; it.tagsSource = 'manual'; it.descSource = 'manual'; it.manualTags = true;
  writeFileSync(idx, JSON.stringify(disk, null, 2));
  store.adoptExternalManual(); // 插件下一次落盘前会合并；这里直接触发并写回
  store.save();
  store.flush();
  const cur = store.items.get(id);
  assert.deepEqual(cur.tags, ['外部手工']); assert.equal(cur.desc, '人工修过');
  store.setDescTags(id, ['自动'], '自动', { source: 'auto' });
  assert.deepEqual(store.items.get(id).tags, ['外部手工']);
});

console.log('[5] 收藏打标：新图只打一次、历史补标、热重载、人工并发、模型不可用');
await ok('新图收藏只触发一次视觉调用；再次出现（dup）不重复打标', async () => {
  const srv = await fakeOllama(async () => { await sleep(40); return JSON.stringify({ desc: '新图描述', tags: ['新图'] }); });
  try {
    const buf = Buffer.concat([ONE_PNG, Buffer.from('CAP1')]);
    const { dataRoot, stickerDir, store, id, file } = makeLibrary(buf);
    store.capture = async () => ({ status: 'new', id }); // 只替换网络下载，打标链路走真代码
    const cfg = { dataRoot, sticker: { collectEnabled: true, autoTagEnabled: true, visionCli: '' } };
    process.env.QQBOT_VISION_URL = srv.url; process.env.QQBOT_VISION_MODEL = 'tv-capture';
    const mw = captureMod.stickerCapture(cfg, logger);
    const url = 'https://multimedia.qq.com/qqfile/fake-new.png';
    const ctx = { message: { kind: 'group', groupOpenid: 'g1', senderId: 'u1', senderName: 'n', content: 'hi', attachments: [{ url, content_type: 'image/png' }] } };
    await mw(ctx, async () => {});
    const done = await waitFor(() => (store.items.get(id).tags || []).length > 0);
    assert.equal(done, true, '后台队列应完成打标');
    assert.deepEqual(store.items.get(id).tags, ['新图']); assert.equal(store.items.get(id).desc, '新图描述');
    assert.equal(srv.calls.length, 1, '新图只允许一次视觉调用（旧版这里会调两次）');
    assert.equal(existsSync(file), true);
    // 同一张图再次出现（capture 返回 dup）
    store.capture = async () => ({ status: 'dup', id });
    await mw(ctx, async () => {});
    await sleep(120);
    assert.equal(srv.calls.length, 1, '已完整识别的图再次出现不得重调模型');
    captureMod.disposeStickerCapture(cfg);
  } finally { await srv.close(); }
});
await ok('历史补标走同一队列；重复注册（热重载）不重复打标', async () => {
  const srv = await fakeOllama((call, n) => JSON.stringify({ desc: '历史图' + n, tags: ['历史' + n] }));
  try {
    const dataRoot = newRoot(); const stickerDir = join(dataRoot, '表情包');
    mkdirSync(join(stickerDir, 'lib', 'candidate'), { recursive: true });
    const store = getStickerStore(stickerDir, logger);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const buf = Buffer.concat([ONE_PNG, Buffer.from('HIST' + i)]);
      const id = sha(buf).slice(0, 12); ids.push(id);
      const meta = { id, layer: 'candidate', hash: id, ext: 'png', size: buf.length, tags: [], needsDescribe: true, capturedAt: Date.now() - 1000 + i, firstSeenAt: Date.now(), lastSeenAt: Date.now(), useCount: 0 };
      writeFileSync(store.filePathOf(meta), buf); store.items.set(id, meta);
    }
    store.flush();
    process.env.QQBOT_VISION_URL = srv.url; process.env.QQBOT_VISION_MODEL = 'tv-hist';
    const cfg = { dataRoot, sticker: { collectEnabled: false, autoTagEnabled: true, visionCli: '' } };
    captureMod.stickerCapture(cfg, logger);
    const done = await waitFor(() => ids.every((id) => (store.items.get(id).tags || []).length > 0));
    assert.equal(done, true, '3 张历史图应全部补标');
    assert.equal(srv.calls.length, 3);
    // 重新注册（模拟热重载）：已完成的不应再入队/再打标
    captureMod.stickerCapture({ ...cfg }, logger);
    await sleep(200);
    assert.equal(srv.calls.length, 3, '热重载后不得重复打标');
    captureMod.disposeStickerCapture(cfg);
  } finally { await srv.close(); }
});
await ok('自动打标与人工打标并发：人工标签优先，不被迟到的自动结果覆盖', async () => {
  const srv = await fakeOllama(async () => { await sleep(250); return JSON.stringify({ desc: '自动描述', tags: ['自动标签'] }); });
  try {
    const { dataRoot, stickerDir, store, id, file } = makeLibrary(Buffer.concat([ONE_PNG, Buffer.from('RACE')]));
    process.env.QQBOT_VISION_URL = srv.url; process.env.QQBOT_VISION_MODEL = 'tv-race';
    queue.beginStickerTagSession(stickerDir);
    const queued = queue.enqueueStickerTag({ dataDir: stickerDir, store, id, path: file, dataRoot, logger, reason: 'test' });
    assert.equal(queued, true);
    assert.equal(await waitFor(() => srv.calls.length === 1), true);
    // 视觉调用还在路上：用户人工改标签
    store.setDescTags(id, ['人工标签'], '人工描述', { source: 'manual' });
    assert.equal(await waitFor(() => queue.stickerTagQueueStats(stickerDir).active === 0 && queue.stickerTagQueueStats(stickerDir).queued === 0, 3000), true);
    const cur = store.items.get(id);
    assert.deepEqual(cur.tags, ['人工标签']); assert.equal(cur.desc, '人工描述', '迟到的自动结果不得覆盖人工描述');
    queue.disposeStickerTagSession(stickerDir);
  } finally { await srv.close(); }
});
await ok('模型不可用：保留待补标状态，同一张图不反复调用；手动 ignoreBackoff 可重试', async () => {
  const srv = await fakeOllama(() => ({ status: 500, error: 'model down' }));
  try {
    const { dataRoot, stickerDir, store, id, file } = makeLibrary(Buffer.concat([ONE_PNG, Buffer.from('DOWN')]));
    process.env.QQBOT_VISION_URL = srv.url; process.env.QQBOT_VISION_MODEL = 'tv-down';
    queue.beginStickerTagSession(stickerDir);
    queue.enqueueStickerTag({ dataDir: stickerDir, store, id, path: file, dataRoot, logger, reason: 'test' });
    assert.equal(await waitFor(() => srv.calls.length === 1 && queue.stickerTagQueueStats(stickerDir).active === 0), true);
    const cur = store.items.get(id);
    assert.deepEqual(cur.tags, []); assert.equal(cur.needsDescribe, true);
    const rec = JSON.parse(readFileSync(join(dataRoot, '.qqbot', 'vision-cache', `f-${tagger.analysisCacheKey({ model: 'tv-down', promptRev: tagger.VISION_PROMPT_REV, scope: 'local', contentHash: sha(readFileSync(file)), endpoint: srv.url })}.json`), 'utf8'));
    assert.equal(rec.attempts, 1); assert.ok(rec.nextRetryAt > Date.now());
    // 立刻再调一次（不 force/ignoreBackoff）：退避中，不发请求
    const again = await tagger.autoTagImage(file, '', logger, { dataRoot, endpoint: srv.url, model: 'tv-down' });
    assert.equal(again, null); assert.equal(srv.calls.length, 1);
    // 人工显式重试：绕过退避再发一次
    await tagger.autoTagImage(file, '', logger, { dataRoot, endpoint: srv.url, model: 'tv-down', ignoreBackoff: true });
    assert.equal(srv.calls.length, 2);
    queue.disposeStickerTagSession(stickerDir);
  } finally { await srv.close(); }
});

console.log('[6] 多图逐张状态 / 预检只做一次 / 端点边界');
await ok('00-vision：多图一张成功一张失败 → visionSeen=false，逐张记录结果；ac-image-see 不再重跑已处理的图', async () => {
  const srv = await fakeOllama((call) => {
    const img = Buffer.from(call.images[0] || '', 'base64');
    if (img.includes(Buffer.from('BADIMG'))) return { status: 500, error: 'bad image' };
    return JSON.stringify({ desc: '好图描述', tags: ['好'] });
  });
  const root = newRoot();
  mkdirSync(join(root, '.qqbot-extensions'), { recursive: true });
  writeFileSync(join(root, '.qqbot-extensions', 'local-llm-config.json'), JSON.stringify({ visionBridge: true, visionModel: 'tv', visionEndpoint: srv.url }));
  writeFileSync(join(root, '.qqbot-extensions', 'memory-config.json'), JSON.stringify({ vision: { enabled: true, model: 'tv', endpoint: srv.url, maxPerMin: 10, timeoutMs: 5000 } }));
  const good = join(root, 'good.png'), bad = join(root, 'bad.png'), alsoGood = join(root, 'also.png');
  writeFileSync(good, Buffer.concat([ONE_PNG, Buffer.from('GOOD')]));
  writeFileSync(bad, Buffer.concat([ONE_PNG, Buffer.from('BADIMG')]));
  writeFileSync(alsoGood, Buffer.concat([ONE_PNG, Buffer.from('ALSO')]));
  const savedEnv = process.env.QQBOT_MEMORY_DATA_ROOT;
  const savedVisionUrl = process.env.QQBOT_VISION_URL;
  const savedVisionModel = process.env.QQBOT_VISION_MODEL;
  process.env.QQBOT_MEMORY_DATA_ROOT = root;
  delete process.env.QQBOT_VISION_URL;   // 上一组测试设过的环境变量不能污染本组（配置走 memory-config）
  delete process.env.QQBOT_VISION_MODEL;
  try {
    const ctx = {
      message: { kind: 'group', groupOpenid: 'g', senderId: 'u', attachments: [{ url: good, contentType: 'image/png' }, { url: bad, contentType: 'image/png' }] },
      state: {}, text: '',
      rewrite(patch) { this.text = String(patch?.text ?? ''); },
      logger,
    };
    await hookVision.onInbound(ctx, async () => {});
    assert.match(ctx.text, /好图描述/);
    assert.equal(ctx.state.visionSeen, false, '两张里有一张失败，整条不能算已识别');
    assert.equal(ctx.state.visionHandled.length, 2);
    assert.equal(ctx.state.visionResults[bad].ok, false);
    assert.equal(ctx.state.visionResults[good].ok, true);
    assert.equal(srv.calls.length, 2, 'good 成功一次，bad 失败一次');
    // ac-image-see 看到的都是 00-vision 处理过的（含失败；失败已在退避中）→ 不重复调用
    await hookSee.onInbound(ctx, async () => {});
    assert.equal(srv.calls.length, 2, 'ac-image-see 不得重跑 00-vision 已处理的图');
    // 新消息：00-vision 只处理了第一张（state 里只有第一张的 handled）→ ac-image-see 只补第二张（alsoGood 未分析 → 1 次）
    const ctx2 = { message: { kind: 'group', groupOpenid: 'g', senderId: 'u', attachments: [{ url: good, contentType: 'image/png' }, { url: alsoGood, contentType: 'image/png' }] },
      state: { visionHandled: [good], visionSeen: false, visionResults: { [good]: { ok: true, text: '好图描述' } } }, text: '', rewrite(p) { this.text = String(p?.text ?? ''); }, logger };
    await hookSee.onInbound(ctx2, async () => {});
    assert.equal(srv.calls.length, 3, 'ac-image-see 只补它没处理过的那张图（1 次调用）');
    assert.match(ctx2.text, /好图描述/);
    // 再来一张新图：每次都只多调新图那一次，已处理过的好图不再调
    const fresh = join(root, 'fresh.png'); writeFileSync(fresh, Buffer.concat([ONE_PNG, Buffer.from('FRESH')]));
    const ctx3 = { message: { kind: 'group', groupOpenid: 'g', senderId: 'u', attachments: [{ url: good, contentType: 'image/png' }, { url: fresh, contentType: 'image/png' }] },
      state: { visionHandled: [good], visionSeen: false }, text: '', rewrite(p) { this.text = String(p?.text ?? ''); }, logger };
    await hookSee.onInbound(ctx3, async () => {});
    assert.equal(srv.calls.length, 4, 'ac-image-see 只补它没处理过的那张新图');
    assert.match(ctx3.text, /好图描述/);
  } finally {
    if (savedEnv === undefined) delete process.env.QQBOT_MEMORY_DATA_ROOT; else process.env.QQBOT_MEMORY_DATA_ROOT = savedEnv;
    if (savedVisionUrl === undefined) delete process.env.QQBOT_VISION_URL; else process.env.QQBOT_VISION_URL = savedVisionUrl;
    if (savedVisionModel === undefined) delete process.env.QQBOT_VISION_MODEL; else process.env.QQBOT_VISION_MODEL = savedVisionModel;
    await srv.close();
  }
});
await ok('inbound：每张图预检只下载/算哈希一次，评分段复用同一结果（源码不变量）', async () => {
  const src = readFileSync(join(REPO, 'dist', 'transport', 'inbound.js'), 'utf8');
  assert.equal((src.match(/fetchImageBuffer\(firstImg\)/g) || []).length, 1, 'fetchImageBuffer(firstImg) 只应出现在 preflightMessageImage 内一次');
  assert.equal((src.match(/await preflightMessageImage\(firstImg/g) || []).length, 1, '评分段只应在缺失预检时兜底调用');
  assert.equal((src.match(/preflightMessageImage\(_first/g) || []).length, 1, '拼消息前只调用一次预检');
  assert.equal((src.match(/mwState\._imgPreflight/g) || []).length >= 4, true);
  assert.equal((src.match(/let _buf = await fetchImageBuffer\(_first\)/g) || []).length, 0, '旧的二次预检下载已移除');
  // 行为：预检命中本地缓存路径后返回 libItem（sha1 精确）；同一结果对象可被重复使用
  const buf = Buffer.concat([ONE_PNG, Buffer.from('PRE')]);
  const { dataRoot, stickerDir, store, id, file } = makeLibrary(buf);
  const url = 'https://multimedia.qq.com/qqfile/pre.png';
  rememberImagePath(url, file);
  const first = await inbound.preflightMessageImage?.(url, store, stickerDir, logger);
  if (!first) return; // 未导出时仅做源码不变量（当前实现已导出，见下）
  assert.equal(first.libItem?.id, id); assert.equal(first.exactId, id);
  const second = await inbound.preflightMessageImage(url, store, stickerDir, logger);
  assert.equal(second.libItem?.id, id);
});
await ok('视觉端点边界：非本地端点未授权时拒绝发图（不调用），本地失败不回退云端', async () => {
  const srv = await fakeOllama(() => ({ status: 500 }));
  try {
    const root = newRoot(); const f = join(root, 'e.png'); writeFileSync(f, ONE_PNG);
    const bad = await vision.describeImage(root, f, { endpoint: 'https://api.example.com/v1', model: 'tv' });
    assert.equal(bad.ok, false); assert.equal(bad.denied, true);
    assert.equal(srv.calls.length, 0);
  } finally { await srv.close(); }
  // 本地模型失败 → 返回失败，不存在任何自动转向云端端点的代码路径（只认配置的 endpoint）
  const srv2 = await fakeOllama(() => ({ status: 500 }));
  try {
    const root = newRoot(); const f = join(root, 'e2.png'); writeFileSync(f, ONE_PNG);
    const r = await vision.describeImage(root, f, { endpoint: srv2.url, model: 'tv' });
    assert.equal(r.ok, false); assert.equal(srv2.calls.length, 1);
  } finally { await srv2.close(); }
});

for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exitCode = fail ? 1 : 0;
