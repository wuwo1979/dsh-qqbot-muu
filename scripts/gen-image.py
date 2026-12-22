# -*- coding: utf-8 -*-
"""gen-image.py —— 本地出图（ComfyUI + FLUX.1-schnell GGUF），零云 token。

用法:
  python scripts/gen-image.py -p "a cat astronaut, cinematic" -o out/image/cat.png
  python scripts/gen-image.py -p "..." --w 1216 --h 832 --steps 4 --seed 42
  python scripts/gen-image.py -p "..." --start      # 端口没起就先拉起来
  python scripts/gen-image.py --status              # 只看服务状态

被谁调用:
  - 人：桌面「本地出图」快捷方式
  - DSH / qqbot：直接命令行或 HTTP(127.0.0.1:8191/prompt)
输出: 默认保存到 <仓库根>/out/image/<yyyy-MM>/img-<时间戳>.png
"""
import argparse
import json
import os
import random
import sys
import time
import urllib.parse
import urllib.request

# 画风配方（2026-12-05 浅川. 日系细线稿搬运）：--style <id> → suffix()/loras()/params()
import importlib.util as _ilu
_sr_spec = _ilu.spec_from_file_location("qqbot_style_recipes",
                                        os.path.join(os.path.dirname(os.path.abspath(__file__)), "style-recipes.py"))
if _sr_spec:
    try:
        _sr_mod = _ilu.module_from_spec(_sr_spec)
        _sr_spec.loader.exec_module(_sr_mod)
    except Exception as _e:
        _sr_mod = None
        print("[gen-image] style-recipes 没读: %s" % _e)
else:
    _sr_mod = None

HOST = os.environ.get("COMFY_URL", "http://127.0.0.1:8191")
OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def out_dir(kind="image"):
    """统一产出目录（2026-11-28）：<仓库根>/out/<kind>/<yyyy-MM>/ —— 和本地模型/SD 同一个出口。"""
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
    # SD 系（2026-12-06）：动漫底模 + 线稿 LoRA 的路线，与 FLUX 做同提示词 A/B。
    # 本机现成只有 Counterfeit SD1.5；要跑 SDXL 把 ckpt 换成 SDXL 底模名即可（同一张节点图）。
    "krea2":   {"arch": "krea2", "unet": "krea2_turbo_fp8.safetensors",
                "te": "qwen3vl_4b_fp8_scaled.safetensors",
                "vae": "qwen_image_vae.safetensors",
                # 2026-12-21 K3：画风锚点 LoRA，与 draw-config.json 的 profiles.krea2 同值。
                # 之前这里缺这一项，于是 gen-image.py 出的图没有画风锚点、draw 工具出的有。
                "loras": [{"name": "krea2_style_reference.safetensors", "strength": 1.0}],
                "steps": 8, "cfg": 1.0, "w": 1024, "h": 1024},
    # 无审查档：Chroma1-HD（8.9B，FLUX-schnell 血统，T5 + flux ae VAE）
    "chroma":  {"arch": "chroma", "unet": "Chroma1-HD-fp8mixed.safetensors",
                "te": T5_Q8, "vae": VAE,
                "steps": 26, "cfg": 4.0, "w": 1024, "h": 1024},
    # kontext（2026-12-06 新增）：**唯一能锁角色的档位**。纯文生图每镜都会重新"发明"一个
    # 角色（服装/发饰/尾巴位置每张不同），kontext 走参考图编辑，角色从设定图继承。
    # 参数照官方 templates/flux_kontext_dev_basic.json：20 步 / cfg 1 / euler+simple / guidance 2.5。
    # 输出尺寸由**参考图**决定（FluxKontextImageScale 会贴到最近的偏好分辨率，
    # 16:9 参考图 → 1392×752），所以 --w/--h 在这个档位不生效。
    "kontext": {"arch": "kontext", "unet": "flux1-kontext-dev-Q6_K.gguf", "t5": T5_Q8,
                "steps": 20, "guidance": 2.5, "w": 1392, "h": 752},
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
    """出图期间「申请」一次升档（2026-12-19 改）。

    以前这里是每张图都无条件 `--task` 压到 task 档（GPU 56%），不管 GPU 才几度 ——
    主人原话「小任务也切过去，很吵」，出图这里就是那种小任务之一。
    现在只发申请：允许升到 task，实际升不升由看门狗按温度 + 持续负载决定，
    凉着就一直 daily 安静着。申请会累加续期，但不会强制切档。
    """
    import subprocess
    script = os.path.join(ROOT, "scripts", "fan-mode.py")
    if not os.path.exists(script):
        return
    try:
        subprocess.run([sys.executable, script, "--task", "--minutes", "25", "--job", "gen-image"],
                       timeout=60,
                       creationflags=0x08000000)
    except Exception as e:
        print("[gen-image] 申请升档失败: %s" % e)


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
    print("[gen-image] 等待超时，看日志 %s" % os.path.join(ROOT, "logs", "comfyui8191.log"))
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


