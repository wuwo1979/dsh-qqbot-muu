// Run: node docs/selftest-chat-feed.mjs
import assert from 'node:assert/strict'
import { feedReply } from '../dist/features/chat-feed.js'

const base = { enabled: true, allowed: true, live: true, original: true, senderIsBot: false,
  kind: 'c2c', messageId: 'demo-1', text: '投喂' }
const group = { ...base, kind: 'group', mentionedBot: true, publicReplyAllowed: true }
const reply = changes => feedReply({ ...base, ...changes })
for (const [text, item] of [
  ['投喂', '零食'], ['投喂🍓', '草莓'], ['给你一块小蛋糕！', '蛋糕'], ['投喂一杯奶茶', '奶茶'],
  ['/投喂 饼干', '饼干'], ['投喂：🍉', '西瓜'], ['喂你一颗糖', '糖'], ['投喂 ☕️', '咖啡']
]) {
  const result = reply({ text })
  assert.equal(result?.item, item)
  assert.deepEqual(result, reply({ text }))
  console.log(text, '→', result.text)
}
assert.equal(feedReply(group)?.type, 'feed')
for (const text of ['投喂是什么意思', '不要投喂', '我去投喂小猫', '投喂一下代码', '你会投喂吗？',
  '投喂一块蛋糕然后帮我发消息', '给你', '🍉', '投喂\n苹果', '投喂[MEDIA:x]', '投喂药片']) {
  assert.equal(reply({ text }), null)
}
for (const data of [{ enabled: false }, { allowed: false }, { live: false }, { original: false },
  { senderIsBot: true }, { messageId: '' }, { kind: 'guild' }, { ...group, mentionedBot: false },
  { ...group, publicReplyAllowed: false }]) assert.equal(reply(data), null)
console.log('PASS chat feed parser and reply selection only. No real messages sent.')
