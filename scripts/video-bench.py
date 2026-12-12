# -*- coding: utf-8 -*-
"""video-bench.py —— Wan2.2 TI2V-5B 视频链路对照测试（第四阶段 P3/P4）。

为什么不直接改 gen-video.py：那个是生产入口（CLI 契约写死一行 JSON），
对照实验要换 VAE 解码方式 / 权重精度 / 文本塔位置再拼回来比，这些东西
不该塞进生产脚本。这里是一条独立的、可重复的测量管道。

链路（2026-12-08 读本机 ComfyUI 0.4.0 源码确认，不是照抄上游文档）：
  nodes.py        UNETLoader(weight_dtype) / CLIPLoader(device) / VAELoader
  comfy/sd.py     Wan2.2 VAE: upscale_ratio=(4,16,16) → 空间 16x、时间 4x
                  memory_used_decode = 8000*h*w*(16*16)*dtype  ← 整段解码按这个估显存
  wan/vae2_2.py   WanVAE.decode(z) 逐 latent 帧流式解，feat_cache 跨帧保留，
                  输出 torch.cat 全量拼起来 → 帧数越多峰值越高（这就是「整段 Decode」）
  nodes.py        VAEDecodeTiled 支持 tile_size/overlap + temporal_size/temporal_overlap
                  （空间分块与时间分块是两件事，必须分开测）

用法：
  python scripts/video-bench.py --label base --frames 49 --w 704 --h 480 --steps 20
  python scripts/video-bench.py --label tiled --decode tiled --tile 512 --overlap 64
  python scripts/video-bench.py --label fp8+cpu-te --unet-dtype fp8_e4m3fn --clip-device cpu

输出：一行 JSON（含逐节点耗时、显存峰值、RAM 峰值、产物大小），可选 --json 落盘。
"""
import argparse
import json
import os
import random
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

HOST = os.environ.get("COMFY_URL", "http://127.0.0.1:8191")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FFMPEG = os.environ.get("FFMPEG") or os.path.join(ROOT, "bin", "ffmpeg", "ffmpeg.exe")
LOG = os.path.join(ROOT, "logs", "comfyui8191.log")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import gpu_job
except Exception:  # noqa: BLE001
    gpu_job = None

UNET = "wan2.2_ti2v_5B_fp16.safetensors"
TE = "umt5_xxl_fp16.safetensors"
VAE = "wan2.2_vae.safetensors"
NEG = "色调艳丽, 过曝, 静态, 细节模糊不清, 字幕, 画面整体发灰"

NODE_LABEL = {
    "1": "unet_load", "2": "clip_load", "3": "vae_load", "4": "model_sampling",
    "5": "encode_pos", "6": "encode_neg", "7": "i2v_latent", "8": "sampler",
    "9": "vae_decode", "10": "create_video", "11": "save_video",
}


