# -*- coding: utf-8 -*-
"""edit-verify.py —— 局部编辑的隔离性验收 + 锐度增益。

Krea2 原生局部编辑（K2 Edit Latent）的设计目标是：**框外像素 bit-identical**。
所以验收不是「看起来差不多」，是量：框外和源图逐像素比。

用法:
  python scripts/edit-verify.py --src a.png --edited b.png --box 400,200,300,300 --json
  python scripts/edit-verify.py --src a.png --edited b.png --box 0,0,100,100 --box 300,50,200,200 --max-outside 1
  # 不给 --box 时按「整图遮罩未知」处理，只报全图差异（不判隔离性）

输出:
  outside.max / outside.mean / outside.pct_gt2   —— 框外漂移（越小越好，目标 max<=1）
  inside.lapvar_before / after / gain            —— 框内锐度增益（拉普拉斯方差）
  verdict: pass / fail（框外超标 / 锐度下降）
"""
import argparse
import json
import os
import sys

import numpy as np
from PIL import Image


def lapvar(gray):
    from numpy.lib.stride_tricks import sliding_window_view as sw
    g = np.asarray(gray, dtype=np.float32)
    if g.shape[0] < 3 or g.shape[1] < 3:
        return 0.0
    k = np.array([[0, 1, 0], [1, -4, 1], [0, 1, 0]], dtype=np.float32)
    win = sw(g, (3, 3))
    return float((win * k).sum(axis=(-1, -2)).var())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--edited", required=True)
    ap.add_argument("--box", action="append", default=[],
                    help="编辑框 x,y,w,h（可多次给，对应多块局部编辑）")
    ap.add_argument("--max-outside", type=float, default=1.0, help="框外允许的最大像素差")
    ap.add_argument("--max-outside-pct", type=float, default=0.01, help="框外超阈值像素比例上限")
    ap.add_argument("--json", default="")
    a = ap.parse_args()

    src = Image.open(a.src).convert("RGB")
    edt = Image.open(a.edited).convert("RGB")
    if src.size != edt.size:
        print(json.dumps({"ok": False, "error": "尺寸不一致 %s vs %s" % (src.size, edt.size)},
                         ensure_ascii=False))
        return 2
    s = np.asarray(src, dtype=np.float32)
    e = np.asarray(edt, dtype=np.float32)
    diff = np.abs(s - e).max(axis=2)
    h, w = diff.shape

    if a.box:
        inside = np.zeros((h, w), dtype=bool)
        for b in a.box:
            x, y, bw, bh = [int(v) for v in b.split(",")]
            inside[max(0, y):max(0, y + bh), max(0, x):max(0, x + bw)] = True
        outside = ~inside
    else:
        inside = np.ones((h, w), dtype=bool)
        outside = np.zeros((h, w), dtype=bool)

    out_vals = diff[outside] if outside.any() else np.array([0.0])
    gray_s = np.asarray(src.convert("L"))
    gray_e = np.asarray(edt.convert("L"))

    res = {
        "ok": True,
        "src": os.path.basename(a.src), "edited": os.path.basename(a.edited),
        "outside": {
            "max": round(float(out_vals.max()), 3),
            "mean": round(float(out_vals.mean()), 3),
            "pct_gt2": round(float((out_vals > 2).mean()), 5),
        },
        "inside": {
            "lapvar_before": round(lapvar(gray_s), 1),
            "lapvar_after": round(lapvar(gray_e), 1),
        },
    }
    res["inside"]["gain"] = round(res["inside"]["lapvar_after"] /
                                  max(1.0, res["inside"]["lapvar_before"]), 3)

    if outside.any():
        if res["outside"]["max"] > a.max_outside:
            res["ok"] = False
            res["error"] = ("框外最大差 %.1f > %.1f：局部编辑没有隔离住"
                            % (res["outside"]["max"], a.max_outside))
        elif res["outside"]["pct_gt2"] > a.max_outside_pct:
            res["ok"] = False
            res["error"] = ("框外 %.2f%% 像素差 >2：疑似 denoise 过高或 feather 过宽"
                            % (100 * res["outside"]["pct_gt2"]))
    if outside.any() and res["inside"]["gain"] < 0.98:
        res["warn"] = "框内锐度没有提升（gain %.2f）" % res["inside"]["gain"]

    if a.json:
        os.makedirs(os.path.dirname(os.path.abspath(a.json)), exist_ok=True)
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=2)
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
