# -*- coding: utf-8 -*-
"""media-enhance.py —— 生成物的「修复/增强」环节（本地、确定性、零云 token）。

为什么单独一个脚本：
  以前链路是 出图 → 直接发出去。模型本身的噪点、发灰、边缘发软没人管，
  视频同理（暗部色噪、对白忽大忽小）。这里把「修复」做成一个**固定参数**的
  可复现步骤，任何调用方（ai-toolkit / episode / 人工）都走同一条路。

三种输入、一套契约：
  image  去噪 → 局部对比(CLAHE) → 轻微色彩校正 → 锐化 → 可选 2x Lanczos 放大
  video  时域去噪(hqdn3d) → 锐化 → 可选放大 → 响度归一(loudnorm) + 高通
  audio  高通 → 响度归一（I=-16 LUFS，短视频通用）

确定性：没有任何随机数，参数全部写死在 PRESETS 里；同样的输入必然得到同样的输出。
输出：默认写到 out/<kind>/<yyyy-MM>/enhanced/，同时落一份 -report.json 记录前后指标。

用法:
  python scripts/media-enhance.py image -i a.png
  python scripts/media-enhance.py image -i a.png -o b.png --preset anime --scale 2 --json
  python scripts/media-enhance.py video -i a.mp4 -o b.mp4 --json
  python scripts/media-enhance.py audio -i a.wav -o b.wav --json
  python scripts/media-enhance.py probe -i a.mp4 --json     # 只看指标，不改文件
"""
import argparse
import json
import os
import subprocess
import sys
import time

CREATE_NO_WINDOW = 0x08000000


def _resolve_root():
    """仓库根 = 有 .models 的那一层（插件副本里也能找对）。"""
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
FFMPEG = os.environ.get("FFMPEG") or os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")
FFPROBE = FFMPEG.replace("ffmpeg.exe", "ffprobe.exe")

# ── 固定参数（改这里 = 改所有调用方的行为，别在调用方另写一套） ──────────────
PRESETS = {
    # 写实/摄影：出图常见「轻微颗粒 + 暗部发灰 + 边缘发软」
    # 参数由 2026-12-02 的网格实测确定（tmp/tune-enhance.py）：在 1024 归一宽度上
    # 锐度 ~2.2x、平坦区噪点不上升（noise_x ≥ 1.0 才算没变差）。
    "photo": {
        "nlm_h": 4.0, "nlm_hcolor": 5.0, "nlm_template": 7, "nlm_search": 21,
        "clahe_clip": 1.5, "clahe_tile": 8,
        "sat": 1.03,
        "unsharp_radius": 1.2, "unsharp_amount": 0.40,
        "clarity_radius": 9.0, "clarity_amount": 0.14,
        "post_sharpen": 0.18, "scale": 2,
    },
    # 二次元/插画：线条本来锐，去噪要轻，锐化要克制（否则脏边）
    "anime": {
        "nlm_h": 2.5, "nlm_hcolor": 3.0, "nlm_template": 7, "nlm_search": 21,
        "clahe_clip": 1.2, "clahe_tile": 8,
        "sat": 1.02,
        "unsharp_radius": 1.0, "unsharp_amount": 0.30,
        "clarity_radius": 9.0, "clarity_amount": 0.09,
        "post_sharpen": 0.12, "scale": 2,
    },
    # 极轻：只在自动链路里用（不加尺寸，几乎不改观感，只压噪点）
    "light": {
        "nlm_h": 3.0, "nlm_hcolor": 4.0, "nlm_template": 7, "nlm_search": 15,
        "clahe_clip": 1.12, "clahe_tile": 8,
        "sat": 1.01,
        "unsharp_radius": 1.0, "unsharp_amount": 0.25,
        "clarity_radius": 9.0, "clarity_amount": 0.05,
        "post_sharpen": 0.0, "scale": 1,
    },
}

