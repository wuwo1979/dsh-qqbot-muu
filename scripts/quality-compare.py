# -*- coding: utf-8 -*-
"""quality-compare.py —— 同一提示词跨模型/量化档出图，做画质对比。

在**一个进程里**把 ComfyUI 拉起来、跑完全部对比、再收尾（切回日常风扇档）。
这么做是因为 ComfyUI 作为沙箱/agent 的子进程时，调用方一退出就会被清掉；
本地长期服务请用桌面快捷方式（start_comfyui_8191.vbs），这个脚本只负责跑对比。

用法:
  python scripts/quality-compare.py -p "提示词A" -p "提示词B" --models schnell,dev,dev8,krea
  python scripts/quality-compare.py -p "..." --models dev8 --tag night
输出: F:\\qqbot\\data\\showcase\\compare-<tag>-<model>-<n>.png
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
OUT = os.path.join(ROOT, "data", "showcase")
COMFY = "http://127.0.0.1:8191"
CREATE_NO_WINDOW = 0x08000000


def comfy_up():
    try:
        urllib.request.urlopen(COMFY + "/system_stats", timeout=3).close()
        return True
    except Exception:
        return False


def start_comfy():
    if comfy_up():
        return None
    if not comfy_up():
        p = subprocess.Popen([sys.executable, os.path.join(ROOT, "services", "comfyui", "run_comfy.py")],
                             creationflags=CREATE_NO_WINDOW,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(60):
            time.sleep(3)
            if comfy_up():
                return p
        raise SystemExit("ComfyUI 起不来，看 F:\\qqbot\\logs\\comfyui8191.log")


def contact_sheet(rows, tag):
    """把同一批对比图拼成一张带标注的网格，方便一眼看画质差异。"""
    from PIL import Image, ImageDraw
    good = [r for r in rows if r.get("ok") and (r.get("files") or [])]
    if not good:
        return None
    models = []
    for r in good:
        if r["model"] not in models:
            models.append(r["model"])
    prompts = sorted({int(r.get("prompt_no") or 0) for r in good})
    cell_w, pad, label_h = 560, 10, 34
    cols = len(models)
    # 先算每行缩略图高度（不同档位尺寸不一样：schnell 1024x1024 / dev8 1216x832）
    grid = {}
    row_h = {}
    for r in good:
        p = int(r.get("prompt_no") or 0)
        im = Image.open(r["files"][0]).convert("RGB")
        h = max(1, int(im.height * cell_w / im.width))
        grid[(p, r["model"])] = im.resize((cell_w, h), Image.LANCZOS)
        row_h[p] = max(row_h.get(p, 0), h)
    sheet = Image.new("RGB", (pad + cols * (cell_w + pad),
                              pad + sum(row_h[p] + label_h + pad for p in prompts)), (24, 24, 28))
    draw = ImageDraw.Draw(sheet)
    y = pad
    for p in prompts:
        for ci, m in enumerate(models):
            im = grid.get((p, m))
            if im is None:
                continue
            x = pad + ci * (cell_w + pad)
            sheet.paste(im, (x, y))
            r = next((x for x in good if int(x.get("prompt_no") or 0) == p and x["model"] == m), {})
            cap = "%s  %sx%s  %ss" % (m, r.get("width") or "?", r.get("height") or "?",
                                      r.get("seconds") or "?")
            draw.text((x + 6, y + row_h[p] + 8), cap, fill=(232, 232, 236))
        y += row_h[p] + label_h + pad
    path = os.path.join(OUT, "compare-%s-sheet.png" % tag)
    sheet.save(path)
    return path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--prompt", action="append", required=True)
    ap.add_argument("--models", default="schnell,dev,dev8,krea")
    ap.add_argument("--seed", type=int, default=20261127)
    ap.add_argument("--tag", default=time.strftime("%m%d-%H%M"))
    a = ap.parse_args()
    os.makedirs(OUT, exist_ok=True)
    proc = start_comfy()
    rows = []
    try:
        subprocess.run([sys.executable, os.path.join(SCRIPTS, "gpu-mode.py"), "--task"],
                       creationflags=CREATE_NO_WINDOW)
        for i, prompt in enumerate(a.prompt, 1):
            for model in [m.strip() for m in a.models.split(",") if m.strip()]:
                out = os.path.join(OUT, "compare-%s-%s-%d.png" % (a.tag, model, i))
                print("\n=== [%s] model=%s ===" % (i, model), flush=True)
                p = subprocess.run([sys.executable, os.path.join(SCRIPTS, "gen-image.py"),
                                    "-p", prompt, "--model", model, "--seed", str(a.seed),
                                    "--no-cool", "-o", out, "--json"],
                                   capture_output=True, text=True, creationflags=CREATE_NO_WINDOW)
                line = [x for x in (p.stdout or "").splitlines() if x.startswith("{")]
                info = json.loads(line[-1]) if line else {"ok": False, "error": (p.stderr or "")[-200:]}
                info.update({"model": model, "prompt_no": i})
                rows.append(info)
                print("[%s] %s" % (model, json.dumps(info, ensure_ascii=False)), flush=True)
    finally:
        subprocess.run([sys.executable, os.path.join(SCRIPTS, "gpu-mode.py"), "--restore",
                        "--idle-temp", "52", "--timeout", "120"], creationflags=CREATE_NO_WINDOW)
        if proc:
            proc.terminate()
    json.dump(rows, open(os.path.join(OUT, "compare-%s.json" % a.tag), "w", encoding="utf-8"),
              ensure_ascii=False, indent=2)
    sheet = contact_sheet(rows, a.tag)
    if sheet:
        print("[sheet] %s" % sheet)
    print("\n[done] %d 张 -> %s" % (len(rows), OUT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
