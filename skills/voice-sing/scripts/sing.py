#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""sing.py —— 「唱一首歌」的一键入口。

一条命令从歌名走到可发送的成品，产物固定落在 <out>/ 下：

    <out>/cover.mp3    最终成片（44.1kHz / 192k / 立体声）
    <out>/meta.json    台账：歌名、原曲链接（B 站）、音色、音高、时长、大小、生成时间
    <out>/work/        中间件（人声、伴奏、换声）

示例：
    F:\\qqbot\\.models\\voice-sing-venv\\Scripts\\python.exe scripts\\sing.py ^
        --song "茶花开了" --style child ^
        --out F:\\qqbot\\tmp\\sing\\chahuakaile

    # 已经有本地音频（不走在线取歌）
    ... sing.py --local F:\\qqbot\\tmp\\x\\song.m4a --style child --out ...

stdout 最后一行是 JSON（给上游解析）：{"ok":true,"audio":"...","meta":"...","song":"...","url":"..."}
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# P1-d（2026-12-21）：不再绑定打包机的盘符，改从本文件位置往上推仓库根。
#   找不到 package.json 说明层数估错了，再退一层（宁可多退，也不要拿到错的路径）。
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.abspath(os.path.join(_HERE, '../../..'))
if not os.path.exists(os.path.join(_ROOT, "package.json")):
    _ROOT = os.path.abspath(os.path.join(_HERE, '../../../..'))
_ROOT = _ROOT.replace("\\", "/")

# 本机控制台默认 GBK，而 demo_pipeline 的日志里带 emoji（🌿 等），
# 直接 print 会 UnicodeEncodeError: 'gbk' codec can't encode character '\U0001f33f'
# 把整个脚本带崩（封面其实已经生成好了）。统一按 UTF-8 输出，掉字也不炸。
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = Path(__file__).resolve().parent
QQBOT = HERE.parents[2]
VENV_PY = QQBOT / ".models" / "voice-sing-venv" / "Scripts" / "python.exe"
# 2026-12-22：版本文件名不再写死（imageio-ffmpeg 升级后 v7.1.exe 会变）。
# 顺序与 common.find_ffmpeg / Node 侧 findFfmpeg 对齐：显式环境变量 → 仓库 imageio → PATH。
_FF_DIR = QQBOT / ".venv-draw" / "Lib" / "site-packages" / "imageio_ffmpeg" / "binaries"
def _resolve_ffmpeg() -> Path:
    for c in (os.environ.get("VOICE_SING_FFMPEG"), os.environ.get("FFMPEG_BIN")):
        if c and os.path.isfile(c):
            return Path(c)
    exact = _FF_DIR / "ffmpeg-win-x86_64-v7.1.exe"
    if exact.exists():
        return exact
    try:
        hits = sorted(p for p in _FF_DIR.glob("ffmpeg*") if p.is_file())
        if hits:
            return hits[-1]
    except Exception:  # noqa: BLE001
        pass
    w = shutil.which("ffmpeg")
    return Path(w) if w else exact
FFMPEG = _resolve_ffmpeg()

# 音色预设：名字 -> (pth, index, 默认半音)
# child = 童真：女声软糯音色 + 抬 4 个半音，接近小孩嗓子。
# 2026-12-06：路径改成相对仓库根（以前写死 F:\qqbot，搬家就断）；并把本机已有但没接进主路的
# female1（48k，高频保留最好）和 dafeiyu 一起挂上，供 A/B。
_RVC = QQBOT / ".models" / "rvc-voices"
VOICES = {
    "luomi": (
        str(_RVC / "sucrose-luomi" / "sucrose_e100_s5400.pth"),
        str(_RVC / "sucrose-luomi" / "added_IVF902_Flat_nprobe_1_sucrose_v2.index"),
        0,
    ),
    "asa": (
        str(_RVC / "raiden-asa" / "ei_raiden_e110_s5060.pth"),
        "",
        -2,
    ),
    "female1": (
        str(_RVC / "female1" / "Female_1.pth"),
        str(_RVC / "female1" / "Female_1.index"),
        0,
    ),
    "dafeiyu": (
        str(_RVC / "dafeiyu" / "dafeiyu.pth"),
        str(_RVC / "dafeiyu" / "added_IVF1314_Flat_nprobe_1_dafeiyu_v2.index"),
        0,
    ),
}
STYLES = {
    # style -> (voice, 额外半音)
    # 2026-11-09 四调：用户要「更童真、纯净清亮、少沙感」。
    # 童真靠两件事——音高抬一点 + 换声本身干净（干净靠 RVC 的 -ir/-fr，见 demo_pipeline）。
    # 半音取 3：2 偏大人、4 会发尖飘，3 是甜而不飘的位置。
    # 2026-12-18 爸爸听过 luomi 的童真档后说"太妩媚成熟"，换成 female1（本机唯一 48k，
    # 高频保留最好，听感更清亮偏少女），仍走 auto-pitch 往 330Hz 靠、夹在 [-2, +2]。
    # （原注释写 380Hz/[-2,+4]，与 demo_pipeline 的实际参数不符，S7 已按代码订正。）
    "child": ("female1", 3),
    "normal": ("luomi", 0),
}

