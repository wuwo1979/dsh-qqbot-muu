import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

// 2026-12-22：合成 openid + 临时数据根，不读本机私有配置。
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA = join(REPO, 'dshqqbot')
const EXT = join(DATA, '.qqbot-extensions')
const HM = await import(pathToFileURL(join(EXT, 'lib', 'privacy-media.mjs')).href + '?v=' + Date.now())

const cfg = JSON.parse(readFileSync(join(EXT, 'draw-config.json'), 'utf8'))
const DAD = '11111111111111111111111111111111'
const MOM = '22222222222222222222222222222222'
const STR = 'AAAABBBBCCCCDDDD0000111122223333'
const GROUP = 'AAAABBBBCCCCDDDD0000111122223333'
const owners = [DAD, MOM]
const root = mkdtempSync(join(tmpdir(), 'qqbot-privacy-keywords-'))
mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
writeFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify({
  priority: ['group:' + GROUP], priorityPeople: [DAD, MOM],
}))

// 用真实 viewerOf(env, dataRoot) 构造
const mkEnv = (openid, scope = 'group') => ({
  caps: { owners, scope, peerId: GROUP, user: {} },
  actorOpenid: openid,
  replyTarget: { scope, targetId: GROUP, msgId: 'x' },
})

const P_MA = '画一个温柔的女孩举着牌子，上面写着「妈妈辛苦啦」'
const P_PHOTO = '画一张我和妈妈的合照，真人照片风'
const P_PLAIN = '画一只鲸鱼在海底游'

const cases = [
  ['爸爸·妈妈牌·public',  DAD, P_MA,    'public'],
  ['爸爸·妈妈牌·不传',      DAD, P_MA,    undefined],
  ['妈妈·妈妈牌·public',  MOM, P_MA,    'public'],
  ['陌生人·妈妈牌·public', STR, P_MA,    'public'],
  ['爸爸·合照·public',     DAD, P_PHOTO, 'public'],
  ['陌生人·合照·public',   STR, P_PHOTO, 'public'],
  ['爸爸·普通图·不传',      DAD, P_PLAIN, undefined],
  ['陌生人·普通图·不传',    STR, P_PLAIN, undefined],
]

console.log('  prompt                       viewer      isOwner isCare  → 结果')
console.log('  ' + '-'.repeat(78))
for (const [name, who, prompt, asked] of cases) {
  const v = HM.viewerOf(mkEnv(who), root)
  const out = HM.decideVisibility({ argsPrivacy: asked, prompt, cfg, viewer: v })
  const priv = out.private === true
  console.log('  ' + (priv ? '🔒私密' : '🌐公开') + ' ' + name.padEnd(24) + ' owner=' + String(v.isOwner).padEnd(5) + ' care=' + String(v.isCare).padEnd(5) + ' ' + out.reason)
}
rmSync(root, { recursive: true, force: true })
