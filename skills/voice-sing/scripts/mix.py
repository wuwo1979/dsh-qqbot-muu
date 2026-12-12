#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""混音落盘：换声后的人声 + 伴奏 → 一条 mp3。

两种用法：

    # 1) 参数表驱动（唱歌链路走这条）：口径全从 config/mix-profiles.json 来
    python scripts/mix.py --vocal conv.wav --instrumental inst.wav --out song.mp3 \
        --profile singing --mix-config F:\\qqbot\\config\\mix-profiles.json

    # 2) 旧默认（不传 --profile，行为与以前完全一致）：单遍 loudnorm 压到 -14 LUFS
    python scripts/mix.py --vocal conv.wav --instrumental inst.wav --out song.mp3

--profile 路径做的事（singing 段）：人声 HPF → deesser → 轻压缩 → loudnorm 到 -15；
伴奏 loudnorm 到 -21；sidechaincompress 用人声做 key 压伴奏；amix 后整体 loudnorm
到 -15 / TP -1.5，再限幅、按参数表采样率（48k）出 mp3。每一级都单独落 wav 并实测，
报告里给 LUFS/TP 和 ducking 实际压了多少 dB。

本机 ffmpeg 7.1 essentials 实测踩到的坑（都已处理）:
  1. loudnorm **必须显式写 print_format=summary/json**，否则这个 build 一声不吭，量不到输入响度。
  2. loudnorm 内部会把音频上采样到 192kHz，所以它后面要再 aresample 回目标采样率。
  3. 人声通常是 mono、伴奏是 stereo，amix 会退化成 mono → 两边都先 aformat=channel_layouts=stereo。
  4. 本机没有 ffprobe，时长只能从 `ffmpeg -i` 的 stderr 里抠 Duration。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import Step, find_ffmpeg, human_size, log, probe_duration, reconfigure_io, run  # noqa: E402

