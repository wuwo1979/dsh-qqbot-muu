# -*- coding: utf-8 -*-
"""episode.py —— 一条「短片」的确定性流水线（分镜 → 出图 → 修复 → 配音 → 拼片）。

为什么要脚本化：
  以前做短片是「想到哪调哪」：提示词随手改、种子随机、TTS 参数忘了、拼片全靠手工。
  这里把整条链路写死成**一份分镜表 + 五个固定步骤**，任何机器跑到同一份分镜，
  产物逐帧一致（图片/配音的随机性都被显式种子钉住）。调用方只需要拿到最后那行 JSON。

步骤（可以只跑其中几步，产物有缓存，重复跑不会重做）:
  images   每镜出 1 张底图（ComfyUI / FLUX.1-schnell，固定 seed）
  enhance  每张图过 media-enhance（去噪 + 局部对比 + 锐化 + 2x）
  tts      每句旁白过 LocalAI /tts（VoxCPM2，默认音色）
  clips    每镜做「缓慢推拉」动态片段（ffmpeg zoompan），并把配音压进该镜时长
  final    拼接 + 烧字幕 + 响度归一 + 首尾淡入淡出

用法:
  python scripts/episode.py --story builtin --only all
  python scripts/episode.py --story f:\\qqbot\\config\\episodes\\xx.json --only images,enhance
  python scripts/episode.py --story builtin --only final --force final
  python scripts/episode.py --story builtin --with-video      # 其中一镜改用 Wan2.2 生成的真实视频
  python scripts/episode.py --story builtin --list            # 只打印分镜表

产物: out/episodes/<slug>/{frames,voices,clips}/*  + final.mp4 + report.json
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

CREATE_NO_WINDOW = 0x08000000


def _resolve_root():
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cands = []
    for k in ("QQBOT_ROOT", "QQBOT_REPO_ROOT"):
        v = (os.environ.get(k) or "").strip()
        if v:
            cands.append(os.path.abspath(v))
    d = here
    for _ in range(8):
        cands.append(d)
        nd = os.path.dirname(d)
        if nd == d:
            break
        d = nd
    for c in cands:
        try:
            if os.path.isdir(os.path.join(c, ".models")):
                return c
        except Exception:
            continue
    return here


ROOT = _resolve_root()
SCRIPTS = os.path.join(ROOT, "scripts")
PY = sys.executable
FFMPEG = os.environ.get("FFMPEG") or os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")
FFPROBE = FFMPEG.replace("ffmpeg.exe", "ffprobe.exe")
LOCALAI = os.environ.get("LOCALAI_URL", "http://127.0.0.1:8188")

# ── 内置分镜（主题：换新家 + 主机升级；6 镜 × 5 秒 ≈ 30 秒） ────────────────
# 种子固定 → 同一台机器重复跑得到同一组画面；换主题请复制成 config/episodes/*.json。
BUILTIN = {
    "slug": "host-upgrade-30s",
    "title": "换新家 · 主机升级",
    "width": 1280,
    "height": 720,
    "fps": 30,
    "voice": "zh_female",
    "voice_ref_text": "今天风不大，我把桌子挪到了窗边，先把显示器接好。",
    "speed": 1.0,
    # 2026-12-02 主人反馈「画里文字错乱」：扩散模型一看到 box / packaging / label / screen
    # 就会硬造字，所以提示词里只描述材质与光，负向统一压掉文字类概念。
    "model": "krea",
    "steps": 28,
    "guidance": 4.5,
    "negative": ("text, letters, words, typing, caption, subtitle, watermark, logo, signature, "
                 "label, packaging print, brand name, lowres, blurry, jpeg artifacts, "
                 "deformed hands, extra fingers, oversaturated"),
    "shots": [
        {"id": "01", "seed": 2026120201, "dur": 5.0, "motion": "in",
         "image": "a cramped old bedroom at night, a dusty beige PC tower on a worn wooden desk, "
                  "single warm desk lamp, tangled cables, cinematic still, 50mm, shallow depth of field",
         "line": "上个月搬了家，也把用了六年的老主机拆了。"},
        {"id": "02", "seed": 2026120202, "dur": 5.0, "motion": "left",
         "image": "close up of two hands lifting a graphics card out of an open cardboard box, "
                  "backlit by soft window light, blurred empty apartment behind, cinematic still, shallow depth of field",
         "line": "新显卡到手，我在地上拆了半小时。"},
        {"id": "03", "seed": 2026120203, "dur": 5.0, "motion": "in",
         "image": "a bright apartment corner, wooden desk by the window, green plants, morning sunlight "
                  "falling across a keyboard, minimal cozy workspace, cinematic still",
         "line": "新桌子靠窗，晨光正好落在键盘上。"},
        {"id": "04", "seed": 2026120204, "dur": 5.0, "motion": "right",
         "image": "macro close up inside a black PC case, blue and warm white light strips glowing, "
                  "graphics card fans, dust free, dark room, cinematic still, macro photography",
         "line": "开机那一刻，机箱里的灯一圈圈亮起来。"},
        {"id": "05", "seed": 2026120205, "dur": 5.0, "motion": "out",
         "image": "over the shoulder view of a dim room at night, a monitor glowing softly out of focus, "
                  "warm desk lamp, a mug of tea, a cat sleeping on the chair, cinematic still",
         "line": "夜里跑模型，它不再像旧机器那样喘。"},
        {"id": "06", "seed": 2026120206, "dur": 5.0, "motion": "in",
         "image": "a cozy new room seen from behind a desk, big window with city lights at night, "
                  "warm ambient light, film look, cinematic still",
         "line": "还在调，但屋子亮着，我就想再改一版。"},
    ],
}


def log(msg):
    print("[episode] %s" % msg, flush=True)


def run(args, timeout=1800, cwd=None):
    t0 = time.time()
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout,
                       creationflags=CREATE_NO_WINDOW, cwd=cwd)
    return {"argv": [str(x) for x in args], "rc": p.returncode,
            "seconds": round(time.time() - t0, 1),
            "stdout_tail": (p.stdout or "").strip().splitlines()[-3:],
            "stderr_tail": (p.stderr or "").strip().splitlines()[-3:]}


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
        return data if raw else json.loads(data.decode("utf-8", "replace"))


def load_story(spec):
    if spec in ("", "builtin"):
        return json.loads(json.dumps(BUILTIN))
    with open(spec, "r", encoding="utf-8") as f:
        return json.load(f)


# ── 步骤 ────────────────────────────────────────────────────────────────────
def gen_size(story):
    """出图尺寸：按成片画幅挑 FLUX 友好尺寸（16 的倍数），别让 Ken Burns 把画面裁掉。

    显式给 gen_w/gen_h 时照用；否则按 width/height 比例三档（宽 16:9 / 竖 9:16 / 3:2）。
    """
    gw, gh = int(story.get("gen_w") or 0), int(story.get("gen_h") or 0)
    if gw > 0 and gh > 0:
        return gw, gh
    w = float(story.get("width") or 1280)
    h = float(story.get("height") or 720)
    r = (w / h) if h else 1.78
    if r > 1.45:
        return 1216, 688
    if r < 0.70:
        return 832, 1216
    return 1216, 832


def shot_prompt(story, shot):
    """分镜提示词。story.style 是画风配方 id（style-recipes.py），配方后缀由 gen-image 拼。"""
    return shot.get("image_prompt") or shot["image"]


def step_images(story, work, force=False, timeout=1800):
    out = []
    fdir = os.path.join(work, "frames")
    os.makedirs(fdir, exist_ok=True)
    model = story.get("model") or "krea"
    style = (story.get("style") or "").strip()
    gw, gh = gen_size(story)
    for s in story["shots"]:
        dst = os.path.join(fdir, "shot-%s.png" % s["id"])
        if os.path.exists(dst) and not force:
            out.append({"id": s["id"], "path": dst, "cached": True})
            log("image %s 已存在，跳过" % s["id"])
            continue
        args = [PY, "-u", os.path.join(SCRIPTS, "gen-image.py"),
                "-p", shot_prompt(story, s), "--model", model, "--w", str(gw), "--h", str(gh),
                "--seed", str(s["seed"]), "-o", dst, "--no-cool", "--json"]
        # 画风配方：后缀（薄线稿句）由 gen-image 拼，LoRA/参数建议也一并接
        shot_style = (s.get("style") or style or "").strip()
        if shot_style:
            args += ["--style", shot_style]
            anime = s.get("anime") or story.get("anime")
            studio = s.get("studio") or story.get("studio")
            if anime:
                args += ["--anime", str(anime)]
            if studio:
                args += ["--studio", str(studio)]
        if story.get("negative"):
            args += ["-n", story["negative"]]
        if story.get("steps"):
            args += ["--steps", str(story["steps"])]
        if story.get("guidance"):
            args += ["--guidance", str(story["guidance"])]
        r = run_json(args, timeout)
        ok = bool(r.get("json") and r["json"].get("ok"))
        out.append({"id": s["id"], "path": dst, "cached": False, "call": r, "ok": ok})
        log("image %s -> %s (%ss)%s" % (s["id"], "ok" if ok else "FAIL", r["seconds"],
                                        "" if ok else " " + str(r.get("stderr_tail"))))
        if not ok:
            raise RuntimeError("出图失败 shot=%s" % s["id"])
    return out


def step_enhance(story, work, force=False):
    out = []
    edir = os.path.join(work, "frames")
    for s in story["shots"]:
        src = os.path.join(edir, "shot-%s.png" % s["id"])
        dst = os.path.join(edir, "shot-%s.enhanced.png" % s["id"])
        if os.path.exists(dst) and not force:
            entry = {"id": s["id"], "path": dst, "cached": True}
            try:
                with open(os.path.splitext(dst)[0] + "-report.json", "r", encoding="utf-8") as f:
                    prev = json.load(f)
                entry.update({"gain": prev.get("gain"), "before": prev.get("before"),
                              "after": prev.get("after")})
            except Exception:
                pass
            out.append(entry)
            log("enhance %s 已存在，跳过" % s["id"])
            continue
        r = run_json([PY, "-u", os.path.join(SCRIPTS, "media-enhance.py"), "image",
                      "-i", src, "-o", dst, "--preset", "photo", "--scale", "2", "--json"], 600)
        j = r.get("json") or {}
        out.append({"id": s["id"], "path": dst, "ok": bool(j.get("ok")), "call": r,
                    "gain": j.get("gain"), "before": j.get("before"), "after": j.get("after")})
        log("enhance %s -> %s %s" % (s["id"], "ok" if j.get("ok") else "FAIL", j.get("gain")))
        if not j.get("ok"):
            raise RuntimeError("增强失败 shot=%s" % s["id"])
    return out


def ensure_voice_ref(story, work):
    """固定一条参考音，用 clone 模式配音。

    为什么必须这样：VoxCPM2 没有 speaker id，/tts 是「按文字描述现场生成音色」，
    每调一次音色都会漂（主人听出来的「前后不一致」）。clone 模式把参考音的音色锁住。
    """
    vdir = os.path.join(work, "voices")
    os.makedirs(vdir, exist_ok=True)
    voice = story.get("voice") or "zh_female"
    ref = os.path.join(vdir, "_ref-%s.wav" % re.sub(r"[^A-Za-z0-9_-]", "", voice))
    text = story.get("voice_ref_text") or "今天风不大，我把桌子挪到了窗边。"
    if os.path.exists(ref) and os.path.getsize(ref) > 1024:
        return ref, text
    body = {"text": text, "format": "wav", "speed": 1.0,
            "voice": voice}
    raw = http_post("/tts", body, timeout=1800, raw=True)
    with open(ref, "wb") as f:
        f.write(raw)
    log("voice ref 已生成 %.2fs（%d KB）" % (probe_dur(ref), len(raw) // 1024))
    return ref, text


def step_tts(story, work, force=False):
    out = []
    vdir = os.path.join(work, "voices")
    os.makedirs(vdir, exist_ok=True)
    ref, ref_text = ensure_voice_ref(story, work)
    for s in story["shots"]:
        dst = os.path.join(vdir, "line-%s.wav" % s["id"])
        raw_path = os.path.join(vdir, "line-%s.raw.wav" % s["id"])
        if os.path.exists(dst) and not force:
            out.append({"id": s["id"], "path": dst, "cached": True, "dur": round(probe_dur(dst), 2)})
            log("tts %s 已存在，跳过" % s["id"])
            continue
        t0 = time.time()
        body = {"text": s["line"], "format": "wav", "speed": story.get("speed") or 1.0,
                "ref_audio_path": ref, "prompt_text": ref_text}
        raw = http_post("/tts/clone", body, timeout=1800, raw=True)
        with open(raw_path, "wb") as f:
            f.write(raw)
        # 每句单独做响度归一：否则「同一段旁白里有的句子响、有的句子轻」
        r = run_json([PY, "-u", os.path.join(SCRIPTS, "media-enhance.py"), "audio",
                      "-i", raw_path, "-o", dst, "--json"], 300)
        j = r.get("json") or {}
        if not j.get("ok"):
            raise RuntimeError("配音归一失败 shot=%s: %s" % (s["id"], j.get("error")))
        d = probe_dur(dst)
        out.append({"id": s["id"], "path": dst, "bytes": len(raw), "dur": round(d, 2),
                    "seconds": round(time.time() - t0, 1), "text": s["line"],
                    "loudness": [j.get("loudness_before"), j.get("loudness_after")],
                    "ref": ref})
        log("tts %s -> %.2fs 音频，响度 %s -> %s LUFS"
            % (s["id"], d, j.get("loudness_before"), j.get("loudness_after")))
    return out


def kb_filter(motion, frames, w, h):
    """Ken Burns：先把图放大到 2x 目标再推拉，避免 zoompan 在 720p 上放大的糊。"""
    pre_w, pre_h = w * 2, h * 2
    if motion == "out":
        z = "max(1.12-0.12*on/%d,1.0)" % frames
        x, y = "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"
    elif motion == "left":
        z = "1.10"
        x, y = "(iw-iw/zoom)*on/%d" % frames, "ih/2-(ih/zoom/2)"
    elif motion == "right":
        z = "1.10"
        x, y = "(iw-iw/zoom)*(1-on/%d)" % frames, "ih/2-(ih/zoom/2)"
    else:
        z = "min(1.0+0.12*on/%d,1.12)" % frames
        x, y = "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"
    return ("scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,"
            "zoompan=z='%s':x='%s':y='%s':d=%d:s=%dx%d:fps=%d"
            % (pre_w, pre_h, pre_w, pre_h, z, x, y, frames, w, h, 30))


def step_clips(story, work, force=False, with_video=False, video_shot="04"):
    out = []
    cdir = os.path.join(work, "clips")
    os.makedirs(cdir, exist_ok=True)
    w, h, fps = story["width"], story["height"], story["fps"]
    gen_video = ""
    video_meta = {}
    if with_video:
        vs = next((s for s in story["shots"] if s["id"] == video_shot), story["shots"][0])
        gen_video = os.path.join(os.path.dirname(cdir), "gen", "wan-%s.mp4" % vs["id"])
        if not os.path.exists(gen_video):
            os.makedirs(os.path.dirname(gen_video), exist_ok=True)
            log("gen-video: 用 Wan2.2 生成一镜（这一步最慢，约数分钟）")
            r = run_json([PY, "-u", os.path.join(SCRIPTS, "gen-video.py"),
                          "-p", vs["image"], "-o", gen_video, "--frames", "49",
                          "--w", "704", "--h", "480", "--steps", "20", "--json"], 3600)
            if not (r.get("json") or {}).get("ok") and not os.path.exists(gen_video):
                log("gen-video 失败，该镜退回静态推拉: %s" % r.get("stderr_tail"))
                gen_video = ""
            else:
                video_meta = {"kind": "gen-video", "id": vs["id"], "call": r,
                              "json": r.get("json")}
        else:
            video_meta = {"kind": "gen-video", "id": vs["id"], "cached": True, "path": gen_video}
    for s in story["shots"]:
        img = os.path.join(work, "frames", "shot-%s.enhanced.png" % s["id"])
        voice = os.path.join(work, "voices", "line-%s.wav" % s["id"])
        dst = os.path.join(cdir, "clip-%s.mp4" % s["id"])
        adur = probe_dur(voice) if os.path.exists(voice) else 0.0
        dur = max(float(s.get("dur") or 5.0), round(adur + 0.7, 2))
        frames = int(round(dur * fps))
        if os.path.exists(dst) and not force:
            out.append({"id": s["id"], "path": dst, "cached": True, "dur": round(probe_dur(dst), 2),
                        "uses_gen_video": bool(gen_video and s["id"] == video_shot)})
            if gen_video and s["id"] == video_shot and video_meta:
                out[-1]["gen_video"] = video_meta
            log("clip %s 已存在，跳过" % s["id"])
            continue
        use_video = gen_video and s["id"] == video_shot
        if use_video:
            # 生成的视频片段 → 拉长/裁剪到该镜时长，统一规格（不改内容，只补时长）
            src = gen_video
            vf = ("scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,fps=%d,"
                  "tpad=stop_mode=clone:stop_duration=%s,format=yuv420p"
                  % (w, h, w, h, fps, dur))
            args = [FFMPEG, "-y", "-i", src, "-vf", vf, "-t", "%.2f" % dur,
                    "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-an", dst]
        else:
            args = [FFMPEG, "-y", "-loop", "1", "-framerate", str(fps), "-i", img,
                    "-t", "%.2f" % dur, "-vf", kb_filter(s.get("motion", "in"), frames, w, h),
                    "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
                    "-an", dst]
        r = run(args, 900)
        if r["rc"] != 0:
            raise RuntimeError("片段生成失败 shot=%s: %s" % (s["id"], r["stderr_tail"]))
        # 配音压进该镜：先补静音到整镜时长，再与视频合流
        mix = os.path.join(cdir, "clip-%s-av.mp4" % s["id"])
        if os.path.exists(voice) and adur > 0:
            padded = os.path.join(cdir, "voice-%s-pad.wav" % s["id"])
            run([FFMPEG, "-y", "-i", voice, "-af",
                 "adelay=300|300,apad=whole_dur=%.2f" % dur,
                 "-t", "%.2f" % dur, "-ar", "48000", "-ac", "2", padded], 300)
            r2 = run([FFMPEG, "-y", "-i", dst, "-i", padded, "-c:v", "copy",
                      "-c:a", "aac", "-b:a", "192k", "-shortest", mix], 600)
        else:
            r2 = run([FFMPEG, "-y", "-i", dst, "-f", "lavfi", "-i",
                      "anullsrc=r=48000:cl=stereo", "-t", "%.2f" % dur,
                      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", mix], 600)
        if r2["rc"] != 0:
            raise RuntimeError("音轨合成失败 shot=%s: %s" % (s["id"], r2["stderr_tail"]))
        os.replace(mix, dst)
        out.append({"id": s["id"], "path": dst, "dur": round(probe_dur(dst), 2),
                    "audio_dur": round(adur, 2), "uses_gen_video": bool(use_video), "call": r})
        if use_video and video_meta:
            out[-1]["gen_video"] = video_meta
        log("clip %s -> %.2fs" % (s["id"], probe_dur(dst)))
    return out


def ass_time(t):
    h = int(t // 3600)
    m = int((t % 3600) // 60)
    s = t % 60
    return "%d:%02d:%05.2f" % (h, m, s)


def write_ass(story, work, clips):
    lines, t = [], 0.0
    for s, c in zip(story["shots"], clips):
        d = float(c.get("dur") or s.get("dur") or 5.0)
        lines.append("Dialogue: 0,%s,%s,CN,,0,0,0,,%s"
                     % (ass_time(t + 0.25), ass_time(t + max(0.8, d - 0.20)), s["line"]))
        t += d
    head = """[Script Info]
