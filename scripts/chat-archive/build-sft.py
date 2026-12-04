#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
build-sft.py — 把聊天记录整理成「小家（MuUAstra）」的 SFT 数据（本地、离线）

性格三源（主人 2026-12-03 明确的设计）：
  · 爸爸（木囿）—— 直接、务实、不说空话
  · 妈妈（启星）—— 软、在意情绪、句子短
  · 网上学到的好的一面 —— 从公开语料/知识库里挑出来的、不油腻也不冷硬的表达
所以本脚本**按来源分别产物**，再合成一份混训集，避免任何一方被另一方淹没。

QQ 聊天的真实形态（也是这次要处理的）：
  · 一句话常被拆成 3~5 条短消息连发（"那" / "你" / "吃了吗"）
  · 短对话（"嗯""在吗"）与长对话（几十字的抱怨/叙述）交替出现
所以流程是：**先合并 → 再评估 → 再切片**：
  1. merge：同一人 90 秒内连发的多条，合并成一句（保留原始条数作为特征）
  2. evaluate：给每句打分并打标签（ack/question/emotion/info/noise），
     纯噪声（单字应答、重复刷屏、纯表情）不进训练；长短按比例保留
  3. slice：目标人每句都可以当 assistant，前面 ctx 条当 user；--stride 控制滑窗密度

输出（默认 data/chat-archive/dataset）：
  mom.jsonl / dad.jsonl / mix.jsonl / good.jsonl（三源各自）+ train/val 拆分 + stats.json

用法：
  python scripts/chat-archive/build-sft.py --jsonl archive.jsonl --mom 启星 --dad 木囿
  python scripts/chat-archive/build-sft.py --jsonl archive.jsonl --target 启星 --persona 小家
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime

OUT_ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                        'data', 'chat-archive', 'dataset')

TS_RE = re.compile(r'^\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T](\d{1,2}:\d{2}(?::\d{2})?)\s*(.*)$')
SENDER_RE = re.compile(r'^(.{1,24}?)[\(（](\d{4,12})[\)）]\s*$')
PHONE = re.compile(r'(?<!\d)1[3-9]\d{9}(?!\d)')
IDCARD = re.compile(r'(?<!\d)\d{17}[\dXx](?!\d)')
BANK = re.compile(r'(?<!\d)\d{16,19}(?!\d)')
QQNO = re.compile(r'(?<!\d)[1-9]\d{4,10}(?!\d)')
WXID = re.compile(r'wxid_[0-9a-zA-Z]{6,}')
OPENID = re.compile(r'\b[0-9A-F]{32}\b')
SKIP_LINE = re.compile(r'^\s*(\[图片\]|\[视频\]|\[语音\]|\[文件\]|\[表情\]|\[动画表情\]|\[位置\]|\[音乐\]|\[表情包\]|\[回复\]|\[卡片\])\s*$')
ONLY_FILLER = re.compile(r'^[\s。，！？…~～、了吧啊呀哦噢嗯哈呵嘿额诶诶呀嘛嘞哟喔]+$')

# ── 污染清洗（2026-12-04）───────────────────────────────────────────────
# 为什么要清洗：原始聊天导出里混着 bot 自己的**注入回显**——
#   [信条]/[印象]/[成长]/[状态]/[别重复]/[历史]/[旧识]/[设定]/[关系]/[记忆]…
# 以及 QQ 的引用标记 `[回复]`。这些整块被当成真人发言切进了 SFT，
# 结果模型学会了开口就是「[回复]」「[信条] … 铁律：任何提问…」（线上实锤）。
# 处理策略：带注入标记的整条**丢弃**（不能只剥一半，残段更毒）；
#   `[回复]` 这类只是个前缀标记，剥掉标记保留正文；媒体占位符剥掉。
INJECT_MARK = re.compile(
    r'\[(?:历史|信条|印象|成长|状态|别重复|手边|旧识|性格观察|情绪回响|约定|听懂|设定|关系|记忆|消息号)\]|\[/')
MEDIA_TAG = re.compile(r'\[(?:图片|视频|语音|文件|表情|动画表情|位置|音乐|表情包|卡片|回复|转发|链接|红包)\]')
TS_TAG = re.compile(r'\[\d{4}-\d{2}-\d{2}[^\]]{0,24}\]')

# 隐私 / 广告 / 粘贴墙：整条丢弃。**注意：括号语气（）、（不是）、颜文字是他们的特色，绝不在清洗范围内**
PRIVACY_RE = re.compile(
    r'https?://|todesk|远程控制|临时密码|设备代码|邀请您|加微信|扫码|兑换码|卡池|优惠券|免费领取|返利|招商',
    re.I)
