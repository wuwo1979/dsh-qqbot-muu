/**
 * qqbot-mod/scripts/pet-cue-shim.mjs — 把 `@qqbot/<name>` 解析到 F:\qqbot 的 lib
 *
 * 用法：node --import file:///F:/qqbot/qqbot-mod/scripts/pet-cue-shim.mjs <入口.mjs>
 * 环境：QQBOT_ROOT（默认 F:/qqbot）
 *
 * 纯本地、零依赖；解析不到就交回默认逻辑（宿主照常跑）。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from 'node:module';

const ROOT = (process.env.QQBOT_ROOT || process.env.DSH_QQBOT_ROOT || 'F:/qqbot').replace(/\\/g, '/');
const LIB = join(ROOT, 'dshqqbot', '.qqbot-extensions');

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@qqbot/')) {
    const rest = specifier.slice('@qqbot/'.length);
    const file = join(LIB, rest.endsWith('.mjs') ? rest : 'lib/' + rest + '.mjs');
    if (existsSync(file)) return { url: pathToFileURL(file).href, shortCircuit: true, format: 'module' };
  }
  return next(specifier, context);
}

// 被 --import 或直接 import 时自动生效（重复注册不报错）
try { register(import.meta.url); } catch { /* 已注册过 */ }
