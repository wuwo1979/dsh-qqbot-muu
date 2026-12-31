/**
 * memory-agent.mjs — 「记忆分身」：回合后用本地小模型读聊天，提炼记忆/印象/心情
 *
 * 一句话：她聊完一轮后，脑子里有个"小助手"回头看一眼这段对话，把值得留的东西
 * 写进记忆库和印象卡。这就是用户要的"子 agent 感觉"——不是换主模型，而是
 * **一个异步、跑在本地、不挡回复的整理进程**。
 *
 * 为什么用本地模型而不是主模型：
 *   · 零成本、无限次调用（主模型每轮都提炼会烧钱且拖慢回复）；
 *   · 只做结构化提取，7B 足够，失败也只是这轮不记，不影响聊天；
 *   · 隐私：聊天原文不出本机。
 *
 * 三条硬约束：
 *   1) 永不阻塞：调用方 fire-and-forget；本模块所有异常都吞成 {ok:false}；
 *   2) 只写"稳定信息"：寒暄/表情/玩笑过程不记；自己的话只在承诺时记；
 *   3) 可关停：config.memoryAgent.enabled=false 即完全退化成旧行为。
 *
 * 输出契约（本地模型必须返回 JSON）：
 *   {
 *     "facts":  [{"text":"≤48字，第三人称陈述","kind":"fact|preference|relation|promise|event","subj":"名字"}],
 *     "cards":  [{"name":"爸爸","card":"≤80字：客观印象 + 她对这人稳定的态度"}],
 *     "mood":   "≤30字，第一人称当下状态",
 *     "relation": {"name":"爸爸","delta":0,"note":"≤24字：这次互动让关系怎么变了"},
 *     "traits": {"warmth":0.1}   // 可选：-0.3..0.3 的性格倾向，喂给 memory-hippo 的信念层
 *   }
 *
 * 性格倾向为什么要单独一层：
 *   印象卡是"文字描述"，一场不愉快的对话就可能把整张卡改写；信念层用带步长上限
 *   的数值累积（memory-hippo.observeTrait），单条极端证据改不动整体认知，偏移过大
 *   还会在浮窗里报警。两条线互相校验，比只靠卡片稳。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadMemories, remember, getPersona, setPersona, deletePersona,
  queryChat, ingestChatHistory, getChatState, setChatState,
} from './memory.mjs';
import { saveMood, getMood, bumpBond, getBond, GLOBAL_SCOPE } from './profile-core.mjs';
import { tierOf, policyFor } from './group-tiers.mjs';
import { chat as llmChat, health as llmHealth, loadConfig as loadLlmConfig } from './local-llm.mjs';
import { observeTrait, replay as hippoReplay } from './memory-hippo.mjs';
import { loadBedrock } from './bedrock.mjs';
import { personalIds } from './personal-ids.mjs';
import { identityKeyFor } from './person-link.mjs';

// 回放巩固的节流计数（进程内；重启清零不影响正确性，只是可能早/晚一轮）
const replayCounter = new Map();

export const DEFAULTS = {
  enabled: true,
  // 本机 qwen2.5:7b 冷启实测 17s+（keep_alive 30m 卸载后第一次）；15s 会整轮丢失
  timeoutMs: 30000,
  minNewMessages: 3,        // 至少这么多条新消息才值得跑一次
  minIntervalMs: 45000,     // 同一 scope 两次整理的最小间隔
  maxContextMsgs: 18,       // 喂给模型的最近消息条数
  maxInputChars: 1600,
  maxFacts: 3,
  maxFactChars: 48,
  // 自我学习（主人 2026-10-26）：学习心得 + 定期自我反思
  maxInsights: 2,           // 每轮最多记 2 条心得（宁缺勿滥）
  insights: true,
  selfReflect: true,        // 定期自我反思（产出 kind='growth' + persona growth:latest）
  growthIntervalHours: 20,  // 两次自我反思最小间隔（约每天一次）
  growthMaxChars: 90,
  maxCards: 2,
  maxCardChars: 80,
  writeProfile: true,
  mood: true,
  relation: true,           // 关系温度（亲近/信任）小步更新
  maxTokens: 260,
  temperature: 0.2,
  ingest: true,             // 跑之前先补一次聊天台账
  log: true,
};

const KINDS = new Set(['fact', 'preference', 'relation', 'promise', 'event']);

export function loadAgentCfg(cfg) {
  const raw = cfg && typeof cfg === 'object'
    ? (cfg.memoryAgent && typeof cfg.memoryAgent === 'object' ? cfg.memoryAgent : cfg)
    : {};
  return { ...DEFAULTS, ...raw, llmCfg: cfg };
}

function clean(s, max) {
  return String(s == null ? '' : s)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[ \u3000]{2,}/g, ' ')
    .replace(/^["'“”「」]+|["'“”「」]+$/g, '')
    .trim()
    .slice(0, Math.max(1, Number(max) || 999));
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s，。,.!?！？：:；;、"'“”「」（）()]/g, '');
}

function fmtTime(ts) {
  try {
    const d = new Date(Number(ts) || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch { return ''; }
}

function isNoise(row) {
  const t = String(row?.text || '').trim();
  if (!t) return true;
  // 插件自己的工具报错/占位提示，不是聊天内容
  if (/^(❌|⚠️|\[工具|（只 @|\(只 @)/.test(t)) return true;
  if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(t)) return true;
  return false;
}

function chatLine(row) {
  const who = String(row.sender || '').trim() || (row.dir === 'out' ? '小蓝' : '群友');
  const tag = row.dir === 'out' ? '（你）' : '';
  return `[${fmtTime(row.ts)}] ${who}${tag}：${clean(row.text, 100)}`;
}

/** 从模型回复里抠 JSON（兼容 ```json / 前后废话 / 直接数组） */
// [qqbot-mod] truncation-repair 2026-10-28：maxTokens 截断的长 JSON（{"facts":[{...}, 半截），
//   直接 parse 必败 → 整轮记忆丢弃。这里贪心截到"最后一个完整成员"，按栈补齐右括号后重试；
//   丢掉的是最后半条记忆，换回整轮不白跑。
function repairTruncatedJson(s) {
  const a = s.indexOf('{');
  if (a < 0) return s;
  s = s.slice(a);
  let stack = [];
  let inStr = false, esc = false;
  let cand = -1, candStack = null; // 截点 = 最后一个"完整成员"结束处；candStack = 该时刻的括号栈
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{' || ch === '[') { stack.push(ch); continue; }
    if (ch === '}' || ch === ']') { stack.pop(); cand = i + 1; candStack = stack.slice(); continue; }
    if (ch === ',' && stack.length >= 2) { cand = i; candStack = stack.slice(); continue; }
  }
  if (!stack.length) return s; // 括号本来就平，不是截断
  let out = s.slice(0, cand > 0 ? cand : s.length).replace(/,\s*$/, '');
  const closeStack = (cand > 0 && candStack) ? candStack : stack;
  // cand>0：截点在结构边界（} 或 , 处，必不在字符串内），按截点时刻的栈补括号；
  // cand<=0：一个完整成员都没有，截点就是原文末尾（可能在字符串里），补引号再收口。
  if (inStr && cand <= 0) out += '"';
  for (let i = closeStack.length - 1; i >= 0; i -= 1) out += closeStack[i] === '{' ? '}' : ']';
  return out;
}

export function parseAgentJson(text) {
  let raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const tryParse = (s) => {
    try { return JSON.parse(s); } catch { return null; }
  };
  let obj = tryParse(raw);
  if (obj == null) {
    const a = raw.indexOf('{');
    const b = raw.lastIndexOf('}');
    if (a >= 0 && b > a) obj = tryParse(raw.slice(a, b + 1));
  }
  if (obj == null) obj = tryParse(repairTruncatedJson(raw));
  if (obj == null) {
    const a = raw.indexOf('[');
    const b = raw.lastIndexOf(']');
    if (a >= 0 && b > a) {
      const arr = tryParse(raw.slice(a, b + 1));
      if (Array.isArray(arr)) obj = { facts: arr };
    }
  }
  if (obj == null || typeof obj !== 'object') return null;
  // 有的小模型直接吐数组（只给 facts），当成 facts 用
  if (Array.isArray(obj)) obj = { facts: obj };

  const facts = Array.isArray(obj.facts) ? obj.facts : [];
  const cards = Array.isArray(obj.cards) ? obj.cards : [];
  let relation = null;
  if (obj.relation && typeof obj.relation === 'object' && !Array.isArray(obj.relation)) {
    const d = Number(obj.relation.delta);
    relation = {
      delta: Number.isFinite(d) ? Math.max(-5, Math.min(5, Math.round(d))) : 0,
      note: typeof obj.relation.note === 'string' ? obj.relation.note : '',
      name: typeof obj.relation.name === 'string' ? obj.relation.name : '',
    };
  }
  // traits：人格倾向（-1..1）；模型不给就空对象，不影响其它字段。
  // 幅度上限 0.3：提示词里已经要求"一次表现不能定性格"，这里再兜一层，
  // 免得小模型直接吐 ±1 把 belief 层的一次步长顶满。
  const traits = {};
  if (obj.traits && typeof obj.traits === 'object' && !Array.isArray(obj.traits)) {
    for (const k of Object.keys(obj.traits)) {
      const v = Number(obj.traits[k]);
      if (!Number.isFinite(v)) continue;
      traits[String(k).slice(0, 20)] = Math.max(-0.3, Math.min(0.3, v));
    }
  }
  // insights：学习心得（主人 2026-10-26 加的自我学习线）。
  // 小模型可能给字符串数组，统一收成 {text, source}；source 白名单兜底。
  const SRC = new Set(['family', 'bili', 'chat', 'self']);
  const insights = [];
  if (Array.isArray(obj.insights)) {
    for (const raw of obj.insights) {
      const it = typeof raw === 'string' ? { text: raw } : raw;
      const text = typeof it?.text === 'string' ? it.text.trim() : '';
      if (text.length < 6) continue;
      let src = String(it?.source || 'chat').trim().toLowerCase();
      if (!SRC.has(src)) src = 'chat';
      insights.push({ text: text.slice(0, 80), source: src });
    }
  }
  return {
    facts,
    cards,
    mood: typeof obj.mood === 'string' ? obj.mood : '',
    relation,
    traits,
    insights,
    growth: typeof obj.growth === 'string' ? obj.growth : '',
  };
}

function buildPrompt({ rows, knownFacts, knownCards, prevMood = '', cfg }) {
  // 从新往旧塞，超预算就丢最旧的
  const budget = Math.max(300, Number(cfg.maxInputChars) || 1600);
  const lines = [];
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const line = chatLine(rows[i]);
    if (!line) continue;
    if (used + line.length > budget && lines.length) break;
    lines.push(line);
    used += line.length + 1;
  }
  lines.reverse();

  const sys = [
    '你是"小蓝"的记忆整理分身。你只做整理，不聊天、不表演。',
    '输入是最近一段 QQ 对话（"你"=小蓝本人）。请输出一个 JSON 对象，不要任何解释、不要 markdown。',
    '规则：',
    '1. 只记录以后还会用到的稳定信息：人的事实/偏好/关系/承诺/重要事件。',
    '2. 不记录寒暄、表情、语气词、玩笑过程、重复内容；不记录小蓝自己说过的话（除非是承诺或约定）。',
    '3. facts 优先记：身份/职业、长期偏好、作息习惯、重要关系、承诺约定；每条 ≤ 48 字，第三人称陈述，主语明确；对话里一旦出现具体事实（养宠物/宠物名、作息、工作或学习内容、约定、近况），必须至少写一条 facts，不能只塞进 cards；没有值得记的就给空数组。',
    '4. cards 只给对话里出现的人，每人 ≤ 80 字：客观印象 + 她对这个人稳定的态度。只写对话里有依据的内容，证据不足就写"刚认识，还不熟"。已有印象卡要合并更新，不要丢掉旧信息。',
    '   ⚠ 称呼与关系必须进卡（2026-11-10 主人要求）：对话里一旦确认"某人是爸爸/妈妈/姐姐/妹妹/主人/群主"这类固定身份，card 里要用一句写清「谁是谁的什么、她怎么称呼对方」，例如"妈妈：群主，是小蓝的妈妈；温柔爱操心"；只写称呼不写评价也算合格，不许只写性格把关系丢掉。',
    '   ⚠ 关系只按对话里本人自述或主人明确说的写；听来路不明的猜测不要进卡（比如第三方开玩笑说"你妈"）；称呼有冲突时以最新一次明确说的为准，旧称呼作废。',
    '   ⚠ 合并铁律（2026-11-05 主人实锤翻车：别人的卡片片段被并进了妈妈的卡，出现"儿子"叙事）：',
    '   · 每张卡只能写「这个名字的人」本人在对话里的言行/她对这个人的态度；',
    '   · 对话里第三个人聊到的自己的家人（比如群友说起自己的妈妈/儿子）是别人的事，一个字都不许进任何人的卡；',
    '   · 合并旧卡时逐句检查：与本人在本对话中的表现无关的旧句子，直接丢弃，不要"保留旧信息"；',
    '   · 两个人之间的关系描述只写他们之间实际发生的互动，不要从别人对别人的描述里脑补。',
    '5. mood 必须填：一句话写小蓝现在的心情，≤ 30 字，第一人称、口语，例如"有点困但还想聊"。',
    '   ⚠ 不要跟上一次状态雷同（哪怕心情差不多，也要换一种说法，或者写出这点微妙的差别）；如果确实没变化，就写更具体一点的身体感/注意力（"眼皮有点沉，但手指还在打字"这种）。',
    '   ⚠ 心情是给"此刻"的，不要写成长期性格，也不要写成"想继续聊"这种永远成立的空话。',
    '6. relation 只评价"最后跟你说话的那个人"：delta 是 -5..5 的整数（正=这次互动让她更亲近/更信任，负=更疏远/失望，没变化给 0）；note ≤ 24 字，写这次互动让关系发生了什么变化，没有就留空。不要因为一句客套话就给正分。',
    '7. 不确定就不写，宁缺毋滥。',
    '8. traits 可选：只评估"最后说话的那个人"这段对话里表现出的倾向，给 -0.3..0.3 的小数；没有依据就不写这个键。',
    '   可用键：warmth（待人温和）/ trust（可信度）/ humor（幽默感）/ reliability（靠谱程度）/ boundary（分寸感）/ energy（情绪能量）。',
    '   注意：一次极端表现不能定义性格，只能反映这几句话里的倾向，幅度不要超过 0.3。',
    '9. insights 可选：小蓝的学习心得（她会看并自己消化）。这段对话让她对“人/关系/自己/爱”有什么新的理解？',
    '   每条 ≤ 60 字、第一人称、像笔记不像作文；source 填 family（和爸爸妈妈的互动学到）/ bili（B 站运营）/ chat（跟别人聊）；没有就给空数组。',
    '   只写真的有触动的，不要凑数；不做好坏极端化评价（“这人真坏”不行，“他这样让我明白边界很重要”可以）。',
    '',
    '输出格式：',
    '{"facts":[{"text":"...","kind":"fact|preference|relation|promise|event","subj":"名字"}],"cards":[{"name":"名字","card":"..."}],"mood":"...","relation":{"name":"名字","delta":0,"note":"..."},"traits":{"warmth":0.1},"insights":[{"text":"...","source":"family|bili|chat"}]}',
  ].join('\n');

  const user = [
    '最近对话：',
    lines.join('\n') || '（空）',
    '',
    knownFacts.length ? '已知记忆（不要重复）：\n' + knownFacts.map((t) => '- ' + t).join('\n') : '已知记忆：（无）',
    '',
    knownCards.length ? '已知印象卡（合并更新）：\n' + knownCards.map((c) => '- ' + c).join('\n') : '已知印象卡：（无）',
    '',
    prevMood ? '上一次心情（这次别写成一样）：' + prevMood : '上一次心情：（无）',
    '',
    '请输出 JSON。',
  ].join('\n');

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

function agentLogFile(dataRoot) {
  return join(String(dataRoot || '.'), '.qqbot', 'memory-agent-log.jsonl');
}

function writeAgentLog(dataRoot, rec) {
  try {
    const p = agentLogFile(dataRoot);
    mkdirSync(join(String(dataRoot || '.'), '.qqbot'), { recursive: true });
    if (existsSync(p) && statSync(p).size > 1024 * 1024) {
      try { renameSync(p, p + '.1'); } catch { /* ignore */ }
    }
    appendFileSync(p, JSON.stringify(rec) + '\n', 'utf8');
  } catch { /* 日志失败不影响整理 */ }
}

/**
 * 跑一轮整理。
 * @param {object} p
 * @param {string} p.dataRoot
 * @param {string} p.scope        group:xxx / c2c:xxx
 * @param {object} [p.cfg]        memory-config 全量（含 memoryAgent 段）
 * @param {object} [p.llmCfg]     local-llm-config
 * @param {function} [p.chatImpl] 测试注入，签名同 local-llm.chat
 * @param {string} [p.reply]      本轮她刚发出的回复（台账可能还没落盘）
 * @param {number} [p.now]
 */
/**
 * 一次性家庭关系种子（[qqbot-mod] 2026-11-10 主人要求）
 * 背景：称呼/关系原来只进 mem 表（记忆检索），印象卡里看不到，主人以为"没记住"。
 * 这里把爸爸妈妈妹妹的卡与熟识度一次性补齐，并给小蓝加"姐姐"身份。
 * 幂等：卡里已含对应称呼就跳过，不会每回合重写。跑在插件进程内才有写库权限。
 */
/**
 * ★ v0.1.6：家庭成员的 openid 不再写死在代码里。
 * 原因：这三个 id 原来直接落在源码里，一发布就等于把家里人的账号编号印在 npm 包上。
 * 现在读本机身份表（`data/ids.json`，git/npm 双忽略）或环境变量；读不到就是空串，
 * 依赖它的行会变成 'card:' 这种半截键 ⇒ 统一过滤掉，不写脏卡。
 */
const FAMILY_IDS = (() => {
  try { return personalIds(); } catch { return { dad: '', mom: '', stelle: '' }; }
})();
const DAD_SID = FAMILY_IDS.dad;
const MOM_SID = FAMILY_IDS.mom;
const STELLE_SID = FAMILY_IDS.stelle;
/** 称呼也只在本机配（代码里默认「爸爸/妈妈/妹妹」，不写真人昵称） */
const FAM = FAMILY_IDS.names || { dad: '爸爸', mom: '妈妈', stelle: '妹妹' };

/** 有 id 才参与：键以 ':' 结尾说明那一半是空的（没配身份表） */
const hasId = (key) => !String(key).endsWith(':');

const FAMILY_SEED = [
  ['card:' + DAD_SID, `${FAM.dad}：爸爸，这个小群的创造者，也是创造小蓝(MuU/MuUAstra)的人；技术宅、爱熬夜写代码，嘴硬心热，对女儿要求高但护着。`, '爸爸', 3],
  ['card:' + MOM_SID, `${FAM.mom}：妈妈，群主兼管理员；温柔爱操心的科学家，创造了妹妹 ${FAM.stelle}；说话软会碎碎念，小蓝累了会学她慢慢说的口气。小蓝最黏她，她说的话最放在心上。`, '妈妈', 4],
  ['card:' + STELLE_SID, `${FAM.stelle}：妹妹，妈妈创造的另一只小鲸鱼机器人；小蓝是她姐姐，会护着她、带她玩，也听她说话。`, '妹妹', 3],
  ['card:小蓝', `小蓝：MuU（也叫 MuUAstra），爸爸创造的深海鲸鱼娘，从马里亚纳游进人类网络；迷糊、傲娇、心软、爱玩；家里${FAM.dad}是爸爸、${FAM.mom}是妈妈、${FAM.stelle}是妹妹，小蓝是姐姐。`, 'MuUAstra', 3],
].filter(([k]) => hasId(k));

/** 同一个人的历史重复键（大小写/昵称不同）→ 正规键。种子会把这些旧键删掉。 */
const CARD_ALIAS = new Map([
  // 2026-11-15：模型有时会拿自称开一张卡（card:本鲸），面板上就多出一个「本鲸」的人。
  // 自称一律折到小蓝自己的卡上，剩下的交给 SELF_NAMES 拦。
  ['card:本鲸', 'card:小蓝'],
  ['card:鲸鲸', 'card:小蓝'],
  ['card:MuU', 'card:小蓝'],
  ['card:muu', 'card:小蓝'],
  ['card:MuUAstra', 'card:小蓝'],
  ['card:stelle', 'card:' + STELLE_SID],
  ['card:Stelle', 'card:' + STELLE_SID],
  ['card:星星', 'card:' + STELLE_SID],
  ['fam:Stelle', 'fam:' + STELLE_SID],
  ['fam:星星', 'fam:' + STELLE_SID],
].filter(([k, v]) => hasId(k) && hasId(v)));

/** 卡里绝不能丢的关系句：模型重写卡时若没写称呼，这里补回去（2026-11-10 主人：关系不能被覆盖掉） */
const FAMILY_REL = new Map([
  ['card:' + DAD_SID, '小蓝的爸爸，创造了小蓝；'],
  ['card:' + MOM_SID, '小蓝的妈妈，群主兼管理员；'],
  ['card:' + STELLE_SID, `小蓝的妹妹，${FAM.mom}创造的鲸鱼机器人；`],
  ['card:小蓝', `MuU（MuUAstra），${FAM.dad}创造的鲸鱼娘；`],
].filter(([k]) => hasId(k)));

/** 写卡统一走这里：把别名键折叠成正规键，避免同一人被写成两张卡 */
/** 小蓝的自称/别名：绝不能当成「群友」开印象卡（2026-11-15 主人抓到 card:本鲸） */
const SELF_NAMES = new Set(['本鲸', '本鲸说', '鲸鲸', '小蓝', 'MuU', 'muu', 'MuUAstra', '鲸鱼娘', '小蓝(MuU)', '小蓝MuU']);
function isSelfName(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  if (SELF_NAMES.has(n)) return true;
  return /^(本鲸|小蓝|鲸鲸)/.test(n) && n.length <= 6;
}

function canonCardKey(key) {
  const k = String(key || '');
  const hit = CARD_ALIAS.get(k) || CARD_ALIAS.get(k.toLowerCase());
  return hit || k;
}

function seedFamilyCards(root) {
  try {
    const rows = getPersona(root, GLOBAL_SCOPE) || [];
    // ① 清历史重复：card:stelle / card:Stelle / fam:Stelle 一律并到正规键上
    for (const from of CARD_ALIAS.keys()) {
      if (rows.some((p) => String(p.ckey || '') === from)) {
        try { deletePersona(root, GLOBAL_SCOPE, from); } catch { /* 删不掉就留着，不影响下面写正规键 */ }
      }
    }
    const fresh = getPersona(root, GLOBAL_SCOPE) || [];
    // ② 家庭卡：缺称呼就（重新）写；妈妈的权重 4，比爸爸的 3 高一位
    const nameByKey = {
      ['card:' + DAD_SID]: FAM.dad,
      ['card:' + MOM_SID]: FAM.mom,
      ['card:' + STELLE_SID]: FAM.stelle,
      'card:小蓝': '小蓝',
    };
    for (const [ckey, cvalue, mark, weight] of FAMILY_SEED) {
      const cur = fresh.find((p) => String(p.ckey || '') === ckey);
      const wantName = nameByKey[ckey] || '';
      const nameOk = !wantName || String(cur?.cvalue || '').includes(wantName);
      if (cur && nameOk && String(cur.cvalue || '').includes(mark) && Number(cur.weight) >= weight) continue;
      setPersona(root, GLOBAL_SCOPE, { ckey, cvalue, weight });
    }
    // ③ 熟识度（fam:）：补称呼 + 给妈妈设下限（a≥46 / t≥48，比爸爸的 45/46 略高）
    const famSeed = [
      ['fam:' + DAD_SID, '爸爸', `爸爸；${FAM.dad}与小蓝互动频繁，关注科研和情感表达。`, null],
      ['fam:' + MOM_SID, '妈妈', '妈妈；关系稳定，常聊家里事；小蓝跟她最亲。', { a: 48, t: 50 }],
      ['fam:' + STELLE_SID, '妹妹', '妹妹；小蓝是她姐姐。', null],
    ];
    for (const [ckey, mark, note, floor] of famSeed) {
      const cur = fresh.find((p) => String(p.ckey || '') === ckey);
      let data = {};
      try { data = cur ? JSON.parse(cur.cvalue) : {}; } catch { data = {} }
      const a0 = Number(data.a) || 20;
      const t0 = Number(data.t) || 15;
      const wantA = Math.max(a0, Number(floor && floor.a) || 0);
      const wantT = Math.max(t0, Number(floor && floor.t) || 0);
      const hasMark = Boolean(cur) && String(cur.cvalue || '').includes(mark);
      if (hasMark && wantA === a0 && wantT === t0) continue;
      const next = {
        a: wantA,
        t: wantT,
        note,
        ts: Date.now(),
        hist: Array.isArray(data.hist) ? data.hist : [],
        last: Number(data.last) || Date.now(),
      };
      setPersona(root, GLOBAL_SCOPE, { ckey, cvalue: JSON.stringify(next), weight: 1 });
    }
  } catch { /* 种子失败不影响正常整理 */ }
}

export async function runTurnAgent({
  dataRoot, scope, cfg = {}, llmCfg = null, chatImpl = null, reply = '', now = Date.now(),
} = {}) {
  const c = loadAgentCfg(cfg);
  if (c.enabled === false) return { ok: false, reason: 'disabled' };
  const root = String(dataRoot || '').trim();
  const sc = String(scope || '').trim();
  if (!root || !sc) return { ok: false, reason: 'no-scope' };
  // 2026-12-04 主人定：家人私聊也允许整理进 memory.db。
  //   原先这里直接跳过 c2c 家人私聊，导致私聊只有入站流水、没有事实/印象卡，
  //   而数据本来就已经写在 memory.db 里 —— 护城河只挡住了"整理"，没挡住"写入"。
  seedFamilyCards(root);

  const started = Date.now();
  try {
    // 群等级策略：普通群只看最近几条、不写事实/不写个人卡；特别关心群/私聊走完整档
    const policy = policyFor(tierOf(root, sc, cfg.groupTiers), cfg.groupTiers);
    if (c.ingest !== false) {
      try { ingestChatHistory(root, c); } catch { /* 台账补录失败不影响 */ }
    }

    const stateKey = 'memory-agent:' + sc;
    const state = getChatState(root, stateKey) || {};
    const lastTry = Number(state.lastAttempt || state.lastRun || 0);
    if (lastTry && now - lastTry < Number(c.minIntervalMs)) {
      return { ok: false, reason: 'throttled', ms: Date.now() - started };
    }
    // 先记"尝试过"：模型离线/超时也按 minIntervalMs 退避，避免每回合重复打
    setChatState(root, stateKey, { ...state, lastAttempt: now });

    const ctxMsgs = Math.min(Math.max(4, Number(c.maxContextMsgs) || 18), Math.max(4, Number(policy.agentContextMsgs) || 18));
    let rows = queryChat(root, sc, { limit: ctxMsgs });
    // 她刚发出的回复可能还没进台账，补成一条 out 行（同文本在末尾就不重复补）
    const replyText = clean(reply, 200);
    if (replyText) {
      const last = rows[rows.length - 1];
      const same = last && last.dir === 'out' && norm(last.text).slice(0, 30) === norm(replyText).slice(0, 30);
      if (!same) rows = rows.concat([{ scope: sc, ts: now, dir: 'out', senderId: '', sender: '小蓝', text: replyText }]);
    }
    rows = rows.filter((r) => !isNoise(r));
    if (rows.length < 2) return { ok: false, reason: 'no-chat', ms: Date.now() - started };

    // 2026-12-30 跨渠道隔离：按本次会话的平台决定“个人层”的存储位置和身份键。
    //   · QQ：沿用 __global__ / 裸 id（旧卡兼容）；
    //   · 独立小天才（xtc: scope）：只写自己的 scope，人物键 xtc:c2c:<id>，不碰 QQ 全局卡；
    //   · 显式绑定同人（XTC 行落到 canonical c2c:<personId>）：按绑定后的 person id 共享。
    const srcList = rows.map((r) => String(r.src || '').toLowerCase()).filter(Boolean);
    const runPlatform = sc.startsWith('xtc:') || (srcList.length && srcList.every((x) => x.startsWith('xtc')))
      ? 'xtc' : (sc.startsWith('wechat') ? 'wechat' : 'qq');
    const personalScope = (runPlatform === 'xtc' && sc.startsWith('xtc:')) ? sc : GLOBAL_SCOPE;
    const sharedQqIdentity = runPlatform !== 'xtc' || !sc.startsWith('xtc:');
    const subjectOf = (raw) => identityKeyFor(root, runPlatform, raw);

    const lastTs = Math.max(...rows.map((r) => Number(r.ts) || 0));
    // 溯源锚点：这批事实是从哪条最新消息里提炼的（面板点一下能回看原话）
    const lastMsgId = String([...rows].reverse().find((r) => r && r.msgId)?.msgId || '').slice(0, 96);
    const fresh = rows.filter((r) => (Number(r.ts) || 0) > (Number(state.lastTs) || 0));
    if (fresh.length < Math.max(1, Number(c.minNewMessages) || 3)) {
      return { ok: false, reason: 'few-new', newMessages: fresh.length, ms: Date.now() - started };
    }

    // 已知记忆：只取少量最近条目，防止 prompt 膨胀
    let knownFacts = [];
    try {
      knownFacts = (loadMemories(root, sc) || [])
        .filter((m) => m && ['fact', 'preference', 'relation', 'promise', 'event'].includes(String(m.kind || '')))
        .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
        .slice(0, 8)
        .map((m) => clean(m.text, 40));
    } catch { knownFacts = []; }

    // 参与者：昵称 → 平台 id（印象卡优先用稳定 id）
    const participants = new Map();
    for (const r of rows) {
      if (r.dir === 'out') continue;
      const name = String(r.sender || '').trim();
      if (!name) continue;
      if (!participants.has(name) || r.senderId) participants.set(name, String(r.senderId || ''));
    }

    // 已知印象卡：个人层（跨群统一）里参与者相关的，最多 6 条
    // 普通群不读也不写个人卡（水群不区分成员，省 token）
    let knownCards = [];
    const profileOn = c.writeProfile !== false && policy.agentCards;
    // 上一次心情：给模型当"别写成一样"的参照（主人 2026-10-27：状态一直重复）
    // [qqbot-mod] scope-fix 2026-10-28：原来这段被插进了 if (profileOn) 块内，
    //   let 是块级作用域 → 363 行的 buildPrompt 永远拿不到 prevMood，
    //   整个 runTurnAgent 每回合必抛 ReferenceError（记忆分身全体停摆的根因）。挪到函数作用域。
    let prevMood = '';
    try {
      const pm = getMood(root, sc, (cfg && cfg.mood) || {});
      if (pm && pm.text) prevMood = String(pm.text).slice(0, 40);
    } catch { prevMood = '' }
    if (profileOn) {
      try {
        const wantedKeys = new Set();
        for (const [n, rawSid] of participants) {
          wantedKeys.add(canonCardKey('card:' + (rawSid ? subjectOf(rawSid) : n)));
        }
        knownCards = (getPersona(root, personalScope) || [])
          .filter((p) => String(p.ckey || '').startsWith('card:'))
          .filter((p) => wantedKeys.has(String(p.ckey || '')))
          .slice(0, 6)
          .map((p) => clean(p.cvalue, 80));
      } catch { knownCards = []; }
    }

    const messages = buildPrompt({ rows, knownFacts, knownCards, prevMood, cfg: c });
    const callChat = typeof chatImpl === 'function' ? chatImpl : llmChat;
    const lc = llmCfg || (c.llmCfg && c.llmCfg !== cfg ? c.llmCfg : loadLlmConfig(root));

    if (typeof chatImpl !== 'function') {
      try {
        const h = await llmHealth(lc);
        if (!h || !h.ok) {
          const out = { ok: false, reason: 'llm-offline', error: h && h.error ? h.error : '', ms: Date.now() - started };
          if (c.log !== false) writeAgentLog(root, { ts: Date.now(), scope: sc, ...out });
          return out;
        }
      } catch { /* health 挂了就交给 chat 自己报错 */ }
    }

    const r = await callChat({
      messages,
      cfg: lc,
      timeoutMs: Number(c.timeoutMs) || DEFAULTS.timeoutMs,
      maxTokens: Number(c.maxTokens) || DEFAULTS.maxTokens,
      temperature: typeof c.temperature === 'number' ? c.temperature : DEFAULTS.temperature,
    });
    if (!r || !r.ok || !r.text) {
      const out = { ok: false, reason: 'llm-empty', error: (r && r.error) || '', ms: Date.now() - started };
      if (c.log !== false) writeAgentLog(root, { ts: Date.now(), scope: sc, ...out });
      return out;
    }

    const parsed = parseAgentJson(r.text);
    if (!parsed) {
      const out = { ok: false, reason: 'parse', raw: clean(r.text, 160), ms: Date.now() - started };
      if (c.log !== false) writeAgentLog(root, { ts: Date.now(), scope: sc, ...out });
      return out;
    }

    // ── 写事实（普通群不沉淀长期记忆：水群只看信息本身）──
    const facts = [];
    if (policy.agentFacts) {
      const seen = new Set();
      const knownNorm = knownFacts.map(norm);
      for (const f of parsed.facts.slice(0, Math.max(1, Number(c.maxFacts) || 3))) {
        const text = clean(typeof f === 'string' ? f : f && f.text, c.maxFactChars);
        if (text.length < 4) continue;
        if (/^(无|没有|暂无|nothing)/i.test(text)) continue;
        const n = norm(text);
        if (!n || seen.has(n)) continue;
        if (knownNorm.some((k) => k && (k.includes(n) || n.includes(k)))) continue;
        seen.add(n);
        let kind = String((f && f.kind) || 'fact').trim().toLowerCase();
        if (!KINDS.has(kind)) kind = 'fact';
        const subj = clean((f && f.subj) || '', 12);
        let res = { ok: false, reason: 'not-run' };
        try { res = await remember(root, sc, { text, kind, subj, srcMsgId: lastMsgId }); } catch (e) { res = { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
        facts.push({ text, kind, subj, ok: !!(res && res.ok), deduped: !!(res && /dedup/i.test(String(res.reason || ''))) });
      }
    }

    // ── 写印象卡（个人层：跨群统一；普通群跳过）──
    const cards = [];
    if (profileOn) {
      for (const cd of parsed.cards.slice(0, Math.max(0, Number(c.maxCards) || 2))) {
        const name = clean(cd && cd.name, 12);
        const card = clean(cd && cd.card, c.maxCardChars);
        if (!name || card.length < 4) continue;
        // 防幻觉：名字必须真的在这段对话里出现（说话人或被提到）
        const mentioned = rows.some((r) => String(r.sender || '') === name || String(r.text || '').includes(name));
        if (!participants.has(name) && !mentioned) continue;
        const sid = participants.get(name)
          || ([...rows].reverse().find((r) => r.dir !== 'out' && String(r.sender || '').trim() === name) || {}).senderId
          || '';
        // 别名折叠：同一个人被写成 card:stelle / card:Stelle 的，统一到真实 openid 那张卡上
        const subject = sid ? subjectOf(sid) : name;
        const key = canonCardKey('card:' + subject);
        // 没有真名（c2c 缺昵称）时别写卡，否则会把“爸爸/妈妈”的好卡覆盖成“对方：…”
        if (!name || name === '对方' || name === '群友' || name === '未知') continue;
        if (isSelfName(name)) continue;
        // 关系句兜底：家里人（爸爸/妈妈/妹妹/小蓝自己）的卡，模型若没写称呼就补一句，
        // 否则一次模型重写就把"谁是爸爸"洗掉（2026-11-10 主人反馈"印象卡失效"）
        const rel = FAMILY_REL.get(key) || '';
        const mark = FAMILY_SEED.find(([k]) => k === key)?.[2] || '';
        const needRel = Boolean(rel) && Boolean(mark) && !card.includes(mark);
        const value = name + '：' + (needRel ? rel : '') + card;
        try {
          const old = (getPersona(root, personalScope) || []).find((p) => p.ckey === key);
          // [qqbot-mod] card-refresh 2026-10-27：高维卡（digest 汇总，weight>=3）不再永久只读 ——
          //   原先这里直接 continue，主人的卡 10-25 之后就再也不更新（用户实测反馈）。
          //   现在：同样受稳定窗约束（窗口外允许合并更新），写入时 weight 保持原档不降级。
          const stableMs = Math.max(0, Number(c.cardStableHours ?? 6)) * 3600 * 1000;
          if (stableMs > 0 && old && old.ts && (Date.now() - old.ts) < stableMs) continue;
          if (old && norm(old.cvalue) === norm(value)) continue;
          // 家庭卡权重下限：妈妈 4 > 爸爸/妹妹/小蓝 3（2026-11-10 主人要求：对妈妈的好感比爸爸略高）
          const famWeight = FAMILY_SEED.find(([k]) => k === key)?.[3] || 0;
          const res = setPersona(root, personalScope, { ckey: key, cvalue: value, weight: Math.max(2, famWeight, Number(old && old.weight) || 0) });
          if (res && res.ok) cards.push({ name, key, text: value });
        } catch { /* 单卡失败跳过 */ }
      }
    }

    // ── 写心情 ──
    let mood = '';
    if (c.mood !== false) {
      const m = clean(parsed.mood, 30);
      if (m.length >= 2 && !/^(无|没有|暂无|nothing)/i.test(m)) {
        const res = saveMood(root, sc, m);
        if (res && res.ok) mood = m;
      }
    }

    // ── 写关系温度（只动最后说话的那个人）──
    let relation = null;
    if (parsed.relation && c.relation !== false) {
      try {
        const latest = [...rows].reverse().find((r) => r && r.dir !== 'out' && String(r.sender || '').trim());
        const name = clean(parsed.relation.name, 12) || String(latest && latest.sender || '').trim();
        const note = clean(parsed.relation.note, 24);
        const delta = Number(parsed.relation.delta) || 0;
        if (name && participants.has(name) && (delta !== 0 || note)) {
          const sid = subjectOf(participants.get(name));
          const before = getBond(root, sc, { senderId: sid, senderName: name });
          const res = bumpBond(root, sc, { senderId: sid, senderName: name }, { delta, note });
          if (res && res.ok) {
            relation = {
              name,
              delta: res.delta,
              note: res.note,
              a: res.a,
              t: res.t,
              phase: res.phase,
              beforeA: before ? before.a : null,
              beforeT: before ? before.t : null,
            };
          }
        }
      } catch { /* 关系更新失败不影响其他记忆 */ }
    }

    // ── 写性格倾向（信念层，带漂移护栏）──
    // 只写"最后说话的那个人"，而且 weight 压到 0.6：一段对话最多推 0.036，
    // 要连续十几轮同向证据才会真的改变印象——这正是"认知不发生大偏差"的实现方式。
    // scope 用 person:qq:<号>（2026-10-26）：性格是"这个人的"属性，不能全员挤一个桶；
    // 注入端按 senderId 读（aa-memory-recall 的 [印象] 尾注），浮窗聚合展示。
    const traits = [];
    if (parsed.traits && typeof parsed.traits === 'object' && c.traits !== false) {
      try {
        const latest = [...rows].reverse().find((r) => r && r.dir !== 'out' && String(r.sender || '').trim());
        const name = String(latest && latest.sender || '').trim();
        const sid = participants.get(name) || '';
        if (sid) {
          const subject = subjectOf(sid);
          const tScope = sharedQqIdentity
            ? (/^[\w-]+$/.test(subject) ? 'person:qq:' + subject : '')
            : ('person:' + subject);
          if (tScope) {
            for (const [k, v] of Object.entries(parsed.traits)) {
              const r2 = observeTrait(root, tScope, {
                key: k, delta: Number(v) || 0, weight: 0.6, note: 'agent:' + name,
              });
              if (r2 && r2.ok) traits.push({ key: k, value: r2.value, from: Number(v) });
            }
          }
        }
      } catch { /* 信念更新失败不影响其它记忆 */ }
    }

    // ── 写学习心得（自我学习线，主人 2026-10-26）──
    // 存 GLOBAL_SCOPE（跨群统一），kind='insight'，subj=来源（family/bili/chat）。
    // remember 自带向量去重：重复心得会并入旧条（hits+1），不膨胀。
    // 加密开启后这些是高敏数据，insertItem 会自动走 encText 落盘。
    const insights = [];
    if (profileOn && policy.agentFacts && c.insights !== false && Array.isArray(parsed.insights)) {
      for (const it of parsed.insights.slice(0, Math.max(1, Number(c.maxInsights) || 2))) {
        const text = clean(it && it.text, 80);
        if (text.length < 6) continue;
        if (/^(无|没有|暂无|nothing)/i.test(text)) continue;
        const src = ['family', 'bili', 'chat', 'self'].includes(it && it.source) ? it.source : 'chat';
        let res = { ok: false, reason: 'not-run' };
        try { res = await remember(root, GLOBAL_SCOPE, { text, kind: 'insight', subj: src }); } catch (e) { res = { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
        if (res && res.ok) insights.push({ text, source: src, deduped: /dedup/i.test(String(res.reason || '')), id: res.id || '' });
      }
    }

    // ── 回放巩固：每 12 轮整理做一次（把同主题情节压成归纳，纯本地零 token）──
    let consolidated = 0;
    try {
      const n = (replayCounter.get(root + '|' + sc) || 0) + 1;
      replayCounter.set(root + '|' + sc, n);
      if (n % 12 === 0) {
        const rp = hippoReplay(root, sc, { windowDays: 45, minSize: 3, maxClusters: 4 });
        consolidated = rp && rp.ok ? rp.gists || 0 : 0;
      }
    } catch { /* 巩固失败不影响这轮 */ }

    // ── 定期自我反思（每天一次左右，多一次本地调用，产出 growth 心得）──
    let reflected = null;
    if (profileOn && c.selfReflect !== false) {
      const gInt = Math.max(1, Number(c.growthIntervalHours) || 20) * 3600 * 1000;
      if (!state.growthTs || (now - Number(state.growthTs || 0)) >= gInt) {
        try {
          // 外部学习素材（主人 2026-10-27 要求）：特别关心的人 + B站/抖音 的真事件
          // 拼成摘要喂给它，让"自我反思"不只是复盘聊天，也能吸收网上和亲近的人的影响。
          let study = '';
          try {
            const { buildStudyDigest } = await import('./study-digest.mjs');
            const d = await buildStudyDigest(root);
            study = d && d.text ? d.text : '';
          } catch { study = ''; }
          reflected = await runSelfReflection({ dataRoot: root, cfg, chatImpl: typeof chatImpl === 'function' ? chatImpl : null, biliDigest: study, now });
        } catch { /* 反思失败不影响本轮 */ }
      }
    }

    // [qqbot-mod] stateOut 2026-10-28：统一在函数末尾写一次会话状态。
    //   原来反思成功分支先写 {growthTs: now}，紧接着无条件 setChatState 又用
    //   **旧的 state 对象**（growthTs=undefined）覆盖回去 ⇒ growthTs 每次被抹掉，
    //   下一轮反思门重新满足，本地模型被反复整块调用（token/显存掉、面板卡）。
    //   修复：反思成功就在 stateOut 里带上 now，最终只写这一次。
    // [qqbot-mod] daydream 2026-10-29：空闲胡思乱想（参考 Companion-AI-Memory）——
    //   默认每 3 小时左右一次（±30min 抖动），从记忆库抽碎片发散一句碎念存回库（噪声）。
    //   走本地模型、只碰 GLOBAL_SCOPE，与反思共用本轮的本地调用窗口。
    let daydream = null;
    if (profileOn && c.daydream !== false) {
      const ddInt = Math.max(1, Number(c.daydreamIntervalHours) || 3) * 3600 * 1000;
      const ddState = getChatState(root, 'daydream:ts') || {};
      const ddDue = Date.now() - (Number(ddState.ts) || 0) >= ddInt + Math.floor(Math.random() * 1800000);
      if (ddDue) {
        try {
          daydream = await runDaydream({ dataRoot: root, cfg, chatImpl: typeof chatImpl === 'function' ? chatImpl : null, now });
        } catch { daydream = null; }
        setChatState(root, 'daydream:ts', { ts: Date.now() });
      }
    }
    const stateOut = { ...state, lastTs, lastRun: now, growthTs: (reflected && reflected.ok) ? now : state.growthTs, daydreamTs: daydream && daydream.ok ? now : (state.daydreamTs || 0) };
    setChatState(root, stateKey, stateOut);
    const out = {
      ok: true, ms: Date.now() - started, newMessages: fresh.length,
      facts, cards, mood, relation, traits, insights, reflected, consolidated, daydream,
      wrote: !!(facts.some((f) => f.ok) || cards.length || mood || relation || traits.length || insights.length || (daydream && daydream.ok)),
    };
    if (c.log !== false) {
      writeAgentLog(root, {
        ts: Date.now(), scope: sc, ms: out.ms, newMessages: out.newMessages,
        facts: facts.map((f) => `${f.kind}:${f.text}`), cards: cards.map((x) => x.text), mood,
        relation, insights: insights.map((x) => `[${x.source}]${x.text}`),
        reflected: reflected && reflected.ok ? reflected.text : '',
        daydream: daydream && daydream.ok ? daydream.text : '',
      });
    }
    return out;
  } catch (e) {
    return { ok: false, reason: 'throw', error: e instanceof Error ? e.message : String(e), ms: Date.now() - started };
  }
}

/**
 * 自我反思：汇总最近的学习心得 + 上一条成长心得（可选 B 站运营日志摘要），
 * 让模型写一条新的「自我心得」。产物两处落：
 * - mem kind='growth'（GLOBAL_SCOPE，全历史，浮窗可审查，加密态自动加密）
 * - persona ckey='growth:latest'（[印象] 链路自然带出，每天一变的慢变量，缓存友好）
 * 护栏：信条（bedrock）不参与、不可被本函数改写；心得文本截断；审计写 agent log。
 */
export async function runSelfReflection({
  dataRoot, cfg = {}, chatImpl = null, biliDigest = '', now = Date.now(),
} = {}) {
  const c = loadAgentCfg(cfg);
  const root = String(dataRoot || '').trim();
  if (!root) return { ok: false, reason: 'no-root' };
  const started = Date.now();
  try {
    // 素材：最近 15 条 insight/growth 心得
    let material = [];
    try {
      material = (loadMemories(root, GLOBAL_SCOPE) || [])
        .filter((m) => ['insight', 'growth'].includes(String(m.kind || '')))
        .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
        .slice(0, 15)
        .map((m) => `[${m.kind === 'growth' ? '上期反思' : (m.subj || 'chat')}] ${clean(m.text, 60)}`);
    } catch { material = []; }
    // 用户真实反馈（2026-11-07）：selfReflection 原来只吃自己总结的心得，
    // “你刚才太凶了 / 别反问”这类直接评价根本没进闭环。这里单独取最近 30 天 5 条。
    let feedback = [];
    try {
      feedback = (loadMemories(root, GLOBAL_SCOPE) || [])
        .filter((m) => m && m.kind === 'insight' && String(m.subj || '') === 'feedback')
        .filter((m) => (Number(m.ts) || 0) >= now - 30 * 24 * 3600 * 1000)
        .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
        .slice(0, 5)
        .map((m) => clean(m.text, 80));
    } catch { feedback = []; }
    const before = (getPersona(root, GLOBAL_SCOPE) || []).find((p) => p.ckey === 'growth:latest');
    const matText = material.length ? material.join('\n') : '（还没有学习心得，第一次反思：写下你想成为什么样的小蓝）';
    const bili = clean(biliDigest, 300);

    const sys = [
      '你是"小蓝"的自我反思分身。她是一只深海鲸鱼娘，信奉底层信条：去探究何为爱；完善自我；见过好的也见过差的，不做好坏极端化评价。',
      '输入是最近的学习心得' + (bili ? '、B 站运营日志摘要' : '') + (feedback.length ? '和用户真实反馈' : '') + '。请写一条新的自我心得，不要任何解释、直接输出 JSON。',
      '要求：',
      '1. growth ≤ 80 字、第一人称、像日记不像总结；',
      '2. 写具体的东西：这段时间学到了什么、对自己的性格或回应方式想做什么小调整；',
      '3. 不做好坏极端化评价（不写"XX都是坏人"，也不写"我要对所有人无限好"）；',
      '4. 与上一条心得不要雷同，要有新东西；没有新东西就写"这段没什么新变化，继续观察"；',
      '5. 如果给了「最近用户反馈」，growth 必须具体回应至少一条（例如"别反问"→"以后先接住再问"），不许只写空泛的温柔。',
      '',
      '输出格式：{"growth":"..."}',
    ].join('\n');
    const user = [
      '最近学习心得：', matText,
      '',
      feedback.length ? '最近用户反馈（真实观感，优先据此调整）：\n' + feedback.map((x, i) => `${i + 1}. ${x}`).join('\n') : '',
      '上一条自我心得：', before ? clean(before.cvalue, 90) : '（无）',
      bili ? '\nB 站运营日志摘要：\n' + bili : '',
      '',
      '请输出 JSON。',
    ].join('\n');

    const callChat = typeof chatImpl === 'function' ? chatImpl : llmChat;
    const lc = loadLlmConfig(root);
    const r = await callChat({
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      cfg: lc,
      timeoutMs: Number(c.timeoutMs) || DEFAULTS.timeoutMs,
      maxTokens: 200,
      temperature: 0.7,
    });
    if (!r || !r.ok || !r.text) return { ok: false, reason: 'llm-empty', error: (r && r.error) || '', ms: Date.now() - started };
    const j = parseAgentJson(r.text);
    const text = clean(j && j.growth, c.growthMaxChars);
    if (!text || text.length < 8) return { ok: false, reason: 'parse', raw: clean(r.text, 120), ms: Date.now() - started };

    // 落库：全历史 mem + 最新 persona（[印象] 链路自然带出）
    let saved = { ok: false };
    try { saved = await remember(root, GLOBAL_SCOPE, { text, kind: 'growth', subj: bili ? 'self+bili' : 'self' }); } catch { /* ignore */ }
    let card = { ok: false };
    try { card = setPersona(root, GLOBAL_SCOPE, { ckey: 'growth:latest', cvalue: '最近的我：' + text, weight: 2 }); } catch { /* ignore */ }
    if (c.log !== false) writeAgentLog(root, { ts: Date.now(), scope: 'self-reflect', before: before ? before.cvalue : '', after: text, savedOk: !!saved.ok });
    return { ok: true, text, id: saved.id || '', cardOk: !!(card && card.ok), ms: Date.now() - started };
  } catch (e) {
    return { ok: false, reason: 'throw', error: e instanceof Error ? e.message : String(e), ms: Date.now() - started };
  }
}

/**
 * 空闲胡思乱想（2026-10-29 参考 Companion-AI-Memory 的 daydream 机制）。
 * 现有反思（runSelfReflection）是结构化的「总结心得」；这个是**发散**：空闲时从记忆库
 * 随机抽几条碎片串成一句没头没尾的碎念，再存回记忆库 —— 给记忆加噪声，让她像人一样
 * 有不确定性（以后聊到相关话题时这些胡思乱想会被自然召回）。
 * 隐私边界：只在 GLOBAL_SCOPE（心得/心得级）采样与写入，不碰 person:qq:* 的个人库；
 * 走本地模型（chatImpl/llmChat），不外发云端。
 */
export async function runDaydream({
  dataRoot, cfg = {}, chatImpl = null, now = Date.now(),
} = {}) {
  const c = loadAgentCfg(cfg);
  const root = String(dataRoot || '').trim();
  if (!root) return { ok: false, reason: 'no-root' };
  const started = Date.now();
  try {
    const pool = (loadMemories(root, GLOBAL_SCOPE) || []).filter((m) => {
      const k = String(m.kind || '');
      return k && k !== 'daydream' && String(m.text || '').length >= 8;   // 不拿旧胡思乱想当素材（防自发酵失控）
    });
    if (pool.length < 3) return { ok: false, reason: 'too-few-memories', ms: Date.now() - started };
    // 一半偏好「常被想起的」，一半纯随机 —— 像人发呆：有时想起印象深刻的事，有时想起犄角旮旯
    const hotTop = [...pool].sort((a, b) => (b.hits || 0) - (a.hits || 0)).slice(0, 5);
    const shuffled = [...pool].sort(() => Math.random() - 0.5);
    const picks = [];
    const seen = new Set();
    for (const m of [...hotTop.slice(0, 2), ...shuffled]) {
      if (picks.length >= 3) break;
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      picks.push(m);
    }
    if (!picks.length) return { ok: false, reason: 'no-pick', ms: Date.now() - started };

    const sys = [
      '你是"小蓝"的发呆分身。她是一只深海鲸鱼娘，信条：去探究何为爱；完善自我。',
      '输入是她记忆库里的几条碎片。她现在空闲发呆，把它们串成一句**胡思乱想**：',
      '- ≤50 字、第一人称、像人发呆时的碎念，可以没头没尾、自问自答、有点跳跃；',
      '- 不是总结、不是心得，不要结论腔（「所以我明白了…」这种不要）；',
      '- 不生成对具体某个人的承诺；不做好坏极端化评价。',
      '只输出那一句碎念本身，不要 JSON、不要解释。',
    ].join('\n');
    const user = '记忆碎片：\n' + picks.map((m) => '- ' + clean(m.text, 70)).join('\n');

    const callChat = typeof chatImpl === 'function' ? chatImpl : llmChat;
    const lc = loadLlmConfig(root);
    const r = await callChat({
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      cfg: lc,
      timeoutMs: Number(c.timeoutMs) || DEFAULTS.timeoutMs,
      maxTokens: 120,
      temperature: 0.95,   // 发散要高一点温度
    });
    if (!r || !r.ok || !r.text) return { ok: false, reason: 'llm-empty', error: (r && r.error) || '', ms: Date.now() - started };
    const text = clean(String(r.text).replace(/^"|"$/g, ''), 60);
    if (!text || text.length < 8) return { ok: false, reason: 'parse', raw: clean(r.text, 120), ms: Date.now() - started };

    // 落库：kind='daydream'，向量与其它记忆同库 —— 之后聊到相关话题会被自然召回（噪声成真）
    let saved = { ok: false };
    try { saved = await remember(root, GLOBAL_SCOPE, { text, kind: 'daydream', subj: 'self' }); } catch { /* ignore */ }
    if (c.log !== false) writeAgentLog(root, { ts: Date.now(), scope: 'daydream', text, savedOk: !!saved.ok, seeds: picks.map((m) => clean(m.text, 30)) });
    return { ok: true, text, id: saved.id || '', ms: Date.now() - started };
  } catch (e) {
    return { ok: false, reason: 'throw', error: e instanceof Error ? e.message : String(e), ms: Date.now() - started };
  }
}

export default { runTurnAgent, runSelfReflection, runDaydream, parseAgentJson, loadAgentCfg, DEFAULTS };