RE_IN_I = re.compile(r"Input Integrated:\s*(-?\d+(?:\.\d+)?)")
RE_IN_TP = re.compile(r"Input True Peak:\s*(-?\d+(?:\.\d+)?)")
RE_OUT_I = re.compile(r"Output Integrated:\s*(-?\d+(?:\.\d+)?)")
RE_JSON = re.compile(r'"input_i"\s*:\s*"?(-?\d+(?:\.\d+)?)"?')
# ebur128 逐帧打印 "I: -120.7 LUFS"，只有最后的 summary 才是整段值 → 取最后一处
RE_EBU_I = re.compile(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS")
RE_EBU_TP = re.compile(r"Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS")
# ebur128 的逐帧行（ffmpeg 7.1 实测格式）：
# t: 0.0999792  TARGET:-23 LUFS    M:-120.7 S:-120.7     I: -70.0 LUFS  LRA: 0.0 LU ...
RE_EBU_FRAME = re.compile(r"t:\s*([\d.]+)\b.*?M:\s*(-?[\d.]+|inf)")

# 参数表里没写、但实现必须定死的东西，集中放这里，报告里会原样带出去。
# 门限取 人声响度-2.5dB：实测在这个门限 + ratio 2.5 下，人声最响那 2 秒伴奏被压 2.5~3dB，
# 正好对上参数表 ducking_ratio=2.5 想表达的「压多少」。门限太低（如 -23dB）会压到 5.5dB，
# 伴奏直接听不见了。
DUCK_HEADROOM_DB = 2.5
DEESS_MAX = 0.6          # deesser 的 m（最大抑制量）固定 0.6，强度只由 i 控制


# ---------------------------------------------------------------- 旧默认 / 参数表

LEGACY_PROFILE = {
    # 老行为：单遍 loudnorm 到 -14，不 EQ、不压缩、不 ducking
    "vocal": {"target_lufs": -14.0, "true_peak": -1.5, "lra": 11.0,
              "eq_highpass_hz": 0.0, "deess": 0.0, "compression": 0.0},
    "music": {"target_lufs": None, "gain_db": 0.0, "ducking_ratio": 0.0,
              "ducking_attack_ms": 20.0, "ducking_release_ms": 400.0},
    "master": {"target_lufs": -14.0, "true_peak": -1.5, "sample_rate": 44100,
               "fade_in_s": 0.0, "fade_out_s": 0.0},
    "voice": {},
}


def _num(d: dict, key: str, default: float) -> float:
    v = d.get(key, default)
    try:
        return float(v)
    except (TypeError, ValueError):
        return float(default)


def load_profile(cfg_path: Path, name: str) -> dict:
    """读参数表里的一段；缺字段用 LEGACY_PROFILE 兜，不静默改口径。"""
    if not cfg_path.is_file():
        raise SystemExit(f"参数表不存在: {cfg_path}")
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"参数表不是合法 JSON: {cfg_path} ({exc})")
    if name not in raw:
        raise SystemExit(f"参数表里没有 `{name}` 段（有: {[k for k in raw if not k.startswith('_')]}）")
    sec = raw[name]
    base = LEGACY_PROFILE
    out = {
        "name": name,
        "voice": dict(sec.get("voice") or {}),
        "vocal": {
            "target_lufs": _num(sec.get("vocal", {}), "target_lufs", base["vocal"]["target_lufs"]),
            "true_peak": _num(sec.get("vocal", {}), "true_peak", base["vocal"]["true_peak"]),
            "lra": _num(sec.get("vocal", {}), "lra", base["vocal"]["lra"]),
            "eq_highpass_hz": _num(sec.get("vocal", {}), "eq_highpass_hz", 0.0),
            "deess": _num(sec.get("vocal", {}), "deess", 0.0),
            "compression": _num(sec.get("vocal", {}), "compression", 0.0),
        },
        "music": {
            "target_lufs": _num(sec.get("music", {}), "target_lufs", -21.0),
            "gain_db": _num(sec.get("music", {}), "gain_db", 0.0),
            "ducking_ratio": _num(sec.get("music", {}), "ducking_ratio", 0.0),
            "ducking_attack_ms": _num(sec.get("music", {}), "ducking_attack_ms", 20.0),
            "ducking_release_ms": _num(sec.get("music", {}), "ducking_release_ms", 400.0),
            # 参数表里显式写「想压多少 dB」；没写才回退常量，别留魔数
            "ducking_depth_db": _num(sec.get("music", {}), "ducking_depth_db", DUCK_HEADROOM_DB),
        },
        "master": {
            "target_lufs": _num(sec.get("master", {}), "target_lufs", base["master"]["target_lufs"]),
            "true_peak": _num(sec.get("master", {}), "true_peak", base["master"]["true_peak"]),
            "sample_rate": int(_num(sec.get("master", {}), "sample_rate", 44100)),
            "fade_in_s": _num(sec.get("master", {}), "fade_in_s", 0.0),
            "fade_out_s": _num(sec.get("master", {}), "fade_out_s", 0.0),
        },
    }
    sr = out["master"]["sample_rate"]
    if sr not in (44100, 48000, 96000):
        raise SystemExit(f"参数表 master.sample_rate={sr} 不支持（用 44100/48000/96000）")
    return out


# ---------------------------------------------------------------- 量测

def parse_loudnorm(stderr: str) -> dict:
    out = {}
    for key, rx in (("input_i", RE_IN_I), ("input_tp", RE_IN_TP),
                    ("output_i", RE_OUT_I), ("input_i", RE_JSON)):
        if key in out:
            continue
        m = rx.search(stderr or "")
        if m:
            out[key] = float(m.group(1))
    return out


def _parse_ln_json(text: str) -> dict:
    """loudnorm print_format=json 的输出块（key 是带引号的字符串）。"""
    keys = ("input_i", "input_tp", "input_lra", "input_thresh",
            "output_i", "output_tp", "output_lra", "output_thresh", "target_offset")
    out = {}
    for k in keys:
        m = re.search(rf'"{k}"\s*:\s*"?(-?[\d.]+|-[iI]nf)"?', text or "")
        if m:
            out[k] = float(m.group(1).lower().replace("-inf", "-inf"))
    return out


