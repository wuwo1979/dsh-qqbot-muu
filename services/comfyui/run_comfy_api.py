# -*- coding: utf-8 -*-
"""ComfyUI HTTP API 出图脚本（零第三方依赖，只用标准库）。

用法:
    python run_comfy_api.py --out F:\\qqbot\\media\\samples\\comfyui-xxx.png
可选:
    --prompt "..."  --seed 123  --steps 25  --size 512x512
    --server http://127.0.0.1:8190
流程: POST /prompt -> 轮询 /history/<id> -> GET /view 取 PNG
"""
import argparse
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
WORKFLOW = os.path.join(HERE, "workflow_api.json")
if not os.path.exists(WORKFLOW):
    # P1-d（2026-12-21）：兜底原来是写死的 F 盘路径，别人机器上必然不存在，
    # 于是 --workflow 用过一次就再也找不到。现在按 "仓库根" 推（services/comfyui/ 上溯两层），
    # 仍可用 --workflow / QQBOT_WORKFLOW 覆盖。
    _ROOT = os.path.dirname(os.path.dirname(HERE))
    WORKFLOW = os.environ.get("QQBOT_WORKFLOW") or os.path.join(_ROOT, "media", "samples", "comfyui-workflow.json")


def http_json(url, payload=None, timeout=30):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def wait_ready(server, timeout=180):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            st = http_json(server + "/system_stats", timeout=5)
            return st
        except Exception:
            time.sleep(2)
    raise RuntimeError("ComfyUI 在 %ss 内没有就绪: %s" % (timeout, server))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", default="http://127.0.0.1:8190")
    ap.add_argument("--out", required=True)
    ap.add_argument("--prompt", default=None)
    ap.add_argument("--negative", default=None)
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--steps", type=int, default=None)
    ap.add_argument("--cfg", type=float, default=None)
    ap.add_argument("--size", default=None, help="WxH, 如 512x512")
    ap.add_argument("--poll-timeout", type=int, default=300)
    args = ap.parse_args()

    wait_ready(args.server)
    with open(WORKFLOW, "r", encoding="utf-8") as f:
        wf = json.load(f)

    if args.prompt:
        wf["6"]["inputs"]["text"] = args.prompt
    if args.negative:
        wf["7"]["inputs"]["text"] = args.negative
    if args.steps:
        wf["3"]["inputs"]["steps"] = args.steps
    if args.cfg is not None:
        wf["3"]["inputs"]["cfg"] = args.cfg
    if args.size:
        w, h = args.size.lower().split("x")
        wf["5"]["inputs"]["width"] = int(w)
        wf["5"]["inputs"]["height"] = int(h)
    seed = args.seed if args.seed is not None else random.randint(1, 2**31 - 1)
    wf["3"]["inputs"]["seed"] = seed
    wf["9"]["inputs"]["filename_prefix"] = "qqbot/comfyui"

    t0 = time.time()
    res = http_json(args.server + "/prompt", {"prompt": wf, "client_id": "qqbot-cli"})
    pid = res.get("prompt_id")
    if not pid:
        raise RuntimeError("提交失败: %s" % res)
    print("prompt_id=%s seed=%s" % (pid, seed))

    hist = None
    while time.time() - t0 < args.poll_timeout:
        h = http_json(args.server + "/history/" + pid, timeout=10)
        if pid in h:
            hist = h[pid]
            break
        time.sleep(1.0)
    if hist is None:
        raise RuntimeError("等待出图超时")
    status = hist.get("status", {})
    if status.get("status_str") == "error":
        raise RuntimeError("执行失败: %s" % json.dumps(status, ensure_ascii=False)[:800])

    imgs = []
    for node_out in hist.get("outputs", {}).values():
        imgs.extend(node_out.get("images", []))
    if not imgs:
        raise RuntimeError("history 里没有图片输出: %s" % json.dumps(hist, ensure_ascii=False)[:500])
    img = imgs[0]
    q = "?filename=%s&subfolder=%s&type=%s" % (
        urllib.parse.quote(img["filename"]),
        urllib.parse.quote(img.get("subfolder", "")),
        img.get("type", "output"),
    )
    with urllib.request.urlopen(args.server + "/view" + q, timeout=60) as r:
        png = r.read()
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "wb") as f:
        f.write(png)
    elapsed = time.time() - t0
    print("saved=%s bytes=%d elapsed=%.2fs" % (args.out, len(png), elapsed))


if __name__ == "__main__":
    main()
