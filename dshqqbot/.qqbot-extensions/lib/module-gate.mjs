/**
 * lib/module-gate.mjs — 模块总闸的**唯一**运行时判定入口
 *
 * 为什么要有这个文件（2026-12-20）：
 *   `config/modules.json` 是不可开关清单的唯一来源，15 个模块里每个都写了 `effect`
 *   （「关掉后浮窗不显示创作台标签，视频流水线不再被调用」这类承诺）。
 *   但实测全仓库只有 **interview-panel.mjs 一处**真的读了 `modules.state.json`：
 *     · 有扩展配置的模块（memory / draw / voice / alive / share / live / bili / localLlm）
 *       各自读自己的 `*.json`，那个 `enabled` 是**模块自己的**开关，能生效；
 *     · 没有扩展配置的模块（video / pet / games）**只写 modules.state.json，没人读** ——
 *       设置页把开关拨到"关"，`effect` 承诺的效果一条都不会发生，属**假承诺**。
 *   本文件把这套判定收敛成一处，任何要"按模块开关拒绝"的地方都调这里，别再各写一份。
 *
 * 判定优先级（与 settings-host.js 的 moduleStateOf 保持一致，否则设置页显示的和实际生效的会不一样）：
 *   1. 模块声明了 config → 读 `{extDir}/<config>`，里面 `enabled` 是 boolean 就用它
 *      （文件不存在 → 注册表 default，**不是** false；这是兼容旧装机的既定行为）
 *   2. 否则读 `{dataRoot}/.qqbot/modules.state.json` 里的同名键
 *   3. 都没有 → 注册表 default
 *
 * ★ 2026-12-20 U1-STORE 改语义：**fail-open 收掉，改成按 effect 分级 fail-closed**
 *   以前注册表读不到 / 模块 id 拼错 → 一律 `enabled:true, from:'unknown'`（放行）。
 *   v4 第 52 行要求：一条路径异常时保留明确关闭与最后有效配置；**无法判定时高成本/外发动作
 *   应拒绝并解释，基础聊天不受牵连**。所以现在不是"全放行"也不是"全锁死"，而是看这个模块
 *   关掉会不会烧钱 / 会不会对外发东西：
 *
 *     effect 分类       判定来源不明时      理由
 *     ───────────────────────────────────────────────────────────────
 *     core（聊天/记忆）  放行               关了就没 qqbot 了，拒绝属于故障扩大
 *     content 创作       拒绝               出图/视频/语音都占显存和 CPU，白烧
 *     ops 运营           拒绝               会以主人账号对外发东西
 *     companion 陪伴     拒绝               主动打扰人
 *     tools 工具         拒绝               成本不可预知
 *   「放行」是指**回退到注册表默认开启**，不是无条件开 —— 用户明确写进 state 的 false 永远优先。
 *
 * 返回结构（新增字段，旧字段保持兼容）：
 *   { enabled, from, file, exists, reason?, level? }
 *   from:   'ext' | 'state' | 'default' | 'unknown'（不再用 unknown 表达"放行"）
 *   reason: 仅异常时出现，供 UI/日志显示**脱敏**原因码：
 *           'registry-missing' | 'registry-corrupt' | 'registry-version-unsupported'
 *           | 'unknown-module' | 'state-corrupt' | 'ext-corrupt'
 *           ★ 不要把这些码展开成含绝对路径的异常文本再往 UI 传。
 *
 * 用法：
 *   const gate = createModuleGate({ dataRoot, extDir })
 *   if (!gate.isOn('video')) return { ok: false, msg: gate.closedMessage('video') }
 *
 * 只读、每次现读（几十字节），不做缓存 —— 用户在设置页拨完开关应当立刻生效。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));   // …/.qqbot-extensions/lib

/** 本文件认识的注册表版本。出现更高的版本 = 这个装机比代码新，判定不可信。 */
const KNOWN_REGISTRY_VERSION = 2;