def measure(ffmpeg: str, path: Path, start: float | None = None,
            dur: float | None = None) -> dict:
    """用 ebur128 量 integrated loudness / true peak（取最后一个 summary）。"""
    cmd = [ffmpeg, "-hide_banner", "-nostats"]
    if start is not None:
        cmd += ["-ss", f"{start:.3f}"]
    if dur is not None:
        cmd += ["-t", f"{dur:.3f}"]
    cmd += ["-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"]
    cp = run(cmd)
    err = cp.stderr or ""
    i = RE_EBU_I.findall(err)
    tp = RE_EBU_TP.findall(err)
    res = {}
    if i:
        res["i"] = float(i[-1])
    if tp:
        res["tp"] = float(tp[-1])
    return res


def loudest_window(ffmpeg: str, path: Path, seconds: float = 2.0) -> float:
    """在一条 wav 里找能量最高的 `seconds` 窗口（用 ebur128 的逐帧 M 值），返回起点秒。"""
    cp = run([ffmpeg, "-hide_banner", "-nostats", "-i", str(path),
              "-af", "ebur128=peak=true", "-f", "null", "-"])
    frames = []
    for t, m in RE_EBU_FRAME.findall(cp.stderr or ""):
        if "inf" in m:
            continue
        try:
            frames.append((float(t), float(m)))
        except ValueError:
            continue
    if not frames:
        return 0.0
    # 只允许完整落在文件里的窗口：30s 的成品去搜 29.7s+2s 会切出 0.3s，
    # ebur128 连一个 400ms 块都凑不齐，量出来 -70 LUFS（假数据）。
    total = frames[-1][0]
    need = max(2, int(round(seconds * 10)) - 1)
    best_t, best_v = frames[0][0], -1e9
    for t0, _ in frames:
        if t0 + seconds > total + 1e-6:
            continue
        vals = [m for t, m in frames if t0 - 1e-6 <= t < t0 + seconds]
        if len(vals) < need:
            continue
        v = sum(vals) / len(vals)
        if v > best_v:
            best_t, best_v = t0, v
    return best_t


# ---------------------------------------------------------------- ffmpeg 封装

def has_filter(ffmpeg: str, name: str) -> bool:
    cp = run([ffmpeg, "-hide_banner", "-filters"])
    return bool(re.search(rf"\b{re.escape(name)}\b", cp.stdout or ""))


def run_ff(ffmpeg: str, cmd: list, dst: Path, what: str, timeout: float = 1800) -> None:
    cp = run(cmd, timeout=timeout, quiet=False)
    if cp.returncode != 0 or not dst.exists() or dst.stat().st_size == 0:
        raise SystemExit(f"{what} 失败(rc={cp.returncode}):\n{(cp.stderr or '').strip()[-2000:]}")


def loudnorm_2pass(ffmpeg: str, src: Path, dst: Path, *, I: float, TP: float, LRA: float,
                   sr: int, pre: str = "", tag: str = "") -> dict:
    """两遍法 loudnorm：第一遍量 input_*，第二遍用 measured_* + linear=true 精修。

    返回第一遍量到的输入统计（报告里当证据）。
    """
    base = f"loudnorm=I={I:g}:TP={TP:g}:LRA={LRA:g}"
    pre_s = (pre + ",") if pre else ""
    cp = run([ffmpeg, "-hide_banner", "-nostats", "-i", str(src),
              "-af", f"{pre_s}{base}:print_format=json", "-f", "null", "-"])
    st = _parse_ln_json(cp.stderr or "")
    if "input_i" not in st:
        raise SystemExit(f"{tag} loudnorm 第一遍量不到响度:\n{(cp.stderr or '').strip()[-1500:]}")
    meas = (f"measured_I={st['input_i']:g}:"
            f"measured_TP={st.get('input_tp', -1.0):g}:"
            f"measured_LRA={st.get('input_lra', 7.0):g}:"
            f"measured_thresh={st.get('input_thresh', -70.0):g}")
    af = f"{pre_s}{base}:{meas}:offset=0:linear=true:print_format=summary,aresample={sr}"
    run_ff(ffmpeg, [ffmpeg, "-y", "-hide_banner", "-nostats", "-i", str(src),
                    "-af", af, "-ar", str(sr), "-c:a", "pcm_s24le", str(dst)],
           dst, f"{tag} loudnorm 第二遍")
    return st


# ---------------------------------------------------------------- 参数表路径

