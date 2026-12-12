# -*- coding: utf-8 -*-
"""imagegen.py —— 生图调用层（唯一入口）。

为什么要有它：以前出图靠命令行手拼参数（模型/步数/cfg/denoise/提示词语法各写各的），
同一条产线里换个模型就要改脚本。这里把「模型档位」「提示词模板」「流水线阶段」三样
都收进 config/*.json，代码只负责按阶段调度，不改代码就能换模型、换顺序、换参数。

三层：
  config/image-profiles.json   模型档位（engine / prompt_lang / size / params / caps）
  config/prompt-templates.json 提示词模板（natural 句子 vs booru 标签，质量词与负向）
  config/image-profiles.json → pipelines  阶段序列（compose → style → upscale → tile_refine / hires）

底层仍然调 scripts/gen-image.py（它有 ComfyUI HTTP 的那套活），本脚本不直接碰 ComfyUI。

用法:
  python scripts/imagegen.py pipeline --pipeline anime-still --prompt "..." --out out.png [--dry-run]
  python scripts/imagegen.py compose  --model krea      --prompt "..." --out base.png
  python scripts/imagegen.py style    --model animagine --init base.png --prompt "..." --denoise 0.55 --out styled.png
  python scripts/imagegen.py upscale  --in styled.png --scale 2 --out up.png
  python scripts/imagegen.py tile-refine --model animagine --init up.png --prompt "..." --tile 768 --overlap 96 --denoise 0.25 --out final.png
  python scripts/imagegen.py models | pipelines
  python scripts/imagegen.py self-test-tiles --in up.png --tile 768 --overlap 96   # 只验证切块融合，不出图

产物: 每张图旁边一份 <out>.manifest.json（每阶段模型/参数/耗时/提示词全文），可审计。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
PY = sys.executable
GEN = os.path.join(SCRIPTS, "gen-image.py")
PROFILES = os.path.join(ROOT, "config", "image-profiles.json")
TEMPLATES = os.path.join(ROOT, "config", "prompt-templates.json")
TMP = os.path.join(ROOT, "tmp", "imagegen")


def log(msg):
    print("[imagegen] %s" % msg, flush=True)


def load_json(p):
    with open(p, "r", encoding="utf-8") as f:
        return json.load(f)


def models():
    return load_json(PROFILES)["models"]


def pipelines():
    return load_json(PROFILES)["pipelines"]


def template_for(model_id):
    m = models()[model_id]
    return load_json(TEMPLATES)[m["prompt_lang"]]


def compose_prompt(model_id, prompt, character="", palette="", must_show=None, extra="",
                   identity="", materials="", details=""):
    """按模板顺序拼最终提示词；booru 模板会自动加质量词和风格标签。

    natural_dense（Krea2）：完整句子，不用逗号列表、不加质量词、不用权重。
    """
    m = models()[model_id]
    tpl = template_for(model_id)
    if m["prompt_lang"] == "natural_dense":
        head = tpl.get("style_anchor", "").strip().rstrip(".")
        body = [prompt, identity or character, materials or palette,
                details or ", ".join(must_show or []), extra]
        sents = [head] + [b.strip().rstrip(".") for b in body if b and b.strip()]
        return ". ".join([s for s in sents if s]) + "."
    fields = {
        "style": tpl.get("style_tags", ""),
        "quality": tpl.get("quality", ""),
        "palette": palette,
        "character": character,
        "scene": prompt,
        "must_show": ", ".join(must_show or []),
        "extra": extra,
    }
    if m["prompt_lang"] == "booru":
        parts = [fields[k] for k in tpl["order"] if fields.get(k)]
        return ", ".join([p.strip().strip(",") for p in parts if p.strip()])
    parts = [fields[k] for k in tpl["order"] if fields.get(k)]
    return ". ".join([p.strip().rstrip(".") for p in parts if p.strip()]) + "."


def negative_for(model_id):
    return template_for(model_id).get("negative", "")


# ── 工具链预检（Krea2 档依赖的自定义节点 / LoRA / 权重） ──────────────────
OP_REQUIRES = {
    "local_edit": {"comfyui-krea2edit", "krea2_fp8", "krea2_te", "krea2_vae"},
    "tiled_refine": {"ComfyUI-TiledUpscale", "krea2_identity_edit_v2"},
    "vsr_upscale": {"rtx_vsr"},
}


def tooling():
    return load_json(PROFILES).get("tooling") or {}


def preflight(pipeline_name, strict=False):
    """跑之前先算清楚缺什么：缺节点就直说，别让人等到跑一半才炸。"""
    pl = pipelines()[pipeline_name]
    need_models = {models()[s["model"]]["model"] for s in pl["stages"] if s.get("model")}
    need_tools = set()
    for s in pl["stages"]:
        need_tools |= OP_REQUIRES.get(s["op"], set())
    rows = []
    for key, t in tooling().items():
        relevant = key in need_tools or key in need_models
        if not relevant:
            continue
        p = t.get("path", "")
        exists = False
        if p and not p.startswith("builtin:"):
            exists = os.path.exists(os.path.join(ROOT, "services", "comfyui", p))
        rows.append({"key": key, "type": t.get("type"), "path": p,
                     "installed": bool(t.get("installed") or exists),
                     "hint": t.get("hint", "")})
    missing = [r for r in rows if not r["installed"]]
    for r in rows:
        log("preflight %-22s %-11s %s" % (r["key"], r["type"],
                                          "OK" if r["installed"] else "MISSING"))
        if not r["installed"] and r["hint"]:
            log("           └ %s" % r["hint"])
    if missing and strict:
        raise SystemExit("[imagegen] 缺 %d 个组件，先装：%s"
                         % (len(missing), ", ".join(m["key"] for m in missing)))
    return {"rows": rows, "missing": missing, "ok": not missing}


def run(cmd, timeout=3600, dry=False):
    if dry:
        log("DRY %s" % " ".join(cmd))
        return {"dry": True, "argv": cmd}
    t0 = time.time()
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError("命令失败 rc=%s\n%s\n%s" % (p.returncode, p.stdout[-800:], p.stderr[-800:]))
    return {"argv": cmd, "seconds": round(time.time() - t0, 1)}


def gen_cmd(model_id, prompt, out, seed, init="", denoise=0.0, size=None, hires=0.0,
            hires_denoise=0.4, hires_steps=0, dry=False):
    m = models()[model_id]
    w, h = size or m["size"]
    args = [PY, "-u", GEN, "-p", prompt, "--model", m["model"],
            "--w", str(w), "--h", str(h), "-o", out, "--json", "--no-cool",
            "--seed", str(seed)]
    for k, v in (m.get("params") or {}).items():
        args += ["--" + k, str(v)]
    neg = negative_for(model_id)
    if neg and m["engine"] == "sd":
        args += ["-n", neg]
    if init:
        args += ["--init", init, "--denoise", str(denoise)]
    if hires:
        args += ["--hires", str(hires), "--hires-denoise", str(hires_denoise),
                 "--hires-steps", str(hires_steps)]
    return args


# ── 阶段实现 ────────────────────────────────────────────────────────────────
def _compose_for(stage, ctx):
    model = stage["model"]
    return compose_prompt(model, ctx["prompt"],
                          ctx.get("identity") or ctx.get("character", ""),
                          ctx.get("materials") or ctx.get("palette", ""),
                          ctx.get("must_show"), ctx.get("extra", ""),
                          identity=ctx.get("identity", ""),
                          materials=ctx.get("materials", ""),
                          details=ctx.get("details", ""))


def stage_compose(stage, ctx, dry=False):
    model = stage["model"]
    seed = ctx["seed"]
    out = os.path.join(ctx["tmpdir"], "01-compose.png")
    prompt = _compose_for(stage, ctx)
    cmd = gen_cmd(model, prompt, out, seed, size=stage.get("size"), dry=dry)
    r = run(cmd, dry=dry)
    return {"op": "compose", "model": model, "prompt": prompt, "out": out, **r}


def stage_style(stage, ctx, dry=False):
    model = stage["model"]
    src = ctx["temp_last"]
    out = os.path.join(ctx["tmpdir"], "02-style.png")
    prompt = _compose_for(stage, ctx)
    cmd = gen_cmd(model, prompt, out, ctx["seed"], init=src, denoise=stage.get("denoise", 0.55),
                  dry=dry)
    r = run(cmd, dry=dry)
    return {"op": "style", "model": model, "denoise": stage.get("denoise"), "prompt": prompt,
            "out": out, **r}


def stage_hires(stage, ctx, dry=False):
    model = stage["model"]
    out = os.path.join(ctx["tmpdir"], "02-hires.png")
    prompt = _compose_for(stage, ctx)
    cmd = gen_cmd(model, prompt, out, ctx["seed"], size=stage.get("size"),
                  hires=stage.get("scale", 2.0), hires_denoise=stage.get("denoise", 0.4),
                  dry=dry)
    r = run(cmd, dry=dry)
    return {"op": "hires", "model": model, "prompt": prompt, "out": out, **r}


def stage_upscale(stage, ctx, dry=False):
    from PIL import Image
    src = ctx["temp_last"]
    out = os.path.join(ctx["tmpdir"], "03-upscale.png")
    scale = float(stage.get("scale", 2.0))
    if not dry:
        im = Image.open(src).convert("RGB")
        im.resize((int(im.width * scale), int(im.height * scale)), Image.LANCZOS).save(out)
    else:
        log("DRY upscale %s x%.1f -> %s" % (src, scale, out))
    return {"op": "upscale", "method": stage.get("method", "lanczos"), "scale": scale,
            "out": out, "seconds": 0}


def _tiles(w, h, tile, overlap):
    stride = max(1, tile - overlap)
    xs, x0 = [], 0
    while True:
        x = min(x0, max(0, w - tile))
        xs.append(x)
        if x >= w - tile:
            break
        x0 += stride
    ys, y0 = [], 0
    while True:
        y = min(y0, max(0, h - tile))
        ys.append(y)
        if y >= h - tile:
            break
        y0 += stride
    return [(x, y) for y in ys for x in xs]


def _feather_mask(tile, overlap, feather=("top", "bottom", "left", "right")):
    """羽化权重：只在「有邻居的那几条边」做渐变，贴图像边的边保持 1。

    不这么做，图像外边缘会有一圈权重 0 的空洞（拼出来发黑）——第一版就踩了。
    """
    import numpy as np
    m = np.ones((tile, tile), dtype=np.float32)
    if overlap > 0:
        ramp = np.linspace(0.0, 1.0, overlap, dtype=np.float32)
        if "top" in feather:
            m[:overlap, :] *= ramp[:, None]
        if "bottom" in feather:
            m[-overlap:, :] *= ramp[::-1][:, None]
        if "left" in feather:
            m[:, :overlap] *= ramp[None, :]
        if "right" in feather:
            m[:, -overlap:] *= ramp[::-1][None, :]
    return m


def stage_tile_refine(stage, ctx, dry=False):
    """分块精修：只提线、不动构图。

    整图 hires（denoise 0.4）会改掉小道具、把线抹软（已实测）。分块 + 低 denoise
    （0.22~0.28）+ 重叠羽化，能把边缘重新画利，同时不大改内容。
    """
    import numpy as np
    from PIL import Image
    model = stage["model"]
    tile = int(stage.get("tile", 768))
    overlap = int(stage.get("overlap", 96))
    denoise = float(stage.get("denoise", 0.25))
    src = ctx["temp_last"]
    out = os.path.join(ctx["tmpdir"], "04-tile-refine.png")
    prompt = compose_prompt(model, ctx["prompt"], ctx.get("character", ""),
                            ctx.get("palette", ""), ctx.get("must_show"), ctx.get("extra", ""))
    if dry and not os.path.exists(src):
        log("DRY tile-refine %s tile=%d overlap=%d denoise=%.2f -> %s（上游图未生成，跳过切块计算）"
            % (src, tile, overlap, denoise, out))
        return {"op": "tile_refine", "tiles": None, "tile": tile, "overlap": overlap,
                "denoise": denoise, "prompt": prompt, "out": out, "dry": True}
    im = Image.open(src).convert("RGB")
    w, h = im.size
    pts = _tiles(w, h, tile, overlap)
    if dry:
        log("DRY tile-refine %dx%d tile=%d overlap=%d -> %d 块" % (w, h, tile, overlap, len(pts)))
        return {"op": "tile_refine", "tiles": len(pts), "tile": tile, "overlap": overlap,
                "denoise": denoise, "out": out, "dry": True}

    acc = np.zeros((h, w, 3), dtype=np.float32)
    wsum = np.zeros((h, w, 1), dtype=np.float32)
    os.makedirs(ctx["tmpdir"], exist_ok=True)
    for i, (x, y) in enumerate(pts):
        feather = []
        if y > 0:
            feather.append("top")
        if y + tile < h:
            feather.append("bottom")
        if x > 0:
            feather.append("left")
        if x + tile < w:
            feather.append("right")
        mask = _feather_mask(tile, overlap, tuple(feather))[:, :, None]
        crop = im.crop((x, y, x + tile, y + tile))
        tin = os.path.join(ctx["tmpdir"], "tile-in-%02d.png" % i)
        tout = os.path.join(ctx["tmpdir"], "tile-out-%02d.png" % i)
        crop.save(tin)
        cmd = gen_cmd(model, prompt, tout, ctx["seed"] + i, init=tin, denoise=denoise,
                      size=[tile, tile])
        run(cmd)
        t = np.asarray(Image.open(tout).convert("RGB"), dtype=np.float32)
        if t.shape[:2] != (tile, tile):
            t = np.asarray(Image.fromarray(t.astype("uint8")).resize((tile, tile)),
                           dtype=np.float32)
        acc[y:y + tile, x:x + tile] += t * mask
        wsum[y:y + tile, x:x + tile] += mask
        log("tile %d/%d done (%d,%d)" % (i + 1, len(pts), x, y))
    merged = (acc / np.maximum(wsum, 1e-6)).clip(0, 255).astype("uint8")
    Image.fromarray(merged).save(out)
    return {"op": "tile_refine", "tiles": len(pts), "tile": tile, "overlap": overlap,
            "denoise": denoise, "prompt": prompt, "out": out}


def tool_ok(key):
    """组件是否就绪：配置标了 installed，或者文件真的在（配置可能没来得及更新）。"""
    t = tooling().get(key) or {}
    if t.get("installed"):
        return True
    p = t.get("path") or ""
    if p and not p.startswith("builtin:"):
        return os.path.exists(os.path.join(ROOT, "services", "comfyui", p))
    return False


def _require_tools(op, dry=False):
    missing = [k for k in OP_REQUIRES.get(op, set()) if not tool_ok(k)]
    if missing:
        hints = "; ".join(tooling().get(k, {}).get("hint", k) for k in missing)
        if dry:
            log("DRY %s 缺组件 %s：%s" % (op, ", ".join(missing), hints))
            return False
        raise SystemExit("[imagegen] %s 缺组件：%s。%s" % (op, ", ".join(missing), hints))
    return True


def stage_local_edit(stage, ctx, dry=False):
    """Krea2 原生局部编辑（K2 Edit Latent / AnyPaint）：只框真正需要变清晰的对象。

    设计目标：框外像素 bit-identical。所以 denoise 从低开始，接缝加宽 feather，
    绝不靠升 denoise 追清晰度。
    """
    ok = _require_tools("local_edit", dry)
    boxes = stage.get("boxes") or ["face", "eyes", "hair_edge", "fabric_folds"]
    plan = {"op": "local_edit", "impl": stage.get("impl", "k2_edit_latent"),
            "boxes": boxes, "latent_feather": stage.get("latent_feather", 64),
            "composite_feather": stage.get("composite_feather", 48),
            "denoise": stage.get("denoise", 0.3),
            "anypaint_pad": {"left": 0, "top": 0, "right": 0, "bottom": 0},
            "out": os.path.join(ctx["tmpdir"], "01b-local-edit.png")}
    if dry or not ok:
        log("DRY local_edit plan: %s" % json.dumps(plan, ensure_ascii=False))
        return dict(plan, dry=True, seconds=0)
    raise SystemExit("[imagegen] local_edit 节点已装但还没接工作流实现："
                     "在 stage_local_edit 里按 K2 Edit Latent 节点图补实现")


def stage_tiled_refine(stage, ctx, dry=False):
    """Krea2 原生 tiled refine（reference-latent edit 模型专用，非通用固定网格）。"""
    ok = _require_tools("tiled_refine", dry)
    plan = {"op": "tiled_refine", "model": stage.get("model"),
            "tile": stage.get("tile", 1024), "overlap": stage.get("overlap", 128),
            "denoise": stage.get("denoise", 0.35),
            "lora": stage.get("lora", "krea2_identity_edit"),
            "vae": models()[stage["model"]].get("vae"),
            "clip": models()[stage["model"]].get("clip"),
            "out": os.path.join(ctx["tmpdir"], "02a-tiled-refine.png")}
    if dry or not ok:
        log("DRY tiled_refine plan: %s" % json.dumps(plan, ensure_ascii=False))
        return dict(plan, dry=True, seconds=0)
    raise SystemExit("[imagegen] tiled_refine 组件已装但未接工作流实现")


def stage_resample(stage, ctx, dry=False):
    """低 denoise 二次采样：在已有结构上补细节，不追发丝锐度（那是局部编辑的活）。"""
    model = stage["model"]
    src = ctx["temp_last"]
    out = os.path.join(ctx["tmpdir"], "04-resample.png")
    prompt = compose_prompt(model, ctx["prompt"], ctx.get("identity") or ctx.get("character", ""),
                            ctx.get("materials") or ctx.get("palette", ""),
                            ctx.get("must_show"), ctx.get("extra", ""),
                            identity=ctx.get("identity", ""), materials=ctx.get("materials", ""),
                            details=ctx.get("details", ""))
    cmd = gen_cmd(model, prompt, out, ctx["seed"], init=src, denoise=stage.get("denoise", 0.35),
                  dry=dry)
    r = run(cmd, dry=dry)
    return {"op": "resample", "model": model, "denoise": stage.get("denoise", 0.35),
            "prompt": prompt, "out": out, **r}


def stage_vsr_upscale(stage, ctx, dry=False):
    ok = _require_tools("vsr_upscale", dry)
    plan = {"op": "vsr_upscale", "scale": stage.get("scale", 2),
            "quality": stage.get("quality", "ULTRA"),
            "out": os.path.join(ctx["tmpdir"], "05-vsr.png")}
    if dry or not ok:
        log("DRY vsr_upscale plan: %s" % json.dumps(plan, ensure_ascii=False))
        return dict(plan, dry=True, seconds=0)
    raise SystemExit("[imagegen] RTX VSR 节点未接实现")


OPS = {"compose": stage_compose, "style": stage_style, "hires": stage_hires,
       "upscale": stage_upscale, "tile_refine": stage_tile_refine,
       "local_edit": stage_local_edit, "tiled_refine": stage_tiled_refine,
       "resample": stage_resample, "vsr_upscale": stage_vsr_upscale}


def run_pipeline(name, prompt, out, seed, character="", palette="", must_show=None,
                 extra="", dry=False, identity="", materials="", details="", strict=True):
    pl = pipelines()[name]
    pre = preflight(name, strict=(strict and not dry))
    os.makedirs(TMP, exist_ok=True)
    tmpdir = os.path.join(TMP, "%s-%d" % (os.path.splitext(os.path.basename(out))[0],
                                          int(time.time())))
    os.makedirs(tmpdir, exist_ok=True)
    ctx = {"prompt": prompt, "seed": seed, "character": character, "palette": palette,
           "must_show": must_show, "extra": extra, "identity": identity,
           "materials": materials, "details": details, "tmpdir": tmpdir, "temp_last": ""}
    manifest = {"pipeline": name, "prompt": prompt, "seed": seed, "out": out,
                "started": time.strftime("%Y-%m-%d %H:%M:%S"),
                "preflight": pre, "stages": []}
    t0 = time.time()
    for st in pl["stages"]:
        op = st["op"]
        ctx["temp_last"] = manifest["stages"][-1]["out"] if manifest["stages"] else ""
        if op == "compose":
            ctx["temp_last"] = ""
        if op not in OPS:
            raise SystemExit("[imagegen] 未知阶段 %s（配置写错了？）" % op)
        if st.get("optional"):
            miss = [k for k in OP_REQUIRES.get(op, set()) if not tool_ok(k)]
            if miss:
                log("跳过可选阶段 %s（缺 %s）" % (op, ", ".join(miss)))
                manifest["stages"].append({"op": op, "skipped": True, "missing": miss,
                                           "out": manifest["stages"][-1]["out"]
                                           if manifest["stages"] else ""})
                continue
        r = OPS[op](st, ctx, dry=dry)
        manifest["stages"].append(r)
        log("%s ok %.1fs" % (op, r.get("seconds") or 0))
    if dry:
        log("DRY 结束：缺件 %d 个（不阻塞 dry-run）" % len(pre["missing"]))
    else:
        shutil.copyfile(manifest["stages"][-1]["out"], out)
    manifest["seconds_total"] = round(time.time() - t0, 1)
    with open(out + ".manifest.json", "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    log("done %s (%.0fs) %s" % (out, manifest["seconds_total"], "DRY" if dry else ""))
    return manifest


def main():
    ap = argparse.ArgumentParser(description="生图调用层")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("pipeline")
    p.add_argument("--pipeline", required=True)
    p.add_argument("--prompt", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--seed", type=int, default=None)
    p.add_argument("--character", default="")
    p.add_argument("--palette", default="")
    p.add_argument("--must-show", default="")
    p.add_argument("--extra", default="")
    p.add_argument("--identity", default="", help="Krea2 稠密档：身份（≤5 个特征）")
    p.add_argument("--materials", default="", help="Krea2 稠密档：服饰材质/配色")
    p.add_argument("--details", default="", help="Krea2 稠密档：细节（只写有结构可依附的）")
    p.add_argument("--no-strict", action="store_true", help="缺组件也继续（默认缺件即退出）")
    p.add_argument("--dry-run", action="store_true")

    c = sub.add_parser("compose")
    c.add_argument("--model", required=True)
    c.add_argument("--prompt", required=True)
    c.add_argument("--out", required=True)
    c.add_argument("--seed", type=int, default=2026120701)
    c.add_argument("--dry-run", action="store_true")

    s = sub.add_parser("style")
    s.add_argument("--model", required=True)
    s.add_argument("--init", required=True)
    s.add_argument("--prompt", required=True)
    s.add_argument("--denoise", type=float, default=0.55)
    s.add_argument("--out", required=True)
    s.add_argument("--seed", type=int, default=2026120701)
    s.add_argument("--dry-run", action="store_true")

    u = sub.add_parser("upscale")
    u.add_argument("--in", dest="src", required=True)
    u.add_argument("--scale", type=float, default=2.0)
    u.add_argument("--out", required=True)
    u.add_argument("--dry-run", action="store_true")

    t = sub.add_parser("tile-refine")
    t.add_argument("--model", required=True)
    t.add_argument("--init", required=True)
    t.add_argument("--prompt", required=True)
    t.add_argument("--tile", type=int, default=768)
    t.add_argument("--overlap", type=int, default=96)
    t.add_argument("--denoise", type=float, default=0.25)
    t.add_argument("--out", required=True)
    t.add_argument("--seed", type=int, default=2026120701)
    t.add_argument("--dry-run", action="store_true")

    sub.add_parser("models")
    sub.add_parser("pipelines")

    st = sub.add_parser("self-test-tiles")
    st.add_argument("--in", dest="src", required=True)
    st.add_argument("--tile", type=int, default=768)
    st.add_argument("--overlap", type=int, default=96)

    a = ap.parse_args()

    if a.cmd == "models":
        for k, v in models().items():
            print("%-12s %-6s %-7s %s" % (k, v["engine"], v["prompt_lang"], v["role"]))
        return 0
    if a.cmd == "pipelines":
        for k, v in pipelines().items():
            print("%-12s %s" % (k, " -> ".join(s["op"] + ":" + s.get("model", "-")
                                               for s in v["stages"])))
        return 0
    if a.cmd == "self-test-tiles":
        from PIL import Image
        im = Image.open(a.src)
        pts = _tiles(im.width, im.height, a.tile, a.overlap)
        print("image %dx%d tile=%d overlap=%d -> %d tiles" % (im.width, im.height, a.tile,
                                                              a.overlap, len(pts)))
        for x, y in pts:
            print("   (%d,%d)" % (x, y))
        return 0
    if a.cmd == "pipeline":
        seed = a.seed if a.seed is not None else int(time.time()) % 2 ** 31
        run_pipeline(a.pipeline, a.prompt, a.out, seed, a.character, a.palette,
                     [x.strip() for x in a.must_show.split(",") if x.strip()],
                     a.extra, a.dry_run, identity=a.identity, materials=a.materials,
                     details=a.details, strict=not a.no_strict)
        return 0
    # 单阶段
    ctx = {"prompt": a.prompt, "seed": a.seed, "character": "", "palette": "",
           "must_show": [], "extra": "", "tmpdir": TMP, "temp_last": ""}
    os.makedirs(TMP, exist_ok=True)
    if a.cmd == "compose":
        stage_compose({"model": a.model}, {**ctx, "tmpdir": os.path.dirname(os.path.abspath(a.out))},
                      dry=a.dry_run)
        if not a.dry_run:
            src = os.path.join(os.path.dirname(os.path.abspath(a.out)), "01-compose.png")
            if os.path.exists(src) and os.path.abspath(src) != os.path.abspath(a.out):
                shutil.copyfile(src, a.out)
        return 0
    if a.cmd == "style":
        stage_style({"model": a.model, "denoise": a.denoise},
                    {**ctx, "temp_last": a.init,
                     "tmpdir": os.path.dirname(os.path.abspath(a.out))}, dry=a.dry_run)
        if not a.dry_run:
            src = os.path.join(os.path.dirname(os.path.abspath(a.out)), "02-style.png")
            if os.path.exists(src):
                shutil.copyfile(src, a.out)
        return 0
    if a.cmd == "upscale":
        stage_upscale({"scale": a.scale}, {**ctx, "temp_last": a.src,
                                           "tmpdir": os.path.dirname(os.path.abspath(a.out))},
                      dry=a.dry_run)
        if not a.dry_run:
            src = os.path.join(os.path.dirname(os.path.abspath(a.out)), "03-upscale.png")
            if os.path.exists(src):
                shutil.copyfile(src, a.out)
        return 0
    if a.cmd == "tile-refine":
        stage_tile_refine({"model": a.model, "tile": a.tile, "overlap": a.overlap,
                           "denoise": a.denoise},
                          {**ctx, "temp_last": a.init,
                           "tmpdir": os.path.dirname(os.path.abspath(a.out))}, dry=a.dry_run)
        if not a.dry_run:
            src = os.path.join(os.path.dirname(os.path.abspath(a.out)), "04-tile-refine.png")
            if os.path.exists(src):
                shutil.copyfile(src, a.out)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
