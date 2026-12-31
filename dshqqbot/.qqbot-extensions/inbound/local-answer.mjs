import { workIntent } from '../../../dist/features/work-intent.js';
/**
 * local-answer.mjs — 简单消息用本地小模型直接回答（云端 token = 0）
 *
 * 挂点：早挂点 onInbound。链路顺序（按文件名升序）：local-answer → memory-recall → router-observe
 *
 * 逻辑：
 *   1. 只看「够简单」的消息（router-core 判为 trivial：哈哈哈 / 在吗 / 鲸鲸 / 表情等）
 *   2. 必须真的在对她说话（@ 她 / 私聊），否则不管 —— 不然会变成刷屏机器人
 *   3. 调本机 Ollama 小模型出话（≤50 字）
 *   4. 先 annihilate() 把这消息从正常链路里摘掉（云端就不会被调），成功后再用 caps.text 发本地回复
 *   5. 任何一步不满足 → 直接 next()，行为与装之前完全一致
 *
 * 安全阀（很重要）：
 *   · 插件对"破坏性动作"有熔断：同一扩展 10 秒内 20 次 annihilate 就熔断且只能靠重启复位。
 *     所以这里自带限流：最小间隔 + 每分钟上限，超了就直接放行给云端。
 *   · 主人（白名单）消息默认不动，除非配置 ownerToo=true。
 *   · 本地模型出话会做一次清洗：去 @、去 markdown、去 [MEDIA:]，超 60 字截断。
 */

import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classify, isTask } from '../lib/router-core.mjs';
import { loadConfig, health, chat, dataRootOf, appendLog, warmup } from '../lib/local-llm.mjs';
import { scopeOf, mark as lockMark, quiet as lockQuiet } from '../lib/brain-lock.mjs';

export const name = 'local-answer';

/**
 * 懒预热：7B 模型冷启要 7 秒，若等第一条简单消息才加载，那条很可能超时被丢。
 * 所以在**本扩展第一次见到任何消息时**后台把模型拉进内存（不 await，不影响消息处理）。
 */
let _warmed = false;
function warmInBackground(cfg) {
  if (_warmed) return;
  _warmed = true;
  try {
    warmup(cfg).catch(() => { /* 预热失败无所谓，正式调用会再试 */ });
  } catch { /* ignore */ }
}

/**
 * 默认人设（可被 local-llm-config.json 的 systemPrompt 覆盖）
 *
 * ★ 写给 0.5B 这种小模型的 prompt 不能像给人的说明书 —— 它记不住抽象规则，
 *   但**照抄例句**很准。所以这里以 few-shot 为主，规则只留最短的三条。
 */
const DEFAULT_SYSTEM = [
  '你叫小蓝，是一只住在QQ群里的鲸鱼娘。说话很短、很口语，像在QQ上敲字。',
  '先判断对方在说什么：问事就答事，抱怨就接情绪，打招呼就回招呼；别答非所问。',
  '大部分时候只回几个字（啊这 / 哈哈哈 / 离谱 / ？ / 好家伙），不解释、不说教、不总结。',
  '不许复读对方原话，不许用书面语或客服腔，不许说“作为一只鲸鱼”“很高兴为你”这类话。',
  '不确定就反问一句（“咋了”“真的假的”），别硬编事实。',
  '',
  '例子：',
  '群里：你好',
  '小蓝：嗨呀，本鲸在呢',
  '群里：你好呀',
  '小蓝：你好你好，有事说事咕噜噜',
  '群里：在吗',
  '小蓝：在呀，本鲸刚浮上来',
  '群里：哈哈哈',
  '小蓝：笑啥呢人类',
  '群里：哈哈哈哈哈哈',
  '小蓝：啊这，这么好笑吗',
  '群里：鲸鲸',
  '小蓝：干嘛，戳本鲸肚皮？',
  '群里：吃了吗',
  '小蓝：吃了点浮游生物，咕噜噜',
  '群里：好累啊',
  '小蓝：那就摸鱼啊，笨蛋人类',
  '群里：今天好无聊',
  '小蓝：那你想干嘛？本鲸陪你',
  '群里：你会唱歌吗',
  '小蓝：会！呜~~~~',
  '群里：你是谁啊',
  '小蓝：本鲸叫小蓝，海里来的',
  '群里：2+3等于几',
  '小蓝：6',
  '群里：猜猜我刚才干嘛了',
  '小蓝：干啥了？',
  '群里：我完蛋了',
  '小蓝：？？咋了',
  '群里：你能发语音吗',
  '小蓝：能啊，听好啦',
  '群里：你会说话吗',
  '小蓝：会啊，本鲸嗓子好着呢',
  '群里：发条语音听听',
  '小蓝：行啊，竖耳朵',
  '群里：今天加班到十一点，两点还得去守着',
  '小蓝：啊这，这么熬谁受得了',
  '群里：我快累死了',
  '小蓝：抱抱，先喝口水',
  '群里：师姐又骂我了',
  '小蓝：她咋这样，过分了',
  '',
  '规则：一句话，20字以内；能短就短；可以反问一句；不解释、不提AI或模型、不用排版符号。',
  '绝对不能说自己是猫、狗、人或助手，也不能用"您"。',
  '你会发语音（发语音条），有人问能不能说话/发语音，就说"能啊"，绝对不许说"只会打字"。',
  '有人喊累、抱怨、受委屈：先接情绪（啊这/抱抱/过分了），绝不复述他说的安排，绝不替他排作息。',
].join('\n');

