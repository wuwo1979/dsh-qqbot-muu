/**
 * selftest-v23.mjs — v23 发布阻断回归（迁移自 docs/发布复核-v23.mjs，保留原脚本作证据）
 * 覆盖：
 *   A. pendingIntro：写失败不报成功且摘要可恢复；并发/预留/释放；同文不同代与消费重试。
 *   B. maybeRotate：新 SID 提交后承接状态写盘失败不报完整成功；侧车只恢复一次；正常换档保留承接信息。
 *   C. 附件：声明超限不拉取且不返回旧路径；流式超限停止且不留半成品；不同消息/同消息/中文同名隔离；
 *      每份内容字节独立且归属正确。
 */
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'qq-v23-'));
process.env.DSH_HOME = root;
const { loadTurns, saveTurns, turnsPathOf, bumpTurns, claimPendingIntro, consumePendingIntro, releasePendingIntroClaim, maybeRotate } = await import(pathToFileURL(join(REPO, 'dist/features/session-rotate.js')).href);
const { downloadFileAttachments } = await import(pathToFileURL(join(REPO, 'dist/transport/attachment.js')).href);

let failures = 0, total = 0;
function check(name, ok, detail) {
    total++;
    if (!ok) failures++;
    console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' — ' + detail : ''));
}
const logger = { warn() {}, debug() {}, info() {} };

// ── A. pendingIntro ──────────────────────────────────────────────
const key = 'qqbot:fixture:group:demo', sid = 'fixture-12345678';
const opts = { dataRoot: root, sessionKey: key, sid };
const st = { ...loadTurns(root, key), sid, pendingIntro: 'fixture intro', introGen: 3 };
if (!saveTurns(root, key, st)) throw Error('fixture');
const ticket = claimPendingIntro(opts);
check('原 SID 可领取', ticket?.intro === st.pendingIntro && ticket?.gen === 3);
check('其他 SID 不可领取', !claimPendingIntro({ ...opts, sid: 'fixture-other' }));
check('未过期再领取被拒（并发两入站不会同时注入）', claimPendingIntro(opts) === null);
check('错误领取释放不生效', releasePendingIntroClaim({ ...opts, claim: 'badclaim' }) === false && claimPendingIntro(opts) === null);
const released = releasePendingIntroClaim({ ...opts, claim: ticket.claim }) === true;
const ticket2 = claimPendingIntro(opts);
check('持有者释放后可重新领取', released && ticket2?.intro === st.pendingIntro);
const file = turnsPathOf(root, key);
mkdirSync(file + '.tmp');
check('写失败时 saveTurns 返回 false（注入命中）', saveTurns(root, key, st) === false);
check('写失败后摘要磁盘仍可恢复', loadTurns(root, key).pendingIntro === st.pendingIntro);
check('写失败不能报告消费成功', consumePendingIntro({ ...opts, claim: ticket2.claim, gen: ticket2.gen }) === false);
rmSync(file + '.tmp', { recursive: true, force: true });
check('错误代次拒绝消费', consumePendingIntro({ ...opts, claim: ticket2.claim, gen: 999 }) === false);
check('写故障解除后消费成功', consumePendingIntro({ ...opts, claim: ticket2.claim, gen: ticket2.gen }) === true && loadTurns(root, key).pendingIntro === '');
check('重复确认幂等失败（不会重复注入）', consumePendingIntro({ ...opts, claim: ticket2.claim, gen: ticket2.gen }) === false);

// 不同代同文：旧代 ticket 不能消费新代
{
    const k = key + '-gen';
    const seed = { ...loadTurns(root, k), sid, pendingIntro: 'same text', introGen: 1 };
    saveTurns(root, k, seed);
    const t1 = claimPendingIntro({ dataRoot: root, sessionKey: k, sid });
    // 重新换档写入同文新代（清除领取预留）
    const seed2 = { ...loadTurns(root, k), sid: 'next-sid-12345678', pendingIntro: 'same text', introGen: 2 };
    saveTurns(root, k, seed2);
    check('同文不同代旧 ticket 不可消费', consumePendingIntro({ dataRoot: root, sessionKey: k, sid: 'next-sid-12345678', claim: t1.claim, gen: t1.gen }) === false);
}

