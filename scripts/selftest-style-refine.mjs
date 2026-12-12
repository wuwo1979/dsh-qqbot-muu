#!/usr/bin/env node
/**
 * selftest-style-refine.mjs — 出站精修离线自测（纯 node，不联网、不起进程）
 *
 * 覆盖：
 *   开关：默认关 / 总开关开但风格层关 / config 为 null
 *   去重：相邻重复片段 / 连续相同整句 / 连续同句首 / 单字叠词不误删 / 30% 删减保护
 *   标点：感叹号三连 / 省略号归一且幂等 / 数字字母里的 . 和 : 不动
 *   保护：代码块、行内码、markdown 图、[MEDIA:]/[STICKER:]/[rf:]/[RECALL]、URL 全保留
 *   口癖：冷却内第二次不注入、正文含咕噜不重复注入、太短不注入、变体锁定
 *   幂等：同一输入固定 now/rng 连跑两次一致，且对输出再跑不变
 *
 * 跑法：node scripts/selftest-style-refine.mjs
 * 退出码 0 = 全过；1 = 有失败（会打印 FAIL 行）。
 */
import { refineOutbound, refineText, applyCatchphrase, resetRefineState } from '../dist/features/style-refine.js';

let pass = 0;
const fails = [];

function ok(cond, name, detail = '') {
    if (cond) {
        pass += 1;
        console.log('  ✓ ' + name + (detail ? '  ' + detail : ''));
    }
    else {
        fails.push(name);
        console.log('  ✗ FAIL ' + name + (detail ? '  ' + detail : ''));
    }
}

function section(title) {
    console.log('\n── ' + title + ' ' + '─'.repeat(Math.max(0, 58 - title.length)));
}

