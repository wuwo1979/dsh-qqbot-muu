#!/usr/bin/env node
/**
 * cleanup-stale.mjs — 本机旧文件安全清理（2026-12-14）
 *
 * 默认只打印将删除的内容（dry-run）；加 --apply 才真删。
 * 只清可再生的临时/旧产物，不碰 models、services、secrets、data、dshqqbot 记忆/表情库。
 *
 * 用法：
 *   node scripts/cleanup-stale.mjs
 *   node scripts/cleanup-stale.mjs --apply
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APPLY = process.argv.includes('--apply');
const now = Date.now();
const OLD = now - 30 * 24 * 3600 * 1000;

/** 明确可删的临时/测试产物（相对仓库根）。 */
const DIRS = [
  'tmp/npm-cache',
  'tmp/verify-0125',
  'tmp/verify-0126',
  'tmp/pack-check',
  'tmp/pkgtest',
  'tmp/v14',
  'tmp/v14gh',
  'tmp/tgz-check',
  'tmp/sing/probe',
  'archive/2026-11-tidy/tmp-scratch',
  'archive/2026-11-09/tmp-research',
  'out/episodes/_archive',
  'out/memory-audit',
];
const OPTIONAL = ['backups/20261203-173927/archive'];

function dirInfo(p) {
  let bytes = 0, files = 0;
  const walk = (d) => {
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(f);
      else {
        try { bytes += statSync(f).size; files += 1; } catch { /* ignore */ }
      }
    }
  };
  walk(p);
  return { bytes, files };
}

const targets = [];
for (const rel of DIRS) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) continue;
  const info = dirInfo(abs);
  targets.push({ rel, abs, ...info, reason: '可再生临时/旧产物' });
}
if (process.argv.includes('--include-backups')) {
  for (const rel of OPTIONAL) {
    const abs = join(ROOT, rel);
    if (existsSync(abs)) targets.push({ rel, abs, ...dirInfo(abs), reason: '旧备份（--include-backups）' });
  }
}
// 根目录空 tmp 目录
for (const name of readdirSync(ROOT)) {
  if (!/^tmp/i.test(name)) continue;
  const abs = join(ROOT, name);
  try {
    if (statSync(abs).isDirectory() && readdirSync(abs).length === 0) targets.push({ rel: name, abs, bytes: 0, files: 0, reason: '空临时目录' });
  } catch { /* ignore */ }
}
// tmp 下超过 30 天的 jsonl（只清旧日志，不碰图片/模型）
for (const name of readdirSync(join(ROOT, 'tmp'), { withFileTypes: true })) {
  if (!name.isFile() || !name.name.endsWith('.jsonl')) continue;
  const abs = join(ROOT, 'tmp', name.name);
  try {
    if (statSync(abs).mtimeMs < OLD) {
      const st = statSync(abs);
      targets.push({ rel: relative(ROOT, abs).replace(/\\/g, '/'), abs, bytes: st.size, files: 1, reason: 'tmp 超过 30 天' });
    }
  } catch { /* ignore */ }
}

let total = 0;
for (const t of targets) {
  total += t.bytes;
  console.log(`${APPLY ? '删除' : '候选'} ${t.rel}  ${(t.bytes / 1048576).toFixed(1)}MB  ${t.files} 文件  — ${t.reason}`);
}
console.log(`\n共 ${targets.length} 项，可释放约 ${(total / 1048576).toFixed(1)} MB${APPLY ? '' : '（dry-run，加 --apply 才删）'}`);
if (APPLY) {
  let failed = 0;
  for (const t of targets) {
    try { rmSync(t.abs, { recursive: true, force: true }); }
    catch (e) { failed += 1; console.error(`删除失败 ${t.rel}: ${e instanceof Error ? e.message : e}`); }
  }
  console.log(failed ? `完成，但有 ${failed} 项失败` : '清理完成');
  process.exitCode = failed ? 1 : 0;
}
