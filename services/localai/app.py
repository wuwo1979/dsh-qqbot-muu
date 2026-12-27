"""
LocalAI — 本地算力服务层（不绑定安装盘，模型/工具路径见 qqbot_paths.env_or）
FastAPI + uvicorn, 127.0.0.1:8188

端点:
  GET  /health                 各组件就绪状态
  POST /asr                    音频文件(multipart: file) 或 {"path": "..."} -> {text, lang, duration}
  POST /ocr                    图片 {"path": "..."} 或 {"image_base64": "..."} -> {lines:[{text, box, score}]}
  POST /llm                    {"prompt","model","max_tokens"} -> {text, tok_per_s}
  POST /embed                  {"texts":[...]} -> {embeddings:[[...]], dim}
  POST /warm                   预热 ASR/OCR(可选, 服务启动后调一次可消除首请求冷启动)

设计: 模型懒加载 + 进程内全局单例 + 线程锁, 避免每次请求重载。
"""
from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response

# P1-d（2026-12-21）：模型/工具路径不再写死 F 盘，统一从仓库根推（见 services/qqbot_paths.py）
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from qqbot_paths import env_or  # noqa: E402

# ---- 配置 ----------------------------------------------------------------
HOST = "127.0.0.1"
PORT = 8188
OLLAMA = os.environ.get("LOCALAI_OLLAMA", "http://127.0.0.1:11434")
WHISPER_SIZE = os.environ.get("LOCALAI_WHISPER", "small")
WHISPER_DIR = env_or("LOCALAI_WHISPER_DIR", ".models", "faster-whisper")
WHISPER_DEVICE = os.environ.get("LOCALAI_WHISPER_DEVICE", "cuda")
WHISPER_COMPUTE = os.environ.get("LOCALAI_WHISPER_COMPUTE", "float16")
# 加这句 initial_prompt 能让中文输出简体（不加会输出繁体）
WHISPER_PROMPT = os.environ.get("LOCALAI_ASR_PROMPT", "以下是普通话的句子，请使用简体中文输出。")
EMBED_MODEL = os.environ.get("LOCALAI_EMBED_MODEL", "nomic-embed-text")
DEFAULT_LLM = os.environ.get("LOCALAI_LLM", "qwen2.5:7b")
# Strata 本地引擎（OpenAI 兼容）。默认不开，/llm 传 backend="strata" 才走它。
STRATA = os.environ.get("LOCALAI_STRATA", "http://127.0.0.1:8080").rstrip("/")
STRATA_MODEL = os.environ.get("LOCALAI_STRATA_MODEL", "qwen3.6-35b-a3b-ud-q4_k_xl")
FFMPEG = env_or("LOCALAI_FFMPEG", "bin", "ffmpeg", "ffmpeg.exe")
MAX_UPLOAD = 64 * 1024 * 1024

# ---- TTS (VoxCPM2): 独立 worker 进程 127.0.0.1:8189 ----------------------
# paddle 与 torch 在 Windows 同进程会互杀(见 get_ocr 的 _TorchBlocker)，所以 TTS 单独跑。
# 主进程只做 HTTP 反向代理，绝不 import torch。
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TTS_HOST = "127.0.0.1"
TTS_PORT = int(os.environ.get("LOCALAI_TTS_PORT", "8189"))
TTS_MODEL_DIR = env_or("LOCALAI_TTS_MODEL", ".models", "VoxCPM2")
TTS_WORKER = os.path.join(BASE_DIR, "tts_worker.py")
TTS_LOG = env_or("LOCALAI_TTS_LOG", "logs", "localai_tts.log")
TTS_BASE = f"http://{TTS_HOST}:{TTS_PORT}"
TTS_START_TIMEOUT = float(os.environ.get("LOCALAI_TTS_START_TIMEOUT", "120"))

# ---- ASR / OCR 新后端(按需拉起 worker, 失败自动回退老实现) -----------------
# ASR_BACKEND=qwen3asr : Qwen3-ASR-0.6B, 跑在 8192 的 asr_worker.py(torch 必须隔离进程)
# ASR_BACKEND=whisper : 老实现 faster-whisper small(ctranslate2, 主进程)
# OCR_BACKEND=ppocrv6  : PP-OCRv6 Small, 跑在 8193 的 ocr_worker.py(独立 venv, paddle 3.x)
# OCR_BACKEND=paddle   : 老实现 PP-OCRv4 mobile(paddle 2.x, 主进程 CPU)
# 两个新后端都是懒加载 + 空闲自动卸载(见 worker 里的 *_IDLE_SECONDS), 不常驻吃显存。
ASR_BACKEND = os.environ.get("LOCALAI_ASR_BACKEND", "qwen3asr").strip().lower()
OCR_BACKEND = os.environ.get("LOCALAI_OCR_BACKEND", "ppocrv6").strip().lower()
ASR_WORKER_PORT = int(os.environ.get("LOCALAI_ASR_WORKER_PORT", "8192"))
OCR_WORKER_PORT = int(os.environ.get("LOCALAI_OCR_WORKER_PORT", "8193"))
ASR_WORKER = os.path.join(BASE_DIR, "asr_worker.py")
OCR_WORKER = os.path.join(BASE_DIR, "ocr_worker.py")
ASR_WORKER_PY = os.environ.get("LOCALAI_ASR_WORKER_PY", sys.executable)
OCR_WORKER_PY = os.environ.get(
    "LOCALAI_OCR_WORKER_PY",
    os.path.join(BASE_DIR, ".venv-ocr6", "Scripts", "python.exe"))