def build_vocal_chain(v: dict, sr: int, deess_ok: bool, notes: list[str]) -> str:
    chain = ["aformat=channel_layouts=stereo"]
    # deesser 的滤波器系数是按 44.1kHz 调的（ffmpeg 文档明确要求 44.1k），
    # 所以齿音处理留在 44.1k 做，之后才升到成品采样率。
    chain.append("aresample=44100")
    hz = v.get("eq_highpass_hz") or 0.0
    if hz > 0:
        chain.append(f"highpass=f={hz:g}:poles=2")
    de = v.get("deess") or 0.0
    if de > 0:
        if deess_ok:
            chain.append(f"deesser=i={de:g}:m={DEESS_MAX:g}:f=0.5")
        else:
            notes.append("ffmpeg 没有 deesser 过滤器 → 齿音抑制已跳过（其它环节不受影响）")
    comp = v.get("compression") or 0.0
    if comp > 0:
        # acompressor 的 threshold 是**线性幅度**不是 dB：把「强度」映射成
        # 门限 -14~-26dB、ratio 1.5~5.5 的轻压缩。
        thr_db = -(14.0 + 12.0 * comp)
        ratio = 1.5 + 4.0 * comp
        chain.append(f"acompressor=threshold={10 ** (thr_db / 20.0):.6f}:ratio={ratio:.3f}"
                     f":attack=10:release=200:makeup=1:knee=6")
    chain.append(f"aresample={sr}")
    return ",".join(chain)


def duck_filter(ratio: float, attack_ms: float, release_ms: float, thr_db: float) -> str:
    # sidechaincompress 的 threshold 同样是线性幅度。
    return (f"sidechaincompress=threshold={10 ** (thr_db / 20.0):.6f}:ratio={ratio:g}"
            f":attack={attack_ms:g}:release={release_ms:g}:makeup=1:knee=2.88"
            f":detection=rms:mode=downward")