def log(msg: str) -> None:
    print(msg, flush=True)


# ★ S2 · 2026-12-21：demo_pipeline 用哪个 Python 跑。
#   以前无条件用 VENV_PY，于是"Node 指定解释器 → sing.py 自检通过 → 转身换回写死的 venv"，
#   换机器/挪 venv 就变成"检查全绿、一跑 ModuleNotFoundError"。
#   规则：
#     1) 始终复用正在跑自己的解释器（Node 侧选人/校验的就是它，跑通 sing.py 说明它至少有基础依赖）；
#        2026-12-22 收紧：以前"系统 python 且仓库有 venv"会偷偷换回 VENV_PY，
#        与"Node 指定的解释器必须对齐"冲突，已删掉这条分支；
#     2) 只有当前解释器路径不可用时才回落 VENV_PY，且必须真实存在；
#     3) 都不行返回 None，由调用方明确报错，绝不盲跑。
def _pick_child_python() -> str:
    cur = sys.executable or ""
    if cur and os.path.exists(cur):
        return cur
    if os.path.exists(str(VENV_PY)):
        return str(VENV_PY)
    return None

def run(cmd, timeout=5400, label="", log_file=None):
    """子进程统一出口。

    注意：本机的执行环境**不允许创建管道**（CreatePipe → WinError 5 拒绝访问），
    所以一律把 stdout/stderr 重定向到文件再读回来，不要用 capture_output。
    """
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    env.setdefault("OMP_NUM_THREADS", "1")
    env.setdefault("MKL_NUM_THREADS", "1")
    env.setdefault("HF_HOME", _ROOT + "/" + 'tmp/hf-cache')
    env.setdefault("TORCH_HOME", _ROOT + "/" + 'tmp/torch-home')
    if log_file is None:
        # 2026-12-22（S6）：固定名 tmp/sing-run.log 会被并发任务互写/读到别人的尾巴。
        # 每个进程自己的日志，互不干扰（上层 Node 另有每任务的 run.log）。
        log_file = QQBOT / "tmp" / f"sing-run-{os.getpid()}.log"
    log_file = Path(log_file)
    log_file.parent.mkdir(parents=True, exist_ok=True)
    with open(log_file, "ab") as fh:
        fh.write(f"\n\n===== {' '.join(str(c) for c in cmd)[:600]} =====\n".encode("utf-8"))
        fh.flush()
        cp = subprocess.run([str(c) for c in cmd], env=env, stdin=subprocess.DEVNULL,
                            stdout=fh, stderr=subprocess.STDOUT, timeout=timeout)
    try:
        out = log_file.read_text(encoding="utf-8", errors="replace")
    except Exception:
        out = ""
    if label:
        log(f"  [{label}] rc={cp.returncode}")
        if cp.returncode != 0:
            log(out[-1200:])
    return cp.returncode, out

def slugify(s: str) -> str:
    s = re.sub(r"[\\/:*?\"<>|\s]+", "_", s.strip())
    return (s or "song")[:60]

# ★ S6 · 2026-12-21：以前是固定单文件 tmp/sing-probe.log。
#   两个任务同时在跑（比如"短试听"和"整首"并排、或 demo_pipeline 自己也在探时长）
#   就会互相截断/覆盖 —— 排查时看到的日志是别人的，还可能是半截的。
#   现在用进程私有文件名，谁都不碰谁。
PROBE_LOG = QQBOT / "tmp" / f"sing-probe-{os.getpid()}.log"

def probe_seconds(path: Path) -> float:
    PROBE_LOG.parent.mkdir(parents=True, exist_ok=True)
    with open(PROBE_LOG, "wb") as fh:
        subprocess.run([str(FFMPEG), "-hide_banner", "-i", str(path)],
                       stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT)
    text = PROBE_LOG.read_text(encoding="utf-8", errors="replace")
    # 用完就删：这是临时量时长的脚手架，不该在 tmp 里越堆越多
    try:
        PROBE_LOG.unlink()
    except OSError:
        pass
    for line in text.splitlines():
        if "Duration:" in line:
            hh, mm, ss = line.split("Duration:")[1].split(",")[0].strip().split(":")
            return int(hh) * 3600 + int(mm) * 60 + float(ss)
    return 0.0