QWEN_ASR_DIR = env_or("LOCALAI_QWEN_ASR_DIR", ".models", "Qwen3-ASR-0.6B")
PPOCRV6_DET_DIR = env_or("LOCALAI_PPOCRV6_DET_DIR", ".models", "PP-OCRv6_small_det")
PPOCRV6_REC_DIR = env_or("LOCALAI_PPOCRV6_REC_DIR", ".models", "PP-OCRv6_small_rec")
ASR_LOG = env_or("LOCALAI_ASR_LOG", "logs", "localai_asr.log")
OCR_LOG = env_or("LOCALAI_OCR_LOG", "logs", "localai_ocr.log")
WORKER_START_TIMEOUT = float(os.environ.get("LOCALAI_WORKER_START_TIMEOUT", "90"))

_TTS_FWD_HEADERS = {
    "x-tts-mode", "x-tts-voice", "x-tts-sample-rate", "x-tts-duration-ms",
    "x-tts-elapsed-ms", "x-tts-format", "x-tts-vram-alloc-mb", "x-tts-vram-peak-mb",
    "x-tts-note", "x-tts-ref", "x-tts-seed",
}

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

app = FastAPI(title="LocalAI", version="1.0")

# ---- 全局单例 ------------------------------------------------------------
_lock = threading.Lock()
_asr: Any = None
_asr_err: Optional[str] = None
_ocr: Any = None
_ocr_backend: Optional[str] = None
_ocr_err: Optional[str] = None

_client: Optional[httpx.Client] = None


def http_client() -> httpx.Client:
    global _client
    if _client is None:
        _client = httpx.Client(timeout=httpx.Timeout(300.0, connect=5.0))
    return _client


# ---- TTS worker 管理 -----------------------------------------------------
_tts_proc: Optional[subprocess.Popen] = None
_tts_start_lock = threading.Lock()


def _tts_health(timeout: float = 1.0) -> Optional[Dict[str, Any]]:
    """worker 活着就返回它的 /health，否则 None（不抛异常、不拖慢主服务）。"""
    try:
        r = httpx.get(f"{TTS_BASE}/health", timeout=httpx.Timeout(timeout, connect=0.5))
        if r.status_code == 200:
            return r.json()
    except Exception:  # noqa: BLE001
        return None
    return None


def ensure_tts_worker(wait: Optional[float] = None) -> Dict[str, Any]:
    """确保 8189 的 TTS worker 在跑，返回它的 /health。起不来抛 RuntimeError。"""
    global _tts_proc
    wait = TTS_START_TIMEOUT if wait is None else wait
    h = _tts_health(1.0)
    if h is not None:
        return h
    with _tts_start_lock:
        h = _tts_health(1.0)
        if h is not None:
            return h
        if _tts_proc is None or _tts_proc.poll() is not None:
            if not os.path.exists(TTS_WORKER):
                raise RuntimeError(f"找不到 {TTS_WORKER}")
            os.makedirs(os.path.dirname(TTS_LOG), exist_ok=True)
            logfh = open(TTS_LOG, "ab", buffering=0)  # noqa: SIM115 (交给子进程持有)
            env = os.environ.copy()
            env.setdefault("LOCALAI_TTS_MODEL", TTS_MODEL_DIR)
            env.setdefault("LOCALAI_TTS_PORT", str(TTS_PORT))
            env.setdefault("LOCALAI_FFMPEG", FFMPEG)
            creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
            _tts_proc = subprocess.Popen(
                [sys.executable, TTS_WORKER],
                cwd=BASE_DIR,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=logfh,
                stderr=logfh,
                creationflags=creationflags,
            )
            print(f"[tts] worker spawned pid={_tts_proc.pid} -> {TTS_BASE}", flush=True)
        t0 = time.time()
        while time.time() - t0 < wait:
            h = _tts_health(1.0)
            if h is not None:
                return h
            if _tts_proc is not None and _tts_proc.poll() is not None:
                raise RuntimeError(
                    f"TTS worker 启动即退出(code={_tts_proc.returncode})，日志见 {TTS_LOG}")
            time.sleep(0.5)
    raise RuntimeError(f"TTS worker 未在 {wait:.0f}s 内就绪，日志见 {TTS_LOG}")


def _tts_proxy(path: str, body: bytes, timeout: float = 900.0) -> Response:
    """把请求原样转给 worker，音频/JSON 与 X-TTS-* 头原样带回。"""
    ensure_tts_worker()
    try:
        r = httpx.post(
            f"{TTS_BASE}{path}",
            content=body,
            headers={"content-type": "application/json"},
            timeout=httpx.Timeout(timeout, connect=10.0),
        )
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, f"TTS worker 不可达: {type(exc).__name__}: {exc}")
    fwd = {k: v for k, v in r.headers.items() if k.lower() in _TTS_FWD_HEADERS}
    ctype = (r.headers.get("content-type") or "application/json").split(";")[0].strip()
    return Response(content=r.content, status_code=r.status_code,
                    media_type=ctype, headers=fwd)


def _tts_status() -> Dict[str, Any]:
    h = _tts_health(0.8)
    if h is None:
        return {
            "running": False, "loaded": False, "port": TTS_PORT,
            "model_dir": TTS_MODEL_DIR,
            "pid": _tts_proc.pid if _tts_proc is not None else None,
        }
    return {
        "running": True,
        "port": TTS_PORT,
        "pid": h.get("pid"),
        "loaded": h.get("loaded"),
        "loading": h.get("loading"),
        "model_dir": h.get("model_dir"),
        "sample_rate": h.get("sample_rate"),
        "load_seconds": h.get("load_seconds"),
        "warm_seconds": h.get("warm_seconds"),
        "vram_allocated_mb": h.get("vram_allocated_mb"),
        "vram_peak_mb": h.get("vram_peak_mb"),
        "vram_model_delta_mb": h.get("vram_model_delta_mb"),
        "error": h.get("error"),
    }


