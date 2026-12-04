#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""qqkey2.py — 从 QQ 进程内存里捞出「口令串」并做 SQLCipher 组合校验（本地只读）

思路（2026-12-02 晚）：QQNT 的 nt_msg.db 页 1 在偏移 1024，前 16 字节是盐（与
nt_msg.db-first.material 完全一致）。裸密钥模式全内存扫已排除，那它就是用
WCDB/SQLCipher 的「口令」模式 —— 口令很可能以 32/64 位 hex 字符串躺在内存里。
先把这种字符串全捞出来（数量少），再挨个 KDF 校验。
"""
from __future__ import annotations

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
DB = r'F:\Programs\QQ\files\Tencent Files\2394482710\nt_qq\nt_db\nt_msg.db'
PAGE_START = 1024


def collect_hex_strings(exe: str, minlen: int = 16, maxlen: int = 128, cap: int = 200000):
    """收集内存里长度在 [minlen,maxlen] 之间的 hex 字符串（ASCII 与 UTF-16LE 都收）"""
    pat = re.compile(rb'(?<![0-9a-fA-F])[0-9a-fA-F]{%d,%d}(?![0-9a-fA-F])' % (minlen, maxlen))
    out = {}
    for pid in sp.pids_of(exe):
        try:
            for _b, data in sp.read_regions(pid):
                for m in pat.finditer(data):
                    s = m.group(0).decode('ascii', 'ignore')
                    out.setdefault(s, 0)
                    out[s] += 1
                # UTF-16LE：b'a\0b\0c\0'
                for m in re.finditer(rb'(?:[0-9a-fA-F]\x00){%d,%d}' % (minlen, maxlen), data):
                    s = m.group(0).decode('utf-16le', 'ignore')
                    out.setdefault(s, 0)
                    out[s] += 1
                if len(out) > cap:
                    return out
        except OSError:
            continue
    return out


def varint_ok(buf, i):
    v = 0; s = 0
    while True:
        c = buf[i]; i += 1; v |= (c & 0x7f) << s; s += 7
        if not c & 0x80:
            return v, i


def try_one(args):
    (pw, head, combos) = args
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    salt = head[:16]
    for (halg, it, reserve) in combos:
        try:
            key = hashlib.pbkdf2_hmac(halg, pw, salt, it, 32)
        except Exception:
            continue
        iv_pos = PAGE - reserve
        iv = head[iv_pos:iv_pos + 16]
        ct = head[16:iv_pos]
        if len(ct) < 16:
            continue
        try:
            d = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
            if d.update(ct[:16]) == MAGIC:
                return (pw.decode('ascii', 'ignore'), halg, it, reserve)
        except Exception:
            pass
    return None


def main():
    with open(DB, 'rb') as f:
        f.seek(PAGE_START)
        head = f.read(PAGE)
    print('salt:', head[:16].hex(), flush=True)
    t0 = time.time()
    strings = collect_hex_strings('QQ.exe')
    print(f'内存里 hex 串 {len(strings)} 个（去重后），{time.time()-t0:.1f}s', flush=True)
    lens = {}
    for s in strings:
        lens[len(s)] = lens.get(len(s), 0) + 1
    print('长度分布:', dict(sorted(lens.items())[:12]), flush=True)

    # 优先：16/32/64 字节对应的 hex 长度（32/64/128）
    cands = [s for s in strings if len(s) in (32, 64, 128)]
    print('候选口令', len(cands), '个', flush=True)
    combos = [('sha1', 64000, 48), ('sha512', 64000, 80), ('sha512', 256000, 80), ('sha1', 4000, 48)]
    import multiprocessing as mp
    tasks = [(s.encode(), head, combos) for s in cands]
    hit = None
    with mp.Pool(max(2, (os.cpu_count() or 4) - 2)) as pool:
        for i, r in enumerate(pool.imap_unordered(try_one, tasks, chunksize=8)):
            if r:
                hit = r; break
            if (i + 1) % 200 == 0:
                print(f'  {i+1}/{len(cands)} … {time.time()-t0:.0f}s', flush=True)
        pool.terminate()
    print('命中:', hit if hit else '无', f'（{time.time()-t0:.0f}s）')


if __name__ == '__main__':
    main()
