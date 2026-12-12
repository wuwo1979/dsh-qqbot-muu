# -*- coding: utf-8 -*-
"""palette-check.py —— 画面配色核对（逐像素量，不看「主色桶」的脸色）。

为什么要有它：主人反馈「配色没按配方走」。画风句管线条光影，配色得单独一个口径，
并且要能**量**：一张图里，我们要的那几个颜色到底占了多少像素。

判据：逐像素转 HSV，对每个锚点色算「命中像素比例」：
  - 高饱和锚点（藏青/海青/暖橙）：色相差 ≤ HUE_TOL，且饱和度差 ≤ SAT_TOL
  - 低饱和锚点（米白/浅灰）：明度 ≥ 0.72 且饱和度 ≤ 0.14
每个锚点 cover = 命中像素 / 总像素。全中才算过；超过 3 个锚点时允许缺 1 个（夜景暖光之类）。

用法:
  python scripts/palette-check.py --story config/episodes/xiaolan-intro-v4.json \
      --frames out/episodes/xiaolan-intro-v4/frames --json out/.../palette.json
  python scripts/palette-check.py --image a.png --palette "#1B2A4A,#F3EDE2,#3FA9C9"
"""
import argparse
import colorsys
import glob
import json
import os
import sys

import numpy as np

HUE_TOL = 26.0
SAT_TOL = 0.45
CREAM_V = 0.72
CREAM_S = 0.14
MIN_COVER = 0.012


def hex2rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def rgb2hsv_arr(px):
    """向量化 RGB→HSV（px: H×W×3, 0~1）。"""
    r, g, b = px[..., 0], px[..., 1], px[..., 2]
    mx = px.max(axis=-1)
    mn = px.min(axis=-1)
    d = mx - mn + 1e-9
    h = np.zeros_like(mx)
    m = (mx == r)
    h[m] = ((g - b) / d)[m] % 6
    m = (mx == g)
    h[m] = ((b - r) / d)[m] + 2
    m = (mx == b)
    h[m] = ((r - g) / d)[m] + 4
    h = h * 60.0
    s = np.where(mx > 1e-9, d / (mx + 1e-9), 0.0)
    return h, s, mx


def load_rgb(path):
    from PIL import Image
    im = Image.open(path).convert("RGB").resize((256, 256))
    return np.asarray(im).astype(np.float32) / 255.0


def check(path, palette_hex):
    px = load_rgb(path)
    h, s, v = rgb2hsv_arr(px)
    total = h.size
    anchors = []
    for hx in palette_hex:
        r, g, b = hex2rgb(hx)
        ah, as_, av = colorsys.rgb_to_hsv(r, g, b)
        ah *= 360.0
        if as_ < 0.15:
            hit = (v >= CREAM_V) & (s <= CREAM_S)
        else:
            dh = np.minimum(np.abs(h - ah), 360.0 - np.abs(h - ah))
            hit = (dh <= HUE_TOL) & (np.abs(s - as_) <= SAT_TOL) & (v >= 0.10)
        cover = float(hit.sum()) / total
        anchors.append({"hex": hx, "cover": round(cover, 4),
                        "hit": cover >= MIN_COVER})
    hits = sum(1 for a in anchors if a["hit"])
    need = len(anchors) if len(anchors) <= 3 else len(anchors) - 1
    return {"path": os.path.basename(path), "anchors": anchors,
            "hits": hits, "need": need, "ok": hits >= need}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--story", default="")
    ap.add_argument("--frames", default="")
    ap.add_argument("--image", default="")
    ap.add_argument("--palette", default="")
    ap.add_argument("--json", default="")
    a = ap.parse_args()

    palette = [x.strip() for x in a.palette.split(",") if x.strip()]
    frames = a.frames
    per_shot = {}
    if a.story:
        with open(a.story, "r", encoding="utf-8") as f:
            story = json.load(f)
        palette = palette or list(story.get("palette") or [])
        per_shot = {x["id"]: list(x.get("palette") or []) for x in story.get("shots") or []}
        frames = frames or os.path.join(os.path.dirname(os.path.abspath(a.story)),
                                        "..", "..", "out", "episodes", story["slug"], "frames")
    if not palette and not any(per_shot.values()):
        print(json.dumps({"ok": False, "error": "没有配色锚点（story.palette 或 --palette）"},
                         ensure_ascii=False))
        return 2

    if a.image:
        results = [check(a.image, palette)]
    else:
        results = []
        for p in sorted(glob.glob(os.path.join(frames, "shot-*.png"))):
            if ".enhanced." in p:
                continue
            sid = os.path.basename(p)[5:7]
            pal = per_shot.get(sid) or palette
            if not pal:
                continue
            r = check(p, pal)
            r["shot"] = sid
            results.append(r)

    summary = {"ok": bool(results) and all(r["ok"] for r in results),
               "frames": len(results), "passed": sum(1 for r in results if r["ok"]),
               "detail": results}
    if a.json:
        os.makedirs(os.path.dirname(os.path.abspath(a.json)), exist_ok=True)
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
    print(json.dumps({"ok": summary["ok"], "passed": summary["passed"],
                      "frames": summary["frames"]}, ensure_ascii=False))
    for r in results:
        print("  %-16s %s  %s" % (r["path"], "OK " if r["ok"] else "MISS",
                                  " ".join("%s=%.2f" % (x["hex"], x["cover"]) for x in r["anchors"])))
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
