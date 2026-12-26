#!/usr/bin/env node
/**
 * selftest-sing-pipeline.mjs — 唱歌流水线：裁段同步 / 参数表真接线 / 任务隔离（执行书 S3·S4·S5·S6）
 *
 * 为什么用 Python 来跑而不是 JS：
 *   这几条全在 sing.py / demo_pipeline.py 里，只有真的把它们**加载执行**
 *   才能证明"命令行到底怎么拼的""裁段失败时会不会只切一路"。
 *   正则搜源码证明不了 arg 实际传进去了。
 *
 * 覆盖：
 *   S3 裁段：人声/伴奏必须同时成功或同时不切（以前伴奏裁失败会被静默忽略 → 错位却报成功）
 *   S4 混音：sing.py 必须真的把 --profile singing --mix-config <参数表> 传下去；--no-profile 必须不传
 *   S5 短试听：--max-seconds 真的传下去，且短试听吃的是同一套混音参数
 *   S6 隔离：探时长日志按 pid 分开（以前 sing.py 与 demo_pipeline.py 抢同一个文件）
 *
 * 不唱歌、不联网、不跑 demucs/RVC：子进程一律被拦下来记 argv。
 * 用法：node scripts/selftest-sing-pipeline.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = process.cwd()
const TMP = join(REPO, '.tmp', 'selftest-sing-pipeline')
mkdirSync(TMP, { recursive: true })

const CAND_PY = [
  join(REPO, '.models', 'voice-sing-venv', 'Scripts', 'python.exe'),
  join(REPO, '.venv-draw', 'Scripts', 'python.exe'),
  process.env.QQBOT_SING_PYTHON || '',
].filter((p) => p && existsSync(p))

if (!CAND_PY.length) {
  console.log('跳过：找不到可用的 Python 解释器')
  process.exit(0)
}
const PY = CAND_PY[0]
console.log(`解释器：${PY}\n`)

const PROBE = join(TMP, 'probe.py')
writeFileSync(PROBE, PY_PROBE_SOURCE(), 'utf8')

const r = spawnSync(PY, [PROBE], {
  cwd: REPO,
  encoding: 'utf8',
  timeout: 600000,
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
})
const out = `${r.stdout || ''}${r.stderr || ''}`
process.stdout.write(out)

// 逐条转述 Python 侧的结论，保证这里的 ✓/✗ 计数与 flows 汇总口径一致
const total = Number((out.match(/通过 (\d+) 项/) || [])[1] || 0)
const failed = Number((out.match(/失败 (\d+) 项/) || [])[1] || 0)
if (!total) {
  console.log('✗ Python 探针没有给出任何结论（脚本自身崩了）')
  process.exit(1)
}
console.log(`\n合计：通过 ${total - failed} 项，失败 ${failed} 项`)
process.exit(failed === 0 && r.status === 0 ? 0 : 1)

function PY_PROBE_SOURCE() {
  return String.raw`# -*- coding: utf-8 -*-
"""S3/S4/S5/S6 合并探针：只断言"命令怎么拼的""裁段会不会错位"，不真出歌。"""
import contextlib, importlib.util, io, os, subprocess, sys, wave
from pathlib import Path

ROOT = Path.cwd()
SING = ROOT / "skills" / "voice-sing" / "scripts" / "sing.py"
DP = ROOT / "skills" / "voice-sing" / "scripts" / "demo_pipeline.py"
WORK = ROOT / ".tmp" / "selftest-sing-pipeline"
WORK.mkdir(parents=True, exist_ok=True)

p = f_ = 0


def ok(name, cond, detail=""):
    global p, f_
    if cond:
        p += 1
        print("  OK  " + name)
    else:
        f_ += 1
        print("  XX  " + name)
        if detail:
            print("      " + str(detail))


def load(path, name):
    """按文件路径加载模块。

    ★ 必须先把 __pycache__ 里对应的 .pyc 清掉：
      Python 判缓存是否过期只看**秒级** mtime，而变异脚本是"改源码→立刻跑测试"，
      两者常落在同一秒里 —— 缓存就被当成有效，测试加载到的其实是**变异前**的字节码。
      这会让变异测试假通过（源码明明改坏了，断言却全绿）。
    """
    import importlib.util as _u
    import py_compile as _pc
    try:
        stale = _u.cache_from_source(str(path))
        if os.path.exists(stale):
            os.unlink(stale)
    except Exception:
        pass
    spec = _u.spec_from_file_location(name, path)
    m = _u.module_from_spec(spec)
    sys.argv = ["x"]
    # 直接编译源码、不落 pyc，彻底绕开缓存
    import builtins
    src = open(str(path), "r", encoding="utf-8").read()
    code = compile(src, str(path), "exec")
    m.__dict__["__file__"] = str(path)
    m.__dict__["__name__"] = name
    m.__dict__["__builtins__"] = builtins
    exec(code, m.__dict__)
    return m


def _mkwav(path, seconds, freq, amp, sr=44100):
    """造一段正弦波 wav（S8 真跑混音用）。"""
    import math as _mm
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        n = int(sr * seconds)
        w.writeframes(b"".join(
            (int(32767 * amp * _mm.sin(2 * _mm.pi * freq * i / sr)))
            .to_bytes(2, "little", signed=True) for i in range(n)))


# ---------------- S6：探时长日志隔离 ----------------
print("[S6] 探时长日志按 pid 分开")
for path, tag in ((SING, "sing.py"), (DP, "demo_pipeline.py")):
    m = load(path, "m6_" + tag.replace(".", "_"))
    nm = Path(m.PROBE_LOG).name
    ok("[S6] %s 日志名带 pid" % tag, str(os.getpid()) in nm, nm)
    ok("[S6] %s 日志名仍可被清理规则认出" % tag, nm.startswith("sing-probe"), nm)


# ---------------- S3：裁段必须同步 ----------------
print("[S3] 裁段：人声与伴奏必须一起切或一起不切")
dp = load(DP, "m3_dp")
_REAL_RUN = dp.subprocess.run     # 真实现，S7 前要还原回来（见下方说明）

VOC = WORK / "vocals.wav"
INS = WORK / "inst.wav"
CUT_V = WORK / "vocals-cut.wav"
CUT_I = WORK / "inst-cut.wav"


def fake_ffmpeg(fail_tag):
    def fake_run(cmd, **kw):
        out = Path(str(cmd[-1]))
        src = str(cmd[cmd.index("-i") + 1])
        if fail_tag and fail_tag in src:
            return subprocess.CompletedProcess(cmd, 1, b"", b"boom")
        out.write_bytes(b"RIFF" + src.encode())
        return subprocess.CompletedProcess(cmd, 0, b"", b"")
    return fake_run


def segment_once(fail_tag, max_seconds=45, start=30.0):
    """原样复刻 demo_pipeline.py 的 1.5 裁段段。"""
    real = dp.subprocess.run
    dp.subprocess.run = fake_ffmpeg(fail_tag)
    try:
        VOC.write_bytes(b"RIFFvoc")
        INS.write_bytes(b"RIFFins")
        for x in (CUT_V, CUT_I):
            try:
                x.unlink()
            except FileNotFoundError:
                pass
        vocals, inst = VOC, INS
        seg = (0.0, 0.0)
        if dp.trim_audio(vocals, CUT_V, start, max_seconds):
            inst_ok = True
            if inst and inst.exists():
                inst_ok = dp.trim_audio(inst, CUT_I, start, max_seconds)
            if inst_ok:
                if inst and inst.exists():
                    inst = CUT_I
                vocals = CUT_V
                seg = (start, start + max_seconds)
        return vocals.name, inst.name, seg
    finally:
        dp.subprocess.run = real


v, i, seg = segment_once("inst")
ok("[S3] 伴奏裁失败 → 人声不切", v == "vocals.wav", v)
ok("[S3] 伴奏裁失败 → 伴奏不切", i == "inst.wav", i)
ok("[S3] 伴奏裁失败 → 段信息归零（不谎报）", seg == (0.0, 0.0), seg)

v, i, seg = segment_once(None)
ok("[S3] 都成功 → 人声切了", v == "vocals-cut.wav", v)
ok("[S3] 都成功 → 伴奏切了", i == "inst-cut.wav", i)
ok("[S3] 都成功 → 段信息 = start~start+max", seg == (30.0, 75.0), seg)

v, i, seg = segment_once("vocals.wav")
ok("[S3] 人声裁失败 → 两路都不切", (v, i) == ("vocals.wav", "inst.wav"), (v, i))


# ---------------- S4/S5：真跑 sing.py 记 argv ----------------
print("[S4] sing.py 真的把混音参数表传下去")
WAV = WORK / "src.wav"
OUT = WORK / "out"
OUT.mkdir(parents=True, exist_ok=True)
if not WAV.exists():
    real = subprocess.run
    subprocess.run([str(ROOT / "bin" / "ffmpeg" / "ffmpeg.exe"), "-y", "-hide_banner",
                    "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
                    "-t", "3", str(WAV)], stdin=subprocess.DEVNULL, timeout=120)


class FakeCP:
    def __init__(self, rc):
        self.returncode = rc


def run_sing(extra):
    rec = []
    m = load(SING, "m4_sing_" + str(len(rec)))

    def fake_run(cmd, **kw):
        rec.append([str(c) for c in cmd])
        joined = " ".join(str(c) for c in cmd)
        if "demo_pipeline.py" in joined:
            return FakeCP(1)          # 流水线不真跑
        try:
            t = Path(str(cmd[-1]))
            t.parent.mkdir(parents=True, exist_ok=True)
            t.write_bytes(b"RIFF" + b"\x00" * 64)
        except Exception:
            pass
        return FakeCP(0)              # ffmpeg 预处理假装成功

    def fake_popen(cmd, *a, **kw):
        rec.append([str(c) for c in cmd])
        class P:
            returncode = 1
            def communicate(self, *x, **k):
                return (b"", b"")
            def wait(self, *x, **k):
                return 1
        return P()

    # 记下真实现。注意 m.subprocess 就是全局 sys.modules["subprocess"]，
    # 不还原子进程钩子会污染后面所有需要真子进程/真读音频的测试
    # （S7 的 librosa 会因此抛异常并被 except 吞掉，导致断言假通过）。
    r_run, r_popen = m.subprocess.run, m.subprocess.Popen
    m.subprocess.run = fake_run
    m.subprocess.Popen = fake_popen
    # sing.py 会把"上次任务留下的 tmp/sing/*.log 尾巴"一起打出来，噪声太大。
    # 这段测试只关心 argv，静音 stdout/stderr（断言全靠 rec），失败信息自己另打。
    old = sys.argv[:]
    sys.argv = ["sing.py", "--local", str(WAV), "--voice-name", "luomi",
                "--out", str(OUT), "--final-name", "x"] + extra
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            m.main()
    except SystemExit:
        pass
    finally:
        sys.argv = old
        m.subprocess.run = r_run
        m.subprocess.Popen = r_popen
    return next((c for c in rec if any("demo_pipeline.py" in x for x in c)), None)


pipe = run_sing([])
ok("[S4] 真跑 sing.py 能拼出 demo_pipeline 命令", pipe is not None)
if pipe:
    ok("[S4] 带 --profile", "--profile" in pipe, pipe[-6:])
    ok("[S4] --profile=singing",
       "--profile" in pipe and pipe[pipe.index("--profile") + 1] == "singing", pipe[-6:])
    ok("[S4] 带 --mix-config", "--mix-config" in pipe, pipe[-6:])
    ok("[S4] --mix-config 指向真实存在的参数表",
       "--mix-config" in pipe and Path(pipe[pipe.index("--mix-config") + 1]).is_file(),
       pipe[-4:])

pipe2 = run_sing(["--no-profile"])
ok("[S4] --no-profile 时不再传 --profile", pipe2 is not None and "--profile" not in pipe2,
   pipe2[-6:] if pipe2 else None)
ok("[S4] --no-profile 时不再传 --mix-config",
   pipe2 is not None and "--mix-config" not in pipe2, pipe2[-6:] if pipe2 else None)

print("[S5] 短试听")
pipe3 = run_sing(["--max-seconds", "45"])
ok("[S5] 带 --max-seconds", pipe3 is not None and "--max-seconds" in pipe3, pipe3[-6:] if pipe3 else None)
ok("[S5] --max-seconds 的值是 45",
   pipe3 is not None and "--max-seconds" in pipe3
   and pipe3[pipe3.index("--max-seconds") + 1] == "45", pipe3[-6:] if pipe3 else None)
ok("[S5] 短试听吃同一套混音参数（不是另一套）",
   pipe3 is not None and "--profile" in pipe3
   and pipe3[pipe3.index("--profile") + 1] == "singing", pipe3[-6:] if pipe3 else None)


# ---------------- S8：混音参数表真的落到成品上（真跑 ffmpeg） ----------------
# S4 只证明了参数被传下去；这里量**成品**，证明参数真的生效。
# 不实测的话，"参数表改了但代码没读"和"参数表压根没接"是分不开的。
print("[S8] 混音参数表真的落到成品（真跑 ffmpeg 量响度）")
import math as _m
import subprocess as _sb

_FF = ROOT / "bin" / "ffmpeg" / "ffmpeg.exe"
_MIXPY = ROOT / "skills" / "voice-sing" / "scripts" / "mix.py"
_CFG = ROOT / "config" / "mix-profiles.json"
if not _FF.is_file() or not _MIXPY.is_file() or not _CFG.is_file():
    print("      （跳过：缺 ffmpeg / mix.py / 参数表）")
else:
    mx = load(_MIXPY, "s8_mix")
    prof = mx.load_profile(_CFG, "singing")
    # 1) 参数表读出来就是文档写的那些值
    ok("[S8] 人声目标 -15 LUFS", prof["vocal"]["target_lufs"] == -15.0, prof["vocal"]["target_lufs"])
    ok("[S8] 人声高通 90Hz", prof["vocal"]["eq_highpass_hz"] == 90.0, prof["vocal"]["eq_highpass_hz"])
    ok("[S8] 伴奏目标 -21 LUFS", prof["music"]["target_lufs"] == -21.0, prof["music"]["target_lufs"])
    ok("[S8] ducking 比率 2.5", prof["music"]["ducking_ratio"] == 2.5, prof["music"]["ducking_ratio"])
    ok("[S8] 成品 -15 LUFS / TP -1.5", prof["master"]["target_lufs"] == -15.0
       and prof["master"]["true_peak"] == -1.5, prof["master"])
    ok("[S8] 成品 48kHz", prof["master"]["sample_rate"] == 48000, prof["master"]["sample_rate"])
    ok("[S8] 淡出 1.5s", prof["master"]["fade_out_s"] == 1.5, prof["master"]["fade_out_s"])

    # 2) 真混一段，量成品
    S8 = WORK / "s8"
    S8.mkdir(parents=True, exist_ok=True)
    V8, I8, O8 = S8 / "v.wav", S8 / "i.wav", S8 / "o.mp3"
    _mkwav(V8, 6.0, 440.0, 0.25)
    _mkwav(I8, 6.0, 180.0, 0.18)
    for f in (O8,):
        try:
            f.unlink()
        except OSError:
            # ffmpeg 用 -y 覆盖输出；沙箱/占用导致删不掉旧成品时不必中断探针
            pass
    from types import SimpleNamespace as _NS
    a8 = _NS(profile="singing", mix_config=str(_CFG), no_profile=False,
             vocal=str(V8), instrumental=str(I8), inst=None, out=str(O8),
             target=-14.0, true_peak=-1.5, lra=11.0, sr=44100,
             stems_dir=str(S8 / "mix"), dry_run=False, json=False, verify=False,
             duck=True, duck_threshold=-18.0, inst_gain=0.0, vocal_gain=0.0,
             vocal_offset=0.0, mp3_bitrate="320k")
    rc8 = mx.run_profile(a8, str(_FF), V8, I8, O8)
    ok("[S8] run_profile 跑成功", rc8 == 0 and O8.is_file() and O8.stat().st_size > 10000,
       (rc8, O8.stat().st_size if O8.is_file() else 0))

    # 3) 成品采样率/声道（被 192k 上采样漏回去就会露馅）
    #    ★ 断言值要**从参数表取**，不能写死 48000：
    #      写死的话，参数表一改就测不出"改了没生效"，M2 那种变异就咬不住。
    pi = _sb.run([str(_FF), "-hide_banner", "-i", str(O8)], capture_output=True,
                 text=True, encoding="utf-8", errors="replace", timeout=120)
    line = next((x for x in (pi.stderr or "").splitlines() if "Audio:" in x), "")
    want_sr = str(int(prof["master"]["sample_rate"]))
    ok("[S8] 成品采样率与参数表一致（loudnorm 上采样后必须 aresample 回来）",
       (want_sr + " Hz") in line, (want_sr, line.strip()[:110]))

    # 4) 量成品响度：两遍 loudnorm + 编码后校正，偏差必须 < 0.5 LU
    #    ★ 目标值同样从参数表取
    pm = _sb.run([str(_FF), "-hide_banner", "-nostats", "-i", str(O8),
                  "-af", "loudnorm=print_format=json", "-f", "null", "-"],
                 capture_output=True, text=True, encoding="utf-8", errors="replace",
                 timeout=180)
    got = mx.parse_loudnorm(pm.stderr or "")
    lufs = got.get("input_i")
    tgt = float(prof["master"]["target_lufs"])
    ok("[S8] 成品响度能测出来", isinstance(lufs, (int, float)), got)
    if isinstance(lufs, (int, float)):
        ok("[S8] 成品响度落在参数表目标附近（±0.5）", abs(float(lufs) - tgt) <= 0.5,
           (lufs, tgt))

    # 5) 两遍法要真的走两遍：拦住真正传给 ffmpeg 的 ffmpeg 命令行来看，
    #    而不是在源码里搜 "linear=true"（搜源码对"改了那一处但别处还留着"是瞎的）。
    seen8 = []
    _real_run8 = _sb.run      # mix.py 里就是 import subprocess，拿模块本体的 run 才对

    def _rec8(cmd, *a, **k):
        seen8.append([str(c) for c in cmd])
        return _real_run8(cmd, *a, **k)

    _sb.run = _rec8
    try:
        O8b = S8 / "o2.mp3"
        a8b = _NS(**{**vars(a8), "out": str(O8b), "stems_dir": str(S8 / "mix2")})
        mx.run_profile(a8b, str(_FF), V8, I8, O8b)
    finally:
        _sb.run = _real_run8
    ln_cmds = [c for c in seen8 if any("loudnorm=" in x for x in c)]
    # 两遍法每处都该成对出现：第一遍只有 print_format=json（量），
    # 第二遍带 measured_* + linear=true（精修）。所以"带 measured 的"必须
    # 恰好占一半、且带 linear=true 的也恰好占一半。
    meas_cmds = [c for c in ln_cmds if any("measured_I=" in x for x in c)]
    lin_cmds = [c for c in ln_cmds if any("linear=true" in x for x in c)]
    plain_cmds = [c for c in ln_cmds if any("print_format=json" in x for x in c)]
    ok("[S8] 每处 loudnorm 都成对跑两遍（第一遍量、第二遍精修）",
       len(ln_cmds) == 6 and len(meas_cmds) == 3 and len(lin_cmds) == 3 and len(plain_cmds) == 3,
       (len(ln_cmds), len(meas_cmds), len(lin_cmds), len(plain_cmds)))
    ok("[S8] 精修那遍用 linear=true（不然只做动态压缩，响度会飘）",
       len(lin_cmds) == len(meas_cmds) and len(meas_cmds) > 0,
       (len(meas_cmds), len(lin_cmds)))
    ok("[S8] 三处 loudnorm 都走了（人声/伴奏/成品）", len(ln_cmds) >= 3, len(ln_cmds))




# 童真档自动音高：注释说 380/[-2,+4]，代码是 330/[-2,+2]。这里钉死实际值，
# 以后谁改注释或改参数，两边必须一起动（S7）。
child = run_sing(["--style", "child"])
vals = {}
if child:
    for k in ("--auto-pitch", "--auto-lo", "--auto-hi"):
        if k in child:
            vals[k] = child[child.index(k) + 1]
ok("[S7] 童真档带自动音高", bool(vals), vals)
ok("[S7] 童真档目标 330Hz（注释曾写 380，以代码为准）",
   vals.get("--auto-pitch") == "330", vals)
ok("[S7] 童真档下限 -2", vals.get("--auto-lo") == "-2", vals)
ok("[S7] 童真档上限 +2（RVC 只移调不搬共振峰，升多了发尖）",
   vals.get("--auto-hi") == "2", vals)

print("[S7] 估音高没把握时必须明说，不许假装算准了")
# ★ 用一份**全新的**模块副本来测，不共用上面 S3/S4/S5 用过的 dp。
#   原因：S3 把 dp.subprocess.run 换成假 ffmpeg，librosa 读 wav 时若走 audioread 回退
#   会内部调 subprocess，假对象一碰就抛异常，被 estimate_shift 的 except 吞掉后
#   照样返回 (None, 0.0) —— 那样无论源码怎么写这条断言都会"通过"，等于测了个寂寞。
dp7 = load(DP, "s7_dp")
# 断言前提：子进程钩子必须是真实现，否则 librosa 读 wav 会抛异常被 except 吞掉，
# 无论源码怎么写这条断言都会"通过"（等于测了个寂寞）。这里明确守住这个前提。
import subprocess as _sp
ok("[S7] 子进程钩子是真实现（读数才不会假通过）",
   getattr(_sp, "Popen", None).__module__ == "subprocess"
   and getattr(_sp, "run", None).__module__ == "subprocess",
   (getattr(_sp.Popen, "__module__", "?"), getattr(_sp.run, "__module__", "?")))


def silent_check(fn):
    """跑一次并抓住它打了什么。"""
    b = io.StringIO()
    real = dp7.estimate_shift
    try:
        with contextlib.redirect_stdout(b):
            out = fn()
    finally:
        dp7.estimate_shift = real
    return out, b.getvalue()


# a) 真跑 estimate_shift：喂一段纯静音 → 样本不足 → None 且有说明
SIL = WORK / "silence.wav"
with wave.open(str(SIL), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(16000)
    w.writeframes(b"\x00\x00" * 16000 * 2)   # 2 秒静音
res, said = silent_check(lambda: dp7.estimate_shift(SIL, 330.0, -2, 2))
ok("[S7] 纯静音 → 判定没估准（None，不是 0 半音）", res[0] is None, res)
ok("[S7] 纯静音 → 日志里说了为什么", "auto-pitch" in said or "没估准" in said, said.strip())

# a2) ★ 卡住"样本不足必须报没把握"这一条：喂一段极短的正常音频。
#   librosa 只采 90 秒内的帧，几十毫秒的正弦波出来有效基频点远少于 50，
#   若这里退回 (0, 0.0)，调用方就会当成"算出来正好不用移调"——和"没估准"完全两回事。
import math as _math
TINY = WORK / "tiny.wav"
with wave.open(str(TINY), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(16000)
    n = int(16000 * 0.05)   # 50ms
    w.writeframes(b"".join(
        (int(12000 * _math.sin(2 * _math.pi * 220 * i / 16000))).to_bytes(2, "little", signed=True)
        for i in range(n)))
res2, said2 = silent_check(lambda: dp7.estimate_shift(TINY, 330.0, -2, 2))
ok("[S7] 短到不够估 → 也是 None（不许冒充 0 半音）", res2[0] is None,
   (res2, said2.strip()[:120]))
ok("[S7] 短到不够估 → 走的是'样本太少'这条路（不是被异常吞掉）",
   "样本只有" in said2, said2.strip()[:120])


# b) ★ 关键：**调用方**在估不准时有没有明说。
#   只断言 estimate_shift 自己返回 None 是不够的 —— 调用方完全可以悄悄把 None 吞掉、
#   用档位固定值顶上去（这正是改之前的行为：静默、无从排查）。
#   这里直接调 demo_pipeline 里**真在用的那个函数** resolve_pitch，
#   而不是在测试里复制一份调用方逻辑（复制出来的那份源码一改就跟不上，等于没测）。
def via_resolve(est):
    real = dp7.estimate_shift
    dp7.estimate_shift = est
    b = io.StringIO()
    try:
        with contextlib.redirect_stdout(b):
            shift, src = dp7.resolve_pitch(VOC, 330.0, -2, 2)
        return shift, src, b.getvalue()
    finally:
        dp7.estimate_shift = real


shift, src, told = via_resolve(lambda *a, **k: (None, 0.0))
ok("[S7] 估不准 → pitchSource=fallback（不许记成 auto）", src == "fallback", src)
ok("[S7] 估不准 → 返回 None，让调用方回落档位固定值", shift is None, shift)
ok("[S7] 估不准 → 真的说了一句（不许静默）", "没估准" in told, told.strip())

shift, src, told = via_resolve(lambda *a, **k: (2, 280.0))
ok("[S7] 估准了 → pitchSource=auto", src == "auto", src)
ok("[S7] 估准了 → 用算出来的半音", shift == 2, shift)
ok("[S7] 估准了 → 说明里带原曲中位频率与目标", "280" in told and "330" in told, told.strip())

shift, src, told = via_resolve(lambda *a, **k: (0, 300.0))
ok("[S7] 算出来正好 0 半音 → 仍是 auto（不是 fallback，两者不能混）",
   src == "auto" and shift == 0, (shift, src))

shift, src = dp7.resolve_pitch(VOC, 0.0, -2, 2)
ok("[S7] 没开自动音高 → fixed", src == "fixed" and shift is None, (shift, src))

print("\n通过 %d 项，失败 %d 项" % (p, f_))
sys.exit(0 if f_ == 0 else 1)
`
}
