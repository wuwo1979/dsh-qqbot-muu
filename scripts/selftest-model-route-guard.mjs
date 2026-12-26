/**
 * selftest-model-route-guard.mjs — 模型路由护栏（2026-12-25）
 *
 * 复现的真实故障：
 *   DSH 宿主当前默认选择残留 `deveco-free / ds-1017`，但该 provider 没有 adapter。
 *   QQ 侧 getOrCreate 直接拿这条路由去 create/session，新会话第一轮就报
 *   `NO_ADAPTER: no adapter registered for provider "deveco-free"`，
 *   而且越容易开新会话，坏路由扩散越多。
 *
 * 这里只测纯逻辑：假宿主服务 + 临时数据根，不连真实模型、不写真实配置。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = pathToFileURL(join(process.cwd())).href.replace(/\/$/, '');
const { ModelResolver } = await import(pathToFileURL(join(process.cwd(), 'dist', 'model', 'model-resolver.js')).href);
const { readFileSync } = await import('node:fs');
// session-manager 依赖宿主私有包 @deepseek-ai/dsh-session，离线脚本直接 import 会失败；
// 这里只把 reportModelFailure 方法体抠出来在 vm 里跑（不加载整个模块）。
const SM_SRC = readFileSync(join(process.cwd(), 'dist', 'session', 'session-manager.js'), 'utf8');
function extractMethod(src, name) {
  const at = src.indexOf('async ' + name + '(');
  if (at < 0) return '';
  const brace = src.indexOf('{', at);
  let depth = 0, i = brace;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(brace + 1, i);
}
const REPORT_BODY = extractMethod(SM_SRC, 'reportModelFailure');

let checks = 0;
let failed = 0;
const lines = [];
function check(name, cond, detail = '') {
  checks += 1;
  if (!cond) failed += 1;
  lines.push(`  ${cond ? '✓' : '✗'} ${name}${detail ? '  ' + detail : ''}`);
}

const root = mkdtempSync(join(tmpdir(), 'qqbot-route-guard-'));
const prevDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = join(root, 'dsh-home'); // 让 SettingsReader 只读临时空目录

function makeResolver({ providers, modelsByProvider, selection, llmThrows = false, noLlm = false }) {
  const services = {};
  if (!noLlm) {
    services.llm = {
      async listProviders() {
        if (llmThrows) throw new Error('host llm unavailable');
        return providers || [];
      },
      async listModels(pid) {
        if (llmThrows) throw new Error('host llm unavailable');
        return (modelsByProvider && modelsByProvider[pid]) || [];
      },
    };
  }
  services.agentDefaultModel = {
    currentSelection() { return selection || null; },
  };
  const ctx = { get: (name) => services[name], ...services };
  const config = { dataRoot: root, cwd: root, debug: false };
  return new ModelResolver(ctx, config, { info() {}, warn() {}, debug() {} });
}

try {
  // 1) 默认选择是坏 provider → 自动回退到目录里存在的模型
  {
    const r = makeResolver({
      providers: ['deepseek-official'],
      modelsByProvider: { 'deepseek-official': [{ id: 'deepseek-flash' }, { id: 'deepseek-chat' }] },
      selection: { provider: 'deveco-free', model: 'ds-1017' },
    });
    const got = await r.resolveUsableRoute('k', 'sid1', null);
    check('坏默认路由自动回退到可用模型', got.provider === 'deepseek-official' && got.model === 'deepseek-flash', JSON.stringify(got));
  }

  // 2) 合法路由原样保留
  {
    const r = makeResolver({
      providers: ['deepseek-official', 'strata-local'],
      modelsByProvider: { 'deepseek-official': [{ id: 'deepseek-flash' }], 'strata-local': [{ id: 'qwen3.6-35b-a3b-ud-q4_k_xl' }] },
      selection: { provider: 'deveco-free', model: 'ds-1017' },
    });
    const pick = { provider: 'strata-local', model: 'qwen3.6-35b-a3b-ud-q4_k_xl' };
    const got = await r.resolveUsableRoute('k', 'sid2', pick);
    check('目录里存在的路由不被改动', got.provider === pick.provider && got.model === pick.model, JSON.stringify(got));
  }

  // 3) 会话 override 是坏路由 → 回退并修复 override（下次不会再掉回去）
  {
    const r = makeResolver({
      providers: ['deepseek-official'],
      modelsByProvider: { 'deepseek-official': [{ id: 'deepseek-flash' }] },
      selection: { provider: 'deveco-free', model: 'ds-1017' },
    });
    const key = 'qqbot:app:c2c:peer';
    const sid = 'abc123';
    r.setOverride(key, sid, { provider: 'deveco-free', model: 'ds-1017' });
    const got = await r.resolveUsableRoute(key, sid, r.getEffectiveRoute(key, sid));
    check('坏 override 被替换成可用模型', got.provider === 'deepseek-official', JSON.stringify(got));
    const stored = r.getEffectiveRoute(key, sid);
    check('修复后的 override 已持久化', stored && stored.provider === 'deepseek-official' && stored.model === 'deepseek-flash', JSON.stringify(stored));
  }

  // 4) 宿主目录读不到（旧版/无 llm 服务）→ 不拦截，保持原路由
  {
    const r = makeResolver({ noLlm: true, selection: { provider: 'custom', model: 'my-model' } });
    const got = await r.resolveUsableRoute('k', 'sid3', null);
    check('目录未知时不误伤原路由', got.provider === 'custom' && got.model === 'my-model', JSON.stringify(got));
  }
  {
    const r = makeResolver({ llmThrows: true, selection: { provider: 'custom', model: 'my-model' } });
    const got = await r.resolveUsableRoute('k', 'sid4', null);
    check('宿主 llm 抛错时不误伤原路由', got.provider === 'custom' && got.model === 'my-model', JSON.stringify(got));
  }

  // 5) 运行期 NO_ADAPTER 拉黑 provider 后，即使目录列着它也不能再用
  {
    const r = makeResolver({
      providers: ['deveco-free', 'deepseek-official'],
      modelsByProvider: { 'deveco-free': [{ id: 'ds-1017' }], 'deepseek-official': [{ id: 'deepseek-flash' }] },
      selection: { provider: 'deveco-free', model: 'ds-1017' },
    });
    const before = await r.resolveUsableRoute('k', 'sid5', null);
    check('目录里有但未拉黑时可选中（对照）', before.provider === 'deveco-free', JSON.stringify(before));
    r.markRouteBroken({ provider: 'deveco-free', model: 'ds-1017' }, 'NO_ADAPTER');
    const after = await r.resolveUsableRoute('k', 'sid5', null);
    check('运行期拉黑后自动回退', after.provider === 'deepseek-official' && after.model === 'deepseek-flash', JSON.stringify(after));
  }

  // 6) SessionManager.reportModelFailure：解析 provider → 拉黑 → 修 override + live agent
  {
    const r = makeResolver({
      providers: ['deveco-free', 'deepseek-official'],
      modelsByProvider: { 'deveco-free': [{ id: 'ds-1017' }], 'deepseek-official': [{ id: 'deepseek-flash' }] },
      selection: { provider: 'deveco-free', model: 'ds-1017' },
    });
    const key = 'qqbot:app:c2c:peer2';
    const sid = 'sid6';
    const agent = { options: { provider: 'deveco-free', model: 'ds-1017' } };
    r.setOverride(key, sid, { provider: 'deveco-free', model: 'ds-1017' });
    const fake = {
      logger: { info() {}, warn() {}, debug() {} },
      modelResolver: r,
      sessionKey: (scope, peer) => `qqbot:app:${scope}:${peer}`,
      sessions: new Map([[key, { sessionKey: key, sessionId: sid, agent }]]),
      applyModelRoute(a, route) {
        a.options = { ...(a.options || {}), provider: route.provider, model: route.model };
      },
    };
    check('reportModelFailure 方法存在', REPORT_BODY.length > 50);
    const fn = new Function('return (async function(scope, peerId, failure){' + REPORT_BODY + '})')();
    const handled = await fn.call(fake, 'c2c', 'peer2', {
      code: 'NO_ADAPTER',
      message: 'no adapter registered for provider "deveco-free"',
    });
    check('reportModelFailure 识别路由错误', handled === true);
    check('live agent 已切到可用模型', agent.options.provider === 'deepseek-official' && agent.options.model === 'deepseek-flash', JSON.stringify(agent.options));
    check('会话 override 已修为可用模型', r.getEffectiveRoute(key, sid).provider === 'deepseek-official', JSON.stringify(r.getEffectiveRoute(key, sid)));
    check('被点名的 provider 已拉黑', r.isRouteBroken({ provider: 'deveco-free', model: 'ds-1017' }) === true);
  }
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(lines.join('\n'));
console.log(`\n通过 ${checks - failed} 项，失败 ${failed} 项`);
process.exitCode = failed ? 1 : 0;
