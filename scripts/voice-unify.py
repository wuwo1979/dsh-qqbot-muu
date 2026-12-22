# -*- coding: utf-8 -*-
"""voice-unify.py —— 让「说话」和「唱歌」是同一个嗓子。

问题（2026-12-06 主人指出）：短片旁白走 VoxCPM2 克隆 `zh_female`，唱歌走 RVC `luomi`，
两条链路各自一个音色，听起来就是两个人。v2 只统一了「短片之间」的参考音，
没统一「说话 vs 唱歌」。

做法（不重训模型，用现成轮子）：
  1. VoxCPM2 先念一段固定的普通话（干净人声，没有任何伴奏/混响）；
  2. 把这段干声过一遍 **RVC luomi**（和唱歌用的是同一个 .pth + .index）；
  3. 产物 `out/episodes/_shared/ref-luomi.wav` + 同名 `.txt`（念的原文）。
之后：
  · 短片配音 `/tts/clone` 拿它当 ref_audio_path + prompt_text → 说话就是 luomi 的嗓子；
  · 唱歌继续用 RVC luomi 换声 → 同一个嗓子。
两边共用一个音色源，改音色只改这里的 --voice。

为什么不用「直接拿唱歌成品当参考音」：唱歌带伴奏和混响，克隆出来的说话会跟着发闷、
带气声；必须先有一份干净的说话干声再换声。

用法：
  python scripts/voice-unify.py --voice luomi
  python scripts/voice-unify.py --voice luomi --force      # 已有也重做
  python scripts/voice-unify.py --list                     # 看有哪些 RVC 音色
"""
from pathlib import Path
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
SING = os.path.join(ROOT, "skills", "voice-sing", "scripts")
SHARED = os.path.join(ROOT, "out", "episodes", "_shared")
LOCALAI = os.environ.get("LOCALAI_URL", "http://127.0.0.1:8188")
VENV_PY = os.path.join(ROOT, ".models", "voice-sing-venv", "Scripts", "python.exe")
FFMPEG = os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")

# 参考音念的原文：故意选「平实、无情绪起伏、覆盖常见音节」的一段，
# 太文艺会让克隆出来的旁白跟着带戏腔。
REF_TEXT = ("今天风不大，我把桌子挪到了窗边，先把显示器接好。"
            "窗外能看见楼下的树，叶子一直在动。"
            "我先把要说的事情说完，再去忙别的。")

# RVC 音色注册表（和 skills/voice-sing/scripts/sing.py 的 VOICES 保持一致）
VOICES = {
    "luomi": {
        "pth": str(REPO / ".models" / "rvc-voices" / "sucrose-luomi" / "sucrose_e100_s5400.pth"),
        "index": str(REPO / ".models" / "rvc-voices" / "sucrose-luomi" / "added_IVF902_Flat_nprobe_1_sucrose_v2.index"),
    },
}


def log(m):
    print("[voice-unify] %s" % m, flush=True)


def tts_raw(text, voice, out_wav):
    """调 VoxCPM2 生成干净干声（不是 clone，是内置音色，音质最稳）。"""
    body = {"text": text, "format": "wav", "speed": 1.0, "voice": voice}
    req = urllib.request.Request(LOCALAI + "/tts", data=json.dumps(body).encode("utf-8"),
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=1800) as r:
        data = r.read()
    with open(out_wav, "wb") as f:
        f.write(data)
    return out_wav


def dur(path):
    p = subprocess.run([FFMPEG.replace("ffmpeg.exe", "ffprobe.exe"), "-v", "error",
                        "-show_entries", "format=duration", "-of", "csv=p=0", path],
                       capture_output=True, text=True, timeout=60)
    try:
        return float((p.stdout or "0").strip())
    except ValueError:
        return 0.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--voice", default="luomi")
    ap.add_argument("--base-voice", default="zh_female", help="先用哪个内置音色念原文（干净干声）")
    ap.add_argument("--pitch", type=int, default=0, help="RVC 半音；说话参考音保持 0，别和唱歌的调打架")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args()

    if a.list:
        for k, v in VOICES.items():
            print("%-10s %s" % (k, "有" if os.path.exists(v["pth"]) else "缺 pth"))
        return 0
    if a.voice not in VOICES:
        print("[voice-unify] 未知 RVC 音色: %s（--list 看）" % a.voice, file=sys.stderr)
        return 2
    v = VOICES[a.voice]
    for key in ("pth", "index"):
        if not os.path.exists(v[key]):
            print("[voice-unify] 缺权重: %s" % v[key], file=sys.stderr)
            return 2
    if not os.path.exists(VENV_PY):
        print("[voice-unify] 缺 RVC 环境: %s" % VENV_PY, file=sys.stderr)
        return 2

    os.makedirs(SHARED, exist_ok=True)
    dst = os.path.join(SHARED, "ref-%s.wav" % a.voice)
    txt = os.path.join(SHARED, "ref-%s.txt" % a.voice)
    if os.path.exists(dst) and os.path.exists(txt) and not a.force:
        log("已存在，跳过：%s（%.2fs）" % (dst, dur(dst)))
        return 0

    work = os.path.join(ROOT, "tmp", "voice-unify", a.voice)
    os.makedirs(work, exist_ok=True)
    base = os.path.join(work, "base-%s.wav" % a.base_voice)
    t0 = time.time()
    log("1/2 VoxCPM2 念原文（%s）…" % a.base_voice)
    tts_raw(REF_TEXT, a.base_voice, base)
    log("    干声 %.2fs（%ds）" % (dur(base), time.time() - t0))

    log("2/2 RVC 换成 %s 的嗓子（pitch=%d）…" % (a.voice, a.pitch))
    cmd = [VENV_PY, "-u", os.path.join(SING, "convert.py"),
           "--input", base, "--output", dst, "--mode", "rvc",
           "--model", v["pth"], "--pitch", str(a.pitch),
           "--f0-method", "rmvpe", "--index-rate", "0.75"]
    # 关键：venv 子进程必须断开外部的 PYTHONPATH。
    # 否则 WorkBuddy/沙箱注入的 sitecustomize.py 会跟着进 venv，
    # 它的路径处理在 realpath 上递归，最后报 RecursionError（2026-12-06 实际踩到）。
    env = dict(os.environ, OMP_NUM_THREADS="1")
    for k in ("PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME"):
        env.pop(k, None)
    env["PYTHONNOUSERSITE"] = "1"
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=1800, env=env)
    if p.returncode != 0 or not os.path.exists(dst):
        print("[voice-unify] RVC 失败 rc=%s\n%s" % (p.returncode, (p.stderr or p.stdout)[-1500:]),
              file=sys.stderr)
        return 4
    # RVC 输出 44.1k；克隆参考音统一 48k 双声道，和成片采样率对齐
    tmp48 = dst + ".48k.wav"
    subprocess.run([FFMPEG, "-y", "-i", dst, "-ar", "48000", "-ac", "2", tmp48],
                   capture_output=True, timeout=300)
    if os.path.exists(tmp48):
        os.replace(tmp48, dst)
    with open(txt, "w", encoding="utf-8") as f:
        f.write(REF_TEXT)
    log("完成：%s（%.2fs，%ds）" % (dst, dur(dst), time.time() - t0))
    log("旁白克隆用：ref_audio_path=%s  prompt_text=ref-%s.txt" % (dst, a.voice))
    return 0


if __name__ == "__main__":
    sys.exit(main())