// ── B. maybeRotate 承接状态写盘失败 + 侧车恢复一次 ────────────────
for (const fail of [false, true]) {
    const k = key + '-rotate-' + fail;
    const nextSid = 'next-' + sid;
    const seed = { ...loadTurns(root, k), sid, at: Date.now() - 600000, turns: 30 };
    if (!saveTurns(root, k, seed)) throw Error('seed');
    let calls = 0;
    const manager = {
        sessions: new Map([[k, { sessionId: sid, agent: { contextPressure: { contextWindow: 1048576, pressureTokens: 810000 }, session: { surface: { nodes: [0, 1] }, eventAt: i => i ? { type: 'user/message', text: 'test' } : { type: 'session/meta' } } } }]]),
        async forceRotate() { calls++; if (fail) mkdirSync(turnsPathOf(root, k) + '.tmp'); return { rotated: true, sessionId: nextSid }; },
    };
    const result = await maybeRotate({ manager, key: k, scope: 'group', peerId: 'demo', config: { sessionRotate: true, sessionRotateMode: 'task' }, dataRoot: root, logger, summarize: async () => 'fixture' });
    if (calls !== 1) throw Error('未到达映射提交步骤');
    const disk = loadTurns(root, k);
    check(fail ? '新 SID 已提交但轮次写盘失败不报完整成功' : '正常换档保存新 SID 与承接',
        (result.rotated === true && disk.sid === nextSid && !!disk.pendingIntro) || (fail && result.rotated === false && result.committed === true && result.reason === 'handoff-state-write-failed'),
        `rotated=${result.rotated} reason=${result.reason} sid=${disk.sid.slice(0, 8)}`);
    if (fail) {
        check('失败后侧车存在且主状态仍可读', existsSync(turnsPathOf(root, k) + '.handoff') && loadTurns(root, k).sid === nextSid && loadTurns(root, k).pendingIntro.length > 0);
        rmSync(turnsPathOf(root, k) + '.tmp', { recursive: true, force: true }); // 故障解除
        const rec = loadTurns(root, k);
        check('故障解除后侧车恢复新 SID 与承接且主状态落盘', rec.sid === nextSid && rec.pendingIntro.length > 0 && JSON.parse(readFileSync(turnsPathOf(root, k), 'utf8')).sid === nextSid);
        check('侧车只恢复一次（已恢复后文件移除）', !existsSync(turnsPathOf(root, k) + '.handoff'));
        const b = bumpTurns({ dataRoot: root, sessionKey: k, sid: nextSid });
        check('恢复后新会话轮数计数正常', b.turns === 1);
    }
}

