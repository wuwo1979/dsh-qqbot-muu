# -*- coding: utf-8 -*-
"""Qwen3-ASR 0.6B worker (port 8192).

独立进程原因: 主服务(app.py)里要留 paddle OCR, 而 torch + paddle 在 Windows 同进程
会互杀(WinError 127 / _gpuDeviceProperties already registered), 所以 torch 这一侧
必须隔离出去 —— 和 tts_worker.py 同一个套路。

只用标准库(http.server)发 HTTP, 不引入 uvicorn, 免得和主服务的依赖打架。

环境变量:
  LOCALAI_ASR_WORKER_PORT   默认 8192
LOCALAI_QWEN_ASR_DIR      模型目录, 默认 <仓库根>/.models/Qwen3-ASR-0.6B
  LOCALAI_QWEN_ASR_DTYPE    float16(默认) / bfloat16 / float32
  LOCALAI_ASR_IDLE_SECONDS  空闲多久卸载显存, 默认 900 秒; 0 = 不卸载

接口:
  GET  /health
POST /asr      {"path": "<音频路径>", "language": null}
  POST /unload
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# P1-d（2026-12-21）：模型目录不再写死 F 盘（换了机器会静默识别成空结果）
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from qqbot_paths import env_or  # noqa: E402

PORT = int(os.environ.get("LOCALAI_ASR_WORKER_PORT", "8192"))
MODEL_DIR = env_or("LOCALAI_QWEN_ASR_DIR", ".models", "Qwen3-ASR-0.6B")
DTYPE_NAME = os.environ.get("LOCALAI_QWEN_ASR_DTYPE", "float16").lower()
IDLE_SECONDS = float(os.environ.get("LOCALAI_ASR_IDLE_SECONDS", "900"))

_LANG_MAP = {
    "chinese": "zh", "english": "en", "cantonese": "yue", "japanese": "ja",
    "korean": "ko", "russian": "ru", "french": "fr", "german": "de",
    "spanish": "es", "portuguese": "pt", "italian": "it", "thai": "th",
    "vietnamese": "vi", "arabic": "ar", "hindi": "hi", "turkish": "tr",
}

_model = None
_loading = False
_load_err = None
_load_seconds = None
_last_used = 0.0
_lock = threading.Lock()
_model_lock = threading.Lock()


def _dtype():
    import torch
    return {"float16": torch.float16, "fp16": torch.float16,
            "bfloat16": torch.bfloat16, "bf16": torch.bfloat16,
            "float32": torch.float32, "fp32": torch.float32}.get(DTYPE_NAME, torch.float16)


def vram_mb():
    try:
        import torch
        if torch.cuda.is_available():
            return round(torch.cuda.memory_allocated() / 2 ** 20, 1)
    except Exception:  # noqa: BLE001
        pass
    return None


def get_model():
    global _model, _loading, _load_err, _load_seconds, _last_used
    if _model is not None:
        _last_used = time.time()
        return _model
    with _model_lock:
        if _model is not None:
            _last_used = time.time()
            return _model
        _loading = True
        t0 = time.time()
        try:
            from qwen_asr import Qwen3ASRModel
            _model = Qwen3ASRModel.from_pretrained(
                MODEL_DIR,
                dtype=_dtype(),
                device_map="cuda:0",
                max_inference_batch_size=1,
                max_new_tokens=256,
            )
            _load_seconds = round(time.time() - t0, 2)
            _load_err = None
            _last_used = time.time()
            print(f"[asr] loaded Qwen3-ASR-0.6B in {_load_seconds}s dtype={DTYPE_NAME} "
                  f"vram={vram_mb()}MB", flush=True)
            return _model
        except Exception as exc:  # noqa: BLE001
            _load_err = f"{type(exc).__name__}: {exc}"
            print(f"[asr] load failed: {_load_err}", flush=True)
            raise
        finally:
            _loading = False


def unload():
    global _model, _load_seconds
    with _model_lock:
        _model = None
        _load_seconds = None
        try:
            import torch
            torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass
    print(f"[asr] unloaded, vram={vram_mb()}MB", flush=True)


def _idle_loop():
    while True:
        time.sleep(30)
        if IDLE_SECONDS <= 0 or _model is None:
            continue
        if time.time() - _last_used > IDLE_SECONDS:
            print(f"[asr] idle {IDLE_SECONDS:.0f}s -> unload", flush=True)
            unload()


def transcribe(path: str, language=None):
    import soundfile as sf
    model = get_model()
    t0 = time.time()
    with _lock:
        res = model.transcribe(audio=path, language=language)
    elapsed = time.time() - t0
    try:
        dur = float(sf.info(path).duration)
    except Exception:  # noqa: BLE001
        dur = 0.0
    lang_raw = (getattr(res[0], "language", "") or "").strip()
    text = (res[0].text or "").strip()
    lang = _LANG_MAP.get(lang_raw.lower(), lang_raw or "unknown")
    return {
        "text": text,
        "lang": lang,
        "lang_raw": lang_raw,
        "lang_probability": 0.0 if not lang_raw else 1.0,
        "duration": round(dur, 2),
        "elapsed": round(elapsed, 2),
        "rtf": round(elapsed / dur, 3) if dur else None,
        "segments": [{"start": 0.0, "end": round(dur, 2), "text": text}] if text else [],
        "backend": "qwen3-asr-0.6b",
        "model": "Qwen/Qwen3-ASR-0.6B",
        "vram_mb": vram_mb(),
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003
        pass

    def _send(self, code: int, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path.split("?")[0] == "/health":
            self._send(200, {
                "ok": True, "pid": os.getpid(), "port": PORT,
                "backend": "qwen3-asr-0.6b", "model_dir": MODEL_DIR,
                "dtype": DTYPE_NAME, "loaded": _model is not None,
                "loading": _loading, "load_seconds": _load_seconds,
                "load_error": _load_err, "vram_mb": vram_mb(),
                "idle_seconds": IDLE_SECONDS,
            })
        else:
            self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):  # noqa: N802
        path = self.path.split("?")[0]
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except Exception:  # noqa: BLE001
            self._send(400, {"ok": False, "error": "bad json"})
            return
        if path == "/asr":
            wav = body.get("path")
            if not wav or not os.path.exists(wav):
                self._send(400, {"ok": False, "error": f"file not found: {wav}"})
                return
            try:
                out = transcribe(wav, body.get("language") or None)
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"ok": False,
                                 "error": f"{type(exc).__name__}: {exc}",
                                 "load_error": _load_err})
                return
            self._send(200, out)
        elif path == "/unload":
            unload()
            self._send(200, {"ok": True, "loaded": False, "vram_mb": vram_mb()})
        elif path == "/warm":
            try:
                get_model()
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"ok": False, "error": str(exc)})
                return
            self._send(200, {"ok": True, "loaded": True, "load_seconds": _load_seconds,
                             "vram_mb": vram_mb()})
        else:
            self._send(404, {"ok": False, "error": "not found"})


def main():
    print(f"[asr] worker pid={os.getpid()} port={PORT} model={MODEL_DIR} dtype={DTYPE_NAME}",
          flush=True)
    threading.Thread(target=_idle_loop, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    srv.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
