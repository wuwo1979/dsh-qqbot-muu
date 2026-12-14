/**
 * wake-proxy.js — 本地算力「叫醒代理」的懒启动（2026-12-14 收敛）
 *
 * 背景：dsh 反复报 Connection error，根因是没人负责把 0 显存的叫醒代理（8080）
 * 和网关（8090）留在那里。之前 entry.js 和 index.js 各写了一份「探测 → spawn」，
 * 而且把作者机器的盘符路径 / node 路径写死了：
 *   · 换台机器 / 纯 npm 安装时永远找不到脚本，静默失效；
 *   · 两份实现可能同时判断"没在跑"，各起一个进程。
 *
 * 现在统一收到这里：
 *   · 路径从 shared/paths.js 推导（仓库根 / scripts 根 / 当前 node）；
 *   · 同一个进程里只探测/拉起一次（Promise 去重）；
 *   · 找不到脚本、端口已活、或宿主明确关闭（QQBOT_NO_WAKE_PROXY=1）都安静返回。
 *
 * 仍然是 0 显存、懒启动：只有真正有模型请求需要它时才起模型；本函数只负责代理本身。
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { REPO_ROOT, SCRIPTS_ROOT } from '../shared/paths.js';

const STATUS_URL = 'http://127.0.0.1:8080/wake/status';

let inflight = null;
let started = false;

function normalized(p) {
  return String(p || '').replace(/\\/g, '/');
}

async function probe() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const r = await fetch(STATUS_URL, { signal: ac.signal });
    return r.ok;
  }
  catch {
    return false;
  }
  finally {
    clearTimeout(timer);
  }
}

function logHook(line) {
  try {
    const dir = join(REPO_ROOT, 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'dsh-hook.log'), `${new Date().toISOString()} ${line}\n`, 'utf8');
  }
  catch { /* 日志失败不影响主流程 */ }
}

/**
 * 确保叫醒代理在跑。
 * @returns {Promise<boolean>} true = 本次或之前已拉起/已在运行
 */
export function ensureWakeProxy(logger) {
  if (process.env.QQBOT_NO_WAKE_PROXY === '1')
    return Promise.resolve(false);
  if (started)
    return Promise.resolve(true);
  if (inflight)
    return inflight;
  inflight = (async () => {
    const script = join(SCRIPTS_ROOT, 'scripts', 'llm-wake-proxy.mjs');
    if (!existsSync(script))
      return false;
    if (await probe())
      return true;
    try {
      const child = spawn(process.execPath, [script], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on?.('error', () => { /* 启动失败由日志兜底，不炸宿主 */ });
      child.unref();
      started = true;
      logHook(`hook fired, dsh pid=${process.pid}, script=${normalized(script)}`);
      logger?.info?.('[dsh-qqbot-muu] 叫醒代理未运行，已拉起（8080，0 显存）');
      return true;
    }
    catch (e) {
      logger?.warn?.(`[dsh-qqbot-muu] 叫醒代理启动失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  })().finally(() => { inflight = null; });
  return inflight;
}
