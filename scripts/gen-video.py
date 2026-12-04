# -*- coding: utf-8 -*-
"""gen-video.py —— 本地文生视频（ComfyUI + Wan2.2 TI2V-5B），零云 token。

与 ComfyUI / HyperFrames 的分工（这就是「矛盾」的答案）：
  · ComfyUI(8191)  = 像素工厂：出图(FLUX)、出视频(Wan2.2)。22GB 卡上跑得动。
  · HyperFrames    = 剪辑/合成层（转场、字幕、时间轴），吃的是已有素材。
  · DSH            = 调度：需要画面就调这里，需要成片编排再调 HyperFrames。
三者不抢显存：谁上场前先跑 scripts\\vram-free.py。

用法:
  python scripts/gen-video.py -p "一只鲸鱼在城市上空游过，电影感" -o F:\\qqbot\\data\\out\\whale.mp4
  python scripts/gen-video.py -p "..." --w 704 --h 480 --frames 49 --steps 20
  python scripts/gen-video.py --status

显存：5B fp16 + umt5 需要 ~20GB，ComfyUI 会自动切到 CPU 卸载；
      49 帧 704x480 在 2080 Ti 上大约几分钟，别用 121 帧试第一发。
"""
import argparse
import json
import os
import random
import sys
import time
import urllib.parse
import urllib.request

HOST = os.environ.get("COMFY_URL", "http://127.0.0.1:8191")
OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def out_dir(kind="video"):
    """统一产出目录（2026-11-28）：F:\\qqbot\\out\\<kind>\\<yyyy-MM>\\"""
    d = os.path.join(ROOT, "out", kind, time.strftime("%Y-%m"))
    os.makedirs(d, exist_ok=True)
    return d

UNET = "wan2.2_ti2v_5B_fp16.safetensors"
TEXT_ENCODER = "umt5_xxl_fp16.safetensors"
VAE = "wan2.2_vae.safetensors"


