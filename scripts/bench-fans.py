#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
bench-fans.py - measure GPU/CPU thermals, fan speed and system noise drivers
while a local Qwen3.6-35B-A3B (Strata :8080) is loaded and serving.

Three phases:
  1. idle      - model resident, no requests
  2. load      - continuous serial ~200-token chat completions (back-to-back)
  3. cooldown  - no requests, watch it fall back

Data sources
  * nvidia-smi  -> util / vram / temp / fan% / power / pstate / sm clock
  * LibreHardwareMonitor (via _lhm_stream.ps1) -> GPU fan RPM, hotspot,
    memory-junction temp, CPU load
  * CPU package temp -> needs LHM's ring0 driver. Without it the value is
    None and goes into the CSV as an empty cell. Never invent it.

Output: F:/qqbot/logs/fan-bench-<ts>.csv  (UTF-8-BOM, Excel friendly)

Usage:
  python bench-fans.py
  python bench-fans.py --idle 30 --load 60 --cooldown 30 --out x.csv
"""

import argparse
import csv
import ctypes
import datetime as dt
import json
import os
import shutil
import subprocess
import threading
import time
import urllib.request

NV = r"C:\Windows\System32\nvidia-smi.exe"
HERE = os.path.dirname(os.path.abspath(__file__))
# The long-lived LHM streamer is unstable (StackOverflowException in
# AssemblyResolve); this one-shot script is the proven path. We poll it.
LHM_ONCE = os.path.join(HERE, "_lhm_all.ps1")
LOG_DIR = r"F:\qqbot\logs"
API = "http://127.0.0.1:8080"          # direct Strata; --api overrides
API_KEY = ""                            # gateway would need a bearer token
MODEL = "qwen3.6-35b-a3b-ud-q4_k_xl"

CSV_FIELDS = [
    "timestamp", "phase", "elapsed_s",
    "gpu_temp_c", "gpu_hotspot_c", "gpu_mem_junction_c",
    "gpu_fan_pct", "gpu_fan_rpm",
    "gpu_power_w", "gpu_power_limit_w",
    "gpu_mem_used_mib", "gpu_mem_total_mib",
    "gpu_util_pct", "gpu_clocks_sm_mhz", "pstate",
    "cpu_temp_c", "cpu_load_pct",
    "sys_mem_available_mb",
    "mobo_fan_rpm", "fc_reading", "fc_cfg_mtime",
    "req_tokens", "req_secs", "req_tok_per_s", "reqs_done",
    "note",
]


def now_iso():
    return dt.datetime.now().astimezone().isoformat(timespec="milliseconds")


def nvidia_sample():
    q = ("timestamp,utilization.gpu,memory.used,memory.total,temperature.gpu,"
         "fan.speed,power.draw,power.limit,pstate,clocks.sm")
    try:
        out = subprocess.run(
            [NV, f"--query-gpu={q}", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15,
        )
    except Exception:
        return {}
    lines = (out.stdout or "").strip().splitlines()
    if not lines:
        return {}
    parts = [p.strip() for p in lines[0].split(",")]
    if len(parts) < 10:
        return {}

    def num(x):
        try:
            return float(x)
        except ValueError:
            return None

    return {
        "gpu_util_pct": num(parts[1]),
        "gpu_mem_used_mib": num(parts[2]),
        "gpu_mem_total_mib": num(parts[3]),
        "gpu_temp_c": num(parts[4]),
        "gpu_fan_pct": num(parts[5]),
        "gpu_power_w": num(parts[6]),
        "gpu_power_limit_w": num(parts[7]),
        "pstate": parts[8],
        "gpu_clocks_sm_mhz": num(parts[9]),
    }


class MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def mem_available_mb():
    st = MEMORYSTATUSEX()
    st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
        return round(st.ullAvailPhys / (1024 * 1024), 1)
    return None


class LhmPoller:
    """Polls _lhm_all.ps1 every N seconds and parses its text output."""

    def __init__(self, period=15.0):
        self.period = period
        self.latest = {}
        self.lock = threading.Lock()
        self.stop_flag = threading.Event()
        self.ok = False

    def start(self):
        if not os.path.exists(LHM_ONCE):
            return
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while not self.stop_flag.is_set():
            try:
                out = subprocess.run(
                    ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                     "-File", LHM_ONCE],
                    capture_output=True, text=True, timeout=90,
                    encoding="utf-8", errors="replace",
                ).stdout or ""
            except Exception:
                out = ""
            d = parse_lhm_text(out)
            if d:
                with self.lock:
                    self.latest = d
                    self.ok = True
            self.stop_flag.wait(max(1.0, self.period))

    def snapshot(self):
        with self.lock:
            return dict(self.latest)

    def stop(self):
        self.stop_flag.set()


def parse_lhm_text(txt):
    """Pull GPU fan RPM / hotspot / junction / CPU total load out of _lhm_all output."""
    import re
    d = {}
    for line in txt.splitlines():
        line = line.strip()
        m = re.match(r"^(Temperature|Fan|Control|Load|Clock) \| (.+?) = (-?[\d.]+)$", line)
        if not m:
            continue
        kind, name, val = m.group(1), m.group(2), float(m.group(3))
        if kind == "Fan" and name == "GPU Fan":
            d["gpu_rpm"] = val
        elif kind == "Temperature" and name == "GPU Core":
            d["gpu_core"] = val
        elif kind == "Temperature" and name == "GPU Hot Spot":
            d["gpu_hot"] = val
        elif kind == "Temperature" and name == "GPU Memory Junction":
            d["gpu_memj"] = val
        elif kind == "Control" and name == "GPU Fan":
            d["gpu_fanp"] = val
        elif kind == "Load" and name == "CPU Total":
            d["cpu_load"] = val
        elif kind == "Temperature" and name.startswith("Core (Tctl"):
            d["cpu_tctl"] = None if val <= 0 else val
    return d


def http_json(url, payload=None, timeout=300):
    data = None
    headers = {}
    if API_KEY:
        headers["Authorization"] = f"Bearer {API_KEY}"
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def wait_api(timeout=240):
    """Wait for the gateway to answer /v1/models at all."""
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            j = http_json(f"{API}/v1/models", timeout=8)
            return j
        except Exception:
            time.sleep(3)
    return None


PROMPT = ("请用中文写一段关于深海热泉生态的科普介绍，大约两百个字，"
          "句子连贯，不要分点，不要提前结束。")


def one_request(max_tokens=120):
    payload = {
        "model": MODEL,
        "messages": [{"role": "user", "content": PROMPT}],
        "max_tokens": max_tokens,
        "temperature": 0.7,
        "stream": False,
        "chat_template_kwargs": {"enable_thinking": False},
    }
    t0 = time.time()
    try:
        r = http_json(f"{API}/v1/chat/completions", payload, timeout=420)
    except Exception as e:
        return None, round(time.time() - t0, 3), None, f"ERR:{type(e).__name__}"
    secs = time.time() - t0
    usage = r.get("usage") or {}
    toks = usage.get("completion_tokens")
    if toks is None:
        txt = ((r.get("choices") or [{}])[0].get("message") or {}).get("content", "")
        toks = max(1, len(txt) // 2)
    tps = round(toks / secs, 2) if secs > 0 else None
    return toks, round(secs, 3), tps, "ok"


class Requester(threading.Thread):
    """Fires serial completions back-to-back until stopped (keeps the GPU busy)."""

    def __init__(self, max_tokens, gap=0.6):
        super().__init__(daemon=True)
        self.max_tokens = max_tokens
        self.gap = gap
        self.stop_flag = threading.Event()
        self.lock = threading.Lock()
        self.results = []          # (tokens, secs, tps)
        self.errors = 0

    def run(self):
        while not self.stop_flag.is_set():
            toks, secs, tps, tag = one_request(self.max_tokens)
            if tag == "ok":
                with self.lock:
                    self.results.append((toks, secs, tps))
                print(f"  [load] {toks} tok / {secs}s = {tps} tok/s")
            else:
                self.errors += 1
                print(f"  [load] {tag}")
                time.sleep(1.0)
                continue
            # small breather so the panel/GUI don't OOM and VRAM has room
            if self.gap:
                time.sleep(self.gap)

    def drain(self):
        with self.lock:
            r = self.results
            self.results = []
        return r

    def stop(self):
        self.stop_flag.set()


FC_CFG = os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                      "FanControl", "Configurations", "userConfig.json")
_cfg_state = {"mtime": None, "changes": 0, "snapshot": None}


def fc_cfg_mtime():
    """mtime of the live FanControl config; flags mid-run manual edits."""
    try:
        m = os.path.getmtime(FC_CFG)
    except OSError:
        return None
    if _cfg_state["mtime"] is None:
        _cfg_state["mtime"] = m
        try:
            dst = os.path.join(LOG_DIR, "fancontrol-config-at-bench-start.json")
            shutil.copyfile(FC_CFG, dst)
            _cfg_state["snapshot"] = dst
        except OSError:
            pass
    elif abs(m - _cfg_state["mtime"]) > 1e-6:
        _cfg_state["changes"] += 1
        _cfg_state["mtime"] = m
        print(f"  [!] FanControl config changed mid-run -> rows after this "
              f"point are contaminated (change #{_cfg_state['changes']})")
    return round(m, 1)


def run(args):
    os.makedirs(LOG_DIR, exist_ok=True)
    out_path = args.out or os.path.join(
        LOG_DIR, f"fan-bench-{dt.datetime.now():%Y%m%d-%H%M%S}.csv")
    print(f"[bench] csv -> {out_path}")

    lhm = LhmPoller(period=args.lhm_period)
    lhm.start()

    j = wait_api(60)
    print(f"[bench] endpoint {'OK' if j else 'NOT REACHABLE'} ({API})")
    if not j and not args.skip_preflight:
        print(f"[bench] aborting: no /v1/models at {API}; pass --skip-preflight "
              f"to sample GPU/CPU only (e.g. after the model is unloaded)")
        return None

    if args.warmup:
        print("[bench] warmup request (may take 30-90s while the 35B loads)...")
        toks, secs, tps, tag = one_request(args.max_tokens)
        print(f"[bench] warmup -> {tag} {toks} tok / {secs}s = {tps} tok/s")
        print("[bench] settling 15s before the idle baseline")
        time.sleep(15)

    rows = []
    t_start = time.time()
    reqs_done = 0
    pending_reqs = []

    def sample(phase, note=""):
        row = {k: None for k in CSV_FIELDS}
        row["timestamp"] = now_iso()
        row["phase"] = phase
        row["elapsed_s"] = round(time.time() - t_start, 1)
        row.update(nvidia_sample())
        lh = lhm.snapshot()
        if lh:
            row["gpu_hotspot_c"] = lh.get("gpu_hot")
            row["gpu_mem_junction_c"] = lh.get("gpu_memj")
            row["gpu_fan_rpm"] = lh.get("gpu_rpm")
            row["cpu_temp_c"] = lh.get("cpu_tctl")
            row["cpu_load_pct"] = lh.get("cpu_load")
            if row["gpu_fan_pct"] is None:
                row["gpu_fan_pct"] = lh.get("gpu_fanp")
        row["sys_mem_available_mb"] = mem_available_mb()
        row["mobo_fan_rpm"] = None   # see docstring: needs elevated UIA or ring0
        row["fc_reading"] = None
        row["reqs_done"] = reqs_done
        row["fc_cfg_mtime"] = fc_cfg_mtime()
        row["note"] = note
        rows.append(row)

    print(f"[bench] phase 1: idle {args.idle}s")
    t_end = time.time() + args.idle
    while time.time() < t_end:
        sample("idle")
        time.sleep(max(0.2, args.interval - 0.25))

    print(f"[bench] phase 2: load {args.load}s continuous, {args.max_tokens} tok/req")
    rq = Requester(args.max_tokens, gap=args.gap)
    rq.start()
    t_end = time.time() + args.load
    while time.time() < t_end:
        done = rq.drain()
        reqs_done += len(done)
        pending_reqs = done
        sample("load", note=(f"{len(done)}req" if done else ""))
        if done:
            rows[-1]["req_tokens"], rows[-1]["req_secs"], rows[-1]["req_tok_per_s"] = done[-1]
        time.sleep(max(0.2, args.interval - 0.25))
    rq.stop()
    time.sleep(1.0)
    reqs_done += len(rq.drain())

    print(f"[bench] phase 3: cooldown {args.cooldown}s")
    t_end = time.time() + args.cooldown
    while time.time() < t_end:
        sample("cooldown")
        time.sleep(max(0.2, args.interval - 0.25))

    lhm.stop()

    with open(out_path, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=CSV_FIELDS, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({k: ("" if r.get(k) is None else r.get(k)) for k in CSV_FIELDS})

    summarize(rows, out_path)
    return out_path


def _vals(rows, phase, key):
    out = []
    for r in rows:
        if r["phase"] != phase:
            continue
        v = r.get(key)
        if v is None or v == "":
            continue
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            pass
    return out


def _stat(vals):
    if not vals:
        return None
    vals = sorted(vals)
    n = len(vals)
    p90 = vals[min(n - 1, int(round(0.9 * (n - 1))))]
    return {"n": n, "mean": round(sum(vals) / n, 1),
            "min": round(vals[0], 1), "max": round(vals[-1], 1), "p90": round(p90, 1)}


def summarize(rows, path):
    print("\n" + "=" * 78)
    print("SUMMARY")
    print("=" * 78)
    keys = [
        ("gpu_temp_c", "GPU temp C"), ("gpu_hotspot_c", "GPU hotspot C"),
        ("gpu_mem_junction_c", "GPU memjct C"),
        ("gpu_fan_pct", "GPU fan %"), ("gpu_fan_rpm", "GPU fan RPM"),
        ("gpu_power_w", "GPU power W"), ("gpu_util_pct", "GPU util %"),
        ("gpu_mem_used_mib", "VRAM MiB"), ("gpu_clocks_sm_mhz", "SM clock MHz"),
        ("cpu_temp_c", "CPU temp C"), ("cpu_load_pct", "CPU load %"),
    ]
    for phase in ("idle", "load", "cooldown"):
        print(f"\n[{phase}]")
        for k, label in keys:
            s = _stat(_vals(rows, phase, k))
            if s:
                print(f"  {label:14s} mean={s['mean']:>8}  max={s['max']:>8}  "
                      f"min={s['min']:>8}  p90={s['p90']:>8}  n={s['n']}")
            else:
                print(f"  {label:14s} n/a (no reading)")

    load_rows = [r for r in rows if r["phase"] == "load"]
    if load_rows:
        tail = load_rows[int(len(load_rows) * 0.4):]
        print("\n[steady state = last 60% of load]")
        for k, label in (("gpu_temp_c", "GPU temp C"), ("gpu_fan_pct", "GPU fan %"),
                         ("gpu_power_w", "GPU power W"),
                         ("gpu_clocks_sm_mhz", "SM clock MHz")):
            v = [float(r[k]) for r in tail if r.get(k) not in (None, "")]
            if v:
                print(f"  {label:14s} mean={round(sum(v)/len(v),1)}  max={round(max(v),1)}")

        # fan oscillation: count sign reversals of consecutive deltas
        fan = [float(r["gpu_fan_pct"]) for r in load_rows
               if r.get("gpu_fan_pct") not in (None, "")]
        osc = 0
        prev = 0
        for a, b in zip(fan, fan[1:]):
            d = b - a
            if d != 0 and prev != 0 and (d > 0) != (prev > 0):
                osc += 1
            if d != 0:
                prev = d
        if fan:
            print(f"  fan%% range      {min(fan):.0f}..{max(fan):.0f}  reversals={osc}")

        # clock throttling: drop relative to the load median
        clk = [float(r["gpu_clocks_sm_mhz"]) for r in load_rows
               if r.get("gpu_clocks_sm_mhz") not in (None, "")]
        if clk:
            med = sorted(clk)[len(clk) // 2]
            low = [c for c in clk if c < med * 0.9]
            print(f"  clock median    {med:.0f} MHz  samples <90%% of median: {len(low)}"
                  + (f"  min={min(clk):.0f}" if clk else ""))

    tps = [float(r["req_tok_per_s"]) for r in rows
           if r.get("req_tok_per_s") not in (None, "")]
    if tps:
        print(f"\n  throughput: {len(tps)} measured reqs, mean={round(sum(tps)/len(tps),2)} tok/s, "
              f"min={round(min(tps),2)}, max={round(max(tps),2)}")
    print(f"\n  rows={len(rows)}  csv={path}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--idle", type=int, default=60)
    ap.add_argument("--load", type=int, default=180)
    ap.add_argument("--cooldown", type=int, default=120)
    ap.add_argument("--interval", type=float, default=2.0)
    ap.add_argument("--lhm-period", type=float, default=12.0)
    ap.add_argument("--max-tokens", type=int, default=120)
    ap.add_argument("--gap", type=float, default=0.6, help="sleep between requests (s)")
    ap.add_argument("--no-warmup", dest="warmup", action="store_false")
    ap.add_argument("--skip-preflight", action="store_true", help="sample even if no API answers")
    ap.add_argument("--api", default=None, help="override base url, e.g. http://127.0.0.1:8090")
    ap.add_argument("--model", default=None)
    ap.add_argument("--key", default=None)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    global API, MODEL, API_KEY
    if args.api:
        API = args.api.rstrip("/")
    if args.model:
        MODEL = args.model
    if args.key is not None:
        API_KEY = args.key
    run(args)


if __name__ == "__main__":
    main()
