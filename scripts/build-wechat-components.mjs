// 从 docs/wechat-components-manifest.json 白名单重建微信桥与微信插件源码（不含任何运行数据/配置/日志/数据库）。
// 用法：
//   node scripts/build-wechat-components.mjs --verify                # 校验当前工作区的 22 个组件文件与清单一致
//   node scripts/build-wechat-components.mjs --from <已核验源目录> [--into <目标目录>]   # 按清单复制并逐文件校验 sha256
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const manifest = JSON.parse(readFileSync(join(ROOT, 'docs', 'wechat-components-manifest.json'), 'utf8'));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const allowed = new Set();
for (const [group, files] of Object.entries(manifest.groups)) {
  for (const f of files) {
    if (f.path.includes('..') || !f.path.startsWith(group + '/')) throw new Error('清单路径越界：' + f.path);
    if (/\.(db|sqlite|log|jsonl|env|key|pem)$/i.test(f.path) || /(^|\/)(config|secrets?|data|messages?)(\/|\.|$)/i.test(f.path)) {
      throw new Error('清单包含疑似运行数据/配置：' + f.path);
    }
    allowed.add(f.path);
  }
}
if (args.includes('--verify')) {
  let bad = 0;
  for (const [group, files] of Object.entries(manifest.groups)) {
    for (const f of files) {
      const p = join(ROOT, f.path);
      if (!existsSync(p)) { console.error('MISSING', f.path); bad++; continue; }
      const buf = readFileSync(p);
      if (buf.length !== f.bytes || sha256(buf) !== f.sha256) { console.error('MISMATCH', f.path); bad++; }
    }
  }
  if (bad) { console.error(`组件校验失败：${bad} 个文件不一致`); process.exit(1); }
  console.log(`OK 组件校验通过：${allowed.size} 个文件与清单一致`);
  process.exit(0);
}
const from = resolve(arg('--from', ROOT));
const into = resolve(arg('--into', ROOT));
let copied = 0;
for (const f of Object.values(manifest.groups).flat()) {
  const src = join(from, f.path);
  if (!existsSync(src)) throw new Error('源文件缺失：' + f.path);
  const buf = readFileSync(src);
  if (buf.length !== f.bytes || sha256(buf) !== f.sha256) throw new Error('源文件与清单摘要不一致：' + f.path);
  const dst = join(into, f.path);
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, buf);
  copied++;
}
console.log(`OK 已按清单重建 ${copied} 个组件文件 → ${into}`);