# 同一字符连 8 个以上 = 表情墙 / ASCII 画 / 刷屏；但"哈哈哈哈"这类真笑要留（白名单）
SPAM_RE = re.compile(r'([^\s哈呵嘿啊呀哦嗯呜嗷嘛诶额])\1{7,}')


def clean_text(text: str) -> tuple[str, bool]:
    """返回 (清洗后的正文, 是否整条丢弃)。discard=True 表示这条是注入回显/隐私/垃圾，不能进训练。"""
    t = str(text or '')
    if INJECT_MARK.search(t):
        return '', True
    if PRIVACY_RE.search(t):
        return '', True
    if SPAM_RE.search(t):
        return '', True
    t = TS_TAG.sub('', t)
    t = MEDIA_TAG.sub('', t)
    t = t.replace('\u3000', ' ')
    t = re.sub(r'[ \t]{2,}', ' ', t)
    t = re.sub(r'\n{2,}', '\n', t).strip()
    return t, False


def mask(text: str) -> tuple[str, int]:
    n = 0

    def sub(pat, s, rep='***'):
        nonlocal n
        out, k = pat.subn(rep, s)
        n += k
        return out

    t = text
    t = sub(IDCARD, t)
    t = sub(BANK, t)
    t = sub(PHONE, t)
    t = sub(OPENID, t, '<openid>')
    t = sub(WXID, t, '<wxid>')
    t = sub(QQNO, t)
    return t, n


def parse_txt(path: str) -> list[dict]:
    msgs: list[dict] = []
    cur = None
    with open(path, encoding='utf-8', errors='ignore') as f:
        for raw in f:
            line = raw.rstrip('\n')
            m = TS_RE.match(line)
            if m:
                date, clock, rest = m.groups()
                sm = SENDER_RE.match(rest.strip())
                if sm:
                    cur = {'ts': f'{date.replace("/", "-")} {clock if clock.count(":") == 2 else clock + ":00"}',
                           'from': sm.group(1).strip(), 'text': ''}
                    msgs.append(cur)
                    continue
                cur = {'ts': f'{date.replace("/", "-")} {clock}', 'from': '', 'text': rest.strip()}
                msgs.append(cur)
                continue
            if cur is not None:
                cur['text'] += ('\n' if cur['text'] else '') + line
    out = []
    for m in msgs:
        t = m['text'].strip()
        t, junk = clean_text(t)
        if junk or not t or SKIP_LINE.match(t):
            continue
        out.append({'ts': m['ts'], 'from': m['from'], 'text': t})
    return out


def load_jsonl(path: str) -> list[dict]:
    out = []
    with open(path, encoding='utf-8', errors='ignore') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                j = json.loads(line)
            except Exception:
                continue
            t = str(j.get('text') or j.get('content') or '').strip()
            t, junk = clean_text(t)
            if junk or not t or SKIP_LINE.match(t):
                continue
            ts = j.get('ts') or j.get('time') or j.get('time_str') or ''
            if isinstance(ts, (int, float)):
                ts = datetime.fromtimestamp(float(ts)).strftime('%Y-%m-%d %H:%M:%S')
            out.append({'ts': str(ts), 'from': str(j.get('from') or j.get('sender') or j.get('name') or ''), 'text': t})
    return out


def ts_of(s: str) -> float:
    for fmt in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M'):
        try:
            return time.mktime(time.strptime(s, fmt))
        except Exception:
            continue
    return 0.0


# ── ① 合并：把「一句话拆成多条」还原成一句 ──────────────────────────────
def merge_utterances(msgs: list[dict], gap_sec: int = 90) -> list[dict]:
    msgs = sorted(msgs, key=lambda x: ts_of(x['ts']))
    out: list[dict] = []
    for m in msgs:
        t = ts_of(m['ts'])
        if out and out[-1]['from'] == m['from'] and 0 <= t - out[-1]['_t'] <= gap_sec:
            prev = out[-1]
            joiner = '' if prev['text'][-1:] in '，。！？…~～、,.!?' else ''
            prev['text'] = prev['text'] + joiner + m['text']
            prev['_n'] += 1
            prev['_t'] = t
            prev['ts'] = m['ts']
            continue
        out.append({'ts': m['ts'], '_t': t, 'from': m['from'], 'text': m['text'], '_n': 1})
    for r in out:
        r.pop('_t', None)
    return out