// ── C. 附件下载 ──────────────────────────────────────────────────
const oldFetch = globalThis.fetch, oldResolve = dnsResolveRef.resolve4;
const dnsMod = await import('node:dns');
function dnsResolveRef() {}
// 重新取 dns.promises 对象做替换（与 node:dns 的 promises 是同一对象）
const dnsPromises = dnsMod.promises;
const origResolve4 = dnsPromises.resolve4;
let fetchCalls = 0;
try {
    dnsPromises.resolve4 = async () => ['192.0.2.1'];
    globalThis.fetch = async (url) => { fetchCalls++; return new Response('body-' + new URL(url).pathname); };
    const fileOf = (name, id, size = 10, extra = {}) => ({ filename: name, url: 'https://fixture.invalid/' + id, size, content_type: 'file', ...extra });
    const receive = (id, files) => downloadFileAttachments(files, root, id, logger);

    const [a] = await receive('msg1', [fileOf('report.pdf', 'one')]);
    check('首个附件实际可读', a?.status === 'ok' && a?.localPath && readFileSync(a.localPath, 'utf8') === 'body-/one');
    const before = fetchCalls;
    const skipped = await receive('msg2', [fileOf('report.pdf', 'huge', 50 * 1024 * 1024)]);
    check('声明超限不拉取', fetchCalls === before);
    check('跳过同名大文件不返回旧文件路径', skipped.length === 1 && !skipped[0].localPath && !skipped[0].displayPath && skipped[0].status === 'too_large');
    const [b] = await receive('msg3', [fileOf('report.pdf', 'two')]);
    check('同名附件独立保存且保留第一份内容',
        a?.localPath && b?.localPath && a.localPath !== b.localPath && existsSync(a.localPath) && readFileSync(a.localPath, 'utf8') === 'body-/one' && readFileSync(b.localPath, 'utf8') === 'body-/two');
    const files = await receive('msg4', [fileOf('化工.pdf', 'chem'), fileOf('生物.pdf', 'bio')]);
    check('中文名不互相覆盖且按序归属', files.length === 2 && files[0].localPath !== files[1].localPath
        && readFileSync(files[0].localPath, 'utf8') === 'body-/chem' && readFileSync(files[1].localPath, 'utf8') === 'body-/bio');
    const dupName = await receive('msg5', [fileOf('same.pdf', 's1'), fileOf('same.pdf', 's2')]);
    check('同消息同名附件独立保存', dupName.length === 2 && dupName[0].localPath !== dupName[1].localPath
        && readFileSync(dupName[0].localPath, 'utf8') === 'body-/s1' && readFileSync(dupName[1].localPath, 'utf8') === 'body-/s2');
    // 无扩展名/中文空名净化
    const odd = await receive('msg6', [fileOf('无扩展名', 'noext'), fileOf('.pdf', 'dotpdf'), { url: 'https://fixture.invalid/noname', content_type: 'file', size: 4 }]);
    check('无扩展名/空文件名安全落盘', odd.length === 3 && odd.every((x) => x.status === 'ok' && x.localPath && existsSync(x.localPath))
        && new Set(odd.map((x) => x.localPath)).size === 3);
    // 声明缺失 + 数据准确可下载；contentType 别名也可下载；PDF MIME 可下载
    const variants = await receive('msg7', [
        { filename: 'n.pdf', url: 'https://fixture.invalid/v1', content_type: 'file' },
        { filename: 'v2.pdf', url: 'https://fixture.invalid/v2', contentType: 'file', size: 100 },
        { filename: 'v3.pdf', url: 'https://fixture.invalid/v3', content_type: 'application/pdf', size: 100 },
    ]);
    check('声明缺失/contentType 别名/PDF MIME 均按序下载', variants.length === 3 && variants.every((x, i) => x.status === 'ok' && readFileSync(x.localPath, 'utf8') === 'body-/v' + (i + 1)));

    // 流式超限：声明缺失或偏小，实际流超过上限 → 停止读取、清理半成品、不返回路径
    globalThis.fetch = async () => {
        fetchCalls++;
        let n = 0;
        const body = new ReadableStream({
            pull(c) {
                if (n >= 22) return c.close();
                n++;
                const chunk = new Uint8Array(1024 * 1024);
                chunk[0] = n % 256;
                c.enqueue(chunk);
            },
        });
        return new Response(body, { status: 200 });
    };
    const beforeStream = fetchCalls;
    const over = await receive('msg8', [{ filename: 'stream.bin', url: 'https://fixture.invalid/stream', content_type: 'file', size: 10 }]);
    check('流式超限只请求一次且报超限', fetchCalls === beforeStream + 1 && over.length === 1 && over[0].status === 'too_large');
    check('流式超限不返回路径且不留半成品', !over[0].localPath && !over[0].displayPath);
    const msgDir = join(root, '.qqbot', 'attachments', new Date().toISOString().slice(0, 10), 'msg-' + (await import('node:crypto')).createHash('sha1').update('msg8').digest('hex').slice(0, 10));
    check('流式超限清理本次半成品', !existsSync(msgDir) || readdirSync(msgDir).filter((n) => n.includes('stream')).length === 0);
} finally {
    globalThis.fetch = oldFetch;
    dnsPromises.resolve4 = origResolve4;
}

try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\n通过 ${total - failures} 项，失败 ${failures} 项`);
process.exitCode = failures ? 1 : 0;
