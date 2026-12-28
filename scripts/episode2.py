# -*- coding: utf-8 -*-
"""episode2.py —— 短片产线 v2（文案驱动，不是「一句话配一张图」）。

和 episode.py 的区别（2026-12-06 主人要求重写）：
  1. **文案在前**：每镜 `lines` 是 2~4 句连续旁白（一条文案就是一镜的内容），
     不再是「一句一个镜头」。时长由配音**实际时长**决定（音频驱动），不是写死 5 秒。
  2. **画风配方进提示词**：story.style 指向 style-recipes.py 的配方，配方句子会被
     **显式拼进每一镜的最终 prompt**，并在 `prompts/` 落一份可审计的文本（谁都能看到
     提示词里到底有没有那条画风句）。不再靠 gen-image 末尾偷偷追加。
  3. **统一音色**：参考音缓存在 `out/episodes/_shared/ref-<voice>.wav`，所有片子共用，
     不会每部片子重新生成一个音色。
  4. **混音读参数表**：`config/mix-profiles.json` 的 `video` 段（人声 -16 LUFS、BGM 垫底 +
     sidechain ducking），不再各脚本里写死数字。

用法：
  python scripts/episode2.py --story config/episodes/xiaolan-intro-v2.json --only all
  python scripts/episode2.py --story ... --only images --force images     # 只重出图
  python scripts/episode2.py --story ... --dry-run                        # 只打印最终提示词 + 文案
产物：out/episodes/<slug>/{prompts,frames,voices,clips,md}/ + final.mp4 + report.json
"""
import argparse
import json
import os
import re
import subprocess
import shutil
import sys
import time
import urllib.request

CREATE_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
if os.path.dirname(os.path.abspath(__file__)) not in sys.path:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import episode_media as media
import tempfile
from pathlib import Path


def _resolve_root():
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for cand in [os.environ.get("QQBOT_ROOT"), os.environ.get("QQBOT_REPO_ROOT"), media.project_hint(here), here]:
        if cand and os.path.isdir(os.path.join(os.path.abspath(cand), ".models")):
            return os.path.abspath(cand)
    d = here
    for _ in range(8):
        if os.path.isdir(os.path.join(d, ".models")):
            return d
        nd = os.path.dirname(d)
        if nd == d:
            break
        d = nd
    return here


ROOT = _resolve_root()
SCRIPTS = os.path.join(ROOT, "scripts")
PY = sys.executable
FFMPEG = os.environ.get("FFMPEG") or os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")
FFPROBE = os.environ.get("FFPROBE") or str(Path(FFMPEG).with_name("ffprobe" + Path(FFMPEG).suffix))
LOCALAI = os.environ.get("LOCALAI_URL", "http://127.0.0.1:8188")
MIX_CFG = os.path.join(ROOT, "config", "mix-profiles.json")
SHARED = os.path.join(ROOT, "out", "episodes", "_shared")
COMPUTE_MGR = os.path.join(ROOT, "services", "compute", "manager.py")
VRAM_HOLD = os.path.join(ROOT, "logs", "vram.hold")

# GPU 凭证客户端（算力面板 8199）。面板没起时 degraded 返回，自动退回老的租约路径。
if SCRIPTS not in sys.path:
    sys.path.insert(0, SCRIPTS)
try:
    import gpu_job
except Exception:  # noqa: BLE001
    gpu_job = None


def hold_vram(reason, seconds=7200):
    """申请显存租约：期间唤醒代理不会拉起大模型，把 21G 让给当前任务。

    22G 卡上 UD 版大模型要 21G、出图要 9~12G，物理上不能共存。
    与其让两边都失败，不如让 LLM 让路（客户端自动回落云端），任务跑完立刻归还。
    """
    try:
        os.makedirs(os.path.dirname(VRAM_HOLD), exist_ok=True)
        with open(VRAM_HOLD, "w", encoding="utf-8") as f:
            json.dump({"until": int(time.time() * 1000) + seconds * 1000,
                       "reason": reason, "pid": os.getpid()}, f, ensure_ascii=False)
        log("已申请显存租约：%s（%ds）" % (reason, seconds))
    except Exception as e:
        log("申请显存租约失败（不影响任务）：%s" % e)


def release_vram():
    """归还显存租约。"""
    try:
        os.remove(VRAM_HOLD)
        log("已归还显存租约")
    except FileNotFoundError:
        pass
    except Exception as e:
        log("归还显存租约失败：%s" % e)


def release_backends(names, reason="episode-done"):
    """任务结束立刻把模型从显存里卸掉，不等 idle_timeout。

    设计取舍：本机 AI 可用显存只有 ~12G，出图(9~12G)和 TTS(5.9G) 不能共存，
    也没有理由让它们为了「下次快 40 秒」而整晚占着显存。
    这里走 manager.py 的 release（默认不强制，有在途请求会自己跳过）。
    """
    if not os.path.exists(COMPUTE_MGR):
        return
    for n in names:
        try:
            r = subprocess.run([PY, COMPUTE_MGR, "release", n],
                               capture_output=True, text=True, encoding="utf-8",
                               errors="replace", timeout=240,
                               creationflags=CREATE_NO_WINDOW)
            ok = r.returncode == 0
            log("释放显存 %s -> %s（%s）" % (n, "ok" if ok else "fail", reason))
        except Exception as e:
            log("释放显存 %s 异常：%s" % (n, e))


def log(msg):
    print("[episode2] %s" % msg, flush=True)


def run(args, timeout=1800, cwd=None):
    t0 = time.time()
    p = subprocess.run(args, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=timeout,
                       creationflags=CREATE_NO_WINDOW, cwd=cwd)
    return {"argv": [str(x) for x in args], "rc": p.returncode,
            "seconds": round(time.time() - t0, 1),
            "stdout_tail": (p.stdout or "").strip().splitlines()[-4:],
            "stderr_tail": (p.stderr or "").strip().splitlines()[-4:]}


