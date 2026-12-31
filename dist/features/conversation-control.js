// 对话控制线索：识别用户改主意、撤回、结束话题、低参与度群聊以及自然语言纠正。
// 纯函数模块；不依赖宿主/数据库/模型，供入站链路和扩展复用。
const TRIM = (v) => String(v ?? '').replace(/<@!?[\w-]+>/g, '').replace(/\s+/g, ' ').trim();

/** 用户改变主意/取消上一条任务（注意排除“取消目标 #xxx”这类显式任务控制命令）。 */
export function isChangeOfMind(text) {
  const t = TRIM(text);
  if (!t || /^(?:取消|停止|查看|查询|继续)目标[\s#]/u.test(t)) return false;
  if (/^(?:等等|等会儿?|等一下|先别|先不要|先停|停一下|算了|不用了|不用写|别写了|不要了|不是这个|搞错了|当我没说|刚才不算)[。.!！~～]*$/u.test(t)) return true;
  return /^(?:等等|等一下|先别|算了|不是这个|搞错了)[，,、\s]*(?:改成|改为|换成|重新|别|不用|取消|不写|不弄)/u.test(t)
    || /(?:改成|改为|换成)[^，。！？!?]{1,60}[吧。.!！]?$/u.test(t) && /(?:等等|算了|不对|不是|取消|不用|别)/u.test(t);
}

/** 用户撤回/否定刚发出或刚被回复的那条消息。 */
export function isRecallCue(text) {
  const t = TRIM(text);
  if (!t) return false;
  return /^(?:撤回|撤销|收回)(?:刚才|上面|上一条|那条|这|消息|的话)?(?:那条|的消息|消息|话)?(?:[。.!！~～]|$)/u.test(t)
    || /^(?:别回(?:刚才|上面|那条)?|不用回(?:复)?(?:刚才|上面|那条)?|忽略上一条|上一条不算|上面那条不算|刚才说错了|当我没说)(?:[。.!！~～]|$)/u.test(t)
    || /(?:刚才|上面|上一条|那条)(?:消息|话)?[^，。！？!?]{0,8}(?:撤回|不算|说错了|别回|不用回|忽略)/u.test(t);
}

/** 用户明确结束话题/不需要继续。 */
export function isEndCue(text) {
  const t = TRIM(text);
  if (!t) return false;
  return /^(?:不用回(?:复)?了?|别回了|先这样|就这样|结束吧|没事了|没什么了|谢谢(?:你|啦)?[。.!！]?|好的?谢谢[。.!！]?|晚安|睡了|我去睡了|拜拜|再见)[。.!！~～]*$/u.test(t);
}

/** 纯表情/短确认：群聊未指向机器人时不应主动接话。 */
export function isOnlyEmojiOrAck(text) {
  const t = TRIM(text);
  if (!t) return false;
  const noEmoji = t.replace(/\[[^\[\]\n]{1,16}\]/g, '').replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, '').replace(/[\s。.!！~～?？,，、]/g, '');
  if (!noEmoji) return true;
  return /^(?:哈+|呵+|嘿+|嗯+|哦+|噢+|啊+|好+|好的|好吧|行|可以|收到|了解|明白|6|草|笑死|确实|对|是|ok|OK|\+1)$/u.test(noEmoji);
}

/** 群聊是否适合克制：未 @ 机器人、纯表情/短确认、结束语，或群规则禁止公开自动回复。 */
export function shouldRestrainGroupReply({ text, mentioned = false, publicAutoReply = true, senderIsBot = false } = {}) {
  if (senderIsBot) return { restrain: true, reason: 'bot-echo' };
  if (mentioned) return { restrain: false, reason: 'mentioned' };
  if (!publicAutoReply) return { restrain: true, reason: 'group-public-reply-disabled' };
  if (isEndCue(text)) return { restrain: true, reason: 'topic-ended' };
  if (isOnlyEmojiOrAck(text)) return { restrain: true, reason: 'emoji-or-ack' };
  return { restrain: false, reason: 'addressed-or-substantive' };
}

/** 引述/写作请求/假设/否定/他人言论中的“纠正”不能写成当前用户长期事实。 */
function isNonSelfCorrectionText(t) {
  if (!t) return true;
  // 假设、举例、假设提问
  if (/^(?:如果|假如|假设|要是|万一|比如说?|例如|举例|打个比方)/u.test(t)) return true;
  // 请求代写/引用台词/转述句式
  if (/^(?:帮我|请帮我|麻烦|给我|你帮我|替我)(?:写|想|编|改|翻译|回|说|生成)/u.test(t)) return true;
  if (/^(?:引用|原文|台词|例句|示例|比如这句)/u.test(t)) return true;
  // 他说/她说/同事说/朋友说等转述（含“跟我说”“告诉我”边界）
  if (/^(?:他|她|他们|她们|别人|同事|朋友|同学|家人|老师|领导|老板|对方|网友)(?:说|讲|道|让我|叫我|告诉我|跟我说|发消息说)/u.test(t)) return true;
  // 否定自己刚才的话/否定纠正意图
  if (/^(?:我不是说|我不是让你|我没说|我并没有说|并不是说|不是说|别误会)/u.test(t)) return true;
  // 含明确引号包裹的整句命令（如 帮我写一句“别再叫我老板”），前项已覆盖请求；其余整句引用不处理
  if (/^[“"「『].*[”"」』]$/u.test(t)) return true;
  return false;
}

/**
 * 识别自然语言对记忆/称呼/待办的纠正，只提取用户对自身的明确陈述，不臆测。
 * 引用、转述、假设、否定、举例均忽略。
 * @returns {Array<{type:string,value?:string,action?:string,raw:string,summary:string}>}
 */
export function detectCorrections(text, { now = Date.now() } = {}) {
  const t = TRIM(text);
  const out = [];
  if (!t || isNonSelfCorrectionText(t)) return out;
  const push = (x) => out.push({ raw: t, at: now, ...x });

  // 恢复/解除此前禁止的昵称：“以前不喜欢，现在可以这么叫了”
  const restoreM = /(?:以前|之前)[^，。！？!?]{0,16}?(?:不喜欢|不让叫|不许叫|别叫)[^，。！？!?]{0,16}?[，,]?\s*(?:现在|如今)(?:可以|喜欢|想|允许)(?:这么)?叫(?:了)?[。.!！]?$/u.exec(t);
  if (restoreM) {
    const quoted = /[「“"']([\u4e00-\u9fa5A-Za-z0-9_]{1,12})[」”"']/.exec(t);
    push({ type: 'nickname', action: 'allow', value: quoted?.[1] || '', summary: quoted?.[1] ? `现在可以称呼用户“${quoted[1]}”` : '解除此前禁用的称呼' });
    return out;
  }

  // 称呼避免：别叫我“老板” / 以后别再叫我老板了
  const avoidRe = /(?:以后|今后|之后|现在开始)?(?:请)?(?:别|不要|不用|别再|不要再)叫我[「“"'\s]*([\u4e00-\u9fa5A-Za-z0-9_]{1,12})/gu;
  const avoidRanges = [];
  for (const m of t.matchAll(avoidRe)) {
    const end = (m.index || 0) + m[0].length;
    avoidRanges.push([m.index || 0, end]);
    const v = m[1].replace(/(?:了|就行|就好|吧)$/u, '');
    if (v && !['名字', '什么', '啥', '一声', '一下'].includes(v)) push({ type: 'nickname', action: 'avoid', value: v, summary: `不要再叫用户“${v}”` });
  }

  // 称呼偏好：以后叫我阿明 / 叫我名字就行 / 现在可以叫我宝宝
  const preferRe = /(?:^|[，,。.!！；;\s])(?:以后|今后|之后|从现在起|现在开始|现在可以|你可以|可以|请|就)?叫我[「“"'\s]*([\u4e00-\u9fa5A-Za-z0-9_]{1,12})[」”"'\s]*(?:就行|就好|吧|就可以|了)?/gu;
  for (const pm of t.matchAll(preferRe)) {
    const idx = pm.index || 0;
    const matchStart = idx + (pm[0].length - pm[0].replace(/^[，,。.!！；;\s]+/u, '').length);
    const matchEnd = idx + pm[0].length;
    // 落在“别叫我X”内的“叫我X”是禁止，不是偏好
    if (avoidRanges.some(([a, b]) => matchStart >= a && matchStart < b)) continue;
    if (avoidRanges.some(([a, b]) => matchEnd > a && matchEnd <= b)) continue;
    const v = pm[1];
    if (['名字', '什么', '啥', '一声', '一下', '这个', '那个'].includes(v)) continue;
    // “别叫我X”里的“叫我”前若紧跟禁止词，再兜底排除
    const before = t.slice(Math.max(0, matchStart - 3), matchStart);
    if (/(?:别|不要|不用|别再|不要再|不许)$/u.test(before)) continue;
    push({ type: 'nickname', action: 'prefer', value: v, summary: `以后称呼用户为“${v}”` });
  }

  // 明确事实更新：换工作/搬家/换城市/换学校/改名（必须是第一人称陈述）
  const factPatterns = [
    [/我(?:已经|早就|刚刚?)?换工作了?/u, 'job', '用户已换工作（旧工作信息作废）'],
    [/我(?:已经|早就|刚刚?)?搬家了/u, 'city', '用户已搬家（旧住址信息作废）'],
    [/我(?:已经|早就|刚刚?)?换城市了/u, 'city', '用户已换城市（旧城市信息作废）'],
    [/我(?:已经|早就|刚刚?)?毕业了/u, 'school', '用户已毕业（在校身份作废）'],
    [/我(?:已经|早就|刚刚?)?改名了/u, 'name', '用户已改名'],
  ];
  for (const [re, key, summary] of factPatterns) {
    if (!re.test(t)) continue;
    // “如果我换工作了怎么办”已在开头拦截；“我朋友换工作了”不是用户自己
    if (/(?:朋友|同事|同学|家人|他|她|别人)(?:已经|也)?$/.test(t.slice(0, Math.max(0, t.search(re))))) continue;
    push({ type: 'fact', key, value: t.slice(0, 80), summary });
  }

  // 已完成/已解决，避免继续追问或提醒
  let m = /(?:上次|之前|那个|那件)(?:说|提|讲)?的?([^，。.!！？?\n]{1,30}?)(?:已经|早就)?(?:解决|处理|完成|结束|过去|搞定)了/u.exec(t);
  if (m) push({ type: 'resolved', value: m[1].trim(), summary: `“${m[1].trim()}”已经解决，不要再追问或提醒` });

  // 话题边界：别再说X/不想聊X；恢复话题：可以聊X了
  m = /(?:别再?|不要再|不想|不愿意)(?:说|提|聊|讨论)[「“"'\s]*([^，。.!！？?\n]{1,20})/u.exec(t);
  if (m) {
    const v = m[1].replace(/[」”"'\s]+$/u, '').trim();
    if (v) push({ type: 'topic', value: v, action: 'avoid', summary: `用户不想聊“${v}”` });
  } else {
    m = /(?:现在)?可以(?:说|聊|提|讨论)[「“"'\s]*([^，。.!！？?\n]{1,20})[」”"'\s]*(?:了)?/u.exec(t);
    if (m && /(?:以前|之前|现在|可以)/u.test(t)) {
      const v = m[1].replace(/[」”"'\s]+$/u, '').trim();
      if (v) push({ type: 'topic', value: v, action: 'remove', summary: `用户现在可以聊“${v}”` });
    }
  }

  // 主动联系边界：明确减少主动联系，或明确恢复主动联系（按分句匹配，允许出现在长消息后半段）
  const contactReduceRe = /(?:^|[，,。；;！!？?\n])\s*(?:最近|以后|今后|之后|平时|没事|忙的时候|我|你)?[^，,。；;！!？?\n]{0,12}?(?:少|别|不要|不用)(?:再)?(?:主动)?(?:联系|找我|发消息|打扰)(?:我)?/u;
  const selfContact = contactReduceRe.test(t) || /尽量别打扰/u.test(t);
  if (selfContact && !/别找我麻烦/u.test(t) && !/别(?:联系|找)别人/u.test(t)) {
    push({ type: 'contact', value: 'reduce', summary: '用户希望减少主动联系' });
  } else if (/(?:^|[，,。；;！!？?\n])\s*(?:以后|今后|之后)?(?:可以|能|没关系|不用减少|恢复)(?:主动)?(?:联系|找我|发消息|打扰)(?:我)?/u.test(t)) {
    push({ type: 'contact', value: 'normal', summary: '用户可以接受主动联系' });
  }
  return out;
}