/**
 * 判定来源不明时的兜底分类 —— 按"关掉会痛还是开着会疼"分，不是一刀切。
 * 归到 safe:true 的只有**没有它 qqbot 就跑不起来**的那几个。
 */
const UNKNOWN_SAFE_IDS = new Set(['chat', 'memory', 'localLlm']);
/** 防御性兜底：即使注册表读不到，这些分类也一律拒绝（高成本 / 外发 / 打扰）。 */
const UNKNOWN_UNSAFE_GROUPS = new Set(['content', 'ops', 'companion', 'tools', 'integration']);

/** 猜测常见的根目录组合：传进来的优先，其次是本文件反推的两层。 */
function rootsOf(opts = {}) {
  const dataRoot = String(opts.dataRoot || '').trim() || dirname(dirname(SELF_DIR));
  const extDir = String(opts.extDir || '').trim() || join(dataRoot, '.qqbot-extensions');
  return { dataRoot, extDir };
}

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

/** 带原因码的读：区分"文件不在"和"文件坏了"—— 后者要保留上一次的明确关闭。 */
function readJsonStrict(p) {
  if (!existsSync(p)) return { ok: false, missing: true, value: null };
  try { return { ok: true, missing: false, value: JSON.parse(readFileSync(p, 'utf8')) } }
  catch { return { ok: false, missing: false, corrupt: true, value: null } }
}

/**
 * 读注册表。
 * 返回 { reg, reason } —— reg 为 null 时 reason 说明**为什么**读不到：
 *   'registry-missing' / 'registry-corrupt' / 'registry-version-unsupported'
 */
export function readRegistryDetailed(opts = {}) {
  const { dataRoot } = rootsOf(opts)
  // ★ 显式给了 registryPath 就**只认它**：给了却读不到 = 读不到，
  //   不能悄悄退回真实仓库的 config/modules.json（那会让"注册表缺失"这条测试假绿 /
  //   也会让指向别处的部署读到不相关的注册表）。2026-12-20 自检第 8 条抓出来的。
  const explicit = String(opts.registryPath || '').trim()
  // 注意：显式 dataRoot **必须**仍然允许回落到代码自带的仓库清单 —— 真机 dataRoot 是
  //   %APPDATA%\dsh-desktop\harness，它和它的上一级都没有 config/modules.json，
  //   挡住回落 = 所有模块永远 registry-missing。唯一要守死的是上面那条：显式 registryPath 只认它。
  // 目录层级（本文件在 <仓库根>/dshqqbot/.qqbot-extensions/lib/）：
  //   SELF_DIR = .../.qqbot-extensions/lib
  //   extRoot  = .../.qqbot-extensions        ← 扩展根
  //   pkgRoot  = .../dshqqbot                 ← 包目录
  //   repoRoot = <仓库根>                     ← config/modules.json 在这里
  // 旧代码只往上两层（拼成 dshqqbot/config/modules.json，不存在），于是自检**永远**报
  // registry-missing，凡是走这个闸门的模块都被当成"来源不明"保守拒绝。2026-12-24 修。
  const extRoot = dirname(SELF_DIR)
  const pkgRoot = dirname(extRoot)
  const repoRoot = dirname(pkgRoot)
  const cands = explicit
    ? [explicit]
    : [
        join(dataRoot, 'config', 'modules.json'),
        join(dirname(dataRoot), 'config', 'modules.json'),
        join(repoRoot, 'config', 'modules.json'),
        // 兜底：直装到 node_modules/<包>/dshqqbot/.qqbot-extensions 时层数可能不同，各试一次。
        join(pkgRoot, 'config', 'modules.json'),
        join(extRoot, 'config', 'modules.json'),
      ]

  let sawCorrupt = false;
  let sawVersion = false;
  // ★ 「文件在、但坏了 / 版本不认识」要**当场停下并报故障**，不能 continue 去翻下一个候选：
  //   否则 dataRoot 下的坏清单会被仓库那份好清单顶掉，故障彻底隐身
  //   （selftest-store 1.6/1.7/1.16/1.17 就是这条）。只有 missing 才允许往后找。
  for (const p of cands) {
    const r = readJsonStrict(p);
    if (r.missing) continue;
    if (r.corrupt) { sawCorrupt = true; break }
    const j = r.value;
    if (!j || !Array.isArray(j.modules) || !j.modules.length) { sawCorrupt = true; break }
    // 版本闸：只认认识的版本，更高版本说明注册表比代码新，字段语义不可信
    const v = Number(j.version) || 1;
    if (v > KNOWN_REGISTRY_VERSION) { sawVersion = true; break }
    return { reg: j, reason: '' };
  }
  return {
    reg: null,
    reason: sawVersion ? 'registry-version-unsupported'
      : sawCorrupt ? 'registry-corrupt'
        : 'registry-missing',
  };
}

