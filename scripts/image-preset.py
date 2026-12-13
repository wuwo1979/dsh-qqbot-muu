# -*- coding: utf-8 -*-
"""image-preset.py —— 按 config/image-presets.json 出图（固定种子/分辨率/提示词）。

用法:
  python scripts/image-preset.py list
  python scripts/image-preset.py run rooftop-dusk-1536 --out out/x.png
  python scripts/image-preset.py run rooftop-dusk-2k --out out/x2.png   # 走 init + denoise
  python scripts/image-preset.py run night-room-1024 --seed 123 --dry-run
"""
import argparse
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CFG = os.path.join(ROOT, "config", "image-presets.json")
PY = sys.executable


def load():
    with open(CFG, "r", encoding="utf-8") as f:
        return json.load(f)


def expand(cfg, preset):
    p = dict(preset)
    p["prompt"] = (p.get("prompt") or "").replace("{anchor}", cfg["style_anchor"]).replace(
        "{character}", cfg["character"])
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["list", "run"])
    ap.add_argument("name", nargs="?")
    ap.add_argument("--out", default="")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    cfg = load()
    if a.cmd == "list":
        for k, v in cfg["presets"].items():
            print("%-24s %s %dx%d" % (k, v["model"], v["width"], v["height"]))
        return 0
    preset = expand(cfg, cfg["presets"][a.name])
    seed = a.seed or preset.get("seed") or 1
    out = a.out or os.path.join(ROOT, "out", "presets", "%s.png" % a.name)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    cmd = [PY, "-u", os.path.join(ROOT, "scripts", "gen-image.py"),
           "-p", preset["prompt"], "--model", preset["model"],
           "--w", str(preset["width"]), "--h", str(preset["height"]),
           "--seed", str(seed), "-o", out, "--json", "--no-cool"]
    if preset.get("init"):
        cmd += ["--init", os.path.join(ROOT, preset["init"]),
                "--denoise", str(preset.get("denoise", 0.35))]
    if a.dry_run:
        print(json.dumps({"preset": a.name, "argv": cmd,
                          "post": preset.get("post")}, ensure_ascii=False, indent=2))
        return 0
    r = subprocess.run(cmd, capture_output=True, text=True)
    print(r.stdout.strip().splitlines()[-1] if r.stdout.strip() else "")
    if r.returncode != 0:
        print(r.stderr[-600:], file=sys.stderr)
    return r.returncode


if __name__ == "__main__":
    sys.exit(main())
