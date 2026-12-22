#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""P2：Strata 解码/预填充基准（真实测量，输出可直接对比的 JSON）。

为什么不用一个数字代表"速度"：
  · 短输出（16 token）里，首 token 延迟、KV 分块、投机解码的 graph 编译都摊在里面，
    tok/s 会明显偏高；128 token 以上才接近稳态。两个口径不能混着比。
  · 所以这里对每个输出长度：先预热，再重复 N 次，报 min/median/max，并且同时给
    "引擎日志自报的生成 tok/s"和"客户端墙钟 tok/s"两个口径。

用法：
  python scripts/strata-bench-decode.py --tag hot --tokens 16,128,256,512,1024 --repeat 3
  python scripts/strata-bench-decode.py --tag 96k --prefill 96000,128000 --tokens 16 --repeat 1
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import threading
import time
import urllib.request

ROOT = str(Path(__file__).resolve().parent.parent)  # 2026-12-19: 从脚本位置推仓库根，换盘也不会断
ENGINE = os.environ.get("STRATA_URL", "http://127.0.0.1:8180")
MODEL = os.environ.get("STRATA_MODEL", "qwen4-35b-a3b-ud-fast")
LOG = os.path.join(ROOT, "logs", "strata-qwen4-ud.log")
NVSMI = r"C:\Windows\System32\nvidia-smi.exe"
UNIT = "The quick brown fox jumps over the lazy dog while the benchmark reads a long prompt. "


def vram_used_mib() -> int:
    try:
        out = subprocess.check_output([NVSMI, "--query-gpu=memory.used",
                                       "--format=csv,noheader,nounits"],
                                      text=True, timeout=10).strip().splitlines()
        return int(out[0]) if out else -1
    except Exception:
        return -1


def ram_used_mib() -> int:
    try:
        import ctypes

        class MS(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong),
                        ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong),
                        ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

        m = MS()
        m.dwLength = ctypes.sizeof(m)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return (m.ullTotalPhys - m.ullAvailPhys) // (1024 * 1024)
    except Exception:
        return -1


class Sampler(threading.Thread):
    def __init__(self, interval=0.25):
        super().__init__(daemon=True)
        self.interval = interval
        self.stop_flag = False
        self.vram_peak = 0
        self.ram_peak = 0

    def run(self):
        while not self.stop_flag:
            v = vram_used_mib()
            r = ram_used_mib()
            if v > self.vram_peak:
                self.vram_peak = v
            if r > self.ram_peak:
                self.ram_peak = r
            time.sleep(self.interval)


