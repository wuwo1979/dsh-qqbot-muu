#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""import-web-dialog.py — 把网上下载的中文对话（GLM open dialogue 镜像）洗成本地同格式样本，并与本地数据合并。

为什么需要：
  本地数据库切出来的样本量有限（style-only + 双人来源 ≈ 1474 条），模型容易"背配对"。
  按主人要求：本地为主体，网络上再补 ~1400 条优质短对话，然后只训一次。

数据形态（valid_all_df.csv）：
  source_text = "根据上下文，得到后续的对话： 上下文：A[SEP]B[SEP]"   target_text = 下一句回复
  ⇒ 取 [SEP] 切出来的最后 1~2 句当上文，target_text 当回复。

产出： archive/sft4/dataset-style6/{train,val}.jsonl + stats.json
"""
from __future__ import annotations

import csv
import json
import os
import random
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WEB_CSV = os.path.join(ROOT, 'archive', 'sft4', 'web', 'glm-dialog-valid.csv')
LOCAL_DIR = os.path.join(ROOT, 'archive', 'sft4', 'dataset-local-v2')
OUT_DIR = os.path.join(ROOT, 'archive', 'sft4', 'dataset-style6')
WEB_MAX = 1400

BAD = re.compile(r'(上下文|答案|\[SEP\]|https?://|\{|\}|<[^>]{1,10}>|翻译)')
CJK = re.compile(r'[\u4e00-\u9fa5]')


def clean(s: str) -> str:
    s = str(s or '').replace('\r', ' ').replace('\n', ' ').strip().strip('"')
    s = re.sub(r'\s+', ' ', s)
    return s


def web_samples(system: str) -> list[dict]:
    out, seen = [], set()
    with open(WEB_CSV, encoding='utf-8', errors='ignore', newline='') as f:
        for row in csv.DictReader(f):
            src = clean(row.get('source_text', ''))
            tgt = clean(row.get('target_text', ''))
            if not src or not tgt:
                continue
            if len(tgt) < 2 or len(tgt) > 30:
                continue
            if BAD.search(tgt) or not CJK.search(tgt):
                continue
            # "上下文：" 之后的才是真正的对话内容
            body = src.split('上下文：')[-1]
            turns = [clean(x) for x in body.split('[SEP]') if clean(x)]
            turns = [t for t in turns if 1 <= len(t) <= 40 and not BAD.search(t)]
            if not turns:
                continue
            ctx = '\n'.join(turns[-2:])
            sig = (ctx[-16:], tgt)
            if sig in seen:
                continue
            seen.add(sig)
            out.append({
                'messages': [
                    {'role': 'system', 'content': system},
                    {'role': 'user', 'content': ctx},
                    {'role': 'assistant', 'content': tgt},
                ],
                'meta': {'src': 'web:glm-dialog', 'len': len(tgt), 'turns': 1, 'view': 'web'},
            })
            if len(out) >= WEB_MAX:
                break
    return out


def main() -> None:
    sys_txt = os.path.join(LOCAL_DIR, 'system.txt')
    if not os.path.exists(sys_txt):
        print('缺 system.txt，先跑 build-sft-v4.py --out dataset-local-v2')
        return
    system = open(sys_txt, encoding='utf-8').read().strip()

    local = []
    for part in ('train', 'val'):
        p = os.path.join(LOCAL_DIR, part + '.jsonl')
        if os.path.exists(p):
            with open(p, encoding='utf-8') as f:
                local += [json.loads(x) for x in f if x.strip()]
    web = web_samples(system)
    print(f'本地 {len(local)} 条 / 网络 {len(web)} 条')

    allx = local + web
    random.Random(42).shuffle(allx)
    n_val = max(40, int(len(allx) * 0.03))
    val, train = allx[:n_val], allx[n_val:]

    os.makedirs(OUT_DIR, exist_ok=True)
    for name, rows in (('train', train), ('val', val)):
        with open(os.path.join(OUT_DIR, name + '.jsonl'), 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
    lens = sorted(len(r['messages'][-1]['content']) for r in train)
    stats = {
        'train': len(train), 'val': len(val), 'web': len(web), 'local': len(local),
        'len_p50': lens[len(lens) // 2], 'len_p95': lens[int(len(lens) * 0.95)],
        'web_ratio': round(len(web) / max(1, len(allx)), 3),
    }
    with open(os.path.join(OUT_DIR, 'stats.json'), 'w', encoding='utf-8') as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)
    print(stats)


if __name__ == '__main__':
    main()