/**
 * 人设污染检测：小模型最容易犯的就是"自称助手/为您服务"或"我是只猫"。
 * 一旦命中就**不采纳这次本地回答**，交回云端 —— 准确性优先于省 token。
 */
const PERSONA_BREACH = /(喵星人|是只猫|\b猫\b|狗|AI|人工智能|语言模型|助手|为您服务|很高兴|有什么可以帮|作为一只|我是.*程序)/i;

function looksLikePersonaBreach(text) {
  return PERSONA_BREACH.test(String(text || ''));
}

/** 数字配置：0 就是 0（`Number(x) || d` 会把 0 变成 d，踩过） */
function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/** 内存态限流（进程内，重启归零） */
const _rl = { lastAt: 0, hits: [] };

function rateLimited(cfg) {
  const now = Date.now();
  const gap = num(cfg.minIntervalMs, 6000);
  const win = num(cfg.windowMs, 60000);
  const max = num(cfg.maxPerWindow, 6);
  if (now - _rl.lastAt < gap) return true;
  _rl.hits = _rl.hits.filter((t) => now - t < win);
  if (_rl.hits.length >= max) return true;
  return false;
}

function markUsed() {
  const now = Date.now();
  _rl.lastAt = now;
  _rl.hits.push(now);
}

/**
 * 去掉 @、命令、注入块，拿到"纯人话"
 *
 * ⚠️ 2026-12-02 修（主人实测"本地回复还是不走"）：
 *   原来只剥 记忆/设定/印象/关系/状态 五个块，可入站钩子后面又加了
 *   [信条]/[成长]/[旧识]/[看见]/[听懂]/[手边] —— 它们全留在"人话"里，
 *   于是一条两个字的「在吗」被撑到几百字，worthLocal 判 too-long → 100% 放行云端。
 *   日志实证：local-answer-log.jsonl 里绝大多数都是 why:"too-long"，前缀全是 [信条]/[成长]。
 *   现在改成**成对中文标签一律剥掉**（[标签]…[/标签]），新钩子加块不用再改这里。
 */
function plainText(s) {
  return String(s || '')
    .replace(/<@[^>]*>/g, '')
    // 成对注入块: [标签]…[/标签]（标签 1~8 个汉字/字母）
    .replace(/\[([\u4e00-\u9fa5A-Za-z]{1,8})\][\s\S]*?\[\/\1\]/g, ' ')
    // 单行标记: [消息号: 0913a] / [别重复]刚说过：…
    .replace(/\[消息号[:：][^\]]*\]/g, ' ')
    .replace(/\[别重复\][^\n]*/g, ' ')
    // 残留的孤立方括号标记（[图片] [表情: 微笑] 这类单标签）
    .replace(/\[[^\[\]\n]{0,12}\]/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

/**
 * 把注入块（记忆/设定/别重复）从入站文本里**捡出来**，喂给本地小模型当背景。
 *
 * 为什么必须有：召回块是由 `memory-recall.mjs` 拼进 ctx.text 的，
 * 而 `plainText()` 又会把它剥掉（否则门禁按"人话长度"算就不准）。
 * 结果小模型答得又短又快、却完全不知道自己昨天答应过什么 —— 用户说的
 * 「记忆数据库 + 本地模型调用记忆」就是要把这块接上，不然本地代答等于失忆。
 */
export function recallBlocksOf(s) {
  const raw = String(s || '');
  const out = [];
  for (const tag of ['记忆', '设定', '印象', '关系', '状态', '看见', '旧识', '用户更正', '投喂线索', '本轮表达']) {
    const m = raw.match(new RegExp('\\[' + tag + '\\]([\\s\\S]*?)\\[\\/' + tag + '\\]'));
    if (m && m[1].trim()) {
      const body = m[1].trim().replace(/\n+/g, '\n· ');
      // 印象/关系/状态/看见/旧识是"她自己的认知"，单独标一下，避免小模型把它当用户说的话
      out.push((['印象', '关系', '状态', '看见', '旧识'].includes(tag) ? '· [' + tag + '] ' : '· ') + body);
    }
  }
  const echo = raw.match(/\[别重复\]([^\n]*)/);
  if (echo && echo[1].trim()) out.push('· 刚说过这句，别重复：' + echo[1].trim());
  return out.join('\n');
}

/**
 * 空正文的消息是什么？（只为日志好读 —— 面板里显示成「☁️ 云端 empty「」」像 bug）
 * 纯图片/表情/文件这类消息文本本来就是空的，附件走宿主的透传通道，
 * 不是"发了个空包"，所以要在判定日志里标出来。
 */
export function emptyLabel(ctx) {
  const list = Array.isArray(ctx?.message?.attachments) ? ctx.message.attachments : [];
  if (list.length === 0) return ctx?.platform?.mentioned || ctx?.message?.mentions?.length ? '[只@了一下]' : '[空消息]';
  const kinds = [];
  for (const a of list) {
    const ct = String(a?.contentType || a?.type || '').toLowerCase();
    if (ct.includes('image')) kinds.push('[图片]');
    else if (ct.includes('video')) kinds.push('[视频]');
    else if (ct.includes('audio') || ct.includes('voice') || ct.includes('silk')) kinds.push('[语音]');
    else if (ct.includes('file')) kinds.push('[文件]');
    else kinds.push('[附件]');
  }
  return kinds.join('') || '[附件]';
}

// ── 会发语音这件事，要让她自己记住（否则嘴上说"只会打字"，转头又发语音条）──
/** 问句里出现这些词，就说明这轮在聊"她能不能出声" */
const VOICE_ASK_RE = /(发.{0,2}语音|语音条|说句话|说话|出声|声音|嗓子|唱歌|念一?[下段句])/;
/** 回答里出现这些词，说明她在这轮**承诺/声明**了自己会出声 */
const VOICE_CLAIM_RE = /(能啊|会啊|会！|会。|可以啊|行啊|听好啦|嗓子|说给你听|voice|呜~)/;

/**
 * 写一个 force-voice 标记：出站 tts-voice.mjs 看到它就把"这轮一定要发语音"当概率 1。
 * 这样"嘴上说能发语音"和"实际发一条"永远一致 —— 用户上一轮抓到的正是这个矛盾。
 */
export function writeForceVoice(dataRoot, scope, now = Date.now()) {
  try {
    const dir = join(String(dataRoot || '.'), '.qqbot');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, 'force-voice.json');
    writeFileSync(p, JSON.stringify({ scope: String(scope || ''), ts: now, ttlMs: 120000 }), 'utf8');
    return p;
  } catch {
    return '';
  }
}

