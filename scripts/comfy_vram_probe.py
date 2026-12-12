# -*- coding: utf-8 -*-
"""comfy_vram_probe.py -- measure ComfyUI VRAM/RAM before, during and after a job.

Why this exists: the 22 GB card is shared between Strata (local LLM) and ComfyUI.
Every comparison in this project needs the same yardstick, so this script samples
`nvidia-smi memory.used` plus system RAM on a timer around one job and prints one
JSON line. All numbers are measured, none are estimated.

Modes
  gen       run the production draw workflow (28 steps -> latent 1.2x -> 6 steps
            denoise 0.42 -> 4x-UltraSharp -> scale by 0.3509) and report VRAM.
  unload    POST /free {"unload_models": true} then push a no-op prompt so the
            worker actually consumes the flag (see note below).
  unloadall POST /free {"unload_models": true, "free_memory": true} + no-op prompt.
  status    just print the current VRAM / RAM.

Note on /free in ComfyUI 0.4.0 (why a prompt is required):
  server.py post_free() only sets a flag on the queue; the flag is read inside
  prompt_worker() *after* q.get() returns. With an idle queue that means the flag
  can sit unread for up to 1000 s. Sending a tiny model-free prompt (EmptyImage ->
  SaveImage) forces one loop iteration, so the unload happens immediately.
  A no-op prompt is used on purpose: it must not load any weights itself.
"""
import argparse
import ctypes
import json
import sys
import threading
import time
import urllib.request

HOST = "127.0.0.1"
PORT = 8191


class MemSampler(threading.Thread):
    """Samples GPU used memory and system RAM used, keeps the peak."""

    def __init__(self, interval=0.3):
        super().__init__(daemon=True)
        self.interval = interval
        self.stop_flag = False
        self.vram_first = None
        self.vram_peak = 0
        self.ram_first = None
        self.ram_peak = 0

    @staticmethod
    def vram_used_mib():
        import subprocess
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15).stdout.strip().splitlines()
        return int(out[0]) if out else 0

    @staticmethod
    def ram_used_mib():
        class MS(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        st = MS()
        st.dwLength = ctypes.sizeof(MS)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))
        return int((st.ullTotalPhys - st.ullAvailPhys) / (1024 * 1024)), int(st.ullTotalPhys / (1024 * 1024))

    def run(self):
        while not self.stop_flag:
            v = self.vram_used_mib()
            r, _ = self.ram_used_mib()
            if self.vram_first is None:
                self.vram_first = v
                self.ram_first = r
            self.vram_peak = max(self.vram_peak, v)
            self.ram_peak = max(self.ram_peak, r)
            time.sleep(self.interval)

    def stop(self):
        self.stop_flag = True
        self.join(timeout=3)


def post(path, payload, timeout=60):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request("http://%s:%d%s" % (HOST, PORT, path), data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode("utf-8")
        return r.status, (json.loads(body) if body.strip() else {})


def get(path, timeout=60):
    with urllib.request.urlopen("http://%s:%d%s" % (HOST, PORT, path), timeout=timeout) as r:
        body = r.read().decode("utf-8")
        return json.loads(body) if body.strip() else {}


def wait_done(prompt_id, timeout_s):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        hist = get("/history/%s" % prompt_id)
        if prompt_id in hist:
            st = hist[prompt_id].get("status", {})
            return st.get("status_str", "unknown"), hist[prompt_id].get("outputs", {})
        time.sleep(1.0)
    return "timeout", {}


def flush_prompt():
    """Model-free prompt: forces one prompt_worker loop iteration."""
    return {
        "1": {"class_type": "EmptyImage", "inputs": {"width": 64, "height": 64, "batch_size": 1, "color": 0}},
        "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": "qqbot/flush"}},
    }


