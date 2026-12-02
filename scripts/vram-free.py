# -*- coding: utf-8 -*-
"""vram-free.py —— 显存仲裁：把别家占着显存的模型先请出去，再让下一个上去。

为什么需要：22GB 只有一张 2080 Ti。
  · ComfyUI(8191) 出完图会把 FLUX/VAE 留在显存（~11GB）
  · Ollama(11434) 默认 keep_alive=5m，qwen2.5:7b 占 ~5GB
  · Strata(8080) 起 35B 要 ~12GB
三者硬叠必然 OOM。谁要上场，先把自己以外的都赶下去。

用法:
  python scripts/vram-free.py --all                # ComfyUI + Ollama 都清
  python scripts/vram-free.py --comfy              # 只清 ComfyUI
  python scripts/vram-free.py --ollama             # 只卸 Ollama 模型
  python scripts/vram-free.py --all --json         # 给脚本/面板读
不用管理员权限；没有任何弹窗（子进程一律 CREATE_NO_WINDOW）。
"""
import json
import os
import subprocess
import sys
import urllib.request

COMFY = os.environ.get("COMFY_URL", "http://127.0.0.1:8191")
OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
CREATE_NO_WINDOW = 0x08000000


def post(url, payload, timeout=8):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status


def get(url, timeout=6):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def vram():
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15, creationflags=CREATE_NO_WINDOW)
        used, total = [int(x) for x in out.stdout.strip().split(",")]
        return {"used_mb": used, "total_mb": total}
    except Exception:
        return None


def free_comfy():
    """ComfyUI: 卸载模型 + 释放缓存。"""
    try:
        post(COMFY + "/free", {"unload_models": True, "free_memory": True})
        return True
    except Exception as e:
        return "ERR: %s" % e


def free_ollama():
    """Ollama: 对每个已加载模型发 keep_alive=0。"""
    try:
        ps = get(OLLAMA + "/api/ps")
    except Exception as e:
        return "ERR: %s" % e
    names = [m.get("name") or m.get("model") for m in (ps.get("models") or [])]
    for n in names:
        if not n:
            continue
        try:
            post(OLLAMA + "/api/generate", {"model": n, "keep_alive": 0}, timeout=10)
        except Exception:
            pass
    return names


def main():
    want_comfy = "--comfy" in sys.argv or "--all" in sys.argv or len(sys.argv) == 1
    want_ollama = "--ollama" in sys.argv or "--all" in sys.argv or len(sys.argv) == 1
    as_json = "--json" in sys.argv

    before = vram()
    res = {}
    if want_comfy:
        res["comfyui"] = free_comfy()
    if want_ollama:
        res["ollama"] = free_ollama()
    after = vram()
    res["vram_before"] = before
    res["vram_after"] = after
    if as_json:
        print(json.dumps(res, ensure_ascii=False))
    else:
        print("comfyui: %s" % res.get("comfyui", "skipped"))
        print("ollama : %s" % res.get("ollama", "skipped"))
        if before and after:
            print("vram   : %d MB -> %d MB (free %d MB)" %
                  (before["used_mb"], after["used_mb"], before["used_mb"] - after["used_mb"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
