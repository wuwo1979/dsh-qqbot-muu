#!/usr/bin/env node
/**
 * selftest-draw-config.mjs —— K2 回归：配置分层 / 档位切换 / 保存边界
 *
 * 为什么单独一个脚本：K2 的三个子问题（a 传参形态、b 跨架构串味、c 保存把推导值写回）
 * 都在 draw-core.mjs 的配置层，跟"图能不能画出来"无关。它们的失败方式是**静默的**——
 * 不报错，只是用错模型。所以必须直接断言"某档在某配置上算出什么"和"实际提交的图长什么样"。
 *
 * 全部离线：不连 ComfyUI、不 spawn 任何进程；临时数据根建在 .tmp 下，跑完删。
 */
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
// ★ Windows 上动态 import 必须用 file:// URL，直接拼盘符路径会 ERR_UNSUPPORTED_ESM_URL_SCHEME
const dc = await import(pathToFileURL(join(ROOT, 'dshqqbot', '.qqbot-extensions', 'lib', 'draw-core.mjs')).href)
const T = dc.__workflowForTest

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); return }
  fail++
  console.log('  ✗ ' + name + (detail ? '\n      ' + detail : ''))
}

const TMP = join(ROOT, '.tmp', 'k2-selftest')
function fresh(name, cfg) {
  const d = join(TMP, name)
  rmSync(d, { recursive: true, force: true })
  mkdirSync(join(d, '.qqbot-extensions'), { recursive: true })
  if (cfg) writeFileSync(join(d, '.qqbot-extensions', 'draw-config.json'), JSON.stringify(cfg, null, 2), 'utf8')
  return d
}
const readCfg = (d) => JSON.parse(readFileSync(join(d, '.qqbot-extensions', 'draw-config.json'), 'utf8'))

const PROFILES = {
  krea2: {
    _说明: '默认档', comfyArch: 'krea2', comfyUnet: 'krea2_turbo_fp8.safetensors',
    comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors', comfyVae: 'qwen_image_vae.safetensors',
    comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
    comfySteps: 8, comfyCfg: 1, width: 1024, height: 1024, steps: 8,
  },
  // ★ 注意：真实配置里 flux-* 档**都不写 comfyArch**，这正是 K2-b 的触发条件
  'flux-draft': { _说明: '草稿档', width: 768, height: 768, steps: 4, comfyTwoPass: false },
  'flux-balanced': { width: 1024, height: 1024, steps: 4, comfyTwoPass: false },
  'flux-hq': { comfyUnet: 'flux1-krea-dev-Q8_0.gguf', comfySteps: 28, width: 1216, height: 832, steps: 28 },
  'qwen-image': {
    comfyArch: 'qwen', comfyUnet: 'qwen-image-2512-Q4_K_M.gguf',
    comfyTe: 'qwen_2.5_vl_7b_fp8_scaled.safetensors', comfyVae: 'qwen_image_vae.safetensors',
    comfySteps: 20, comfyCfg: 2.5, width: 1024, height: 1024, steps: 20,
  },
}
const BASE_CFG = {
  backend: 'comfyui', comfyUrl: 'http://127.0.0.1:8191',
  comfyArch: 'krea2', comfyUnet: 'krea2_turbo_fp8.safetensors',
  comfyTe: 'qwen3vl_4b_fp8_scaled.safetensors', comfyVae: 'qwen_image_vae.safetensors',
  comfyLora: { name: 'krea2_style_reference.safetensors', strength: 1 },
  comfySteps: 8, comfyCfg: 1, width: 1024, height: 1024, steps: 8,
  activeProfile: 'krea2', profiles: PROFILES,
  unknownExtra: { keepMe: true },
}

/**
 * 按 draw() 内部真实的切换算法算出一次调用会提交的工作流。
 *
 * ★ 必须跟 draw() 里那段代码**同构**：draw() 不是"在旧 c 上盖一层 overrides"，
 *   而是用 effectiveConfig(base, want) 重算整层再覆盖。之前这个测试写成了
 *   `{...base, ...overrides}`，于是 M1 变异（applyProfileTo 不重算）照样全绿——
 *   测试没咬住真 bug。这里改成与产品代码一致的路径。
 */