def run_json(args, timeout=1800, cwd=None):
    r = run(args, timeout, cwd)
    line = ""
    for s in reversed(r["stdout_tail"]):
        if s.strip().startswith("{"):
            line = s.strip()
            break
    try:
        r["json"] = json.loads(line) if line else None
    except json.JSONDecodeError:
        r["json"] = None
    return r


def probe_dur(path):
    try:
        p = subprocess.run([FFPROBE, "-v", "error", "-show_entries", "format=duration",
                            "-of", "csv=p=0", path], capture_output=True, text=True,
                           timeout=60, creationflags=CREATE_NO_WINDOW)
        return float((p.stdout or "0").strip() or 0)
    except Exception:
        return 0.0


def http_post(path, body, timeout=900, raw=False):
    req = urllib.request.Request(LOCALAI + path, data=json.dumps(body).encode("utf-8"),
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read()
        if path == "/tts/clone" and "seed" in body and r.headers.get("X-TTS-Seed") != str(body["seed"]):
            log("当前语音服务未确认随机种子，请更新并重启 LocalAI 和 TTS worker")
        return data if raw else json.loads(data.decode("utf-8", "replace"))


def load_mix(profile="video"):
    with open(MIX_CFG, "r", encoding="utf-8") as f:
        return json.load(f)[profile]


def run_lint(story_path):
    """跑 script-lint.py，返回它的 JSON。不通过就别浪费 25 分钟出图。"""
    r = run_json([PY, "-u", os.path.join(SCRIPTS, "script-lint.py"),
                  "--story", story_path, "--json"], 120)
    if r.get("json") is None:
        return {"ok": False, "errors": ["script-lint 没跑出结果: %s" % r.get("stderr_tail")]}
    return r["json"]


# ── 画风配方：把「画风句」真的拼进提示词 ────────────────────────────────────
def load_recipe(style_id):
    """读 style-recipes.json（内置 + 落盘合并），返回 {suffix, negative, params}。"""
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "qqbot_style_recipes", os.path.join(SCRIPTS, "style-recipes.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    r = mod.load().get(style_id)
    if not r:
        raise SystemExit("[episode2] 找不到画风配方: %s（跑 scripts/style-recipes.py list 看）" % style_id)
    return {
        "name": r.get("name", style_id),
        "suffix": (r.get("suffix") or "").replace("{anime}", "").replace("{studio}", "").strip(),
        "negative": r.get("negative") or "",
        "params": r.get("params") or {},
    }


def build_prompt(story, shot, recipe, mode="t2i"):
    """最终提示词。两种模式，句子顺序不一样——这是 v3 相对 v2 的关键改动。

    mode="t2i"（纯文生图，无角色或场景镜）：
        画风句（前置，FLUX 对前置自然语言最敏感）→ [角色块] → 本镜画面 → 收尾画质词

    mode="kontext"（参考图编辑，有角色的镜）：
        画风句 → 「参考图里的同一个角色」+ 角色设定 → 本镜画面 → **保持一致的指令** → 收尾
    kontext 是编辑模型，提示词要写成「编辑指令」而不是「重新描述一个角色」；
    少了最后那句保持一致，模型会顺手把衣服、尾巴、头饰重画一遍——v2 每镜服装都不一样，
    就是因为纯文生图每次都在重新发明角色。
    """
    style = recipe["suffix"]
    extra = (shot.get("extra") or story.get("extra") or "").strip()
    scene = (shot.get("prompt") or shot.get("scene") or "").strip()
    # ── SDXL 动漫底模走 booru 标签语法（自然语言句子在这些底模上会掉到分布中位）──
    if (story.get("prompt_lang") or "natural") == "booru":
        q = story.get("quality_tags") or "masterpiece, best quality, very aesthetic"
        ch = story.get("character_tags") or ""
        tags = shot.get("sd_tags") or ""
        parts = [q]
        if shot.get("character") or story.get("character_all"):
            parts.append(ch)
        parts.append(tags or scene)
        if must := [m for m in (shot.get("must_show") or []) if m]:
            parts.append(", ".join(must))
        parts.append("delicate thin lineart, crisp cel shading, flat color, detailed background")
        if extra:
            parts.append(extra)
        return ", ".join([p.strip().strip(",") for p in parts if p and p.strip()]) + "."
    pdesc = (shot.get("palette_desc") or story.get("palette_desc") or "").strip()
    palette = ""
    if pdesc:
        palette = "Color palette: %s" % pdesc
    must = [m for m in (shot.get("must_show") or []) if m]
    must_sentence = ("The frame clearly shows: %s" % ", ".join(must)) if must else ""
    if mode == "kontext":
        parts = [style, palette,
                 "The same character as in the reference image: %s" % (story.get("character") or ""),
                 "New scene: %s" % scene,
                 "Keep her face, hair, headband, dress and whale tail exactly as in the reference image, "
                 "only the pose, camera angle and background change"]
    else:
        parts = [style, palette]
        if shot.get("character") or story.get("character_all"):
            parts.append(story.get("character") or "")
        parts.append(scene)
    if must_sentence:
        parts.append(must_sentence)
    if extra:
        parts.append(extra)
    return ". ".join([p.strip().rstrip(".") for p in parts if p and p.strip()]) + "."


def shot_mode(story, shot, ref_path, assume_ref=False):
    """这一镜走 kontext 还是 t2i：有角色且角色设定图在 → kontext，否则 t2i。

    assume_ref=True 给 --dry-run 用：设定图还没生成，但计划上它会在 refs 步骤里出来，
    所以按「会走 kontext」报告，别让 dry-run 误导人。
    """
    if not shot.get("character"):
        return "t2i"
    if story.get("force_t2i"):
        # 2026-12-06 实测：kontext 两参考图（构图图 + 设定图）在 denoise=1 下几乎不改画面，
        # 角色与配色都没转移成功；反而是「t2i + 明确配色描述」一次到位。留开关给以后复用。
        return "t2i"
    if not (story.get("character_ref") or "").strip():
        return "t2i"
    if assume_ref or (ref_path and os.path.exists(ref_path)):
        return "kontext"
    return "t2i"


def ref_path_of(story, work):
    rel = story.get("character_ref") or ""
    if not rel:
        return ""
    p = rel if os.path.isabs(rel) else os.path.join(work, rel)
    return os.path.abspath(p)


def step_refs(story, work, recipe, force=False, timeout=1800, dry=False):
    """先出**角色设定图**，后面每个有角色的镜都拿它当参考图。

    这是解决「每镜角色不一样」的唯一办法：纯文生图每张都在重新发明角色（v2 的 10 张图里
    衣服、领结、尾巴位置全不同）。设定图只出一次，16:9（kontext 的输出尺寸跟着参考图走，
    16:9 参考图 → 1392×752），之后所有角色镜都从它继承同一张脸和同一套衣服。
    """
    rel = story.get("character_ref")
    if not rel:
        return {"skipped": "story 没配 character_ref"}
    dst = ref_path_of(story, work)
    sheet = (story.get("character_sheet_prompt") or "").strip()
    prompt = ". ".join([p.strip().rstrip(".") for p in
                        [recipe["suffix"], story.get("character") or "", sheet, story.get("extra") or ""]
                        if p and p.strip()]) + "."
    if dry:
        log("refs: %s" % prompt[:120] + "...")
        return {"dry": True, "path": dst, "prompt": prompt}
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    with open(os.path.join(os.path.dirname(dst), "character.prompt.txt"), "w", encoding="utf-8") as f:
        f.write(prompt + "\n")
    if os.path.exists(dst) and not force:
        log("角色设定图已存在，跳过：%s" % dst)
        return {"path": dst, "cached": True, "prompt": prompt}
    gw, gh = gen_size(story)
    model = story.get("model_sheet") or story.get("model_bg") or "krea"
    steps = story.get("steps_bg") or 30
    guidance = story.get("guidance_bg") or 4.0
    img_timeout = max(60, int(story.get("image_timeout") or 1800))
    args = [PY, "-u", os.path.join(SCRIPTS, "gen-image.py"), "-p", prompt,
            "--model", model, "--w", str(gw), "--h", str(gh),
            "--seed", str(story.get("character_sheet_seed") or 2026120601),
            "-o", dst, "--no-cool", "--json",
            "--steps", str(steps), "--guidance", str(guidance),
            "--timeout", str(img_timeout)]
    neg = story.get("negative") or recipe.get("negative") or ""
    if neg:
        args += ["-n", neg]
    # 外层等得比生图器久一点：让 gen-image 自己报告「等待超时」，
    # 别在外层把还在正常轮询/release 的子进程直接砍掉。
    r = run_json(args, max(timeout, img_timeout + 180))
    ok = bool(r.get("json") and r["json"].get("ok"))
    log("角色设定图 -> %s %ss" % ("ok" if ok else "FAIL", r["seconds"]))
    if not ok:
        raise RuntimeError("角色设定图失败: %s" % r.get("stderr_tail"))
    return {"path": dst, "cached": False, "prompt": prompt, "call": r}


# ── 步骤 ────────────────────────────────────────────────────────────────────
def gen_size(story):
    w, h = float(story.get("width") or 1280), float(story.get("height") or 720)
    gw, gh = int(story.get("gen_w") or 0), int(story.get("gen_h") or 0)
    if gw and gh:
        return gw, gh
    r = (w / h) if h else 1.78
    if r > 1.45:
        return 1216, 688
    if r < 0.70:
        return 832, 1216
    return 1216, 832


def install_image(candidate, dst, key):
    # Preserve untracked artwork (old projects and manually retouched frames).
    if os.path.isfile(dst):
        previous = media.file_hash(dst)
        try:
            tracked = json.loads(Path(dst + ".cache.json").read_text("utf8"))["sha256"] == previous
        except (OSError, ValueError, KeyError, TypeError):
            tracked = False
        if not tracked:
            backup = Path(dst).parent.parent / "previous-frames" / previous / Path(dst).name
            backup.parent.mkdir(parents=True, exist_ok=True)
            if not backup.exists():
                shutil.copyfile(dst, backup)
            if media.file_hash(backup) != previous:
                raise RuntimeError("旧图备份校验失败，保留原图")
    os.replace(candidate, dst)
    media.remember(dst, key)


def step_images(story, work, recipe, force=False, timeout=1800, dry=False):
    """逐镜出图：有角色的镜走 kontext（参考图锁角色），场景镜走 t2i。

    v2 是所有镜都纯文生图，所以每镜的角色都重新发明一次。现在按镜分流，
    并且每镜的最终提示词照样落 prompts/shot-XX.txt —— 「配方句到底进没进提示词」
    「这条镜走的是哪条路」看文件就知道，不靠嘴说。
    """
    fdir = os.path.join(work, "frames")
    pdir = os.path.join(work, "prompts")
    if not dry:
        os.makedirs(fdir, exist_ok=True)
        os.makedirs(pdir, exist_ok=True)
    ref = ref_path_of(story, work)
    model_fg = story.get("model") or (recipe.get("params") or {}).get("model") or "kontext"
    model_bg = story.get("model_bg") or "krea"
    negative = story.get("negative") or recipe.get("negative") or ""
    gw, gh = gen_size(story)
    img_timeout = max(60, int(story.get("image_timeout") or 1800))
    out = []
    for s in story["shots"]:
        mode = shot_mode(story, s, ref, assume_ref=dry)
        prompt = build_prompt(story, s, recipe, mode)
        if dry:
            out.append({"id": s["id"], "mode": mode, "prompt": prompt})
            continue
        # 可审计：每镜最终提示词落盘（含配方句 + 走的模式）
        with open(os.path.join(pdir, "shot-%s.txt" % s["id"]), "w", encoding="utf-8") as f:
            f.write("# mode=%s model=%s ref=%s\n" % (mode, model_fg if mode == "kontext" else model_bg,
                                                     os.path.relpath(ref, work) if mode == "kontext" else "-"))
            f.write(prompt + "\n")
        dst = os.path.join(fdir, "shot-%s.png" % s["id"])
        if mode == "kontext":
            model, steps = model_fg, (story.get("steps") or 20)
            guidance = story.get("guidance") or 2.5
            args = [PY, "-u", os.path.join(SCRIPTS, "gen-image.py"), "-p", prompt,
                    "--model", model, "--ref", ref,
                    "--seed", str(s["seed"]), "-o", dst, "--no-cool", "--json",
                    "--steps", str(steps), "--guidance", str(guidance),
                    "--timeout", str(img_timeout)]
        else:
            model, steps = model_bg, (story.get("steps_bg") or 30)
            guidance = story.get("guidance_bg") or 4.0
            args = [PY, "-u", os.path.join(SCRIPTS, "gen-image.py"), "-p", prompt,
                    "--model", model, "--w", str(gw), "--h", str(gh),
                    "--seed", str(s["seed"]), "-o", dst, "--no-cool", "--json",
                    "--steps", str(steps), "--guidance", str(guidance)]
            if negative:
                args += ["-n", negative]
            args += ["--timeout", str(img_timeout)]
        # 2026-12-26: krea2 在 2080Ti 上单张可能超过 gen-image 默认 600s；
        # 内层等待与外层子进程超时统一由 image_timeout 决定，外层留 180s 收尾余量。
        key = media.signature(["image-v1", mode, prompt, model, steps, guidance, s["seed"],
                               (gw, gh, negative) if mode != "kontext" else None],
                              [ref] if mode == "kontext" else [])
        if not force and media.current(dst, key):
            out.append({"id": s["id"], "path": dst, "cached": True, "mode": mode})
            continue
        with tempfile.TemporaryDirectory(dir=fdir) as temp:
            candidate = os.path.join(temp, os.path.basename(dst))
            args[args.index("-o") + 1] = candidate
            r = run_json(args, max(timeout, img_timeout + 180))
            ok = bool(r.get("json") and r["json"].get("ok") and os.path.isfile(candidate) and os.path.getsize(candidate))
            if ok:
                install_image(candidate, dst, key)
        out.append({"id": s["id"], "path": dst, "ok": ok, "mode": mode, "prompt": prompt,
                    "params": {"model": model, "steps": steps, "guidance": guidance,
                               "w": gw, "h": gh, "seed": s["seed"],
                               "ref": os.path.relpath(ref, work) if mode == "kontext" else ""},
                    "call": r})
        log("image %s [%s/%s] -> %s %ss" % (s["id"], mode, model, "ok" if ok else "FAIL", r["seconds"]))
        if not ok:
            # 失败时把 argv / rc / stdout / stderr 一起带出来：只报「失败」没法定位
            raise RuntimeError(
                "出图失败 shot=%s mode=%s rc=%s\n  argv: %s\n  stdout: %s\n  stderr: %s"
                % (s["id"], mode, r.get("rc"), " ".join(r.get("argv") or []),
                   r.get("stdout_tail"), r.get("stderr_tail")))
    # 出图后立刻量配色：不给「看着差不多」留模糊空间（按镜各自的 palette 判）
    if not dry and out:
        story_copy = os.path.join(work, "working-story.json")
        args = [PY, "-u", os.path.join(SCRIPTS, "palette-check.py"),
                "--frames", fdir, "--json", os.path.join(work, "palette.json")]
        if os.path.exists(story_copy):
            args += ["--story", story_copy]
        else:
            args += ["--palette", ",".join(story.get("palette") or [])]
        pc = run_json(args, 300)
        log("palette -> %s" % (pc.get("stdout_tail") or pc.get("stderr_tail")))
    return out


def step_enhance(story, work, force=False):
    out = []
    edir = os.path.join(work, "frames")
    for s in story["shots"]:
        src = os.path.join(edir, "shot-%s.png" % s["id"])
        dst = os.path.join(edir, "shot-%s.enhanced.png" % s["id"])
        key = media.signature(["enhance-v1", "anime", 2], [src])
        if not force and media.current(dst, key):
            out.append({"id": s["id"], "path": dst, "cached": True})
            log("enhance %s 已存在，跳过" % s["id"])
            continue
        with tempfile.TemporaryDirectory(dir=edir) as temp:
            candidate = os.path.join(temp, os.path.basename(dst))
            r = run_json([PY, "-u", os.path.join(SCRIPTS, "media-enhance.py"), "image",
                          "-i", src, "-o", candidate, "--preset", "anime", "--scale", "2", "--json"], 600)
            j = r.get("json") or {}
            if j.get("ok") and os.path.isfile(candidate) and os.path.getsize(candidate):
                install_image(candidate, dst, key)
            else:
                raise RuntimeError("增强失败 shot=%s，已保留原输出" % s["id"])
        out.append({"id": s["id"], "path": dst, "ok": bool(j.get("ok")), "call": r})
        log("enhance %s -> %s" % (s["id"], "ok" if j.get("ok") else "FAIL"))
    return out


def ensure_shared_ref(story, work, voice):
    return media.narration_ref(SHARED)


def step_tts(story, work, force=False, *, audit_only=False):
    """逐句配音：每个 shot 的 lines[] 各生成一条，句尾留 250ms 呼吸，字幕按句对齐。"""
    voice = "zh_female"
    ref, ref_text = ensure_shared_ref(story, work, voice)
    checker = media.voice_checker(ROOT,story,ref,log)
    strict = bool(story.get("voice_strict_review"))
    if strict and not callable(getattr(checker, "cohesion", None)):
        raise RuntimeError("严格审听需要参考音和片内一致性检查，当前检查器不可用")
    threshold, target, tries = media.voice_policy(story, bool(checker))
    reference = media.file_hash(ref)
    if story.get("voice_ref_sha256",reference).lower() != reference.lower():
        raise RuntimeError("本片指定的旁白参考音指纹不匹配")
    params = media.voice_settings(story, reference)
    vdir = os.path.join(work, "voices")
    os.makedirs(vdir, exist_ok=True)
    out = []
    for s in story["shots"]:
        lines = s.get("lines") or [s.get("line") or ""]
        s_lines = []
        for i, text in enumerate(lines, 1):
            dst = os.path.join(vdir, "line-%s-%02d.wav" % (s["id"], i))
            t0 = time.time()
            body = {"text": text, "format": "wav",
                    "speed": story.get("speed") or 1.0,
                    "ref_audio_path": ref,
                    # 2026-12-26: 只拿参考音做零样本克隆；prompt_text 续写模式在本机曾出现
                    # 漏 EOS、生成数分钟不返回。story.tts_prompt_text=false 时只传 reference。
                    "max_len": int(story.get("tts_max_len") or max(128, min(1024, len(text) * 10 + 24))),
                    "retry_badcase": story.get("tts_retry_badcase", True)}
            if ref_text and story.get("tts_prompt_text", True):
                body["prompt_text"] = ref_text
            body.update(params)
            if media.file_hash(ref) != reference:
                raise RuntimeError("参考音在合成过程中发生变化，请从 tts 重新开始")
            keys = media.voice_cache_keys(story, reference, body, bool(checker))
            key = keys[0]
            if not force and any(media.current(dst, candidate) for candidate in keys):
                score = checker.score(Path(dst)) if checker else None
                if not checker or score >= threshold:
                    s_lines.append({"i": i, "path": dst, "dur": round(probe_dur(dst), 2),
                                    "text": text, "similarity":score, "cached": True})
                    continue
            if audit_only:
                raise RuntimeError("镜头 %s 第 %d 句配音已过期或音色不符，请先重跑 tts" % (s["id"],i))
            # 每个候选先归一再测音色，所有尝试失败也不覆盖旧文件。
            with tempfile.TemporaryDirectory(dir=vdir) as temp:
                src, normalized = Path(temp)/"take.wav", Path(temp)/"normalized.wav"
                j = {}
                take_stats = {}
                def normalized_take(*args, **kwargs):
                    nonlocal j
                    src.write_bytes(http_post(*args, **kwargs))
                    normalized.unlink(missing_ok=True)
                    r = run_json([PY, "-u", os.path.join(SCRIPTS, "media-enhance.py"), "audio",
                                  "-i", str(src), "-o", str(normalized), "--json"], 300)
                    j = r.get("json") or {}
                    if not j.get("ok") or probe_dur(str(normalized)) <= 0:
                        raise RuntimeError("配音归一失败 %s-%02d: %s" % (s["id"], i, j.get("error")))
                    take_stats[args[1]['seed']] = j
                    return normalized.read_bytes()
                chosen,score,used_seed = media.take_voice(normalized_take,body,checker,story,vdir,
                                                      "镜头 %s 第 %d 句" % (s["id"],i),log)
                if media.file_hash(ref) != reference:
                    raise RuntimeError("参考音已变化")
                # The best take can precede the last attempt. Commit its actual bytes and metadata.
                normalized.write_bytes(chosen)
                j = take_stats[used_seed]
                os.replace(normalized,dst)
            media.remember(dst, key, reference=reference, seed=used_seed, similarity=score)
            s_lines.append({"i": i, "path": dst, "dur": round(probe_dur(dst), 2),
                            "text": text, "similarity": score, "seed":used_seed, "seconds": round(time.time() - t0, 1),
                            "loudness": [j.get("loudness_before"), j.get("loudness_after")]})
            log("tts %s-%02d -> %.2fs" % (s["id"], i, probe_dur(dst)))
        out.append({"id": s["id"], "lines": s_lines})
    audit = {"reference":reference,"checked":bool(checker),
        "policy":{"minimum":threshold,"target":target,"attempts":tries,"strict":strict},"lines":[
        {"file":os.path.basename(x["path"]),"score":x["similarity"]} for shot in out for x in shot["lines"]]}
    if checker and hasattr(checker,'cohesion'):
        paths = [x["path"] for shot in out for x in shot["lines"]]
        scores = checker.cohesion(paths)
        review = []
        for idx, row in enumerate(audit["lines"]):
            similarity = scores[idx] if idx < len(scores) else None
            row["cohesion"] = similarity
            consistent = (not strict) if similarity is None else similarity >= 0.65
            if not (row["score"] >= 0.60 and consistent):
                review.append(row["file"])
        audit["review"] = review
        if review:
            log("建议复听音色差异较大的句子 " + ", ".join(review))
    Path(work,"voice-audit.json").write_text(json.dumps(audit,indent=2),"utf8")
    if story.get("voice_strict_review") and (not checker or audit.get("review")):
        raise RuntimeError("音色待复核，见 voice-audit.json。请复听后调整对应台词或重录")
    return out, ref



def step_clips(story, work, force=False):
    """每镜时长 = 各句音频 + 句间 0.25s + 片尾 0.7s（音频驱动，不写死）。"""
    cdir = os.path.join(work, "clips")
    vdir = os.path.join(work, "voices")
    os.makedirs(cdir, exist_ok=True)
    w, h, fps = story["width"], story["height"], story["fps"]
    out = []
    for s in story["shots"]:
        img = os.path.join(work, "frames", "shot-%s.enhanced.png" % s["id"])
        source = os.path.join(work, "frames", "shot-%s.png" % s["id"])
        if os.path.isfile(source) and os.path.isfile(img + ".cache.json"):
            enhance_key = media.signature(["enhance-v1", "anime", 2], [source])
            if not media.current(img, enhance_key):
                raise RuntimeError("镜头 %s 增强图已过期，请先运行 enhance" % s["id"])
        n = len(s.get("lines") or [1])
        line_paths = [os.path.join(vdir, "line-%s-%02d.wav" % (s["id"], i)) for i in range(1, n + 1)]
        durs = [probe_dur(p) if os.path.exists(p) else 0.0 for p in line_paths]
        adur = sum(durs) + 0.25 * (n - 1) if n > 1 else (durs[0] if durs else 0.0)
        dur = round(adur + 0.7, 2) if adur > 0 else float(s.get("dur") or 5.0)
        frames = int(round(dur * fps))
        dst = os.path.join(cdir, "clip-%s.mp4" % s["id"])
        meta = {"id": s["id"], "frames": frames, "dur": frames / fps, "lines": durs}
        if any(d <= 0 for d in durs):
            raise RuntimeError("配音缺失，请先运行 tts")
        key = media.signature(["motion-v2", w, h, fps, frames, s.get("motion","in")], [img]+line_paths)
        if not force and media.current(dst, key):
            try:
                verify_master(dst, story, frames)
            except (ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
                log(f"clip {s['id']} 旧缓存时序失效，重新合成：{exc}")
            else:
                out.append(dict(meta, path=dst, cached=True))
                log("clip %s 已核验（%.2fs），跳过" % (s["id"], frames / fps))
                continue
        dur = frames / fps
        # 画面
        video = os.path.join(cdir, "video-%s.mp4" % s["id"])
        media.render(FFMPEG, img, video, s.get("motion","in"), frames, w, h, fps)
        # 音轨：逐句拼接，句间 250ms 静音，尾部补到整镜
        parts, delays = [], []
        t = 0.0
        for i, p in enumerate(line_paths):
            d = durs[i]
            parts.append(p)
            delays.append(int(round(t * 1000)))
            t += d + (0.25 if i < n - 1 else 0.0)
        if len(parts) == 1:
            af = "aresample=48000,adelay=%d|%d,apad=whole_dur=%.8f" % (delays[0], delays[0], dur)
            args = [FFMPEG, "-y", "-i", parts[0], "-af", af, "-t", "%.8f" % dur,
                    "-ar", "48000", "-ac", "2"]
            padwav = os.path.join(cdir, "voice-%s-pad.wav" % s["id"])
            args += [padwav]
            r2 = run(args, 300)
        else:
            ins = []
            for p in parts:
                ins += ["-i", p]
            fc = "".join("[%d:a]aresample=48000,adelay=%d|%d[a%d];" % (i, delays[i], delays[i], i)
                         for i in range(len(parts)))
            fc += "".join("[a%d]" % i for i in range(len(parts)))
            fc += "amix=inputs=%d:duration=longest:normalize=0[am];" % len(parts)
            fc += "[am]apad=whole_dur=%.8f[a]" % dur
            padwav = os.path.join(cdir, "voice-%s-pad.wav" % s["id"])
            r2 = run([FFMPEG, "-y"] + ins + ["-filter_complex", fc, "-map", "[a]",
                     "-t", "%.8f" % dur, "-ar", "48000", "-ac", "2", padwav], 300)
        if r2["rc"] != 0:
            raise RuntimeError("音轨垫底失败 %s: %s" % (s["id"], r2["stderr_tail"]))
        mix = os.path.join(cdir, "clip-%s-av.mp4" % s["id"])
        r3 = run([FFMPEG, "-y", "-i", video, "-i", padwav, "-c:v", "copy",
                  "-c:a", "aac", "-b:a", "192k", mix], 600)
        if r3["rc"] != 0:
            raise RuntimeError("合流失败 %s: %s" % (s["id"], r3["stderr_tail"]))
        verify_master(mix, story, frames)
        os.replace(mix, dst)
        os.remove(video)
        media.remember(dst,key)
        out.append(dict(meta, path=dst, cached=False, call=r3))
        log("clip %s -> %.2fs（%d 句）" % (s["id"], dur, n))
    return out


def ass_time(t):
    minutes, cs = divmod(max(0, round(t * 100)), 6000)
    hours, minutes = divmod(minutes, 60)
    return "%d:%02d:%02d.%02d" % (hours, minutes, cs // 100, cs % 100)


def write_ass(story, work, clips):
    lines, frame = [], 0
    fps = story["fps"]
    if len(clips) != len(story["shots"]):
        raise ValueError("镜头与字幕数量不符")
    for s, c in zip(story["shots"], clips):
        start = frame / fps
        frame += c["frames"]
        texts = s.get("lines") or [s.get("line") or ""]
        if c["id"] != s["id"] or len(texts) != len(c["lines"]):
            raise ValueError("镜头顺序或配音句数不符")
        elapsed = 0.0
        for i, (text, seg) in enumerate(zip(texts, c["lines"])):
            tt = start + round(elapsed, 3)
            end = min(frame / fps, tt + seg + 0.12)
            literal = " ".join(text.split()).translate(str.maketrans({"\\": "＼", "{": "｛", "}": "｝"}))
            lines.append("Dialogue: 0,%s,%s,CN,,0,0,0,,%s" % (ass_time(tt), ass_time(end), literal))
            elapsed += seg + 0.25
    head = """[Script Info]
ScriptType: v4.00+
PlayResX: %d
PlayResY: %d
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: CN,Microsoft YaHei,38,&H00FFFFFF,&H000000FF,&H00202020,&HA0000000,0,0,0,0,100,100,1,0,1,2.2,1,2,64,64,46,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
""" % (story["width"], story["height"])
    path = os.path.join(work, "subs.ass")
    with open(path, "w", encoding="utf-8") as f:
        f.write(head + "\n".join(lines) + "\n")
    return path, frame / fps


def step_final(story, work, clips, mix, force=False, bgm=""):
    final = os.path.join(work, "final.mp4")
    bgm_path = ""
    for cand in ([bgm] if bgm else []) + [
            os.path.join(ROOT, "data", "bili-ops", "bgm", "underwater.m4a")]:
        if story.get("bgm_enabled", True) and cand and os.path.exists(cand):
            bgm_path = cand
            break
    final_key = media.signature(["final-v3", story, mix, [(c["id"], c["frames"], c["lines"]) for c in clips]],
                                [c["path"] for c in clips] + ([bgm_path] if bgm_path else []))
    fps = story["fps"]
    frames = sum(c["frames"] for c in clips)
    total = frames / fps
    if not force and media.current(final, final_key):
        checks = verify_master(final, story, frames)
        if not os.path.isfile(os.path.join(work, "subs.ass")):
            write_ass(story, work, clips)
        return {"path": final, "cached": True, **checks}

    # Build the video and audio clocks independently from frame/sample counts.
    # MP4 container duration includes padding from each AAC encoder.
    inputs, graph, video, audio = [], [], [], []
    samples = elapsed = 0
    for i, clip in enumerate(clips):
        inputs += ["-threads", "1", "-i", os.path.abspath(clip["path"])]
        elapsed += clip["frames"]
        end = round(elapsed * 48000 / fps)
        count = end - samples
        samples = end
        graph += [f"[{i}:v]setpts=PTS-STARTPTS[v{i}]",
                  f"[{i}:a]aresample=48000,apad=whole_len={count},atrim=end_sample={count},asetpts=N/SR/TB[a{i}]"]
        video.append(f"[v{i}]")
        audio.append(f"[a{i}]")
    graph += ["".join(video) + f"concat=n={len(clips)}:v=1:a=0[picture]",
              "".join(audio) + f"concat=n={len(clips)}:v=0:a=1[speech]"]
    master = mix["master"]
    fade_in = min(total, float(master.get("fade_in_s", 0.6)))
    fade_out = min(total, float(master.get("fade_out_s", 0.8)))
    vf = [f"setpts=N/({fps}*TB)"]
    if fade_in > 0:
        vf.append(f"fade=t=in:st=0:d={fade_in}")
    if fade_out > 0:
        vf.append(f"fade=t=out:st={total-fade_out}:d={fade_out}")
    # Burn text after fades so the first spoken line is readable immediately.
    graph.append("[picture]" + ",".join(vf + ["ass=subs.ass"]) + "[v]")
    vocal = mix["vocal"]
    norm = "loudnorm=I=%.1f:TP=%.1f:LRA=%.1f" % (vocal["target_lufs"], vocal["true_peak"], vocal.get("lra") or 11)
    rate = int(master.get("sample_rate") or 48000)
    if bgm_path:
        music = mix["music"]
        inputs += ["-stream_loop", "-1", "-i", os.path.abspath(bgm_path)]
        graph += [
            f"[speech]highpass=f={int(vocal.get('eq_highpass_hz') or 80)},{norm},aresample=48000,asplit=2[vo][key]",
            f"[{len(clips)}:a]atrim=duration={total},loudnorm=I={float(music['target_lufs'])}:TP=-3:LRA=8,"
            f"aresample=48000,volume={float(music.get('gain_db') or 0)}dB[bg]",
            "[bg][key]sidechaincompress=threshold=0.03:ratio=%.2f:attack=%d:release=%d[ducked]" %
            (music.get("ducking_ratio") or 3, music.get("ducking_attack_ms") or 30, music.get("ducking_release_ms") or 350),
            "[vo][ducked]amix=inputs=2:duration=first:normalize=0[mixed]"]
    graph.append(("[mixed]" if bgm_path else "[speech]") + norm + f",aresample={rate}[a]")
    with tempfile.TemporaryDirectory(dir=work) as stage:
        ass, _ = write_ass(story, stage, clips)
        candidate = os.path.abspath(os.path.join(stage, "final.mp4"))
        args = [FFMPEG, "-y", "-filter_complex_threads", "2", *inputs, "-filter_complex", ";".join(graph),
                "-map", "[v]", "-map", "[a]", "-r", str(fps), "-t", str(total),
                "-c:v", "libx264", "-threads", "4", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-ar", str(rate), "-movflags", "+faststart", candidate]
        result = run(args, 1800, cwd=stage)
        if result["rc"]:
            raise RuntimeError("终混失败，旧成片保留: %s" % result["stderr_tail"])
        checks = verify_master(candidate, story, frames)
        os.replace(candidate, final)
        os.replace(ass, os.path.join(work, "subs.ass"))
    media.remember(final, final_key, **checks)
    return {"path": final, "cached": False, **checks, "subs_seconds": total,
            "bgm": bgm_path, "mix": mix, "call": result}


def verify_master(path, story, frames):
    cmd = [FFPROBE, "-v", "error", "-show_entries",
           "stream=codec_type,start_time,duration,nb_frames,width,height,avg_frame_rate", "-of", "json", path]
    probe = subprocess.run(cmd, capture_output=True, timeout=90, check=True, creationflags=CREATE_NO_WINDOW)
    streams = json.loads(probe.stdout)["streams"]
    video, = [s for s in streams if s["codec_type"] == "video"]
    audio, = [s for s in streams if s["codec_type"] == "audio"]
    fps = story["fps"]
    start = abs(float(video["start_time"]) - float(audio["start_time"]))
    dur = float(video["duration"])
    drift = abs(dur - float(audio["duration"]))
    if (int(video["nb_frames"]) != frames or (video["width"], video["height"]) != (story["width"], story["height"])
            or abs(dur - frames/fps) > 0.001 or max(start, drift) > 1/fps):
        raise RuntimeError(f"成片校验失败，实测 {video['nb_frames']}/{frames} 帧，起点差 {start:.4f}s，时长差 {drift:.4f}s")
    return dict(frames=frames, dur=dur, av_start_ms=round(start*1000, 2), av_duration_ms=round(drift*1000, 2))


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    ap = argparse.ArgumentParser(description="短片产线 v2（文案驱动）")
    ap.add_argument("--story", required=True)
    ap.add_argument("--only", default="all")
    ap.add_argument("--force", default="")
    ap.add_argument("--bgm", default="")
    ap.add_argument("--dry-run", action="store_true", help="只打印每镜最终提示词，不出图")
    a = ap.parse_args(argv)

    with open(a.story, "r", encoding="utf-8") as f:
        story = json.load(f)
    recipe = load_recipe(story.get("style") or "lineart-anime-orig")
    if not re.fullmatch(r"[\w-][\w.-]*", story["slug"]) or story["slug"].endswith("."):
        ap.error("slug 必须是单层作品名")
    work = os.path.join(ROOT, "out", "episodes", story["slug"])
    todo = [x.strip() for x in a.only.split(",") if x.strip()]
    if "all" in todo:
        todo = ["lint", "refs", "images", "enhance", "tts", "clips", "final"]
    frc = [x.strip() for x in (a.force or "").split(",") if x.strip()]
    mix = load_mix("video")

    # 文案闸门：lint 不过就不出图（出图 25 分钟，文案 30 秒就能改完）
    lint = None
    if not a.dry_run and ("lint" in todo or "all" in todo or "images" in todo):
        lint = run_lint(a.story)
        if not lint.get("ok"):
            print(json.dumps({"ok": False, "stage": "lint", "errors": lint.get("errors", []),
                              "hint": "改 config/episodes/<slug>.json 后重跑；"
                                      "单独校验：python scripts/script-lint.py --story <path>"},
                             ensure_ascii=False, indent=2))
            return 3
        log("文案 lint 通过：%d 字 ≈ %.1f 秒（目标 %s 秒）"
            % (lint.get("total_chars", 0), lint.get("est_seconds", 0), lint.get("target_seconds") or "未设"))

    if a.dry_run:
        refs = step_refs(story, work, recipe, dry=True)
        prompts = step_images(story, work, recipe, dry=True)
        print(json.dumps({"ok": True, "dry": True, "shots": len(story["shots"]),
                          "refs": refs, "prompts": prompts,
                          "style": recipe["name"], "mix": mix}, ensure_ascii=False, indent=2))
        return 0

    if set(todo) == {"lint"}:
        print(json.dumps(lint, ensure_ascii=False))
        return 0
    if not todo or set(todo) - {"lint", "refs", "images", "enhance", "tts", "clips", "final"}:
        ap.error("无效的 --only 步骤")
    import episode_library as library
    folder = Path(work)
    master = folder / "final.mp4"
    if master.exists() and library.protected(Path(ROOT), master):
        print(json.dumps({"ok": False, "stage": "protected", "error": "该母版已有投稿记录或归档，请复制稿件并更换 slug 后修改"}, ensure_ascii=False))
        return 3
    folder.mkdir(parents=True, exist_ok=True)
    library.save(folder / "working-story.json", story)

    report = {"ok": True, "slug": story["slug"], "title": story["title"], "style": recipe["name"],
              "work": work, "started": time.strftime("%Y-%m-%d %H:%M:%S"),
              "mix_profile": "video", "lint": lint, "steps": {}}
    # 这次会碰哪些吃显存的后端：结束就还回去，不留常驻
    used_backends = []
    if any(x in todo for x in ("refs", "images", "enhance")):
        used_backends.append("comfyui")
    if "tts" in todo:
        used_backends.append("tts")
    t_all = time.time()
    job = None
    try:
        if used_backends:
            # 先抢 GPU 凭证再动 LLM：顺序反了的话，唤醒代理可能在两步之间又把引擎拉起来。
            # 有面板时由它腾退 LLM、按实测预算校验显存、写同一份 logs/vram.hold；
            # 面板不可达就退回老路径（自己写租约 + release_backends）。
            if "comfyui" in used_backends and gpu_job:
                job = gpu_job.acquire("image", ttl_s=7200)
                if not job.get("ok"):
                    log("GPU 凭证未拿到（%s），走旧路径" % (job.get("message") or
                                                          job.get("reason")))
            if not (job and job.get("ok")):
                hold_vram("episode2:%s" % story["slug"])
        if "refs" in todo:
            # 出图/设定图都要 9~12G，本地大模型(UD 版)一个人占 21G，必须先让出来。
            # 这是显存互斥，不是"顺手关掉"：22G 卡上两者物理上不能共存。
            if not a.dry_run and not (job and job.get("ok")):
                release_backends(["strata"], "images-need-vram")
            report["steps"]["refs"] = step_refs(story, work, recipe, force=("refs" in frc))
        if "images" in todo:
            if not a.dry_run and "refs" not in todo and not (job and job.get("ok")):
                release_backends(["strata"], "images-need-vram")
            report["steps"]["images"] = step_images(story, work, recipe, force=("images" in frc))
        if "enhance" in todo:
            report["steps"]["enhance"] = step_enhance(story, work, force=("enhance" in frc))
        if "tts" in todo:
            tts, ref = step_tts(story, work, force=("tts" in frc))
            report["steps"]["tts"] = tts
            report["voice_ref"] = ref
        if "tts" not in todo and ("clips" in todo or "final" in todo):
            step_tts(story, work, audit_only=True)
        clips = []
        # 单独合片也校验各镜头内嵌的音轨，失效时只重建受影响的镜头。
        if "clips" in todo or "final" in todo:
            clips = step_clips(story, work, force=("clips" in frc))
            report["steps"]["clips"] = clips
        if "final" in todo:
            report["steps"]["final"] = step_final(story, work, clips, mix,
                                                  force=("final" in frc), bgm=a.bgm)
    except Exception as e:
        report["ok"] = False
        report["error"] = "%s: %s" % (type(e).__name__, e)
        report["seconds_total"] = round(time.time() - t_all, 1)
        library.save(folder / "failed-report.json", report)
        print(json.dumps({"ok": False, "error": report["error"], "work": work}, ensure_ascii=False))
        return 4
    finally:
        # 无论成功、失败还是 Ctrl+C，都别把 9~12G 模型留在显存里
        if used_backends:
            if job and job.get("ok"):
                # 面板收尾：卸 comfyui → 冲 /free 的 flag → 清自己的凭证 → 后台叫醒 Strata
                gpu_job.release(job.get("token"), reason="episode2:%s" % story["slug"])
                if "tts" in used_backends:
                    release_backends(["tts"], "episode-tts")
            else:
                release_backends(used_backends, "episode:%s" % story["slug"])
                release_vram()

    report["seconds_total"] = round(time.time() - t_all, 1)
    fin = report["steps"].get("final") or {}
    report["final"] = fin.get("path", "")
    if fin:
        report["binding"] = {"master": media.file_hash(master), "story": media.signature(story)}
    if fin or not master.exists():
        library.save(folder / "story.json", story)
    report_path = folder / ("report.json" if fin or not master.exists() else "partial-report.json")
    library.save(report_path, report)
    print(json.dumps({"ok": True, "slug": story["slug"], "final": fin.get("path", ""),
                      "duration": fin.get("dur"), "work": work,
                      "report": str(report_path),
                      "seconds_total": report["seconds_total"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
