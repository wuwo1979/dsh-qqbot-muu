# -*- coding: utf-8 -*-
"""PP-OCRv6 Small worker (port 8193).

为什么单独一个进程 + 单独 venv:
  PP-OCRv6 的推理文件是 PIR 格式(inference.json), 只有 paddle 3.x 能加载;
  而主服务 ai25 环境里是 paddlepaddle-gpu 2.6.2(还被 ComfyUI 共用, 不能乱动),
  两个 paddle 装同一个 env 会互相覆盖同名 paddle/ 目录。所以 PP-OCRv6 用
  services/localai/.venv-ocr6 这个独立 venv 跑, 由主服务按需拉起。

只用标准库发 HTTP。

环境变量:
  LOCALAI_OCR_WORKER_PORT  默认 8193
LOCALAI_PPOCRV6_DET_DIR  默认 <仓库根>/.models/PP-OCRv6_small_det
LOCALAI_PPOCRV6_REC_DIR  默认 <仓库根>/.models/PP-OCRv6_small_rec
  LOCALAI_OCR_IDLE_SECONDS 默认 1800 秒; 0 = 不卸载(CPU 常驻不占显存)

接口:
  GET  /health
POST /ocr     {"path": "<图片路径>"}
  POST /unload
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# P1-d（2026-12-21）：模型缓存目录不再写死 F 盘
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from qqbot_paths import env_or  # noqa: E402

PORT = int(os.environ.get("LOCALAI_OCR_WORKER_PORT", "8193"))
# PaddleX 默认写 ~/.paddlex, 某些机器那个目录没有写权限(WinError 5), 指到仓库内的 .models
os.environ.setdefault("PADDLE_PDX_CACHE_HOME", env_or("QQBOT_PADDLEX_CACHE", ".models", "paddlex_cache"))
os.makedirs(os.environ["PADDLE_PDX_CACHE_HOME"], exist_ok=True)
DET_DIR = env_or("LOCALAI_PPOCRV6_DET_DIR", ".models", "PP-OCRv6_small_det")
REC_DIR = env_or("LOCALAI_PPOCRV6_REC_DIR", ".models", "PP-OCRv6_small_rec")
IDLE_SECONDS = float(os.environ.get("LOCALAI_OCR_IDLE_SECONDS", "1800"))

_ocr = None
_loading = False
_load_err = None
_load_seconds = None
_last_used = 0.0
_lock = threading.Lock()
_model_lock = threading.Lock()


def get_ocr():
    global _ocr, _loading, _load_err, _load_seconds, _last_used
    if _ocr is not None:
        _last_used = time.time()
        return _ocr
    with _model_lock:
        if _ocr is not None:
            _last_used = time.time()
            return _ocr
        _loading = True
        t0 = time.time()
        try:
            from paddleocr import PaddleOCR
            import paddle
            kwargs = dict(
                text_detection_model_name="PP-OCRv6_small_det",
                text_detection_model_dir=DET_DIR,
                text_recognition_model_name="PP-OCRv6_small_rec",
                text_recognition_model_dir=REC_DIR,
                use_doc_orientation_classify=False,
                use_doc_unwarping=False,
                use_textline_orientation=False,
                # 本机 paddle 3.3.1 的 oneDNN 推理在 PIR 属性转换上会炸:
                # NotImplementedError: ConvertPirAttribute2RuntimeAttribute not support
                # [pir::ArrayAttribute<pir::DoubleAttribute>] -> 关掉 mkldnn 就好
                enable_mkldnn=False,
                device="cpu",
            )
            try:
                _ocr = PaddleOCR(**kwargs)
            except TypeError:  # 老一点/新一点的 3.x 参数名有出入
                kwargs.pop("device", None)
                kwargs.pop("enable_mkldnn", None)
                _ocr = PaddleOCR(**kwargs)
            _load_seconds = round(time.time() - t0, 2)
            _load_err = None
            _last_used = time.time()
            print(f"[ocr] loaded PP-OCRv6_small in {_load_seconds}s paddle={paddle.__version__} "
                  f"device=cpu", flush=True)
            return _ocr
        except Exception as exc:  # noqa: BLE001
            _load_err = f"{type(exc).__name__}: {exc}"
            print(f"[ocr] load failed: {_load_err}", flush=True)
            raise
        finally:
            _loading = False


def unload():
    global _ocr, _load_seconds
    with _model_lock:
        _ocr = None
        _load_seconds = None
    print("[ocr] unloaded", flush=True)


def _idle_loop():
    while True:
        time.sleep(30)
        if IDLE_SECONDS <= 0 or _ocr is None:
            continue
        if time.time() - _last_used > IDLE_SECONDS:
            print(f"[ocr] idle {IDLE_SECONDS:.0f}s -> unload", flush=True)
            unload()


def _extract(res):
    """把 paddleocr 3.x 的结果对象扒成 (texts, scores, polys)。"""
    texts, scores, polys = [], [], []
    for r in (res or []):
        d = r
        if hasattr(r, "json"):
            try:
                j = r.json
                if callable(j):
                    j = j()
                if isinstance(j, dict) and isinstance(j.get("res"), dict):
                    d = j["res"]
            except Exception:  # noqa: BLE001
                pass
        if not isinstance(d, dict):
            continue
        t = d.get("rec_texts") or []
        s = d.get("rec_scores") or []
        p = d.get("rec_polys")
        if p is None:
            p = d.get("dt_polys") or []
        for i, txt in enumerate(t):
            texts.append(str(txt))
            scores.append(float(s[i]) if i < len(s) else 0.0)
            poly = p[i] if i < len(p) else None
            if poly is not None:
                try:
                    poly = [[float(x), float(y)] for x, y in poly]
                except Exception:  # noqa: BLE001
                    poly = None
            polys.append(poly)
    return texts, scores, polys


def recognize(path: str):
    engine = get_ocr()
    t0 = time.time()
    with _lock:
        res = engine.predict(input=path)
    elapsed = time.time() - t0
    texts, scores, polys = _extract(res)
    lines = [{"text": texts[i], "box": polys[i], "score": round(scores[i], 4)}
             for i in range(len(texts))]
    return {
        "backend": "ppocrv6-small",
        "lines": lines,
        "text": "\n".join(l["text"] for l in lines),
        "elapsed": round(elapsed, 3),
        "avg_score": round(sum(scores) / len(scores), 4) if scores else None,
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
            ver = None
            try:
                import paddle
                ver = paddle.__version__
            except Exception:  # noqa: BLE001
                pass
            self._send(200, {
                "ok": True, "pid": os.getpid(), "port": PORT,
                "backend": "ppocrv6-small", "paddle": ver,
                "det_dir": DET_DIR, "rec_dir": REC_DIR,
                "loaded": _ocr is not None, "loading": _loading,
                "load_seconds": _load_seconds, "load_error": _load_err,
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
        if path == "/ocr":
            img = body.get("path")
            if not img or not os.path.exists(img):
                self._send(400, {"ok": False, "error": f"file not found: {img}"})
                return
            try:
                out = recognize(img)
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}",
                                 "load_error": _load_err})
                return
            self._send(200, out)
        elif path == "/unload":
            unload()
            self._send(200, {"ok": True, "loaded": False})
        elif path == "/warm":
            try:
                get_ocr()
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"ok": False, "error": str(exc)})
                return
            self._send(200, {"ok": True, "loaded": True, "load_seconds": _load_seconds})
        else:
            self._send(404, {"ok": False, "error": "not found"})


def main():
    print(f"[ocr] worker pid={os.getpid()} port={PORT} det={DET_DIR} rec={REC_DIR}", flush=True)
    threading.Thread(target=_idle_loop, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    srv.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