def run_profile(args, ffmpeg: str, vocal: Path, inst: Path | None, out: Path) -> int:
    cfg_path = Path(args.mix_config).expanduser()
    prof = load_profile(cfg_path, args.profile)
    v = prof["vocal"]
    m = prof["music"]
    mst = prof["master"]
    sr = mst["sample_rate"]

    stems = Path(args.stems_dir).expanduser() if args.stems_dir else (out.parent / "work" / "mix")
    stems.mkdir(parents=True, exist_ok=True)

    vdur = probe_duration(vocal)
    idur = probe_duration(inst) if inst else 0.0
    dur = max(vdur, idur) if inst else vdur
    log(f"参数表 : {cfg_path} [{args.profile}]")
    log(f"人声   : {vocal}  {vdur:.2f}s  {human_size(vocal.stat().st_size)}")
    if inst:
        log(f"伴奏   : {inst}  {idur:.2f}s  {human_size(inst.stat().st_size)}")
    log(f"输出   : {out}  master {mst['target_lufs']} LUFS / TP {mst['true_peak']} / {sr}Hz")

    notes: list[str] = []
    deess_ok = has_filter(ffmpeg, "deesser")
    if not deess_ok:
        log("! 本机 ffmpeg 没有 deesser")
    thr_db = None

    st = Step()
    report: dict = {
        "ok": True,
        "mode": "profile",
        "profile": args.profile,
        "mixConfig": str(cfg_path),
        "output": str(out),
        "sampleRate": sr,
        "seconds": round(dur, 2),
        "targets": {"vocal": v["target_lufs"], "music": m["target_lufs"],
                    "master": mst["target_lufs"], "truePeak": mst["true_peak"]},
        "stages": {},
        "notes": notes,
    }

    # ---- 1. 换声后干声（链前）先量一次，报告要对比 ----
    st.begin("measure-vocal-raw")
    raw = measure(ffmpeg, vocal)
    report["stages"]["vocalRaw"] = raw
    st.end(**{"note": f"raw vocal {raw.get('i')} LUFS / TP {raw.get('tp')}"})

    # ---- 2. 人声链 ----
    chain = build_vocal_chain(v, sr, deess_ok, notes)
    if args.vocal_gain:
        chain += f",volume={args.vocal_gain:g}dB"
    if args.vocal_offset > 0:
        ms = int(args.vocal_offset * 1000)
        chain += f",adelay={ms}|{ms}"
    vocal_norm = stems / "vocal-norm.wav"
    st.begin("vocal-chain")
    ln_v = loudnorm_2pass(ffmpeg, vocal, vocal_norm, I=v["target_lufs"], TP=v["true_peak"],
                          LRA=v["lra"], sr=sr, pre=chain, tag="人声")
    mv = measure(ffmpeg, vocal_norm)
    report["stages"]["vocal"] = mv
    report["loudnormIn"] = {"vocal": ln_v}
    st.end(**{"out": str(vocal_norm), "mode": "hpf+deess+comp+loudnorm2pass",
              "note": f"{mv.get('i')} LUFS / TP {mv.get('tp')}"})

    if not inst:
        # 没伴奏：人声直接进 master
        premix_src = vocal_norm
        report["ducking"] = {"applied": False, "reason": "no instrumental"}
    else:
        # ---- 3. 伴奏 loudnorm 到 music.target_lufs ----
        inst_chain = f"aformat=channel_layouts=stereo,aresample={sr}"
        if args.inst_gain:
            inst_chain += f",volume={args.inst_gain:g}dB"
        inst_norm = stems / "inst-norm.wav"
        st.begin("inst-chain")
        ln_i = loudnorm_2pass(ffmpeg, inst, inst_norm, I=m["target_lufs"], TP=mst["true_peak"],
                              LRA=v["lra"], sr=sr, pre=inst_chain, tag="伴奏")
        mi = measure(ffmpeg, inst_norm)
        report["stages"]["inst"] = mi
        report["loudnormIn"]["inst"] = ln_i
        st.end(**{"out": str(inst_norm), "mode": "loudnorm2pass",
                  "note": f"{mi.get('i')} LUFS / TP {mi.get('tp')}"})

        # ---- 4. ducking + premix（一次 ffmpeg 出两个文件）----
        ducked = stems / "inst-ducked.wav"
        premix = stems / "premix.wav"
        ratio = m["ducking_ratio"]
        thr_db = (args.duck_threshold if args.duck_threshold is not None
                  else v["target_lufs"] - m["ducking_depth_db"])
        st.begin("duck+premix")
        if ratio > 0:
            sc = duck_filter(ratio, m["ducking_attack_ms"], m["ducking_release_ms"], thr_db)
            fg = (f"[1:a]asplit=2[vk][vm];"
                  f"[0:a][vk]{sc}[duck];"
                  f"[duck]asplit=2[dm][dout];"
                  f"[vm][dm]amix=inputs=2:duration=longest:normalize=0:"
                  f"dropout_transition=0[pre]")
            # 注意 sidechaincompress 是 [主信号][侧链] 的顺序：伴奏是主，人声是 key
        else:
            fg = (f"[0:a]anull[duck];[duck]asplit=2[dm][dout];"
                  f"[1:a][dm]amix=inputs=2:duration=longest:normalize=0:"
                  f"dropout_transition=0[pre]")
        run_ff(ffmpeg, [ffmpeg, "-y", "-hide_banner", "-nostats",
                        "-i", str(inst_norm), "-i", str(vocal_norm),
                        "-filter_complex", fg, "-map", "[pre]", "-ar", str(sr),
                        "-c:a", "pcm_s24le", str(premix),
                        "-map", "[dout]", "-ar", str(sr), "-c:a", "pcm_s24le", str(ducked)],
               premix, "ducking+premix")
        st.end(**{"out": str(premix), "mode": "sidechaincompress" if ratio > 0 else "plain amix",
                  "note": f"ratio={ratio:g} attack={m['ducking_attack_ms']:g}ms "
                          f"release={m['ducking_release_ms']:g}ms thr={thr_db:.1f}dB"})

        # ---- 5. ducking 实测：找个人声最响的 2 秒，比伴奏压前压后 ----
        st.begin("measure-ducking")
        win = loudest_window(ffmpeg, vocal_norm, 2.0)
        before = measure(ffmpeg, inst_norm, start=win, dur=2.0)
        after = measure(ffmpeg, ducked, start=win, dur=2.0)
        got = None
        if "i" in before and "i" in after:
            got = round(before["i"] - after["i"], 2)
        report["ducking"] = {
            "applied": ratio > 0, "ratio": ratio,
            "attackMs": m["ducking_attack_ms"], "releaseMs": m["ducking_release_ms"],
            "thresholdDb": round(thr_db, 2),
            "window": {"start": round(win, 2), "seconds": 2.0},
            "instLufs": before.get("i"), "duckedLufs": after.get("i"),
            "duckedByDb": got,
        }
        report["stages"]["instDucked"] = {**after, "note": "2s 窗口内（人声最响处）实测"}
        report["stages"]["instDuckedFull"] = measure(ffmpeg, ducked)
        st.end(**{"note": f"窗口 {win:.2f}s+2s: 伴奏 {before.get('i')} → {after.get('i')} LUFS"
                          f" = 压低 {got} dB"})
        premix_src = premix

    # ---- 6. master：loudnorm 到 master.target_lufs ----
    master_wav = stems / "master.wav"
    st.begin("master")
    pre_master = measure(ffmpeg, premix_src)
    report["stages"]["premix"] = pre_master
    ln_m = loudnorm_2pass(ffmpeg, premix_src, master_wav, I=mst["target_lufs"],
                          TP=mst["true_peak"], LRA=v["lra"], sr=sr, tag="master")
    report["loudnormIn"]["master"] = ln_m
    st.end(**{"out": str(master_wav), "mode": "loudnorm2pass",
              "note": f"premix {pre_master.get('i')} LUFS → master"})

    # ---- 7. fade + 限幅 + 出 mp3 ----
    lim = 10 ** (mst["true_peak"] / 20.0)
    st.begin("encode")
    tmp_out = out.with_suffix(".tmp.mp3")

    def encode_to(dst: Path, g: float) -> None:
        af = []
        if mst["fade_in_s"] > 0:
            af.append(f"afade=t=in:st=0:d={mst['fade_in_s']:g}")
        if mst["fade_out_s"] > 0:
            st_at = max(0.0, dur - mst["fade_out_s"])
            af.append(f"afade=t=out:st={st_at:.3f}:d={mst['fade_out_s']:g}")
        if g:
            af.append(f"volume={g:g}dB")
        af.append(f"alimiter=limit={lim:.6f}:level=false")
        run_ff(ffmpeg, [ffmpeg, "-y", "-hide_banner", "-nostats", "-i", str(master_wav),
                        "-af", ",".join(af), "-ar", str(sr), "-ac", "2",
                        "-c:a", "libmp3lame", "-b:a", args.mp3_bitrate, str(dst)],
               dst, "master 编码")

    # 量完再校正：loudnorm 两遍法已经很准，但 mp3 编码 + fade 还会飘零点几 dB，
    # 用纯增益补平（最多两轮），顺手把 TP 夹在限幅线下面。
    gain = 0.0
    encode_to(tmp_out, 0.0)
    cur = tmp_out
    for i in range(2):
        mf = measure(ffmpeg, cur)
        diff = mst["target_lufs"] - mf.get("i", mst["target_lufs"])
        if abs(diff) <= 0.15:
            break
        step = diff
        if "tp" in mf:
            step = min(step, mst["true_peak"] - mf["tp"])
        gain = round(gain + step, 2)
        log(f"  校正 #{i + 1}: 实测 {mf.get('i')} LUFS，增益 {gain:+g} dB")
        nxt = out if gain != 0 else tmp_out
        encode_to(nxt, gain)
        cur = nxt
    if cur != out:
        cur.replace(out)
    if tmp_out.exists() and tmp_out != out:
        try:
            tmp_out.unlink()
        except OSError:
            pass
    mf = measure(ffmpeg, out)
    st.end(**{"out": str(out), "bytes": out.stat().st_size,
              "note": f"final {mf.get('i')} LUFS / TP {mf.get('tp')}"})

    report["stages"]["final"] = mf
    report["gainTrimDb"] = gain
    report["seconds"] = round(probe_duration(out), 2)
    report["bytes"] = out.stat().st_size
    report["chain"] = {
        "vocal": chain,
        "deesser": bool(v.get("deess")) and deess_ok,
        "deessNote": "" if (not v.get("deess") or deess_ok) else "本机 ffmpeg 无 deesser，已跳过",
        "compression": v.get("compression"),
        "loudnorm": "two-pass (linear=true)",
        "musicLoudnorm": "two-pass (linear=true)",
        "ducking": (f"sidechaincompress ratio={m['ducking_ratio']:g} "
                    f"attack={m['ducking_attack_ms']:g}ms release={m['ducking_release_ms']:g}ms "
                    f"threshold={thr_db:.1f}dB(rms)")
                   if (m["ducking_ratio"] > 0 and thr_db is not None) else "off",
        "limiter": f"alimiter limit={lim:.4f} (={mst['true_peak']} dBFS)",
    }
    report["steps"] = st.records

    if args.json:
        Path(args.json).write_text(json.dumps(report, ensure_ascii=False, indent=2),
                                   encoding="utf-8")

    log("")
    log(f"完成 : {out}  ({human_size(out.stat().st_size)}, {report['seconds']:.2f}s, {sr}Hz)")
    log(f"人声 : 干声 {raw.get('i')} LUFS → 处理后 {mv.get('i')} LUFS / TP {mv.get('tp')}")
    if inst:
        log(f"伴奏 : {mi.get('i')} LUFS → ducking 后 {report['stages']['instDucked'].get('i')} LUFS"
            f"（压低 {report['ducking'].get('duckedByDb')} dB）")
    log(f"成品 : {mf.get('i')} LUFS / TP {mf.get('tp')} dBFS")
    for n in notes:
        log(f"注   : {n}")
    return 0


