// 打开真实 profile 下的 interview 模块开关。
// 语义（lib/module-gate.mjs:215-226）：{dataRoot}/.qqbot/modules.state.json 是扁平 {id: boolean}，
// 有该键就看它 === true；没有就回落到 config/modules.json 的 default（interview 是 false）。
// 所以"没有这个文件"= 面试关着，三处入口全废。
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

const DATA_ROOT = join(process.env.APPDATA, 'dsh-desktop', 'harness', 'profiles', 'desktop')
const f = join(DATA_ROOT, '.qqbot', 'modules.state.json')
const want = process.argv[2] ?? 'on'
const wantOn = want !== 'off'

let cur = {}
if (existsSync(f)) {
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    if (j && typeof j === 'object' && !Array.isArray(j)) cur = j
    else throw new Error('not an object')
  } catch (e) {
    console.error('现有 state 文件损坏，拒绝覆盖：', String(e && e.message || e))
    process.exit(3)
  }
}

cur.interview = wantOn
mkdirSync(dirname(f), { recursive: true })
const tmp = f + '.' + process.pid + '.tmp'
writeFileSync(tmp, JSON.stringify(cur, null, 2), 'utf8')
renameSync(tmp, f)

console.log('写入:', f)
console.log('内容:', JSON.stringify(cur))