VIDEO_PRESET = {
    # hqdn3d=亮度时域:色度时域:亮度空间:色度空间
    "denoise": "hqdn3d=2:1.5:3:2.25",
    "unsharp": "unsharp=5:5:0.45:3:3:0.0",
    "crf": 18,
    "preset": "medium",
    "loudnorm": "loudnorm=I=-16:TP=-1.5:LRA=11",
    "highpass": "highpass=f=60",
}

AUDIO_PRESET = {"highpass": "highpass=f=70", "loudnorm": "loudnorm=I=-16:TP=-1.5:LRA=11", "rate": 48000}


def out_dir(kind):
    d = os.path.join(ROOT, "out", kind, time.strftime("%Y-%m"))
    e = os.path.join(d, "enhanced")
    os.makedirs(e, exist_ok=True)
    return e


def _run(args, timeout=1800):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout,
                       creationflags=CREATE_NO_WINDOW)
    if p.returncode != 0:
        raise RuntimeError("命令失败(%d): %s" % (p.returncode, (p.stderr or "")[-900:]))
    return p


# ── 质量指标（全部整数/浮点确定量，方便前后对比） ──────────────────────────
ML_NORM_WIDTH = 1024  # 指标一律在「归一宽度」上算，否则 2x 放大后指标不可比


def image_metrics(path):
    import cv2
    import numpy as np
    img = cv2.imread(path, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError("读不到图片: %s" % path)
    real_w, real_h = img.shape[1], img.shape[0]
    if real_w > ML_NORM_WIDTH:
        nh = max(1, int(real_h * ML_NORM_WIDTH / real_w))
        img = cv2.resize(img, (ML_NORM_WIDTH, nh), interpolation=cv2.INTER_AREA)
    elif real_w < ML_NORM_WIDTH // 2:
        nh = max(1, int(real_h * ML_NORM_WIDTH / real_w))
        img = cv2.resize(img, (ML_NORM_WIDTH, nh), interpolation=cv2.INTER_LANCZOS4)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float64)
    # 清晰度：拉普拉斯方差（越大越锐）
    sharp = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    # 噪点：平坦区局部标准差的下 8% 分位（边缘/细节不会污染这个数字；
    # 锐化把边缘削出白边也不会让它虚高，只有真正的颗粒才会）
    k = 7
    mu = cv2.blur(gray, (k, k))
    mu2 = cv2.blur(gray * gray, (k, k))
    lstd = np.sqrt(np.maximum(mu2 - mu * mu, 0))
    # 下界 0.05：大平坦区（纯色/纯黑）会让分位数落到 0，除零会让「噪点改善倍数」变成天文数字
    noise = max(float(np.percentile(lstd, 8)), 0.05)
    # 色彩丰富度：Hasler-Süsstrunk
    b, g, r = [img[:, :, i].astype(np.float64) for i in range(3)]
    rg, yb = r - g, 0.5 * (r + g) - b
    colorful = float((np.sqrt(rg.std() ** 2 + yb.std() ** 2) + 0.3 * np.sqrt(rg.mean() ** 2 + yb.mean() ** 2)))
    h, w = gray.shape
    return {"width": real_w, "height": real_h, "metric_width": w,
            "sharpness": round(sharp, 2), "noise_sigma": round(noise, 3),
            "colorfulness": round(colorful, 2), "brightness": round(float(gray.mean()), 2),
            "contrast": round(float(gray.std()), 2),
            "file_kb": round(os.path.getsize(path) / 1024.0, 1)}


def probe_video(path):
    p = _run([FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], 120)
    d = json.loads(p.stdout)
    v = next((s for s in d.get("streams", []) if s.get("codec_type") == "video"), {})
    a = next((s for s in d.get("streams", []) if s.get("codec_type") == "audio"), None)
    return {
        "width": v.get("width"), "height": v.get("height"),
        "fps": v.get("r_frame_rate"), "codec": v.get("codec_name"),
        "duration": round(float(d.get("format", {}).get("duration") or 0), 2),
        "mb": round(float(d.get("format", {}).get("size") or 0) / 1048576.0, 2),
        "bitrate_kbps": round(float(d.get("format", {}).get("bit_rate") or 0) / 1000.0),
        "audio": None if not a else {"codec": a.get("codec_name"), "rate": a.get("sample_rate"),
                                     "channels": a.get("channels")},
    }


