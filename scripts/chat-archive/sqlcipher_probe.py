#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
sqlcipher_probe.py — 本机聊天库「钥匙探测 + 解密」原型（全部本地，不联网）

用途：微信 4.x / QQNT 的 message db 都是 SQLCipher 变体。想离线备份聊天记录，
第一步是拿到进程里那把 key（不动网络、不上传任何东西）。

做法：
  1. 用 ReadProcessMemory 扫目标进程的私有内存，只找「db 文件名」附近的内存块
     （连接对象通常把 路径 和 key 放在一起，这样候选量从几千万降到几千）
  2. 对候选 32 字节做 SQLCipher4 校验：PBKDF2-SHA512(raw, salt, 256000, 32)
     → AES-256-CBC 解第一页 → 看是不是 "SQLite format 3\\0"
  3. 命中后可按页解密整库（流式，边解边写，不一次性吃内存）

用法：
  python scripts/chat-archive/sqlcipher_probe.py find --exe Weixin.exe --db <db路径>
  python scripts/chat-archive/sqlcipher_probe.py decrypt --db <db> --key <hex> --out <输出>
"""
from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wt
import hashlib
import os
import struct
import sys
import time

PAGE = 4096
RESERVE = 80
SALT = 16
KDF_ITER = 256000

k32 = ctypes.WinDLL('kernel32', use_last_error=True)
PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400

MEM_COMMIT = 0x1000
PAGE_NOACCESS = 0x01
PAGE_GUARD = 0x100
MEM_PRIVATE = 0x20000
MEM_IMAGE = 0x1000000


class MEMORY_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ('BaseAddress', ctypes.c_void_p),
        ('AllocationBase', ctypes.c_void_p),
        ('AllocationProtect', wt.DWORD),
        ('RegionSize', ctypes.c_size_t),
        ('State', wt.DWORD),
        ('Protect', wt.DWORD),
        ('Type', wt.DWORD),
    ]


def pids_of(exe: str):
    out = []
    import subprocess
    try:
        r = subprocess.run(['tasklist', '/FI', f'IMAGENAME eq {exe}', '/FO', 'CSV', '/NH'],
                           capture_output=True, text=True, timeout=15)
        for line in r.stdout.splitlines():
            parts = [x.strip('"') for x in line.split('","')]
            if len(parts) >= 2 and parts[0].lower() == exe.lower():
                out.append(int(parts[1]))
    except Exception as e:
        print('tasklist 失败:', e)
    return out


def read_regions(pid: int, max_bytes: int = 3 * 1024 ** 3):
    """枚举目标进程可读的私有内存，逐块 yield (base, bytes)"""
    h = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
    if not h:
        raise OSError(f'OpenProcess({pid}) 失败: {ctypes.get_last_error()}')
    addr = 0
    total = 0
    mbi = MEMORY_BASIC_INFORMATION()
    while total < max_bytes:
        got = k32.VirtualQueryEx(wt.HANDLE(h), ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
        if not got:
            break
        size = int(mbi.RegionSize)
        if size <= 0:
            break
        if (mbi.State == MEM_COMMIT and mbi.Type == MEM_PRIVATE
                and (mbi.Protect & PAGE_NOACCESS) == 0 and (mbi.Protect & PAGE_GUARD) == 0):
            buf = ctypes.create_string_buffer(size)
            read = ctypes.c_size_t(0)
            if k32.ReadProcessMemory(wt.HANDLE(h), ctypes.c_void_p(addr), buf, size, ctypes.byref(read)):
                data = buf.raw[:read.value]
                if data:
                    total += len(data)
                    yield addr, data
        addr += size
    k32.CloseHandle(wt.HANDLE(h))


def derive(salt: bytes, raw: bytes) -> bytes:
    return hashlib.pbkdf2_hmac('sha512', raw, salt, KDF_ITER, 32)


def page1_ok(salt: bytes, raw: bytes, cipher_page: bytes, mode: str = 'kdf') -> bool:
    """mode=kdf: SQLCipher 常规(先 PBKDF2)；mode=raw: PRAGMA key="x'..'" 的裸密钥模式(不做 KDF)"""
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        key = raw if mode == 'raw' else derive(salt, raw)
        iv = cipher_page[PAGE - RESERVE:PAGE - RESERVE + 16]
        body = cipher_page[SALT:PAGE - RESERVE]
        dec = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
        pt = dec.update(body) + dec.finalize()
        return pt[:16] == b'SQLite format 3\x00'
    except Exception:
        return False


def collect_candidates(exe: str, needles: list[str], span: int = 0x800, cap: int = 40000) -> list[bytes]:
    """只读内存，收集「db 文件名附近」的 32 字节窗口（不做 KDF，很快）"""
    import re
    hexre = re.compile(rb'[0-9a-fA-F]{64}')
    cands: list[bytes] = []
    seen = set()
    for pid in pids_of(exe):
        try:
            for _base, data in read_regions(pid):
                for nd in needles:
                    for enc in (nd.encode('utf-8'), nd.encode('utf-16le')):
                        start = 0
                        while True:
                            i = data.find(enc, start)
                            if i < 0:
                                break
                            start = i + 1
                            lo, hi = max(0, i - span), min(len(data), i + span)
                            chunk = data[lo:hi]
                            # ① 优先：附近如果有 64 位 hex 串，很可能就是 key（先测它）
                            for m in hexre.finditer(chunk):
                                try:
                                    b = bytes.fromhex(m.group(0).decode())
                                except Exception:
                                    continue
                                if b not in seen:
                                    seen.add(b); cands.insert(0, b)
                            # ② 兜底：附近 1 字节对齐的 32 字节窗口
                            for off in range(0, max(0, len(chunk) - 32)):
                                b = chunk[off:off + 32]
                                if b in seen:
                                    continue
                                seen.add(b); cands.append(b)
                                if len(cands) >= cap:
                                    return cands
        except OSError as e:
            print(f'  pid {pid} 读不了: {e}', flush=True)
    return cands


def _kdf_worker(args):
    salt, head, chunk, halg, iters, reserve = args
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    iv_pos = PAGE - reserve
    iv = head[iv_pos:iv_pos + 16]
    ct = head[SALT:iv_pos]
    if len(ct) < 16:
        return []
    hits = []
    for cand in chunk:
        for it in iters:
            try:
                key = hashlib.pbkdf2_hmac(halg, cand, salt, it, 32)
                d = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
                if d.update(ct[:16]) == b'SQLite format 3\x00':
                    hits.append((cand.hex(), halg, it)); break
            except Exception:
                continue
    return hits


def kdf_scan(exe: str, db_path: str, needles: list[str], page_start: int = 0,
             reserve: int = RESERVE, halg: str = 'sha512', iters=(256000, 64000),
             span: int = 0x800, cap: int = 20000, workers: int = 0) -> list:
    with open(db_path, 'rb') as f:
        f.seek(page_start)
        head = f.read(PAGE)
    salt = head[:SALT]
    t0 = time.time()
    cands = collect_candidates(exe, needles, span, cap)
    print(f'候选 {len(cands)} 个，halg={halg} iters={iters} reserve={reserve}（收集 {time.time()-t0:.1f}s）', flush=True)
    if not cands:
        return []
    import multiprocessing as mp
    n = workers or max(2, (os.cpu_count() or 4) - 2)
    step = 60
    tasks = [(salt, head, cands[i:i + step], halg, iters, reserve) for i in range(0, len(cands), step)]
    found = []
    done = 0
    with mp.Pool(n) as pool:
        for hits in pool.imap_unordered(_kdf_worker, tasks):
            done += step
            if hits:
                found.extend(hits)
                print('★ 命中', hits, flush=True)
                pool.terminate()
                break
            if done % 1200 == 0:
                el = time.time() - t0
                print(f'  …{min(done, len(cands))}/{len(cands)}  {el:.0f}s  预计 {el/max(done,1)*len(cands):.0f}s', flush=True)
    print(f'完成 {time.time()-t0:.0f}s，命中 {len(found)}', flush=True)
    return found


def _verify_chunk(args):
    salt, head, chunk, _idx, mode = args
    hit = []
    for c in chunk:
        try:
            if page1_ok(salt, c, head, mode):
                hit.append(c.hex())
        except Exception:
            pass
    return hit


def _sweep_region(args):
    """在指定进程的一段内存里按步长扫密钥窗口（raw 模式，单块 AES 校验，最便宜）"""
    pid, base, size, salt, head, mode, stride, reserve, keylen = args
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    hits = []
    h = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
    if not h:
        return hits
    try:
        buf = ctypes.create_string_buffer(size)
        read = ctypes.c_size_t(0)
        if not k32.ReadProcessMemory(wt.HANDLE(h), ctypes.c_void_p(base), buf, size, ctypes.byref(read)):
            return hits
        data = buf.raw[:read.value]
        iv_pos = PAGE - reserve
        iv = head[iv_pos:iv_pos + 16]
        blk = head[SALT:SALT + 16]
        n = len(data)
        for off in range(0, n - keylen, stride):
            raw = data[off:off + keylen]
            if len(set(raw)) < 8:      # 低熵窗口直接跳过（省时间）
                continue
            key = raw
            try:
                d = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor().update(blk)
            except Exception:
                continue
            if d == b'SQLite format 3\x00':
                hits.append(raw.hex())
    finally:
        k32.CloseHandle(wt.HANDLE(h))
    return hits


def sweep_memory(exe: str, db_path: str, mode: str = 'raw', stride: int = 8,
                 workers: int = 0, max_mb: int = 900, page_start: int = 0,
                 reserve: int = RESERVE, keylen: int = 32) -> list[str]:
    """全内存粗扫（只适合 raw 裸密钥模式：一次 AES 单块即可判定，非常便宜）

    page_start: 第 1 页在文件里的偏移（QQNT = 1024，标准 SQLite = 0）
    """
    with open(db_path, 'rb') as f:
        f.seek(page_start)
        head = f.read(PAGE)
    salt = head[:SALT]
    n = workers or max(2, (os.cpu_count() or 4) - 2)
    jobs = []
    for pid in pids_of(exe):
        h = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
        if not h:
            print('打不开 pid', pid); continue
        addr = 0
        mbi = MEMORY_BASIC_INFORMATION()
        budget = max_mb * 1024 * 1024
        while budget > 0:
            got = k32.VirtualQueryEx(wt.HANDLE(h), ctypes.c_void_p(addr), ctypes.byref(mbi), ctypes.sizeof(mbi))
            if not got:
                break
            size = int(mbi.RegionSize)
            if size <= 0:
                break
            if (mbi.State == MEM_COMMIT and mbi.Type == MEM_PRIVATE
                    and (mbi.Protect & PAGE_NOACCESS) == 0 and (mbi.Protect & PAGE_GUARD) == 0
                    and size >= 4096 and size <= 256 * 1024 * 1024):
                jobs.append((pid, addr, size, salt, head, mode, stride, reserve, keylen))
                budget -= size
            addr += size
        k32.CloseHandle(wt.HANDLE(h))
    total_mb = sum(j[2] for j in jobs) / 1048576
    print(f'待扫 {len(jobs)} 段 / {total_mb:.0f}MB / {n} 进程并行 / stride={stride}', flush=True)
    t0 = time.time()
    found = []
    import multiprocessing as mp
    with mp.Pool(n) as pool:
        done_mb = 0
        for hits, job in zip(pool.imap_unordered(_sweep_region, jobs), jobs):
            done_mb += job[2] / 1048576
            if hits:
                found.extend(hits)
                print(f'★ 命中 {hits}', flush=True)
                pool.terminate()
                break
        el = time.time() - t0
        print(f'扫完 {done_mb:.0f}MB，用时 {el:.0f}s（{(done_mb/max(el,1)):.1f}MB/s），命中 {len(found)}', flush=True)
    return found


def find_keys(exe: str, db_path: str, needles: list[str], span: int = 0x800,
              cap: int = 40000, workers: int = 0, mode: str = 'kdf') -> list[str]:
    with open(db_path, 'rb') as f:
        head = f.read(PAGE)
    if len(head) < PAGE:
        print('db 太小，跳过'); return []
    salt = head[:SALT]
    t0 = time.time()
    cands = collect_candidates(exe, needles, span, cap)
    print(f'候选 {len(cands)} 个（已去重，耗时 {time.time()-t0:.1f}s），开始并行校验 mode={mode}…', flush=True)
    if not cands:
        return []
    import multiprocessing as mp
    n = workers or max(2, (os.cpu_count() or 4) - 2)
    step = 120
    tasks = [(salt, head, cands[i:i + step], i, mode) for i in range(0, len(cands), step)]
    found: list[str] = []
    done = 0
    with mp.Pool(n) as pool:
        for hit in pool.imap_unordered(_verify_chunk, tasks):
            done += step
            if hit:
                found.extend(hit)
                print(f'★ 命中 key={hit}', flush=True)
                pool.terminate()
                break
            if done % 2400 == 0:
                el = time.time() - t0
                print(f'  …{min(done, len(cands))}/{len(cands)}  已用 {el:.0f}s  预计总 {el/max(done,1)*len(cands):.0f}s', flush=True)
    print(f'校验完成，用时 {time.time()-t0:.1f}s，命中 {len(found)} 把', flush=True)
    return found


def decrypt(db_path: str, key_hex: str, out_path: str) -> dict:
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    raw = bytes.fromhex(key_hex)
    size = os.path.getsize(db_path)
    pages = (size + PAGE - 1) // PAGE
    t0 = time.time()
    with open(db_path, 'rb') as src, open(out_path, 'wb') as dst:
        head = src.read(PAGE)
        salt = head[:SALT]
        key = derive(salt, raw)
        for n in range(pages):
            if n == 0:
                page = head
                off, iv_pos = SALT, PAGE - RESERVE
            else:
                page = src.read(PAGE)
                if len(page) < PAGE:
                    page = page + b'\x00' * (PAGE - len(page))
                off, iv_pos = 0, PAGE - RESERVE
            iv = page[iv_pos:iv_pos + 16]
            if len(iv) < 16:
                dst.write(b'\x00' * PAGE); continue
            body = page[off:iv_pos]
            try:
                dec = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
                dst.write(dec.update(body) + dec.finalize())
                dst.write(b'\x00' * (PAGE - len(body)))
            except Exception:
                dst.write(b'\x00' * PAGE)
    return {'pages': pages, 'ms': int((time.time() - t0) * 1000), 'out': out_path}


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd')
    f = sub.add_parser('find')
    f.add_argument('--exe', default='Weixin.exe')
    f.add_argument('--db', required=True)
    f.add_argument('--needle', action='append', default=[])
    f.add_argument('--span', type=int, default=0x800)
    f.add_argument('--limit', type=int, default=40000)
    f.add_argument('--workers', type=int, default=0)
    f.add_argument('--mode', choices=['kdf', 'raw', 'both'], default='both')
    s = sub.add_parser('sweep')
    s.add_argument('--exe', default='Weixin.exe')
    s.add_argument('--db', required=True)
    s.add_argument('--mode', choices=['raw'], default='raw')
    s.add_argument('--stride', type=int, default=8)
    s.add_argument('--workers', type=int, default=0)
    s.add_argument('--max-mb', type=int, default=900)
    s.add_argument('--page-start', type=int, default=0)
    s.add_argument('--reserve', type=int, default=RESERVE)
    s.add_argument('--keylen', type=int, default=32)
    k = sub.add_parser('kdfscan')
    k.add_argument('--exe', default='QQ.exe')
    k.add_argument('--db', required=True)
    k.add_argument('--needle', action='append', default=[])
    k.add_argument('--page-start', type=int, default=1024)
    k.add_argument('--reserve', type=int, default=48)
    k.add_argument('--halg', default='sha1')
    k.add_argument('--iters', default='4000,64000')
    k.add_argument('--span', type=int, default=0x800)
    k.add_argument('--limit', type=int, default=20000)
    k.add_argument('--workers', type=int, default=0)
    d = sub.add_parser('decrypt')
    d.add_argument('--db', required=True)
    d.add_argument('--key', required=True)
    d.add_argument('--out', required=True)
    a = ap.parse_args()
    if a.cmd == 'find':
        needles = a.needle or [os.path.basename(a.db)]
        modes = ['raw', 'kdf'] if a.mode == 'both' else [a.mode]
        keys = []
        for m in modes:
            keys += find_keys(a.exe, a.db, needles, a.span, a.limit, a.workers, m)
            if keys:
                break
        for k in keys:
            print('KEY', k)
    elif a.cmd == 'kdfscan':
        needles = a.needle or [os.path.basename(a.db), 'nt_msg.db', 'message_0.db']
        iters = tuple(int(x) for x in a.iters.split(',') if x.strip())
        hits = kdf_scan(a.exe, a.db, needles, a.page_start, a.reserve, a.halg, iters,
                        a.span, a.limit, a.workers)
        for h in hits:
            print('KEY', h)
    elif a.cmd == 'sweep':
        keys = sweep_memory(a.exe, a.db, a.mode, a.stride, a.workers, a.max_mb, a.page_start,
                            a.reserve, a.keylen)
        for k in keys:
            print('KEY', k)
    elif a.cmd == 'decrypt':
        print(decrypt(a.db, a.key, a.out))
    else:
        ap.print_help()


if __name__ == '__main__':
    sys.exit(main())