# ---- ASR/OCR worker 管理(和 tts_worker 同一套路: 子进程 + HTTP) ----------
class _SideWorker:
    """按需要拉起的 worker 子进程: 探活 / 启动 / JSON 调用 / 卸载 / 状态。

    为什么必须隔进程:
      1) torch(ASR) 与 paddle(OCR) 在 Windows 同进程会互杀(WinError 127 /
         _gpuDeviceProperties already registered), _TorchBlocker 只挡 import,
         挡不住已加载的 .pyd;
      2) PP-OCRv6 需要 paddle 3.x, 而主进程用的 ai25 里是 paddle 2.6.2(还被 TTS 脚本共用),
         只能塞进独立 venv。
    """

    def __init__(self, name: str, port: int, script: str, python: str, log: str,
                 env_extra: Optional[Dict[str, str]] = None) -> None:
        self.name = name
        self.port = port
        self.script = script
        self.python = python
        self.log = log
        self.env_extra = env_extra or {}
        self.proc: Optional[subprocess.Popen] = None
        self._start_lock = threading.Lock()
        self.base = f"http://127.0.0.1:{port}"

    def health(self, timeout: float = 1.0) -> Optional[Dict[str, Any]]:
        try:
            r = httpx.get(f"{self.base}/health", timeout=httpx.Timeout(timeout, connect=0.4))
            if r.status_code == 200:
                return r.json()
        except Exception:  # noqa: BLE001
            return None
        return None

    def ensure(self, wait: Optional[float] = None) -> Dict[str, Any]:
        wait = WORKER_START_TIMEOUT if wait is None else wait
        h = self.health(0.6)
        if h is not None:
            return h
        with self._start_lock:
            h = self.health(0.6)
            if h is not None:
                return h
            if not os.path.exists(self.script):
                raise RuntimeError(f"找不到 {self.script}")
            if not os.path.exists(self.python):
                raise RuntimeError(f"找不到解释器 {self.python}")
            if self.proc is None or self.proc.poll() is not None:
                os.makedirs(os.path.dirname(self.log), exist_ok=True)
                logfh = open(self.log, "ab", buffering=0)  # noqa: SIM115 (子进程持有)
                env = os.environ.copy()
                env.update({k: str(v) for k, v in self.env_extra.items() if v})
                creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
                self.proc = subprocess.Popen(
                    [self.python, self.script],
                    cwd=BASE_DIR,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=logfh,
                    stderr=logfh,
                    creationflags=creationflags,
                )
                print(f"[{self.name}] worker spawned pid={self.proc.pid} -> {self.base}", flush=True)
            t0 = time.time()
            while time.time() - t0 < wait:
                h = self.health(0.6)
                if h is not None:
                    return h
                if self.proc is not None and self.proc.poll() is not None:
                    raise RuntimeError(
                        f"{self.name} worker 启动即退出(code={self.proc.returncode}), 日志见 {self.log}")
                time.sleep(0.4)
        raise RuntimeError(f"{self.name} worker 未在 {wait:.0f}s 内就绪, 日志见 {self.log}")

    def call(self, path: str, payload: Dict[str, Any], timeout: float = 900.0) -> Dict[str, Any]:
        self.ensure()
        try:
            r = httpx.post(f"{self.base}{path}", json=payload,
                           timeout=httpx.Timeout(timeout, connect=10.0))
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"{self.name} worker 不可达: {type(exc).__name__}: {exc}") from exc
        if r.status_code != 200:
            raise RuntimeError(f"{self.name} worker HTTP {r.status_code}: {r.text[:300]}")
        return r.json()

    def status(self) -> Dict[str, Any]:
        h = self.health(0.5)
        if h is None:
            return {"running": False, "port": self.port,
                    "pid": self.proc.pid if self.proc is not None else None}
        return {
            "running": True,
            "port": self.port,
            "pid": h.get("pid"),
            "loaded": h.get("loaded"),
            "loading": h.get("loading"),
            "load_seconds": h.get("load_seconds"),
            "vram_mb": h.get("vram_mb"),
            "backend": h.get("backend"),
            "error": h.get("load_error") or h.get("error"),
        }

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=8)
            except Exception:  # noqa: BLE001
                try:
                    self.proc.kill()
                except Exception:  # noqa: BLE001
                    pass


ASR_SIDE = _SideWorker(
    "asr", ASR_WORKER_PORT, ASR_WORKER, ASR_WORKER_PY, ASR_LOG,
    {"LOCALAI_QWEN_ASR_DIR": QWEN_ASR_DIR, "LOCALAI_WHISPER": WHISPER_SIZE},
)
OCR_SIDE = _SideWorker(
    "ocr", OCR_WORKER_PORT, OCR_WORKER, OCR_WORKER_PY, OCR_LOG,
    {"LOCALAI_PPOCRV6_DET_DIR": PPOCRV6_DET_DIR, "LOCALAI_PPOCRV6_REC_DIR": PPOCRV6_REC_DIR},
)


