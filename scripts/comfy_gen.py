"""Generate images / video through the qqbot ComfyUI instance (port 8191).

Usage:
  python comfy_gen.py image  --prompt "..." --width 768 --height 768 --steps 4 --out media/samples/x.png
  python comfy_gen.py video  --prompt "..." --width 832 --height 480 --length 49 --steps 30 --out media/samples/x.mp4

Prints one JSON line with real measured numbers (bytes / seconds / peak VRAM).
"""
from pathlib import Path
import argparse
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

FFMPEG = str(REPO / "bin" / "ffmpeg" / "ffmpeg.exe")
HOST = "127.0.0.1"
PORT = int(__import__("os").environ.get("COMFY_PORT", "8191"))

# GPU 凭证客户端（算力面板 8199）。面板没起时它会 degraded 返回，我们按老路径裸跑。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import gpu_job
except Exception:  # noqa: BLE001
    gpu_job = None


def base():
    return "http://%s:%d" % (HOST, PORT)


def post(path, payload):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(base() + path, data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def get(path):
    with urllib.request.urlopen(base() + path, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


class VramSampler(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.peak = 0
        self.stop_flag = False

    def run(self):
        while not self.stop_flag:
            try:
                out = subprocess.run(
                    ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                    capture_output=True, text=True, timeout=10).stdout.strip().splitlines()
                if out:
                    self.peak = max(self.peak, int(out[0]))
            except Exception:
                pass
            time.sleep(0.4)


# ---------------------------------------------------------------- workflows
def wf_image(prompt, neg, width, height, steps, seed, prefix):
    return {
        "1": {"class_type": "UnetLoaderGGUF",
              "inputs": {"unet_name": "flux1-schnell-Q6_K.gguf"}},
        "2": {"class_type": "DualCLIPLoaderGGUF",
              "inputs": {"clip_name1": "t5-v1_1-xxl-encoder-Q5_K_M.gguf",
                         "clip_name2": "clip_l.safetensors", "type": "flux"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["2", 0]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"text": neg, "clip": ["2", 0]}},
        "6": {"class_type": "EmptySD3LatentImage",
              "inputs": {"width": width, "height": height, "batch_size": 1}},
        "7": {"class_type": "KSampler",
              "inputs": {"model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0],
                         "latent_image": ["6", 0], "seed": seed, "steps": steps,
                         "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple",
                         "denoise": 1.0}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["7", 0], "vae": ["3", 0]}},
        "9": {"class_type": "SaveImage", "inputs": {"images": ["8", 0], "filename_prefix": prefix}},
    }


def wf_video(prompt, neg, width, height, length, steps, seed, prefix, shift=8.0, cfg=5.0,
             start_image=None):
    wf = {
        "1": {"class_type": "UNETLoader",
              "inputs": {"unet_name": "wan2.2_ti2v_5B_fp16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": "umt5_xxl_fp16.safetensors", "type": "wan"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "wan2.2_vae.safetensors"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["2", 0]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"text": neg, "clip": ["2", 0]}},
        "6": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["1", 0], "shift": shift}},
        "7": {"class_type": "Wan22ImageToVideoLatent",
              "inputs": {"vae": ["3", 0], "width": width, "height": height,
                         "length": length, "batch_size": 1}},
        "8": {"class_type": "KSampler",
              "inputs": {"model": ["6", 0], "positive": ["4", 0], "negative": ["5", 0],
                         "latent_image": ["7", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "uni_pc", "scheduler": "simple",
                         "denoise": 1.0}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": prefix}},
    }
    if start_image:
        wf["11"] = {"class_type": "LoadImage", "inputs": {"image": start_image}}
        wf["7"]["inputs"]["start_image"] = ["11", 0]
    return wf


def run_workflow(wf, timeout_s=3600):
    sampler = VramSampler()
    sampler.start()
    t0 = time.time()
    try:
        r = post("/prompt", {"prompt": wf, "client_id": "qqbot-gen"})
        if "prompt_id" not in r:
            raise RuntimeError("queue rejected: %s" % json.dumps(r, ensure_ascii=False)[:2000])
        pid = r["prompt_id"]
        while True:
            if time.time() - t0 > timeout_s:
                raise RuntimeError("timeout after %ds" % timeout_s)
            h = get("/history/%s" % pid)
            if pid in h:
                item = h[pid]
                status = item.get("status", {})
                if status.get("status_str") == "error":
                    raise RuntimeError("execution error: %s" % json.dumps(status, ensure_ascii=False)[:3000])
                elapsed = time.time() - t0
                images = []
                for node in item.get("outputs", {}).values():
                    images.extend(node.get("images", []))
                return images, elapsed, sampler.peak
            time.sleep(1.0)
    finally:
        sampler.stop_flag = True


def fetch_image(img):
    q = urllib.parse.urlencode({"filename": img["filename"],
                                "subfolder": img.get("subfolder", ""),
                                "type": img.get("type", "output")})
    with urllib.request.urlopen(base() + "/view?" + q, timeout=120) as r:
        return r.read()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["image", "video"])
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--neg", default="")
    ap.add_argument("--width", type=int, default=768)
    ap.add_argument("--height", type=int, default=768)
    ap.add_argument("--steps", type=int, default=0)
    ap.add_argument("--length", type=int, default=49)
    ap.add_argument("--fps", type=int, default=16)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--cfg", type=float, default=5.0)
    ap.add_argument("--shift", type=float, default=8.0)
    ap.add_argument("--start-image", default=None)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    seed = a.seed or int(time.time()) % 1000000
    os.makedirs(os.path.dirname(a.out) or ".", exist_ok=True)

    # 抢 GPU 凭证：面板先腾退 LLM（Strata 19.4G）、按实测预算校验显存，再放我们进来。
    # 凭证同时写 logs/vram.hold，期间唤醒代理不会把 Strata 抢回显存。
    job = gpu_job.acquire(a.mode) if gpu_job else None
    if job is not None and not job.get("ok"):
        sys.stderr.write("gpu 凭证：%s%s\n" % (
            job.get("message") or job.get("reason") or "?",
            "（面板不可达，降级裸跑）" if job.get("degraded") else ""))
    try:
        _run(a, seed)
    finally:
        if job is not None:
            gpu_job.release(job.get("token"), reason="comfy_gen:%s" % a.mode)


def _run(a, seed):
    if a.mode == "image":
        steps = a.steps or 4
        wf = wf_image(a.prompt, a.neg, a.width, a.height, steps, seed, "qqbot/tmp/image")
        images, elapsed, vram = run_workflow(wf, timeout_s=1800)
        if not images:
            raise RuntimeError("no images in history")
        blob = fetch_image(images[0])
        with open(a.out, "wb") as f:
            f.write(blob)
        from PIL import Image
        import io
        im = Image.open(io.BytesIO(blob))
        print(json.dumps({"ok": True, "out": os.path.abspath(a.out), "width": im.width,
                          "height": im.height, "bytes": os.path.getsize(a.out),
                          "seconds": round(elapsed, 2), "vram_peak_mb": vram,
                          "steps": steps, "seed": seed}, ensure_ascii=False))
        return

    steps = a.steps or 30
    wf = wf_video(a.prompt, a.neg, a.width, a.height, a.length, steps, seed,
                  "qqbot/tmp/vidframes", a.shift, a.cfg, a.start_image)
    images, elapsed, vram = run_workflow(wf, timeout_s=5400)
    if not images:
        raise RuntimeError("no frames in history")
    frames = sorted(images, key=lambda x: x["filename"])
    tmpdir = os.path.join(os.path.dirname(a.out), "_frames_%d" % int(time.time()))
    os.makedirs(tmpdir, exist_ok=True)
    for i, img in enumerate(frames):
        with open(os.path.join(tmpdir, "f%05d.png" % i), "wb") as f:
            f.write(fetch_image(img))
    cmd = [FFMPEG, "-y", "-framerate", str(a.fps), "-i", os.path.join(tmpdir, "f%05d.png"),
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", a.out]
    subprocess.run(cmd, check=True, capture_output=True, text=True)
    print(json.dumps({"ok": True, "out": os.path.abspath(a.out), "frames": len(frames),
                      "width": a.width, "height": a.height, "fps": a.fps,
                      "seconds_gen": round(elapsed, 2), "vram_peak_mb": vram,
                      "bytes": os.path.getsize(a.out), "steps": steps, "seed": seed,
                      "frames_dir": tmpdir}, ensure_ascii=False))


if __name__ == "__main__":
    main()