def build_chroma_workflow(prompt, neg, w, h, steps, seed, cfg, unet, te, vae, shift=1.0):
    """Chroma1-HD（无审查档）：UNETLoader + CLIPLoaderGGUF(t5, type=chroma) + flux VAE。

    Chroma 是 FLUX-schnell 血统的 8.9B 模型，吃 T5 文本塔与 flux ae；官方工作流在 UNET 后接
    ModelSamplingAuraFlow(shift=1.0)，去掉会糊；cfg 4 左右、euler / normal 采样。
    """
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": unet, "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoaderGGUF",
              "inputs": {"clip_name": te, "type": "chroma"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": vae}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": neg}},
        "6": {"class_type": "EmptySD3LatentImage",
              "inputs": {"width": w, "height": h, "batch_size": 1}},
        "10": {"class_type": "ModelSamplingAuraFlow",
               "inputs": {"model": ["1", 0], "shift": shift}},
        "7": {"class_type": "KSampler",
              "inputs": {"model": ["10", 0], "positive": ["4", 0], "negative": ["5", 0],
                         "latent_image": ["6", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "euler", "scheduler": "normal",
                         "denoise": 1.0}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["7", 0], "vae": ["3", 0]}},
        "9": {"class_type": "SaveImage",
              "inputs": {"images": ["8", 0], "filename_prefix": "qqbot/chroma"}},
    }


