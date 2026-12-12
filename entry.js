/**
 * 包入口守卫（永远随包发布，不参与编译）。
 *
 * 为什么需要它：
 *   仓库不提交编译产物 `dist/`，而 dsh 的插件页支持"填 GitHub 仓库地址安装"。
 *   从 git 直装时若 pnpm 没有执行 `prepare`（新版 pnpm 默认拦截 git 依赖的构建脚本：
 *   `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`），装出来的包里就没有 `dist/`，
 *   宿主只会打印一句很难懂的 `failed to import`。
 *
 *   这里在入口处先自检，把"真正的原因 + 怎么办"直接打到控制台。
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const missing = [];
for (const rel of ['dist/index.js', 'client/qqbot-settings.js', 'settings-host.js', 'cordis.patch.yml']) {
  if (!existsSync(join(here, rel))) missing.push(rel);
}

if (missing.length > 0) {
  const isDistMissing = missing.includes('dist/index.js');
  console.error('');
  console.error('  ┌──────────────────────────────────────────────────────────────┐');
  console.error('  │  dsh-qqbot 安装不完整，无法启动                              │');
  console.error('  └──────────────────────────────────────────────────────────────┘');
  console.error('  缺少文件: ' + missing.join(', '));
  console.error('  安装目录: ' + here);
  console.error('');
  if (isDistMissing) {
    console.error('  【最可能的原因】你是用 "GitHub 仓库地址" 安装的。');
    console.error('   仓库不提交编译产物 dist/，而新版 pnpm 默认不允许 git 依赖执行构建脚本');
    console.error('   （报错类似 ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED），于是 dist/ 没被编译出来。');
    console.error('');
    console.error('  【最简单的解决办法】');
    console.error('   把依赖换成本包在 npm 上的发布版（自带 dist，不需要任何构建）：');
    console.error('     pnpm add dsh-qqbot-muu');
    console.error('   或者在 dsh 插件页里填【包名】 dsh-qqbot-muu （而不是 GitHub 地址）。');
    console.error('');
    console.error('  【想继续用 git 源的化】');
    console.error('   在上面那个安装目录里手动编译一次：');
    console.error('     npm install && npm run build');
    console.error('   如果报 ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED，需要在 profile 的');
    console.error('   pnpm-workspace.yaml 里允许它执行脚本（错误信息里会给出确切的 allowBuilds 写法）。');
  }
  console.error('');
  throw new Error('dsh-qqbot: 安装不完整（缺少 ' + missing.join(', ') + '），请按上面的提示处理');
}

// 自检通过 → 正常导出
// ⚠️ 2026-09-28 修：原来这里多写了一句 `export { default } from './dist/index.js'`，
//   但 dist/index.js 并没有 default 导出 → 触发
//     SyntaxError: The requested module './dist/index.js' does not provide an export named 'default'
//   → 整个插件 import 失败（宿主只报一句难懂的 "failed to import"）。
//   这是个语法级错误：哪怕自检全过，插件也永远加载不起来。
export * from './dist/index.js';

/**
 * 2026-12-05：本地算力链路的「谁负责拉起」。
 *
 * dsh 反复报 Connection error 的真正原因是没人负责把 0 显存的叫醒代理（8080）和
 * 网关（8090）留在那里：它们一旦跟着某个终端会话退出，dsh 下一次调用就是 TRANSPORT
 * 层的 Connection error。dsh 是用户一定开着的程序，所以插件加载时顺手确保代理在跑：
 *   代理（0 显存）→ 网关（0 显存）→ 用到哪个模型才拉起哪个（空闲 5 分钟卸）。
 * 幂等：已经在跑就直接返回；不加 detached，避免 Windows 给子进程开独立控制台窗口。
 */
import('node:child_process').then(async ({ spawn }) => {
  const script = 'F:\\qqbot\\scripts\\llm-wake-proxy.mjs';
  const nodeExe = 'F:\\nodejs\\node.exe';
  try {
    if (!existsSync(script) || !existsSync(nodeExe)) return;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1500);
      try {
        const r = await fetch('http://127.0.0.1:8080/wake/status', { signal: ac.signal });
        if (r.ok) return;
      } finally {
        clearTimeout(timer);
      }
    } catch { /* 没在跑 → 继续拉起 */ }
    spawn(nodeExe, [script], { stdio: 'ignore', windowsHide: true }).unref();
    try {
      // 留个证据：以后只要看到这行，就说明"由 dsh 拉起"这条路真的生效了
      const { appendFileSync, mkdirSync } = await import('node:fs');
      mkdirSync('F:\\qqbot\\logs', { recursive: true });
      appendFileSync('F:\\qqbot\\logs\\dsh-hook.log', `${new Date().toISOString()} hook fired, dsh pid=${process.pid}\n`);
    } catch { /* 日志失败不影响主流程 */ }
    console.log('[dsh-qqbot-muu] 叫醒代理未运行，已拉起（8080/8081，0 显存）');
  } catch (e) {
    console.warn(`[dsh-qqbot-muu] 叫醒代理启动失败：${e instanceof Error ? e.message : String(e)}`);
  }
}).catch(() => {});