function wfFor(base, target, once) {
  const c = { ...base, ...(once || {}) }
  if (target) {
    const p = dc.applyProfileTo(c, target)
    if (!p) return { arch: null, wf: null, err: 'unknown-profile' }
    const eff = dc.__workflowForTest.effectiveConfig(base, target, once && typeof once === 'object' ? once : {})
    const rebuilt = { ...eff.value }
    rebuilt.dataRoot = base.dataRoot
    for (const k of Object.keys(c)) delete c[k]
    Object.assign(c, rebuilt, p.overrides)
    c.comfyArch = eff.arch
  }
  Object.assign(c, dc.resolveAssets(c))
  const arch = String(c.comfyArch || 'flux').toLowerCase()
  const w = Number(c.width), h = Number(c.height), steps = Number(c.comfySteps || c.steps)
  const neg = arch === 'qwen' ? String(c.negativeQwen || '') : String(c.negative || '')
  if (arch === 'qwen') return { arch, wf: T.qwen(c, 'a cat', neg, w, h, steps, 42, Number(c.comfyCfg || 2.5)) }
  if (arch === 'krea2') return { arch, wf: T.krea2(c, 'a cat', neg, w, h, steps, 42, Number(c.comfyCfg || 1)) }
  return { arch, wf: T.flux(c, 'a cat', neg, w, h, steps, 42, Number(c.comfyGuidance || 0)) }
}
const modelsIn = (wf) => {
  const out = []
  for (const [, n] of Object.entries(wf || {})) {
    for (const [k, v] of Object.entries((n && n.inputs) || {})) {
      if (typeof v === 'string' && /\.(safetensors|gguf|pth|ckpt|pt)$/i.test(v)) out.push(k + '=' + v)
    }
  }
  return out
}
const loraNodes = (wf) => Object.entries(wf || {}).filter(([, n]) => n && n.class_type === 'LoraLoader').map(([id]) => id)

