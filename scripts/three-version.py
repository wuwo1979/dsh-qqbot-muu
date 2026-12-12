# -*- coding: utf-8 -*-
"""three-version.py —— 单镜三版验证（原图 / 放大 / 局部精修）的编排与验收。

三版定义（对应 Krea2 精度档）：
  A 原图      = 1536 首采（compose）
  B 放大版    = A → Lanczos 1.5x → 低 denoise 二次采样（resample, 0.35）
  C 局部精修  = A → Krea2 原生局部编辑（只框脸/眼/发丝边/褶皱交界）

三种模式：
  plan     只打印计划与缺件（不碰 GPU）
  simulate 不跑模型，用 PIL 把 A/B 的几何链路走通、C 用占位，并用 edit-verify 验收框架自检
  run      真跑（要求 Krea2 权重/LoRA/节点齐备，且 gen-image 支持 krea2 arch）

用法:
  python scripts/three-version.py --base out/.../shot-04.png --out-dir tmp/three --mode plan
  python scripts/three-version.py --base ... --mode simulate
  python scripts/three-version.py --prompt "..." --mode run --out-dir ...
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
PY = sys.executable


def log(m):
    print("[3v] %s" % m, flush=True)


def run(cmd, dry=False):
    if dry:
        log("DRY %s" % " ".join(cmd))
        return {"dry": True}
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError("命令失败: %s\n%s" % (p.returncode, (p.stdout + p.stderr)[-600:]))
    return {"rc": 0, "argv": cmd}


def preflight():
    r = run([PY, os.path.join(SCRIPTS, "imagegen.py"), "pipeline", "--pipeline",
             "krea2-draft", "--prompt", "x", "--out", os.path.join(ROOT, "tmp", "3v-pre.png"),
             "--dry-run"], dry=False)
    return r


def plan(base, outdir):
    os.makedirs(outdir, exist_ok=True)
    steps = [
        "A 原图:  compose(krea2, 1536x864)",
        "B 放大:  A --lanczos 1.5x--> %s/02-upscaled.png --resample denoise 0.35"
        % outdir.replace("\\", "/"),
        "C 局部:  A --Krea2Edit(GroundedEncode+ModelPatch, box=face/eyes/hair_edge/fabric_folds,"
        " denoise 0.3)--> %s/03-local-edit.png" % outdir.replace("\\", "/"),
    ]
    for s in steps:
        log(s)
    return {"steps": steps}


def simulate(base, outdir, box):
    os.makedirs(outdir, exist_ok=True)
    t0 = time.time()
    a_path = os.path.join(outdir, "01-original.png")
    shutil.copyfile(base, a_path)

    im = Image.open(base).convert("RGB")
    b_path = os.path.join(outdir, "02-upscaled.png")
    im.resize((int(im.width * 1.5), int(im.height * 1.5)), Image.LANCZOS).save(b_path)

    c_path = os.path.join(outdir, "03-local-edit.png")
    shutil.copyfile(base, c_path)  # 占位：真跑时由 Krea2Edit 输出

    ver = subprocess.run([PY, os.path.join(SCRIPTS, "edit-verify.py"), "--src", base,
                          "--edited", c_path, "--box", box,
                          "--json", os.path.join(outdir, "verify.json")],
                         capture_output=True, text=True)
    try:
        verify = json.loads(ver.stdout.strip().splitlines()[-1])
    except Exception:
        verify = {"ok": False, "raw": (ver.stdout + ver.stderr)[-400:]}

    report = {"mode": "simulate", "base": base, "outdir": outdir,
              "versions": [
                  {"id": "A", "path": a_path, "note": "原图（真跑时由 compose 生成）"},
                  {"id": "B", "path": b_path, "note": "Lanczos 1.5x（真跑时接 resample 0.35）"},
                  {"id": "C", "path": c_path, "note": "占位；真跑时接 Krea2Edit 局部编辑"},
              ],
              "verify": verify, "seconds": round(time.time() - t0, 1),
              "skipped": ["compose(krea2 首采)", "resample(krea2 二次采样)",
                          "local_edit(Krea2Edit)"],
              "reason": "不启动实际生图：本轮只验编排/验收框架"}
    p = os.path.join(outdir, "report.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    log("simulate 完成 -> %s（verify ok=%s）" % (p, verify.get("ok")))
    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="")
    ap.add_argument("--prompt", default="")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--mode", choices=["plan", "simulate", "run"], default="plan")
    ap.add_argument("--box", default="", help="x,y,w,h；simulate 默认取图中央 1/3")
    ap.add_argument("--scale", type=float, default=1.5)
    a = ap.parse_args()

    base = a.base
    if not base:
        # 没给图就从已有产物里挑一张有人物的（只读，不生成）
        cand = os.path.join(ROOT, "out", "episodes", "xiaolan-intro-v4", "frames",
                            "ab-animagine-hybrid-04.png")
        if os.path.exists(cand):
            base = cand
            log("未给 --base，用现成图: %s" % base)
    if not base or not os.path.exists(base):
        print(json.dumps({"ok": False, "error": "缺 --base 且没有现成图"}, ensure_ascii=False))
        return 2

    im = Image.open(base)
    box = a.box
    if not box:
        bw, bh = im.width // 3, im.height // 3
        box = "%d,%d,%d,%d" % ((im.width - bw) // 2, (im.height - bh) // 2, bw, bh)

    if a.mode == "plan":
        r = plan(base, a.out_dir)
        print(json.dumps({"ok": True, "mode": "plan", **r}, ensure_ascii=False, indent=2))
        return 0
    if a.mode == "simulate":
        r = simulate(base, a.out_dir, box)
        print(json.dumps({"ok": True, "mode": "simulate", "out": a.out_dir,
                          "verify": r["verify"].get("ok")}, ensure_ascii=False))
        return 0
    # run：真跑（本轮会因缺 LoRA/未接 krea2 arch 而明确失败，不静默）
    cmd = [PY, os.path.join(SCRIPTS, "imagegen.py"), "pipeline", "--pipeline",
           "krea2-precision", "--prompt", a.prompt or "dense prompt here", "--out",
           os.path.join(a.out_dir, "final.png")]
    run(cmd)
    return 0


if __name__ == "__main__":
    sys.exit(main())
