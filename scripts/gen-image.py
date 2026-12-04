# -*- coding: utf-8 -*-
"""gen-image.py —— 本地出图（ComfyUI + FLUX.1-schnell GGUF），零云 token。

用法:
  python scripts/gen-image.py -p "a cat astronaut, cinematic" -o F:\\qqbot\\data\\out\\cat.png
  python scripts/gen-image.py -p "..." --w 1216 --h 832 --steps 4 --seed 42
  python scripts/gen-image.py -p "..." --start      # 端口没起就先拉起来
  python scripts/gen-image.py --status              # 只看服务状态

被谁调用:
  - 人：桌面「本地出图」快捷方式
  - DSH / qqbot：直接命令行或 HTTP(127.0.0.1:8191/prompt)
输出: 默认保存到 F:\\qqbot\\data\\out\\img-<时间戳>.png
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


def out_dir(kind="image"):
    """统一产出目录（2026-11-28）：F:\\qqbot\\out\\<kind>\\<yyyy-MM>\\ —— 和本地模型/SD 同一个出口。"""
    d = os.path.join(ROOT, "out", kind, time.strftime("%Y-%m"))
    os.makedirs(d, exist_ok=True)
    return d

CLIP_L = "clip_l.safetensors"
T5_Q5 = "t5-v1_1-xxl-encoder-Q5_K_M.gguf"
T5_Q8 = "t5-v1_1-xxl-encoder-Q8_0.gguf"
VAE = "ae.safetensors"

# 模型档位：schnell=4 步快出；dev=Q4 起步；dev8/krea=Q8 画质档（2080Ti 22G 跑得下）；
# qwen=Qwen-Image-2512（20B DiT，Q4_K_M GGUF，中文/文字/审美明显强于 FLUX，慢一些）
MODELS = {
    "schnell": {"unet": "flux1-schnell-Q6_K.gguf", "t5": T5_Q5,
                "steps": 4, "guidance": 0.0, "w": 1024, "h": 1024},
    "dev":     {"unet": "flux1-dev-Q4_K_S.gguf", "t5": T5_Q5,
                "steps": 20, "guidance": 3.5, "w": 1216, "h": 832},
    "dev8":    {"unet": "flux1-dev-Q8_0.gguf", "t5": T5_Q8,
                "steps": 24, "guidance": 3.5, "w": 1216, "h": 832},
    "krea":    {"unet": "flux1-krea-dev-Q8_0.gguf", "t5": T5_Q8,
                "steps": 28, "guidance": 4.5, "w": 1216, "h": 832},
    "qwen":    {"arch": "qwen", "unet": "qwen-image-2512-Q4_K_M.gguf",
                "te": "qwen_2.5_vl_7b_fp8_scaled.safetensors",
                "vae": "qwen_image_vae.safetensors",
                "steps": 20, "cfg": 2.5, "shift": 3.1, "w": 1024, "h": 1024},
}


def gpu_temp():
    """读一次显卡温度/风扇，读不到返回 None（不打扰主流程）。"""
    try:
        import subprocess
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=temperature.gpu,fan.speed", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10, creationflags=0x08000000)
        t, f = out.stdout.strip().split(",")
        return int(float(t)), int(float(f))
    except Exception:
        return None


def cool_down(idle_temp=55):
    """任务结束回归：默认**不碰风扇**（只有显式开了 QQBOT_FAN_TASK 才成对恢复）。"""
    if os.environ.get("QQBOT_FAN_TASK", "") not in ("1", "true", "yes", "on"):
        return
    import subprocess
    script = os.path.join(ROOT, "scripts", "gpu-mode.py")
    if not os.path.exists(script):
        return
    print("[gen-image] 收尾：风扇回自动 + 卸显存 + 等温度 <= %dC ..." % idle_temp)
    try:
        subprocess.run([sys.executable, script, "--restore", "--idle-temp", str(idle_temp)],
                       timeout=240, creationflags=0x08000000)
    except Exception as e:
        print("[gen-image] 收尾跳过: %s" % e)


def task_boost():
    """任务开始：**默认不动风扇**（2026-12-02 主人反馈：空转风扇很吵，别替他做决定）。

    需要拉高风扇时显式给环境变量 QQBOT_FAN_TASK=1（或在自己脚本里先跑 fan-mode.py --task）。
    """
    if os.environ.get("QQBOT_FAN_TASK", "") not in ("1", "true", "yes", "on"):
        return
    import subprocess
    script = os.path.join(ROOT, "scripts", "gpu-mode.py")
    if not os.path.exists(script):
        return
    try:
        subprocess.run([sys.executable, script, "--task"], timeout=30,
                       creationflags=0x08000000)
    except Exception:
        pass


def fan_task_again():
    """过热兜底：采样时发现风扇被打回日常档，就再用 fan-mode 压一次任务档。"""
    import subprocess
    script = os.path.join(ROOT, "scripts", "fan-mode.py")
    if not os.path.exists(script):
        return
    try:
        subprocess.run([sys.executable, script, "--task"], timeout=60,
                       creationflags=0x08000000)
    except Exception as e:
        print("[gen-image] 重新压任务档失败: %s" % e)


def http(path, data=None, timeout=30):
    url = HOST + path
    body = None
    headers = {}
    if data is not None:
        body = json.dumps(data).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def alive(timeout=3):
    try:
        http("/system_stats", timeout=timeout)
        return True
    except Exception:
        return False


def ensure_started(wait_sec=180):
    if alive():
        return True
    runner = os.path.join(ROOT, "services", "comfyui", "run_comfy.py")
    if not os.path.exists(runner):
        print("[gen-image] ComfyUI 未运行，且找不到 %s" % runner)
        return False
    print("[gen-image] ComfyUI 未运行，正在后台启动（最多等 %ds）..." % wait_sec)
    # detached + run_comfy.py 自己写日志：WMI/wscript 那条路在非交互会话下会静默失败。
    # 只用 DETACHED_PROCESS(0x8)，别叠加 CREATE_NO_WINDOW（语义冲突）。
    import subprocess
    try:
        subprocess.Popen([sys.executable, runner],
                         creationflags=0x00000008,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, close_fds=True)
    except Exception as e:
        print("[gen-image] 拉起 ComfyUI 失败: %s" % e)
        return False
    t0 = time.time()
    while time.time() - t0 < wait_sec:
        time.sleep(3)
        if alive():
            print("[gen-image] ComfyUI 已就绪 (%.0fs)" % (time.time() - t0))
            return True
    print("[gen-image] 等待超时，看日志 F:\\qqbot\\logs\\comfyui8191.log")
    return False


def free_ollama():
    """出图前把 Ollama 的模型请出显存（22GB 卡上 FLUX 要 ~11GB，叠不住）。"""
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


def build_workflow(prompt, neg, w, h, steps, seed, cfg, unet, guidance=0.0, t5=T5_Q5,
                   init_name="", denoise=1.0):
    wf = {
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": unet}},
        "2": {"class_type": "DualCLIPLoaderGGUF",
              "inputs": {"clip_name1": CLIP_L, "clip_name2": t5, "type": "flux"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": neg}},
        "6": {"class_type": "EmptySD3LatentImage",
              "inputs": {"width": w, "height": h, "batch_size": 1}},
        "7": {"class_type": "KSampler",
              "inputs": {"model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0],
                         "latent_image": ["6", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                         "denoise": 1.0}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["7", 0], "vae": ["3", 0]}},
        "9": {"class_type": "SaveImage",
              "inputs": {"images": ["8", 0], "filename_prefix": "qqbot/gen"}},
    }
    if guidance > 0:
        # FLUX dev 不是蒸馏模型：cfg 保持 1.0，真正的「提示词遵循强度」由 FluxGuidance
        # 注入到 conditioning 里（官方 dev 工作流就是 cfg=1 + guidance=3.5）。
        wf["10"] = {"class_type": "FluxGuidance",
                    "inputs": {"conditioning": ["4", 0], "guidance": guidance}}
        wf["7"]["inputs"]["positive"] = ["10", 0]
    if init_name:
        # img2img（2026-11-29）：同一角色换衣服/加细节时，用原立绘当底图，
        #   denoise 越低越像原图（0.45~0.6 = 保留姿势与脸，只改衣服/质感）。
        wf["11"] = {"class_type": "LoadImage", "inputs": {"image": init_name}}
        wf["12"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["11", 0], "vae": ["3", 0]}}
        wf["7"]["inputs"]["latent_image"] = ["12", 0]
        wf["7"]["inputs"]["denoise"] = float(denoise)
    return wf


def build_qwen_workflow(prompt, neg, w, h, steps, seed, cfg, unet, te, vae, shift=3.1,
                        init_name="", denoise=1.0):
    """Qwen-Image-2512（DiT，20B）：UNET(GGUF) + qwen2.5-vl 文本塔 + qwen_image vae。

    与 FLUX 的差别（别照抄 FLUX 那套）：
      · 文本塔是 qwen_2.5_vl_7b，CLIPLoader 的 type 必须写 "qwen_image"（不是 flux）
      · 官方模板在 UNET 后接 ModelSamplingAuraFlow(shift=3.1)，去掉它画面会发灰/过饱和
      · cfg 走真 classifier-free（2.5~3.0），**不用** FluxGuidance
      · 负向一般留空即可；中文提示词原生支持，不用硬翻英文
    """
    return {
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": unet}},
        "2": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": te, "type": "qwen_image", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": vae}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": neg}},
        "6": {"class_type": "EmptySD3LatentImage",
              "inputs": {"width": w, "height": h, "batch_size": 1}},
        "7": {"class_type": "ModelSamplingAuraFlow",
              "inputs": {"model": ["1", 0], "shift": shift}},
        "8": {"class_type": "KSampler",
              "inputs": {"model": ["7", 0], "positive": ["4", 0], "negative": ["5", 0],
                         "latent_image": ["6", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                         "denoise": 1.0}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage",
               "inputs": {"images": ["9", 0], "filename_prefix": "qqbot/gen"}},
    }


def _with_img2img(wf, init_name, denoise, latent_node="6", sampler_node="8", vae_node="3", encode_id="11", load_id="12"):
    """把空 latent 换成「原图 → VAEEncode」，实现 img2img（保留角色与姿势）。"""
    if not init_name:
        return wf
    wf[load_id] = {"class_type": "LoadImage", "inputs": {"image": init_name}}
    wf[encode_id] = {"class_type": "VAEEncode", "inputs": {"pixels": [load_id, 0], "vae": [vae_node, 0]}}
    wf[sampler_node]["inputs"]["latent_image"] = [encode_id, 0]
    wf[sampler_node]["inputs"]["denoise"] = float(denoise)
    return wf


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--prompt", default="")
    ap.add_argument("-n", "--negative", default="")
    ap.add_argument("-o", "--out", default="")
    ap.add_argument("--w", type=int, default=0)
    ap.add_argument("--h", type=int, default=0)
    ap.add_argument("--model", choices=list(MODELS), default="schnell",
                    help="schnell=4步快出；dev=Q4画质档；dev8=FLUX dev Q8 最高画质；"
                         "krea=FLUX.1-Krea-dev Q8（审美更好）；qwen=Qwen-Image-2512（中文/文字/审美最强）")
    ap.add_argument("--t5", default="", help="覆盖文本编码器（默认按模型档位自动选 Q5/Q8）")
    ap.add_argument("--steps", type=int, default=0)
    ap.add_argument("--cfg", type=float, default=0.0)
    ap.add_argument("--guidance", type=float, default=0.0,
                    help="FLUX dev 的 FluxGuidance 强度，默认 3.5（schnell 不用）")
    ap.add_argument("--seed", type=int, default=-1)
    ap.add_argument("--init", default="", help="img2img 底图（本机路径）；用于同一角色换衣服/加细节")
    ap.add_argument("--denoise", type=float, default=0.55, help="img2img 改动幅度：0.35 只修细节，0.6 换衣服，0.8 接近重画")
    ap.add_argument("--start", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--no-cool", action="store_true", help="出完不自动冷却（连续批量出图时用）")
    ap.add_argument("--json", action="store_true", help="结束时打印一行 JSON（给 ai-toolkit / agent 解析）")
    a = ap.parse_args()

    prof = MODELS[a.model]
    is_qwen = prof.get("arch") == "qwen"
    is_dev = a.model != "schnell" and not is_qwen
    if a.steps <= 0:
        a.steps = prof["steps"]
    if a.cfg <= 0:
        # dev/krea 用 FluxGuidance（cfg 固定 1.0）；qwen 走真 CFG
        a.cfg = 2.5 if is_qwen else 1.0
    if a.guidance <= 0 and is_dev:
        a.guidance = prof["guidance"]
    if a.w <= 0:
        a.w = prof["w"]
    if a.h <= 0:
        a.h = prof["h"]
    unet = prof["unet"]
    t5 = a.t5 or prof.get("t5", "")

    if a.status:
        ok = alive()
        print("comfyui %s -> %s" % (HOST, "UP" if ok else "DOWN"))
        if ok:
            print(http("/system_stats").decode("utf-8"))
        return 0 if ok else 1

    if not a.prompt:
        print("需要 -p 提示词（或 --status）")
        return 2

    if not (alive() or (a.start and ensure_started())):
        print("[gen-image] ComfyUI 不可用。先运行 F:\\qqbot\\services\\comfyui\\start_comfyui_8191.bat")
        return 3

    seed = a.seed if a.seed >= 0 else random.randint(1, 2 ** 31 - 1)
    free_ollama()
    task_boost()
    init_name = ""
    if a.init:
        # ComfyUI 的 LoadImage 只认它自己 input/ 目录里的文件名 → 先拷进去
        src = os.path.abspath(a.init)
        if not os.path.exists(src):
            print("[gen-image] 底图不存在: %s" % src)
            return 7
        in_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                              "services", "comfyui", "ComfyUI", "input")
        try:
            os.makedirs(in_dir, exist_ok=True)
            init_name = "qqbot-init-" + os.path.basename(src).replace(" ", "_")
            import shutil
            shutil.copyfile(src, os.path.join(in_dir, init_name))
        except Exception as e:
            print("[gen-image] 拷贝底图失败: %s" % e)
            return 7
    # 底图尺寸优先：img2img 时 latent 来自底图，--w/--h 不生效（枚举值仍会打日志）
    wf = (build_qwen_workflow(a.prompt, a.negative, a.w, a.h, a.steps, seed, a.cfg,
                              unet, prof["te"], prof["vae"], prof.get("shift", 3.1))
          if is_qwen else
          build_workflow(a.prompt, a.negative, a.w, a.h, a.steps, seed, a.cfg, unet,
                         a.guidance, t5))
    wf = _with_img2img(wf, init_name, a.denoise,
                       sampler_node="8" if is_qwen else "7",
                       vae_node="3", encode_id="13", load_id="14")
    cid = "gen-%d-%d" % (int(time.time()), random.randint(1000, 9999))
    resp = json.loads(http("/prompt", {"prompt": wf, "client_id": cid}).decode("utf-8"))
    pid = resp.get("prompt_id")
    if not pid:
        print("[gen-image] 提交失败: %s" % resp)
        return 4
    print("[gen-image] queued prompt_id=%s model=%s seed=%d size=%dx%d steps=%d cfg=%.1f"
          % (pid, a.model, seed, a.w, a.h, a.steps, a.cfg))

    t0 = time.time()
    hist = None
    peak_t = peak_f = 0
    last_sample = 0.0
    last_boost = t0
    while time.time() - t0 < a.timeout:
        time.sleep(2)
        if time.time() - last_sample > 8:
            last_sample = time.time()
            gt = gpu_temp()
            if gt:
                peak_t, peak_f = max(peak_t, gt[0]), max(peak_f, gt[1])
                if gt[0] >= 83:
                    print("[gen-image] 温度 %dC 偏高（风扇 %d%%）" % gt)
                    if gt[1] < 45 and time.time() - last_boost > 60:
                        last_boost = time.time()
                        fan_task_again()
        try:
            h = json.loads(http("/history/%s" % pid).decode("utf-8"))
        except Exception:
            continue
        if pid in h:
            hist = h[pid]
            break
    if not hist:
        print("[gen-image] 超时未完成，检查 F:\\qqbot\\logs\\comfyui8191.log")
        return 5
    if peak_t:
        print("[gen-image] 生成期间峰值温度 %dC / 风扇 %d%%" % (peak_t, peak_f))

    outs = hist.get("outputs", {})
    saved = []
    for node in outs.values():
        for img in node.get("images", []):
            q = ("/view?filename=%s&subfolder=%s&type=%s" %
                 (urllib.parse.quote(img["filename"]), urllib.parse.quote(img.get("subfolder", "")),
                  img.get("type", "output")))
            raw = http(q, timeout=60)
            path = a.out or os.path.join(out_dir("image"), "img-%s.png" % time.strftime("%Y%m%d-%H%M%S"))
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            with open(path, "wb") as f:
                f.write(raw)
            saved.append(path)
            print("[gen-image] saved %s (%d KB)" % (path, len(raw) // 1024))
    if not saved:
        print("[gen-image] 完成但没有图片输出: %s" % json.dumps(outs, ensure_ascii=False)[:400])
        return 6
    if a.json:
        print(json.dumps({"ok": True, "model": a.model, "seed": seed, "width": a.w,
                          "height": a.h, "steps": a.steps, "seconds": round(time.time() - t0, 1),
                          "files": saved}, ensure_ascii=False))
    print("[gen-image] done in %.1fs" % (time.time() - t0))
    if not a.no_cool:
        cool_down()
    return 0


if __name__ == "__main__":
    sys.exit(main())
