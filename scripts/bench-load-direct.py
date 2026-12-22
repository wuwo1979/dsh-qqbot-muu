"""直接压 Strata 8080，采样风扇/温度/功耗/显存/频率，输出 CSV。

用法: python bench-load-direct.py   (默认 150 秒)
"""
from pathlib import Path
import csv
import json
import subprocess
import sys
import time
import urllib.request
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

URL = "http://127.0.0.1:8080/v1/chat/completions"
DUR = float(sys.argv[1]) if len(sys.argv) > 1 else 150.0
OUT = str(REPO / "logs" / "fan-bench-direct-%s.csv") % time.strftime("%Y%m%d-%H%M%S")
PROMPT = "用中文写一段关于深海鲸鱼的科普，尽量长。"


def gpu():
    q = "fan.speed,temperature.gpu,power.draw,memory.used,utilization.gpu,clocks.sm"
    out = subprocess.run(["nvidia-smi", "--query-gpu=" + q, "--format=csv,noheader,nounits"],
                         capture_output=True, text=True, timeout=10).stdout.strip()
    return [x.strip() for x in out.split(",")]


def call():
    body = json.dumps({
        "model": "qwen3.6-35b-a3b-ud-q4_k_xl",
        "messages": [{"role": "user", "content": PROMPT}],
        "max_tokens": 200,
        "chat_template_kwargs": {"enable_thinking": False},
    }).encode()
    req = urllib.request.Request(URL, data=body, headers={"Content-Type": "application/json"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=180) as r:
        data = json.loads(r.read().decode())
    ct = (data.get("usage") or {}).get("completion_tokens", 0)
    return time.time() - t0, ct


def main():
    rows = []
    t_end = time.time() + DUR
    i = 0
    while time.time() < t_end:
        try:
            ms, ct = call()
            err = ""
        except Exception as exc:  # noqa: BLE001
            ms, ct, err = 0.0, 0, type(exc).__name__
        g = gpu()
        rows.append([round(time.time(), 1), i, round(ms, 2), ct] + g + [err])
        print(rows[-1], flush=True)
        i += 1
    with open(OUT, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["ts", "n", "latency_s", "completion_tokens", "fan_pct", "temp_c",
                    "power_w", "vram_mb", "util_pct", "sm_mhz", "err"])
        w.writerows(rows)
    print("csv ->", OUT)


if __name__ == "__main__":
    main()