def _drop_temp(inp: Dict[str, Any], path: str) -> None:
    try:
        if inp.get("temporary") and os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def get_asr():
    """懒加载 faster-whisper。失败则抛 RuntimeError(带真实错误)。"""
    global _asr, _asr_err
    if _asr is not None:
        return _asr
    with _lock:
        if _asr is not None:
            return _asr
        try:
            from faster_whisper import WhisperModel
            import glob as _glob
            os.makedirs(WHISPER_DIR, exist_ok=True)
            t0 = time.time()
            # 优先用已下载的本地快照: 直接给目录 + local_files_only, 避免 HF 每次校验缓存(实测 50s -> 5s)
            snaps = _glob.glob(os.path.join(
                WHISPER_DIR, f"models--Systran--faster-whisper-{WHISPER_SIZE}", "snapshots", "*", "model.bin"))
            if snaps:
                _asr = WhisperModel(
                    os.path.dirname(snaps[0]),
                    device=WHISPER_DEVICE,
                    compute_type=WHISPER_COMPUTE,
                    local_files_only=True,
                )
            else:
                _asr = WhisperModel(
                    WHISPER_SIZE,
                    device=WHISPER_DEVICE,
                    compute_type=WHISPER_COMPUTE,
                    download_root=WHISPER_DIR,
                )
            print(f"[asr] loaded {WHISPER_SIZE} in {time.time()-t0:.1f}s ({WHISPER_DEVICE}/{WHISPER_COMPUTE})", flush=True)
            _asr_err = None
            return _asr
        except Exception as exc:  # noqa: BLE001
            _asr_err = f"{type(exc).__name__}: {exc}"
            raise RuntimeError(_asr_err) from exc


def get_ocr():
    """懒加载 OCR: 优先 paddleocr(PP-OCRv4), 失败回落 RapidOCR(onnxruntime)。

    注: paddle 2.6 与 torch 在 Windows 同进程会 pybind 类型重复注册(_gpuDeviceProperties),
    且 paddle 的 GPU 推理需要 cublas64_118.dll(本机只有 CUDA 12.0) —— 所以
    1) 用 meta_path 让 `import torch` 抛 ImportError(albumentations 是 suppress(ImportError), 正好跳过);
    2) 默认 CPU 推理(单张 ~0.15s, 够用), 想要 GPU 可设 LOCALAI_OCR_GPU=1。
    """
    global _ocr, _ocr_backend, _ocr_err
    if _ocr is not None:
        return _ocr
    with _lock:
        if _ocr is not None:
            return _ocr
        errs = []
        try:
            import sys as _sys

            class _TorchBlocker:
                def find_spec(self, fullname, path=None, target=None):
                    if fullname == "torch" or fullname.startswith("torch."):
                        raise ImportError("torch blocked: paddle/torch conflict in one process")
                    return None

            if not any(getattr(f, "__name__", "") == "_TorchBlocker" for f in _sys.meta_path):
                _sys.meta_path.insert(0, _TorchBlocker())
            from paddleocr import PaddleOCR
            use_gpu = os.environ.get("LOCALAI_OCR_GPU", "0") == "1"
            try:
                _ocr = PaddleOCR(use_angle_cls=True, lang="ch", show_log=False, use_gpu=use_gpu)
            except TypeError:  # paddleocr 3.x 参数不同
                _ocr = PaddleOCR(use_textline_orientation=True, lang="ch")
            _ocr_backend = "paddleocr-ppocrv4" + ("-gpu" if use_gpu else "-cpu")
            _ocr_err = None
            print(f"[ocr] backend={_ocr_backend}", flush=True)
            return _ocr
        except Exception as exc:  # noqa: BLE001
            errs.append(f"paddleocr: {type(exc).__name__}: {exc}")
        try:
            from rapidocr_onnxruntime import RapidOCR
            _ocr = RapidOCR()
            _ocr_backend = "rapidocr-onnxruntime"
            _ocr_err = "; ".join(errs) or None
            print("[ocr] backend=rapidocr", flush=True)
            return _ocr
        except Exception as exc:  # noqa: BLE001
            errs.append(f"rapidocr: {type(exc).__name__}: {exc}")
        _ocr_err = " | ".join(errs)
        raise RuntimeError(_ocr_err)


# ---- helpers -------------------------------------------------------------


async def _json_body(request: Request) -> Dict[str, Any]:
    """解析 JSON 请求体: 先按 utf-8, 失败再按 gbk(Windows 控制台/部分客户端会发 GBK)。"""
    raw = await request.body()
    if not raw:
        return {}
    for enc in ("utf-8", "gbk"):
        try:
            return json.loads(raw.decode(enc))
        except (UnicodeDecodeError, ValueError):
            continue
    raise HTTPException(400, f"请求体不是合法 JSON(utf-8/gbk 均失败), 前 80 字节: {raw[:80]!r}")

def _ollama_json(path: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        r = http_client().post(f"{OLLAMA}{path}", json=payload)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"ollama unreachable at {OLLAMA}: {type(exc).__name__}: {exc}")
    if r.status_code != 200:
        raise HTTPException(502, f"ollama {path} -> HTTP {r.status_code}: {r.text[:400]}")
    return r.json()


def _strata_chat(prompt: str, model: str, max_tokens: Optional[int],
                 temperature: Optional[float], system: Optional[str],
                 thinking: bool = False) -> Dict[str, Any]:
    """走 Strata 的 OpenAI 兼容 /v1/chat/completions。抛 RuntimeError(带真实错误原文)。"""
    msgs: List[Dict[str, Any]] = []
    if system:
        msgs.append({"role": "system", "content": system})
    msgs.append({"role": "user", "content": prompt})
    payload: Dict[str, Any] = {
        "model": model,
        "messages": msgs,
        "stream": False,
        # Qwen3.6 默认会先输出 reasoning，本地短问答关掉更省时（要思维链就传 thinking=true）
        "chat_template_kwargs": {"enable_thinking": bool(thinking)},
    }
    if max_tokens:
        payload["max_tokens"] = int(max_tokens)
    if temperature is not None:
        payload["temperature"] = float(temperature)
    url = f"{STRATA}/v1/chat/completions"
    try:
        r = http_client().post(url, json=payload, timeout=httpx.Timeout(1800.0, connect=5.0))
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"strata unreachable at {STRATA}: {type(exc).__name__}: {exc}") from exc
    if r.status_code != 200:
        raise RuntimeError(f"strata {url} -> HTTP {r.status_code}: {r.text[:400]}")
    data = r.json()
    choice = (data.get("choices") or [{}])[0]
    text = ((choice.get("message") or {}).get("content") or "")
    usage = data.get("usage") or {}
    return {
        "text": text,
        "model": data.get("model") or model,
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "tokens": int(usage.get("completion_tokens") or 0),
        "done_reason": choice.get("finish_reason"),
    }


