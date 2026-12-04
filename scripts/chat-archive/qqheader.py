#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""qqheader.py — 直接拿 nt_msg.db 头部字段试所有可能（密钥可能就写在头里）"""
import base64, hashlib, itertools, os, re, sys

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

P = r'F:\Programs\QQ\files\Tencent Files\2394482710\nt_qq\nt_db\nt_msg.db'
MAGIC = b'SQLite format 3\x00'


def dec(key, iv, ct):
    d = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    return d.update(ct) + d.finalize()


def main(p=P):
    data = open(p, 'rb').read(16384)
    size = os.path.getsize(p)
    print('size', size, 'size%4096', size % 4096)
    m = re.search(rb'([0-9a-f]{128})', data[:400])
    if not m:
        print('没找到 128 hex'); return
    hx = m.group(1).decode()
    print('128hex @', m.start())
    raw = bytes.fromhex(hx)
    a, b = raw[:32], raw[32:]
    print('a=', a.hex())
    print('b=', b.hex())
    print('b == a^0x3a ?', b == bytes(x ^ 0x3a for x in a))
    print('b == a^0x3a(first16 only) ?', b[:16] == bytes(x ^ 0x3a for x in a[:16]))

    # 候选密钥来源
    keys = {
        'a32': a, 'b32': b, 'a16x2': a[:16] + a[:16],
        'hex_a': a, 'hex_b': b,
    }
    # 也试 KDF：passphrase = 128hex 字符串 / a / b，salt = a/b/文件前16
    salts = {'a': a, 'b': b}

    # 页起始候选
    page_starts = [0, 157, 4096]
    reserves = [16, 48, 80]
    hit = None
    for name, k in keys.items():
        for ps in page_starts:
            for r in reserves:
                for (sn, salt) in salts.items():
                    iv_pos = ps + 4096 - r
                    if iv_pos + 16 > len(data):
                        continue
                    iv = data[iv_pos:iv_pos + 16]
                    ct = data[ps + 16:iv_pos]
                    if len(ct) < 16:
                        continue
                    try:
                        if dec(k, iv, ct[:16]) == MAGIC:
                            hit = ('rawkey', name, ps, r, sn); break
                    except Exception:
                        pass
                if hit:
                    break
            if hit:
                break
        if hit:
            break

    if not hit:
        # KDF 组合（少量）
        cnt = 0
        for pname, pw in (('hex128', hx.encode()), ('a', a), ('b', b), ('hexA', a.hex().encode()), ('hexB', b.hex().encode())):
            for sn, salt in salts.items():
                for it in (4000, 64000, 256000):
                    for hl in ('sha1', 'sha512'):
                        try:
                            k = hashlib.pbkdf2_hmac(hl, pw, salt, it, 32)
                        except Exception:
                            continue
                        cnt += 1
                        for ps in page_starts:
                            for r in reserves:
                                iv_pos = ps + 4096 - r
                                if iv_pos + 16 > len(data):
                                    continue
                                iv = data[iv_pos:iv_pos + 16]
                                ct = data[ps + 16:iv_pos]
                                if len(ct) < 16:
                                    continue
                                try:
                                    if dec(k, iv, ct[:16]) == MAGIC:
                                        hit = ('kdf', pname, sn, it, hl, ps, r); break
                                except Exception:
                                    pass
                            if hit:
                                break
                        if hit:
                            break
                    if hit:
                        break
                if hit:
                    break
            if hit:
                break
        print('KDF 试了', cnt, '组')

    print('HIT:', hit if hit else '无')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else P)
