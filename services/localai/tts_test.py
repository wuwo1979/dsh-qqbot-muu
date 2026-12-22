"""TTS 冒烟测试：直连 8188 的 /tts 与 /tts/clone，量耗时/时长/采样率/显存，落样例 wav。

用法: python tts_test.py [--base http://127.0.0.1:8188]
      （用哪个 python 都行，只要装了 httpx 和 soundfile）
"""
from __future__ import annotations

import io
import json
import os
import sys
import time

import httpx
import soundfile as sf

# P1-d（2026-12-21）：不再绑定打包机的盘符，改从本文件位置往上推仓库根。
#   找不到 package.json 说明层数估错了，再退一层（宁可多退，也不要拿到错的路径）。
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.abspath(os.path.join(_HERE, '../..'))
if not os.path.exists(os.path.join(_ROOT, "package.json")):
    _ROOT = os.path.abspath(os.path.join(_HERE, '../../..'))
_ROOT = _ROOT.replace("\\", "/")

BASE = "http://127.0.0.1:8188"
if "--base" in sys.argv:
    BASE = sys.argv[sys.argv.index("--base") + 1]

SAMPLE_DIR = _ROOT + "/" + 'media/samples'
REF_WAV = _ROOT + "/" + '.models/tts-ref/ref_zh.wav'
REF_TXT = _ROOT + "/" + '.models/tts-ref/ref_zh.txt'

TEXT_10 = "小蓝今天也很想你呀。"
TEXT_CLONE = "这句话是用你的声音读出来的，能听出是谁吗？"

def info(tag: str, started: float, content: bytes, extra: dict | None = None) -> dict:
    wall = time.time() - started
    data, sr = sf.read(io.BytesIO(content), dtype="float32", always_2d=False)
    dur = len(data) / sr if sr else 0
    import numpy as np

    peak = float(np.max(np.abs(data))) if len(data) else 0.0
    out = {
        "tag": tag,
        "bytes": len(content),
        "wall_s": round(wall, 3),
        "sample_rate": sr,
        "duration_s": round(dur, 3),
        "rtf": round(wall / dur, 3) if dur else None,
        "peak": round(peak, 4),
    }
    out.update(extra or {})
    return out

def health() -> dict:
    return httpx.get(f"{BASE}/health", timeout=10.0).json()

def main() -> None:
    os.makedirs(SAMPLE_DIR, exist_ok=True)
    results = []

    h = health()
    print("health.tts =", json.dumps(h.get("tts"), ensure_ascii=False))

    # 1) 普通合成（10 字，默认中文女声）
    t0 = time.time()
    r = httpx.post(f"{BASE}/tts", content=json.dumps({"text": TEXT_10, "format": "wav"}).encode("utf-8"),
                   headers={"content-type": "application/json"}, timeout=1800.0)
    print("POST /tts ->", r.status_code, dict(r.headers).get("x-tts-elapsed-ms"))
    r.raise_for_status()
    p1 = os.path.join(SAMPLE_DIR, "demo_zh.wav")
    with open(p1, "wb") as fh:
        fh.write(r.content)
    results.append(info("tts_10char", t0, r.content, {
        "status": r.status_code,
        "server_ms": r.headers.get("x-tts-elapsed-ms"),
        "vram_alloc_mb": r.headers.get("x-tts-vram-alloc-mb"),
        "file": p1,
    }))

    # 2) 克隆（本地参考音频 8.1s）
    prompt_text = open(REF_TXT, encoding="utf-8").read().strip() if os.path.exists(REF_TXT) else None
    payload = {"text": TEXT_CLONE, "ref_audio_path": REF_WAV, "format": "wav", "speed": 1.0}
    if prompt_text:
        payload["prompt_text"] = prompt_text
    t0 = time.time()
    r = httpx.post(f"{BASE}/tts/clone", content=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                   headers={"content-type": "application/json"}, timeout=1800.0)
    print("POST /tts/clone ->", r.status_code)
    if r.status_code == 200:
        p2 = os.path.join(SAMPLE_DIR, "clone_zh.wav")
        with open(p2, "wb") as fh:
            fh.write(r.content)
        results.append(info("clone", t0, r.content, {
            "status": r.status_code,
            "server_ms": r.headers.get("x-tts-elapsed-ms"),
            "vram_alloc_mb": r.headers.get("x-tts-vram-alloc-mb"),
            "file": p2,
        }))
    else:
        results.append({"tag": "clone", "status": r.status_code, "error": r.text[:400],
                        "wall_s": round(time.time() - t0, 3)})

    # 3) 首句延迟（把长句拆成第一句单独合成）
    t0 = time.time()
    r = httpx.post(f"{BASE}/tts", content=json.dumps({"text": "你好呀。"}).encode("utf-8"),
                   headers={"content-type": "application/json"}, timeout=600.0)
    if r.status_code == 200:
        results.append(info("first_sentence_4char", t0, r.content, {
            "server_ms": r.headers.get("x-tts-elapsed-ms"),
        }))

    h = health()
    print("\n--- RESULTS ---")
    print(json.dumps(results, ensure_ascii=False, indent=2))
    print("\nhealth.tts after =", json.dumps(h.get("tts"), ensure_ascii=False))

if __name__ == "__main__":
    main()
