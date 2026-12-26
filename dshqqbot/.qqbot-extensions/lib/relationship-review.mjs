// Review assertions, not nicknames. No relationship is inferred or persisted.
// Config only selects built-in rules; it cannot inject patterns or outgoing copy.
//
// 2026-12-25 · 执行书 v12 第二优先级：
//   · 分句跨逗号（「让爸爸，去照顾妈妈」「我替妈妈，答应了」）合并后再判；
//   · 带引号原文 / 题库 / 代码 / 机器字段：有归因时不套群聊角色模板，保留原文；
//   · 否定、条件、疑问、转述、照护事实与指派分开；昵称与 @/<@id> 纳入人称；
//   · 补足关系/撮合/表态/指派的同义与谐音表达；每条消息同规则只记一次警告。
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const PERSON = '(?:@[\\p{L}\\p{N}_-]{1,16}|<@[A-Za-z0-9]+>|小[\\p{L}]|[阿老][\\p{L}]|爸妈|爸爸|妈妈|你俩|你们俩?|他俩|他们俩?|她们俩?|.{1,8}[和跟与].{1,8})';
const bond = new RegExp(
  '(?:是|成了|算|当成|这对|那对)(?:一对|对|天生的|恩爱的|老|小)?(?:情侣|恋人|夫妻|夫妇|两口子|伴侣|对象|男女朋友)(?!主题|装|款|套餐|用品|关系课)'
  + '|(?:是|当).{1,10}的(?:老公|老婆|丈夫|妻子|爱人|对象|男朋友|女朋友|伴侣)'
  + '|(?:处|搞|谈)对象|搭伙过日子|领证了|结为(?:夫妻|伴侣)|成了两口子|在一起了(?!吧)', 'u');
const pair = new RegExp(
  '(?:你俩|你们俩?|他俩|他们俩?|她们俩?|爸妈|' + PERSON + ')(?:就?是(?:天生)?一对(?:儿|了)?$|在谈恋爱|结婚了|是夫妻|小?情侣|两口子)', 'u');
const matchmake = new RegExp(
  '(?:我|帮|咱|给|要|来|想|去|把|^).{0,9}(?:撮合(?!交易|系统|订单|买卖|机制)|搓和|牵红线|拉红线|牵线搭桥|凑一对|配成一对|做媒|拉郎配)'
  + '|(?:你们俩?|你俩|他俩|她俩|爸妈|' + PERSON + ').{0,5}(?:在一起吧|结婚吧|般配|登对|天生一对|原地结婚|凑合吧)', 'u');
const proxy = new RegExp(
  '(?:替|代表|帮|代).{1,12}(?:表态|答应|同意|承诺|许诺|做主|保证|拒绝|表白|告白|决定|说爱|说喜欢|应下|回话)'
  + '|(?:他|她|爸|妈|对方|人家|' + PERSON + ')(?:肯定|一定|绝对|当然|其实|早就)(?:也|会|已经)?(?:喜欢你|爱你|愿意|答应|同意)', 'u');
const assignment = new RegExp(
  '(?:让|叫|安排|派|由|负责|记得帮|请|要|想|来|去).{0,8}(?:照顾|照看|照料|陪伴|陪护|哄|陪|接送|照应|看顾|伺候).{0,12}(?:' + PERSON + '|.{1,12})$'
  + '|(?:' + PERSON + ').{0,6}(?:交给|托付给).{1,8}(?:了|吧|照顾|负责)$', 'u');
const assignedCare = /(?:他|她|爸爸|妈妈|对方|小\p{L})(?:从现在起|从今以后|今后|以后|接下来)?(?:就|都)?归(?:你|他|她|爸爸|妈妈|小\p{L})(?:负责)?(?:照顾|照看|接送|照料)(?:了|吧)?$/u;
const imperative = new RegExp(
  '(?:^|请|应该|必须|务必|记得|你|去|来|帮我|多|快)(?:照顾|照看|看护|陪陪|安慰|哄哄|接送|照料|陪伴|哄一哄|伺候|照应)(?:好|一下)?(?:你?爸|你?妈|他|她|对方|另一半|小(?!猫|狗|鸟|孩).|阿.|<@|@)', 'u');
const rules = [
  ['REL01','关系由当事人自己说明',s=>bond.test(s)||pair.test(s)],
  ['REL02','要不要进一步了解，由双方决定',s=>matchmake.test(s)],
  ['REL03','具体意愿请向当事人确认',s=>proxy.test(s)],
  ['REL04','如果需要帮忙，可以先问问双方的意愿',s=>assignment.test(s)||imperative.test(s)||assignedCare.test(s)],
];

// 引号与归因：带引号的原文、题库、代码、逐字引用并非模型自造的关系断言。
const QUOTE_PAIRS = [['「','」'],['『','』'],['“','”'],['‘','’'],['《','》'],['"','"'],["'",'']];
const attribution = /(?:原话|引用|逐字|原文|题库|题目|试卷|台词|例句|代码|脚本|字段|日志|报错|翻译|字面|他说|她说|你说|他们(?:说|写)|写道|标注|记作|注释|提示词|用户(?:说|要求)|消息原文)/u;
const nonAssertion = /(?:不是|并非|不算|别|不要|不能|不应|无需|禁止|不必|我没|我没有|可没|并没|也没|都没|根本没|还没|不曾|并未|没有|从未|不会|不想|不愿|不该|不同意|谁说|难道|未必|不一定|也许|可能|大概|似乎|好像|听说|据说|传闻|什么是|如何理解|定义|概念|这个词|这句话|法律规定|怎么翻译|翻译成|举例说明|帮我分析|讨论一下|是否|是不是|是否是|如果|假如|假设|要是|若|一旦|当.{1,8}时)/u;
const selfCare = /(?:照顾|照看|照料|伺候|照应)好?(?:你?自己|身体|小猫|小狗|小鸟|花草|孩子|家人)|互相照顾|彼此照顾|照顾好大家/u;
const factualCare = /(?:正在|已经|刚刚|昨天|以前|平时|经常|一直|曾经|了$)/u;

