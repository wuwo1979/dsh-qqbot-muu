#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""extract-memory.py — 只读导出 memory.db 里的明文素材（给 SFT 用）

为什么单独一个脚本：
  memory.db 里 mem.text 是 AES-256-GCM 加密的（enc1: 前缀），SQL 直接查出来是乱码；
  但模型真正需要的是「他是谁 / 她怎么说人话 / 我们之间是什么关系」，
  这些都在 mem(fact/event/preference/relation)、persona(slice 摘要)、belief(好感度) 里。
  所以这里只做一件事：解密 + 分门别类写成 jsonl，**绝不写回原库、绝不改原库**。

产物（默认 archive/sft4/src/）：
  memory.jsonl   解密后的记忆条目（scope/kind/subj/text/ts/tags）
  persona.jsonl  persona 表（slice 摘要 / 设定条目）
  belief.json    好感度/幽默感等连续量
  chat.jsonl     chat 表导出（明文，含 dir=in/out，供交叉校验导出文件是否漏消息）

用法：
  python scripts/chat-archive/extract-memory.py
  python scripts/chat-archive/extract-memory.py --db F:\\qqbot\\dshqqbot\\.qqbot\\memory.db --out archive/sft4/src
"""
from __future__ import annotations

import argparse
import base64
import collections
import json
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ENC_PREFIX = 'enc1:'
IV_LEN, TAG_LEN = 12, 16


def load_key(db_path: str):
    """密钥固定落在 {root}/.qqbot/secrets/memory.key（64 位 hex）"""
    root = os.path.dirname(os.path.dirname(os.path.abspath(db_path)))
    p = os.path.join(root, '.qqbot', 'secrets', 'memory.key')
    if not os.path.exists(p):
        return None, p
    hex_ = open(p, encoding='utf-8').read().strip()
    if len(hex_) != 64:
        return None, p
    return bytes.fromhex(hex_), p


def make_dec(key):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if not key:
        return lambda s: '' if str(s or '').startswith(ENC_PREFIX) else str(s or '')
    aes = AESGCM(key)

    def dec(stored):
        s = str(stored or '')
        if not s.startswith(ENC_PREFIX):
            return s
        try:
            buf = base64.b64decode(s[len(ENC_PREFIX):])
            # 存储顺序是 iv(12) + tag(16) + 密文；AESGCM 要的是 (密文 + tag)
            iv, tag, body = buf[:IV_LEN], buf[IV_LEN:IV_LEN + TAG_LEN], buf[IV_LEN + TAG_LEN:]
            return aes.decrypt(iv, body + tag, None).decode('utf-8')
        except Exception:
            return ''
    return dec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', default=os.path.join(ROOT, 'dshqqbot', '.qqbot', 'memory.db'))
    ap.add_argument('--out', default=os.path.join(ROOT, 'archive', 'sft4', 'src'))
    a = ap.parse_args()

    if not os.path.exists(a.db):
        print('数据库不存在：', a.db)
        return 1
    os.makedirs(a.out, exist_ok=True)

    key, key_path = load_key(a.db)
    dec = make_dec(key)
    print(f'密钥：{key_path} → {"已加载" if key else "缺失（密文将输出为空串）"}')

    con = sqlite3.connect(f'file:{a.db}?mode=ro', uri=True)   # 只读打开，物理上不可能改库
    con.row_factory = sqlite3.Row
    cur = con.cursor()

    tags = collections.defaultdict(list)
    try:
        for r in cur.execute('select scope, name, mem_id from mem_tag'):
            tags[(r['scope'], r['mem_id'])].append(r['name'])
    except sqlite3.Error:
        pass

    rows, empty = [], 0
    for r in cur.execute('select id, scope, kind, subj, text, ts, priority, pinned_at from mem order by ts'):
        t = dec(r['text']).strip()
        if not t:
            empty += 1
            continue
        rows.append({'id': r['id'], 'scope': r['scope'], 'kind': r['kind'], 'subj': r['subj'],
                     'text': t, 'ts': r['ts'], 'priority': r['priority'] or 0,
                     'pinned': bool(r['pinned_at']), 'tag': tags.get((r['scope'], r['id']), [])})

    with open(os.path.join(a.out, 'memory.jsonl'), 'w', encoding='utf-8') as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + '\n')

    persona = []
    for r in cur.execute('select id, scope, ckey, cvalue, weight, ts from persona order by ts'):
        v = dec(r['cvalue']).strip()   # persona 通常是明文，密文也能解
        if v:
            persona.append({'id': r['id'], 'scope': r['scope'], 'ckey': r['ckey'],
                            'cvalue': v, 'weight': r['weight'], 'ts': r['ts']})
    with open(os.path.join(a.out, 'persona.jsonl'), 'w', encoding='utf-8') as f:
        for r in persona:
            f.write(json.dumps(r, ensure_ascii=False) + '\n')

    belief = [dict(r) for r in cur.execute('select * from belief')]
    json.dump(belief, open(os.path.join(a.out, 'belief.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)

    chats = []
    for r in cur.execute('select scope, ts, dir, sender, kind, text from chat order by ts'):
        t = dec(r['text']).strip()
        if t and r['kind'] in (None, '', 'text'):
            chats.append({'scope': r['scope'], 'ts': r['ts'], 'dir': r['dir'],
                          'sender': r['sender'], 'text': t})
    with open(os.path.join(a.out, 'chat.jsonl'), 'w', encoding='utf-8') as f:
        for r in chats:
            f.write(json.dumps(r, ensure_ascii=False) + '\n')

    stat = {'mem_total': len(rows), 'mem_empty_or_failed': empty,
            'by_kind': dict(collections.Counter(r['kind'] for r in rows).most_common()),
            'persona': len(persona), 'belief': len(belief), 'chat': len(chats)}
    json.dump(stat, open(os.path.join(a.out, 'extract-stats.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    print(json.dumps(stat, ensure_ascii=False, indent=2))
    print('输出目录：', os.path.abspath(a.out))
    return 0


if __name__ == '__main__':
    sys.exit(main())
