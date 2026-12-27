"""
VoxCPM2 TTS worker — 独立进程跑在 127.0.0.1:8189，由 app.py 懒启动并反向代理。

为什么单独开进程：
  paddleocr(paddle) 和 torch 在 Windows 同进程会 pybind 类型重复注册（见 app.py 的
  _TorchBlocker 注释），所以主服务只保留 paddle，torch/VoxCPM2 全部隔离到这个 worker。
  顺带好处：OOM 只死 worker，不影响 ASR/OCR/LLM；算力管理器直接杀本进程就能腾显存。

端点:
  GET  /health
  GET  /voices
  POST /tts          {text, voice?, speed?, language?, format?, cfg_value?, timesteps?, normalize?}
  POST /tts/clone    {text, ref_audio_path | ref_audio_base64, prompt_text?, speed?, format?, ...}
  POST /unload       卸载模型、释放显存（由算力管理器显式调用）
"""
from __future__ import annotations

import base64
import gc
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import uuid
import threading
import time
from typing import Any, Dict, Optional

import numpy as np

# P1-d（2026-12-21）：不再绑定打包机的盘符，改从本文件位置往上推仓库根。
#   找不到 package.json 说明层数估错了，再退一层（宁可多退，也不要拿到错的路径）。
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.abspath(os.path.join(_HERE, '../..'))
if not os.path.exists(os.path.join(_ROOT, "package.json")):
    _ROOT = os.path.abspath(os.path.join(_HERE, '../../..'))