def wf_draw(prompt, seed, steps=28, refine_steps=6, refine_denoise=0.42, upscale_by=1.2,
            upscaler="4x-UltraSharp.pth", final_scale=0.3509, width=1216, height=832, guidance=4.5):
    """Mirror of comfyFluxWorkflow() in draw-core.mjs (two-pass + 4x upscale)."""
    wf = {
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": "flux1-krea-dev-Q8_0.gguf"}},
        "2": {"class_type": "DualCLIPLoaderGGUF",
              "inputs": {"clip_name1": "clip_l.safetensors", "clip_name2": "t5-v1_1-xxl-encoder-Q8_0.gguf",
                         "type": "flux"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["2", 0]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"text": "", "clip": ["2", 0]}},
        "6": {"class_type": "EmptySD3LatentImage", "inputs": {"width": width, "height": height, "batch_size": 1}},
        "7": {"class_type": "KSampler",
              "inputs": {"model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0],
                         "seed": seed, "steps": steps, "cfg": 1, "sampler_name": "euler",
                         "scheduler": "simple", "denoise": 1}},
    }
    if guidance > 0:
        wf["10"] = {"class_type": "FluxGuidance", "inputs": {"conditioning": ["4", 0], "guidance": guidance}}
        wf["7"]["inputs"]["positive"] = ["10", 0]
    wf["20"] = {"class_type": "LatentUpscaleBy",
                "inputs": {"samples": ["7", 0], "upscale_method": "bislerp", "scale_by": upscale_by}}
    wf["21"] = {"class_type": "KSampler",
                "inputs": {"model": ["1", 0], "positive": wf["7"]["inputs"]["positive"], "negative": ["5", 0],
                           "latent_image": ["20", 0], "seed": seed + 1, "steps": refine_steps, "cfg": 1,
                           "sampler_name": "euler", "scheduler": "simple", "denoise": refine_denoise}}
    wf["8"] = {"class_type": "VAEDecode", "inputs": {"samples": ["21", 0], "vae": ["3", 0]}}
    if upscaler:
        wf["30"] = {"class_type": "UpscaleModelLoader", "inputs": {"model_name": upscaler}}
        wf["31"] = {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["30", 0], "image": ["8", 0]}}
        wf["32"] = {"class_type": "ImageScaleBy",
                    "inputs": {"image": ["31", 0], "upscale_method": "lanczos", "scale_by": final_scale}}
        wf["9"] = {"class_type": "SaveImage", "inputs": {"images": ["32", 0], "filename_prefix": "qqbot/probe"}}
    else:
        wf["9"] = {"class_type": "SaveImage", "inputs": {"images": ["8", 0], "filename_prefix": "qqbot/probe"}}
    return wf


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["gen", "unload", "unloadall", "status"])
    ap.add_argument("--prompt", default="a cute round fish mascot sitting on a wooden desk beside a warm desk lamp, "
                                       "soft window light, highly detailed scales, shallow depth of field, cinematic, "
                                       "anime illustration, best quality, clean line art, soft lighting, cute, "
                                       "highly detailed face")
    ap.add_argument("--seed", type=int, default=787889326)
    ap.add_argument("--steps", type=int, default=28)
    ap.add_argument("--refine-steps", type=int, default=6)
    ap.add_argument("--refine-denoise", type=float, default=0.42)
    ap.add_argument("--two-pass", type=int, default=1)
    ap.add_argument("--upscale", default="4x-UltraSharp.pth")
    ap.add_argument("--upscale-by", type=float, default=1.2)
    ap.add_argument("--final-scale", type=float, default=0.3509)
    ap.add_argument("--width", type=int, default=1216)
    ap.add_argument("--height", type=int, default=832)
    ap.add_argument("--timeout", type=int, default=1800)
    ap.add_argument("--settle", type=float, default=6.0, help="seconds to keep sampling after the job ends")
    ap.add_argument("--wait-only", action="store_true", help="skip the job, only sample idle memory")
    a = ap.parse_args()

    s = MemSampler()
    out = {"mode": a.mode, "ts": time.strftime("%Y-%m-%d %H:%M:%S")}
    s.start()
    time.sleep(1.5)

    if a.mode == "status":
        s.stop()
        used, total = MemSampler.ram_used_mib()
        out.update({"vram_used_mib": MemSampler.vram_used_mib(),
                    "ram_used_mib": used, "ram_total_mib": total})
        print(json.dumps(out, ensure_ascii=False))
        return

    t0 = time.time()
    try:
        if a.mode == "gen":
            wf = wf_draw(a.prompt, a.seed, a.steps, a.refine_steps if a.two_pass else 0,
                         a.refine_denoise, a.upscale_by, a.upscale,
                         a.final_scale if a.two_pass else 1.0, a.width, a.height)
            if not a.two_pass:
                wf.pop("20", None)
                wf.pop("21", None)
                wf["8"]["inputs"]["samples"] = ["7", 0]
            status, payload = post("/prompt", {"prompt": wf, "client_id": "qqbot-probe"})
            pid = payload.get("prompt_id")
            out["prompt_id"] = pid
            out["submit_status"] = status
            result, outputs = wait_done(pid, a.timeout)
            out["result"] = result
            imgs = []
            for node_out in outputs.values():
                for im in node_out.get("images", []):
                    imgs.append(im.get("filename"))
            out["images"] = imgs
        elif a.mode in ("unload", "unloadall"):
            free_body = {"unload_models": True, "free_memory": (a.mode == "unloadall")}
            try:
                st, _ = post("/free", free_body)
                out["free_http"] = st
            except urllib.error.HTTPError as e:
                out["free_http"] = e.code
                out["free_error"] = e.read().decode("utf-8", "replace")[:200]
            status, payload = post("/prompt", {"prompt": flush_prompt(), "client_id": "qqbot-probe"})
            pid = payload.get("prompt_id")
            result, _ = wait_done(pid, 120)
            out["flush_prompt"] = result
    finally:
        # sample a little longer so the drop after completion is captured
        time.sleep(a.settle)
        s.stop()

    used, total = MemSampler.ram_used_mib()
    out.update({
        "wall_s": round(time.time() - t0, 2),
        "vram_before_mib": s.vram_first,
        "vram_peak_mib": s.vram_peak,
        "vram_after_mib": MemSampler.vram_used_mib(),
        "ram_before_mib": s.ram_first,
        "ram_peak_mib": s.ram_peak,
        "ram_after_mib": used,
        "ram_total_mib": total,
    })
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    sys.exit(main())