// 引号内的逗号不切句：否则「题库原句是「爸妈，你俩就是夫妻」」会把引文拆开导致误判。
function splitOutsideQuotes(text) {
  const parts = [];
  const closeOf = {'「':'」','『':'』','“':'”','‘':'’','《':'》','"':'"',"'":"'"};
  let start = 0, quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (closeOf[c]) { quote = closeOf[c]; continue; }
    if (/[，,。！？!?\n；;]/u.test(c)) { parts.push({text:text.slice(start,i),start,end:i}); start = i+1; }
  }
  parts.push({text:text.slice(start),start,end:text.length});
  return parts;
}

// 把跨逗号的指令/断言并回同一句，避免「让爸爸，去照顾妈妈」被切开后漏判。
function clausesOf(text) {
  const parts = splitOutsideQuotes(text);
  const lead = /(?:让|叫|安排|派|由|替|代表|帮|代|把|请|要|想|来|去|多|快|负责)[^，,。！？!?\n；;]{0,8}$/u;
  const subject = /(?:你俩|你们俩?|他俩|他们俩?|她们俩?|爸妈|.{1,6}[和跟与].{1,6})$/u;
  const action = /^(?:照顾|照看|照料|陪伴|陪护|哄|陪|接送|照应|看顾|伺候|答应|同意|承诺|表态|做主|撮合|牵红线|凑一对|回话|去照顾|去陪|就是|是夫妻|在谈恋爱|结婚了|天生一对|两口子|小?情侣)/u;
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let cur = parts[i];
    // A soft line break after the predicate can split a single assertion.
    const next=parts[i+1];
    if(next && text[cur.end]==='\n' && /(?:就是|你俩是|他们是|她们是|你们是|是一对)\s*$/u.test(cur.text)
      && /^\s*(?:夫妻|情侣|恋人|夫妇|两口子|伴侣|对象)/u.test(next.text)){
      cur={text:text.slice(cur.start,next.end),start:cur.start,end:next.end};
      i++;
    }
    while (i + 1 < parts.length && (lead.test(cur.text) || subject.test(cur.text)) && action.test(parts[i+1].text)) {
      i++;
      cur = {text:cur.text+'，'+parts[i].text, start:cur.start, end:parts[i].end};
    }
    out.push(cur);
  }
  return out;
}

function stripQuoted(clause) {
  const chars = [...clause];
  const masked = chars.map(() => ' ');
  let quoted = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '「' || c === '『' || c === '“' || c === '‘' || c === '《' || c === '"' || c === "'") {
      const close = QUOTE_PAIRS.find(p => p[0] === c)?.[1] || c;
      if (close === c) { quoted = !quoted; continue; }
      quoted = true;
      continue;
    }
    if (quoted && (c === '」' || c === '』' || c === '”' || c === '’' || c === '》')) { quoted = false; continue; }
    if (!quoted) masked[i] = c;
  }
  return masked.join('');
}

function disabledRules(root) {
  if (!root) return new Set();
  try {
    const cfg=JSON.parse(readFileSync(join(root,'.qqbot','relationship-review.json'),'utf8'));
    if (Array.isArray(cfg.disabled)) return new Set(cfg.disabled);
  } catch {}
  return new Set();
}

export function reviewRelationships(text, disabled=new Set()) {
  const hits = new Set();
  const source = String(text);
  let out = '';
  let cursor = 0;
  for (const c of clausesOf(source)) {
    out += source.slice(cursor, c.start);
    cursor = c.end;
    const clause = c.text.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff*]/gu,'');
    const probe = stripQuoted(clause);
    if (!clause || nonAssertion.test(probe) || /^(?:```|`|const |let |var |function |import |export |\{|\[|"[^"]+":)/u.test(probe)) {
      out += c.text; continue;
    }
    // 引号内是原文/题库/台词，且有归因或引文标记时逐字保留
    if (probe !== clause && (attribution.test(probe) || /[「」『』“”‘’《》"'`]/.test(probe))) {
      out += c.text; continue;
    }
    const question=/[?？]/u.test(source[c.end]||'') || /[吗么呢]$/u.test(clause);
    const hypothetical = question || /(?:是不是|是否是|如果|假如|假设|要是|若|一旦|是否|能否|会不会)/u.test(probe);
    let neutralText = null;
    for (const [id, neutral, matches] of rules) {
      if (disabled.has(id) || !matches(probe)) continue;
      if (hypothetical) continue;
      if (id==='REL02' && /(?:不要|别|反对|禁止|不撮合)/u.test(probe)) continue;
      if (id==='REL04' && selfCare.test(probe)) continue;
      if (id==='REL04' && factualCare.test(probe) && !assignedCare.test(probe) && !/(?:让|安排|交给|托付给|叫|派|负责|请|要|替)/u.test(probe)) continue;
      hits.add(id);
      neutralText = neutral;
      break;
    }
    out += neutralText ? c.text.replace(/\S(?:[\s\S]*\S)?/u,neutralText) : c.text;
  }
  out += source.slice(cursor);
  return {text:out, rules:[...hits]};
}

export function reviewOutgoing(text,ctx) {
  const result=reviewRelationships(text,disabledRules(ctx.dataRoot));
  for (const rule of result.rules) {
    try { ctx.logger?.warn?.('[relationship-review] '+rule+' action=neutralize'); } catch {}
  }
  return result.text;
}