_ROOT = _ROOT.replace("\\", "/")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.environ.get("LOCALAI_TTS_MODEL", _ROOT + "/" + '.models/VoxCPM2')
HOST = os.environ.get("LOCALAI_TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("LOCALAI_TTS_PORT", "8189"))
# cuda（默认）/ cpu：cpu 时不吃显存，给算力管理器留后路（慢一个数量级）
DEVICE = os.environ.get("LOCALAI_TTS_DEVICE", "cuda")
FFMPEG = os.environ.get("LOCALAI_FFMPEG", _ROOT + "/" + 'bin/ffmpeg/ffmpeg.exe')
TMP_DIR = os.environ.get("LOCALAI_TTS_TMP", _ROOT + "/" + 'tmp/localai_tts')
MAX_TEXT = 2000

# 本地目录加载，禁止往 HuggingFace 发请求（本机直连 HF 不通）
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
# 2026-12-26: librosa 首次导入时 numba 默认把临时缓存文件写进 site-packages/__pycache__；
# 本机由算力面板拉起的 worker 在那里 os.open 一直被拒，tempfile 在 except PermissionError
# 分支反复重试（实测空转 5 分钟仍卡在 librosa→numba 缓存初始化）。改到仓库下可写缓存目录。
os.environ.setdefault("NUMBA_CACHE_DIR", _ROOT + "/tmp/numba_cache")

sys.path.insert(0, BASE_DIR)
from tts_voices import DEFAULT_VOICE, list_voices, voice_prefix  # noqa: E402

from fastapi import FastAPI, HTTPException, Request  # noqa: E402
from fastapi.responses import JSONResponse, Response  # noqa: E402

app = FastAPI(title="LocalAI-TTS", version="1.0")

_load_lock = threading.Lock()
_gen_lock = threading.Lock()
_ready = threading.Event()

_model: Any = None
_model_err: Optional[str] = None
_loading = False
# /unload 时 +1：正在加载的线程发现 epoch 变了就丢弃模型，避免"卸了又自己装回来"
_load_epoch = 0
_load_started: Optional[float] = None
_load_seconds: Optional[float] = None
_warm_seconds: Optional[float] = None
_sample_rate: Optional[int] = None
_vram_base_mb: Optional[float] = None
_vram_load_mb: Optional[float] = None
_last_error: Optional[str] = None

# ---- helpers -------------------------------------------------------------

def _torch():
    import torch
    return torch

def _vram() -> Dict[str, Optional[float]]:
    if _model is None:
        return {"allocated_mb": None, "reserved_mb": None, "peak_mb": None}
    try:
        torch = _torch()
        return {
            "allocated_mb": round(torch.cuda.memory_allocated() / 1024 / 1024, 1),
            "reserved_mb": round(torch.cuda.memory_reserved() / 1024 / 1024, 1),
            "peak_mb": round(torch.cuda.max_memory_allocated() / 1024 / 1024, 1),
        }
    except Exception:  # noqa: BLE001
        return {"allocated_mb": None, "reserved_mb": None, "peak_mb": None}

def _load_model(epoch: int) -> None:
    global _model, _model_err, _loading, _load_seconds, _sample_rate
    global _vram_base_mb, _vram_load_mb, _warm_seconds
    t0 = time.time()
    try:
        print(f"[tts] loading VoxCPM2 from {MODEL_DIR}", flush=True)
        import torch
        from voxcpm import VoxCPM

        if DEVICE.startswith("cuda"):
            torch.cuda.empty_cache()
            _vram_base_mb = round(torch.cuda.memory_allocated() / 1024 / 1024, 1)

        model = VoxCPM.from_pretrained(
            MODEL_DIR,          # 本地目录：不走 hub
            load_denoiser=False,
            optimize=False,     # torch.compile 在 Windows/Turing 上没用且会 import triton
            device=DEVICE,
        )
        if epoch != _load_epoch:
            _model_err = "load cancelled by /unload"
            del model
            gc.collect()
            try:
                torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001
                pass
            print("[tts] load cancelled (before warm)", flush=True)
            return
        _sample_rate = int(model.tts_model.sample_rate)
        # 预热一次，把 CUDA kernel / VAE 解码的首次开销吃掉
        tw = time.time()
        model.generate(text="你好，我是小蓝。", cfg_value=2.0, inference_timesteps=10)
        if DEVICE.startswith("cuda"):
            torch.cuda.synchronize()
        _warm_seconds = round(time.time() - tw, 3)
        if epoch != _load_epoch:
            _model_err = "load cancelled by /unload"
            del model
            gc.collect()
            try:
                torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001
                pass
            print("[tts] load cancelled (after warm)", flush=True)
            return
        _vram_load_mb = round(torch.cuda.memory_allocated() / 1024 / 1024, 1) if DEVICE.startswith("cuda") else None
        _model = model
        _model_err = None
        _load_seconds = round(time.time() - t0, 2)
        print(
            f"[tts] loaded in {_load_seconds}s warm={_warm_seconds}s "
            f"sr={_sample_rate} vram={_vram_load_mb}MB (base {_vram_base_mb}MB)",
            flush=True,
        )
    except Exception as exc:  # noqa: BLE001
        _model = None
        _model_err = f"{type(exc).__name__}: {exc}"
        _last_error = _model_err
        print(f"[tts] load failed: {_model_err}", flush=True)
    finally:
        _loading = False
        _ready.set()

def ensure_loaded(wait: bool = True, timeout: float = 600.0) -> Any:
    """启动后台加载线程（只启一次），需要时等待就绪。"""
    global _loading
    if _model is not None:
        return _model
    with _load_lock:
        if _model is not None:
            return _model
        if not _loading:
            _loading = True
            _load_started = time.time()
            _ready.clear()
            threading.Thread(target=_load_model, args=(_load_epoch,), name="voxcpm-load", daemon=True).start()
    if wait:
        if not _ready.wait(timeout):
            raise RuntimeError(f"VoxCPM2 加载超时（>{timeout:.0f}s）")
        if _model is None:
            raise RuntimeError(_model_err or "VoxCPM2 加载失败")
    return _model

async def _json_body(request: Request) -> Dict[str, Any]:
    raw = await request.body()
    if not raw:
        return {}
    for enc in ("utf-8", "gbk"):
        try:
            return json.loads(raw.decode(enc))
        except (UnicodeDecodeError, ValueError):
            continue
    raise HTTPException(400, "请求体不是合法 JSON(utf-8/gbk 均失败)")

def _tmp(suffix: str) -> str:
    """返回一个不存在的临时文件名（不用 mkstemp: 预创建的空文件会让 ffmpeg 报 EACCES）。"""
    os.makedirs(TMP_DIR, exist_ok=True)
    return os.path.join(TMP_DIR, f"tts_{uuid.uuid4().hex}{suffix}")

def _write_b64(b64: str) -> str:
    if "," in b64[:200] and b64[:200].lstrip().startswith("data:"):
        b64 = b64.split(",", 1)[1]
    data = base64.b64decode(b64)
    if len(data) > 64 * 1024 * 1024:
        raise HTTPException(413, "参考音频过大 (>64MB)")
    p = _tmp(".bin")
    with open(p, "wb") as fh:
        fh.write(data)
    return p

def _ffmpeg(args: list[str]) -> None:
    if not os.path.exists(FFMPEG):
        raise RuntimeError(f"ffmpeg 不存在: {FFMPEG}")
    proc = subprocess.run(
        [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", *args],
        capture_output=True,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace")[-800:]
        raise RuntimeError(f"ffmpeg 失败({proc.returncode}): {err}")

def _prep_reference(src: str) -> str:
    """任意参考音频 -> 16k 单声道 wav（模型内部按 16k 编码）。"""
    if not os.path.exists(src):
        raise HTTPException(400, f"参考音频不存在: {src}")
    out = _tmp(".wav")
    _ffmpeg(["-i", src, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", out])
    if not os.path.exists(out) or os.path.getsize(out) < 1024:
        raise HTTPException(400, "参考音频转换失败或为空")
    return out

def _synth(
    text: str,
    voice: Optional[str],
    speed: float,
    reference: Optional[str] = None,
    prompt_text: Optional[str] = None,
    cfg_value: float = 2.0,
    timesteps: int = 10,
    normalize: bool = False,
    max_len: Optional[int] = None,
    retry_badcase: bool = True,
    seed: Optional[int] = None,
) -> tuple[np.ndarray, int, float]:
    text = (text or "").strip()
    if not text:
        raise HTTPException(400, "缺少 text")
    if len(text) > MAX_TEXT:
        raise HTTPException(413, f"text 过长 ({len(text)} > {MAX_TEXT})")

    model = ensure_loaded(wait=True)
    prefix = "" if reference else voice_prefix(voice)
    full_text = (prefix + text) if prefix else text
    # 2026-12-26: 防止漏 EOS 时一路生成到默认的 4096 token（可达数分钟并触发多次 badcase 重试）。
    # 中文正常约 0.1s/字；给足 2 倍以上余量再封顶，长句也不会被截断。
    if max_len is None:
        max_len = max(128, min(1024, len(text) * 10 + 24))
    else:
        max_len = max(64, min(4096, int(max_len)))

    kwargs: Dict[str, Any] = {
        "text": full_text,
        "cfg_value": float(cfg_value),
        "inference_timesteps": int(timesteps),
        "normalize": bool(normalize),
        "max_len": max_len,
        "retry_badcase": bool(retry_badcase),
    }
    if reference:
        kwargs["reference_wav_path"] = reference
        if prompt_text:
            # 续写式克隆（最像）：参考音频 + 原文一起给
            kwargs["prompt_wav_path"] = reference
            kwargs["prompt_text"] = prompt_text

    with _gen_lock:
        t0 = time.time()
        if seed is None:
            wav = model.generate(**kwargs)
        else:
            # 只在本句生成期间固定噪声，恢复普通语音请求的随机流。
            torch = _torch()
            devices = [torch.cuda.current_device()] if DEVICE.startswith("cuda") else []
            with torch.random.fork_rng(devices=devices):
                torch.random.default_generator.manual_seed(int(seed) % 2**32)
                for index in devices:
                    torch.cuda.default_generators[index].manual_seed(int(seed) % 2**32)
                wav = model.generate(**kwargs)
        elapsed = time.time() - t0

    wav = np.asarray(wav, dtype=np.float32).reshape(-1)
    if not wav.size:
        raise RuntimeError("模型返回空音频")
    np.clip(wav, -1.0, 1.0, out=wav)
    sr = int(_sample_rate or 48000)
    if speed and abs(float(speed) - 1.0) > 1e-3:
        wav = _atempo(wav, sr, float(speed))
    return wav, sr, elapsed

def _atempo(wav: np.ndarray, sr: int, speed: float) -> np.ndarray:
    """用 ffmpeg atempo 变速不变调（模型本身没有 speed 参数）。"""
    import soundfile as sf

    speed = max(0.5, min(2.0, speed))
    src = _tmp(".wav")
    dst = _tmp(".wav")
    try:
        sf.write(src, wav, sr, subtype="PCM_16")
        _ffmpeg(["-i", src, "-filter:a", f"atempo={speed:.4f}", "-c:a", "pcm_s16le", dst])
        out, _ = sf.read(dst, dtype="float32", always_2d=False)
        return np.asarray(out, dtype=np.float32).reshape(-1)
    finally:
        for p in (src, dst):
            try:
                os.remove(p)
            except OSError:
                pass

def _encode(wav: np.ndarray, sr: int, fmt: str) -> tuple[bytes, str]:
    fmt = (fmt or "wav").lower().strip()
    try:
        return _encode_inner(wav, sr, fmt)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, f"音频编码失败({fmt}): {type(exc).__name__}: {exc}")

def _encode_inner(wav: np.ndarray, sr: int, fmt: str) -> tuple[bytes, str]:
    import soundfile as sf

    if fmt in ("wav", "wave", "pcm"):
        buf = io.BytesIO()
        sf.write(buf, wav, sr, format="WAV", subtype="PCM_16")
        return buf.getvalue(), "audio/wav"

    src = _tmp(".wav")
    dst = _tmp("." + fmt)
    try:
        sf.write(src, wav, sr, subtype="PCM_16")
        if fmt == "mp3":
            _ffmpeg(["-i", src, "-c:a", "libmp3lame", "-b:a", "192k", dst])
            mime = "audio/mpeg"
        elif fmt == "ogg":
            _ffmpeg(["-i", src, "-c:a", "libvorbis", "-q:a", "5", dst])
            mime = "audio/ogg"
        elif fmt == "opus":
            _ffmpeg(["-i", src, "-c:a", "libopus", "-b:a", "96k", dst])
            mime = "audio/opus"
        elif fmt == "flac":
            _ffmpeg(["-i", src, "-c:a", "flac", dst])
            mime = "audio/flac"
        else:
            raise HTTPException(400, f"不支持的 format: {fmt}（wav/mp3/ogg/opus/flac）")
        with open(dst, "rb") as fh:
            return fh.read(), mime
    finally:
        for p in (src, dst):
            try:
                os.remove(p)
            except OSError:
                pass

def _audio_response(
    wav: np.ndarray, sr: int, fmt: str, elapsed: float, mode: str, voice: str,
    ref_path: Optional[str] = None,
) -> Response:
    data, mime = _encode(wav, sr, fmt)
    dur = len(wav) / float(sr)
    vram = _vram()
    headers = {
        "X-TTS-Mode": mode,
        "X-TTS-Voice": re.sub(r"[^\x20-\x7e]", "", voice or "")[:80] or "-",
        "X-TTS-Sample-Rate": str(sr),
        "X-TTS-Duration-Ms": str(int(dur * 1000)),
        "X-TTS-Elapsed-Ms": str(int(elapsed * 1000)),
        "X-TTS-Format": fmt,
    }
    if vram["allocated_mb"] is not None:
        headers["X-TTS-Vram-Alloc-Mb"] = str(vram["allocated_mb"])
        headers["X-TTS-Vram-Peak-Mb"] = str(vram["peak_mb"])
    if ref_path:
        headers["X-TTS-Ref"] = os.path.basename(ref_path).encode("ascii", "ignore").decode() or "ref"
    return Response(content=data, media_type=mime, headers=headers)

def _oom_response(exc: Exception) -> Optional[JSONResponse]:
    torch = None
    try:
        torch = _torch()
    except Exception:  # noqa: BLE001
        pass
    msg = f"{type(exc).__name__}: {exc}"
    is_oom = "out of memory" in msg.lower() or type(exc).__name__ == "OutOfMemoryError"
    if not is_oom:
        return None
    detail: Dict[str, Any] = {
        "error": "cuda_oom",
        "detail": msg[:800],
        "hint": "显存不够。本服务不会自动杀别的进程；请让算力管理器先卸载 35B 再重试。",
        "requested_unload_llm": None,
    }
    if torch is not None:
        try:
            free, total = torch.cuda.mem_get_info()
            detail["vram"] = {
                "free_mb": round(free / 1024 / 1024, 1),
                "total_mb": round(total / 1024 / 1024, 1),
                "allocated_mb": round(torch.cuda.memory_allocated() / 1024 / 1024, 1),
            }
        except Exception:  # noqa: BLE001
            pass
    _last_error = detail["detail"]
    return JSONResponse(detail, status_code=507)

# ---- routes --------------------------------------------------------------

@app.get("/health")
def health() -> Dict[str, Any]:
    vram = _vram()
    return {
        "ok": True,
        "running": True,
        "pid": os.getpid(),
        "model_dir": MODEL_DIR,
        "model_exists": os.path.isdir(MODEL_DIR),
        "loaded": _model is not None,
        "loading": _loading,
        "load_seconds": _load_seconds,
        "warm_seconds": _warm_seconds,
        "device": DEVICE,
        "sample_rate": _sample_rate,
        "voices": len(list_voices()["voices"]),
        "default_voice": DEFAULT_VOICE,
        "vram_allocated_mb": vram["allocated_mb"],
        "vram_reserved_mb": vram["reserved_mb"],
        "vram_peak_mb": vram["peak_mb"],
        "vram_base_mb": _vram_base_mb,
        "vram_load_mb": _vram_load_mb,
        "vram_model_delta_mb": (
            round(_vram_load_mb - _vram_base_mb, 1)
            if _vram_load_mb is not None and _vram_base_mb is not None else None
        ),
        "error": _model_err,
        "last_error": _last_error,
    }

@app.get("/voices")
def voices() -> Dict[str, Any]:
    return list_voices()

@app.post("/warm")
def warm() -> Dict[str, Any]:
    """后台开始加载模型，立即返回（主服务 /warm 调它）。"""
    if _model is not None:
        return {"ok": True, "loaded": True}
    ensure_loaded(wait=False)
    return {"ok": True, "loaded": False, "loading": True, "note": "loading in background"}

@app.post("/unload")
def unload() -> Dict[str, Any]:
    global _model, _load_seconds, _warm_seconds, _sample_rate, _vram_load_mb, _load_epoch
    _load_epoch += 1  # 让还在加载的线程丢弃结果
    with _gen_lock:
        if _model is not None:
            _model = None
            _load_seconds = None
            _warm_seconds = None
            _sample_rate = None
            _vram_load_mb = None
    gc.collect()
    if DEVICE.startswith("cuda"):
        try:
            torch = _torch()
            torch.cuda.empty_cache()
            torch.cuda.synchronize()
        except Exception:  # noqa: BLE001
            pass
    _ready.clear()
    return {"ok": True, "loaded": False, "vram": _vram()}

@app.post("/tts")
async def tts(request: Request) -> Response:
    body = await _json_body(request)
    text = body.get("text")
    if not text:
        raise HTTPException(400, "缺少 text")
    fmt = str(body.get("format") or "wav")
    speed = float(body.get("speed") or 1.0)
    voice = str(body.get("voice") or DEFAULT_VOICE)
    try:
        wav, sr, elapsed = _synth(
            str(text),
            voice,
            speed,
            cfg_value=float(body.get("cfg_value") or 2.0),
            timesteps=int(body.get("timesteps") or 10),
            normalize=bool(body.get("normalize")),
            max_len=body.get("max_len"),
            retry_badcase=body.get("retry_badcase") is not False,
            seed=body.get("seed"),
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        oom = _oom_response(exc)
        if oom is not None:
            return oom
        _last_error = f"{type(exc).__name__}: {exc}"
        raise HTTPException(503, f"TTS 失败: {type(exc).__name__}: {exc}")
    resp = _audio_response(wav, sr, fmt, elapsed, "design", voice)
    if body.get("unload_llm"):
        resp.headers["X-TTS-Note"] = "unload_llm-not-executed-use-compute-manager"
    return resp

@app.post("/tts/clone")
async def tts_clone(request: Request) -> Response:
    body = await _json_body(request)
    text = body.get("text")
    if not text:
        raise HTTPException(400, "缺少 text")

    ref_path = body.get("ref_audio_path")
    b64 = body.get("ref_audio_base64")
    temp_files: list[str] = []
    src = None
    if ref_path:
        src = str(ref_path)
    elif b64:
        src = _write_b64(str(b64))
        temp_files.append(src)
    if not src:
        raise HTTPException(400, "需要 ref_audio_path 或 ref_audio_base64")

    fmt = str(body.get("format") or "wav")
    speed = float(body.get("speed") or 1.0)
    try:
        ref = _prep_reference(src)
        temp_files.append(ref)
        prompt_text = body.get("prompt_text")
        wav, sr, elapsed = _synth(
            str(text),
            None,
            speed,
            reference=ref,
            prompt_text=str(prompt_text) if prompt_text else None,
            cfg_value=float(body.get("cfg_value") or 2.0),
            timesteps=int(body.get("timesteps") or 10),
            normalize=bool(body.get("normalize")),
            max_len=body.get("max_len"),
            retry_badcase=body.get("retry_badcase") is not False,
            seed=body.get("seed"),
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        oom = _oom_response(exc)
        if oom is not None:
            return oom
        _last_error = f"{type(exc).__name__}: {exc}"
        raise HTTPException(503, f"克隆失败: {type(exc).__name__}: {exc}")
    finally:
        for p in temp_files:
            try:
                os.remove(p)
            except OSError:
                pass
    response = _audio_response(wav, sr, fmt, elapsed, "clone", "clone", ref_path=src)
    if body.get("seed") is not None:
        response.headers["X-TTS-Seed"] = str(int(body["seed"]) % 2**32)
    return response

if __name__ == "__main__":
    import uvicorn

    print(f"[tts] worker starting on {HOST}:{PORT}, model={MODEL_DIR}", flush=True)
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
