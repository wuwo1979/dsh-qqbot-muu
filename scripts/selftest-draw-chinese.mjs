import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 2026-12-19：仓库根从本文件位置推，不再写死作者机盘符
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(REPO_ROOT, 'dshqqbot', '.qqbot-extensions', 'tools', 'draw.mjs'), 'utf8')
const a = src.indexOf('const WANT_TEXT_RE')
const b = src.indexOf('// 档位：不填走', a)
assert.ok(a > 0 && b > a, 'slice 失败')
const block = src.slice(a, b)
const needsChineseText = new Function(block + '\nreturn needsChineseText;')()

let pass = 0
const ok = (n, f) => { try { f(); pass++; console.log('  ✓ ' + n) } catch (e) { console.error('  ✗ ' + n + ': ' + e.message); throw e } }

ok('含中文+牌子 → 升档', () => assert.equal(needsChineseText('一个圆牌，上面写着妈妈辛苦啦'), true))
ok('含中文+文字 → 升档', () => assert.equal(needsChineseText('海报上的文字要清晰'), true))
ok('含中文+标语 → 升档', () => assert.equal(needsChineseText('墙上挂着标语'), true))
ok('纯中文无写字意图 → 不升档', () => assert.equal(needsChineseText('一只蓝色的小鲸鱼在海里游'), false))
ok('纯英文 → 不升档', () => assert.equal(needsChineseText('a cute whale, sign says hello'), false))
ok('空字符串 → 不升档', () => assert.equal(needsChineseText(''), false))
ok('null → 不升档', () => assert.equal(needsChineseText(null), false))
ok('英文 poster 不算（必须有中文）', () => assert.equal(needsChineseText('poster with text'), false))
console.log('\n  通过 ' + pass + ' 项')
