// 自检：模块闸门能找到模块清单（registry），且层数 bug 不会悄悄回来。
//
// 为什么单独写：真实用户机的 dataRoot 在 %APPDATA%\dsh-desktop\harness，
//   dataRoot / dirname(dataRoot) 这两条候选**都不存在**，唯一能命中的是"代码自带的仓库路径"。
//   旧代码往上两层，拼成 <包目录>/config/modules.json（不存在）→ 自检永远 registry-missing
//   → 所有走闸门的模块被当成"来源不明"保守拒绝，界面上开关是开的也不生效。
//   夹具环境里 dataRoot 恰好在仓库根附近，dirname(dataRoot) 会意外命中，把这个 bug 盖住了，
//   所以这里必须**显式指定真实形态的 dataRoot**。2026-12-24 加。
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const REPO = dirname(dirname(SELF))  // scripts/selftest-module-gate.mjs → 仓库根
const gate = await import(new URL('../dshqqbot/.qqbot-extensions/lib/module-gate.mjs', import.meta.url))

let fails = 0
function verify(name, ok, extra) {
  if (!ok) fails++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`)
}

// 真实装机的 dataRoot 形态：和仓库毫无关系，两条 dataRoot 候选都不存在
const realDataRoot = join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness')
verify('真实 dataRoot 附近确实没有模块清单',
  !existsSync(join(realDataRoot, 'config', 'modules.json')) && !existsSync(join(realDataRoot, '..', 'config', 'modules.json')),
  [existsSync(join(realDataRoot, 'config', 'modules.json')), existsSync(join(realDataRoot, '..', 'config', 'modules.json'))])

const detail = gate.readRegistryDetailed({ dataRoot: realDataRoot })
verify('真实 dataRoot 下也能读到模块清单（不再 registry-missing）', !!detail.reg, detail.reason || 'ok')
verify('清单里有 interview 模块', !!detail.reg?.modules?.some((m) => m.id === 'interview'))

// 仓库自带的这份清单必须存在，否则上面那条只是碰巧
verify('仓库根 config/modules.json 存在', existsSync(join(REPO, 'config', 'modules.json')))

// 显式 registryPath 给了却读不到 → 必须报读不到，不许悄悄退回仓库那份
const bogus = gate.readRegistryDetailed({ dataRoot: realDataRoot, registryPath: join(realDataRoot, 'nope.json') })
verify('显式 registryPath 失效时不偷偷退回仓库清单', !bogus.reg && bogus.reason === 'registry-missing', bogus.reason)

// 开关语义：interview 默认关；state 里写 true 就开；写 false 就关
const off = gate.moduleStateOf('interview', { dataRoot: realDataRoot })
verify('interview 默认关闭（注册表 default:false）', off.enabled === false && off.from !== 'unknown', off)

console.log(`{ checks: ${6}, failures: ${fails} }`)
process.exit(fails ? 1 : 0)
