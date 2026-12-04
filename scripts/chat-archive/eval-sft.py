#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""eval-sft.py — 训练集体检：自动指标 + 分层抽样（给人看的那一份）

为什么要两步：
  自动指标只能证明"没有脏东西"（标签回显/链接/广告/刷屏/自我复读），
  证明不了"这话像人说的"。所以这里既算指标，也按类别抽一批样本落成 txt，
  由人逐条打勾 —— 可用率是人给的，不是脚本编的。

分层维度（每层抽 6 条）：
  A 私聊·极短(<=6)   B 私聊·短(7-20)    C 私聊·中(21-60)   D 私聊·长(>60)
  E 群聊·带说话人前缀  F 情绪类(抱怨/累/烦)  G 问答类(含问号/疑问)  H 连发合并(parts>=2)

用法：
  python scripts/chat-archive/eval-sft.py
  python scripts/chat-archive/eval-sft.py --data archive/sft4/dataset --out archive/sft4/eval
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import os
import random
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

INJECT = re.compile(r'\[(?:历史|信条|印象|成长|状态|别重复|手边|旧识|设定|关系|记忆)\]|\[/')
URL = re.compile(r'https?://|todesk|远程控制|兑换码|卡池|优惠券', re.I)
SPAM = re.compile(r'([^\s哈呵嘿啊呀哦嗯呜嗷嘛诶额])\1{7,}')
BOT_SELF = re.compile(r'本鲸|咕噜')
QA_RE = re.compile(r'[?？]|吗|呢|怎么|为啥|为什么|是不是')
EMO_RE = re.compile(r'累|难受|烦|哭|生气|委屈|害怕|难过|睡不着|崩溃|压力|想')
MARKDOWN = re.compile(r'(\*\*|```|^#|^- |\||<[a-z/])', re.M)


def load(path):
    rows = []
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def cut(cat, row):
    msgs = row['messages']
    sysm = msgs[0]['content']
    turns = msgs[1:-1]
    tgt = msgs[-1]['content']
    body = '\n'.join(('[对方] ' if t['role'] == 'user' else '[她]   ') + t['content'].replace('\n', ' / ')
                     for t in turns)
    meta = row.get('meta') or {}
    return (f'--- {cat} | {meta.get("scope", "?")} | 说话人={meta.get("from", "?")} | '
            f'{meta.get("ts", "")} | 上文{len(turns)}轮\n{body}\n[答]   {tgt}\n')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.path.join(ROOT, 'archive', 'sft4', 'dataset'))
    ap.add_argument('--out', default=os.path.join(ROOT, 'archive', 'sft4', 'eval'))
    ap.add_argument('--per-cat', type=int, default=6)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    train = load(os.path.join(a.data, 'train.jsonl'))
    val = load(os.path.join(a.data, 'val.jsonl'))

    lens, turns, kinds = [], [], collections.Counter()
    hits = collections.Counter()
    dup = collections.Counter()
    for r in train:
        m = r['messages']
        asst = m[-1]['content']
        lens.append(len(asst))
        turns.append(len(m) - 2)
        if QA_RE.search(asst):
            kinds['question'] += 1
        elif EMO_RE.search(asst):
            kinds['emotion'] += 1
        elif len(asst) <= 2:
            kinds['ack'] += 1
        else:
            kinds['info'] += 1
        for name, pat in (('inject', INJECT), ('url_ad', URL), ('spam', SPAM),
                          ('bot_self', BOT_SELF), ('markdown', MARKDOWN)):
            if pat.search(asst):
                hits[name] += 1
        # 答案复读了上文里同一句话 = 模型会学成复读机
        for t in m[1:-1]:
            if t['role'] == 'user' and asst.strip() and asst.strip() in t['content']:
                hits['echo_user'] += 1
                break
        dup[hashlib.sha1(re.sub(r'\s+', '', asst).encode()).hexdigest()] += 1

    lens.sort()
    n = len(train)
    auto = {
        'train': n, 'val': len(val),
        'avg_turns': round(sum(turns) / max(1, n), 2),
        'target_len': {'avg': round(sum(lens) / max(1, n), 1),
                       'p50': lens[n // 2], 'p90': lens[int(n * 0.9)], 'max': lens[-1]},
        'kinds': dict(kinds),
        'contamination': {k: round(v * 100.0 / max(1, n), 2) for k, v in hits.items()},
        'dup_ratio': round(sum(v - 1 for v in dup.values() if v > 1) * 100.0 / max(1, n), 2),
        'system_chars': len(train[0]['messages'][0]['content']),
    }
    json.dump(auto, open(os.path.join(a.out, 'auto-stats.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    print(json.dumps(auto, ensure_ascii=False, indent=2))

    # ── 分层抽样 ──
    buckets = collections.defaultdict(list)
    for r in train:
        msgs = r['messages']
        asst = msgs[-1]['content']
        meta = r.get('meta') or {}
        L = len(asst)
        is_group = str(meta.get('scope', '')).startswith('group')
        if is_group:
            buckets['E 群聊'].append(r)
        elif L <= 6:
            buckets['A 私聊极短'].append(r)
        elif L <= 20:
            buckets['B 私聊短'].append(r)
        elif L <= 60:
            buckets['C 私聊中'].append(r)
        else:
            buckets['D 私聊长'].append(r)
        if EMO_RE.search(asst) or EMO_RE.search(' '.join(t['content'] for t in msgs[1:-1] if t['role'] == 'user')):
            buckets['F 情绪'].append(r)
        if QA_RE.search(asst):
            buckets['G 问答'].append(r)
        if (meta.get('parts') or 1) >= 2:
            buckets['H 连发合并'].append(r)

    rnd = random.Random(20261204)
    with open(os.path.join(a.out, 'samples.txt'), 'w', encoding='utf-8') as f:
        for cat in sorted(buckets):
            pool = buckets[cat]
            pick = rnd.sample(pool, min(a.per_cat, len(pool)))
            f.write(f'\n########## {cat}（共 {len(pool)} 条，抽 {len(pick)} 条）\n')
            for row in pick:
                f.write(cut(cat, row))
    print('抽样 →', os.path.join(a.out, 'samples.txt'))
    print('类别规模：', {k: len(v) for k, v in sorted(buckets.items())})
    return 0


if __name__ == '__main__':
    sys.exit(main())
