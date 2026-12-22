/**
 * qqbot-mod/scripts/pet-cue-send.mjs — 把一条语义 cue 送进本机 harness
 *
 * 由 dshqqbot/.qqbot-extensions/lib/pet-anim.mjs 以子进程方式调用（带 pet-cue-shim.mjs）：
 *   node --import file:///F:/qqbot/qqbot-mod/scripts/pet-cue-shim.mjs pet-cue-send.mjs <cue> [petId]
 *
 * 走的是桌宠插件自己的 /dsh-pet-7340/ 端点，401 时刷新 token 重试一次；
 * 任何失败都安静退出（桌面照常播老动画，不影响主流程）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const [cue, petId = 'xiaolan'] = process.argv.slice(2);
if (!cue) process.exit(0);

async function send(url) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cue, pet: petId }),
    signal: AbortSignal.timeout(4000),
  });
  let body = null;
  try { body = await r.json(); } catch { /* 非 JSON 也算失败 */ }
  return { status: r.status, body };
}

const mk = (ep) =>
  `http://127.0.0.1:${ep.port}/dsh-pet-7340/ll2d-cue?pet=${encodeURIComponent(petId)}&token=${encodeURIComponent(ep.token)}`;

/** 端点：优先环境变量（宿主直接传），否则翻日志 */
function findEndpoint() {
  if (process.env.QQBOT_DSH_PORT && process.env.QQBOT_DSH_TOKEN) {
    return { port: Number(process.env.QQBOT_DSH_PORT), token: process.env.QQBOT_DSH_TOKEN };
  }
  const dirs = [
    join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'dsh-desktop', 'harness', 'logs'),
    join(homedir(), '.dsh', 'logs'),
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let names = [];
    try { names = readdirSync(dir).filter((x) => x.endsWith('.log')); } catch { continue; }
    names.sort().reverse();
    for (const n of names.slice(0, 3)) {
      let txt = '';
      try { txt = readFileSync(join(dir, n), 'utf8'); } catch { continue; }
      const all = [...txt.matchAll(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/g)];
      if (all.length) {
        const last = all[all.length - 1];
        return { port: Number(last[1]), token: last[2] };
      }
    }
  }
  return null;
}

let ep = findEndpoint();
if (!ep) process.exit(0);

try {
  let r = await send(mk(ep));
  if (r.status === 401 || r.status === 403) {
    ep = findEndpoint();
    if (ep) r = await send(mk(ep));
  }
  if (r.status === 200 && r.body && r.body.ok) {
    console.log(`cue ${cue} → ${petId} ok`);
  } else {
    console.log(`cue ${cue} → ${petId} skipped http-${r.status}`);
  }
} catch (e) {
  console.log(`cue ${cue} → ${petId} error ${String((e && e.message) || e).slice(0, 60)}`);
}
process.exit(0);