def _strata_status() -> Dict[str, Any]:
    """探活 Strata（短超时，/health 不被拖住）。"""
    try:
        r = http_client().get(f"{STRATA}/v1/models", timeout=httpx.Timeout(2.0, connect=1.5))
        if r.status_code != 200:
            return {"ok": False, "url": STRATA, "error": f"HTTP {r.status_code}"}
        models = [m.get("id") for m in (r.json().get("data") or []) if m.get("id")]
        return {"ok": True, "url": STRATA, "model": STRATA_MODEL, "models": models}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "url": STRATA, "error": f"{type(exc).__name__}: {exc}"}


def _write_bytes(data: bytes, suffix: str) -> str:
    tmpdir = os.path.join(os.environ.get("TEMP") or env_or("QQBOT_TMP", ".tmp"), "localai")
    os.makedirs(tmpdir, exist_ok=True)
    p = os.path.join(tmpdir, f"in_{int(time.time()*1000)}{suffix}")
    with open(p, "wb") as fh:
        fh.write(data)
    return p


async def _extract_input(request: Request, allowed_exts: tuple) -> Dict[str, Any]:
    """兼容 multipart 文件 / JSON path / JSON base64。"""
    ctype = (request.headers.get("content-type") or "").lower()
    if "multipart/form-data" in ctype or "application/x-www-form-urlencoded" in ctype:
        form = await request.form()
        up = form.get("file")
        if up is None:
            raise HTTPException(400, "multipart 里缺少 file 字段")
        data = await up.read()
        if len(data) > MAX_UPLOAD:
            raise HTTPException(413, f"文件过大 ({len(data)} bytes)")
        suffix = os.path.splitext(getattr(up, "filename", "") or ".bin")[1] or ".bin"
        return {"path": _write_bytes(data, suffix), "temporary": True, "filename": getattr(up, "filename", "")}
    body = await _json_body(request)
    if body.get("path"):
        p = body["path"]
        if not os.path.exists(p):
            raise HTTPException(400, f"文件不存在: {p}")
        return {"path": p, "temporary": False}
    b64 = body.get("image_base64") or body.get("audio_base64") or body.get("base64")
    if b64:
        if "," in b64[:100]:
            b64 = b64.split(",", 1)[1]
        suffix = allowed_exts[0]
        return {"path": _write_bytes(base64.b64decode(b64), suffix), "temporary": True}
    raise HTTPException(400, "需要 path 或 image_base64")


def _ffmpeg_ok() -> bool:
    return os.path.exists(FFMPEG)


# ---- routes --------------------------------------------------------------
@app.get("/health")
def health() -> Dict[str, Any]:
    o: Dict[str, Any] = {"ok": False}
    try:
        r = http_client().get(f"{OLLAMA}/api/tags", timeout=3.0)
        tags = [m["name"] for m in r.json().get("models", [])]
        o = {"ok": r.status_code == 200, "models": tags}
    except Exception as exc:  # noqa: BLE001
        o = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    embed_ok = any(m.startswith(EMBED_MODEL) for m in o.get("models", []))
    return {
        "ok": True,
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "port": PORT,
        "ffmpeg": {"ok": _ffmpeg_ok(), "path": FFMPEG},
        "asr": {
            "backend": ASR_BACKEND,
            "loaded": _asr is not None,
            "model": WHISPER_SIZE if ASR_BACKEND == "whisper" else "Qwen3-ASR-0.6B",
            "device": WHISPER_DEVICE,
            "compute": WHISPER_COMPUTE,
            "error": _asr_err,
            "worker": ASR_SIDE.status() if ASR_BACKEND == "qwen3asr" else None,
        },
        "ocr": {
            "backend": OCR_BACKEND,
            "loaded": _ocr is not None,
            "engine": _ocr_backend,
            "error": _ocr_err,
            "worker": OCR_SIDE.status() if OCR_BACKEND == "ppocrv6" else None,
        },
        "llm": {"ok": o.get("ok"), "default_model": DEFAULT_LLM, "ollama": OLLAMA,
                "models": o.get("models", []), "error": o.get("error")},
        "strata": _strata_status(),
        "embed": {"ok": embed_ok, "model": EMBED_MODEL},
        "tts": _tts_status(),
    }


def _tts_warm_async() -> None:
    """让 worker 在后台加载模型，不阻塞 /warm 返回。"""
    try:
        r = httpx.post(f"{TTS_BASE}/warm", timeout=httpx.Timeout(1200.0, connect=5.0))
        print(f"[tts] warm -> HTTP {r.status_code} {r.text[:300]}", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"[tts] warm failed: {type(exc).__name__}: {exc}", flush=True)


def _side_warm_async(worker: "_SideWorker") -> None:
    """让 worker 后台加载模型，不阻塞 /warm 返回。"""
    try:
        r = httpx.post(f"{worker.base}/warm", timeout=httpx.Timeout(1200.0, connect=5.0))
        print(f"[{worker.name}] warm -> HTTP {r.status_code} {r.text[:300]}", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"[{worker.name}] warm failed: {type(exc).__name__}: {exc}", flush=True)


