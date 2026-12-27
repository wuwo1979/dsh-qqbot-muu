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
  python scripts/episode2.py --story config/episodes/xiaolan-intro-v2.json --only all --force all
  python scripts/episode2.py --story ... --only images --force images     # 只重出图
  python scripts/episode2.py --story ... --dry-run                        # 只打印最终提示词 + 文案
产物：out/episodes/<slug>/{prompts,frames,voices,clips,md}/ + final.mp4 + report.json
"""
import argparse
import json
import os
import re
import subprocess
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
FFPROBE = FFMPEG.replace("ffmpeg.exe", "ffprobe.exe")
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
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    sheet = (story.get("character_sheet_prompt") or "").strip()
    prompt = ". ".join([p.strip().rstrip(".") for p in
                        [recipe["suffix"], story.get("character") or "", sheet, story.get("extra") or ""]
                        if p and p.strip()]) + "."
    with open(os.path.join(os.path.dirname(dst), "character.prompt.txt"), "w", encoding="utf-8") as f:
        f.write(prompt + "\n")
    if dry:
        log("refs: %s" % prompt[:120] + "...")
        return {"dry": True, "path": dst, "prompt": prompt}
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


def step_images(story, work, recipe, force=False, timeout=1800, dry=False):
    """逐镜出图：有角色的镜走 kontext（参考图锁角色），场景镜走 t2i。

    v2 是所有镜都纯文生图，所以每镜的角色都重新发明一次。现在按镜分流，
    并且每镜的最终提示词照样落 prompts/shot-XX.txt —— 「配方句到底进没进提示词」
    「这条镜走的是哪条路」看文件就知道，不靠嘴说。
    """
    fdir = os.path.join(work, "frames")
    pdir = os.path.join(work, "prompts")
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
        # 可审计：每镜最终提示词落盘（含配方句 + 走的模式）
        with open(os.path.join(pdir, "shot-%s.txt" % s["id"]), "w", encoding="utf-8") as f:
            f.write("# mode=%s model=%s ref=%s\n" % (mode, model_fg if mode == "kontext" else model_bg,
                                                     os.path.relpath(ref, work) if mode == "kontext" else "-"))
            f.write(prompt + "\n")
        if dry:
            out.append({"id": s["id"], "mode": mode, "prompt": prompt})
            log("prompt %s [%s]: %s" % (s["id"], mode, prompt[:90] + "..."))
            continue
        dst = os.path.join(fdir, "shot-%s.png" % s["id"])
        if os.path.exists(dst) and not force:
            out.append({"id": s["id"], "path": dst, "cached": True, "mode": mode})
            log("image %s 已存在，跳过" % s["id"])
            continue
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
        r = run_json(args, max(timeout, img_timeout + 180))
        ok = bool(r.get("json") and r["json"].get("ok"))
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
        story_copy = os.path.join(work, "story.json")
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
        if os.path.exists(dst) and not force:
            out.append({"id": s["id"], "path": dst, "cached": True})
            log("enhance %s 已存在，跳过" % s["id"])
            continue
        r = run_json([PY, "-u", os.path.join(SCRIPTS, "media-enhance.py"), "image",
                      "-i", src, "-o", dst, "--preset", "anime", "--scale", "2", "--json"], 600)
        j = r.get("json") or {}
        out.append({"id": s["id"], "path": dst, "ok": bool(j.get("ok")), "call": r})
        log("enhance %s -> %s" % (s["id"], "ok" if j.get("ok") else "FAIL"))
        if not j.get("ok"):
            raise RuntimeError("增强失败 shot=%s" % s["id"])
    return out


def ensure_shared_ref(story, work, voice):
    return media.narration_ref(SHARED)


def step_tts(story, work, force=False, *, audit_only=False):
    """逐句配音：每个 shot 的 lines[] 各生成一条，句尾留 250ms 呼吸，字幕按句对齐。"""
    voice = "zh_female"
    ref, ref_text = ensure_shared_ref(story, work, voice)
    checker = media.voice_checker(ROOT,story,ref,log)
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
            key = media.signature(["voice-v4-normalized", reference, body, bool(checker), story.get("voice_min_similarity",0.55)])
            threshold = float(story.get("voice_min_similarity",0.55))
            # 旧缓存只有在文本、参考音、参数、文件内容一致且能重新实测时才复用。
            legacy = media.signature(["voice-v3", reference, body, True, story.get("voice_min_similarity",0.55)])
            if not force and (media.current(dst, key) or (checker and media.current(dst, legacy))):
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
                def normalized_take(*args, **kwargs):
                    nonlocal j
                    src.write_bytes(http_post(*args, **kwargs))
                    normalized.unlink(missing_ok=True)
                    r = run_json([PY, "-u", os.path.join(SCRIPTS, "media-enhance.py"), "audio",
                                  "-i", str(src), "-o", str(normalized), "--json"], 300)
                    j = r.get("json") or {}
                    if not j.get("ok") or probe_dur(str(normalized)) <= 0:
                        raise RuntimeError("配音归一失败 %s-%02d: %s" % (s["id"], i, j.get("error")))
                    return normalized.read_bytes()
                _,score,used_seed = media.take_voice(normalized_take,body,checker,story,vdir,
                                                      "镜头 %s 第 %d 句" % (s["id"],i),log)
                if media.file_hash(ref) != reference:
                    raise RuntimeError("参考音已变化")
                os.replace(normalized,dst)
            media.remember(dst, key, reference=reference, seed=used_seed, similarity=score)
            s_lines.append({"i": i, "path": dst, "dur": round(probe_dur(dst), 2),
                            "text": text, "similarity": score, "seed":used_seed, "seconds": round(time.time() - t0, 1),
                            "loudness": [j.get("loudness_before"), j.get("loudness_after")]})
            log("tts %s-%02d -> %.2fs" % (s["id"], i, probe_dur(dst)))
        out.append({"id": s["id"], "lines": s_lines})
    audit = {"reference":reference,"checked":bool(checker),"lines":[
        {"file":os.path.basename(x["path"]),"score":x["similarity"]} for shot in out for x in shot["lines"]]}
    Path(work,"voice-audit.json").write_text(json.dumps(audit,indent=2),"utf8")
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
        n = len(s.get("lines") or [1])
        line_paths = [os.path.join(vdir, "line-%s-%02d.wav" % (s["id"], i)) for i in range(1, n + 1)]
        durs = [probe_dur(p) if os.path.exists(p) else 0.0 for p in line_paths]
        adur = sum(durs) + 0.25 * (n - 1) if n > 1 else (durs[0] if durs else 0.0)
        dur = round(adur + 0.7, 2) if adur > 0 else float(s.get("dur") or 5.0)
        frames = int(round(dur * fps))
        dst = os.path.join(cdir, "clip-%s.mp4" % s["id"])
        meta = {"id": s["id"], "dur": dur, "lines": [round(d, 2) for d in durs]}
        if any(d <= 0 for d in durs):
            raise RuntimeError("配音缺失，请先运行 tts")
        key = media.signature(["motion-v2", w, h, fps, frames, s.get("motion","in")], [img]+line_paths)
        if not force and media.current(dst, key):
            out.append(dict(meta, path=dst, cached=True))
            log("clip %s 已存在（%.2fs），跳过" % (s["id"], dur))
            continue
        # 画面
        r = media.render(FFMPEG, img, dst, s.get("motion","in"), frames, w, h, fps)
        # 音轨：逐句拼接，句间 250ms 静音，尾部补到整镜
        parts, delays = [], []
        t = 0.0
        for i, p in enumerate(line_paths):
            d = durs[i]
            parts.append(p)
            delays.append(int(round(t * 1000)))
            t += d + (0.25 if i < n - 1 else 0.0)
        if len(parts) == 1:
            af = "aresample=48000,adelay=%d|%d,apad=whole_dur=%.2f" % (delays[0], delays[0], dur)
            args = [FFMPEG, "-y", "-i", parts[0], "-af", af, "-t", "%.2f" % dur,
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
            fc += "[am]apad=whole_dur=%.2f[a]" % dur
            padwav = os.path.join(cdir, "voice-%s-pad.wav" % s["id"])
            r2 = run([FFMPEG, "-y"] + ins + ["-filter_complex", fc, "-map", "[a]",
                     "-t", "%.2f" % dur, "-ar", "48000", "-ac", "2", padwav], 300)
        if r2["rc"] != 0:
            raise RuntimeError("音轨垫底失败 %s: %s" % (s["id"], r2["stderr_tail"]))
        mix = os.path.join(cdir, "clip-%s-av.mp4" % s["id"])
        r3 = run([FFMPEG, "-y", "-i", dst, "-i", padwav, "-c:v", "copy",
                  "-c:a", "aac", "-b:a", "192k", "-shortest", mix], 600)
        if r3["rc"] != 0:
            raise RuntimeError("合流失败 %s: %s" % (s["id"], r3["stderr_tail"]))
        os.replace(mix, dst)
        media.remember(dst,key)
        out.append(dict(meta, path=dst, cached=False, call=r3))
        log("clip %s -> %.2fs（%d 句）" % (s["id"], dur, n))
    return out


def ass_time(t):
    h = int(t // 3600)
    m = int((t % 3600) // 60)
    s = t % 60
    return "%d:%02d:%05.2f" % (h, m, s)


def write_ass(story, work, clips):
    lines, t = [], 0.0
    for s, c in zip(story["shots"], clips):
        d = float(c.get("dur") or 5.0)
        durs = c.get("lines") or [d]
        n = len(durs)
        tt = t + 0.22
        for i, text in enumerate(s.get("lines") or [s.get("line") or ""]):
            seg = float(durs[i]) if i < len(durs) else max(0.8, d / max(1, n))
            end = min(t + d - 0.12, tt + seg + (0.18 if i < n - 1 else 0))
            lines.append("Dialogue: 0,%s,%s,CN,,0,0,0,,%s" % (ass_time(tt), ass_time(end), text))
            tt += seg + 0.25
        t += d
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
    return path, round(t, 2)


def step_final(story, work, clips, mix, force=False, bgm=""):
    final = os.path.join(work, "final.mp4")
    bgm_path = ""
    for cand in ([bgm] if bgm else []) + [
            os.path.join(ROOT, "data", "bili-ops", "bgm", "underwater.m4a")]:
        if story.get("bgm_enabled", True) and cand and os.path.exists(cand):
            bgm_path = cand
            break
    final_key = media.signature(["final-v2",story,mix,[(c["id"],c["dur"],c.get("lines")) for c in clips]],
                                [c["path"] for c in clips]+([bgm_path] if bgm_path else []))
    if not force and media.current(final,final_key):
        log("final 已存在，跳过（要重做加 --force final）")
        return {"path": final, "cached": True, "dur": round(probe_dur(final), 2)}
    lst = os.path.join(work, "concat.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for c in clips:
            f.write("file '%s'\n" % c["path"].replace("\\", "/"))
    merged = os.path.join(work, "merged.mp4")
    r = run([FFMPEG, "-y", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", merged], 900)
    if r["rc"] != 0:
        raise RuntimeError("拼接失败: %s" % r["stderr_tail"])
    ass, total = write_ass(story, work, clips)
    v = float(mix["vocal"]["target_lufs"])
    tp = float(mix["vocal"]["true_peak"])
    lra = float(mix["vocal"].get("lra") or 11)
    music_lufs = float(mix["music"]["target_lufs"])
    duck = float(mix["music"].get("ducking_ratio") or 3.0)
    fade_out = max(0.0, total - float(mix["master"].get("fade_out_s") or 0.8))
    vf = "ass=subs.ass,fade=t=in:st=0:d=%.2f,fade=t=out:st=%.2f:d=%.2f" % (
        float(mix["master"].get("fade_in_s") or 0.6), fade_out,
        float(mix["master"].get("fade_out_s") or 0.8))
    if bgm_path:
        # 人声归一 → BGM 先归一（两遍先扫一遍还是单遍？这里用 loudnorm 单遍，误差 <1dB）
        # → sidechaincompress 让 BGM 在人声出现时自动压低 duck dB → 限幅收尾
        fc = ("[0:v]%s[v];" % vf
              + "[0:a]aresample=48000,highpass=f=%d,loudnorm=I=%.1f:TP=%.1f:LRA=%.0f[vo];"
                % (int(mix["vocal"].get("eq_highpass_hz") or 80), v, tp, lra)
              + "[1:a]aresample=48000,loudnorm=I=%.1f:TP=-3:LRA=8,volume=%.1fdB[bgm];"
                % (music_lufs, float(mix["music"].get("gain_db") or 0))
              + "[bgm][vo]sidechaincompress=threshold=0.03:ratio=%.1f:attack=%d:release=%d[bgmd];"
                % (duck, int(mix["music"].get("ducking_attack_ms") or 30),
                   int(mix["music"].get("ducking_release_ms") or 350))
              + "[vo][bgmd]amix=inputs=2:duration=first:normalize=0,"
                "loudnorm=I=%.1f:TP=%.1f:LRA=%.0f[a]" % (v, tp, lra))
        args = [FFMPEG, "-y", "-i", merged, "-stream_loop", "-1", "-i", bgm_path,
                "-filter_complex", fc, "-map", "[v]", "-map", "[a]", "-t", "%.2f" % total,
                "-c:v", "libx264", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-ar", str(mix["master"].get("sample_rate") or 48000),
                "-movflags", "+faststart", final]
        r2 = run(args, 1800, cwd=work)
        # sidechaincompress 在这台 ffmpeg 上若不可用，退回普通垫底
        if r2["rc"] != 0:
            log("sidechain 失败，退回普通垫底: %s" % r2["stderr_tail"][-1:])
            fc2 = ("[0:v]%s[v];" % vf
                   + "[0:a]aresample=48000,loudnorm=I=%.1f:TP=%.1f:LRA=%.0f[vo];" % (v, tp, lra)
                   + "[1:a]aresample=48000,loudnorm=I=%.1f:TP=-3:LRA=8[bg];" % music_lufs
                   + "[vo][bg]amix=inputs=2:duration=first:normalize=0,"
                     "loudnorm=I=%.1f:TP=%.1f:LRA=%.0f[a]" % (v, tp, lra))
            args = [FFMPEG, "-y", "-i", merged, "-stream_loop", "-1", "-i", bgm_path,
                    "-filter_complex", fc2, "-map", "[v]", "-map", "[a]", "-t", "%.2f" % total,
                    "-c:v", "libx264", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "192k",
                    "-ar", str(mix["master"].get("sample_rate") or 48000),
                    "-movflags", "+faststart", final]
            r2 = run(args, 1800, cwd=work)
    else:
        args = [FFMPEG, "-y", "-i", merged, "-vf", vf,
                "-af", "loudnorm=I=%.1f:TP=%.1f:LRA=%.0f" % (v, tp, lra),
                "-c:v", "libx264", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k",
                "-ar", str(mix["master"].get("sample_rate") or 48000),
                "-movflags", "+faststart", final]
        r2 = run(args, 1800, cwd=work)
    if r2["rc"] != 0:
        raise RuntimeError("终混失败: %s" % r2["stderr_tail"])
    media.remember(final,final_key)
    return {"path": final, "cached": False, "dur": round(probe_dur(final), 2),
            "subs_seconds": total, "bgm": bgm_path, "mix": mix, "call": r2}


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
    work = os.path.join(ROOT, "out", "episodes", story["slug"])
    os.makedirs(work, exist_ok=True)
    todo = [x.strip() for x in a.only.split(",") if x.strip()]
    if "all" in todo:
        todo = ["lint", "refs", "images", "enhance", "tts", "clips", "final"]
    frc = [x.strip() for x in (a.force or "").split(",") if x.strip()]
    mix = load_mix("video")

    # 分镜是唯一真源：往产物目录拷一份，以后只看产物目录就能重跑，不依赖 config/
    with open(os.path.join(work, "story.json"), "w", encoding="utf-8") as f:
        json.dump(story, f, ensure_ascii=False, indent=2)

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
        step_refs(story, work, recipe, dry=True)
        step_images(story, work, recipe, dry=True)
        print(json.dumps({"ok": True, "dry": True, "shots": len(story["shots"]),
                          "style": recipe["name"], "mix": mix}, ensure_ascii=False, indent=2))
        return 0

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
        with open(os.path.join(work, "report.json"), "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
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
    with open(os.path.join(work, "report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps({"ok": True, "slug": story["slug"], "final": fin.get("path", ""),
                      "duration": fin.get("dur"), "work": work,
                      "report": os.path.join(work, "report.json"),
                      "seconds_total": report["seconds_total"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
