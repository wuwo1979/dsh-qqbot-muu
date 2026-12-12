# -*- coding: utf-8 -*-
"""dl_hf.py —— 从镜像拉单个模型文件（urllib 流式 + 断点续传）。

为什么不用 huggingface_hub.hf_hub_download：本机实测它卡在 0 字节不动（xet/重定向问题），
而直接对 hf-mirror 的 resolve 地址发 Range 请求 30 秒能拿 1MB。所以自己拉：
  - 先 HEAD 拿总长度
  - 用 Range 从已有字节继续
  - 每 8MB 打一行进度（后台跑也能看）
  - 下完校验大小，不一致就退出码 2，不假装成功

用法:
  python scripts/dl_hf.py --repo OnomaAIResearch/Illustrious-XL-v2.0 \
      --file Illustrious-XL-v2.0.safetensors --dest services/comfyui/ComfyUI/models/checkpoints
"""
import argparse
import os
import sys
import time
import urllib.request

CHUNK = 8 * 1024 * 1024


def sizeof(url):
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "qqbot/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return int(r.headers.get("Content-Length") or 0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    ap.add_argument("--file", required=True)
    ap.add_argument("--dest", required=True)
    ap.add_argument("--endpoint", default="https://hf-mirror.com")
    ap.add_argument("--revision", default="main")
    a = ap.parse_args()

    url = "%s/%s/resolve/%s/%s" % (a.endpoint.rstrip("/"), a.repo, a.revision, a.file)
    dest = os.path.abspath(a.dest)
    os.makedirs(dest, exist_ok=True)
    out = os.path.join(dest, os.path.basename(a.file))
    total = sizeof(url)
    if total <= 0:
        print("[dl] HEAD 没拿到长度: %s" % url)
        return 2
    have = os.path.getsize(out) if os.path.exists(out) else 0
    if have == total:
        print("[dl] 已完整存在 %.2f GB: %s" % (total / 1e9, out))
        return 0
    if have > total:
        os.remove(out)
        have = 0
    print("[dl] %s -> %s  %.2f GB（已存在 %.0f%%）" % (a.repo, out, total / 1e9, 100.0 * have / total),
          flush=True)
    t0 = time.time()
    headers = {"User-Agent": "qqbot/1.0"}
    if have:
        headers["Range"] = "bytes=%d-" % have
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as r, open(out, "ab") as f:
        done = have
        last = 0
        while True:
            buf = r.read(CHUNK)
            if not buf:
                break
            f.write(buf)
            done += len(buf)
            if done - last >= CHUNK * 4:
                last = done
                speed = done / max(1e-6, time.time() - t0) / 1e6
                print("[dl] %.1f%%  %.2f/%.2f GB  %.1f MB/s"
                      % (100.0 * done / total, done / 1e9, total / 1e9, speed), flush=True)
    got = os.path.getsize(out)
    if got != total:
        print("[dl] 大小不符: %d != %d" % (got, total))
        return 2
    print("[dl] done %.0fs  %.2f GB  %s" % (time.time() - t0, got / 1e9, out), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