# ---------------------------------------------------------------- 旧默认路径

def run_legacy(args, ffmpeg: str, vocal: Path, inst: Path | None, out: Path) -> int:
    vdur = probe_duration(vocal)
    idur = probe_duration(inst) if inst else 0.0
    log(f"人声 : {vocal}  {vdur:.2f}s  {human_size(vocal.stat().st_size)}")
    if inst:
        log(f"伴奏 : {inst}  {idur:.2f}s  {human_size(inst.stat().st_size)}")
    log(f"输出 : {out}  目标 {args.target} LUFS / TP {args.true_peak} dBTP")
    if inst and abs(vdur - idur) > 2.0:
        log(f"! 人声和伴奏时长差 {abs(vdur - idur):.2f}s，混音按最长走；要用 --vocal-offset 手动对齐")

    # ---- 滤镜图 ----
    norm = (f"loudnorm=I={args.target}:TP={args.true_peak}:LRA={args.lra}:print_format=summary,"
            f"aresample=44100")
    parts: list[str] = []
    vf = "[0:a]aresample=44100,aformat=channel_layouts=stereo"
    if args.vocal_gain:
        vf += f",volume={args.vocal_gain}dB"
    if args.vocal_offset > 0:
        ms = int(args.vocal_offset * 1000)
        vf += f",adelay={ms}|{ms}"
    parts.append(f"{vf}[v]")

    if inst:
        inf = "[1:a]aresample=44100,aformat=channel_layouts=stereo"
        if args.inst_gain:
            inf += f",volume={args.inst_gain}dB"
        if args.duck > 0:
            parts.append(f"{inf}[i0]")
            parts.append("[v]asplit=2[vm][vmain]")
            parts.append(f"[i0][vm]sidechaincompress=threshold=0.05:ratio=6:attack=20:release=400[idu]")
            parts.append(f"[vmain][idu]amix=inputs=2:duration=longest:normalize=0:dropout_transition=0,{norm}[out]")
        else:
            parts.append(f"{inf}[i]")
            parts.append(f"[v][i]amix=inputs=2:duration=longest:normalize=0:dropout_transition=0,{norm}[out]")
    else:
        parts.append(f"[v]{norm}[out]")
    filtergraph = ";".join(parts)
    log("滤镜 : " + filtergraph)

    cmd = [ffmpeg, "-y", "-hide_banner", "-i", str(vocal)]
    if inst:
        cmd += ["-i", str(inst)]
    cmd += ["-filter_complex", filtergraph, "-map", "[out]",
            "-c:a", "libmp3lame", "-b:a", args.mp3_bitrate, "-ar", "44100", "-ac", "2", str(out)]

    if args.dry_run:
        log("[dry-run] 不执行")
        return 0

    st = Step()
    st.begin("mix")
    cp = run(cmd, timeout=1800, quiet=False)
    if cp.returncode != 0:
        raise SystemExit(f"混音失败(rc={cp.returncode}):\n{(cp.stderr or '').strip()[-2000:]}")
    ln = parse_loudnorm(cp.stderr or "")
    st.end(**{"out": str(out), "bytes": out.stat().st_size,
              "mode": "amix+loudnorm" if inst else "loudnorm",
              "note": f"{human_size(out.stat().st_size)}"})

    measured = {}
    if args.verify:
        st.begin("verify")
        measured = measure(ffmpeg, out)
        st.end(**{"note": f"实测 integrated={measured.get('i')} LUFS  true_peak={measured.get('tp')} dBFS"})

    log("")
    log(f"完成 : {out}  ({human_size(out.stat().st_size)}, {probe_duration(out):.2f}s)")
    log(f"响度 : 混音前 {ln.get('input_i', '?')} LUFS / {ln.get('input_tp', '?')} dBTP"
        f" → loudnorm 报 {ln.get('output_i', '?')} LUFS"
        f" → ebur128 实测 {measured.get('i', '?')} LUFS")
    if args.json:
        st.dump(args.json)
    return 0


