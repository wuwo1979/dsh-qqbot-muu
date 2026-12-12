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
 * local-model.mjs — 本地模型的控制面板（给模型调用，也给人手动用）
 *
 * 为什么需要它（2026-12-04 主人要求）：
 *   "不一定需要常驻，但得能拉起" —— Ollama 平时可以卸掉（省显存），
 *   但不能像 12-04 那样"桌面版被关了，整晚每条消息都静默走云端"。
 *   于是把「查状态 / 拉起 / 预热 / 卸下」做成一个工具：
 *     · 她自己在需要时能看一眼本地模型在不在、能不能用上；
 *     · 人也能在会话里直接说"把本地模型拉起来/先卸掉"。
 *
 * 统一口径（别再让人以为有好几个本地模型）：
 *   本地只有一个模型 = local-llm-config.json 里的 model（当前 muu-8b-q8:latest）。
 *   消息、定时问候、游戏都走它；只有它不可用时才升到云端。
 */
import { loadConfig, dataRootOf, health, warmup } from '../lib/local-llm.mjs';

export default {
  name: 'local_model',
  description: '本地小模型（家里那只 8B）：status=在不在/能不能用；start=把 Ollama 拉起来；warm=预加载省冷启动；unload=先卸掉省显存。'
    + '除非用户明确问起或要让本地模型干活，不要主动调用。',
  inputSchema: {
    action: { type: 'string', required: true, description: 'status | start | warm | unload' },
  },

  run: async (args, env) => {
    const action = String(args?.action || 'status').trim();
    const cfg = loadConfig(dataRootOf({ dataRoot: env?.dataRoot } || {}));
    const model = String(cfg?.model || '');
    const base = String(cfg?.baseUrl || '');
    try {
      if (action === 'status') {
        const h = await health(cfg, true);
        const lines = [
          `本地模型：${h.ok ? '服务在线' : '服务离线'}${h.ok ? (h.hasModel ? `，${model} 已就绪` : `，但没找到 ${model}`) : `（${h.error || '连不上'}）`}`,
          `地址：${base}｜已装模型 ${(h.models || []).length} 个`,
        ];
        if (!h.ok) lines.push('要拉起就说「把本地模型拉起来」（等价 action=start）。');
        return { ok: true, msg: lines.join('\n') };
      }
      if (action === 'start' || action === 'warm') {
        // 阶段 0：只有"明确要求拉起"这里的调用才允许唤醒（health 默认不再有副作用）
        let h = await health(cfg, true, { allowStart: true });
        if (!h.ok) {
          // health() 内部会限频拉起 Ollama / Strata；这里等它把端口开出来
          for (let i = 0; i < 5 && !h.ok; i += 1) {
            await new Promise((r) => setTimeout(r, 2000));
            h = await health(cfg, true);
          }
        }
        if (!h.ok) return { ok: false, msg: `没拉起来：${h.error || '连不上'}（检查 Ollama 是否安装）` };
        if (!h.hasModel) return { ok: false, msg: `服务起来了，但没有模型 ${model}（ollama pull ${model}）` };
        if (action === 'warm') {
          try { await warmup(cfg); } catch { /* 预热失败不影响使用 */ }
        }
        return { ok: true, msg: `${model} 已就绪${action === 'warm' ? '，并已预加载' : ''}。` };
      }
      if (action === 'unload') {
        const res = await fetch(base.replace(/\/+$/, '') + '/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0, prompt: '' }),
        });
        if (!res.ok) return { ok: false, msg: `卸载失败 HTTP ${res.status}` };
        return { ok: true, msg: `${model} 已卸下（不占显存；下次用会冷启动约 18 秒）。` };
      }
      return { ok: false, msg: 'action 只能是 status / start / warm / unload' };
    } catch (e) {
      return { ok: false, msg: `本地模型操作失败：${e instanceof Error ? e.message : String(e)}` };
    }
  },
};