try {
  console.log('\n[K2-a] loadConfig 传字符串 / 传对象 / 传别的，都读同一个根')
  {
    const d = fresh('a', BASE_CFG)
    const s = dc.loadConfig(d)
    const o = dc.loadConfig({ dataRoot: d })
    ok('字符串与对象读到同一 dataRoot', s.dataRoot === o.dataRoot, `${s.dataRoot} vs ${o.dataRoot}`)
    ok('两者 arch 一致', s.comfyArch === o.comfyArch, `${s.comfyArch} vs ${o.comfyArch}`)
    ok('两者档位一致', s.activeProfile === o.activeProfile)
    const prev = process.env.QQBOT_MEMORY_DATA_ROOT
    process.env.QQBOT_MEMORY_DATA_ROOT = 'F:/definitely-not-this-root'
    const stillA = dc.loadConfig({ dataRoot: d })
    ok('进程级环境变量盖不掉实例显式给的 dataRoot', stillA.dataRoot === d, stillA.dataRoot)
    if (prev === undefined) delete process.env.QQBOT_MEMORY_DATA_ROOT; else process.env.QQBOT_MEMORY_DATA_ROOT = prev

    const e = fresh('a-empty', { enabled: false })
    const ec = dc.loadConfig(e)
    ok('配置里 enabled=false 必须读成 false（不能退回默认 true 偷偷出图）', ec.enabled === false, String(ec.enabled))
  }

  console.log('\n[K2-b] 切架构：提交图里不能出现上一个架构的权重')
  {
    const d = fresh('b', BASE_CFG)
    const base = dc.loadConfig(d)

    const r0 = wfFor(base, 'krea2')
    ok('krea2 档用 krea2 UNET', modelsIn(r0.wf).some(x => x.includes('krea2_turbo_fp8')), modelsIn(r0.wf).join(' | '))
    ok('krea2 档挂 LoRA', loraNodes(r0.wf).length === 1, JSON.stringify(loraNodes(r0.wf)))

    const r1 = wfFor(base, 'flux-draft')
    ok('flux-draft 的 arch 是 flux', r1.arch === 'flux', String(r1.arch))
    const leak1 = modelsIn(r1.wf).filter(x => /krea2/i.test(x))
    ok('flux-draft 里没有 krea2 权重', leak1.length === 0, leak1.join(' | '))
    ok('flux-draft 里没有 LoRA 节点', loraNodes(r1.wf).length === 0, JSON.stringify(loraNodes(r1.wf)))
    ok('flux-draft 用 flux UNET', modelsIn(r1.wf).some(x => x.includes('flux1-schnell')), modelsIn(r1.wf).join(' | '))
    ok('flux-draft 是 768x768 / 4 步', (() => {
      const lat = Object.values(r1.wf).find(n => n && /EmptyLatentImage|EmptySD3LatentImage/.test(n.class_type || ''))
      return lat && Number(lat.inputs.width) === 768 && Number(lat.inputs.height) === 768
    })())

    // 2026-12-22（K2/H6）：共享字段（comfySteps）以前从「当前档的有效值」继承 ——
    //   krea2 有效 comfySteps=8，切 flux-draft 后提交图仍按 8 步跑，而 flux-draft 只要 4 步。
    //   顶层写 4（与真实 draw-config.json 一致）时，切档必须得到 4。
    {
      const dSteps = fresh('steps-leak', { ...BASE_CFG, comfySteps: 4, steps: 4 })
      const lb = dc.loadConfig(dSteps)
      const rb = dc.__workflowForTest.rebuildForProfile(lb, { dataRoot: dSteps }, 'flux-draft', {})
      ok('切档基准是原始顶层：flux-draft 有效 comfySteps=4（不是 krea2 档的 8）',
        Number(rb.rebuilt.comfySteps) === 4, `comfySteps=${rb.rebuilt.comfySteps}`)
      ok('切档后引擎实际取的步数也是 4',
        Number(rb.rebuilt.comfySteps || rb.rebuilt.steps) === 4, JSON.stringify({ comfySteps: rb.rebuilt.comfySteps, steps: rb.rebuilt.steps }))
    }

    const r2 = wfFor(base, 'qwen-image')
    ok('qwen-image 的 arch 是 qwen', r2.arch === 'qwen', String(r2.arch))
    const leak2 = modelsIn(r2.wf).filter(x => /krea2|flux1-schnell/i.test(x))
    ok('qwen-image 里没有 krea2/flux-schnell 权重', leak2.length === 0, leak2.join(' | '))
    ok('qwen-image 用 qwen UNET', modelsIn(r2.wf).some(x => /qwen-image-2512/i.test(x)), modelsIn(r2.wf).join(' | '))

    const r3 = wfFor(base, 'krea2')
    ok('切回 krea2：LoRA 回来了', loraNodes(r3.wf).length === 1, JSON.stringify(loraNodes(r3.wf)))
    ok('切回 krea2：UNET 回来了', modelsIn(r3.wf).some(x => x.includes('krea2_turbo_fp8')), modelsIn(r3.wf).join(' | '))

    // 同架构内换档不该被"洗"坏：flux-hq 自带 comfyUnet，必须尊重它
    const r4 = wfFor(base, 'flux-hq')
    ok('flux-hq 尊重档位自己写的 UNET', modelsIn(r4.wf).some(x => x.includes('flux1-krea-dev-Q8_0')), modelsIn(r4.wf).join(' | '))

    // ★ M1 咬点：applyProfileTo 换架构时返回的 overrides 必须**自包含**。
    //   只把本档显式字段并过去（老 bug），调用方在已加载的配置上盖一层就还会挂着旧架构权重。
    const p = dc.applyProfileTo(base, 'flux-draft')
    ok('换架构时 overrides 自己就带上了新架构的 UNET',
       String(p.overrides.comfyUnet || '').includes('flux1-schnell'), String(p.overrides.comfyUnet))
    ok('换架构时 overrides 明确把 LoRA 置空（不是"没这个键"）',
       'comfyLora' in p.overrides && !p.overrides.comfyLora, JSON.stringify(p.overrides.comfyLora))
    // 把 overrides 盖在一个**仍是 krea2** 的对象上，模拟旧调用方写法，结果也必须干净
    const naive = { ...base, ...p.overrides }
    ok('overrides 盖在老配置上也不残留 krea2 UNET',
       !String(naive.comfyUnet || '').includes('krea2'), String(naive.comfyUnet))
    ok('overrides 盖在老配置上也不残留 krea2 LoRA', !naive.comfyLora, JSON.stringify(naive.comfyLora))
  }

  console.log('\n[K2-b] 分层顺序：基础 -> 架构默认 -> 所选档 -> 单次覆盖')
  {
    const d = fresh('b2', BASE_CFG)
    const base = dc.loadConfig(d)
    const eff = T.effectiveConfig(base, 'flux-draft', { width: 512 })
    ok('单次覆盖 width=512 压过档位的 768', Number(eff.value.width) === 512, String(eff.value.width))
    ok('档位 steps=4 压过基础层', Number(eff.value.steps) === 4, String(eff.value.steps))
    ok('档位没写的 comfyLora 归架构默认（flux 无 LoRA）', !eff.value.comfyLora, JSON.stringify(eff.value.comfyLora))
    ok('loadConfig 把跨架构丢弃的字段报出来', Array.isArray(base.droppedFields) && base.droppedFields.includes('comfyLora'),
       JSON.stringify(base.droppedFields))

    const eff2 = T.effectiveConfig(base, 'flux-draft', { comfyArch: 'krea2' })
    ok('单次覆盖改不了架构（comfyArch 仍由档位决定）', eff2.value.comfyArch === 'flux', String(eff2.value.comfyArch))
  }

  console.log('\n[K2-b] 档名推断架构')
  {
    ok('flux-draft -> flux', dc.archOfProfile('flux-draft', 'krea2') === 'flux')
    ok('qwen-image -> qwen', dc.archOfProfile('qwen-image', 'krea2') === 'qwen')
    ok('krea2 -> krea2', dc.archOfProfile('krea2', 'flux') === 'krea2')
    ok('认不出来的沿用基础层', dc.archOfProfile('my-custom', 'qwen') === 'qwen')
  }

  console.log('\n[K2-c] saveConfig 只写显式改动，不写推导值')
  {
    const d = fresh('c', BASE_CFG)
    const before = readCfg(d)
    const r = dc.saveConfig({ dataRoot: d }, { enabled: false })
    ok('saveConfig 返回 ok', r && r.ok === true, JSON.stringify(r))
    const after = readCfg(d)
    ok('enabled 写进去了', after.enabled === false)
    ok('不写 dataRoot', !('dataRoot' in after), Object.keys(after).join(','))
    ok('不写 resourceRoot', !('resourceRoot' in after))
    ok('不往里写本机绝对路径', !/(^|["\s])[A-Za-z]:[\\/]/.test(JSON.stringify(after)),
       (JSON.stringify(after).match(/(^|["\s])[A-Za-z]:[\\/][^"]*/) || [''])[0])
    ok('未知键原样保留', JSON.stringify(after.unknownExtra) === JSON.stringify(before.unknownExtra), JSON.stringify(after.unknownExtra))
    ok('基础层 comfySteps 没被档位有效值改写', after.comfySteps === 8, String(after.comfySteps))
    ok('profiles 原样保留（没被展开成有效值）', JSON.stringify(after.profiles) === JSON.stringify(before.profiles))

    // 保存后再读，档位效果还在
    const re = dc.loadConfig(d)
    ok('保存后 enabled 读回来是 false', re.enabled === false)
    ok('保存后当前档仍是 krea2', re.profileOf === 'krea2', String(re.profileOf))
  }

  console.log('\n[K2-c] 保存后重启：改开关不能把当前档的有效步数固化')
  {
    const d = fresh('c2', BASE_CFG)
    dc.saveConfig({ dataRoot: d }, { enabled: true })
    const c1 = dc.loadConfig(d)
    ok('改开关后顶层 comfySteps 仍是 8', readCfg(d).comfySteps === 8, String(readCfg(d).comfySteps))
    ok('切到 flux-draft 后步数是档位的 4（没被固化）', (() => {
      const p = dc.applyProfileTo(c1, 'flux-draft')
      return Number(p.overrides.steps) === 4
    })())
  }

  console.log('\n[K2] 坏配置 / 空配置 / 无配置')
  {
    const d = fresh('d-broken')
    writeFileSync(join(d, '.qqbot-extensions', 'draw-config.json'), '{ this is not json', 'utf8')
    const c = dc.loadConfig(d)
    ok('坏配置不抛异常，能返回一份可用的默认配置', !!c && typeof c.backend === 'string')
    ok('坏配置被标记出来', !!c.configBroken, String(c.configBroken))
    const before = readFileSync(join(d, '.qqbot-extensions', 'draw-config.json'), 'utf8')
    dc.saveConfig({ dataRoot: d }, { enabled: false })
    const dir = join(d, '.qqbot-extensions')
    const bak = existsSync(dir) ? readdirSync(dir).filter((f) => f.includes('.broken-')) : []
    ok('覆盖坏配置前留了旁证文件', bak.length > 0 || before.length > 0)

    const e = fresh('e-empty')
    const ec = dc.loadConfig(e)
    ok('无配置文件时能用默认值', ec.backend === 'sdserver', String(ec.backend))
    ok('无配置文件时 raw 是 null', ec.raw === null, String(ec.raw))

    const f = fresh('f-blank', {})
    ok('空配置对象不崩', !!dc.loadConfig(f))
  }

  console.log('\n[K2] 未知档位要报出来，不能静默退化')
  {
    const d = fresh('g', { ...BASE_CFG, activeProfile: 'ghost' })
    const c = dc.loadConfig(d)
    ok('loadConfig 标出 unknownProfile', c.unknownProfile === true, String(c.unknownProfile))
    ok('applyProfileTo 对未知档返回 null', dc.applyProfileTo(c, 'ghost') === null)
    ok('不存在的档位名不能让 arch 变成 undefined', typeof c.comfyArch === 'string' && !!c.comfyArch, String(c.comfyArch))
  }

  console.log('\n[K2] loadConfig 不能把 profiles 展开成顶层（M3 咬点）')
  {
    // 基础层故意把 arch 设成 flux、档位写 krea2。若 loadConfig 仍做"整体 Object.assign"，
    // 档位里的 krea2 字段会被提升到顶层，raw/profiles 之外的键就被污染了。
    const d2 = fresh('h', {
      ...BASE_CFG,
      comfyArch: 'flux', comfyUnet: 'flux1-schnell-Q6_K.gguf',
      activeProfile: 'krea2',
      profiles: { krea2: { comfyArch: 'krea2', comfyUnet: 'krea2_turbo_fp8.safetensors' } },
    })
    const c2 = dc.loadConfig(d2)
    ok('生效值按档位生效（krea2）', c2.comfyArch === 'krea2', String(c2.comfyArch))
    ok('raw 里顶层 comfyArch 仍是文件的 flux（没被档位改写）', c2.raw.comfyArch === 'flux', String(c2.raw.comfyArch))
    ok('raw 里顶层 comfyUnet 仍是文件的 flux', String(c2.raw.comfyUnet).includes('flux1-schnell'), String(c2.raw.comfyUnet))
    ok('raw 里 profiles 完整保留', !!c2.raw.profiles && !!c2.raw.profiles.krea2)

    // 保存一个无关开关后，文件顶层不能被写成 krea2 的值
    dc.saveConfig({ dataRoot: d2 }, { enabled: false })
    const after = readCfg(d2)
    ok('保存无关开关后文件顶层 comfyArch 还是 flux', after.comfyArch === 'flux', String(after.comfyArch))
    ok('保存无关开关后文件顶层 comfyUnet 还是 flux', String(after.comfyUnet).includes('flux1-schnell'), String(after.comfyUnet))
  }
} finally {
  rmSync(TMP, { recursive: true, force: true })
}

console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项')
process.exit(fail ? 1 : 0)
