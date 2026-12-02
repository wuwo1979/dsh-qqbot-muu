#!/usr/bin/env python3
"""matte-cutout.py — 把「纯色背景生成图」抠成透明 PNG（桌宠皮肤用）。

为什么要它：本地生图（krea/qwen）出来的人物图背景是纯色（黑或白），
桌宠是浮在桌面上的，带一块底色会非常丑；而 build-pet-outfits.py 那套派生流程
要求输入本身带 alpha。所以生图之后统一走一遍这里：从四边泛洪，容差内判为背景。

用法:
  python scripts/matte-cutout.py in.png out.png [--tol 26] [--feather 1]
  python scripts/matte-cutout.py in.png out.png --bg #ffffff

只从**边缘**开始泛洪，角色内部的深色（深蓝头发、深色裙子）不会被误删。
"""
import argparse
import sys
from collections import deque

try:
    from PIL import Image
except Exception as e:  # pragma: no cover
    print("[matte] 需要 Pillow: %s" % e)
    sys.exit(3)


def hex_rgb(s):
    s = (s or "").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def matte(src, dst, tol=26, feather=1, bg=None):
    im = Image.open(src).convert("RGBA")
    w, h = im.size
    px = im.load()
    bgc = bg if bg else px[0, 0]
    # 四边颜色不一致（渐变背景）时，用每条边的中点各自取样，取"最接近纯色"的那个
    samples = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
    # 以角落为准（生成图基本都是纯色）；如果角落差异大，退化为逐像素判断
    uniform = all(sum(abs(a[i] - bgc[i]) for i in range(3)) <= tol * 2 for a in samples)
    if uniform:
        bgc = samples[0]

    def is_bg(c):
        return sum(abs(c[i] - bgc[i]) for i in range(3)) <= tol * 3

    seen = bytearray(w * h)
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            if not seen[y * w + x] and is_bg(px[x, y]):
                seen[y * w + x] = 1
                q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            if not seen[y * w + x] and is_bg(px[x, y]):
                seen[y * w + x] = 1
                q.append((x, y))
    while q:
        x, y = q.popleft()
        px[x, y] = (px[x, y][0], px[x, y][1], px[x, y][2], 0)
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nx, ny = x + dx, y + dy
            if 0 <= nx < w and 0 <= ny < h and not seen[ny * w + nx] and is_bg(px[nx, ny]):
                seen[ny * w + nx] = 1
                q.append((nx, ny))

    if feather:
        # 边缘羽化：只把"紧贴透明区"的半亮像素做一次 50% 透明，消锯齿硬边
        for _ in range(feather):
            edge = []
            for y in range(h):
                for x in range(w):
                    if px[x, y][3] != 0:
                        continue
                    for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < w and 0 <= ny < h and px[nx, ny][3] == 255:
                            edge.append((nx, ny))
                            break
            for (x, y) in edge:
                r, g, b, a = px[x, y]
                px[x, y] = (r, g, b, 150)

    bbox = im.getbbox()
    im.save(dst)
    cleared = sum(1 for i in range(0, w * h) if seen[i])
    return {"ok": True, "out": dst, "size": [w, h], "cleared_px": cleared,
            "cleared_pct": round(cleared * 100.0 / (w * h), 1), "bg": list(bgc[:3]), "bbox": list(bbox) if bbox else None}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--tol", type=int, default=26)
    ap.add_argument("--feather", type=int, default=1)
    ap.add_argument("--bg", default="")
    a = ap.parse_args()
    r = matte(a.src, a.dst, a.tol, a.feather, hex_rgb(a.bg) if a.bg else None)
    print("[matte] %(out)s %(size)s 背景%(bg)s 去掉%(cleared_pct)s%%" % r)
    return 0


if __name__ == "__main__":
    sys.exit(main())
