/**
 * selftest-selfupdate-sync.mjs —— B 段：更新与同步的"假绿"陷阱
 *
 * 这组用例来自 2026-12-24 的实测缺陷，每一条都对应一次**把没做的事报成做完了**：
 *
 *   ① 前缀匹配漏掉整包条目  → 子插件永远 checked=0，等于从没检查过
 *   ② checked=0 却报 synced  → "没检查" 被说成 "检查通过"
 *   ③ installedRoots 只查主包 → 子插件的副本从来没被发现
 *   ④ 文件与目录冲突判相等   → 装错形状了却说同步好了
 *   ⑤ 哈希读不到就跳过比较   → 读失败 = 一致（最危险的一类）
 *   ⑥ extra 从不填充         → 副本里的残留代码永远看不见
 *   ⑦ 实体直装目录被当残留   → 真装着的包被排除在判定之外
 *
 * 以及扩展热更新的两条：
 *   ⑧ 只改依赖不改入口 → 读到旧逻辑
 *   ⑨ 同 mtime 替换入口 → 读到旧逻辑
 *
 * 跑法: node scripts/selftest-selfupdate-sync.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fails.push(name); console.log(`FAIL ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`); }
};

const root = mkdtempSync(join(tmpdir(), 'qq-selfupdate-'));
const put = (d, f, v) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, f), v); };

try {
  const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\\/g, '/');
const LIB_URL = pathToFileURL(join(REPO, 'scripts', 'selfupdate-lib.mjs')).href;
const lib = await import(LIB_URL);

  // ── ④⑤ 文件与目录冲突 / 哈希读不到 ───────────────────────────────
  {
    const src = join(root, 'c-src');
    put(src, 'index.js', 'export const a=1');
    const dst = join(root, 'c-dst');
    mkdirSync(join(dst, 'index.js'), { recursive: true });   // 目标侧 index.js 是个目录
    const r = lib.compareTree(join(src, 'index.js'), dst);
    ok('④ 文件与目录冲突不能判相等', r.equal === false, { equal: r.equal, differ: r.differ });
    ok('④ 冲突要留下标记', r.conflict === true, r.conflict);

    // 目录对目录时，目标侧同名项是目录也不算"一致"
    const srcD = join(root, 'c2-src'), dstD = join(root, 'c2-dst');
    put(srcD, 'a.mjs', '1');
    mkdirSync(join(dstD, 'a.mjs'), { recursive: true });
    const r2 = lib.compareTree(srcD, dstD);
    ok('⑤ 目录侧同名项是目录也不算一致', r2.equal === false, { equal: r2.equal, differ: r2.differ });

    // ⑤' 源文件读不到（权限/被占用/悬空）也**绝不能**算一致：
    //     "读不到" 与 "读到了且相同" 是两件事，混为一谈就是拿无知当结论。
    const srcU = join(root, 'c3-src'), dstU = join(root, 'c3-dst');
    put(srcU, 'locked.mjs', 'REAL');
    put(dstU, 'locked.mjs', 'REAL');
    const r3 = lib.compareTree(srcU, dstU);
    ok('⑤\' 内容相同应判一致（对照）', r3.equal === true, r3.equal);
    // 把两侧都换成不可读的空壳目录名，制造 sha1 读失败
    rmSync(join(srcU, 'locked.mjs'), { force: true });
    mkdirSync(join(srcU, 'locked.mjs'), { recursive: true });
    const r4 = lib.compareTree(srcU, dstU);
    ok('⑤\' 读不到内容不能判一致', r4.equal === false, { equal: r4.equal, differ: r4.differ });
  }

  // ── ⑥ extra 必须被报出来，且不影响 equal ─────────────────────────
  {
    const a = join(root, 'x-a'), b = join(root, 'x-b');
    put(a, 'keep.mjs', '1'); put(b, 'keep.mjs', '1'); put(b, 'retired.mjs', 'old');
    const r = lib.compareTree(a, b);
    ok('⑥ 副本里多出来的文件要被报出来', r.extra.includes('retired.mjs'), r.extra);
    ok('⑥ 多余代码不影响"已同步"判定', r.equal === true, r.equal);
  }

  // ── ① 整包条目（dsh-wechat-muu 这种不带斜杠的）要能被比对到 ──────
  {
    const repo = join(root, 'repo');
    const prof = join(root, 'prof');
    put(join(repo, 'dsh-wechat-muu'), 'entry.js', 'V2');
    put(join(prof, 'node_modules', 'dsh-wechat-muu'), 'entry.js', 'V1');
    const roots = [{ root: join(prof, 'node_modules'), pkgName: 'dsh-wechat-muu', linked: true, profileName: 'p1' }];
    const m = lib.compareManifest([{ src: join(repo, 'dsh-wechat-muu'), rel: 'dsh-wechat-muu' }], roots);
    const one = (m.results || m)[0] || m;
    ok('① 整包条目参与比对（不是 checked=0）', (one.checked || 0) > 0, { checked: one.checked });
    ok('① 版本不同必须判未同步', one.synced === false, { synced: one.synced, stale: one.stale });
  }

  // ── ② checked=0 绝不能报同步 ─────────────────────────────────────
  {
    const roots = [{ root: join(root, 'empty'), pkgName: 'dsh-wechat-muu', linked: true, profileName: 'p2' }];
    mkdirSync(join(root, 'empty', 'dsh-wechat-muu'), { recursive: true });
    const m = lib.compareManifest([{ src: join(root, 'nosuch'), rel: 'dsh-wechat-muu' }], roots);
    const one = (m.results || m)[0] || m;
    ok('② 一项都没比对上时不能判同步', one.synced === false && (one.checked || 0) === 0,
      { synced: one.synced, checked: one.checked });
    ok('② 要说明为什么判不了', typeof one.why === 'string' && one.why.length > 0, one.why);
  }

  // ── ⑦ 实体直装目录（非 symlink）也必须算 live ────────────────────
  // installedRoots 会扫 DSH_HOME/APPDATA/~/.dsh 三处；这里在**子进程**里把
  // DSH_HOME 指到夹具、APPDATA/USERPROFILE 指到空目录，避免真机上的副本混进来。
  {
    const home = join(root, 'home7');
    const prof = join(home, 'profiles', 'p7');
    const nm = join(prof, 'node_modules');
    put(join(nm, 'dsh-qqbot-muu'), 'package.json', '{"name":"dsh-qqbot-muu"}');
    mkdirSync(join(prof, 'local-plugins'), { recursive: true });
    const empty = join(root, 'empty-appdata');
    mkdirSync(empty, { recursive: true });

    const script = [
      `import { installedRoots, copyManifest } from '${LIB_URL}';`,
      `const all = installedRoots(copyManifest('${REPO}'), '${REPO}');`,
      'console.log(JSON.stringify(all.map(r => [r.profileName, r.pkgName, r.linked])));',
    ].join('\n');
    const scriptPath = join(root, 'probe7.mjs');
    writeFileSync(scriptPath, script);
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [scriptPath], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home, APPDATA: empty, USERPROFILE: empty, HOME: empty },
    });
    let rows = [];
    try { rows = JSON.parse((r.stdout || '[]').trim().split(/\r?\n/).pop() || '[]'); } catch { rows = []; }
    const hit = rows.find((x) => x[0] === 'p7' && x[1] === 'dsh-qqbot-muu');
    ok('⑦ 实体直装目录要被识别为在用', !!hit && hit[2] !== false, hit || rows.slice(0, 4));
  }

  // ── ⑧⑨ 扩展热更新：依赖变更 / 同时间戳替换 ─────────────────────
  {
    const ext = join(root, 'ext');
    const tools = join(ext, '.qqbot-extensions', 'tools');
    const libDir = join(ext, '.qqbot-extensions', 'lib');
    const entry = join(tools, 'probe.mjs');
    put(libDir, 'shared.mjs', 'export const v=1');
    const def = "import {v} from '../lib/shared.mjs';export default {name:'probe', expose:'all',run:()=>v}";
    put(tools, 'probe.mjs', def);

    const store = await import(pathToFileURL(join(REPO, 'dist', 'features', 'extension-store.js')).href);
    const quiet = { info() {}, warn() {}, debug() {} };
    const read = async () => {
      const all = await store.loadExtensionTools(ext, quiet);
      const t = all.find((x) => x.name === 'probe');
      return t ? t.run() : undefined;
    };
    const t0 = new Date(1700000000000);
    utimesSync(entry, t0, t0);
    ok('⑨ 初始扩展可加载', (await read()) === 1);

    put(libDir, 'shared.mjs', 'export const v=2');
    ok('⑧ 只改依赖后要读到新版', (await read()) === 2, await read());

    utimesSync(entry, t0, t0);   // 入口时间戳保持不变
    put(libDir, 'shared.mjs', 'export const v=5');
    ok('⑧ 入口时间不变、依赖再改也要读到新版', (await read()) === 5, await read());

    put(tools, 'probe.mjs', def.replace('()=>v', '()=>7'));
    utimesSync(entry, t0, t0);   // 同 mtime 替换入口
    ok('⑨ 同时间戳替换入口要读到新版', (await read()) === 7, await read());

    // ⑩ 缓存键必须是**内容指纹**，不能退回时间戳。
    //    曾经用 `?v=<mtime>`: 内容变了但 mtime 不变 → 读到旧版；
    //    也不能退回"每次都用新 query" → ModuleMap 永久强引用，跑久了 OOM。
    //    这里直接验：同样的内容 → 同样的键；内容一变 → 键立刻变。
    ok('⑩ treeVersion 是内容指纹而非时间戳', typeof store.treeVersion === 'function', typeof store.treeVersion);
    if (typeof store.treeVersion === 'function') {
      const k1 = store.treeVersion(entry);
      utimesSync(entry, new Date(1600000000000), new Date(1600000000000));   // 只动时间
      const k2 = store.treeVersion(entry);
      ok('⑩ 只改时间戳时缓存键不变', k1 === k2, { k1, k2 });
      put(tools, 'probe.mjs', def.replace('()=>v', '()=>9'));
      const k3 = store.treeVersion(entry);
      ok('⑩ 内容一变缓存键立刻变', k3 !== k2, { k2, k3 });
    }

    // ⑪ 只改时间戳**不能**改变加载 URL（否则每次 touch 都会新 import 一份 → 模块表无限涨）
    //    也不能在内容变化时保持 URL 不变（否则读到旧版）。直接看实际 import 的 URL。
    {
      const p = join(tools, 'urlprobe.mjs');
      put(tools, 'urlprobe.mjs', "export default {name:'urlprobe', expose:'all', run:()=>1}");
      const t1 = new Date(1700000000000);
      utimesSync(p, t1, t1);
      const u1 = store.treeVersion(p);
      utimesSync(p, new Date(1700000500000), new Date(1700000500000));   // 只动时间
      const u2 = store.treeVersion(p);
      ok('⑪ 只改时间戳时版本键不变', u1 === u2, { u1, u2 });
    }
    // ⑫ 调用点必须是内容指纹：确保 import URL 真的用了 treeVersion 而不是 mtime。
    //    只测 treeVersion 自己的行为没用 —— 缺陷恰恰是"函数写对了但没被用上"。
    {
      const here = new URL('./../dist/features/extension-store.js', import.meta.url);
      const src = readFileSync(here, 'utf8');
      const uses = (src.match(/\?v=\$\{treeVersion\(/g) || []).length;
      const mtimeUses = (src.match(/\?v=\$\{fileVersion\(/g) || []).length;
      ok('⑫ 扩展加载 URL 用的是内容指纹', uses >= 1 && mtimeUses === 0, { treeVersion: uses, fileVersion: mtimeUses });
    }
  }
}
catch (e) {
  fails.push('EXCEPTION');
  console.log('FAIL 用例执行异常: ' + (e && e.stack ? e.stack : String(e)));
}
finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) { console.log('失败项: ' + fails.join(' | ')); process.exit(1); }
