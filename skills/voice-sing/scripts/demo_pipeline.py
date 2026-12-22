# -*- coding: utf-8 -*-
"""唱歌链路一键跑：demucs 拆人声/伴奏 → RVC 换声 → ffmpeg 混成 mp3。

必须在 F:\\qqbot\\.models\\voice-sing-venv 的 python 下跑（要 torch/demucs/rvc_python）：

    F:\\qqbot\\.models\\voice-sing-venv\\Scripts\\python.exe scripts\\demo_pipeline.py ^
        --song F:\\qqbot\\tmp\\sing-demo2\\song.wav ^
        --voice luomi=F:\\qqbot\\.models\\rvc-voices\\sucrose-luomi\\sucrose_e100_s5400.pth^
               |=F:\\qqbot\\.models\\rvc-voices\\sucrose-luomi\\added_IVF902_Flat_nprobe_1_sucrose_v2.index ^
        --voice asa=F:\\qqbot\\.models\\rvc-voices\\raiden-asa\\ei_raiden_e110_s5060.pth ^
        --pitch luomi=0 --pitch asa=-2 ^
        --out-prefix F:\\qqbot\\tmp\\sing-demo

显存：6GB 卡上 demucs 与 RVC 都要吃显存，**先 `ollama stop` 掉常驻模型**再跑；
--segment 7 给 demucs 降峰值（RVC 本身显存占用很小）。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
from pathlib import Path

# 仓库根由脚本位置反推（skills/voice-sing/scripts/xxx.py → parents[3]）。
# 以前这里写死 F:\qqbot，仓库一搬家音色/ffmpeg/权重全断。
REPO = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
# 2026-12-22：不再写死 imageio-ffmpeg 的版本文件名；顺序同 common.find_ffmpeg / Node 侧。
_FF_DIR = REPO / ".venv-draw" / "Lib" / "site-packages" / "imageio_ffmpeg" / "binaries"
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
ASSETS = REPO / ".models" / "rvc-assets"
TORCH_HOME = REPO / "tmp" / "torch-home"
HF_HOME = REPO / "tmp" / "hf-cache"
DEMUCS_CKPT = TORCH_HOME / "hub" / "checkpoints" / "955717e8-8726e21a.th"


def run(args, log_path, timeout=5400):
    log_path.parent.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    # RVC 的 faiss 索引 + torch 在 Windows 上会 OpenMP 死锁（表现为几十秒的音频跑十几分钟、
    # GPU 30% 空转）；把 OpenMP 线程限到 1 即可，实测 10s 音频 11s 出结果。
    env.setdefault("OMP_NUM_THREADS", "1")
    env.setdefault("MKL_NUM_THREADS", "1")
    env.setdefault("HF_HOME", str(HF_HOME))
    # demucs 的权重默认下到 C:\Users\...\.cache\torch（沙箱不可写 → PermissionError），
    # 指到仓库内目录，权重用 scripts\dl.py 预先下好。
    env.setdefault("TORCH_HOME", str(TORCH_HOME))
    with open(log_path, "ab") as fh:
        fh.write(f"\n\n===== {' '.join(map(str, args))} =====\n".encode("utf-8"))
        fh.flush()
        cp = subprocess.run([str(a) for a in args], stdout=fh, stderr=subprocess.STDOUT,
                            stdin=subprocess.DEVNULL, env=env, timeout=timeout)
    print(f"  -> rc={cp.returncode} (log {log_path})", flush=True)
    return cp.returncode


def to_wav(src: Path, dst: Path, sr=44100, mono=True):
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn",
           "-ar", str(sr)]
    if mono:
        cmd += ["-ac", "1"]
    cmd += ["-c:a", "pcm_s16le", dst]
    subprocess.run([str(c) for c in cmd], check=True, stdin=subprocess.DEVNULL)


# ★ S6 · 2026-12-21：以前和 sing.py 共用固定文件 tmp/sing-probe.log。
#   嵌套调用时（sing.py 起 demo_pipeline.py，两边都要探时长）后手会把前手的日志截断；
#   两个任务并发更乱。改成进程私有文件名，用完即删。
PROBE_LOG = REPO / "tmp" / f"sing-probe-{os.getpid()}.log"


def probe_seconds(path: Path) -> float:
    # 本机执行环境不允许创建管道（CreatePipe → WinError 5），所以 ffmpeg 的 stderr 落到文件再读。
    PROBE_LOG.parent.mkdir(parents=True, exist_ok=True)
    with open(PROBE_LOG, "wb") as fh:
        subprocess.run([str(FFMPEG), "-hide_banner", "-i", str(path)],
                       stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT)
    try:
        text = PROBE_LOG.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return 0.0
    finally:
        try:
            PROBE_LOG.unlink()
        except OSError:
            pass
    for line in text.splitlines():
        if "Duration:" in line:
            hh, mm, ss = line.split("Duration:")[1].split(",")[0].strip().split(":")
            return int(hh) * 3600 + int(mm) * 60 + float(ss)
    return 0.0


def estimate_shift(vocals: Path, target_hz: float, lo: int, hi: int) -> tuple:
    """用 yin 估原曲人声的中位基频，算出「往目标基频靠」需要几个半音。

    RVC 只移调、不搬共振峰，所以升得越多越尖——这里把上限定死，宁可不那么童。
    返回 (半音, 原曲中位 Hz)。
    估不出来/样本太少返回 **(None, 0.0)**：None 是"没把握"，调用方必须回落档位固定值
    并明说（不能当成 0 半音——那是"算出来就该不动"，两回事）。
    """
    try:
        import numpy as np
        import librosa
        y, sr = librosa.load(str(vocals), sr=16000, mono=True, duration=90)
        f0 = librosa.yin(y, fmin=80, fmax=800, sr=sr)
        f0 = f0[np.isfinite(f0) & (f0 > 80) & (f0 < 800)]
        if f0.size < 50:
            # ★ S7：以前这里返回 (0, 0.0)，调用方当成"算出来就是 0 半音"，
            #   于是既不打日志也不留痕 —— 纯噪声/纯伴奏的音频会被静默判成"不用移调"。
            #   样本点太少等于没估准，统一按 (None, 0.0) 报"没把握"。
            print(f"  [auto-pitch] 可用的音高样本只有 {f0.size} 个（<50），当没估准处理")
            return None, 0.0
        med = float(np.median(f0))
        shift = 12.0 * math.log2(target_hz / med)
        return int(max(lo, min(hi, round(shift)))), med
    except Exception as exc:  # noqa: BLE001
        print(f"  [auto-pitch] 估音高失败（{type(exc).__name__}: {exc}），回落固定半音")
        return None, 0.0


def resolve_pitch(vocals: Path, auto_pitch: float, lo: int, hi: int) -> tuple:
    """决定这次换声用几个半音，并说清这个数是**怎么来的**。

    返回 (半音 or None, pitchSource)。pitchSource 取值：
      "auto"     半音是按原曲中位基频算出来的；
      "fallback" 想按原曲算但没估准 —— 调用方回落档位固定值，**并且必须说出来**；
      "fixed"    本来就没开自动音高。

    以前这段逻辑内联在 main() 里，估不准时一行日志都没有，
    听感不对根本查不出是"算歪了"还是"本来就该这么高"。
    """
    if not (auto_pitch and auto_pitch > 0):
        return None, "fixed"
    shift, med_hz = estimate_shift(vocals, auto_pitch, lo, hi)
    if shift is not None:
        print(f"  自动音高：原曲人声中位 {med_hz:.0f}Hz → 目标 {auto_pitch:.0f}Hz"
              f" = {shift:+d} 半音（夹在 {lo:+d}~{hi:+d}）", flush=True)
        return shift, "auto"
    print("  ! 自动音高没估准，这张按档位固定 pitch 处理"
          "（不是按原曲算出来的，听感偏了先怀疑这里）", flush=True)
    return None, "fallback"


def pick_vocal_window(vocals: Path, seconds: int) -> float:
    """挑人声最足的一段：按秒算 RMS，滑窗求和取最大。挑不出来返回 0。

    以前默认从 0 秒切，碰到长前奏整条语音条全是伴奏（2026-12-18 爸爸点名的问题）。
    """
    try:
        import numpy as np
        import librosa
        y, sr = librosa.load(str(vocals), sr=8000, mono=True)
        if y.size == 0:
            return 0.0
        rms = librosa.feature.rms(y=y, frame_length=sr, hop_length=sr)[0]
        frames = len(rms)
        k = min(int(seconds), frames)
        if k <= 0 or frames <= k:
            return 0.0
        sums = np.convolve(rms, np.ones(k, dtype=float), mode="valid")
        return float(int(np.argmax(sums)))
    except Exception as exc:  # noqa: BLE001
        print(f"  [segment] 自动选段失败（{type(exc).__name__}: {exc}），从 0 开始", flush=True)
        return 0.0


def trim_audio(src: Path, dst: Path, start: float, seconds: int) -> bool:
    cmd = [str(FFMPEG), "-y", "-hide_banner", "-loglevel", "error",
           "-ss", f"{start:.3f}", "-i", str(src), "-t", str(seconds),
           "-ar", "44100", "-c:a", "pcm_s16le", str(dst)]
    cp = subprocess.run(cmd, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return cp.returncode == 0 and dst.exists()


def _write_report(args, work, pitches, extra=None):
    """把「实际用到的音高」落盘。sing.py 的 meta.pitch 以前写的是 CLI 传进去的值，
    auto-pitch 改写后 meta 和实际不符（台账骗人），现在以这份为准。"""
    payload = {"ok": bool((extra or {}).get("ok")), "pitches": dict(pitches or {}),
               "workdir": str(work)}
    if extra:
        payload.update(extra)
    dst = Path(args.report) if getattr(args, "report", "") else Path(work) / "pipeline-report.json"
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception as exc:  # noqa: BLE001
        print(f"  [report] 落盘失败: {exc}", flush=True)
    return dst


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--song", required=True)
    ap.add_argument("--voice", action="append", default=[], help="名字=模型.pth[|索引.index]")
    ap.add_argument("--pitch", action="append", default=[], help="名字=半音")
    ap.add_argument("--out-prefix", default=str(REPO / "tmp" / "sing-demo"))
    ap.add_argument("--workdir", default=str(REPO / "tmp" / "sing-demo-work"))
    ap.add_argument("--report", default="", help="把实际用到的音高/人声轨写成 JSON（sing.py 回填 meta）")
    ap.add_argument("--allow-no-demucs", action="store_true",
                    help="拆轨失败时允许退化（整曲当人声）。默认不允许——退化产物是「跟着原唱一起唱」")
    ap.add_argument("--device", default="cuda:0")
    # 2026-11-09 六调：唱歌必须用 harvest。rmvpe 是给说话的，歌声里长音/颤音会八度误判，
    # 出来就是「死鬼索命」那种忽高忽低的怪腔。harvest 对歌声稳得多（慢一点，值得）。
    ap.add_argument("--method", default="harvest", choices=["harvest", "rmvpe", "pm", "crepe"])
    ap.add_argument("--segment", type=int, default=7, help="demucs 分段长度（6GB 卡用 7）")
    ap.add_argument("--skip-demucs", action="store_true")
    # 2026-11-09 五调：固定半音是「一首行、换一首就翻车」的根因——不同歌的人声音域差太多，
    # 同一首歌里原唱可能是童声（本来就高），再升 3 度必然发尖。改成按原曲人声中位基频
    # 自动算：往目标基频靠，并夹在 [lo, hi] 里。
    ap.add_argument("--auto-pitch", type=float, default=0.0,
                    help="自动音高：目标人声基频 Hz（0=关闭，用 --pitch 的固定值）")
    ap.add_argument("--auto-lo", type=int, default=-2, help="自动音高下限（半音）")
    ap.add_argument("--auto-hi", type=int, default=4, help="自动音高上限（半音）")
    ap.add_argument("--max-seconds", type=int, default=0,
                    help="取人声最足的一段 N 秒（0=整首）；避免默认从 0 秒切到长前奏")
    ap.add_argument("--start", type=float, default=0.0,
                    help="显式起点秒；0=自动挑（需配 --max-seconds）")
    # 混音口径：给了就调 mix.py 走参数表（config/mix-profiles.json），不给保持旧的内联滤镜。
    ap.add_argument("--profile", default="", help="混音参数表段名（如 singing）；空=旧的写死混音")
    ap.add_argument("--mix-config", default="", help="参数表路径（默认 <repo>/config/mix-profiles.json）")
    args = ap.parse_args(argv)

    song = Path(args.song)
    work = Path(args.workdir)
    work.mkdir(parents=True, exist_ok=True)
    log = work / "pipeline.log"
    py = sys.executable

    # ---- 1. demucs 拆人声 ----
    stems = work / "htdemucs" / song.stem
    vocals = stems / "vocals.wav"
    inst = stems / "no_vocals.wav"
    if not args.skip_demucs or not vocals.exists():
        print("[1/3] demucs 拆人声 ...", flush=True)
        if not DEMUCS_CKPT.exists():
            print(f"  ! 缺 demucs 权重 {DEMUCS_CKPT}", flush=True)
            print("    下载: python scripts\\dl.py demucs  "
                  "（或 curl -L -o %s https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th）"
                  % DEMUCS_CKPT, flush=True)
        rc = run([py, "-m", "demucs", "-n", "htdemucs", "--two-stems", "vocals",
                  "--segment", str(args.segment), "-o", work, song], log)
        if rc != 0 or not vocals.exists():
            # 静默退化会让 RVC 对着「带伴奏的原曲」换声 → 出来是跟着原唱一起唱，且没伴奏可混。
            # 与其产出这种怪东西，不如明确失败；确实想要退化请显式 --allow-no-demucs。
            if not args.allow_no_demucs:
                print("  demucs 拆轨失败。已拒绝静默退化（产物会变成「跟原唱一起唱」）。", flush=True)
                print(f"  日志 {log}；只想凑一条可用 --allow-no-demucs 显式允许退化。", flush=True)
                _write_report(args, work, {})
                return 3
            print("  demucs 失败，按 --allow-no-demucs 退化为整段当人声（伴奏为空）", flush=True)
            vocals.parent.mkdir(parents=True, exist_ok=True)
            to_wav(song, vocals)
            inst = None
    print(f"  人声: {vocals} ({probe_seconds(vocals):.2f}s)", flush=True)
    if inst and inst.exists():
        print(f"  伴奏: {inst} ({probe_seconds(inst):.2f}s)", flush=True)

    # ---- 1.5 裁段：自动挑人声最足的一段 ----
    seg_start, seg_end = 0.0, 0.0
    if args.max_seconds and args.max_seconds > 0:
        total = probe_seconds(vocals)
        start = args.start if args.start and args.start > 0 else pick_vocal_window(vocals, args.max_seconds)
        if total > 0 and start + args.max_seconds > total:
            start = max(0.0, total - args.max_seconds)
        if start > 0.01 or total > args.max_seconds + 1:
            cut_v = work / "vocals-cut.wav"
            cut_i = work / "inst-cut.wav"
            if trim_audio(vocals, cut_v, start, args.max_seconds):
                # ★ S3 · 2026-12-21 修：以前这里的返回值被丢掉。
                #   伴奏裁失败时 inst 还是**整首**，人声却是裁过的几十秒 —— 混出来直接错位，
                #   而流程一路绿灯报成功（用户只听到"人声和伴奏对不上"的怪东西）。
                #   现在要么两边都切成功，要么两边都不切（宁可长一点也不许错位）。
                inst_ok = True
                if inst and inst.exists():
                    inst_ok = trim_audio(inst, cut_i, start, args.max_seconds)
                if inst_ok:
                    if inst and inst.exists():
                        inst = cut_i
                    vocals = cut_v
                    seg_start, seg_end = start, start + args.max_seconds
                    print(f"  取段 {seg_start:.1f}s~{seg_end:.1f}s（人声最足窗口）", flush=True)
                else:
                    print("  取段失败：伴奏裁不出来，退回不裁段（宁可长也不许人声/伴奏错位）",
                          flush=True)
                    seg_start, seg_end = 0.0, 0.0
            else:
                print("  取段失败：人声裁不出来，保持原曲不裁", flush=True)
                seg_start, seg_end = 0.0, 0.0

    # ---- 2. RVC 换声 ----
    pitches = dict(x.split("=", 1) for x in args.pitch)
    used_pitches = {}
    outs = []
    # ★ S7 · 2026-12-21：音高到底是怎么来的，必须留痕。
    #   抽成 resolve_pitch() 是为了让回归测试能**直接调这一个函数**，
    #   而不是去复制一份调用方逻辑（复制出来的那份改源码就跟不上，等于没测）。
    auto_shift, pitch_source = resolve_pitch(
        vocals, args.auto_pitch, args.auto_lo, args.auto_hi)
    for spec in args.voice:
        name, rest = spec.split("=", 1)
        model, _, index = rest.partition("|")
        dst = work / f"conv-{name}.wav"
        pitch = str(auto_shift) if auto_shift is not None else pitches.get(name, "0")
        try:
            used_pitches[name] = int(pitch)
        except (TypeError, ValueError):
            used_pitches[name] = pitch
        print(f"[2/3] RVC 换声 {name} (pitch={pitch}) ...", flush=True)
        cmd = [py, "-m", "rvc_python", "cli",
               "-i", str(vocals), "-o", str(dst), "-mp", model,
               "-de", args.device, "-me", args.method, "-pi", pitch,
               # 2026-11-09 四调：目标是「童真、纯净清亮、少沙感」。沙感 = 换声颗粒 + 高频嘶声。
               # index_rate 0.75→0.5（index 拉满颗粒最明显）、filter_radius 3→7（多轮中值平滑，
               # 去沙最有效的旋钮）、rms_mix_rate 0.33→0.25（别把音量包络电子化）、protect 0.5→0.33
               # （护住清辅音和气声，咬字才不发糊）。
               "-ir", "0.5", "-fr", "7", "-rmr", "0.25", "-pr", "0.33"]
        if index:
            cmd += ["-ip", index]
        rc = run(cmd, log)
        if rc != 0 or not dst.exists():
            print(f"  {name} 换声失败，见日志 {log}")
            continue
        outs.append((name, dst))
        print(f"  -> {dst} ({probe_seconds(dst):.2f}s)", flush=True)

    # ---- 3. 混音 ----
    # 2026-12-06：口径统一交给 config/mix-profiles.json，混音不再在这函数里写死数字。
    # --profile 给了就走 mix.py 的参数表路径（人声 HPF/deess/压缩 + 伴奏垫底 + ducking +
    # master 限幅）；不给则保持原来的内联滤镜，老调用不受影响。
    mix_cfg = Path(args.mix_config) if args.mix_config else (REPO / "config" / "mix-profiles.json")
    use_profile = bool(args.profile) and mix_cfg.is_file()
    if args.profile and not mix_cfg.is_file():
        print(f"  ! 参数表不存在 {mix_cfg}，回退旧的写死混音", flush=True)
    made = []
    for name, vocal in outs:
        out = Path(f"{args.out_prefix}-{name}.mp3")
        print(f"[3/3] 混音 {name} -> {out}", flush=True)
        if use_profile:
            mix_cmd = [py, str(HERE / "mix.py"),
                       "--vocal", str(vocal), "--out", str(out),
                       "--profile", args.profile, "--mix-config", str(mix_cfg),
                       "--stems-dir", str(work / "mix"),
                       "--json", str(work / "mix-report.json")]
            if inst and inst.exists():
                mix_cmd += ["--instrumental", str(inst)]
            rc = run(mix_cmd, work / "mix.log")
            if rc != 0:
                print(f"  混音失败，见日志 {work / 'mix.log'}", flush=True)
                continue
        else:
            cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", vocal]
            if inst and inst.exists():
                # 伴奏压到 -3dB 给人声让位；人声 mono 上抬成立体声，避免 amix 退化成单声道
                # 2026-11-09 四调：沙感很大一部分是换声残留的高频嘶声，微信语音条采样率
                # 只到 24k（Nyquist 12k），所以干脆 12k 低通掉——反正发出去也存不住，
                # 留着只会变成「沙」。deesser 也加了一档。
                # 2026-11-09 六调：afftdn 强降噪会把残留噪声修成「水声/幽灵感」——用户原话
                # 「像死鬼索命」，就是它干的。降到 nr=3 只削最底的嘶声，把人声留给 RVC 本身的质感。
                cmd += ["-i", inst, "-filter_complex",
                        "[0:a]aformat=channel_layouts=stereo,highpass=f=75,"
                        "afftdn=nr=3:nf=-55,"
                        "deesser=i=0.35:m=0.6:f=0.5,"
                        "equalizer=f=7500:t=q:w=1.2:g=-2,"
                        "lowpass=f=11500:poles=2,"
                        "alimiter=limit=0.92:level=false,volume=0.98[v];"
                        "[1:a]aformat=channel_layouts=stereo,volume=0.4[i];"
                        "[v][i]amix=inputs=2:duration=longest:normalize=0,"
                        "loudnorm=I=-15:TP=-1.5:LRA=11:print_format=none,aresample=44100[out]",
                        "-map", "[out]"]
            else:
                cmd += ["-af", "aformat=channel_layouts=stereo"]
            cmd += ["-ar", "44100", "-b:a", "192k", str(out)]
            mix_err = work / "mix.err"
            with open(mix_err, "wb") as eh:
                cp = subprocess.run([str(c) for c in cmd], stdin=subprocess.DEVNULL,
                                    stdout=eh, stderr=subprocess.STDOUT)
            if cp.returncode != 0:
                print("  混音失败:", mix_err.read_text(encoding="utf-8", errors="replace")[-600:])
                continue
        made.append(out)
        print(f"  成品: {out} ({probe_seconds(out):.2f}s, "
              f"{out.stat().st_size / 1024:.0f}KB)", flush=True)

    print("\n产出:")
    for p in made:
        print(" ", p)
    _write_report(args, work, used_pitches, {
        "ok": bool(made),
        "vocals": str(vocals),
        "inst": str(inst) if inst else "",
        "out": [str(p) for p in made],
        "auto_pitch": args.auto_pitch or 0,
        # S7：音高来源留痕（auto/fallback/fixed）。听感不对时先看这个字段，
        # 不用再靠猜"是算歪了还是本来就这样"。
        "pitchSource": pitch_source,
        "autoShift": auto_shift,
        "segment": [round(seg_start, 2), round(seg_end, 2)] if seg_end else None,
        "method": args.method,
        "mixProfile": args.profile if use_profile else "",
        "mixConfig": str(mix_cfg) if use_profile else "",
        "mixReport": str(work / "mix-report.json") if use_profile else "",
    })
    return 0 if made else 1


if __name__ == "__main__":
    raise SystemExit(main())