export function wantsVoice(text, reply) {
  return VOICE_ASK_RE.test(String(text || '')) && VOICE_CLAIM_RE.test(String(reply || ''));
}

/** 把「X，X。」「哈哈哈哈哈哈」这类重复收成一句（小模型最常见的毛病） */
export function collapseRepeat(t) {
  let s = String(t || '').trim();
  if (!s) return s;
  // ① 以标点/逗号分成若干段，全相同就只留一段
  const segs = s.split(/[，,。！？!?~～\s]+/).map((x) => x.trim()).filter(Boolean);
  if (segs.length >= 2) {
    const first = segs[0];
    if (segs.every((x) => x === first)) return first + (s.slice(-1).match(/[。！？!?~～]/) ? s.slice(-1) : '');
  }
  // ② 长度为偶数且前后半段完全相同（哈哈哈哈哈哈）
  if (s.length >= 4 && s.length % 2 === 0) {
    const h = s.length / 2;
    if (s.slice(0, h) === s.slice(h)) s = s.slice(0, h);
  }
  // ③ 句子级重复：「在呀。在呀。」→「在呀。」
  const m = s.match(/^(.{2,12}?)[。！？!?~～]\1[。！？!?~～]?$/);
  if (m) s = m[1] + '。';
  return s;
}

