#!/usr/bin/env node
/**
 * dsh-task.mjs —— 用 dsh 的 headless 入口跑一次「云 API 分析 + 本地执行」任务。
 *
 *   node scripts/dsh-task.mjs "检查发版"                 # 默认 15 分钟超时
 *   node scripts/dsh-task.mjs --timeout 30 "实现某功能"
 *   node scripts/dsh-task.mjs --keep-local "只跑一次命令" # 任务后不释放本地模型
 *
 * 它解决三个实际问题：
 *   1) headless 在 workspace-write 沙箱下，任何带 stdio:'pipe' 的子进程都会 EPERM，
 *      检查脚本会大面积假红 —— 这里固定 danger-full-access，只用于本机受信任务。
 *   2) 令牌来源固定为 secrets/deepseek.txt（第一来源），多候选逐个校验后再用。
 *   3) 任务期间新拉起的本地模型（strata）在退出后自动 release，避免显存一直占着。
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const KEY_FILE = join(ROOT, 'secrets', 'deepseek.txt');

const argv = process.argv.slice(2);
const keepLocal = argv.includes('--keep-local');
let timeoutMin = 15;
const ti = argv.indexOf('--timeout');
if (ti >= 0 && argv[ti + 1]) {
  const n = Number(argv[ti + 1]);
  if (Number.isFinite(n) && n > 0) timeoutMin = n;
}
const task = argv.filter((a, i) => !a.startsWith('--') && !(ti >= 0 && i === ti + 1)).join(' ').trim();
if (!task) {
  console.error('用法: node scripts/dsh-task.mjs [--timeout 分钟] [--keep-local] "任务文本"');
  process.exit(2);
}

function strataPids() {
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq strata.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', shell: false });
  if (r.status !== 0) return [];
  return String(r.stdout || '')
    .split(/\r?\n/)
    .map((line) => (line.match(/^"strata\.exe","(\d+)"/i) || [])[1])
    .filter(Boolean);
}

async function pickKey() {
  if (!existsSync(KEY_FILE)) throw new Error(`缺少令牌文件: ${KEY_FILE}`);
  const raw = readFileSync(KEY_FILE, 'utf8');
  const keys = [...new Set((raw.match(/sk-[A-Za-z0-9_-]{10,}/g) || []))];
  if (keys.length === 0) throw new Error('secrets/deepseek.txt 中没有 sk- 令牌');
  for (const key of keys) {
    try {
      const res = await fetch('https://api.deepseek.com/models', {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return key;
      console.error(`[dsh-task] 候选令牌无效（HTTP ${res.status}），换下一个`);
    }
    catch (err) {
      console.error(`[dsh-task] 候选令牌校验失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error('secrets/deepseek.txt 里的令牌全部未通过校验');
}

const key = await pickKey();
const before = new Set(strataPids());
const startedAt = Date.now();

console.log(`[dsh-task] profile=headless timeout=${timeoutMin}min task=${task}`);

// 直接跑 dsh 的 bin.js：走 shell 会让任务文本被拆成多个参数（node -v 会被当成 dsh 的选项）。
const dshBin = join(process.env.APPDATA || '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!existsSync(dshBin)) throw new Error(`找不到 dsh 入口: ${dshBin}`);

const child = spawn(process.execPath, [dshBin, '--profile', 'headless', task], {
  cwd: ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    DEEPSEEK_API_KEY: key,
    DSH_PERMISSION_MODE: 'danger-full-access',
    NO_COLOR: '1',
  },
});

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  console.error(`[dsh-task] 超时 ${timeoutMin} 分钟，终止 dsh`);
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}, timeoutMin * 60_000);

const code = await new Promise((resolve) => child.on('exit', (c, signal) => resolve(c ?? (signal ? 1 : 0))));
clearTimeout(timer);

const secs = Math.round((Date.now() - startedAt) / 1000);
const born = [...new Set(strataPids())].filter((pid) => !before.has(pid));

if (!keepLocal && born.length > 0) {
  console.log(`[dsh-task] 本次新拉起本地模型 strata: ${born.join(',')}，开始释放显存`);
  const rel = spawnSync('python', [join(ROOT, 'services', 'compute', 'manager.py'), 'release', 'strata'], {
    cwd: ROOT, encoding: 'utf8', timeout: 180_000,
  });
  const out = `${rel.stdout || ''}${rel.stderr || ''}`.trim();
  console.log(`[dsh-task] 释放结果（exit ${rel.status}）：${out.slice(0, 400) || '(无输出)'}`);
}
else if (keepLocal) {
  console.log('[dsh-task] --keep-local：跳过本地模型释放');
}
else {
  console.log('[dsh-task] 本次没有新拉起本地模型，无需释放');
}

const left = spawnSync('tasklist', ['/FI', 'IMAGENAME eq dsh.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
const leftovers = String(left.stdout || '').split(/\r?\n/).filter((l) => /^"dsh\.exe"/i.test(l)).length;
console.log(`[dsh-task] 完成：exit=${code} 耗时=${secs}s 残留 dsh 进程=${leftovers}${timedOut ? ' (超时)' : ''}`);
process.exit(code);