# ---------------------------------------------------------------- 入口

def main(argv: list[str] | None = None) -> int:
    reconfigure_io()
    ap = argparse.ArgumentParser(description="人声+伴奏 混回 mp3（可用 --profile 读参数表）")
    ap.add_argument("--vocal", required=True, help="换声后的人声 wav/mp3")
    ap.add_argument("--instrumental", default=None, help="伴奏；不给就只做人声归一化")
    ap.add_argument("--out", required=True, help="输出 .mp3（后缀会自动补）")
    # 参数表
    ap.add_argument("--profile", default="", help="参数表里的段名（如 singing）；不给=旧默认")
    ap.add_argument("--mix-config", default="", help="参数表路径（默认 <repo>/config/mix-profiles.json）")
    ap.add_argument("--stems-dir", default="", help="各级中间 wav 落哪（默认 <out>/../work/mix）")
    ap.add_argument("--duck-threshold", type=float, default=None,
                    help="覆盖 ducking 门限 dB（默认 人声目标 -8dB）")
    # 旧默认参数
    ap.add_argument("--target", type=float, default=-14.0, help="旧默认：目标 integrated LUFS")
    ap.add_argument("--true-peak", type=float, default=-1.5, help="旧默认：真峰值上限 dBTP")
    ap.add_argument("--lra", type=float, default=11.0, help="旧默认：LRA")
    ap.add_argument("--vocal-gain", type=float, default=0.0, help="人声额外增益 dB")
    ap.add_argument("--inst-gain", type=float, default=0.0, help="伴奏额外增益 dB")
    ap.add_argument("--vocal-offset", type=float, default=0.0, help="人声整体延迟秒（对齐用）")
    ap.add_argument("--duck", type=float, default=0.0,
                    help="旧默认：>0 时伴奏闪避（sidechaincompress ratio=6），建议 4")
    ap.add_argument("--mp3-bitrate", default="192k")
    ap.add_argument("--no-verify", dest="verify", action="store_false", default=True,
                    help="跳过混音后再量一次的 ebur128（旧默认路径）")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", default=None, help="报告落盘（参数表路径=完整量测；旧路径=Step 记录）")
    args = ap.parse_args(argv)

    ffmpeg = find_ffmpeg()
    vocal = Path(args.vocal).expanduser()
    if not vocal.is_file():
        raise SystemExit(f"人声不存在: {vocal}")
    inst = Path(args.instrumental).expanduser() if args.instrumental else None
    if inst and not inst.is_file():
        raise SystemExit(f"伴奏不存在: {inst}")
    out = Path(args.out).expanduser()
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.suffix.lower() != ".mp3":
        out = out.with_suffix(".mp3")

    if args.profile:
        if not args.mix_config:
            args.mix_config = str(Path(__file__).resolve().parents[3] / "config" / "mix-profiles.json")
        if args.dry_run:
            log(f"[dry-run] 会用参数表 {args.mix_config} 的 `{args.profile}` 段混 {vocal} → {out}")
            return 0
        return run_profile(args, ffmpeg, vocal, inst, out)
    return run_legacy(args, ffmpeg, vocal, inst, out)


if __name__ == "__main__":
    raise SystemExit(main())