@app.post("/warm")
async def warm(request: Request) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    try:
        body = await _json_body(request)
    except HTTPException:
        body = {}
    raw_targets = body.get("targets") or request.query_params.get("targets")
    legacy_tts = str(body.get("tts") or request.query_params.get("tts") or "").lower() in ("1", "true", "yes")
    if isinstance(raw_targets, str):
        want = {t.strip().lower() for t in raw_targets.replace(";", ",").split(",") if t.strip()}
    elif isinstance(raw_targets, (list, tuple)):
        want = {str(t).strip().lower() for t in raw_targets if str(t).strip()}
    else:
        want = set()
    if "all" in want:
        want |= {"asr", "ocr", "tts"}
    if legacy_tts:
        want.add("tts")
    if not want:
        want = {"asr", "ocr"}  # 兼容老行为：不带参数只预热 ASR/OCR
    if "asr" in want:
        if ASR_BACKEND == "qwen3asr":
            try:
                ASR_SIDE.ensure()
                threading.Thread(target=_side_warm_async, args=(ASR_SIDE,), daemon=True).start()
                out["asr"] = "worker up, loading in background"
            except Exception as exc:  # noqa: BLE001
                out["asr"] = f"worker failed: {exc}"
        else:
            try:
                get_asr(); out["asr"] = "loaded"
            except Exception as exc:  # noqa: BLE001
                out["asr"] = f"failed: {exc}"
    if "ocr" in want:
        if OCR_BACKEND == "ppocrv6":
            try:
                OCR_SIDE.ensure()
                threading.Thread(target=_side_warm_async, args=(OCR_SIDE,), daemon=True).start()
                out["ocr"] = "worker up, loading in background"
            except Exception as exc:  # noqa: BLE001
                out["ocr"] = f"worker failed: {exc}"
        else:
            try:
                get_ocr(); out["ocr"] = f"loaded ({_ocr_backend})"
            except Exception as exc:  # noqa: BLE001
                out["ocr"] = f"failed: {exc}"
    if "tts" in want:
        try:
            h = ensure_tts_worker(wait=10.0)
            if h.get("loaded"):
                out["tts"] = "loaded"
            else:
                threading.Thread(target=_tts_warm_async, daemon=True).start()
                out["tts"] = "worker up, loading in background"
        except Exception as exc:  # noqa: BLE001
            out["tts"] = f"failed: {exc}"
    return out


@app.post("/asr")
async def asr(request: Request) -> JSONResponse:
    inp = await _extract_input(request, (".wav",))
    path = inp["path"]
    fallback_err: Optional[str] = None
    if ASR_BACKEND == "qwen3asr":
        try:
            out = ASR_SIDE.call("/asr", {"path": path}, timeout=900.0)
            _drop_temp(inp, path)
            out.setdefault("backend", "qwen3-asr-0.6b")
            out["config_backend"] = "qwen3asr"
            return JSONResponse(out)
        except Exception as exc:  # noqa: BLE001
            fallback_err = f"{type(exc).__name__}: {exc}"
            print(f"[asr] qwen3asr 不可用, 回退 whisper: {fallback_err}", flush=True)
    try:
        model = get_asr()
    except Exception as exc:  # noqa: BLE001
        _drop_temp(inp, path)
        raise HTTPException(503, f"ASR 不可用: {exc}")
    t0 = time.time()
    try:
        segments, info = model.transcribe(
            path,
            beam_size=5,
            vad_filter=True,
            word_timestamps=False,
            initial_prompt=WHISPER_PROMPT or None,
        )
        segs = list(segments)
    except Exception as exc:  # noqa: BLE001
        _drop_temp(inp, path)
        raise HTTPException(500, f"转写失败: {type(exc).__name__}: {exc}")
    elapsed = time.time() - t0
    text = "".join(s.text for s in segs).strip()
    _drop_temp(inp, path)
    dur = float(info.duration or 0.0)
    payload: Dict[str, Any] = {
        "text": text,
        "lang": info.language,
        "lang_probability": round(float(info.language_probability or 0.0), 4),
        "duration": round(dur, 2),
        "elapsed": round(elapsed, 2),
        "rtf": round(elapsed / dur, 3) if dur else None,
        "segments": [
            {"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text} for s in segs
        ],
        "backend": f"faster-whisper-{WHISPER_SIZE}",
        "config_backend": ASR_BACKEND,
    }
    if fallback_err:
        payload["fallback"] = True
        payload["qwen3asr_error"] = fallback_err
    return JSONResponse(payload)


# ---------------------------------------------------------------- 文生图（ComfyUI / FLUX）
COMFY_URL = os.environ.get("LOCALAI_COMFY_URL", "http://127.0.0.1:8190").rstrip("/")
COMFY_GEN = env_or("LOCALAI_COMFY_GEN", "scripts", "comfy_gen.py")
COMPUTE_PANEL = os.environ.get("LOCALAI_COMPUTE_URL", "http://127.0.0.1:8199").rstrip("/")


def _comfy_up(timeout: float = 2.0) -> bool:
    try:
        r = httpx.get(f"{COMFY_URL}/system_stats", timeout=httpx.Timeout(timeout, connect=0.5))
        return r.status_code == 200
    except Exception:
        return False


def _ensure_comfy(wait: float = 240.0) -> Dict[str, Any]:
    if _comfy_up():
        return {"ok": True, "started": False}
    steps = []
    for path in ("/api/free-vram",):
        try:
            httpx.post(f"{COMPUTE_PANEL}{path}", timeout=httpx.Timeout(120.0, connect=1.0))
            steps.append(path)
        except Exception as exc:  # noqa: BLE001
            steps.append(f"{path}: {type(exc).__name__}")
    try:
        httpx.post(f"{COMPUTE_PANEL}/api/backend/comfyui/start",
                   timeout=httpx.Timeout(wait, connect=2.0))
        steps.append("start")
    except Exception as exc:  # noqa: BLE001
        steps.append(f"start: {type(exc).__name__}: {exc}")
    deadline = time.time() + wait
    while time.time() < deadline:
        if _comfy_up():
            return {"ok": True, "started": True, "steps": steps}
        time.sleep(2.0)
    return {"ok": False, "started": False, "steps": steps, "error": "comfyui_not_ready"}


def _comfy_generate(prompt: str, negative: str, width: int, height: int,
                    steps: int, seed: int) -> Dict[str, Any]:
    import subprocess
    _tmpdir = os.path.join(os.environ.get("TEMP") or env_or("QQBOT_TMP", ".tmp"), "localai")
    os.makedirs(_tmpdir, exist_ok=True)
    out = os.path.join(_tmpdir, f"comfy-{int(time.time()*1000)}.png")
    cmd = [sys.executable, COMFY_GEN, "image", "--prompt", prompt,
           "--width", str(width), "--height", str(height),
           "--steps", str(max(1, steps)), "--seed", str(max(0, seed)), "--out", out]
    if negative:
        cmd[4:4] = ["--neg", negative]
    env = dict(os.environ, COMFY_PORT=COMFY_URL.rsplit(":", 1)[-1])
    t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=900, env=env)
    elapsed = round(time.time() - t0, 2)
    if r.returncode != 0 or not os.path.exists(out):
        return {"ok": False, "elapsed": elapsed,
                "error": (r.stderr or r.stdout or "")[-600:]}
    data = io.open(out, "rb").read()
    os.remove(out)
    return {"ok": True, "png": data, "elapsed": elapsed}


