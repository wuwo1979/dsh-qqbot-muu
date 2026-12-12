#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""GPU 任务凭证客户端（算力面板 8199 的薄封装）。

给 python 脚本（comfy_gen.py / episode2.py / 回归测试）用：
  开跑前 acquire(kind)  拿凭证 → 面板腾退 LLM、校验显存、进 IMAGE_VIDEO_PRIORITY
  跑完   release(token) 还凭证 → 面板卸模型、回 LLM_PRIORITY、后台叫醒 Strata

面板不可达时 **不阻塞业务**：返回 degraded=True，调用方按老路径裸跑。
（宁可少一层保护，也不能因为面板没起就把出图/生视频卡死。）

CLI：
  python gpu_job.py plan image
  python gpu_job.py acquire image --mode exclusive --ttl 1200
  python gpu_job.py release <token>
  python gpu_job.py status
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

PANEL = os.environ.get("COMPUTE_PANEL", "http://127.0.0.1:8199")


def _http(path: str, body=None, timeout: float = 200.0, method: str = "GET"):
    url = PANEL.rstrip("/") + path
    data = None
    headers = {"User-Agent": "gpu-job/1.0"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read(2 * 1024 * 1024).decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:400]
        try:
            out = json.loads(detail)
        except Exception:
            out = {"ok": False, "error": f"http_{exc.code}", "message": detail}
        return out
    except Exception as exc:
        return {"ok": False, "degraded": True,
                "error": type(exc).__name__, "message": f"面板不可达：{exc}"}


def plan(kind: str = "image", mode: str | None = None) -> dict:
    q = f"/api/plan?kind={kind}" + (f"&mode={mode}" if mode else "")
    return _http(q, timeout=20)


def acquire(kind: str = "image", backend: str = "comfyui", ttl_s: int | None = None,
            mode: str | None = None) -> dict:
    body = {"kind": kind, "backend": backend}
    if ttl_s:
        body["ttl_s"] = int(ttl_s)
    if mode:
        body["mode"] = mode
    res = _http("/api/job/acquire", body=body, method="POST")
    res.setdefault("ok", False)
    return res


def release(token: str | None, reason: str = "done", unload: bool = True) -> dict:
    if not token:
        return {"ok": False, "message": "无凭证，跳过释放"}
    return _http("/api/job/release", body={"token": token, "reason": reason,
                                          "unload": bool(unload)}, method="POST")


def status() -> dict:
    return _http("/api/job", timeout=10)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="GPU 任务凭证")
    sub = ap.add_subparsers(dest="cmd")
    p = sub.add_parser("plan")
    p.add_argument("kind", choices=["image", "video"])
    p.add_argument("--mode", default=None)
    p = sub.add_parser("acquire")
    p.add_argument("kind", choices=["image", "video"])
    p.add_argument("--mode", default=None)
    p.add_argument("--ttl", type=int, default=None)
    p.add_argument("--backend", default="comfyui")
    p = sub.add_parser("release")
    p.add_argument("token")
    p.add_argument("--reason", default="cli")
    p.add_argument("--keep-model", action="store_true")
    sub.add_parser("status")
    a = ap.parse_args(argv)
    if not a.cmd:
        ap.print_help()
        return 0
    if a.cmd == "plan":
        out = plan(a.kind, a.mode)
    elif a.cmd == "acquire":
        out = acquire(a.kind, backend=a.backend, ttl_s=a.ttl, mode=a.mode)
    elif a.cmd == "release":
        out = release(a.token, reason=a.reason, unload=not a.keep_model)
    else:
        out = status()
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0 if out.get("ok") else 2


if __name__ == "__main__":
    sys.exit(main())
