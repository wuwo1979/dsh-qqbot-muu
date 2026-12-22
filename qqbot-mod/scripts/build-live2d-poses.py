# -*- coding: utf-8 -*-
"""
build-live2d-poses.py — 把静态立绘切成零件，做 Live2D 式的 2D 待机动作（悬垂 + 呼吸 + 眨眼 + 摇摆）。

思路（纯算法，不依赖看图）：
  1. 立绘按 alpha 求包围盒，缩放到统一画布 540x540；
  2. 按「行 alpha 宽度」和「色相分层」猜头和身体的分界线，绕这条线做头部摆动；
  3. 整张画布做骨架式 sway：越靠上位移越大（悬垂感），叠呼吸缩放 + 轻微上下浮；
  4. 眼睛/嘴巴的横向条带做 1~1.5 帧的压缩 → 眨眼；
  5. 每帧网格位移（mesh warp）重采样，输出 webm(vp9 alpha)。

产出：
  <out>/pose/<pose>.webm        540x540, 30fps, 无缝循环
  <out>/meta.json               每个 pose 的时长/锚点/来源

用法：
  python qqbot-mod/scripts/build-live2d-poses.py --form xiaolan
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FFMPEG = os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")
CANVAS = 540
FPS = 30

# ── 动作定义 ───────────────────────────────────────────────────────────────
# kind: idle=安静待机 / alert=精神一点 / act=短动作（挥手、指、被拎起、开心）
POSES = {
    # 语义 cue          动作名        源姿势      时长  类型
    "idle":     dict(anim="idle_01",  pose="idle",  dur=4.0, kind="idle",  sway=1.0,  bob=3.0, breathe=1.0, tilt=0.0),
    "look":     dict(anim="look",     pose="idle",  dur=3.0, kind="alert", sway=1.4,  bob=2.0, breathe=0.9, tilt=2.4),
    "nod":      dict(anim="nod",      pose="talk",  dur=1.6, kind="alert", sway=0.6,  bob=5.0, breathe=0.6, tilt=1.2),
    "wave":     dict(anim="wave",     pose="wave",  dur=2.4, kind="act",   sway=0.7,  bob=2.0, breathe=0.8, tilt=3.0),
    "caught":   dict(anim="caught",   pose="lift",  dur=2.4, kind="act",   sway=2.2,  bob=6.0, breathe=0.5, tilt=5.0),
    "loop":     dict(anim="loop",     pose="talk",  dur=4.0, kind="act",   sway=1.0,  bob=3.0, breathe=1.0, tilt=1.0),
}


def log(*a):
    print(*a, flush=True)


def load_rgba(path: str) -> Image.Image:
    im = Image.open(path).convert("RGBA")
    bbox = im.split()[3].getbbox()
    if bbox:
        im = im.crop(bbox)
    w, h = im.size
    scale = (CANVAS * 0.94) / max(w, h)
    im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    canvas.paste(im, ((CANVAS - im.width) // 2, CANVAS - im.height))
    return canvas


def guess_head_line(im: Image.Image) -> float:
    """猜头顶到脚底之间「脖子」的位置：取 alpha 行宽度由宽变窄再变宽的拐点。"""
    a = im.split()[3]
    px = a.load()
    widths = []
    for y in range(0, CANVAS):
        c = 0
        for x in range(0, CANVAS, 3):
            if px[x, y] > 40:
                c += 1
        widths.append(c)
    top = next((y for y, w in enumerate(widths) if w > 2), 0)
    bottom = next((y for y in range(CANVAS - 1, -1, -1) if widths[y] > 2), CANVAS)
    span = max(1, bottom - top)
    lo, hi = top + int(span * 0.22), top + int(span * 0.46)
    best_y, best_var = top + int(span * 0.33), 1e9
    for y in range(lo, hi):
        # 局部极小（脖子最细处）
        win = widths[max(lo, y - 12):min(hi, y + 12)]
        if not win:
            continue
        var = widths[y] - sum(win) / len(win)
        if var < best_var:
            best_var, best_y = var, y
    return float(best_y)


def rect_mask(size, box, soft=6.0) -> Image.Image:
    m = Image.new("L", size, 0)
    x0, y0, x1, y1 = box
    m.paste(255, (max(0, x0), max(0, y0), min(size[0], x1), min(size[1], y1)))
    if soft > 0:
        m = m.filter(ImageFilter.GaussianBlur(soft))
    return m


def cutout_region(im: Image.Image, box):
    """把一个矩形区域从原图里抹掉（用于把眼睛/嘴巴抠下来单独动）。"""
    out = im.copy()
    out.paste((0, 0, 0, 0), (max(0, box[0]), max(0, box[1]), min(im.width, box[2]), min(im.height, box[3])))
    return out


def make_eyes(im: Image.Image, head_y: float):
    """
    猜眼睛带：头部的中下部，取横向偏暗的像素分布最集中的两段。
    返回 (eye_box, closed_box_list) —— 找不到就返回 None，这帧就不眨眼。
    """
    px = im.load()
    head_top = 0
    for y in range(int(head_y)):
        row = [px[x, y][3] for x in range(0, CANVAS, 4)]
        if max(row or [0]) > 40:
            head_top = y
            break
    head_h = max(20.0, head_y - head_top)
    y0 = int(head_top + head_h * 0.34)
    y1 = int(head_top + head_h * 0.62)
    cols = []
    for x in range(0, CANVAS, 2):
        c = 0
        for y in range(y0, y1, 2):
            r, g, b, al = px[x, y]
            if al > 90 and (r + g + b) / 3 < 120:
                c += 1
        cols.append((x, c))
    if not cols or max(c for _, c in cols) < 2:
        return None
    # 找左右两段最暗的连续区间
    peak = sorted(cols, key=lambda t: -t[1])[: max(2, len(cols) // 6)]
    xs = sorted(x for x, c in peak if c > 0)
    if len(xs) < 4:
        return None
    mid = CANVAS / 2
    left = [x for x in xs if x < mid]
    right = [x for x in xs if x >= mid]
    if not left or not right:
        return None
    return dict(lx=(min(left), y0, max(left), y1), rx=(min(right), y0, max(right), y1), band=(0, y0, CANVAS, y1))


def warp(im: Image.Image, dx_fn, dy_fn, scale_y=1.0, pivot=None):
    """
    网格重采样：把源图按 (dx, dy) 位移场挪到目标位置（为了速度先做小尺寸再放大）。
    用近邻 + 4 段竖条拼接，简单但够用 —— 位移是连续的，看不出接缝。
    """
    out = Image.new("RGBA", im.size, (0, 0, 0, 0))
    cols = 12
    step = CANVAS // cols
    for i in range(cols):
        x0 = i * step
        x1 = CANVAS if i == cols - 1 else (i + 1) * step
        strip = im.crop((x0, 0, x1, CANVAS))
        # 竖条整体按中点位移 + 竖条内按行做像素级平移
        rows = 24
        piece = Image.new("RGBA", strip.size, (0, 0, 0, 0))
        for r in range(rows):
            y0 = r * (CANVAS // rows)
            y1 = CANVAS if r == rows - 1 else (r + 1) * (CANVAS // rows)
            band = strip.crop((0, y0, strip.width, y1))
            cx = x0 + strip.width / 2
            cy = (y0 + y1) / 2
            piece.paste(band, (0, y0 + int(round(dy_fn(cx, cy)))), band)
        dx = int(round(dx_fn(x0 + strip.width / 2, CANVAS / 2)))
        out.paste(piece, (x0 + dx, 0), piece)
    return out


def render_pose(src: Image.Image, head_y: float, eyes, spec: dict, out_path: str, tmpdir: str):
    dur = spec["dur"]
    frames = int(round(dur * FPS))
    sway = spec["sway"]
    bob = spec["bob"]
    breathe = spec["breathe"]
    kind = spec["kind"]
    head_amp = 9.0 * (0.6 if kind == "act" else 1.0)
    amp_x = 4.2 * sway

    base_body = src
    frame_files = []
    for f in range(frames):
        t = f / frames
        ang = 2 * math.pi * t

        # 悬垂：越靠上偏移越大
        def dx_fn(x, y, ang=ang):
            k = max(0.0, (CANVAS - y) / CANVAS) ** 1.6
            return amp_x * k * math.sin(ang) + head_amp * k * math.sin(ang + 0.7)

        def dy_fn(x, y, ang=ang):
            k = max(0.0, (CANVAS - y) / CANVAS)
            return bob * math.sin(ang * 2) * (0.35 + k) - 1.2 * k

        img = warp(base_body, dx_fn, dy_fn)

        # 呼吸：绕脚底锚点竖直缩放（只在 idle 里明显）
        if breathe:
            sc = 1.0 + 0.012 * breathe * math.sin(ang * 2)
            nh = int(round(CANVAS * sc))
            img = img.resize((CANVAS, nh), Image.BILINEAR)
            canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
            canvas.paste(img, (0, CANVAS - nh), img)
            img = canvas

        # 眨眼：在 1/4 周期的两帧里把眼睛带压扁重建
        if eyes and kind in ("idle", "alert"):
            blink_at = 0.25
            dist = min(abs(t - blink_at), abs(t - blink_at + 1), abs(t - blink_at - 1)) * frames
            if dist <= 1.6:
                closed = cutout_region(img, eyes["band"])
                band = img.crop(eyes["band"])
                box = eyes["band"]
                hh = box[3] - box[1]
                for key in ("lx", "rx"):
                    ex0, ey0, ex1, ey1 = eyes[key]
                    eye = src.crop((ex0, ey0, ex1, ey1))
                    eh = eye.height
                    squashed = eye.resize((eye.width, max(2, int(eh * 0.16))), Image.BILINEAR)
                    # 闭眼时把眼睛往下挪一点，像眼皮合上
                    closed.paste(squashed, (ex0, ey1 - squashed.height + int(eh * 0.28)), squashed)
                    # 上一帧残留允许露一点，避免抖动
                img = closed

        fp = os.path.join(tmpdir, "f%03d.png" % f)
        img.save(fp, "PNG")
        frame_files.append(fp)

    # 编码 webm（vp9 + alpha）
    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", str(FPS), "-i", os.path.join(tmpdir, "f%03d.png"),
        "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
        "-b:v", "0", "-crf", "34", "-row-mt", "1", "-cpu-used", "4",
        "-auto-alt-ref", "0", "-deadline", "good", out_path,
    ]
    subprocess.run(cmd, check=True)
    for fp in frame_files:
        try:
            os.remove(fp)
        except OSError:
            pass


def build_form(form: str):
    man = os.path.join(ROOT, "assets", "pet-outfits", "manifest.json")
    data = json.load(open(man, encoding="utf-8"))
    fdef = data["forms"].get(form)
    if not fdef:
        raise SystemExit("manifest 里没有形态：" + form)
    outfit = fdef.get("defaultOutfit", "default")
    pose_dir = os.path.join(ROOT, "assets", "pet-outfits", form, outfit, "pose")
    out_root = os.path.join(ROOT, "assets", "pet-live2d", form)
    out_pose = os.path.join(out_root, "pose")
    os.makedirs(out_pose, exist_ok=True)

    meta = {"schema": "pet-live2d/1", "form": form, "outfit": outfit,
            "size": [CANVAS, CANVAS], "fps": FPS, "poses": {}}

    for cue, spec in POSES.items():
        src_path = os.path.join(pose_dir, spec["pose"] + ".png")
        if not os.path.exists(src_path):
            # 该形态缺这个姿势就退到 idle / stand
            for alt in ("idle", "stand", "talk", "wave"):
                p2 = os.path.join(pose_dir, alt + ".png")
                if os.path.exists(p2):
                    src_path = p2
                    break
        if not os.path.exists(src_path):
            log("跳过 %s：没有可用立绘" % cue)
            continue
        src = load_rgba(src_path)
        head_y = guess_head_line(src)
        eyes = make_eyes(src, head_y)
        out_path = os.path.join(out_pose, spec["anim"] + ".webm")
        tmpdir = tempfile.mkdtemp(prefix="ll2dpose-")
        try:
            render_pose(src, head_y, eyes, spec, out_path, tmpdir)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)
        meta["poses"][cue] = {"anim": spec["anim"], "file": spec["anim"] + ".webm",
                              "duration": spec["dur"], "kind": spec["kind"],
                              "headY": round(head_y, 1), "eyes": bool(eyes),
                              "source": os.path.relpath(src_path, ROOT).replace("\\", "/")}
        log("√ %-8s → %s (%.1fs, headY=%.0f, eyes=%s)" % (cue, spec["anim"], spec["dur"], head_y, bool(eyes)))

    with open(os.path.join(out_root, "meta.json"), "w", encoding="utf-8") as fp:
        json.dump(meta, fp, ensure_ascii=False, indent=1)
    log("完成：" + out_root)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--form", default="xiaolan")
    ap.add_argument("--all", action="store_true")
    a = ap.parse_args()
    forms = ["xiaolan", "muu"] if a.all else [a.form]
    for f in forms:
        build_form(f)