/** 兼容旧签名：读不到返回 null（调用方要区分原因请用 readRegistryDetailed）。 */
export function readRegistry(opts = {}) {
  return readRegistryDetailed(opts).reg;
}

/** 取某个模块的注册表条目（找不到返回 null）。 */
export function moduleSpec(id, opts = {}) {
  const reg = readRegistry(opts)
  if (!reg) return null
  const want = String(id || '').trim()
  if (!want) return null
  return reg.modules.find((m) => m && String(m.id).trim() === want) || null
}

/**
 * 判定来源不明时该放还是该拒。
 * 依据：① 认识的 id 清单（核心模块）② 注册表里若能看到该 id 的 group 就用 group。
 */
function fallbackFor(id, opts = {}) {
  const want = String(id || '').trim()
  if (UNKNOWN_SAFE_IDS.has(want)) return { enabled: true, level: 'core' }
  // 注册表读不到时 group 也无从得知，只能按 id 判；这里保守拒绝。
  return { enabled: false, level: 'costly' }
}

/**
 * 算一个模块的生效状态。
 * 返回 { enabled, from: 'ext'|'state'|'default'|'unknown', file, exists, reason?, level? }
 *
 * ★ 语义（v4 第 52 行）：
 *   · 用户明确写过的 false **永远优先** —— 配置文件坏了、state 坏了，都不许悄悄弹开。
 *   · 判定来源不明（注册表缺失/损坏/版本不认识/模块 id 认不出）时按 fallbackFor 分级：
 *     核心模块放行（否则整个 qqbot 停摆 = 故障扩大），高成本/外发/打扰 一律拒绝并给 reason。
 */
export function moduleStateOf(id, opts = {}) {
  const { dataRoot, extDir } = rootsOf(opts)
  const want = String(id || '').trim()
  const detailed = readRegistryDetailed(opts)
  const reg = detailed.reg
  const spec = reg ? (reg.modules.find((m) => m && String(m.id).trim() === want) || null) : null

  // ── 情形 A：注册表读不到 ──
  if (!reg) {
    const fb = fallbackFor(want, opts)
    return { enabled: fb.enabled, from: 'unknown', file: '', exists: false, reason: detailed.reason, level: fb.level }
  }

  // ── 情形 B：注册表好着，但没有这个模块（拼错 / 装了个本代码不认识的模块）──
  if (!spec) {
    const fb = fallbackFor(want, opts)
    return { enabled: fb.enabled, from: 'unknown', file: '', exists: false, reason: 'unknown-module', level: fb.level }
  }

  const defOn = spec.default !== false

  // ── 情形 C：有扩展配置的模块 ──
  if (spec.config) {
    const p = join(extDir, spec.config)
    const r = readJsonStrict(p)
    if (r.ok && r.value && typeof r.value.enabled === 'boolean') {
      return { enabled: r.value.enabled, from: 'ext', file: spec.config, exists: true }
    }
    if (r.corrupt) {
      // ★ 配置坏了：不知道用户上次设的是开还是关。**不许退成默认**（默认多为开 → 悄悄弹开）；
      //   按"来源不明"分级处理，和注册表读不到同一个口径。
      const fb = fallbackFor(want, opts)
      return { enabled: fb.enabled, from: 'unknown', file: spec.config, exists: true, reason: 'ext-corrupt', level: fb.level }
    }
    return { enabled: defOn, from: 'default', file: spec.config, exists: r.ok }
  }

  // ── 情形 D：没有 config，读 modules.state.json ──
  const stPath = join(dataRoot, '.qqbot', 'modules.state.json')
  const st = readJsonStrict(stPath)
  if (st.ok && st.value && typeof st.value === 'object' && Object.prototype.hasOwnProperty.call(st.value, want)) {
    return { enabled: st.value[want] === true, from: 'state', file: 'modules.state.json', exists: true }
  }
  if (st.corrupt) {
    // ★ state 文件坏了：**保留明确关闭** —— 无法证明用户想过打开，就不许悄悄打开。
    //   高成本/外发模块拒绝；核心模块放行（否则一个坏文件让聊天停摆）。
    const fb = fallbackFor(want, opts)
    return { enabled: fb.enabled, from: 'unknown', file: 'modules.state.json', exists: true, reason: 'state-corrupt', level: fb.level }
  }
  return { enabled: defOn, from: 'default', file: 'modules.state.json', exists: st.ok }
}

