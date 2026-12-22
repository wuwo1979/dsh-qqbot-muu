# -*- coding: utf-8 -*-
"""pull-gguf.py —— 从 hf-mirror 下载权重，支持断点续传/重试（给画质档模型用）。

相比 huggingface_hub：hf 的 xet 通道在本机会超时，镜像又会 429；这里直接走
HTTP Range 续传（镜像支持 206），失败退避重试，进度写日志。

用法:
  python scripts/pull-gguf.py            # 下清单里缺的文件
  python scripts/pull-gguf.py --list
  python scripts/pull-gguf.py --only krea
"""
from pathlib import Path
import argparse
import os
import sys
import time
import urllib.request
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

BASE = "https://hf-mirror.com"
DEST = str(REPO / ".models")
LOG = str(REPO / "logs" / "pull-gguf.log")

# (repo, 文件名, 完整体积, 落到哪个子目录)
# 注意：文本编码器必须落在 flux-schnell-gguf（ComfyUI 的 clip/text_encoders 搜索路径里只有它和 wan），
# unet 落在 flux-dev-gguf（unet 搜索路径包含两个目录）。
JOBS = [
    ("city96/FLUX.1-dev-gguf", "flux1-dev-Q8_0.gguf", 12708281504, "flux-dev-gguf"),
    ("city96/t5-v1_1-xxl-encoder-gguf", "t5-v1_1-xxl-encoder-Q8_0.gguf", 5056000000, "flux-schnell-gguf"),
    ("QuantStack/FLUX.1-Krea-dev-GGUF", "flux1-krea-dev-Q8_0.gguf", 12500000000, "flux-dev-gguf"),
]


def log(msg):
    line = "%s %s" % (time.strftime("%H:%M:%S"), msg)
    print(line, flush=True)
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def fetch(url, path, retries=40):
    """下载 url 到 path，已存在的部分自动续传。"""
    part = path + ".part"
    for attempt in range(1, retries + 1):
        have = os.path.getsize(part) if os.path.exists(part) else 0
        req = urllib.request.Request(url, headers={"User-Agent": "curl/8.5.0"})
        if have:
            req.add_header("Range", "bytes=%d-" % have)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                total = None
                if r.status == 206:
                    cr = r.headers.get("Content-Range", "")
                    if "/" in cr:
                        total = int(cr.rsplit("/", 1)[1])
                    mode = "ab"
                else:
                    total = int(r.headers.get("Content-Length") or 0) or None
                    have = 0
                    mode = "wb"
                    if os.path.exists(part):
                        os.remove(part)
                t0 = time.time()
                base = have
                last = t0
                with open(part, mode) as f:
                    while True:
                        chunk = r.read(1024 * 1024)
                        if not chunk:
                            break
                        f.write(chunk)
                        have += len(chunk)
                        if time.time() - last > 15:
                            speed = (have - base) / max(1e-6, time.time() - last) / 1048576
                            last = time.time()
                            pct = ("%.1f%%" % (have * 100.0 / total)) if total else "?"
                            log("  %s %s / %s  %s  %.1f MB/s" % (os.path.basename(path),
                                  "%.2fGB" % (have / 1024 ** 3),
                                  "%.2fGB" % (total / 1024 ** 3) if total else "?",
                                  pct, speed))
            got = os.path.getsize(part) if os.path.exists(part) else 0
            if total and got >= total:
                os.replace(part, path)
                return got
            log("  未完整 (%d/%s)，第 %d 次重试" % (got, total, attempt))
        except Exception as e:
            log("  出错 %s: %s（第 %d 次，退避 5s）" % (type(e).__name__, str(e)[:120], attempt))
        time.sleep(5)
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    if a.list:
        for repo, name, min_bytes, sub in JOBS:
            p = os.path.join(DEST, sub, name)
            part = p + ".part"
            if os.path.exists(p) and os.path.getsize(p) >= min_bytes:
                state = "ok %.2fGB" % (os.path.getsize(p) / 1024 ** 3)
            elif os.path.exists(part):
                state = "downloading %.2fGB" % (os.path.getsize(part) / 1024 ** 3)
            else:
                state = "missing"
            print("%-45s %-34s %-20s %s" % (repo, name, sub, state))
        return 0
    for repo, name, min_bytes, sub in JOBS:
        if a.only and a.only not in name:
            continue
        os.makedirs(os.path.join(DEST, sub), exist_ok=True)
        path = os.path.join(DEST, sub, name)
        if os.path.exists(path) and os.path.getsize(path) >= min_bytes:
            log("[skip] %s 已完整" % name)
            continue
        log("[start] %s" % name)
        size = fetch("%s/%s/resolve/main/%s" % (BASE, repo, name), path)
        log("[done] %s %.2f GB" % (name, size / 1024 ** 3) if size else "[fail] %s" % name)
    log("ALL DONE")
    return 0


if __name__ == "__main__":
    sys.exit(main())