def to_wav(src: Path, dst: Path, sr=44100, mono=True) -> bool:
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-ar", str(sr)]
    if mono:
        cmd += ["-ac", "1"]
    cmd += ["-c:a", "pcm_s16le", dst]
    cp = subprocess.run([str(c) for c in cmd], stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return cp.returncode == 0 and dst.exists()

def trim(src: Path, dst: Path, seconds: int, start: float = 0.0) -> bool:
    """从 start 秒处裁 seconds 秒（重编码成 pcm_s16le，避免 -c copy 卡在关键帧上）。"""
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error"]
    if start > 0:
        cmd += ["-ss", f"{start:.3f}"]
    cmd += ["-i", str(src), "-t", str(seconds), "-c:a", "pcm_s16le", str(dst)]
    cp = subprocess.run([str(c) for c in cmd],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL)
    return cp.returncode == 0 and dst.exists()

def fetch(query: str, outdir: Path) -> tuple[Path | None, str]:
    """在线取一首歌，返回 (音频路径, 原曲链接)。"""
    if not (HERE / "fetch_song.py").exists():
        return None, ""
    rc, out = run([sys.executable, str(HERE / "fetch_song.py"),
                   "--search", query, "--out", str(outdir), "--pick", "1"],
                  timeout=600, label="fetch")
    src = None
    for name in ("song.m4a", "song.mp3", "song.wav", "song.mka"):
        p = outdir / name
        if p.exists() and p.stat().st_size > 1024:
            src = p
            break
    url = ""
    sj = outdir / "sources.json"
    if sj.exists():
        try:
            data = json.loads(sj.read_text(encoding="utf-8"))
            rec = data[0] if isinstance(data, list) and data else data
            if isinstance(rec, dict):
                srcrec = rec.get("source") if isinstance(rec.get("source"), dict) else rec
                url = (srcrec.get("url") or rec.get("url") or rec.get("shareUrl")
                       or srcrec.get("shareUrl") or "")
        except Exception:
            pass
    if not url:
        m = re.search(r"https://www\.bilibili\.com/video/BV[0-9A-Za-z]+", out)
        url = m.group(0) if m else ""
    return src, url

def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--song", default="", help="歌名或搜索词（如 茶花开了）")
    ap.add_argument("--local", default="", help="本地音频路径，给了就不在线取歌")
    ap.add_argument("--style", default="child", choices=sorted(STYLES), help="音色风格")
    ap.add_argument("--voice", default="", help="覆盖音色：名字=pth[|index]")
    ap.add_argument("--voice-name", default="", choices=[""] + sorted(VOICES),
                    help="直接选注册音色（luomi/asa/female1/dafeiyu），比 --voice 少写路径")
    ap.add_argument("--pitch", type=int, default=None, help="覆盖半音")
    ap.add_argument("--out", required=True, help="输出目录")
    ap.add_argument("--max-seconds", type=int, default=0, help="只做前 N 秒（试听/压测）")
    ap.add_argument("--start", type=float, default=0.0,
                    help="从第 N 秒开始取样（配 --max-seconds，别从 0 开始切）")
    ap.add_argument("--final-name", default="cover",
                    help="成品文件名（不带后缀，默认 cover → cover.mp3）")
    # 混音口径：默认就走参数表的 singing 段；参数表不在就退回旧的写死混音。
    ap.add_argument("--profile", default="singing", help="混音参数表段名（默认 singing）")
    ap.add_argument("--mix-config", default="",
                    help="参数表路径（默认 <repo>/config/mix-profiles.json）")
    ap.add_argument("--no-profile", action="store_true", help="强制走旧的写死混音（不吃参数表）")
    ap.add_argument("--skip-demucs", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    outdir = Path(args.out).resolve()
    work = outdir / "work"
    work.mkdir(parents=True, exist_ok=True)
    t0 = time.time()

    # ---- 0. 拿音频 ----
    url = ""
    if args.local:
        src = Path(args.local).resolve()
        if not src.exists():
            log(f"本地音频不存在: {src}")
            return 2
        log(f"[0/3] 用本地音频 {src.name} ({src.stat().st_size/1024:.0f}KB)")
    else:
        if not args.song:
            log("要么给 --song，要么给 --local")
            return 2
        log(f"[0/3] 在线取歌: {args.song}")
        src, url = fetch(args.song, work / "fetch")
        if not src:
            log("取歌失败（可能没登录/被限流/搜不到）")
            return 3
        log(f"  原曲: {src.name} ({src.stat().st_size/1024:.0f}KB) {url or '(无链接)'}")

    # ---- 1. 统一成 wav（顺带截断）----
    song_wav = work / "song.wav"
    if not to_wav(src, song_wav):
        log("转 wav 失败")
        return 4
    dur = probe_seconds(song_wav)
    cut_span = None
    # 显式给了 --start 才在这里先裁；否则把整首交给 demo_pipeline，由它按人声能量
    # 自动挑一段（以前默认从 0 秒切 → 长前奏的歌整条语音条全是伴奏）。
    need_cut = bool(args.start > 0)
    if need_cut:
        cut = work / "song-cut.wav"
        secs = args.max_seconds or max(1, int(round(dur - args.start)))
        if not trim(song_wav, cut, secs, args.start):
            # 2026-12-22（S3）：显式 --start 裁切失败就停下。以前这里没有 else，
            # trim 返回 False 时会继续用整首 song_wav，caller 以为拿到的是裁好的片段。
            log(f"从 {args.start}s 裁切失败，拒绝继续（不会退回整首）")
            return 5
        song_wav = cut
        cut_span = [round(args.start, 2), round(args.start + secs, 2)]
        dur = probe_seconds(song_wav)
        log(f"  裁 {cut_span[0]}s ~ {cut_span[1]}s")
    log(f"  时长 {dur:.1f}s")

    # ---- 2. 音色 ----
    style_voice, style_shift = STYLES[args.style]
    if args.voice:
        name, rest = args.voice.split("=", 1)
        model, _, index = rest.partition("|")
        pitch = args.pitch if args.pitch is not None else 0
    elif args.voice_name:
        model, index, base = VOICES[args.voice_name]
        pitch = args.pitch if args.pitch is not None else base
        name = args.voice_name
    else:
        model, index, base = VOICES[style_voice]
        pitch = args.pitch if args.pitch is not None else base + style_shift
        name = style_voice

    if args.dry_run:
        log(json.dumps({"ok": True, "dryRun": True, "song": args.song or str(args.local),
                        "voice": name, "pitch": pitch, "seconds": round(dur, 1),
                        "url": url}, ensure_ascii=False))
        return 0

    # ---- 3. 跑流水线 ----
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    # ★ S2 · 2026-12-21：以前这里写死 VENV_PY（.models/voice-sing-venv）。
    #   问题：Node 侧明明可以指定别的解释器跑 sing.py 并通过自检，可 sing.py 一转身
    #   又把 demo_pipeline 换回那个写死的 venv —— 自检的和真正跑的不是同一个 Python，
    #   换机器 / 换 venv 位置时"自检通过、运行报 ModuleNotFoundError"。
    #   现在优先复用**正在跑自己的这个解释器**（它已经证明了能 import sing.py 需要的东西），
    #   只有当它自己就是系统 python 且 venv 确实存在时才回落，最后才报错。
    child_py = _pick_child_python()
    if not child_py:
        log(f"找不到能跑 demo_pipeline 的 Python：当前解释器 {sys.executable}，备选 {VENV_PY}")
        return 2
    cmd = [str(child_py), str(HERE / "demo_pipeline.py"),
           "--song", str(song_wav),
           "--voice", f"{name}={model}" + (f"|{index}" if index else ""),
           "--pitch", f"{name}={pitch}",
           "--out-prefix", str(work / "cover"),
           "--workdir", str(work),
           "--report", str(work / "pipeline-report.json")]
    # 2026-11-09 五调：童真不再用固定半音。同一首歌原唱可能是童声（本来就高），
    # 再叠 +3 就尖得没法听——改成让 demo_pipeline 按原曲人声中位基频自动算。
    # ★ S7 · 2026-12-21：注释原来写「目标 380Hz，夹在 [-2,+4]」，代码却是 330 / [-2,+2]，
    #   照注释去调参只会调出个寂寞。以代码为准，并把注释改成实际值。
    #   330Hz 是童声区偏低的位置（约 E4），上限压到 +2 是因为 RVC 只移调不搬共振峰，
    #   升超过两个半音就开始发尖。
    if args.style == "child" and args.pitch is None:
        cmd += ["--auto-pitch", "330", "--auto-lo", "-2", "--auto-hi", "2"]
    if args.skip_demucs:
        cmd.append("--skip-demucs")
    if args.max_seconds and args.start <= 0:
        cmd += ["--max-seconds", str(args.max_seconds)]
    # 混音口径接进链路：默认找 config/mix-profiles.json 的 singing 段，找不到就回退旧混音。
    mix_cfg = (Path(args.mix_config).resolve() if args.mix_config
               else (QQBOT / "config" / "mix-profiles.json"))
    use_profile = bool(args.profile) and not args.no_profile and mix_cfg.is_file()
    if use_profile:
        cmd += ["--profile", args.profile, "--mix-config", str(mix_cfg)]
    elif not args.no_profile:
        log(f"  ! 参数表不在 {mix_cfg}，混音回退旧默认（-14 LUFS 单遍 loudnorm）")
    log(f"[1/3] 拆轨 + 换声（{name}，pitch={pitch:+d}）...")
    rc, out = run(cmd, label="pipeline")
    print(out, flush=True)
    made = work / f"cover-{name}.mp3"
    if rc != 0 or not made.exists():
        log(f"流水线失败，产物缺失: {made}")
        return 5

    # ---- 4. 收尾：落到 <final-name>.mp3 ----
    final = outdir / f"{slugify(args.final_name) or 'cover'}.mp3"
    shutil.copyfile(made, final)
    secs = probe_seconds(final)
    # auto-pitch 会在 demo_pipeline 里改写实际音高，meta 必须记实际值（以前记 CLI 传的，
    # 台账写着 +3、实际是 +0，事后没人能信）。
    actual_pitch = pitch
    seg = None
    pitch_source = ""
    auto_shift = None
    rep_path = work / "pipeline-report.json"
    if rep_path.exists():
        try:
            rep = json.loads(rep_path.read_text(encoding="utf-8"))
            actual_pitch = (rep.get("pitches") or {}).get(name, pitch)
            seg = rep.get("segment")
            # 2026-12-22（S4）：把「这个半音是算出来的 / 估不准回退的 / 本来固定」也记进 meta，
            # 否则工具返回里看不出听到的偏差是不是 auto-pitch 没估准。
            pitch_source = str(rep.get("pitchSource") or "")
            auto_shift = rep.get("autoShift")
        except Exception:  # noqa: BLE001
            pass
    if seg and len(seg) == 2:
        cut_span = [seg[0], seg[1]]
    # 合规：sources.json 要和成品放一起（SKILL.md 的硬规则），以前只落在 work\fetch。
    src_meta = work / "fetch" / "sources.json"
    if src_meta.exists():
        try:
            shutil.copyfile(src_meta, outdir / "sources.json")
        except Exception:  # noqa: BLE001
            pass
    meta = {
        "ok": True,
        "song": args.song or Path(args.local).stem,
        "url": url,
        "voice": name,
        "pitch": actual_pitch,
        "pitchRequested": pitch,
        "pitchSource": pitch_source,
        "autoShift": auto_shift,
        "style": args.style,
        "seconds": round(secs, 2),
        "bytes": final.stat().st_size,
        "audio": str(final),
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "elapsedSec": round(time.time() - t0, 1),
        "engine": "demucs+rvc",
        "trim": {"start": cut_span[0], "end": cut_span[1]} if cut_span else None,
        "mixProfile": args.profile if use_profile else "",
        "mixConfig": str(mix_cfg) if use_profile else "",
    }
    # 混音实测（各级 LUFS/TP、ducking 压了多少 dB）从 mix.py 的报告合并进来，
    # 这样一条 meta.json 里就有「音色/音高/口径路径/各轨实测」。
    mix_rep = work / "mix-report.json"
    if use_profile and mix_rep.exists():
        try:
            rep = json.loads(mix_rep.read_text(encoding="utf-8"))
            meta["mix"] = {
                "profile": rep.get("profile"),
                "mixConfig": rep.get("mixConfig"),
                "sampleRate": rep.get("sampleRate"),
                "chain": rep.get("chain"),
                "stages": rep.get("stages"),
                "ducking": rep.get("ducking"),
                "targets": rep.get("targets"),
                "gainTrimDb": rep.get("gainTrimDb"),
                "notes": rep.get("notes"),
            }
            shutil.copyfile(mix_rep, outdir / "mix-report.json")
        except Exception as exc:  # noqa: BLE001
            log(f"  ! 混音报告合并失败（{type(exc).__name__}），meta 里只有基础信息")
    (outdir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2),
                                      encoding="utf-8")
    log(f"[3/3] 成品 {final} ({secs:.1f}s, {meta['bytes']/1024:.0f}KB, 用时 {meta['elapsedSec']}s)")
    log(json.dumps(meta, ensure_ascii=False))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
