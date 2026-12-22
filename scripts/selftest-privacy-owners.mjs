import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { decideVisibility, viewerOf, canSeePrivate } from '../dshqqbot/.qqbot-extensions/lib/privacy-media.mjs'

// 2026-12-22：用合成 openid + 临时数据根，不再依赖本机 settings / group-tiers。
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = join(REPO, 'dshqqbot')
const drawCfg = JSON.parse(readFileSync(ROOT + '/.qqbot-extensions/draw-config.json', 'utf8'))
const BABA = '11111111111111111111111111111111'
const MAMA = '22222222222222222222222222222222'
const STRANGER = '11111111111111111111111111111112'
const GROUP = 'AAAABBBBCCCCDDDD0000111122223333'
const OWNERS = [BABA, MAMA]
const root = mkdtempSync(join(tmpdir(), 'qqbot-privacy-owners-'))
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
writeFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify({
  priority: ['group:' + GROUP], priorityPeople: [BABA, MAMA],
}))
const PROMPT_MAMA = '一个圆牌，上面写着妈妈辛苦啦'

let pass = 0, fail = 0
const ok = (n, c, extra = '') => { if (c) { pass++; console.log('  ✅ ' + n + (extra ? '  ' + extra : '')) } else { fail++; console.log('  ❌ ' + n + (extra ? '  ' + extra : '')) } }

// 用 owners 重建 viewer（模拟重启后的状态）
function mkViewer(openid) {
  return viewerOf({ caps: { user: { openid }, peer: { scope: 'group', peerId: GROUP }, owners: OWNERS } }, root)
}

console.log('=== owners 生效后 ===')
console.log('  （owners 来源：测试用合成名单 ' + OWNERS.length + ' 条）')
for (const [nm, id] of [['爸爸', BABA], ['妈妈', MAMA], ['陌生人', STRANGER]]) {
  const v = mkViewer(id)
  console.log('  ' + nm.padEnd(4) + ' isOwner=' + String(v.isOwner).padEnd(5) + ' isCare=' + String(v.isCare).padEnd(5) + ' canSeePrivate=' + canSeePrivate(v))
}
console.log('')

console.log('=== decideVisibility：群里画「妈妈辛苦啦」===')
let r = decideVisibility({ argsPrivacy: 'public', prompt: PROMPT_MAMA, cfg: drawCfg, viewer: mkViewer(BABA) })
ok('主人传 public → 公开', r.private === false, 'reason=' + r.reason)

r = decideVisibility({ argsPrivacy: undefined, prompt: PROMPT_MAMA, cfg: drawCfg, viewer: mkViewer(BABA) })
ok('主人不传 → 公开(妈妈牌不算隐私词)', r.private === false, 'reason=' + r.reason)

r = decideVisibility({ argsPrivacy: 'public', prompt: PROMPT_MAMA, cfg: drawCfg, viewer: mkViewer(MAMA) })
ok('妈妈传 public → 公开', r.private === false, 'reason=' + r.reason)

r = decideVisibility({ argsPrivacy: 'public', prompt: PROMPT_MAMA, cfg: drawCfg, viewer: mkViewer(STRANGER) })
ok('陌生人画妈妈牌 → 也公开(称呼不是隐私)', r.private === false, 'reason=' + r.reason)

const PROMPT_PHOTO = '一张我和妈妈的合照，真人照片风'
r = decideVisibility({ argsPrivacy: 'public', prompt: PROMPT_PHOTO, cfg: drawCfg, viewer: mkViewer(STRANGER) })
ok('陌生人画合照传 public → 仍私密(防注入)', r.private === true, 'reason=' + r.reason)

r = decideVisibility({ argsPrivacy: 'public', prompt: PROMPT_PHOTO, cfg: drawCfg, viewer: mkViewer(BABA) })
ok('主人画合照传 public → 仍私密(只放私聊)', r.private === true, 'reason=' + r.reason)

r = decideVisibility({ argsPrivacy: undefined, prompt: '一只蓝色小鲸鱼在海里游', cfg: drawCfg, viewer: mkViewer(STRANGER) })
ok('无隐私词 → 公开', r.private === false, 'reason=' + r.reason)

console.log('')
console.log('  通过 ' + pass + ' / 失败 ' + fail)
rmSync(root, { recursive: true, force: true })
process.exit(fail ? 1 : 0)
