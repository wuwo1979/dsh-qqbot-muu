import { existsSync as __existsSync } from 'node:fs'
const __repoRoot = (() => {
  let cached = ''
  const norm = (p) => String(p || '').split(String.fromCharCode(92)).join('/')
  return () => {
    if (cached) return cached
    const cands = []
    const env = String(process.env.QQBOT_ROOT || process.env.QQBOT_REPO_ROOT || '').trim()
    if (env) cands.push(norm(env))
    try {
      let here = decodeURIComponent(new URL('.', import.meta.url).pathname)
      if (here[0] === '/' && here[2] === ':') here = here.slice(1)
      here = norm(here).replace(/\/+$/, '')
      let d = here
      for (let i = 0; i < 6; i += 1) {
        if (!d) break
        cands.push(d)
        const k = d.lastIndexOf('/')
        d = k > 0 ? d.slice(0, k) : ''
      }
    } catch { /* noop */ }
    try { cands.push(norm(process.cwd())) } catch { /* noop */ }
    for (const c of cands) {
      try {
        if (c && (__existsSync(c + '/qqbot-mod/muu-shared.mjs') || __existsSync(c + '/dshqqbot'))) { cached = c; return cached }
      } catch { /* noop */ }
    }
    cached = norm(cands.find(Boolean) || '.')
    return cached
  }
})()
/**
 * index.js — DSH 插件壳（市场兼容层）
 *
 * 这个包的主体是「扩展包 + 补丁集」，真正的功能在 `.qqbot-extensions/` 与
 * `qqbot-mod/patches/` 里。这里提供最小但真实的 cordis 插件入口，让
 * `dsh plugin add dsh-qqbot-muu` / 插件市场能识别并加载它。
 *
 * 它不做任何危险操作：只注册一个启动日志和一个状态说明；安装扩展仍走
 * `dsh-qqbot-muu-install`（install.mjs），避免插件加载时偷偷改用户文件。
 */
export const name = 'dsh-qqbot-muu';
export const inject = [];

/**
 * 2026-12-05：本地算力链路的"谁负责拉起"。
 *
 * 之前 dsh 反复报 Connection error，根因不是模型起不来，而是没人负责把
 * 0 显存的叫醒代理（8080）和网关（8090）留在那里 —— 它们一旦跟着某个终端会话
 * 退出，dsh 下一次调用就是 TRANSPORT 层的 Connection error。
 * dsh 是用户一定会开着的程序，所以让插件加载时顺手确保代理在跑：
 *   代理（0 显存）→ 网关（0 显存）→ 用到哪个模型才拉起哪个（空闲 5 分钟卸）。
 * 幂等：已经在跑就直接返回，不会起第二个。
 */
async function ensureWakeProxy(ctx) {
  const script = 'F:\\qqbot\\scripts\\llm-wake-proxy.mjs';
  try {
    if (!__existsSync(script)) return;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    try {
      const r = await fetch('http://127.0.0.1:8080/wake/status', { signal: ac.signal });
      if (r.ok) return; // 已经在跑
    } finally {
      clearTimeout(timer);
    }
    const { spawn } = await import('node:child_process');
    spawn(process.execPath, [script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    ctx.logger?.info?.('[dsh-qqbot-muu] 叫醒代理未运行，已拉起（8080/8081，0 显存）');
  } catch (e) {
    ctx.logger?.warn?.(`[dsh-qqbot-muu] 叫醒代理启动失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

export function apply(ctx, config = {}) {
  const dataRoot = String(config.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT || __repoRoot() + "/dshqqbot");
  ctx.logger?.info?.(
    `[dsh-qqbot-muu] extension pack loaded (dataRoot=${dataRoot}). ` +
      'Run `dsh-qqbot-muu-install` to install/update .qqbot-extensions and patches.',
  );
  ensureWakeProxy(ctx);
}
