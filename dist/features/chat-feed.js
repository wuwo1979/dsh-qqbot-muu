// Pure chat interaction. Caller owns sender identity, policy, dedupe, rate limits, receipts and sending.
const snacks = [
  [['草莓', '🍓'], ['啊呜，草莓尖尖最甜，给你留了一颗。', '这颗有点酸……再咬一口，嗯，甜的！']],
  [['蛋糕', '小蛋糕', '🍰', '🧁', '🎂'], ['接住啦！奶油蹭到鼻尖了，帮我看看擦干净没？', '小蛋糕一人一半，带草莓的那半归你。']],
  [['苹果', '🍎', '🍏'], ['咔嚓！这口也太脆了，你听见没？', '苹果切成小兔子啦，给你一只。']],
  [['饼干', '小饼干', '曲奇', '🍪'], ['咔嚓咔嚓……桌上那点饼干屑我来收！', '这块曲奇好香，掰一半给你。']],
  [['奶茶', '🧋'], ['吸溜……最后一颗珍珠怎么都吸不上来。', '接住奶茶！碰个杯再喝。']],
  [['咖啡', '☕'], ['捧住杯子暖暖手。好香呀。', '喝了一小口，苦得我眯起眼睛了。']],
  [['西瓜', '🍉'], ['哇，冰冰凉！最中间那一勺留给你。', '咬了一大口，差点把西瓜籽也吃掉。']],
  [['糖', '糖果', '🍬'], ['糖纸叠成一颗小星星，送给你。', '甜得眼睛都弯起来了。']],
  [['零食', '小零食'], ['啊呜！接住你的小零食啦。', '悄悄伸出两只手，接住了！']]
]

// Input must be the original author's own text after stripping a verified bot mention.
// Never interpolate user-provided text into a reply.
export function feedReply(event) {
  if (event?.enabled !== true || event.allowed !== true || event.live !== true ||
      event.original !== true || event.senderIsBot !== false || !event.messageId ||
      typeof event.text !== 'string' || event.text.length > 48) return null
  if (event.kind !== 'c2c' && !(event.kind === 'group' &&
      event.mentionedBot === true && event.publicReplyAllowed === true)) return null
  const raw = event.text.trim().replace(/[!！。~～]+$/u, '').trim().replaceAll('\uFE0F', '')
  if (/[\r\n]/u.test(raw)) return null
  const match = raw.match(/^(?:[\/／]?投喂(?:你)?|喂你|给你)[ ：:]*([\s\S]*)$/u)
  if (!match) return null
  let food = match[1]
  if (!food && /^[\/／]?投喂你?$/u.test(raw)) food = '小零食'
  food = food.replace(/^(?:一|1)?(?:颗|块|杯|片|包|个|口|份|根|袋|瓶|碗|只|点) */u, '')
  const snack = snacks.find(([names]) => names.includes(food))
  if (!snack) return null
  let seed = 0
  for (const char of String(event.messageId)) seed = (seed * 31 + char.codePointAt(0)) >>> 0
  return { type: 'feed', item: snack[0][0], text: snack[1][seed % snack[1].length] }
}
