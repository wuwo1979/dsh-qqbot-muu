# -*- coding: utf-8 -*-
"""compose-video.py — 本地成片合成（ffmpeg，零云 token、零 DSH 依赖）。

定位：HyperFrames/Remotion 那套是 agent 侧的可视化模板渲染，装在 DSH 里，
QQBot 想用就要绕一圈。这个脚本把「剪辑/合成」这件最常用的事做成本地命令行：
把素材（片段/图片）按文件名顺序拼成一条片，统一分辨率/帧率，可选 BGM 和淡入淡出。

素材顺序 = 文件名排序，所以命名用 01_xxx.mp4 / 02_xxx.png 这样最省事。

用法:
  python scripts/compose-video.py -i F:\\qqbot\\data\\out --out F:\\qqbot\\data\\out\\final.mp4
  python scripts/compose-video.py -i clips -o final.mp4 --bgm F:\\qqbot\\assets\\bgm.wav --fade 0.4
  python scripts/compose-video.py -i clips -o final.mp4 --w 1080 --h 1920 --fps 30   # 竖屏
  python scripts/compose-video.py -i clips -o final.mp4 --img-sec 2.5                # 图片停留秒数

谁在调:
  - 桌面「本地成片合成」
  - ComfyUI 出完图/出完视频后，把 data\\out 下的东西拼成片
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FFMPEG = os.environ.get("FFMPEG") or os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")
VIDEO_EXT = (".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v")
IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp")
CNW = 0x08000000


def log(m):
    print("[compose] " + str(m), flush=True)


def run(args, timeout=1800):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, creationflags=CNW)
    if p.returncode != 0:
        raise RuntimeError("ffmpeg 失败(%d): %s" % (p.returncode, (p.stderr or "")[-1200:]))
    return p


def collect(src):
    files = []
    if os.path.isfile(src):
        return [src]
    for name in sorted(os.listdir(src)):
        low = name.lower()
        if low.endswith(VIDEO_EXT + IMAGE_EXT):
            files.append(os.path.join(src, name))
    return files


def img_to_clip(img, out, w, h, fps, sec):
    """图片 → 定长片段（等比缩放 + 黑边补齐，避免拉伸变形）。"""
    vf = ("scale=%d:%d:force_original_aspect_ratio=decrease,"
          "pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p" % (w, h, w, h))
    run([FFMPEG, "-y", "-loop", "1", "-t", str(sec), "-i", img,
         "-r", str(fps), "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
         "-an", out], 600)


def norm_clip(src, out, w, h, fps):
    """片段 → 统一分辨率/帧率/像素格式（合成本身不改内容）。"""
    vf = ("scale=%d:%d:force_original_aspect_ratio=decrease,"
          "pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=black,fps=%d,format=yuv420p" % (w, h, w, h, fps))
    run([FFMPEG, "-y", "-i", src, "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
         "-c:a", "aac", "-ar", "44100", "-ac", "2", "-af", "aresample=async=1:first_pts=0", out], 1800)


def has_audio(path):
    p = subprocess.run([FFMPEG.replace("ffmpeg.exe", "ffprobe.exe"), "-v", "error", "-select_streams", "a",
                        "-show_entries", "stream=index", "-of", "csv=p=0", path],
                       capture_output=True, text=True, creationflags=CNW)
    return bool((p.stdout or "").strip())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-i", "--input", required=True, help="素材目录或单个文件")
    ap.add_argument("-o", "--out", default="", help="输出 mp4")
    ap.add_argument("--w", type=int, default=1280)
    ap.add_argument("--h", type=int, default=720)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--img-sec", type=float, default=3.0, help="每张图片停留秒数")
    ap.add_argument("--bgm", default="", help="背景音乐文件（可选）")
    ap.add_argument("--music-volume", type=float, default=0.25)
    ap.add_argument("--fade", type=float, default=0.0, help="整片头尾淡入淡出秒数（0=关）")
    ap.add_argument("--keep-temp", action="store_true")
    a = ap.parse_args()

    if not os.path.exists(FFMPEG):
        log("找不到 ffmpeg: %s" % FFMPEG)
        return 3
    files = collect(a.input)
    if not files:
        log("素材目录里没有视频/图片: %s" % a.input)
        return 2
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(files[0])), "final.mp4")
    if a.w % 2 or a.h % 2:
        log("宽高必须是偶数（h264 要求）")
        return 2

    # 临时目录放在仓库里：系统 %TEMP% 在受限环境（沙箱/服务账号）常常不可写
    tmp_root = os.path.join(ROOT, "tmp")
    try:
        os.makedirs(tmp_root, exist_ok=True)
        tmp = tempfile.mkdtemp(prefix="compose-", dir=tmp_root)
    except Exception:
        tmp = tempfile.mkdtemp(prefix="compose-")
    try:
        parts = []
        for i, f in enumerate(files, 1):
            dst = os.path.join(tmp, "p%03d.mp4" % i)
            log("%d/%d %s" % (i, len(files), os.path.basename(f)))
            if f.lower().endswith(IMAGE_EXT):
                img_to_clip(f, dst, a.w, a.h, a.fps, a.img_sec)
            else:
                norm_clip(f, dst, a.w, a.h, a.fps)
            parts.append(dst)

        lst = os.path.join(tmp, "list.txt")
        with open(lst, "w", encoding="utf-8") as fh:
            for p in parts:
                fh.write("file '%s'\n" % p.replace("\\", "/"))

        merged = os.path.join(tmp, "merged.mp4")
        run([FFMPEG, "-y", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", merged], 1800)

        final = merged
        if a.bgm and os.path.exists(a.bgm):
            withbgm = os.path.join(tmp, "withbgm.mp4")
            run([FFMPEG, "-y", "-i", merged, "-stream_loop", "-1", "-i", a.bgm,
                 "-filter_complex", "[1:a]volume=%s[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=0[a]"
                 % a.music_volume,
                 "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-shortest", withbgm], 1800)
            final = withbgm
        elif not has_audio(merged) and a.bgm:
            log("BGM 文件不存在，跳过: %s" % a.bgm)

        if a.fade and a.fade > 0:
            faded = os.path.join(tmp, "faded.mp4")
            dur = float(subprocess.run([FFMPEG.replace("ffmpeg.exe", "ffprobe.exe"), "-v", "error",
                                        "-show_entries", "format=duration", "-of", "csv=p=0", final],
                                       capture_output=True, text=True, creationflags=CNW).stdout.strip() or 0)
            if dur > a.fade * 2:
                run([FFMPEG, "-y", "-i", final, "-vf",
                     "fade=t=in:st=0:d=%s,fade=t=out:st=%s:d=%s" % (a.fade, dur - a.fade, a.fade),
                     "-c:a", "copy", faded], 1800)
                final = faded

        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
        shutil.copyfile(final, out)
        size = os.path.getsize(out) / 1048576.0
        log("done -> %s (%.1f MB)" % (out, size))
        return 0
    except Exception as e:
        log("失败: %s" % e)
        return 5
    finally:
        if not a.keep_temp:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
