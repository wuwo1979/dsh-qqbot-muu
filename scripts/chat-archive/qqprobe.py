#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
qqprobe.py — QQNT 数据库「密钥 + 布局」联合探测（本地只读）

QQNT 的 nt_msg.db 头 16 字节是 "SQLite header 3\\0"（不是标准 SQLite 头，也不是盐）。
社区实现各有说法，所以这里不猜：把「候选密钥」×「常见 SQLCipher 布局」全试一遍，
用已知明文 "SQLite format 3\\0" 判定。

用法：
  python scripts/chat-archive/qqprobe.py --exe QQ.exe --db <nt_msg.db> [--max-kdf 400]
"""
from __future__ import annotations

import argparse
import ctypes
import hashlib
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sqlcipher_probe as sp  # noqa: E402

PAGE = 4096
MAGIC = b'SQLite format 3\x00'


def dec_block(key: bytes, iv: bytes, ct: bytes) -> bytes:
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    d = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    return d.update(ct) + d.finalize()


def layouts(head: bytes):
    """(名字, 页偏移, 盐, 保留区) —— 保留区=页面末尾 IV+HMAC 的字节数"""
    return [
        ('std80', 0, head[0:16], 80),
        ('hdr16+80', 16, head[16:32], 80),
        ('std48', 0, head[0:16], 48),
        ('hdr16+48', 16, head[16:32], 48),
        ('std16', 0, head[0:16], 16),
        ('hdr16+16', 16, head[16:32], 16),
    ]


def try_key(head: bytes, key: bytes, label: str = '') -> str | None:
    """返回命中的布局名，未命中返回 None"""
    for name, off, salt, reserve in layouts(head):
        iv_pos = PAGE - reserve
        if iv_pos <= off or iv_pos + 16 > PAGE:
            continue
        iv = head[iv_pos:iv_pos + 16]
        ct = head[off:iv_pos]
        try:
            if dec_block(key, iv, ct[:16]) == MAGIC:
                return f'{name}{label}'
        except Exception:
            pass
    return None


def collect(exe: str, needles: list[str], span: int, cap: int):
    """收集候选：hex 串优先（key 常以 64 位 hex 存在内存里），其余是 32 字节窗口"""
    hexc, raws, seen = [], [], set()
    hexre = re.compile(rb'[0-9a-fA-F]{64}')
    for pid in sp.pids_of(exe):
        try:
            for _b, data in sp.read_regions(pid):
                for nd in needles:
                    for enc in (nd.encode('utf-8'), nd.encode('utf-16le')):
                        st = 0
                        while True:
                            i = data.find(enc, st)
                            if i < 0:
                                break
                            st = i + 1
                            lo, hi = max(0, i - span), min(len(data), i + span)
                            chunk = data[lo:hi]
                            for m in hexre.finditer(chunk):
                                try:
                                    b = bytes.fromhex(m.group(0).decode())
                                except Exception:
                                    continue
                                if b not in seen:
                                    seen.add(b); hexc.append(b)
                            for o in range(0, max(0, len(chunk) - 32), 8):
                                b = chunk[o:o + 32]
                                if b not in seen:
                                    seen.add(b); raws.append(b)
                                    if len(raws) >= cap:
                                        return hexc, raws
        except OSError:
            continue
    return hexc, raws


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--exe', default='QQ.exe')
    ap.add_argument('--db', required=True)
    ap.add_argument('--needle', action='append', default=[])
    ap.add_argument('--span', type=int, default=4096)
    ap.add_argument('--cap', type=int, default=30000)
    ap.add_argument('--max-kdf', type=int, default=400)
    a = ap.parse_args()

    with open(a.db, 'rb') as f:
        head = f.read(PAGE)
    print('头 16 字节:', head[:16].hex(), repr(head[:16]))
    needles = a.needle or [os.path.basename(a.db), 'nt_msg.db']
    print('进程:', sp.pids_of(a.exe))
    t0 = time.time()
    hexc, raws = collect(a.exe, needles, a.span, a.cap)
    print(f'候选: hex {len(hexc)} 个 / 裸窗口 {len(raws)} 个（{time.time()-t0:.1f}s）', flush=True)

    hit = None
    # ① 裸密钥模式（便宜，先把所有候选过一遍）
    for b in hexc + raws:
        r = try_key(head, b, '(raw)')
        if r:
            hit = (r, b.hex()); break
    print('raw 模式:', '命中 ' + str(hit) if hit else '未命中', flush=True)

    # ② KDF 模式（贵，只试 hex 候选和前 N 个裸窗口）
    if not hit:
        tried = 0
        for b in (hexc + raws)[:max(1, a.max_kdf)]:
            for it in (256000, 64000, 4000):
                for off, reserve in ((0, 80), (16, 80), (0, 48), (16, 48)):
                    salt = head[0:16]
                    try:
                        key = hashlib.pbkdf2_hmac('sha512', b, salt, it, 32)
                    except Exception:
                        continue
                    r = try_key(head, key, f'(kdf{it})')
                    if r:
                        hit = (r, b.hex()); break
                if hit:
                    break
            tried += 1
            if hit:
                break
            if tried % 20 == 0:
                print(f'  kdf {tried} 个候选… {time.time()-t0:.0f}s', flush=True)
        print('kdf 模式:', '命中 ' + str(hit) if hit else '未命中', flush=True)
    if hit:
        print('KEY', hit[1], 'LAYOUT', hit[0])


if __name__ == '__main__':
    main()