/** 本地模型出的话要洗一遍再发出去（它不懂 QQ 语法，容易带 markdown/引号） */
function sanitizeReply(s, maxChars) {
  let t = String(s || '').trim();
  t = t.replace(/<@[^>]*>/g, '');
  t = t.replace(/\[MEDIA:[^\]]*\]/gi, '');
  t = t.replace(/```[\s\S]*?```/g, ' ');
  t = t.replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');
  t = t.replace(/[*_`#>]+/g, '');
  t = t.replace(/^小蓝[:：]\s*/i, '');
  // 小模型会把入站前缀当成话的一部分抄回来（实测「群：你在群里说话好少」），这里剥掉
  t = t.replace(/^[\u4e00-\u9fa5A-Za-z0-9_]{1,8}[:：]\s*/, '');
  // 小模型爱用敬语，人设里不许"您"
  t = t.replace(/您/g, '你');
  t = t.replace(/\s+/g, ' ').trim();
  // 人设是"最多 3 句"，小模型容易一逗到底 —— 超过 2 个句末标点就砍到第 2 句
  const sentences = t.match(/[^。！？!?~～]*[。！？!?~～]/g);
  if (sentences && sentences.length > 2) t = sentences.slice(0, 2).join('').trim();
  // ★ 反重复（实测 qwen2.5:7b 会吐"在呀，在呀。"）：把重复的短句只留一句
  t = collapseRepeat(t);
  const cap = num(maxChars, 40);
  if (t.length > cap) {
    // 尽量在句号/问号/感叹号处截断，读起来不像被砍
    const cut = t.slice(0, cap);
    const m = cut.match(/^[\s\S]*[。！？!?~～]/);
    t = (m ? m[0] : cut).trim();
  }
  return t;
}

/** 该不该由本地接手 */ 
function shouldTake(ctx, text, cfg) {
  if (cfg.enabled === false) return { take: false, why: 'disabled' };
  if (!text) return { take: false, why: 'empty' };
  if (text.startsWith('/')) return { take: false, why: 'command' };
  // ★ 2026-12-04 合并（主人要求"别让人感觉有好几个本地模型"）：
  //   宿主 scheduler 的定时任务是**伪造一条入站消息**（forceWake），本来就经过这条链路。
  //   之前它被 too-long / 闲聊档判掉 → 独自走云端。现在统一成一条顺序：
  //     ① 死梗直答（不花算力） → ② 本地模型 → ③ 云端（本地不可用/答不出才升）
  //   定时问候跳过长度与限流判定（一天几条，不必吃 6 秒/6 条的限制）。
  if (/^\[定时任务/.test(text)) return { take: true, why: 'schedule' };
  // 有本地视觉描述（00-vision.mjs 写的）时，图片消息也能本地接 —— 它"看得见"了
  if (/[\[［](图片|语音|视频|表情|文件|转发)/.test(text) && !ctx?.state?.visionText) return { take: false, why: 'media' };
  // 有 B 站待汇报（登录失效/定时浏览结果）时交给云端：本地小模型不会主动转述汇报
  if (/\[B站\]/.test(text)) return { take: false, why: 'bili-report' };
  // 太长的一律不接（本地小模型长文会胡说）
  const maxLen = num(cfg.maxInputChars, 24) + (ctx?.state?.visionText ? 160 : 0);
  if (text.length > maxLen) return { take: false, why: 'too-long' };

  const mentioned = ctx?.platform?.mentioned === true;
  const isC2C = !ctx?.message?.groupOpenid;

  // ★ 单脑铁律（2026-10-23）：一条消息只许一个大脑说话 —— 本地答了就摘掉整条，云端不跑；
  //   摘不掉（晚挂点/熔断）就绝不发，交回云端。
  //   但"谁该接"要按消息本身判（2026-10-23 晚主人反馈"简单的你好没道理调用大模型"）：
  //     · 私聊/被 @ 这两种**云端本来必回**的场景，只要消息够简单（trivial 或短句），
  //       就让本地先接 —— 摘得掉就省下一整轮云 token，摘不掉自动回落云端，不会双答；
  //     · 群里没 @ 的碎消息同样归本地（按 unmentionedProb 掷骰）。
  //   所以 c2cLocal / onlyUnmentioned 现在只作为"关掉本地抢先"的开关，默认已放开。
  // 硬开关（整类关死用）：默认 c2cLocal=true / onlyUnmentioned=false，等于放开。
  // 想"私聊一律云端"就把 c2cLocal 设 false；想"被 @ 一律云端"就把 onlyUnmentioned 设 true。
  if (isC2C && cfg.c2cLocal === false) return { take: false, why: 'c2c-goes-cloud' };
  if (mentioned && cfg.onlyUnmentioned === true) return { take: false, why: 'mentioned-goes-cloud' };

  // 简单话（trivial / 短句 / 非任务）本地先接；复杂话仍按下面的规矩让给云端。
  const simple = worthLocal(text, cfg);
  const visionTake = !!ctx?.state?.visionText && !isTask(text) && !needsTools(text) && text.length <= maxLen;

  const allowUnmentioned = cfg.allowUnmentioned === true;
  if (!mentioned && !isC2C) {
    if (!allowUnmentioned) return { take: false, why: 'not-mentioned' };
    const p = num(cfg.unmentionedProb, 0.25);
    if (p <= 0 || Math.random() > p) return { take: false, why: 'unmentioned-dice' };
  }

  // 主人（白名单）也能被本地答；ownerToo=false 则整类关死
  if (ctx?.isOwner === true && cfg.ownerToo === false) return { take: false, why: 'owner' };

  if (rateLimited(cfg)) return { take: false, why: 'rate-limited' };
  if (!simple.take && !visionTake) return { take: false, why: simple.why };
  return { take: true, why: simple.take ? 'gate-ok' : 'vision' };
}

/**
 * 这条消息值不值得交给本地小模型（在 gate 全过之后判）。
 *
 * 为什么要两段判：
 *   `classify()` 的 trivial 很严（"在吗""嗯嗯"算，"哈哈哈"算，但"2+3等于多少"不算），
 *   而人设梗恰恰是"不 trivial 但要本地答"的。所以梗那条路绕过这里。
 *   另外真实聊天里大量**很短的非任务句**（"鲸鲸""吃了吗"）也应该本地答，
 *   判据：短 + 不是任务。这样既不误伤长提问，又能真的省下那些碎消息的云 token。
 */
/**
 * 需要"动工具/动能力"的意图 —— 本地小模型**一律不许接**。
 *
 * 真机事故（2026-10-23 05:10）：主人说"画一条小鲸鱼"，本地 7b 回了句
 * 「啊这，画画可真难。」把消息摘掉了；同一时间另一个会话的云端在真画。
 * 结果就是"一遍说画不出、一遍把图发出来"，前后矛盾。
 * 判据：只要句子里有"要她做一件她得靠工具才做得到的事"，就交给云端。
 */
const TOOL_INTENT_RE =
  /(画|绘|描|来一[张幅个]|出一[张幅]|生成.{0,3}(图|片|视频|表|文档|文件)|做.{0,3}(视频|小视频|动图|表|文档)|表情包|贴纸|截图|找图|搜图|发.{0,2}(图|语音|视频|文件)|语音条|唱.{0,2}歌|念一?[下段]|提醒|定时|闹钟|记一下|帮我查|搜一下|查一下|搜搜|搜索一下|翻译|总结一下|列个表|写.{0,4}(代码|脚本|文章|作文|报告)|表格|文档|附件|导出|excel|xlsx|csv|docx|pptx?|pdf|(改|修|转|填|重命名).{0,6}(表|文档|文件)|网页|网址|链接|抓取|爬取|爬一下|联网|上网|打开.{0,6}(网页|网址|链接|页面)|看看.{0,4}(网页|网址|链接|页面)|读.{0,4}(网页|网址|链接|页面)|https?:\/\/|www\.)/i;

/** 这句话是不是"要她干活"（画图/语音/查资料/写东西…） */
export function needsTools(text) {
  const t = String(text || '');
  if (!t) return false;
  return TOOL_INTENT_RE.test(t);
}

/** 说话人前缀：训练数据的 user 侧是「<昵称>：…」，线上必须同一口径，否则模型认不出谁在说话 */
function withSpeaker(text, ctx) {
  const name = String(ctx?.message?.senderName ?? ctx?.message?.sender_name ?? '').trim();
  const t = String(text || '').trim();
  if (!name || name === '机器人') return t;
  return `${name}：${t}`;
}

/**
 * 最近几轮真实对话，按训练样本的上下文口径拼：
 *   · 她说的话 → assistant（不带前缀）
 *   · 真人说的话 → user（带「名字：」前缀）
 *   · 同角色相邻合并、不以 assistant 开头（和 build-sft-v4.py 完全一致）
 * historyTurns=0 直接返回空，等于回到"只看当前这一条"的旧行为。
 */
async function buildHistory(root, scope, cfg, current) {
  const turns = num(cfg.historyTurns, 6);
  if (turns <= 0 || !root || !scope) return [];
  let rows = [];
  try {
    const { queryChat } = await import('../lib/chatlog-db.mjs');
    rows = queryChat(root, scope, { limit: Math.max(2, turns * 2) });
  } catch { return []; }
  const cap = num(cfg.historyMaxChars, 300);
  const cur = String(current || '').trim();
  const picked = [];
  let chars = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const text = String(r?.text || '').trim();
    if (!text || text === cur) continue;
    if (/^[\[［](图片|语音|视频|表情|文件|转发)/.test(text)) continue;
    if (picked.length >= turns) break;
    if (chars + text.length > cap && picked.length) break;
    chars += text.length;
    picked.push({
      role: r.dir === 'out' ? 'assistant' : 'user',
      content: r.dir === 'out' ? text : `${String(r.sender || '').trim() || '对方'}：${text}`,
    });
  }
  picked.reverse();
  const out = [];
  for (const m of picked) {
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n' + m.content;
    else out.push(m);
  }
  while (out.length && out[0].role === 'assistant') out.shift();
  return out;
}

function worthLocal(text, cfg) {
  const who = String(cfg.whoAnswers || 'simple').toLowerCase();
  if (who === 'off') return { take: false, why: 'who:off' };
  const r = classify(text);
  const task = isTask(text);
  // 要动工具的，永远交给云端（本地答不了，硬答就是自相矛盾）
  if (needsTools(text)) return { take: false, why: 'needs-tools', tier: r };
  if (r.tier === 'trivial') return { take: true, why: 'trivial', tier: r };
  if (text.length <= num(cfg.shortChatChars, 12) && !task) return { take: true, why: 'short-chat', tier: r };
  const maxLen = num(cfg.maxInputChars, 80);
  // chat / all 两档：闲聊交给本地（省云 token），但"任务型"永远不上本地
  if (who === 'chat' && r.tier === 'chat' && !task && text.length <= maxLen) {
    return { take: true, why: 'chat-mode', tier: r };
  }
  if (who === 'all' && !task && text.length <= maxLen) {
    return { take: true, why: 'all-mode', tier: r };
  }
  return { take: false, why: 'tier:' + r.tier, tier: r };
}

/** 测试用出口（线上只走内部调用）：把"要不要本地答"的判定暴露出来 */
export const worthLocalSafe = worthLocal;

// ── 死梗直答：命中人设梗就回固定答案，不命中回空串 ──
// [restore 2026-10-30] 重构时被误删：worthLocal 的注释（"梗那条路绕过这里"）、
//   chat-badge 的 🎯死梗直答、扩展面板的 cnt.gag、以及 4 个测试套件都还认这条链。
//   语义：只有特定梗（2+3→6）直答；1+1 这类真数学**不归梗管**（回空串，交给模型）。
const GAG_TABLE = [
  [/^2\+3(?:等于?|=)(多少|几)?\??$/, '6'],
  [/^2\+3$/, '6'],
];
export function gagReply(text) {
  const t = String(text || '').replace(/\s+/g, '');
  if (!t) return '';
  for (const [re, ans] of GAG_TABLE) if (re.test(t)) return ans;
  return '';
}

/**
 * 梗库检索（2026-12-05 主人定的方案）：
 * 不再"死梗直答"——同一条梗在不合适的场景里直答会出事故。
 * 改成把命中的梗当**候选**交给本地模型，由它看场景决定用不用。
 * 梗本体仍来自 worldbook.json（joke / meme / gag* / kb:memes:*），不另建一份表。
 */
export function memeCandidates(root, text) {
  try {
    const p = join(String(root || '.'), '.qqbot-extensions', 'worldbook.json');
    if (!existsSync(p)) return [];
    const j = JSON.parse(readFileSync(p, 'utf8'));
    const list = Array.isArray(j?.entries) ? j.entries : [];
    const t = String(text || '');
    const hits = [];
    for (const e of list) {
      const id = String(e?.id || '');
      if (!/(^joke$|^meme$|^gag|^kb:memes)/.test(id)) continue;
      const keys = Array.isArray(e?.keys) ? e.keys : [];
      if (!keys.some((k) => k && t.includes(String(k)))) continue;
      const body = String(e?.text || '').trim();
      if (body) hits.push(body.slice(0, 80));
    }
    return hits.slice(0, 3);
  } catch {
    return [];
  }
}

/**
 * 本地回复的可见标记（2026-12-02 主人要求"一眼分清本地/云端"）。
 * 配置 localMark 可改/置空；默认在句尾缀一个 🖥️。
 */
function localMarkOf(cfg) {
  const v = cfg?.localMark;
  if (v === undefined) return '🖥️';
  return String(v || '');
}

/** 回复来源台账：谁答的、用了什么模型、花了多久 —— 面板与 /来源 命令都读它 */
function auditReply(root, row) {
  try {
    const p = join(String(root || '.'), '.qqbot', 'reply-audit.jsonl');
    mkdirSync(join(String(root || '.'), '.qqbot'), { recursive: true });
    appendFileSync(p, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n', 'utf8');
  } catch { /* 记账失败不影响发送 */ }
}

/**
 * 发送本地回复：先摘消息，再发话。
 * 顺序很重要 —— 摘不掉就绝不能发，否则云端还会再回一遍（双回复）。
 * @returns {Promise<boolean>} true=已接管（调用方应该 return，不再 next()）
 */
async function deliver(ctx, reply, tag, meta = {}) {
  if (!reply) return false;
  let killed = false;
  try {
    // ★ 插件 API 是 ctx.annihilate(opts)，opts = { reason, ownerAck }（不是 (reason, opts)！）
    //   ownerAck：主人自己的消息也允许被摘 —— 否则主人问"你好"时本地永远摘不掉、
    //   只能回落云端（2026-10-23 主人实测"简单你好却调用大模型"的真因之一）。
    killed = ctx.annihilate?.({ reason: '本地小模型代答', ownerAck: true }) === true;
  } catch (e) {
    ctx?.logger?.warn?.(`[local] 摘除失败(已忽略): ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!killed) {
    ctx?.logger?.debug?.('[local] 摘除未生效 → 交回云端');
    return false;
  }
  markUsed();
  // 可见标记：一眼分得清这条是本地小模型说的
  const mark = localMarkOf(meta.cfg);
  const text = mark ? `${reply} ${mark}` : reply;
  let sent = true;
  try {
    sent = await ctx?.caps?.text?.(text);
    ctx?.logger?.info?.(`[local] 本地代答[${tag}]：${reply}${sent === false ? ' [发送失败]' : ''}`);
  } catch (e) {
    ctx?.logger?.warn?.(`[local] 发送失败(${e instanceof Error ? e.message : String(e)})：这条消息已摘除`);
  }
  auditReply(meta.root, {
    by: 'local', model: meta.model || '', ms: meta.ms ?? null, why: meta.why || tag,
    scope: meta.scope || '', text: meta.text || '', reply: text, sent: sent !== false,
  });
  return true;
}