def build_krea2_workflow(prompt, neg, w, h, steps, seed, cfg, unet, te, vae, loras=None):
    """Krea 2 Turbo（FP8，ComfyUI v0.47 原生）：UNETLoader + CLIPLoader(type=krea2) + qwen_image VAE。

    Krea 2 的 latent 是 16 通道（Wan2.1 latent format），所以用 EmptySD3LatentImage；
    文本编码器是 Qwen3-VL 4B（type 必须写 krea2，否则 tokenizer/encoder 对不上）。
    Turbo：8 步、cfg 1.0、负向空；精确指令遵循弱，构图靠 prompt 描述与参考图。

    ★ 2026-12-21 K3：**必须跟 config/workflows/krea2-t2i.json 是同一条链**。
      之前这里把 4/5 两个 CLIPTextEncode 直接接 ["2",0]（CLIPLoader）、7 号 KSampler 接 ["1",0]，
      也就是完全绕过 LoRA —— 而模板和 Node 动态图都要经过 10 号 LoraLoader。
      后果是同一份参数、同一台机器，`draw` 工具出的图带画风锚点，`gen-image.py --model krea2`
      出的图不带，两边看起来都"成功"，只有肉眼看画风才发现不一样。
      现在统一：模型和文本都过 LoRA（model 走 lora 0 号口，clip 走 lora 1 号口）。
    """
    wf = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": unet, "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader",
              "inputs": {"clip_name": te, "type": "krea2", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": vae}},
        "6": {"class_type": "EmptySD3LatentImage",
              "inputs": {"width": w, "height": h, "batch_size": 1}},
        "9": {"class_type": "SaveImage",
              "inputs": {"images": ["8", 0], "filename_prefix": "qqbot/krea2"}},
    }
    # 先按"无 LoRA"接线，再把 LoRA 串进去（strength<=0 视为显式关闭，直接不接）
    model_src = ["1", 0]
    clip_src = ["2", 0]
    for item in (loras or []):
        try:
            s_model = float(item.get("strength", 1.0))
        except (TypeError, ValueError):
            s_model = 1.0
        # strength_clip 允许单独给；不给就跟随 model 强度
        try:
            s_clip = float(item.get("strength_clip", s_model))
        except (TypeError, ValueError):
            s_clip = s_model
        # ★ 强度 0 = 显式关闭，不接节点。绝不能像旧 _with_loras 那样把 0 当成"用默认 1"。
        if not item.get("name") or (s_model <= 0 and s_clip <= 0):
            continue
        nid = str(max(int(k) for k in wf if k.isdigit()) + 1)
        wf[nid] = {"class_type": "LoraLoader",
                   "inputs": {"model": model_src, "clip": clip_src,
                              "lora_name": item["name"],
                              "strength_model": s_model,
                              "strength_clip": s_clip}}
        model_src = [nid, 0]
        clip_src = [nid, 1]
    wf["4"] = {"class_type": "CLIPTextEncode", "inputs": {"clip": clip_src, "text": prompt}}
    wf["5"] = {"class_type": "CLIPTextEncode", "inputs": {"clip": clip_src, "text": neg}}
    wf["7"] = {"class_type": "KSampler",
               "inputs": {"model": model_src, "positive": ["4", 0], "negative": ["5", 0],
                          "latent_image": ["6", 0], "seed": seed, "steps": steps,
                          "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                          "denoise": 1.0}}
    wf["8"] = {"class_type": "VAEDecode", "inputs": {"samples": ["7", 0], "vae": ["3", 0]}}
    return wf


def build_sd_workflow(prompt, neg, w, h, steps, seed, cfg, ckpt):
    """SD1.5 / SDXL 单 checkpoint 文生图（最朴素的官方链路，不加花活）。

    为什么要它（2026-12-06）：画风要的是「日系细线稿 + 硬 cel」，FLUX 系给的是厚涂/电影感；
    SD 系动漫底模 + 线稿 LoRA 才是那条视频的路子。先接进来做同提示词 A/B，别嘴上判生死。

    节点：CheckpointLoaderSimple → CLIPTextEncode(±) → EmptyLatentImage → KSampler → VAEDecode → SaveImage
    """
    return {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": ckpt}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["1", 1], "text": prompt}},
        "3": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["1", 1], "text": neg}},
        "4": {"class_type": "EmptyLatentImage",
              "inputs": {"width": w, "height": h, "batch_size": 1}},
        "5": {"class_type": "KSampler",
              "inputs": {"model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0],
                         "latent_image": ["4", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "euler_ancestral", "scheduler": "normal",
                         "denoise": 1.0}},
        "6": {"class_type": "VAEDecode", "inputs": {"samples": ["5", 0], "vae": ["1", 2]}},
        "7": {"class_type": "SaveImage",
              "inputs": {"images": ["6", 0], "filename_prefix": "qqbot/sd"}},
    }


def build_workflow(prompt, neg, w, h, steps, seed, cfg, unet, guidance=0.0, t5=T5_Q5,
                   init_name="", denoise=1.0, loras=None):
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
    return _with_loras(wf, loras, model_node="1", sampler_node="7")


def _with_loras(wf, loras, model_node="1", sampler_node="7"):
    """画风里配 LoRA 时接串 LoraLoader（loras 名 = .models/image/loras/ 下的文件名，extra_model_paths 已映射）。"""
    prev = [model_node, 0]
    nid = max(int(k) for k in wf) + 1
    for item in (loras or []):
        wf[str(nid)] = {"class_type": "LoraLoader",
                        "inputs": {"model": prev, "clip": ["2", 0],
                                   "lora_name": item["name"],
                                   "strength_model": float(item.get("strength", 1.0)),
                                   "strength_clip": float(item.get("strength", 1.0))}}
        wf[sampler_node]["inputs"]["model"] = [str(nid), 0]
        prev = [str(nid), 1]
        nid += 1
    return wf


def build_qwen_workflow(prompt, neg, w, h, steps, seed, cfg, unet, te, vae, shift=3.1,
                        init_name="", denoise=1.0, loras=None,
                        hires=0.0, hires_denoise=0.4, hires_steps=0):
    """Qwen-Image-2512（DiT，20B）：UNET(GGUF) + qwen2.5-vl 文本塔 + qwen_image vae。

    与 FLUX 的差别（别照抄 FLUX 那套）：
      · 文本塔是 qwen_2.5_vl_7b，CLIPLoader 的 type 必须写 "qwen_image"（不是 flux）
      · 官方模板在 UNET 后接 ModelSamplingAuraFlow(shift=3.1)，去掉它画面会发灰/过饱和
      · cfg 走真 classifier-free（2.5~3.0），**不用** FluxGuidance
      · 负向一般留空即可；中文提示词原生支持，不用硬翻英文
    """
    wf = {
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
    wf = _with_loras(wf, loras, model_node="1", sampler_node="8")
    if hires and hires > 1.0:
        # hires fix：先把 latent 放大，再用低 denoise 精修一遍 —— 细节是真加出来，
        # 不是把 720p 硬拉大（那只会糊）。Qwen-Image 在 2x 精修时 denoise 0.35~0.45 最稳。
        wf["11"] = {"class_type": "LatentUpscaleBy",
                    "inputs": {"samples": ["8", 0], "upscale_method": "nearest-exact",
                               "scale_by": float(hires)}}
        wf["12"] = {"class_type": "KSampler",
                    "inputs": {"model": ["7", 0], "positive": ["4", 0], "negative": ["5", 0],
                               "latent_image": ["11", 0], "seed": seed,
                               "steps": int(hires_steps or steps),
                               "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                               "denoise": float(hires_denoise)}}
        wf["9"]["inputs"]["samples"] = ["12", 0]
    return wf


def build_kontext_workflow(prompt, ref_names, steps, seed, guidance, unet, t5=T5_Q8):
    """FLUX.1 Kontext dev 参考图编辑 —— 节点图照抄官方模板，不自己发明。

    官方 templates/flux_kontext_dev_basic.json（Comfy-Org/workflow_templates）的链路：
        UNETLoader → KSampler.model
        DualCLIPLoader → CLIPTextEncode(prompt)
          ├─ ConditioningZeroOut → KSampler.negative
          └─ ReferenceLatent(conditioning=文本, latent=参考图VAE) → FluxGuidance(2.5) → KSampler.positive
        LoadImage → FluxKontextImageScale → VAEEncode → KSampler.latent_image（denoise=1）
        KSampler(20 步 / cfg 1 / euler / simple) → VAEDecode → SaveImage

    两个必须照抄的细节，抄错就不出图：
      1. **negative 是文本条件的 ZeroOut**，不是再编码一遍空串；
      2. **latent_image 用参考图的 latent**（不是空 latent），denoise=1.0 —— kontext 的
         "画布"就是参考图，所以输出尺寸 = 参考图尺寸（经 FluxKontextImageScale 贴到偏好分辨率）。
    多参考图：ReferenceLatent 支持串接（节点内部 append=True），每个参考图一条
    LoadImage → Scale → VAEEncode → ReferenceLatent 链，条件依次往后串。
    """
    wf = {
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": unet}},
        "2": {"class_type": "DualCLIPLoaderGGUF",
              "inputs": {"clip_name1": CLIP_L, "clip_name2": t5, "type": "flux"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "5": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}},
    }
    prev_cond = ["4", 0]
    first_latent = None
    nid = 20
    for ref in ref_names:
        load_id, scale_id, enc_id, ref_id = (str(nid), str(nid + 1), str(nid + 2), str(nid + 3))
        wf[load_id] = {"class_type": "LoadImage", "inputs": {"image": ref}}
        wf[scale_id] = {"class_type": "FluxKontextImageScale", "inputs": {"image": [load_id, 0]}}
        wf[enc_id] = {"class_type": "VAEEncode",
                      "inputs": {"pixels": [scale_id, 0], "vae": ["3", 0]}}
        wf[ref_id] = {"class_type": "ReferenceLatent",
                      "inputs": {"conditioning": prev_cond, "latent": [enc_id, 0]}}
        if first_latent is None:
            first_latent = [enc_id, 0]
        prev_cond = [ref_id, 0]
        nid += 4
    wf["10"] = {"class_type": "FluxGuidance",
                "inputs": {"conditioning": prev_cond, "guidance": guidance}}
    wf["11"] = {"class_type": "KSampler",
                "inputs": {"model": ["1", 0], "positive": ["10", 0], "negative": ["5", 0],
                           "latent_image": first_latent, "seed": seed, "steps": steps,
                           "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple",
                           "denoise": 1.0}}
    wf["12"] = {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}}
    wf["13"] = {"class_type": "SaveImage",
                "inputs": {"images": ["12", 0], "filename_prefix": "qqbot/gen"}}
    return wf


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
    ap.add_argument("--ref", default="", help="kontext 参考图（本机路径，逗号分隔多张）；"
                                              "第一张决定输出尺寸，角色设定图放第一张")
    ap.add_argument("--denoise", type=float, default=0.55, help="img2img 改动幅度：0.35 只修细节，0.6 换衣服，0.8 接近重画")
    ap.add_argument("--hires", type=float, default=0.0, help="hires fix 放大倍数（2=两倍边长；0=不做）")
    ap.add_argument("--hires-denoise", type=float, default=0.4, help="hires 精修的 denoise（0.35~0.45 最稳）")
    ap.add_argument("--hires-steps", type=int, default=0, help="hires 精修步数，0=同主步数")
    ap.add_argument("--style", default="", help="画风配方（style-recipes.py list 里看 id；suffix+LoRA+参数建议一起接）")
    ap.add_argument("--anime", default=None, help="配方里 <{anime}> 占位填（默认配方里的 defaults，如 Bocchi the Rock!)")
    ap.add_argument("--studio", default=None, help="配方里 <{studio}> 占位填（默认 CloverWorks)")
    ap.add_argument("--start", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--no-cool", action="store_true", help="出完不自动冷却（连续批量出图时用）")
    ap.add_argument("--json", action="store_true", help="结束时打印一行 JSON（给 ai-toolkit / agent 解析）")
    a = ap.parse_args()

    prof = MODELS[a.model]
    # 画风配方：suffix 拼到 prompt 里照抄，loras 接 workflow 里，params 只填没显式给时（显式 CLI 优先）
    recipe_loras = []
    if a.style:
        if _sr_mod is None:
            print("[gen-image] style-recipes.py 没可用，--style 跳过")
            return 8
        rsuf = _sr_mod.suffix(a.style, a.anime, a.studio)
        rp = _sr_mod.params(a.style)
        rl = _sr_mod.loras(a.style)
        if rsuf is None:
            print("[gen-image] 配方没找到: %s（style-recipes.py list 里看）" % a.style)
            return 8
        if rsuf:
            a.prompt = (a.prompt + " " + rsuf).strip()
        if not a.negative and rp.get("negative"):
            a.negative = rp["negative"]
        recipe_loras = rl
        if not a.steps and rp.get("steps"):
            a.steps = int(rp["steps"])
        if a.guidance <= 0 and rp.get("guidance"):
            a.guidance = float(rp["guidance"])
        if rp.get("model") and rp["model"] in MODELS:
            prof = MODELS[rp["model"]]
    is_qwen = prof.get("arch") == "qwen"
    is_kontext = prof.get("arch") == "kontext"
    is_sd = prof.get("arch") == "sd"
    is_krea2 = prof.get("arch") == "krea2"
    is_chroma = prof.get("arch") == "chroma"
    is_dev = (a.model != "schnell" and not is_qwen and not is_kontext and not is_sd
              and not is_krea2 and not is_chroma)
    if a.steps <= 0:
        a.steps = prof["steps"]
    if a.cfg <= 0:
        # dev/krea 用 FluxGuidance（cfg 固定 1.0）；qwen 走真 CFG；kontext 官方模板也是 cfg 1.0
        a.cfg = 2.5 if is_qwen else (prof.get("cfg", 7.0) if is_sd else 1.0)
    if a.guidance <= 0 and (is_dev or is_kontext):
        a.guidance = prof["guidance"]
    if a.w <= 0:
        a.w = prof["w"]
    if a.h <= 0:
        a.h = prof["h"]
    unet = prof.get("unet", "")
    t5 = a.t5 or prof.get("t5", "")
    if is_kontext and not a.ref:
        print("[gen-image] kontext 档必须给 --ref 参考图（角色设定图）；"
              "纯文生图请用 --model krea")
        return 2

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
        print("[gen-image] ComfyUI 不可用。先运行 %s" % os.path.join(ROOT, "services", "comfyui", "start_comfyui_8191.bat"))
        return 3

    seed = a.seed if a.seed >= 0 else random.randint(1, 2 ** 31 - 1)
    free_ollama()
    task_boost()
    init_name = ""
    in_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                          "services", "comfyui", "ComfyUI", "input")

    def _to_input(src, tag):
        """ComfyUI 的 LoadImage 只认自己 input/ 目录里的文件名 → 先拷进去。"""
        src = os.path.abspath(src)
        if not os.path.exists(src):
            print("[gen-image] %s 不存在: %s" % (tag, src))
            return None
        try:
            os.makedirs(in_dir, exist_ok=True)
            name = "qqbot-%s-%s" % (tag, os.path.basename(src).replace(" ", "_"))
            import shutil
            shutil.copyfile(src, os.path.join(in_dir, name))
            return name
        except Exception as e:
            print("[gen-image] 拷贝 %s 失败: %s" % (tag, e))
            return None

    if a.init:
        init_name = _to_input(a.init, "init")
        if not init_name:
            return 7
    ref_names = []
    for i, r in enumerate([x.strip() for x in (a.ref or "").split(",") if x.strip()]):
        nm = _to_input(r, "ref%d" % i)
        if not nm:
            return 7
        ref_names.append(nm)
    # 底图尺寸优先：img2img / kontext 时 latent 来自底图，--w/--h 不生效（枚举值仍会打日志）
    if is_kontext:
        wf = build_kontext_workflow(a.prompt, ref_names, a.steps, seed, a.guidance, unet, t5)
    elif is_qwen:
        wf = build_qwen_workflow(a.prompt, a.negative, a.w, a.h, a.steps, seed, a.cfg,
                                 unet, prof["te"], prof["vae"], prof.get("shift", 3.1),
                                 hires=a.hires, hires_denoise=a.hires_denoise,
                                 hires_steps=a.hires_steps)
    elif is_sd:
        wf = build_sd_workflow(a.prompt, a.negative, a.w, a.h, a.steps, seed, a.cfg,
                               prof["ckpt"])
    elif is_krea2:
        wf = build_krea2_workflow(a.prompt, a.negative or "", a.w, a.h, a.steps, seed, a.cfg,
                                  unet, prof["te"], prof["vae"], loras=prof.get("loras"))
    elif is_chroma:
        wf = build_chroma_workflow(a.prompt, a.negative or "", a.w, a.h, a.steps, seed, a.cfg,
                                   unet, prof["te"], prof["vae"])
    else:
        wf = build_workflow(a.prompt, a.negative, a.w, a.h, a.steps, seed, a.cfg, unet,
                            a.guidance, t5)
    if not is_kontext:
        if is_sd:
            # SD 的 VAE 在 CheckpointLoaderSimple 的第 3 个输出（index 2），
            # 不能直接用通用 _with_img2img（那边写死 vae index 0 = MODEL，会 400）
            if init_name:
                wf["8"] = {"class_type": "VAEEncode",
                           "inputs": {"pixels": ["9", 0], "vae": ["1", 2]}}
                wf["9"] = {"class_type": "LoadImage", "inputs": {"image": init_name}}
                wf["5"]["inputs"]["latent_image"] = ["8", 0]
                wf["5"]["inputs"]["denoise"] = float(a.denoise)
        else:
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
        print("[gen-image] 超时未完成，检查 %s" % os.path.join(ROOT, "logs", "comfyui8191.log"))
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