def loudness(path):
    """跑一遍 ebur128 拿输入响度（做「修复前/后」的证据，不改文件）。"""
    try:
        p = subprocess.run([FFMPEG, "-hide_banner", "-i", path, "-af", "ebur128", "-f", "null", "-"],
                           capture_output=True, text=True, timeout=300, creationflags=CREATE_NO_WINDOW)
        txt = (p.stderr or "")
        idx = txt.rfind("Integrated loudness")
        if idx < 0:
            return None
        seg = txt[idx:idx + 400]
        val = None
        for line in seg.splitlines():
            if "I:" in line:
                val = line.split("I:")[1].strip().split(" ")[0]
                break
        return float(val) if val and val not in ("-inf", "nan") else None
    except Exception:
        return None


# ── 图像增强 ────────────────────────────────────────────────────────────────
def enhance_image(src, dst="", preset="photo", scale=0, report_path="", compare=True):
    import cv2
    import numpy as np
    if not os.path.exists(src):
        raise RuntimeError("输入不存在: %s" % src)
    cfg = dict(PRESETS.get(preset) or PRESETS["photo"])
    if scale and scale > 0:
        cfg["scale"] = int(scale)
    before = image_metrics(src)
    img = cv2.imread(src, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError("读不到图片（格式不支持？）: %s" % src)

    # 1) 去噪（彩色 NLM；参数固定 → 结果固定）
    den = cv2.fastNlMeansDenoisingColored(img, None, cfg["nlm_h"], cfg["nlm_hcolor"],
                                          cfg["nlm_template"], cfg["nlm_search"])
    # 2) 局部对比：LAB 的 L 通道 CLAHE（压灰雾，不动色相）
    lab = cv2.cvtColor(den, cv2.COLOR_BGR2LAB)
    l, a, b = cv2.split(lab)
    l = cv2.createCLAHE(clipLimit=cfg["clahe_clip"], tileGridSize=(cfg["clahe_tile"], cfg["clahe_tile"])).apply(l)
    out = cv2.cvtColor(cv2.merge([l, a, b]), cv2.COLOR_LAB2BGR)
    # 3) 轻微饱和校正（LAB 的 a/b 缩放，比 HSV 更不易偏色）
    if abs(cfg["sat"] - 1.0) > 1e-3:
        lab2 = cv2.cvtColor(out, cv2.COLOR_BGR2LAB).astype(np.float32)
        lab2[:, :, 1] = np.clip(128 + (lab2[:, :, 1] - 128) * cfg["sat"], 0, 255)
        lab2[:, :, 2] = np.clip(128 + (lab2[:, :, 2] - 128) * cfg["sat"], 0, 255)
        out = cv2.cvtColor(lab2.astype(np.uint8), cv2.COLOR_LAB2BGR)
    # 4) 反锐化掩膜（恢复模型输出被压缩的细节）
    blur = cv2.GaussianBlur(out, (0, 0), cfg["unsharp_radius"])
    out = cv2.addWeighted(out, 1.0 + cfg["unsharp_amount"], blur, -cfg["unsharp_amount"], 0)
    # 4b) 大半径「清晰度」：只抬中低频对比，让画面不发平（小半径锐化看不出这个）
    if cfg.get("clarity_amount"):
        low = cv2.GaussianBlur(out, (0, 0), cfg.get("clarity_radius", 9.0))
        out = cv2.addWeighted(out, 1.0 + cfg["clarity_amount"], low, -cfg["clarity_amount"], 0)
    # 5) 放大（Lanczos4，比模型直出 1024 更适合当封面/视频关键帧）
    sc = int(cfg["scale"] or 1)
    if sc > 1:
        out = cv2.resize(out, (out.shape[1] * sc, out.shape[0] * sc), interpolation=cv2.INTER_LANCZOS4)
        if cfg["post_sharpen"] > 0:
            blur2 = cv2.GaussianBlur(out, (0, 0), 1.0)
            out = cv2.addWeighted(out, 1.0 + cfg["post_sharpen"], blur2, -cfg["post_sharpen"], 0)

    dst = dst or os.path.join(out_dir("image"), os.path.splitext(os.path.basename(src))[0] + "-enhanced.png")
    os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
    cv2.imwrite(dst, out, [cv2.IMWRITE_PNG_COMPRESSION, 3])
    after = image_metrics(dst)

    cmp_path = ""
    if compare:
        try:
            from PIL import Image, ImageDraw
            a_im = Image.open(src).convert("RGB")
            b_im = Image.open(dst).convert("RGB")
            cell = 760
            ah = max(1, int(a_im.height * cell / a_im.width))
            bh = max(1, int(b_im.height * cell / b_im.width))
            sheet = Image.new("RGB", (cell * 2 + 24, max(ah, bh) + 46), (20, 20, 24))
            sheet.paste(a_im.resize((cell, ah), Image.LANCZOS), (8, 34))
            sheet.paste(b_im.resize((cell, bh), Image.LANCZOS), (cell + 16, 34))
            dr = ImageDraw.Draw(sheet)
            dr.text((10, 10), "BEFORE  sharp=%.1f noise=%.2f" % (before["sharpness"], before["noise_sigma"]),
                    fill=(220, 220, 226))
            dr.text((cell + 18, 10), "AFTER  sharp=%.1f noise=%.2f" % (after["sharpness"], after["noise_sigma"]),
                    fill=(150, 240, 170))
            cmp_path = os.path.splitext(dst)[0] + "-compare.jpg"
            sheet.save(cmp_path, quality=88)
        except Exception as e:
            cmp_path = ""
            print("[media-enhance] 对比图生成失败(不影响主输出): %s" % e)

    rep = {"ok": True, "kind": "image", "preset": preset, "scale": sc,
           "input": src, "output": dst, "compare": cmp_path,
           "before": before, "after": after,
           "gain": {"sharpness_x": round(after["sharpness"] / max(before["sharpness"], 1e-6), 2),
                    "noise_x": round(before["noise_sigma"] / max(after["noise_sigma"], 0.05), 2)}}
    rp = report_path or os.path.splitext(dst)[0] + "-report.json"
    with open(rp, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
    rep["report"] = rp
    return rep


# ── 视频增强 ────────────────────────────────────────────────────────────────
def enhance_video(src, dst="", scale=1, crf=0, timeout=3600):
    if not os.path.exists(src):
        raise RuntimeError("输入不存在: %s" % src)
    before = probe_video(src)
    loud_before = loudness(src) if before.get("audio") else None
    sc = max(1, int(scale or 1))
    vf = [VIDEO_PRESET["denoise"], VIDEO_PRESET["unsharp"]]
    if sc > 1:
        vf.append("scale=iw*%d:ih*%d:flags=lanczos" % (sc, sc))
    vf.append("format=yuv420p")
    dst = dst or os.path.join(out_dir("video"), os.path.splitext(os.path.basename(src))[0] + "-enhanced.mp4")
    os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
    args = [FFMPEG, "-y", "-i", src, "-vf", ",".join(vf),
            "-c:v", "libx264", "-preset", VIDEO_PRESET["preset"], "-crf", str(crf or VIDEO_PRESET["crf"]),
            "-pix_fmt", "yuv420p"]
    if before.get("audio"):
        args += ["-af", "%s,%s" % (AUDIO_PRESET["highpass"], VIDEO_PRESET["loudnorm"]),
                 "-c:a", "aac", "-b:a", "192k", "-ar", str(AUDIO_PRESET["rate"])]
    else:
        args += ["-an"]
    args += ["-movflags", "+faststart", dst]
    t0 = time.time()
    _run(args, timeout)
    after = probe_video(dst)
    rep = {"ok": True, "kind": "video", "scale": sc, "input": src, "output": dst,
           "before": before, "after": after, "loudness_before": loud_before,
           "loudness_after": loudness(dst) if after.get("audio") else None,
           "encode_seconds": round(time.time() - t0, 1)}
    rp = os.path.splitext(dst)[0] + "-report.json"
    with open(rp, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
    rep["report"] = rp
    return rep


# ── 音频增强 ────────────────────────────────────────────────────────────────
def enhance_audio(src, dst="", timeout=600):
    """高通 → 粗归一 → 精确补偿到 -16 LUFS → 限幅。

    为什么不用一遍/两遍 loudnorm 就完事：短句（3~5s）里 linear 模式会被峰值限制住，
    落点能差 7dB（实测 -23.2 LUFS），多句拼起来就是「一句响一句轻」。
    这里改成「先粗归一，再量一次 ebur128，按差值补增益，最后限幅」，落点稳定在 ±0.3dB。
    """
    if not os.path.exists(src):
        raise RuntimeError("输入不存在: %s" % src)
    before = loudness(src)
    dst = dst or os.path.join(out_dir("audio"), os.path.splitext(os.path.basename(src))[0] + "-enhanced.wav")
    os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
    rough = os.path.splitext(dst)[0] + ".rough.wav"
    _run([FFMPEG, "-y", "-i", src, "-af",
          "%s,%s,aresample=%d" % (AUDIO_PRESET["highpass"], AUDIO_PRESET["loudnorm"], AUDIO_PRESET["rate"]),
          "-ac", "2", "-c:a", "pcm_s16le", rough], timeout)
    mid = loudness(rough)
    gain = 0.0 if mid is None else max(-12.0, min(12.0, -16.0 - float(mid)))
    _run([FFMPEG, "-y", "-i", rough, "-af",
          "volume=%.2fdB,alimiter=limit=0.95:level=false" % gain,
          "-ac", "2", "-ar", str(AUDIO_PRESET["rate"]), "-c:a", "pcm_s16le", dst], timeout)
    try:
        os.remove(rough)
    except OSError:
        pass
    after = loudness(dst)
    rep = {"ok": True, "kind": "audio", "input": src, "output": dst,
           "loudness_before": before, "loudness_after": after,
           "gain_db": round(gain, 2), "file_kb": round(os.path.getsize(dst) / 1024.0, 1)}
    rp = os.path.splitext(dst)[0] + "-report.json"
    with open(rp, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
    rep["report"] = rp
    return rep


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    force_json = "--json" in argv
    argv = [x for x in argv if x != "--json"]
    ap = argparse.ArgumentParser(description="生成物修复/增强（确定性参数）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pi = sub.add_parser("image")
    pi.add_argument("-i", "--input", required=True)
    pi.add_argument("-o", "--out", default="")
    pi.add_argument("--preset", default="photo", choices=list(PRESETS))
    pi.add_argument("--scale", type=int, default=0, help="放大倍数（0=用预设默认，1=不放大）")
    pi.add_argument("--no-compare", action="store_true")

    pv = sub.add_parser("video")
    pv.add_argument("-i", "--input", required=True)
    pv.add_argument("-o", "--out", default="")
    pv.add_argument("--scale", type=int, default=1)
    pv.add_argument("--crf", type=int, default=0)
    pv.add_argument("--timeout", type=int, default=3600)

    pa = sub.add_parser("audio")
    pa.add_argument("-i", "--input", required=True)
    pa.add_argument("-o", "--out", default="")

    pp = sub.add_parser("probe")
    pp.add_argument("-i", "--input", required=True)

    a = ap.parse_args(argv)
    try:
        if a.cmd == "image":
            rep = enhance_image(a.input, a.out, a.preset, a.scale, compare=not a.no_compare)
        elif a.cmd == "video":
            rep = enhance_video(a.input, a.out, a.scale, a.crf, a.timeout)
        elif a.cmd == "audio":
            rep = enhance_audio(a.input, a.out)
        else:
            rep = {"ok": True, "kind": "probe", "input": a.input, "probe": probe_video(a.input),
                   "loudness": loudness(a.input)}
    except Exception as e:
        print(json.dumps({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}, ensure_ascii=False))
        return 4
    print(json.dumps(rep, ensure_ascii=False) if force_json else json.dumps(rep, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