function clip(text, n) {
    const s = String(text ?? '').replace(/\s+/g, ' ');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function countOccurrences(hay, needle) {
    if (!needle)
        return 0;
    let n = 0;
    let i = 0;
    for (;;) {
        const j = hay.indexOf(needle, i);
        if (j < 0)
            return n;
        n += 1;
        i = j + needle.length;
    }
}

const CFG = {
    styleRefineOn: true,
    styleLayerOn: true,
    styleDedupeOn: true,
    styleDedupeMinLen: 2,
    styleDedupeMaxPerReply: 3,
    stylePunctOn: true,
    stylePunctMaxRun: 1,
    stylePunctEllipsisMax: 1,
};
const PUNCT_ONLY = { ...CFG, styleDedupeOn: false };

/* ═══════════════════════════ 1. 开关 ═══════════════════════════ */
section('1. 开关（默认关 / 风格层关 / config=null）');
{
    const sample = '今天天气不错不错！！！！。。。。。';
    const off = refineOutbound(sample, {
        sessionKey: 'sw-off',
        config: {
            styleDedupeOn: true, stylePunctOn: true,
            styleCatchphraseOn: true, styleCatchphraseChance: 1, styleCatchphraseVariant: 'gulu',
        },
    });
    ok(off.text === sample && off.hits.length === 0, 'styleRefineOn 默认关：原样返回', clip(off.text, 40));

    const layerOff = refineOutbound(sample, {
        sessionKey: 'sw-layer-off',
        config: {
            ...CFG,
            styleLayerOn: false,
            styleCatchphraseOn: true, styleCatchphraseChance: 1, styleCatchphraseVariant: 'gulu',
        },
    });
    ok(layerOff.text === sample && layerOff.hits.length === 0, '总开关开但 styleLayerOn=false：仍原样', clip(layerOff.text, 40));

    let threw = false;
    let outboundNull;
    let textNull;
    let catchNull;
    try {
        outboundNull = refineOutbound('测试！！', { sessionKey: 'null', config: null });
        textNull = refineText('测试！！', { config: null });
        catchNull = applyCatchphrase('测试一下', { sessionKey: 'null', config: null });
    }
    catch (err) {
        threw = true;
        console.log('  意外抛错: ' + (err instanceof Error ? err.message : String(err)));
    }
    ok(!threw && outboundNull.text === '测试！！' && typeof textNull.text === 'string' && catchNull.injected === false,
        'config=null 不抛异常', 'outbound=' + JSON.stringify(outboundNull?.text) + ' text=' + JSON.stringify(textNull?.text));
}

/* ═══════════════════════════ 2. 同条回复去重 ═══════════════════════════ */
section('2. 同条回复去重');
{
    const ngram = refineText('这个问题问题不大，我看看。', { config: CFG });
    console.log('  相邻重复 → ' + ngram.text);
    ok(ngram.text === '这个问题不大，我看看。', '相邻同形 2 字片段折叠', clip(ngram.text, 40));
    ok(ngram.text.includes('看看'), '折叠时单字叠词「看看」不误删');

    const sentence = '今天先到这里。今天先到这里。明天继续推进方案，把剩下的细节都过一遍。';
    const sent = refineText(sentence, { config: CFG });
    console.log('  整句重复 → ' + sent.text);
    ok(countOccurrences(sent.text, '今天先到这里') === 1 && sent.text.includes('明天继续推进方案'),
        '连续完全相同整句只留一句', 'count=' + countOccurrences(sent.text, '今天先到这里'));

    const prefix = refineText('我们今天先走吧。我们今天去吃饭吧。', { config: CFG });
    console.log('  同句首 → ' + prefix.text);
    ok(prefix.text === '我们今天先走吧。去吃饭吧。', '连续同句首只删后句前缀', clip(prefix.text, 40));

    const redup = refineText('谢谢你，我看看。', { config: CFG });
    ok(redup.text === '谢谢你，我看看。', '叠词「谢谢/看看」不误删', JSON.stringify(redup.text));

    const over = refineText('今天今天今天', { config: CFG });
    console.log('  删减保护 → ' + JSON.stringify(over.text));
    ok(over.text === '今天今天今天', '删减超过实字数 30% 放弃改写返回原文', JSON.stringify(over.text));
}

/* ═══════════════════════════ 3. 标点收敛 ═══════════════════════════ */
section('3. 标点收敛');
{
    const bang = refineText('太棒了！！！', { config: PUNCT_ONLY });
    console.log('  感叹号 → ' + bang.text);
    ok(bang.text === '太棒了！', '感叹号三连收敛到 1 个', JSON.stringify(bang.text));

    const ell = refineText('等一下。。。。。。然后呢...', { config: PUNCT_ONLY });
    console.log('  省略号 → ' + ell.text);
    ok(ell.text === '等一下……然后呢……', '省略号组归一为 …… 并收敛', JSON.stringify(ell.text));
    const ell2 = refineText(ell.text, { config: PUNCT_ONLY });
    ok(ell2.text === ell.text, '省略号二次运行不变（幂等）', JSON.stringify(ell2.text));

    const numeric = '版本 v1.2.3，圆周率 3.14，时间 12:30:45。';
    const num = refineText(numeric, { config: PUNCT_ONLY });
    console.log('  数字/版本 → ' + num.text);
    ok(num.text === numeric, '3.14 / v1.2.3 / 12:30:45 不动', JSON.stringify(num.text));
}

/* ═══════════════════════════ 4. 保护段 ═══════════════════════════ */
section('4. 8 类保护段（切开处理，不跨块合并）');
{
    const sample = '看这个 ```js\nconst a = "不错不错！！";\n``` 和 `inline!!`，还有 '
        + '![图](https://x.test/a.png) [MEDIA:path/a.jpg] [STICKER:s1] [rf:123] [RECALL] '
        + 'https://example.com/a?x=1&y=2';
    const res = refineText(sample, { config: CFG });
    const guards = [
        ['三反引号代码块', '```js\nconst a = "不错不错！！";\n```'],
        ['行内代码', '`inline!!`'],
        ['markdown 图片', '![图](https://x.test/a.png)'],
        ['[MEDIA:]', '[MEDIA:path/a.jpg]'],
        ['[STICKER:]', '[STICKER:s1]'],
        ['[rf:]', '[rf:123]'],
        ['[RECALL]', '[RECALL]'],
        ['http(s) URL', 'https://example.com/a?x=1&y=2'],
    ];
    for (const [name, token] of guards)
        ok(res.text.includes(token), name + ' 原样保留', clip(token, 36));
    ok(res.text === sample, '保护段之间没有被合并/改写', 'len=' + res.text.length);
}

/* ═══════════════════════════ 5. 口癖 ═══════════════════════════ */
section('5. 会话口癖（冷却 / 已含咕噜 / 太短 / 变体锁定）');
{
    resetRefineState();
    const catchCfg = {
        ...CFG,
        styleCatchphraseOn: true,
        styleCatchphraseVariant: 'gulu',
        styleCatchphraseChance: 1,
        styleCatchphraseCooldownMs: 1200000,
        styleCatchphraseMinChars: 4,
    };
    const first = applyCatchphrase('今天真开心', { sessionKey: 's-gulu', config: catchCfg, now: 1000, rng: () => 0 });
    console.log('  首次口癖 → ' + JSON.stringify(first.text));
    ok(first.injected === true && first.text === '今天真开心咕噜。', '首次命中追加「咕噜。」', JSON.stringify(first.text));

    const second = applyCatchphrase('今天也挺开心', { sessionKey: 's-gulu', config: catchCfg, now: 2000, rng: () => 0 });
    ok(second.injected === false && second.text === '今天也挺开心', '冷却内第二次不注入', JSON.stringify(second.text));

    resetRefineState('s-gulu');
    const already = applyCatchphrase('咕噜今天真开心', { sessionKey: 's-gulu', config: catchCfg, now: 5000, rng: () => 0 });
    ok(already.injected === false && already.text === '咕噜今天真开心', '正文已含「咕噜」不重复注入', JSON.stringify(already.text));

    resetRefineState('s-gulu');
    const tooShort = applyCatchphrase('好的', { sessionKey: 's-gulu', config: catchCfg, now: 6000, rng: () => 0 });
    ok(tooShort.injected === false && tooShort.text === '好的', '实字数不足不注入', JSON.stringify(tooShort.text));

    resetRefineState('s-lock');
    const randomCfg = { ...catchCfg, styleCatchphraseVariant: 'random', styleCatchphraseCooldownMs: 0 };
    const locked1 = applyCatchphrase('今天真开心', { sessionKey: 's-lock', config: randomCfg, now: 7000, rng: () => 0.9 });
    const locked2 = applyCatchphrase('今天也不错', { sessionKey: 's-lock', config: randomCfg, now: 8000, rng: () => 0 });
    console.log('  变体锁定 → ' + JSON.stringify(locked1.text) + ' / ' + JSON.stringify(locked2.text));
    ok(locked1.injected && locked1.text.endsWith('咕噜噜。') && locked2.injected && locked2.text.endsWith('咕噜噜。'),
        '同会话首次命中后锁定变体', 'v1=咕噜噜 v2=咕噜噜');
    resetRefineState();
}

/* ═══════════════════════════ 6. 幂等 ═══════════════════════════ */
section('6. 幂等（固定 now/rng）');
{
    const input = '我们走吧。我们吃饭吧。太棒了！！！...';
    const run1 = refineText(input, { config: CFG, now: 123 });
    const run2 = refineText(input, { config: CFG, now: 123 });
    const run3 = refineText(run1.text, { config: CFG, now: 123 });
    console.log('  第一次 → ' + run1.text);
    ok(run1.text === run2.text, '同一输入固定 now/rng 连跑两次一致', JSON.stringify(run2.text));
    ok(run3.text === run1.text, '对输出再跑一次仍不变（幂等）', JSON.stringify(run3.text));

    const withRng = { ...CFG, styleCatchphraseOn: true, styleCatchphraseChance: 0, styleCatchphraseCooldownMs: 0 };
    const out1 = refineOutbound(input, { sessionKey: 'idem', config: withRng, now: 456, rng: () => 0.99 });
    const out2 = refineOutbound(input, { sessionKey: 'idem', config: withRng, now: 456, rng: () => 0.99 });
    ok(out1.text === out2.text, 'refineOutbound 固定 now/rng 两次一致', JSON.stringify(out1.text));
    resetRefineState('idem');
}

/* ═══════════════════════════ 收尾 ═══════════════════════════ */
console.log('\n══════════════════════════════════════════════════════');
console.log('通过 ' + pass + ' 项；失败 ' + fails.length + ' 项');
if (fails.length > 0) {
    console.log('失败项：\n  - ' + fails.join('\n  - '));
    process.exitCode = 1;
}
else {
    console.log('风格精修自测全部通过');
}
