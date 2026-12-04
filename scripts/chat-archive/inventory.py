#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
inventory.py — 本机聊天数据盘点（离线，只读）

回答一个问题：要把「木囿 / 启星」2023–2026 的微信+QQ 聊天本地备份下来，
本机到底有多少东西、在哪儿、加没加密、大概要跑多久。

用法：
  python scripts/chat-archive/inventory.py
  python scripts/chat-archive/inventory.py --json
"""
from __future__ import annotations

import argparse
import json
import os
import time

WECHAT_ROOTS = [
    r'F:\Programs\Wechat\files\xwechat_files',
    r'C:\Users\Administrator\Documents\WeChat Files',
]
QQ_ROOTS = [
    r'F:\Programs\QQ\files\Tencent Files',
    r'C:\Users\Administrator\Documents\Tencent Files',
]
SIDECAR_MEDIA = ['Image', 'Video', 'Audio', 'FileRecv', 'emoji', 'Emoji', 'attach', 'msg', 'image', 'video', 'voice']


def human(n: float) -> str:
    for u in ['B', 'KB', 'MB', 'GB', 'TB']:
        if n < 1024 or u == 'TB':
            return f'{n:.1f}{u}'
        n /= 1024
    return f'{n:.1f}TB'


def head_of(p: str, n: int = 16) -> bytes:
    try:
        with open(p, 'rb') as f:
            return f.read(n)
    except Exception:
        return b''


def is_plain_sqlite(p: str) -> bool:
    return head_of(p, 15) == b'SQLite format 3'


def walk(root: str, exts=('.db',)):
    out = []
    if not os.path.isdir(root):
        return out
    for dirpath, _dirs, files in os.walk(root):
        for fn in files:
            if fn.lower().endswith(exts) and ('-wal' not in fn and '-shm' not in fn):
                p = os.path.join(dirpath, fn)
                try:
                    out.append((p, os.path.getsize(p), os.path.getmtime(p)))
                except OSError:
                    pass
    return out


def inventory() -> dict:
    rep = {'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'wechat': [], 'qq': [], 'media': [], 'summary': {}}
    for root in WECHAT_ROOTS:
        if not os.path.isdir(root):
            continue
        for acct in sorted(os.listdir(root)):
            acc_dir = os.path.join(root, acct)
            storage = os.path.join(acc_dir, 'db_storage')
            if not os.path.isdir(storage):
                continue
            files = walk(storage)
            files.sort(key=lambda x: -x[1])
            for p, size, mtime in files[:12]:
                rep['wechat'].append({
                    'account': acct, 'file': os.path.basename(p), 'bytes': size,
                    'encrypted': not is_plain_sqlite(p),
                    'mtime': time.strftime('%Y-%m-%d', time.localtime(mtime)),
                    'path': p,
                })
            # 媒体目录
            for mdir in SIDECAR_MEDIA:
                mp = os.path.join(acc_dir, mdir)
                if os.path.isdir(mp):
                    total = 0
                    cnt = 0
                    for dp, _d, fs in os.walk(mp):
                        for fn in fs:
                            try:
                                total += os.path.getsize(os.path.join(dp, fn))
                                cnt += 1
                            except OSError:
                                pass
                    if cnt:
                        rep['media'].append({'platform': 'wechat', 'account': acct, 'dir': mdir,
                                             'files': cnt, 'bytes': total})
    for root in QQ_ROOTS:
        if not os.path.isdir(root):
            continue
        for acct in sorted(os.listdir(root)):
            acc_dir = os.path.join(root, acct)
            if not os.path.isdir(acc_dir):
                continue
            dbs = walk(os.path.join(acc_dir, 'nt_qq', 'nt_db')) if os.path.isdir(os.path.join(acc_dir, 'nt_qq', 'nt_db')) else []
            for p, size, mtime in sorted(dbs, key=lambda x: -x[1])[:10]:
                rep['qq'].append({'account': acct, 'file': os.path.basename(p), 'bytes': size,
                                  'encrypted': not is_plain_sqlite(p),
                                  'mtime': time.strftime('%Y-%m-%d', time.localtime(mtime)), 'path': p})
            legacy = os.path.join(acc_dir, 'Msg3.0.db')
            if os.path.isfile(legacy):
                rep['qq'].append({'account': acct, 'file': 'Msg3.0.db', 'bytes': os.path.getsize(legacy),
                                  'encrypted': not is_plain_sqlite(legacy),
                                  'mtime': time.strftime('%Y-%m-%d', time.localtime(os.path.getmtime(legacy))),
                                  'path': legacy})
            for mdir in ['Image', 'Video', 'Audio', 'FileRecv', 'nt_qq/nt_data/Emoji', 'nt_qq/nt_data/Pic']:
                mp = os.path.join(acc_dir, mdir)
                if os.path.isdir(mp):
                    total = cnt = 0
                    for dp, _d, fs in os.walk(mp):
                        for fn in fs:
                            try:
                                total += os.path.getsize(os.path.join(dp, fn)); cnt += 1
                            except OSError:
                                pass
                    if cnt:
                        rep['media'].append({'platform': 'qq', 'account': acct, 'dir': mdir, 'files': cnt, 'bytes': total})

    db_bytes = sum(x['bytes'] for x in rep['wechat'] + rep['qq'])
    media_bytes = sum(x['bytes'] for x in rep['media'])
    # 解密速度按实测 4096B/页 × ~3000 页/s（Py 纯 CBC）≈ 12MB/s 估
    decrypt_s = db_bytes / (12 * 1024 * 1024)
    rep['summary'] = {
        'db_files': len(rep['wechat']) + len(rep['qq']),
        'db_bytes': db_bytes,
        'db_human': human(db_bytes),
        'media_files': sum(x['files'] for x in rep['media']),
        'media_bytes': media_bytes,
        'media_human': human(media_bytes),
        'est_decrypt_sec': round(decrypt_s, 1),
        'est_decrypt_human': f'{decrypt_s/60:.1f} 分钟',
        'encrypted_db': sum(1 for x in rep['wechat'] + rep['qq'] if x['encrypted']),
    }
    return rep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    r = inventory()
    out = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                       'out', 'chat-archive', 'inventory-%s.json' % time.strftime('%Y%m%d-%H%M%S'))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    json.dump(r, open(out, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2)); return
    print('=' * 74)
    print('本机聊天数据盘点  ' + r['at'])
    print('=' * 74)
    for plat, rows, title in (('wechat', r['wechat'], '微信 4.x'), ('qq', r['qq'], 'QQ NT')):
        print(f'\n— {title} —')
        for x in rows:
            print(f"  {human(x['bytes']):>9}  {x['mtime']}  {'🔒加密' if x['encrypted'] else '明文'}  "
                  f"{x['account']}/{x['file']}")
    if r['media']:
        print('\n— 媒体（图片/视频/语音/文件）—')
        for m in sorted(r['media'], key=lambda x: -x['bytes'])[:12]:
            print(f"  {human(m['bytes']):>9}  {m['files']:>7} 个  {m['platform']}/{m['account']}/{m['dir']}")
    s = r['summary']
    print('\n— 汇总 —')
    print(f"  数据库 {s['db_files']} 个 / {s['db_human']}（其中加密 {s['encrypted_db']} 个）")
    print(f"  媒体 {s['media_files']} 个 / {s['media_human']}")
    print(f"  纯解密耗时估算（12MB/s）：{s['est_decrypt_human']}")
    print(f'\n清单已写入: {out}')


if __name__ == '__main__':
    main()