@app.get("/sdapi/v1/sd-models")
def sd_models() -> Any:
    return [{"title": "flux1-schnell-Q6_K", "model_name": "flux1-schnell-Q6_K",
             "hash": None, "sha256": None, "filename": "flux1-schnell-Q6_K.gguf",
             "config": None}]


@app.post("/sdapi/v1/txt2img")
async def sd_txt2img(request: Request) -> Any:
    body = await _json_body(request)
    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        return {"images": [], "info": {"error": "prompt_required"}}
    neg = str(body.get("negative_prompt") or "")
    width = int(body.get("width") or 768)
    height = int(body.get("height") or 768)
    steps = int(body.get("steps") or 4)
    seed = int(body.get("seed") or body.get("seed_resize_from_h") or 0)
    if seed <= 0:
        seed = int(time.time()) % 2147483647
    warm = _ensure_comfy()
    if not warm.get("ok"):
        return {"images": [], "info": {"error": "comfyui_unavailable", "detail": warm}}
    g = _comfy_generate(prompt, neg, width, height, steps, seed)
    if not g.get("ok"):
        return {"images": [], "info": {"error": "generate_failed", "detail": g}}
    import base64
    b64 = base64.b64encode(g["png"]).decode("ascii")
    return {"images": [b64],
            "info": {"backend": "flux1-schnell", "width": width, "height": height,
                     "steps": steps, "seed": seed, "elapsed": g["elapsed"],
                     "comfy_started": warm.get("started", False)}}


@app.post("/ocr")
async def ocr(request: Request) -> JSONResponse:
    inp = await _extract_input(request, (".png",))
    path = inp["path"]
    fallback_err: Optional[str] = None
    if OCR_BACKEND == "ppocrv6":
        try:
            out = OCR_SIDE.call("/ocr", {"path": path}, timeout=900.0)
            _drop_temp(inp, path)
            out.setdefault("backend", "ppocrv6-small")
            out["config_backend"] = "ppocrv6"
            return JSONResponse(out)
        except Exception as exc:  # noqa: BLE001
            fallback_err = f"{type(exc).__name__}: {exc}"
            print(f"[ocr] ppocrv6 不可用, 回退 paddle: {fallback_err}", flush=True)
    try:
        engine = get_ocr()
    except Exception as exc:  # noqa: BLE001
        _drop_temp(inp, path)
        raise HTTPException(503, f"OCR 不可用: {exc}")
    t0 = time.time()
    lines: List[Dict[str, Any]] = []
    try:
        if (_ocr_backend or "").startswith("paddleocr"):
            res = engine.ocr(path, cls=True)
            page = (res[0] if res else None) or []
            for item in page:
                box, (text, score) = item[0], item[1]
                lines.append({"text": text, "box": box, "score": round(float(score), 4)})
        else:  # rapidocr
            res, _elapse = engine(path)
            for item in (res or []):
                box, text, score = item[0], item[1], item[2]
                lines.append({"text": text, "box": box, "score": round(float(score), 4)})
    except Exception as exc:  # noqa: BLE001
        _drop_temp(inp, path)
        raise HTTPException(500, f"识别失败: {type(exc).__name__}: {exc}")
    elapsed = time.time() - t0
    _drop_temp(inp, path)
    payload_out: Dict[str, Any] = {
        "backend": _ocr_backend,
        "lines": lines,
        "text": "\n".join(l["text"] for l in lines),
        "elapsed": round(elapsed, 3),
        "config_backend": OCR_BACKEND,
    }
    if fallback_err:
        payload_out["fallback"] = True
        payload_out["ppocrv6_error"] = fallback_err
    return JSONResponse(payload_out)