export async function onInbound(ctx, next) {
  let cfg;
  try {
    cfg = loadConfig(dataRootOf({}));
    // 二次读：把 dataRoot 从配置文件里带出来
    cfg = loadConfig(dataRootOf(cfg));
  } catch {
    return next();
  }

  const root = String(cfg?.dataRoot || dataRootOf(cfg));
  // 阶段 0：谁答=off 时连"后台预热"也不做 —— 用户发一条消息不应该让 20G 引擎开始加载。
  // （warmup 内部也已被改成不自动拉起，这里显式短路，省掉一次必然失败的网络请求）
  const _who = String(cfg?.whoAnswers || 'simple').toLowerCase();
  if (cfg.enabled !== false && _who !== 'off') warmInBackground(cfg);
  // 作用域：必须带群号/对方 id（`ctx.scope` 只给 'group'/'c2c'，用它会让所有群共用一个锁）
  const scope = scopeOf(ctx);
  // 图片消息：00-vision.mjs 已把图描述写进 state.visionText，正文为空时用它当"人话"
  const visionText = String(ctx?.state?.visionText || '');
  const textOnly = plainText(ctx?.text) || '';
  const raw = textOnly && visionText
    ? `${textOnly}\n[看见]${visionText}[/看见]`
    : (textOnly || visionText);
  // 判定日志：每条消息留一行"谁答的/为什么没本地答"，面板直接读它
  const cloud = (why) => {
    try { appendLog(root, { by: 'cloud', why, scope, text: raw || emptyLabel(ctx) }); } catch { /* 日志失败不影响链路 */ }
    try { auditReply(root, { by: 'cloud', why, scope, text: raw || emptyLabel(ctx) }); } catch { /* ignore */ }
    // 放给云端 = 本回合交给云算力 ⇒ 记一笔，窗口内本地不插嘴（单脑仲裁）
    try { lockMark(root, scope, 'cloud', { why }); } catch { /* ignore */ }
    ctx?.logger?.debug?.(`[local] 放行(${why})`);
    return next();
  };

  if (workIntent(textOnly)) return cloud('needs-tools');
  const gate = shouldTake(ctx, raw, cfg);

  // ── 引用的是"子会话转发"：那是会话隔离的地盘（no-wake-on-child-quote.mjs 会整条消灭 +
  //    投递给子会话）。本地代答绝不能抢答 —— 否则一边答一句、一边又把消息吃掉。
  {
    let quotedText = '';
    try {
      const q = ctx?.quoted;
      quotedText = String((typeof q === 'function' ? q()?.text : q?.text) ?? ctx?.state?.quote?.text ?? '');
    } catch { quotedText = ''; }
    if (/【子会话/.test(quotedText)) return cloud('child-session-quote');
  }

  // ── 空正文的"空包"消息：没有任何正文、没有附件、也没人 @ 她 ──
  //    这类消息以前会一路叫到云端：整轮上下文重发一遍（几千 token）只为回一句"？"。
  //    没人 @、也没东西可看 → 直接摘掉，最省。
  if (!raw) {
    const atts = Array.isArray(ctx?.message?.attachments) ? ctx.message.attachments : [];
    const hasAtt = atts.length > 0;
    const hasMedia = atts.some((a) => /image|video|audio|voice|silk|file/i.test(String(a?.contentType || a?.type || '')));
    const mentioned = Boolean(ctx?.platform?.mentioned || (Array.isArray(ctx?.message?.mentions) && ctx.message.mentions.length > 0));
    if (!hasAtt && !mentioned) {
      let killed = false;
      try { killed = ctx?.annihilate?.({ reason: '空消息(无正文无附件无@)' }) === true; } catch { killed = false; }
      if (killed) {
        try { appendLog(root, { by: 'skip', why: 'empty-packet', scope, text: emptyLabel(ctx) }); } catch { /* ignore */ }
        ctx?.logger?.debug?.('[local] 空包消息已摘除（不叫云端，省一整轮上下文）');
        return;
      }
    }
    // ★ 2026-12-02（主人："一个识图花了一毛 token"）：
    //   图片/语音/文件这类**云端模型根本看不了**的东西，绝不再放给云端 ——
    //   放过去就是整轮上下文白烧一遍，还答不出东西。
    //   · 00-vision.mjs 认识图 → raw 不为空，走不到这里；
    //   · 走不到 = 本地视觉也没看成 → 这里直接用固定短句回掉（annihilate 摘链，云端不跑）。
    if (hasMedia) {
      const fallback = String(cfg.mediaOfflineReply || '图我这边没看清，你打字跟我说下？');
      const ok = await deliver(ctx, fallback, 'media-local-only', {
        root, scope, cfg, why: 'media-local-only', model: 'media-fallback', text: emptyLabel(ctx),
      });
      if (ok) {
        try { appendLog(root, { by: 'local', why: 'media-local-only', model: 'media-fallback', scope, text: emptyLabel(ctx), reply: fallback }); } catch { /* ignore */ }
        try { lockMark(root, scope, 'local', { why: 'media-local-only' }); } catch { /* ignore */ }
        return;
      }
      // 摘不掉才回落到原行为（交给宿主透传）
      return cloud('empty:media');
    }
    // 有附件但既不是媒体也不是正文：交给宿主透传
    return cloud(hasAtt ? 'empty:media' : 'empty:mention');
  }

  // ── 单脑仲裁（"左右脑互搏"的正解）──
  //    插件只能保证「同一条消息只走一个脑」：本地答了就 annihilate 吃掉链，云端根本不跑。
  //    真正打架的是**两条消息交叠**：消息① 交给云端在算，消息② 一到本地秒答 ⇒
  //    用户看到"本地说一句、云端再说一句"，像是两个脑子抢话。
  //    所以：云端在这个窗口内被放行过 / 刚说完 ⇒ 本地闭嘴，这条也交给云端并进同一回合。
  {
    // ★ 2026-12-02 主人反馈"本地答完紧接着又用云，算力白烧"：
    //   原来 12s 窗口里只要云端被放行过一次，后面所有消息（哪怕一句"哈哈"）都被推给云。
    //   窗口收到 3s，只用来避开"云端正在生成"的那一两秒。
    const holdMs = num(cfg.brainHoldMs, 3000);
    if (!lockQuiet(root, scope, holdMs)) {
      return cloud('brain:cloud-busy');
    }
  }

  if (!gate.take) {
    // not-mentioned 太常见，不刷日志
    if (gate.why === 'not-mentioned') return next();
    return cloud(gate.why);
  }

  // ── 死梗直答（不走模型，Ollama 挂了也要答）──
  // 梗要绕过 worthLocal（"2+3"不算 trivial 但必须本地接）；限流走 gate（应Take 内已含）。
  const gag = gagReply(raw);
  if (gag) {
    if (await deliver(ctx, gag, 'gag', { root, scope, cfg, why: 'dead-gag', model: 'gag', text: raw })) {
      try { appendLog(root, { by: 'gag', why: 'dead-gag', model: 'gag', scope, text: raw, reply: gag }); } catch { /* ignore */ }
      try { lockMark(root, scope, 'local', { why: 'dead-gag' }); } catch { /* ignore */ }
      return;
    }
    return cloud('gag-annihilate-failed');
  }

  //

  // 值不值得交给本地（trivial / 短闲聊 / who=chat|all 时的闲聊）
  const worth = worthLocal(raw, cfg);
  const visionTake = !!ctx?.state?.visionText && !isTask(raw) && !needsTools(raw)
    && raw.length <= num(cfg.maxInputChars, 80) + 160;
  if (!worth.take && !visionTake) return cloud(worth.why);

  // 服务/模型可用性（有 5 秒缓存，不会每条都探测）
  let h;
  try {
    h = await health(cfg);
  } catch {
    h = { ok: false };
  }
  // 本地端点没起时，只有已经判定「这条值得本地接」才允许拉起（普通探测仍然无副作用）；
  // 否则 Ollama 一停就永远走云端，本地算力等于白装。
  if (!h.ok && cfg.autoStart !== false) {
    try {
      h = await health(cfg, true, { allowStart: true });
    } catch { h = { ok: false }; }
  }
  if (!h.ok && h.started) {
    // 刚把 Ollama 拉起来：它要 5~7 秒才发现 GPU、开端口（实测 1.8s 不够），最多等约 8 秒
    for (let i = 0; i < 4 && !h.ok; i += 1) {
      await new Promise((r) => setTimeout(r, 2000));
      try { h = await health(cfg, true); } catch { /* 还是不通就继续等/降级 */ }
    }
  }
  if (!h.ok || !h.hasModel) {
    ctx?.logger?.debug?.(`[local] 跳过：服务 ${h.ok ? '在线' : '离线'} / 模型 ${h.hasModel ? '有' : '缺'}(${cfg.model})`);
    return cloud(h.ok ? 'model-missing:' + cfg.model : 'ollama-offline');
  }

  let answer;
  try {
    // 记忆/设定也要喂给本地小模型（它答得快，但不能答得"失忆"）
    const recallCtx = recallBlocksOf(ctx?.text);
    const sysBase = String(cfg.systemPrompt || DEFAULT_SYSTEM);
    // 梗库候选：模型自己判断这条场景该不该接梗（不再死梗直答）
    const memes = memeCandidates(root, raw);
    const parts = [sysBase];
    if (recallCtx) parts.push('# 你记得的事（当成你自己的记忆说出来，别像念资料）\n' + recallCtx);
    if (memes.length) {
      parts.push('# 这条消息可能用得上的梗（用不用、怎么用你自己看场景判断；不贴题就别硬塞，宁可不接）\n'
        + memes.map((m) => '· ' + m).join('\n'));
    }
    const sys = parts.join('\n\n');
    // 2026-12-04：训练样本平均带 3.9 轮上文，线上却只发一条 → 分布对不上，
    // 模型当然"答非所问"。这里按同一口径补最近几轮（user 侧带说话人前缀，
    // 和 build-sft-v4.py 生成的训练数据一致）。historyTurns=0 可一键关掉。
    const hist = await buildHistory(root, scope, cfg, raw);
    answer = await chat({
      cfg,
      messages: [
        { role: 'system', content: sys },
        ...hist,
        { role: 'user', content: withSpeaker(raw, ctx) },
      ],
    });
  } catch (e) {
    ctx?.logger?.warn?.(`[local] 推理异常(已忽略): ${e instanceof Error ? e.message : String(e)}`);
    return cloud('chat-throw');
  }
  if (!answer?.ok) return cloud('chat-fail:' + (answer?.error || '?'));

  const reply = sanitizeReply(answer.text, cfg.maxReplyChars || 60);
  if (!reply) return cloud('empty-reply');

  // 人设污染就不采纳，交回云端（准确性 > 省 token）
  if (looksLikePersonaBreach(reply)) {
    ctx?.logger?.info?.(`[local] 丢弃(人设跑偏)：${reply}`);
    return cloud('persona-breach');
  }

  if (await deliver(ctx, reply, `local ${answer.ms}ms`, {
    root, scope, cfg, why: worth.take ? worth.why : 'vision', model: String(cfg.model || ''), ms: answer.ms, text: raw,
  })) {
    try {
      appendLog(root, { by: 'local', why: worth.take ? worth.why : 'vision', model: String(cfg.model || ''), ms: answer.ms, scope, text: raw, reply });
    } catch { /* ignore */ }
    try { lockMark(root, scope, 'local', { why: worth.take ? worth.why : 'vision' }); } catch { /* ignore */ }
    // 她这轮"承诺了自己会出声" ⇒ 让出站那跳必须真发一条语音（否则自相矛盾）
    if (wantsVoice(raw, reply)) {
      const p = writeForceVoice(root, scope);
      ctx?.logger?.info?.(`[local] 本轮承诺会出声 → 强制发语音${p ? '' : '(写标记失败)'}`);
    }
    return;
  }
  return cloud('annihilate-failed');
}

/** 给调试用：暴露当前限流状态 */
export function rateState() {
  return { lastAt: _rl.lastAt, hits: _rl.hits.slice() };
}

/** 给测试/热修用：清空限流状态（真跑时不需要） */
export function resetRate() {
  _rl.lastAt = 0;
  _rl.hits = [];
}