/**
 * 便捷：这个模块现在是不是开着。
 * ★ 2026-12-20 U1-STORE：注册表读不到**不再一律放行** —— 见 moduleStateOf 的分级说明。
 */
export function isModuleOn(id, opts = {}) {
  return moduleStateOf(id, opts).enabled === true
}

/** 统一的"已关闭"回话：带上从哪里打开，别让人对着 disabled 干瞪眼。 */
export function closedMessage(id, opts = {}) {
  const detail = readRegistryDetailed(opts)
  const spec = detail.reg ? (detail.reg.modules.find((m) => m && String(m.id).trim() === String(id || '').trim()) || null) : null
  const name = spec?.name || id
  const group = spec?.group || 'core'
  // ★ 异常时给人解释，而不是让他去找一个不存在的开关。文案里不放任何绝对路径。
  const why = moduleStateOf(id, opts).reason
  if (why === 'registry-missing' || why === 'registry-corrupt' || why === 'registry-version-unsupported') {
    return `${name}暂时不可用：模块清单读不到（这是保守拒绝，不是你把开关关了）。修好后会自动恢复。`
  }
  if (why === 'unknown-module') {
    return `${name}暂时不可用：模块清单里没有这一项（可能是版本不一致）。`
  }
  if (why === 'state-corrupt' || why === 'ext-corrupt') {
    return `${name}暂时不可用：开关设置文件损坏。到设置页 → ⑬ 模块中心 重新开关一次即可恢复。`
  }
  return `${name}已关闭：到设置页 → ⑬ 模块中心 → ${group} → ${name} 打开即可。`
}

/**
 * 生成一个绑定了根目录的判定器，省得每个调用点都传一遍。
 * 返回 { isOn, stateOf, message, spec }
 */
export function createModuleGate(opts = {}) {
  // ★ 必须把 registryPath 一起带下去 —— 只保留 rootsOf 的两个字段会丢掉它，
  //   导致 registeryPath 指向的假注册表被忽略、退回去找真实仓库的 config/modules.json。
  //   （2026-12-20 自检第 15 条抓出来的真实 bug。）
  const o = { ...opts, ...rootsOf(opts) }
  return {
    isOn: (id) => isModuleOn(id, o),
    stateOf: (id) => moduleStateOf(id, o),
    message: (id) => closedMessage(id, o),
    spec: (id) => moduleSpec(id, o),
    roots: { dataRoot: o.dataRoot, extDir: o.extDir },
  }
}

export default { readRegistry, readRegistryDetailed, moduleSpec, moduleStateOf, isModuleOn, closedMessage, createModuleGate }