@app.post("/llm")
async def llm(request: Request) -> JSONResponse:
    body = await _json_body(request)
    prompt = body.get("prompt")
    if not prompt:
        raise HTTPException(400, "缺少 prompt")
    backend = str(body.get("backend") or os.environ.get("LOCALAI_DEFAULT_BACKEND", "ollama")).lower()
    if backend == "strata":
        try:
            t0 = time.time()
            res = _strata_chat(
                prompt,
                str(body.get("model") or STRATA_MODEL),
                body.get("max_tokens"),
                body.get("temperature"),
                body.get("system"),
                bool(body.get("thinking")),
            )
            wall = time.time() - t0
            return JSONResponse({
                "text": res["text"],
                "model": res["model"],
                "backend": "strata",
                "tok_per_s": round(res["tokens"] / wall, 2) if wall > 0 and res["tokens"] else None,
                "tokens": res["tokens"],
                "elapsed": round(wall, 2),
                "prompt_tokens": res["prompt_tokens"],
                "done_reason": res["done_reason"],
            })
        except Exception as exc:  # noqa: BLE001
            # 失败自动回退 ollama（默认后端），把真实错误一并带回
            strata_err = f"{type(exc).__name__}: {exc}"
    else:
        strata_err = None
    model = body.get("model") or DEFAULT_LLM
    payload: Dict[str, Any] = {"model": model, "prompt": prompt, "stream": False}
    opts: Dict[str, Any] = {}
    if body.get("max_tokens"):
        opts["num_predict"] = int(body["max_tokens"])
    if body.get("temperature") is not None:
        opts["temperature"] = float(body["temperature"])
    if opts:
        payload["options"] = opts
    if body.get("system"):
        payload["system"] = body["system"]
    t0 = time.time()
    data = _ollama_json("/api/generate", payload)
    wall = time.time() - t0
    text = data.get("response", "")
    eval_count = int(data.get("eval_count") or 0)
    eval_ns = int(data.get("eval_duration") or 0)
    tps = round(eval_count / (eval_ns / 1e9), 2) if eval_ns else None
    out: Dict[str, Any] = {
        "text": text,
        "model": data.get("model", model),
        "backend": "ollama",
        "tok_per_s": tps,
        "tokens": eval_count,
        "elapsed": round(wall, 2),
        "prompt_tokens": int(data.get("prompt_eval_count") or 0),
        "done_reason": data.get("done_reason"),
    }
    if strata_err:
        out["fallback"] = True
        out["strata_error"] = strata_err
    return JSONResponse(out)


@app.post("/embed")
async def embed(request: Request) -> JSONResponse:
    body = await _json_body(request)
    texts = body.get("texts")
    if isinstance(texts, str):
        texts = [texts]
    if not texts:
        raise HTTPException(400, "缺少 texts")
    model = body.get("model") or EMBED_MODEL
    t0 = time.time()
    vecs: List[List[float]] = []
    for t in texts:
        data = _ollama_json("/api/embeddings", {"model": model, "prompt": t})
        v = data.get("embedding")
        if not v:
            raise HTTPException(502, f"ollama 未返回 embedding: {str(data)[:300]}")
        vecs.append(v)
    return JSONResponse({
        "model": model,
        "embeddings": vecs,
        "dim": len(vecs[0]) if vecs else 0,
        "count": len(vecs),
        "elapsed": round(time.time() - t0, 3),
    })


# ---- TTS 端点(反向代理到 8189 worker) ------------------------------------
@app.post("/tts")
async def tts(request: Request) -> Response:
    """{text, voice?, speed?, format?, language?, cfg_value?, timesteps?} -> audio/wav 字节流。"""
    return _tts_proxy("/tts", await request.body())


@app.post("/tts/clone")
async def tts_clone(request: Request) -> Response:
    """{text, ref_audio_path | ref_audio_base64, prompt_text?, speed?, format?} -> audio/wav。"""
    return _tts_proxy("/tts/clone", await request.body())


@app.get("/tts/voices")
def tts_voices() -> Dict[str, Any]:
    try:
        if BASE_DIR not in sys.path:
            sys.path.insert(0, BASE_DIR)
        from tts_voices import list_voices
        out = list_voices()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, f"音色表不可用: {type(exc).__name__}: {exc}")
    h = _tts_health(0.8)
    out["worker"] = {"running": h is not None, "loaded": bool(h and h.get("loaded"))}
    return out


@app.post("/tts/unload")
async def tts_unload(request: Request) -> JSONResponse:
    """卸载模型释放显存；?kill=1 直接杀掉 worker 进程（算力管理器用）。"""
    global _tts_proc
    kill = str(request.query_params.get("kill") or "").lower() in ("1", "true", "yes")
    h = _tts_health(0.8)
    if h is None:
        return JSONResponse({"ok": True, "running": False, "note": "worker 本来就没在跑"})
    if kill:
        pid = h.get("pid") or (_tts_proc.pid if _tts_proc is not None else None)
        if _tts_proc is not None and _tts_proc.poll() is None:
            _tts_proc.terminate()
            try:
                _tts_proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                _tts_proc.kill()
        elif pid:
            try:
                os.kill(int(pid), 15)
            except Exception as exc:  # noqa: BLE001
                raise HTTPException(500, f"杀 worker 失败 pid={pid}: {exc}")
        print(f"[tts] worker killed pid={pid}", flush=True)
        return JSONResponse({"ok": True, "running": False, "killed": True, "pid": pid})
    try:
        r = httpx.post(f"{TTS_BASE}/unload", timeout=httpx.Timeout(120.0, connect=5.0))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, f"TTS worker 不可达: {type(exc).__name__}: {exc}")
    try:
        data = r.json()
    except Exception:  # noqa: BLE001
        data = {"ok": r.status_code == 200, "raw": r.text[:300]}
    return JSONResponse(data, status_code=r.status_code)


@app.on_event("shutdown")
def _shutdown_tts() -> None:
    """主服务退出时带走 worker，避免残留进程占着显存。"""
    global _tts_proc
    for side in (ASR_SIDE, OCR_SIDE):
        try:
            side.stop()
        except Exception:  # noqa: BLE001
            pass
    if _tts_proc is not None and _tts_proc.poll() is None:
        try:
            _tts_proc.terminate()
            _tts_proc.wait(timeout=8)
        except Exception:  # noqa: BLE001
            try:
                _tts_proc.kill()
            except Exception:  # noqa: BLE001
                pass


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