ScriptType: v4.00+
PlayResX: %d
PlayResY: %d
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: CN,Microsoft YaHei,40,&H00FFFFFF,&H000000FF,&H00202020,&HA0000000,0,0,0,0,100,100,1,0,1,2.4,1,2,70,70,52,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
""" % (story["width"], story["height"])
    path = os.path.join(work, "subs.ass")
    with open(path, "w", encoding="utf-8") as f:
        f.write(head + "\n".join(lines) + "\n")
    return path, round(t, 2)


def step_final(story, work, clips, force=False, bgm=""):
    final = os.path.join(work, "final.mp4")
    if os.path.exists(final) and not force:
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
    fade_out = max(0.0, total - 0.8)
    vf = "ass=subs.ass,fade=t=in:st=0:d=0.6,fade=t=out:st=%.2f:d=0.8" % fade_out
    bgm_path = ""
    for cand in ([bgm] if bgm else []) + [
            os.path.join(ROOT, "data", "bili-ops", "bgm", "underwater.m4a")]:
        if cand and os.path.exists(cand):
            bgm_path = cand
            break
    if bgm_path:
        # BGM 铺底：循环到片长、按 story.bgm_gain 抬到人声之下的垫底位（源曲很轻，
        # data/bili-ops/bgm/underwater 实测 mean -39dB、peak -30dB，所以要抬不要压）。
        # 人声先单独 loudnorm 到 -16 LUFS，再 normalize=0 的 amix 合流——整体 loudnorm
        # 会把 BGM 一起抬上来，人声间隙反而比说话还响（第一版就踩了这个坑）。
        gain = float(story.get("bgm_gain") or 2.0)
        fc = ("[0:v]%s[v];" % vf
              + "[0:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11[vo];"
              + "[1:a]aresample=48000,volume=%.3f,afade=t=in:st=0:d=1.2,"
                "afade=t=out:st=%.2f:d=1.5[bg];" % (gain, max(0.0, total - 1.5))
              + "[vo][bg]amix=inputs=2:duration=first:normalize=0,"
                "alimiter=limit=0.95[a]")
        args = [FFMPEG, "-y", "-i", merged, "-stream_loop", "-1", "-i", bgm_path,
                "-filter_complex", fc, "-map", "[v]", "-map", "[a]", "-t", "%.2f" % total,
                "-c:v", "libx264", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", final]
    else:
        args = [FFMPEG, "-y", "-i", merged, "-vf", vf,
                "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
                "-c:v", "libx264", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", final]
    r2 = run(args, 1800, cwd=work)
    if r2["rc"] != 0:
        raise RuntimeError("终混失败: %s" % r2["stderr_tail"])
    return {"path": final, "cached": False, "dur": round(probe_dur(final), 2),
            "subs_seconds": total, "bgm": bgm_path, "call": r2}


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    force_json = "--json" in argv
    argv = [x for x in argv if x != "--json"]
    ap = argparse.ArgumentParser(description="确定性短片流水线")
    ap.add_argument("--story", default="builtin")
    ap.add_argument("--only", default="all",
                    help="images,enhance,tts,clips,final 用逗号组合；all=全部")
    ap.add_argument("--force", default="", help="强制重做的步骤（逗号分隔），空=用缓存")
    ap.add_argument("--with-video", action="store_true", help="其中一镜改用 Wan2.2 生成的视频")
    ap.add_argument("--video-shot", default="04")
    ap.add_argument("--bgm", default="")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args(argv)

    story = load_story(a.story)
    if a.list:
        print(json.dumps(story, ensure_ascii=False, indent=2))
        return 0
    work = os.path.join(ROOT, "out", "episodes", story["slug"])
    os.makedirs(work, exist_ok=True)
    todo = [x.strip() for x in a.only.split(",") if x.strip()]
    if "all" in todo:
        todo = ["images", "enhance", "tts", "clips", "final"]
    frc = [x.strip() for x in (a.force or "").split(",") if x.strip()]

    report = {"ok": True, "slug": story["slug"], "title": story["title"],
              "work": work, "started": time.strftime("%Y-%m-%d %H:%M:%S"),
              "steps": {}, "shots": story["shots"]}
    # 只跑某几步时不要把之前跑过的步骤记录冲掉（report.json 是「这条片子的完整工具调用轨迹」）
    try:
        with open(os.path.join(work, "report.json"), "r", encoding="utf-8") as f:
            prev = json.load(f)
        if isinstance(prev.get("steps"), dict):
            report["steps"] = prev["steps"]
    except Exception:
        pass
    t_all = time.time()
    # 风扇：不动。2026-12-02 主人明确要求——没人叫他提转速，空转的风扇很吵；
    # 需要降温请自己在外面跑 fan-mode.py（且 FanControl 的进出风曲线本身就不合理）。

    try:
        images = step_images(story, work, force=("images" in frc)) if "images" in todo else []
        if images:
            report["steps"]["images"] = images
        enhance = step_enhance(story, work, force=("enhance" in frc)) if "enhance" in todo else []
        if enhance:
            report["steps"]["enhance"] = enhance
        tts = step_tts(story, work, force=("tts" in frc)) if "tts" in todo else []
        if tts:
            report["steps"]["tts"] = tts
        clips = step_clips(story, work, force=("clips" in frc),
                           with_video=a.with_video, video_shot=a.video_shot) if "clips" in todo else []
        if clips:
            report["steps"]["clips"] = clips
        if "final" in todo:
            if not clips:
                # 单独跑 final 时从磁盘恢复片段顺序
                clips = [{"id": s["id"], "path": os.path.join(work, "clips", "clip-%s.mp4" % s["id"]),
                          "dur": round(probe_dur(os.path.join(work, "clips", "clip-%s.mp4" % s["id"])), 2)}
                         for s in story["shots"]]
            report["steps"]["final"] = step_final(story, work, clips, force=("final" in frc), bgm=a.bgm)
    except Exception as e:
        report["ok"] = False
        report["error"] = "%s: %s" % (type(e).__name__, e)
        report["seconds_total"] = round(time.time() - t_all, 1)
        with open(os.path.join(work, "report.json"), "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
        print(json.dumps({"ok": False, "error": report["error"], "work": work}, ensure_ascii=False))
        return 4

    report["seconds_total"] = round(time.time() - t_all, 1)
    fin = report["steps"].get("final") or {}
    report["final"] = fin.get("path", "")
    with open(os.path.join(work, "report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    summary = {"ok": True, "slug": story["slug"], "final": fin.get("path", ""),
               "duration": fin.get("dur"), "work": work,
               "report": os.path.join(work, "report.json"),
               "seconds_total": report["seconds_total"]}
    print(json.dumps(summary, ensure_ascii=False) if force_json else json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
