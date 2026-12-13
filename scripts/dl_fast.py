# -*- coding: utf-8 -*-
"""dl_fast.py —— 多线程分段下载模型文件（hf-mirror 单连接只有 ~3MB/s，4 段能到 10MB+）。

做法：HEAD 拿长度 → 均分 N 段 → 每段一个线程发 Range 请求写 part 文件 →
全部完成后按序拼接 → 校验大小。断点：part 文件存在且大小等于该段长度就跳过。

用法:
  python scripts/dl_fast.py --repo OnomaAIResearch/Illustrious-XL-v2.0 \
      --file Illustrious-XL-v2.0.safetensors --dest services/comfyui/ComfyUI/models/checkpoints
"""
import argparse
import os
import sys
import threading
import time
import urllib.request

UA = {"User-Agent": "qqbot/1.0"}
LOCK = threading.Lock()
DONE = {"bytes": 0}


def head_size(url):
    req = urllib.request.Request(url, method="HEAD", headers=UA)
    with urllib.request.urlopen(req, timeout=30) as r:
        return int(r.headers.get("Content-Length") or 0)


def fetch(url, start, end, path, total):
    """一个分段。hf-mirror 会偶发 read 超时，单次失败不能直接放弃（否则分段
    变成短文件，拼出来就是坏文件还没人发现），所以按已下载字节数续传重试。"""
    span = end - start + 1
    have = os.path.getsize(path) if os.path.exists(path) else 0
    with LOCK:
        DONE["bytes"] += min(have, span)
    for _ in range(50):
        have = os.path.getsize(path) if os.path.exists(path) else 0
        if have >= span:
            return
        headers = dict(UA)
        headers["Range"] = "bytes=%d-%d" % (start + have, end)
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=120) as r, open(path, "ab") as f:
                while True:
                    buf = r.read(4 * 1024 * 1024)
                    if not buf:
                        break
                    f.write(buf)
                    with LOCK:
                        DONE["bytes"] += len(buf)
        except Exception as e:  # noqa: BLE001 - 网络层什么都可能抛，统一续传
            print("[dl] 分段重试 %s: %s" % (os.path.basename(path), e), flush=True)
            time.sleep(2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    ap.add_argument("--file", required=True)
    ap.add_argument("--dest", required=True)
    ap.add_argument("--endpoint", default="https://hf-mirror.com")
    ap.add_argument("--threads", type=int, default=6)
    a = ap.parse_args()

    url = "%s/%s/resolve/main/%s" % (a.endpoint.rstrip("/"), a.repo, a.file)
    dest = os.path.abspath(a.dest)
    os.makedirs(dest, exist_ok=True)
    out = os.path.join(dest, os.path.basename(a.file))
    total = head_size(url)
    if total <= 0:
        print("[dl] HEAD 失败")
        return 2
    if os.path.exists(out) and os.path.getsize(out) == total:
        print("[dl] 已完整存在: %s" % out)
        return 0

    n = max(1, a.threads)
    span = total // n
    parts = []
    for i in range(n):
        start = i * span
        end = total - 1 if i == n - 1 else (start + span - 1)
        parts.append((start, end, out + ".part%d" % i))
    print("[dl] %s -> %s  %.2f GB  %d 段" % (a.repo, out, total / 1e9, n), flush=True)

    t0 = time.time()
    ths = []
    for start, end, path in parts:
        t = threading.Thread(target=fetch, args=(url, start, end, path, total), daemon=True)
        t.start()
        ths.append(t)
    last = 0
    while any(t.is_alive() for t in ths):
        time.sleep(5)
        with LOCK:
            got = DONE["bytes"]
        if got - last > 0:
            last = got
            speed = got / max(1e-6, time.time() - t0) / 1e6
            print("[dl] %.1f%%  %.2f/%.2f GB  %.1f MB/s"
                  % (100.0 * got / total, got / 1e9, total / 1e9, speed), flush=True)
    for t in ths:
        t.join()

    # 拼接前先逐段校验长度：缺一段就停下并保留 part 文件，下次运行能直接续传，
    # 而不是拼出个坏文件把 part 删掉、再从 0 开始。
    bad = [(p, os.path.getsize(p) if os.path.exists(p) else -1, e - s + 1)
           for s, e, p in parts
           if (os.path.getsize(p) if os.path.exists(p) else 0) != e - s + 1]
    if bad:
        for p, have, want in bad:
            print("[dl] 分段不完整 %s: %d / %d" % (os.path.basename(p), have, want), flush=True)
        print("[dl] 已保留 part 文件，重跑本命令即可续传", flush=True)
        return 2

    with open(out, "wb") as fo:
        for _, _, path in parts:
            with open(path, "rb") as fi:
                while True:
                    buf = fi.read(8 * 1024 * 1024)
                    if not buf:
                        break
                    fo.write(buf)
    for _, _, path in parts:
        try:
            os.remove(path)
        except OSError:
            pass
    got = os.path.getsize(out)
    if got != total:
        print("[dl] 大小不符 %d != %d" % (got, total))
        return 2
    print("[dl] done %.0fs  %.2f GB  %s" % (time.time() - t0, got / 1e9, out), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