def http_raw(path, data=None, timeout=60):
    req = urllib.request.Request(
        HOST + path,
        data=None if data is None else json.dumps(data).encode("utf-8"),
        headers={} if data is None else {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def http(path, data=None, timeout=60):
    return http_raw(path, data, timeout).decode("utf-8", "replace")


def vram_used():
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10).stdout.strip().splitlines()
        return int(out[0]) if out else 0
    except Exception:
        return 0


class Sampler(threading.Thread):
    """显存 / 内存采样。1 Hz：nvidia-smi 本身要 ~100ms，太密会挤占 CPU。"""

    def __init__(self):
        super().__init__(daemon=True)
        self.peak_vram = 0
        self.peak_ram = 0
        self.series = []
        self.stop_flag = False
        self.t0 = 0.0
        self._ps = None
        try:
            import psutil
            self._ps = psutil
        except Exception:
            self._ps = None

    def ram_used_mb(self):
        if self._ps is None:
            return 0
        try:
            m = self._ps.virtual_memory()
            return int((m.total - m.available) / 1048576)
        except Exception:
            return 0

    def run(self):
        while not self.stop_flag:
            v = vram_used()
            r = self.ram_used_mb()
            self.peak_vram = max(self.peak_vram, v)
            self.peak_ram = max(self.peak_ram, r)
            self.series.append([round(time.time() - self.t0, 1), v, r])
            time.sleep(1.0)


class WsWatch(threading.Thread):
    """按节点记时间：ComfyUI 的 executing 事件会带 node id，比轮询 /history 精确。"""

    def __init__(self, client_id):
        super().__init__(daemon=True)
        self.client_id = client_id
        self.starts = {}
        self.order = []
        self.t0 = time.time()
        self.error = ""
        self.done = False

    def run(self):
        try:
            from websockets.sync.client import connect
        except Exception:
            return
        url = HOST.replace("http://", "ws://") + "/ws?clientId=" + self.client_id
        try:
            with connect(url, open_timeout=10, max_size=None) as ws:
                while not self.done:
                    raw = ws.recv(timeout=600)
                    if isinstance(raw, bytes):
                        continue
                    msg = json.loads(raw)
                    t = msg.get("type")
                    d = msg.get("data") or {}
                    if t == "executing" and d.get("node"):
                        nid = str(d["node"])
                        if nid not in self.starts:
                            self.starts[nid] = round(time.time() - self.t0, 2)
                            self.order.append(nid)
                    elif t == "execution_error":
                        self.error = json.dumps(d, ensure_ascii=False)[:400]
                        self.done = True
                    elif t == "execution_success":
                        self.done = True
        except Exception as e:  # noqa: BLE001
            self.error = "ws: %s" % e


def workflow(prompt, w, h, frames, steps, seed, cfg, shift, fps,
             decode="full", tile=512, overlap=64, temporal_size=64, temporal_overlap=8,
             unet_dtype="default", clip_device="default"):
    wf = {
        "1": {"class_type": "UNETLoader",
              "inputs": {"unet_name": UNET, "weight_dtype": unet_dtype}},
        "2": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": TE, "type": "wan", "device": clip_device}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "4": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["1", 0], "shift": shift}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": NEG}},
        "7": {"class_type": "Wan22ImageToVideoLatent",
              "inputs": {"vae": ["3", 0], "width": w, "height": h,
                         "length": frames, "batch_size": 1}},
        "8": {"class_type": "KSampler",
              "inputs": {"model": ["4", 0], "positive": ["5", 0], "negative": ["6", 0],
                         "latent_image": ["7", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "uni_pc", "scheduler": "simple",
                         "denoise": 1.0}},
        "10": {"class_type": "CreateVideo", "inputs": {"images": ["9", 0], "fps": fps}},
        "11": {"class_type": "SaveVideo",
               "inputs": {"video": ["10", 0], "filename_prefix": "qqbot/bench",
                          "format": "mp4", "codec": "h264"}},
    }
    if decode == "tiled":
        wf["9"] = {"class_type": "VAEDecodeTiled",
                   "inputs": {"samples": ["8", 0], "vae": ["3", 0], "tile_size": tile,
                              "overlap": overlap, "temporal_size": temporal_size,
                              "temporal_overlap": temporal_overlap}}
    else:
        wf["9"] = {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}}
    return wf


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="run")
    ap.add_argument("--prompt", default="一只小鲸鱼在雨后的城市上空缓缓游过，云层逆光，电影感镜头，浅景深")
    ap.add_argument("--w", type=int, default=704)
    ap.add_argument("--h", type=int, default=480)
    ap.add_argument("--frames", type=int, default=49)
    ap.add_argument("--fps", type=float, default=24.0)
    ap.add_argument("--steps", type=int, default=20)
    ap.add_argument("--cfg", type=float, default=5.0)
    ap.add_argument("--shift", type=float, default=8.0)
    ap.add_argument("--seed", type=int, default=12345)
    ap.add_argument("--decode", choices=["full", "tiled"], default="full")
    ap.add_argument("--tile", type=int, default=512)
    ap.add_argument("--overlap", type=int, default=64)
    ap.add_argument("--temporal-size", type=int, default=64)
    ap.add_argument("--temporal-overlap", type=int, default=8)
    ap.add_argument("--unet-dtype", default="default")
    ap.add_argument("--clip-device", default="default")
    ap.add_argument("--credential", choices=["on", "off"], default="on")
    ap.add_argument("--timeout", type=int, default=3600)
    ap.add_argument("--out", default="")
    ap.add_argument("--json", default="")
    a = ap.parse_args()

    os.makedirs(os.path.join(ROOT, "out", "video"), exist_ok=True)

    job = None
    if a.credential == "on" and gpu_job is not None:
        job = gpu_job.acquire("video", ttl_s=max(1800, a.timeout + 600))
        if not job.get("ok"):
            sys.stderr.write("[video-bench] 凭证失败：%s（degraded=%s）\n"
                             % (job.get("message") or job.get("error"), job.get("degraded")))

    sampler = Sampler()
    sampler.start()
    sampler.t0 = time.time()
    cid = "bench-%d-%d" % (int(time.time()), random.randint(1000, 9999))
    watch = WsWatch(cid)
    watch.start()

    wf = workflow(a.prompt, a.w, a.h, a.frames, a.steps, a.seed, a.cfg, a.shift, a.fps,
                  a.decode, a.tile, a.overlap, a.temporal_size, a.temporal_overlap,
                  a.unet_dtype, a.clip_device)
    vram_before = vram_used()
    ram_before = sampler.ram_used_mb()
    t0 = time.time()
    result = {"label": a.label, "ok": False}
    try:
        r = json.loads(http("/prompt", {"prompt": wf, "client_id": cid}, timeout=120))
        pid = r.get("prompt_id")
        if not pid:
            raise RuntimeError("提交被拒: %s" % json.dumps(r, ensure_ascii=False)[:800])
        hist = None
        while time.time() - t0 < a.timeout:
            time.sleep(2)
            try:
                h = json.loads(http("/history/%s" % pid, timeout=30))
            except Exception:
                continue
            if pid in h:
                hist = h[pid]
                break
        if hist is None:
            raise RuntimeError("超时 %ds" % a.timeout)
        st = hist.get("status") or {}
        if st.get("status_str") == "error":
            raise RuntimeError("执行错误: %s" % json.dumps(st, ensure_ascii=False)[:800])

        total = time.time() - t0
        files = []
        for node in (hist.get("outputs") or {}).values():
            for key in ("videos", "gifs", "images"):
                for item in node.get(key) or []:
                    fn = item.get("filename")
                    if not fn:
                        continue
                    q = "/view?" + urllib.parse.urlencode({
                        "filename": fn, "subfolder": item.get("subfolder", ""),
                        "type": item.get("type", "output")})
                    raw = http_raw(q, timeout=300)
                    path = a.out or os.path.join(
                        ROOT, "out", "video", "%s-%s" %
                        (time.strftime("%Y%m%d-%H%M%S"), os.path.basename(fn)))
                    with open(path, "wb") as f:
                        f.write(raw)
                    files.append({"path": path, "mb": round(len(raw) / 1048576.0, 2)})
                    break
        result.update({
            "ok": True, "seconds": round(total, 1), "files": files,
            "vram_before_mb": vram_before, "vram_peak_mb": sampler.peak_vram,
            "vram_end_mb": vram_used(),
            "ram_before_mb": ram_before, "ram_peak_mb": sampler.peak_ram,
            "nodes": {NODE_LABEL.get(k, k): v for k, v in watch.starts.items()},
            "node_order": [NODE_LABEL.get(x, x) for x in watch.order],
            "cfg": {"w": a.w, "h": a.h, "frames": a.frames, "fps": a.fps,
                    "steps": a.steps, "cfg": a.cfg, "shift": a.shift, "seed": a.seed,
                    "decode": a.decode, "tile": a.tile, "overlap": a.overlap,
                    "temporal_size": a.temporal_size,
                    "temporal_overlap": a.temporal_overlap,
                    "unet_dtype": a.unet_dtype, "clip_device": a.clip_device},
        })
        if watch.error:
            result["ws_error"] = watch.error
    except Exception as e:  # noqa: BLE001
        result.update({"ok": False, "error": str(e)[:800],
                       "seconds": round(time.time() - t0, 1),
                       "vram_peak_mb": sampler.peak_vram, "ram_peak_mb": sampler.peak_ram})
    finally:
        sampler.stop_flag = True
        watch.done = True
        if job is not None:
            gpu_job.release(job.get("token"), reason="video-bench:%s" % a.label)

    result["series_tail"] = sampler.series[-10:]
    line = json.dumps(result, ensure_ascii=False)
    if a.json:
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
    print(line)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
