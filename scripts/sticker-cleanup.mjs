#!/usr/bin/env node
/**
 * sticker-cleanup.mjs — 把「其实不是表情包」的候选图挪进回收站（可逆）
 *
 * 背景（2026-12-13 主人报）：自动收藏会把群里的图一股脑收进候选区，
 * 截图 / 聊天记录 / 高清照片全进来了，图库越来越像回收站。
 * 现在自动收藏端加了 looksLikeSticker 粗筛；这个脚本负责把**历史上已经误收的**清出去。
 *
 * 用法：
 *   node scripts/sticker-cleanup.mjs --dry            # 只看会挪哪些
 *   node scripts/sticker-cleanup.mjs                  # 真挪（进回收站，30 天内可还原）
 *   node scripts/sticker-cleanup.mjs --dir "D:\bot\表情包"
 *
 * 判定（与 dist/features/sticker-store.js 的 looksLikeSticker 完全一致）：
 *   体积 > 1.5MB / 最长边 > 1600 / 宽高比 > 2.4 / 最短边 < 40 → 不是表情包
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StickerStore, looksLikeSticker, imageDims } from '../dist/features/sticker-store.js';

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const dirArg = (() => {
  const i = argv.indexOf('--dir');
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith('--dir='));
  return eq ? eq.slice('--dir='.length) : '';
})();

const candidates = [
  dirArg,
  join(process.cwd(), '表情包'),
  join(process.cwd(), 'dshqqbot', '表情包'),
].filter(Boolean);

const dir = candidates.find((p) => {
  try {
    readFileSync(join(p, 'index.json'));
    return true;
  } catch {
    return false;
  }
});
if (!dir) {
  console.error('找不到表情包库（index.json）。用 --dir 指到含 index.json 的目录。');
  process.exit(2);
}

console.log(`图库：${resolve(dir)}${dry ? '（dry-run，只列不动）' : ''}\n`);

const store = new StickerStore(dir);
const items = [...store.items.values()].filter((i) => i.layer === 'candidate' && !i.removed);
let moved = 0;
let missing = 0;
for (const it of items) {
  let buf;
  try {
    buf = readFileSync(store.pathOf(it.id));
  } catch {
    missing += 1;
    continue;
  }
  if (looksLikeSticker(buf)) continue;
  const d = imageDims(buf);
  const why = buf.length > 1.5 * 1024 * 1024 ? '太大'
    : !d ? '尺寸未知'
      : Math.max(d.w, d.h) > 1600 ? '最大边>1600'
        : Math.min(d.w, d.h) < 40 ? '最小边<40'
          : '宽高比>2.4';
  moved += 1;
  console.log(`${dry ? '[dry] ' : ''}${it.id} ${it.ext} ${(buf.length / 1024).toFixed(0)}KB ${d ? `${d.w}x${d.h}` : '?'} → ${why}`);
  if (!dry) store.markTrash(it.id);
}
if (!dry) store.flush();

console.log(`\n候选 ${items.length} 张 → 判定不是表情包 ${moved} 张${dry ? '（未改动）' : '，已挪进回收站'}${missing ? `；文件缺失 ${missing} 张` : ''}`);
console.log(dry ? '确认没问题就去掉 --dry 再跑一次。' : '想还原：浮窗图库 → 回收站 → 还原，或调用 sticker_restore。');