def http(path, data=None, timeout=60):
    req = urllib.request.Request(HOST + path, data=None if data is None else json.dumps(data).encode("utf-8"),
                                 headers={} if data is None else {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def alive():
    try:
        http("/system_stats", timeout=3)
        return True
    except Exception:
        return False


def free_vram():
    """出视频前先把 ComfyUI 里别的模型和 Ollama 全清掉。"""
    try:
        http("/free", {"unload_models": True, "free_memory": True}, timeout=10)
    except Exception:
        pass
    try:
        with urllib.request.urlopen(OLLAMA + "/api/ps", timeout=3) as r:
            ps = json.loads(r.read().decode("utf-8"))
        for m in ps.get("models") or []:
            name = m.get("name") or m.get("model")
            if not name:
                continue
            req = urllib.request.Request(
                OLLAMA + "/api/generate",
                data=json.dumps({"model": name, "keep_alive": 0}).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST")
            try:
                urllib.request.urlopen(req, timeout=6).close()
            except Exception:
                pass
    except Exception:
        pass


def workflow(prompt, neg, w, h, frames, steps, seed, cfg, fps):
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": UNET, "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": TEXT_ENCODER, "type": "wan"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "4": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["1", 0], "shift": 8.0}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": neg}},
        "7": {"class_type": "Wan22ImageToVideoLatent",
              "inputs": {"vae": ["3", 0], "width": w, "height": h, "length": frames, "batch_size": 1}},
        "8": {"class_type": "KSampler",
              "inputs": {"model": ["4", 0], "positive": ["5", 0], "negative": ["6", 0],
                         "latent_image": ["7", 0], "seed": seed, "steps": steps, "cfg": cfg,
                         "sampler_name": "uni_pc", "scheduler": "simple", "denoise": 1.0}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "CreateVideo", "inputs": {"images": ["9", 0], "fps": fps}},
        "11": {"class_type": "SaveVideo",
               "inputs": {"video": ["10", 0], "filename_prefix": "qqbot/vid", "format": "mp4", "codec": "h264"}},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--prompt", default="")
    ap.add_argument("-n", "--negative", default="色调艳丽, 过曝, 静态, 细节模糊不清, 字幕, 画面整体发灰")
    ap.add_argument("-o", "--out", default="")
    ap.add_argument("--w", type=int, default=704)
    ap.add_argument("--h", type=int, default=480)
    ap.add_argument("--frames", type=int, default=49)
    ap.add_argument("--fps", type=float, default=24.0)
    ap.add_argument("--steps", type=int, default=20)
    ap.add_argument("--cfg", type=float, default=5.0)
    ap.add_argument("--seed", type=int, default=-1)
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--json", action="store_true", help="结束时打一行 JSON（给 ai-toolkit / agent 解析）")
    ap.add_argument("--timeout", type=int, default=3600)
    a = ap.parse_args()

    if a.status:
        print("comfyui %s -> %s" % (HOST, "UP" if alive() else "DOWN"))
        return 0 if alive() else 1
    if not a.prompt:
        print("需要 -p 提示词（或 --status）")
        return 2
    if not alive():
        print("[gen-video] ComfyUI 没起：先跑 F:\\qqbot\\services\\comfyui\\start_comfyui_8191.bat")
        return 3

    free_vram()
    seed = a.seed if a.seed >= 0 else random.randint(1, 2 ** 31 - 1)
    wf = workflow(a.prompt, a.negative, a.w, a.h, a.frames, a.steps, seed, a.cfg, a.fps)
    cid = "vid-%d-%d" % (int(time.time()), random.randint(1000, 9999))
    resp = json.loads(http("/prompt", {"prompt": wf, "client_id": cid}).decode("utf-8"))
    pid = resp.get("prompt_id")
    if not pid:
        print("[gen-video] 提交失败: %s" % resp)
        return 4
    print("[gen-video] queued %s  %dx%d  %d帧  steps=%d seed=%d" % (pid, a.w, a.h, a.frames, a.steps, seed))

    t0 = time.time()
    hist = None
    while time.time() - t0 < a.timeout:
        time.sleep(5)
        try:
            h = json.loads(http("/history/%s" % pid).decode("utf-8"))
        except Exception:
            continue
        if pid in h:
            hist = h[pid]
            break
        if int(time.time() - t0) % 60 < 5:
            print("[gen-video] ... %.0fs" % (time.time() - t0))
    if not hist:
        print("[gen-video] 超时，检查 F:\\qqbot\\logs\\comfyui8191.log")
        return 5

    for node in hist.get("outputs", {}).values():
        for key in ("images", "videos", "gifs"):
            for item in node.get(key, []) or []:
                fn = item.get("filename")
                if not fn:
                    continue
                q = "/view?filename=%s&subfolder=%s&type=%s" % (
                    urllib.parse.quote(fn), urllib.parse.quote(item.get("subfolder", "")), item.get("type", "output"))
                raw = http(q, timeout=180)
                path = a.out or os.path.join(out_dir("video"), "vid-%s.mp4" % time.strftime("%Y%m%d-%H%M%S"))
                os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
                with open(path, "wb") as f:
                    f.write(raw)
                ok = {"ok": True, "file": path, "files": [path], "model": "wan2.2-ti2v-5b",
                      "width": a.w, "height": a.h, "frames": a.frames, "fps": a.fps,
                      "steps": a.steps, "seed": seed,
                      "seconds": round(time.time() - t0, 1),
                      "mb": round(len(raw) / 1048576.0, 2)}
                if a.json:
                    print(json.dumps(ok, ensure_ascii=False))
                print("[gen-video] saved %s (%.1f MB) in %.0fs" % (path, len(raw) / 1048576.0, time.time() - t0))
                return 0
    print("[gen-video] 没有视频输出: %s" % json.dumps(hist.get("outputs", {}), ensure_ascii=False)[:400])
    return 6


if __name__ == "__main__":
    sys.exit(main())
