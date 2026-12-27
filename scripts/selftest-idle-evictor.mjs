/**
 * selftest-idle-evictor.mjs — 闲置回收不能把正在长任务里的活跃回合当“闲置”
 *
 * 事故（2026-12-26）：视频任务跑到 30 分钟时，会话从最后一次入站之后被算作闲置，
 * IdleEvictor 直接 cancel + dispose，正常出图中的回合被终止。活跃回合应跳过闲置回收；
 * 只有真正空闲（或已被看门狗取消、turnActive 已翻回 false）的旧会话才回收。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const { IdleEvictor } = await import(pathToFileURL(join(here, '..', 'dist', 'session', 'idle-evictor.js')).href);

let checks = 0, failed = 0;
const seen = [];
function check(title, cond, detail) {
  checks += 1;
  if (!cond) failed += 1;
  seen.push((cond ? '  ✓ ' : '  ✗ ') + title + (detail ? '  ' + detail : ''));
}

try {
  const now = Date.now();
  const timeoutMs = 60_000;
  const sessions = new Map([
    ['active-old', { turnActive: true, lastActivity: now - 9_000_000 }],
    ['idle-old', { turnActive: false, lastActivity: now - 9_000_000 }],
    ['legacy-idle-old', { lastActivity: now - 9_000_000 }],
    ['idle-recent', { turnActive: false, lastActivity: now - 1_000 }],
  ]);
  const evicted = [];
  const evictor = new IdleEvictor(sessions, timeoutMs, (key) => evicted.push(key));
  try { evictor.check(); } finally { evictor.dispose(); }

  check('active 回合即使最后入站在很久以前也不回收', !evicted.includes('active-old'));
  check('真正闲置的旧会话仍会回收', evicted.includes('idle-old'));
  check('没有 turnActive 的旧版闲置记录仍会回收', evicted.includes('legacy-idle-old'));
  check('最近还活跃的会话不回收', !evicted.includes('idle-recent'));
  check('只回收该回收的两条', evicted.length === 2, JSON.stringify(evicted));
} catch (e) {
  check('夹具异常：' + (e && e.message ? e.message : String(e)), false);
}

console.log(seen.join('\n'));
console.log('\n通过 ' + (checks - failed) + ' 项，失败 ' + failed + ' 项');
process.exitCode = failed ? 1 : 0;
