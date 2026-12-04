#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
merge-sft.py — 把多路 SFT 产物合成一份最终训练集（本地、离线、可重复）

为什么要合并而不是直接 concat：
  爸爸/妈妈/群聊三路各自独立生成，同一段对话会被不同 ctx 长度反复切片，
  直接拼会重复刷同一条样本 — 小模型最容易被这种重复带成复读机。
  这里按「用户侧末句 + 助手回复」的归一化指纹去重，并保留来源统计，
  方便训练时按 source 做采样权重。

用法：
  python scripts/chat-archive/merge-sft.py --train archive/sft3/private/mix.train.jsonl --train archive/sft3/bot/mom.train.jsonl \
      --val archive/sft3/private/mix.val.jsonl --val archive/sft3/bot/mom.val.jsonl \
      --out archive/sft3/final
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import time


def norm(s: str) -> str:
    return re.sub(r'[\s\u3000，。！？、；：""''（）()\[\]{}~～…—\-]+', '', str(s or '')).lower()


def fingerprint(row: dict) -> str:
    msgs = row.get('messages') or []
    user = next((m.get('content', '') for m in reversed(msgs) if m.get('role') == 'user'), '')
    asst = next((m.get('content', '') for m in reversed(msgs) if m.get('role') == 'assistant'), '')
    raw = norm(user)[-80:] + '|' + norm(asst)
    return hashlib.sha1(raw.encode('utf-8')).hexdigest()


def load(paths: list[str]) -> list[dict]:
    out = []
    for p in paths:
        if not p or not os.path.exists(p):
            print(f'  [跳过] 不存在：{p}')
            continue
        with open(p, encoding='utf-8', errors='ignore') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    j = json.loads(line)
                except Exception:
                    continue
                if not (j.get('messages') and len(j['messages']) >= 2):
                    continue
                out.append(j)
    return out


def dedupe(rows: list[dict]) -> tuple[list[dict], int]:
    seen = set()
    kept = []
    for r in rows:
        fp = fingerprint(r)
        if fp in seen:
            continue
        seen.add(fp)
        kept.append(r)
    return kept, len(rows) - len(kept)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--train', action='append', default=[])
    ap.add_argument('--val', action='append', default=[])
    ap.add_argument('--out', default='archive/sft3/final')
    a = ap.parse_args()

    train = load(a.train)
    val = load(a.val)
    print(f'读入 train={len(train)} val={len(val)}')
    train, dup_t = dedupe(train)
    val, dup_v = dedupe(val)
    # 验证集不能和训练集重复：拿 train 的指纹把 val 里的漏网者剔掉
    tfp = {fingerprint(r) for r in train}
    val = [r for r in val if fingerprint(r) not in tfp]
    print(f'去重后 train={len(train)}（去掉重复 {dup_t}） val={len(val)}（去掉重复 {dup_v + 0}）')

    os.makedirs(a.out, exist_ok=True)
    for name, rows in (('train', train), ('val', val)):
        p = os.path.join(a.out, f'{name}.jsonl')
        with open(p, 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
        print(f'  {name}: {len(rows)} → {p}')

    src = {}
    for r in train:
        s = str((r.get('meta') or {}).get('source') or 'unknown')
        src[s] = src.get(s, 0) + 1
    stats = {
        'at': time.strftime('%Y-%m-%d %H:%M:%S'),
        'train': len(train), 'val': len(val),
        'deduped_train': dup_t, 'by_source': src,
        'avg_reply_chars': round(sum(len(r['messages'][-1]['content']) for r in train) / max(1, len(train)), 1),
    }
    with open(os.path.join(a.out, 'stats.json'), 'w', encoding='utf-8') as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