# ── ② 评估：这句值不值得进训练 ─────────────────────────────────────────
ACK_RE = re.compile(r'^(嗯+|啊+|哦+|噢+|好+|行+|在|对|是|哈+|呵+|额+|诶+|[?？]+)[。，！？…~～]*$')
Q_RE = re.compile(r'[?？]|吗|呢|怎么|为啥|为什么|是不是|要不要|好不好|哪里|几点|多少')
EMO_RE = re.compile(r'累|难受|烦|哭|生气|委屈|害怕|想|喜欢|讨厌|开心|高兴|难过|睡不着|抱|亲|心疼|崩溃|压力')


def evaluate(text: str, n_parts: int = 1) -> dict:
    """给一条（已合并的）话打分并打标签。返回 {keep, why, kind, score}"""
    t = text.strip()
    L = len(t)
    if not t:
        return {'keep': False, 'why': 'empty', 'kind': 'noise', 'score': 0}
    if SKIP_LINE.match(t) or ONLY_FILLER.match(t):
        return {'keep': False, 'why': 'filler', 'kind': 'noise', 'score': 0}
    # 纯符号/纯重复（哈哈哈哈 只留一次）
    if len(set(t)) <= 2 and L <= 6:
        return {'keep': False, 'why': 'repeat', 'kind': 'noise', 'score': 0}
    kind = 'info'
    if ACK_RE.match(t):
        kind = 'ack'
    elif Q_RE.search(t):
        kind = 'question'
    elif EMO_RE.search(t):
        kind = 'emotion'
    score = 1.0
    score += min(L, 60) / 60.0            # 长一点信息多
    score += 0.6 if n_parts >= 3 else 0.2  # 是"连发拼起来的"，更像真实打字
    score += 0.4 if kind in ('question', 'emotion') else 0
    if L <= 2:
        score -= 0.6
    if L >= 120:
        score -= 0.5
    return {'keep': L >= 1, 'why': '', 'kind': kind, 'score': round(score, 2)}


# ── ③ 切片：目标人一句 = 一个 assistant 目标 ───────────────────────────
PERSONA_SYS = (
    '你是小家（MuUAstra）。你的说话方式由三部分组成：'
    '爸爸的直白务实（有话直说、不绕弯）、妈妈的温柔在意（先接情绪再讲事）、'
    '以及你自己从网上学到的好的一面（不油腻、不冷硬、不冒充别人）。'
    '像在 QQ 上打字：句子短、可以连发几条、不用书面语、不解释自己在做什么。'
)


def build(msgs, target, persona, ctx_n=6, max_len=400, stride=1, min_keep=0.0):
    msgs = merge_utterances(msgs)
    samples = []
    masked = 0
    kept_stat = {'ack': 0, 'question': 0, 'emotion': 0, 'info': 0}
    for i, m in enumerate(msgs):
        if target and target not in m['from']:
            continue
        text, n = mask(m['text'])
        masked += n
        ev = evaluate(text, m.get('_n', 1))
        if not ev['keep'] or ev['score'] < min_keep:
            continue
        if len(text) > max_len:
            continue
        start = max(0, i - ctx_n)
        # stride：同一条目标可以配不同长度的上文，样本更多但不重复刷
        for back in range(ctx_n, ctx_n - stride, -1) if stride > 0 else [ctx_n]:
            ctx = msgs[max(0, i - back):i]
            if not ctx:
                continue
            convo = []
            for c in ctx:
                ct, n2 = mask(c['text'])
                masked += n2
                if not ct:
                    continue
                convo.append(('user' if c['from'] != m['from'] else 'assistant', ct[:max_len]))
            if not convo:
                continue
            user = '\n'.join(f'{("我" if role == "assistant" else "对方")}：{t}' for role, t in convo)
            samples.append({
                'messages': [
                    {'role': 'system', 'content': f'你是{persona}。' + PERSONA_SYS.split('。', 1)[1]},
                    {'role': 'user', 'content': user},
                    {'role': 'assistant', 'content': text},
                ],
                'meta': {'ts': m['ts'], 'from': m['from'], 'kind': ev['kind'], 'score': ev['score'], 'parts': m.get('_n', 1)},
            })
        kept_stat[ev['kind']] = kept_stat.get(ev['kind'], 0) + 1
    return samples, masked, kept_stat