def post_chat(content: str, max_tokens: int, timeout: float) -> dict:
    body = json.dumps({
        "model": MODEL,
        "messages": [{"role": "user", "content": content}],
        "max_tokens": max_tokens,
        "stream": False,
        "enable_thinking": False,
    }).encode("utf-8")
    req = urllib.request.Request(ENGINE.rstrip("/") + "/v1/chat/completions", data=body,
                                 headers={"Content-Type": "application/json"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read(64 * 1024 * 1024).decode("utf-8", "replace"))
    return {"wall_s": round(time.time() - t0, 3), "payload": payload}


def last_stat(pattern: str):
    try:
        with open(LOG, "r", encoding="utf-8", errors="replace") as fh:
            lines = fh.readlines()[-80:]
    except Exception:
        return None
    rx = re.compile(pattern)
    for line in reversed(lines):
        m = rx.search(line)
        if m:
            return m.groups()
    return None


def run_one(content: str, max_tokens: int, timeout: float) -> dict:
    s = Sampler()
    vram0, ram0 = vram_used_mib(), ram_used_mib()
    err = ""
    r = {"wall_s": 0.0, "payload": {}}
    s.start()
    try:
        r = post_chat(content, max_tokens, timeout)
    except Exception as exc:  # 引擎被打挂时要把现场留下来，不能直接抛掉
        err = "%s: %s" % (type(exc).__name__, exc)
    finally:
        s.stop_flag = True
        time.sleep(0.4)
    usage = (r["payload"] or {}).get("usage") or {}
    gen = int(usage.get("completion_tokens") or 0)
    prompt_tokens = int(usage.get("prompt_tokens") or 0)
    gen_stat = last_stat(r"(\d+) generated in (\d+) ms \(([\d.]+) tok/s\)")
    pre_stat = last_stat(r"prompt (\d+) tokens = (\d+) reused \+ (\d+) read in (\d+) ms \(([\d.]+) tok/s\)")
    return {
        "max_tokens": max_tokens,
        "error": err,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": gen,
        "wall_s": r["wall_s"],
        "wall_tps": round(gen / r["wall_s"], 1) if r["wall_s"] > 0 and gen else 0,
        "engine_gen_ms": int(gen_stat[1]) if gen_stat else 0,
        "engine_gen_tps": float(gen_stat[2]) if gen_stat else 0,
        "prefill_ms": int(pre_stat[3]) if pre_stat else 0,
        "prefill_tps": float(pre_stat[4]) if pre_stat else 0,
        "vram_before_mib": vram0,
        "vram_peak_mib": s.vram_peak,
        "vram_after_mib": vram_used_mib(),
        "ram_before_mib": ram0,
        "ram_peak_mib": s.ram_peak,
        "ram_after_mib": ram_used_mib(),
    }


def summarize(rows: list[dict]) -> list[dict]:
    out = []
    groups: dict[int, list[dict]] = {}
    for r in rows:
        groups.setdefault(int(r["max_tokens"]), []).append(r)
    for n, rs in sorted(groups.items()):
        w = [r["wall_tps"] for r in rs if r["wall_tps"]]
        e = [r["engine_gen_tps"] for r in rs if r["engine_gen_tps"]]
        out.append({
            "max_tokens": n, "runs": len(rs),
            "wall_tps_median": round(statistics.median(w), 1) if w else 0,
            "wall_tps_min": min(w) if w else 0, "wall_tps_max": max(w) if w else 0,
            "engine_tps_median": round(statistics.median(e), 1) if e else 0,
            "engine_tps_min": min(e) if e else 0, "engine_tps_max": max(e) if e else 0,
            "vram_peak_mib": max(r["vram_peak_mib"] for r in rs),
            "ram_peak_mib": max(r["ram_peak_mib"] for r in rs),
        })
    return out


DEC_PROMPT = "Write consecutive integers separated by commas, starting at 1."
# 长输出必须用"不可能提前结束"的提示词，否则模型写完清单就 EOS：
# 实测 list 型提示词在 max_tokens=1024 时只生成 560~577 个 token 就停了，口径直接作废。
LONG_PROMPT = ("Write a continuous, highly detailed technical description of how wind turbines "
               "convert wind into electricity, covering blades, gearbox, generator, converter and "
               "grid connection. Keep writing without stopping, do not summarise.")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="hot", help="cold / hot / after-comfy / ...")
    ap.add_argument("--tokens", default="16,128,256,512,1024",
                    help="输出长度列表（逗号分隔）")
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--warmup", type=int, default=2, help="正式测量前的预热次数（同样长度）")
    ap.add_argument("--prefill", default="", help="额外测预填充：字符规模对应的目标 token 数，如 96000,128000")
    ap.add_argument("--timeout", type=float, default=1800)
    ap.add_argument("--long-prompt", action="store_true",
                    help="用长文提示词（短清单会被模型提前写完后 EOS，长输出必须用它）")
    a = ap.parse_args(argv)

    experts = last_stat(r"hybrid experts: (\d+) of (\d+) per layer in VRAM")
    rows: list[dict] = []
    prefill_rows: list[dict] = []
    print("== tag=%s engine=%s model=%s experts=%s" % (
        a.tag, ENGINE, MODEL, ("%s/%s" % (experts[0], experts[1])) if experts else "?"))

    # 预热：把首次推理惩罚先吃掉，再开始计时
    prompt = LONG_PROMPT if a.long_prompt else DEC_PROMPT
    for _ in range(max(0, a.warmup)):
        run_one(prompt, 32, a.timeout)

    for n_str in [x for x in a.tokens.split(",") if x.strip()]:
        n = int(n_str)
        for i in range(a.repeat):
            r = run_one(prompt, n, a.timeout)
            r["tag"] = a.tag
            r["rep"] = i
            rows.append(r)
            print("  decode n=%-5d rep=%d wall=%.2fs wall_tps=%.1f engine_tps=%.1f vram_peak=%d"
                  % (n, i, r["wall_s"], r["wall_tps"], r["engine_gen_tps"], r["vram_peak_mib"]))

    for target in [x for x in a.prefill.split(",") if x.strip()]:
        want = int(target)
        # UNIT 约 90 字符 ≈ 20 token；按 4 字符/token 折算个数（与 bench-A/B 同口径）
        body = UNIT * max(1, int(want * 4.0 / len(UNIT)))
        r = run_one(body + " Reply OK only.", 8, a.timeout)
        r["tag"] = a.tag
        r["target_tokens"] = want
        r["chars"] = len(body)
        prefill_rows.append(r)
        print("  prefill target=%-7d actual=%-7d %.0f tok/s (%.1fs) vram_peak=%d ram_peak=%d"
              % (want, r["prompt_tokens"], r["prefill_tps"], r["wall_s"],
                 r["vram_peak_mib"], r["ram_peak_mib"]))

    out = {"tag": a.tag, "ts": time.strftime("%Y-%m-%d %H:%M:%S"), "engine": ENGINE,
           "model": MODEL,
           "experts": {"in_vram": int(experts[0]), "total": int(experts[1])} if experts else None,
           "decode": rows, "decode_summary": summarize(rows), "prefill": prefill_rows}
    path = os.path.join(ROOT, "logs", "bench-decode-%s.json" % a.tag)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=2)
    print("\n== summary (%s)" % a.tag)
    for s in out["decode_summary"]:
        print("  n=%-5d wall_tps=%-6s (%s~%s) engine_tps=%-6s (%s~%s) vram_peak=%d"
              % (s["max_tokens"], s["wall_tps_median"], s["wall_tps_min"], s["wall_tps_max"],
                 s["engine_tps_median"], s["engine_tps_min"], s["engine_tps_max"],
                 s["vram_peak_mib"]))
    print("written: %s" % path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