def load_good(path: str, persona: str) -> list[dict]:
    """网上学到的好的一面：{"user":..,"assistant":..} 或 messages 格式"""
    out = []
    with open(path, encoding='utf-8', errors='ignore') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                j = json.loads(line)
            except Exception:
                continue
            if 'messages' in j:
                out.append(j)
                continue
            u = str(j.get('user') or j.get('prompt') or '')
            a = str(j.get('assistant') or j.get('reply') or '')
            if u and a:
                out.append({'messages': [
                    {'role': 'system', 'content': f'你是{persona}。' + PERSONA_SYS.split('。', 1)[1]},
                    {'role': 'user', 'content': u},
                    {'role': 'assistant', 'content': a},
                ]})
    return out


def write_split(samples, out_dir, name, val_ratio):
    os.makedirs(out_dir, exist_ok=True)
    cut = max(1, int(len(samples) * (1 - val_ratio))) if len(samples) > 1 else len(samples)
    paths = {}
    for part, rows in (('train', samples[:cut]), ('val', samples[cut:])):
        p = os.path.join(out_dir, f'{name}.{part}.jsonl')
        with open(p, 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
        paths[part] = (p, len(rows))
    return paths


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--txt', action='append', default=[])
    ap.add_argument('--jsonl', action='append', default=[])
    ap.add_argument('--mom', default='', help='妈妈（启星）：她的发言当 assistant')
    ap.add_argument('--dad', default='', help='爸爸（木囿）：他的发言当 assistant')
    ap.add_argument('--target', default='', help='兼容旧用法，等价于 --mom')
    ap.add_argument('--persona', default='小家')
    ap.add_argument('--ctx', type=int, default=6)
    ap.add_argument('--stride', type=int, default=1, help='每条目标配几档上文长度（越大样本越多）')
    ap.add_argument('--merge-gap', type=int, default=90, help='同一人连发合并窗口（秒）')
    ap.add_argument('--min-score', type=float, default=0.0)
    ap.add_argument('--max-chars', type=int, default=400)
    ap.add_argument('--val-ratio', type=float, default=0.05)
    ap.add_argument('--good', default='', help='“网上学到的好的一面” jsonl（可选）')
    ap.add_argument('--out', default=OUT_ROOT)
    a = ap.parse_args()

    msgs = []
    for p in a.txt:
        msgs += parse_txt(p)
    for p in a.jsonl:
        msgs += load_jsonl(p)
    if not msgs:
        print('没有读到消息：检查 --txt/--jsonl 路径')
        return 1
    print(f'读入 {len(msgs)} 条原始消息')

    merged = merge_utterances(msgs, a.merge_gap)
    print(f'合并连发后 {len(merged)} 句（平均 {len(msgs) / max(1, len(merged)):.2f} 条/句）')

    mom = a.mom or a.target
    results = {}
    if mom:
        s, masked, kinds = build(merged, mom, a.persona, a.ctx, a.max_chars, a.stride, a.min_score)
        print(f'妈妈({mom})：{len(s)} 样本，标签 {kinds}，脱敏 {masked}')
        results['mom'] = s
    if a.dad:
        s, masked, kinds = build(merged, a.dad, a.persona, a.ctx, a.max_chars, a.stride, a.min_score)
        print(f'爸爸({a.dad})：{len(s)} 样本，标签 {kinds}，脱敏 {masked}')
        results['dad'] = s
    if a.good:
        g = load_good(a.good, a.persona)
        print(f'网上好的一面：{len(g)} 样本')
        results['good'] = g

    if not results:
        print('没有生成任何样本：至少给 --mom 或 --dad')
        return 1

    mix = []
    for k, rows in results.items():
        mix += [dict(r, meta=dict(r.get('meta') or {}, source=k)) for r in rows]
    # 按时间打散，避免同一段对话全挤在一起
    mix.sort(key=lambda r: str((r.get('meta') or {}).get('ts') or ''))
    results['mix'] = mix

    os.makedirs(a.out, exist_ok=True)
    stats = {'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'persona': a.persona,
             'raw_messages': len(msgs), 'merged': len(merged), 'ctx': a.ctx, 'stride': a.stride,
             'sources': {}}
    for name, rows in results.items():
        paths = write_split(rows, a.out, name, a.val_ratio)
        stats['sources'][name] = {'total': len(rows),
                                  'train': paths['train'][1], 'val': paths['val'][1],
                                  'avg_chars': round(sum(len(r['messages'][-1]['content']) for r in rows) / max(1, len(rows)), 1)}
        print(f'  {name}: {len(rows)} → {paths["train"][0]}')

    json.dump(stats, open(os.path.join(a.out, 'stats.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
