# -*- coding: utf-8 -*-
"""model-registry.py —— 全机模型统一注册表（唯一真相源）。

为什么要有它：
  以前模型散在 F:\\Ollama、F:\\qqbot\\.models\\flux-*gguf、strata 的 data-dir、ollama blobs …，
  qqbot 设置页只列 ollama 的几个名字，本地下载的图/视频/音频模型根本选不到，
  用户自己训完模型也不知道该放哪。这里把「放哪 + 有什么 + 谁能用」一次说清：
    · 扫描 .models 下的全部权重（gguf/safetensors/ckpt/pt/pth/bin/onnx）
    · 扫描 ollama 的 manifests（不依赖 ollama 进程在线）
    · 扫描 strata 的 data-dir 模型目录
    · 输出统一 JSON：id / kind / backend / path / size_gb / quant / params
  输出既给 qqbot 设置页（下拉框、模型库表格），也给 dsh / workbuddy / ai-toolkit 用。

用法：
  python scripts/model-registry.py --json          # 一行 JSON（agent / 接口用）
  python scripts/model-registry.py --kind image     # 只看某一类
  python scripts/model-registry.py --write          # 顺手刷新缓存 config/models.registry.json

约定（用户手册级）：
  .models/llm/ollama          ollama 的 OLLAMA_MODELS（blobs + manifests）
  .models/llm/gguf            单文件 GGUF 文本模型（llama.cpp / LM Studio 格式）
  .models/llm/strata          Strata 的 --data-dir（里面 models/<family>/*.gguf）
  .models/image/**            出图：unet / checkpoints / clip / text_encoders / vae / loras
  .models/video/**            生视频：diffusion_models / text_encoders / vae
  .models/audio/**            生音频 / 语音识别：tts / asr / rvc
  ⚠️ 生图/生视频只要放在上面三个目录里，ComfyUI 的 extra_model_paths.yaml 会自动搜到；
     新增子目录名要同步那三行（unet/clip/vae…），否则 ComfyUI 扫不到。
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request

def _resolve_root():
    """定位仓库根（.models 所在的那一层）。

    2026-11-29 修：原来只按脚本位置上溯两级。插件装到 DSH 的 pnpm 副本后，
    那段脚本在 <profile>/node_modules/.pnpm/.../dsh-qqbot-muu/scripts/ 下执行，
    上溯得到的是**副本目录**（没有 .models）→ 扫出 0 个模型，还把空表写进副本的
    config/models.registry.json（实测 1507 字节 / models: []），面板从此一个模型都没有。
    现在：显式环境变量 > 逐级上溯找 .models > 脚本位置兜底。
    """
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cands = []
    for k in ("QQBOT_ROOT", "QQBOT_REPO_ROOT"):
        v = (os.environ.get(k) or "").strip()
        if v:
            cands.append(os.path.abspath(v))
    d = here
    for _ in range(8):
        cands.append(d)
        nd = os.path.dirname(d)
        if nd == d:
            break
        d = nd
    for c in cands:
        try:
            if os.path.isdir(os.path.join(c, ".models")):
                return c
        except Exception:
            continue
    return here


ROOT = _resolve_root()
MODELS = os.path.join(ROOT, ".models")
OUT = os.path.join(ROOT, "config", "models.registry.json")
# 启停表（2026-11-28）：设置页「模型库」里每个模型的开关都写这里，dsh / qqbot / 工具箱共用。
#   {"disabled": ["qwen3:8b", ...]} —— 只记停用的，没记录 = 启用（新下载的模型默认可用）。
ENABLED_FILE = os.path.join(ROOT, "config", "models.enabled.json")

# 模型用途（面板上按这个分组，主人能一眼看出"哪个是陪伴向、哪个是出图"）
ROLE_LABEL = {
    "chat": "语言·对话/陪伴",
    "unet": "出图·主模型",
    "checkpoint": "出图·整包",
    "text_encoder": "文本编码器",
    "vae": "VAE",
    "lora": "LoRA",
    "diffusion_models": "生视频·主模型",
    "tts": "语音合成",
    "asr": "语音识别",
    "voice": "变声/音色",
    "ocr": "图片识别 OCR",
}


def load_disabled():
    """读启停表；文件不存在/坏了都当"全部启用"，绝不因为一个 json 让面板空白。"""
    try:
        with open(ENABLED_FILE, "r", encoding="utf-8") as f:
            j = json.load(f)
        return set(str(x) for x in (j.get("disabled") or []))
    except Exception:
        return set()

# 模型权重扩展名（其它一律不认，避免把 config.json / tokenizer 也算成"模型"）
WEIGHT_EXT = (".gguf", ".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".onnx")

# 扫描时直接跳过的目录：虚拟环境 / 缓存 / 参考音（不是模型，扫了只会慢）
PRUNE = {
    "rvc-venv", "voice-sing-venv", "paddlex_cache", "modelscope", "tts-ref",
    "__pycache__", ".cache", "node_modules", ".venv", "site-packages",
    "mtp", "packs",           # strata 的投机解码附件/打包件，不是可切换的模型
}

# 小于这个体积的权重文件一律忽略（统计量/空壳 .pt、tokenizer 之类）
MIN_BYTES = 20 * 1024 * 1024

# 目录 → (kind, subkind, backend, 人话标签)。按 rel 前缀匹配，长的优先。
DIR_RULES = [
    ("llm/ollama", "llm", "chat", "ollama", "ollama 模型库"),
    ("llm/gguf", "llm", "chat", "ollama", "本地 GGUF(ollama/LM Studio)"),
    ("llm/strata", "llm", "chat", "strata", "Strata 本地推理"),
    ("ollama", "llm", "chat", "ollama", "ollama 模型库(旧位置)"),
    ("image", "image", "unet", "comfyui", "出图模型(统一目录)"),
    ("flux-schnell-gguf", "image", "unet", "comfyui", "FLUX schnell"),
    ("flux-dev-gguf", "image", "unet", "comfyui", "FLUX dev / krea"),
    ("counterfeit3", "image", "checkpoint", "sdserver", "SD1.5 Checkpoint"),
    ("sd15-config", "image", "checkpoint", "sdwebui", "SD1.5 目录式权重"),
    ("video", "video", "diffusion_models", "comfyui", "生视频(统一目录)"),
    ("wan22-ti2v-5b", "video", "diffusion_models", "comfyui", "Wan2.2 TI2V 5B"),
    ("freevideo", "video", "diffusion_models", "comfyui", "freevideo"),
    ("audio", "audio", "tts", "localai", "音频(统一目录)"),
    ("breeze-tts2", "audio", "tts", "breeze", "Breeze TTS2"),
    ("gpt-sovits", "audio", "tts", "gsv", "GPT-SoVITS"),
    ("index-tts", "audio", "tts", "index", "IndexTTS"),
    ("VoxCPM2", "audio", "tts", "voxcpm", "VoxCPM2"),
    ("seed-vc", "audio", "voice", "seedvc", "Seed-VC 变声"),
    ("rvc", "audio", "voice", "rvc", "RVC 变声"),
    ("rvc-voices", "audio", "voice", "rvc", "RVC 音色"),
    ("faster-whisper", "audio", "asr", "localai", "faster-whisper 语音识别"),
    ("Qwen3-ASR", "audio", "asr", "localai", "Qwen3-ASR 语音识别"),
    ("PP-OCR", "ocr", "ocr", "localai", "PaddleOCR 识别"),
]

QUANT_RE = re.compile(r"(IQ\d+_[A-Z0-9_]+|Q\d+_K_[A-Z0-9_]+|Q\d+_K|Q\d+_\d|F16|BF16|FP16|FP32)")
PARAM_RE = re.compile(r"(\d+(?:\.\d+)?)\s*[Bb](?![a-zA-Z])")


def _rel(path):
    try:
        return os.path.relpath(path, MODELS).replace("\\", "/")
    except ValueError:
        return path.replace("\\", "/")


def _models_path(full, models_root=None):
    """模型的绝对路径 → 可移植写法（P1-d）。

    "rel" 字段本来就是相对 .models 的，消费方（面板、加载器）优先用 rel；
    绝对 "path" 只是给人看的/给不认 rel 的老代码用的。缓存文件会随包发行，
    所以这里也写成相对 .models 的形式，别人装完不会看见 F 盘。
    """
    try:
        base = models_root or MODELS
        rel = os.path.relpath(os.path.abspath(full), os.path.abspath(base))
        if not rel.startswith(".."):
            return rel.replace("\\", "/")
    except Exception:
        pass
    return str(full).replace("\\", "/")


def _gb(n):
    return round(n / (1024.0 ** 3), 2)


def _dir_rule(rel):
    """按**首段目录名前缀**归类（flux-dev-gguf / Qwen3-ASR-0.6B / rvc-assets 这类都靠前缀命中）。"""
    rel_l = rel.lower()
    seg = rel_l.split("/")[0]
    best = None
    for prefix, kind, sub, backend, label in DIR_RULES:
        p = prefix.lower()
        if seg == p or seg.startswith(p) or rel_l == p or rel_l.startswith(p + "/"):
            if best is None or len(prefix) > len(best[0]):
                best = (prefix, kind, sub, backend, label)
    return best[1:] if best else (None, None, None, None)


def _meta_from_name(name):
    q = QUANT_RE.search(name)
    p = PARAM_RE.search(name)
    return (q.group(1) if q else ""), (p.group(1) + "B" if p else "")


# 分片权重（xxx-00001-of-00002.gguf）：同一个模型的第几片，注册表里合并成一条
SHARD_RE = re.compile(r"[-_.](\d{5})-of-(\d{5})$")


def _shard_key(rel):
    """返回 (key, index, total)；不是分片返回 None。"""
    stem = os.path.splitext(rel)[0]
    m = SHARD_RE.search(stem)
    if not m:
        return None
    return (stem[:m.start()], int(m.group(1)), int(m.group(2)))


def _skip_aux(name, rel):
    """辅助文件不是"可选模型"：mmproj（视觉投影层）、packs/ 里的 dense.bin 等。"""
    low = name.lower()
    if low.startswith("mmproj"):
        return True
    if "/packs/" in ("/" + rel.replace("\\", "/")):
        return True
    return low in ("dense.bin", "tokenizer.json", "vocab.bin")


def _subk_by_name(name, kind, default, rel=""):
    """出图/生视频目录里混着 vae / 文本编码器 / lora：按**所在子目录**再按文件名细分，
    免得把 VAE / 文本编码器当成可切换的主模型（2026-11-28：qwen 的文本塔曾显示成主模型）。"""
    low = name.lower()
    if kind in ("image", "video"):
        rl = ("/" + str(rel or "").lower()).replace("\\", "/")
        if "/loras/" in rl or "/lora/" in rl:
            return "lora"
        if "/vae/" in rl:
            return "vae"
        if "/text_encoders/" in rl or "/clip/" in rl or "/clip_vision/" in rl:
            return "text_encoder"
        if kind == "video" and "/diffusion_models/" in rl:
            return "diffusion_models"
        if "lora" in low:
            return "lora"
        if "vae" in low or low.startswith("ae.") or low.startswith("ae-"):
            return "vae"
        if "t5" in low or "umt5" in low or "clip" in low or "text_enc" in low or "encoder" in low:
            return "text_encoder"
        return "unet"
    return default


def _ollama_models(base_dir, models):
    """不依赖 ollama 进程：直接读 manifests/... 的每个 tag 文件。

    OLLAMA_MODELS 指向的目录**直接**含 blobs/ manifests/（不是 models/manifests），
    但 strata 的 data-dir 那种结构会多一层 models/，两种都认。
    """
    man = ""
    # 2026-11-28：新版 ollama(0.40+) 把 manifest 写进 manifests-v2/ollama.com/…，
    #   只扫 manifests/ 会漏掉刚 create/pull 的模型（qwen3-30b-companion 就漏过）。
    #   两个目录**都要扫**：老模型在 manifests/、新模型在 manifests-v2/。
    mans = [p for p in (os.path.join(base_dir, "manifests"),
                        os.path.join(base_dir, "manifests-v2"),
                        os.path.join(base_dir, "models", "manifests")) if os.path.isdir(p)]
    if not mans:
        return
    for man in mans:
      for dirpath, dirnames, filenames in os.walk(man):
        dirnames[:] = [d for d in dirnames if d not in PRUNE]
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            tag = fn
            # manifests/<registry>/<namespace>/<name>/<tag>
            parts = _rel(full).split("/")
            # parts[-1]=tag, parts[-2]=name
            name = parts[-2] if len(parts) >= 2 else tag
            mid = "%s:%s" % (name, tag) if tag and tag != name else name
            size = 0
            try:
                with open(full, "r", encoding="utf-8") as f:
                    data = json.load(f)
                for layer in (data.get("layers") or []):
                    try:
                        size += int(layer.get("size") or 0)
                    except (TypeError, ValueError):
                        pass
            except Exception:
                pass
            q, pm = _meta_from_name(name)
            # manifests/ 与 manifests-v2/ 会各存一份同名 tag，去重后只留一条
            if any(m.get("id") == mid and m.get("backend") == "ollama" for m in models):
                continue
            models.append({
                "id": mid,
                "display": mid,
                "label": mid + "（ollama）",
                "kind": "llm",
                "subkind": "chat",
                "role": ROLE_LABEL.get("chat", ""),
                "backend": "ollama",
                "family": "",
                "model": "",
                "source": "ollama-manifest",
                "format": "ollama",
                "quant": q,
                "params": pm,
                "size_gb": _gb(size) if size else None,
                "path": _models_path(full),
                "rel": _rel(full),
            })


def collect(root=None, kind=None):
    models_root = root or MODELS
    models = []
    seen = set()

    def push(item):
        key = (item.get("kind"), item.get("id"))
        if key in seen:
            if item.get("source") != "scan":
                return   # ollama 新旧目录各一份，留一份就够
            # 同名不同目录（例如各引擎都有 model.safetensors）：用父目录区分，别丢
            parts = str(item.get("rel") or "").split("/")
            par = parts[-2] if len(parts) >= 2 else "dup"
            item = dict(item, id="%s@%s" % (item.get("id"), par))
            key = (item.get("kind"), item.get("id"))
            if key in seen:
                return
        seen.add(key)
        models.append(item)

    if os.path.isdir(models_root):
        # ollama 先走 manifests（有大小、有 :tag），普通文件扫描再把 blob 当模型就没意义
        for sub in ("llm/ollama", "ollama"):
            _ollama_models(os.path.join(models_root, sub.replace("/", os.sep)), models)

        raw = []
        for dirpath, dirnames, filenames in os.walk(models_root):
            dirnames[:] = [d for d in dirnames if d not in PRUNE]
            rel_dir = _rel(dirpath)
            k, subk, backend, label = _dir_rule(rel_dir)
            for fn in filenames:
                low = fn.lower()
                if not low.endswith(WEIGHT_EXT):
                    continue
                full = os.path.join(dirpath, fn)
                rel = _rel(full)
                # ollama 的 blobs 是内容哈希文件名，已经由 manifests 归好类了，跳过
                if "/blobs/" in ("/" + rel) or rel.startswith("llm/ollama/blobs"):
                    continue
                if _skip_aux(fn, rel):
                    continue
                try:
                    size = os.path.getsize(full)
                    age = time.time() - os.path.getmtime(full)
                except OSError:
                    continue
                # 小于 20MB 的一律当配置/统计小文件，不是可选模型
                if size < MIN_BYTES:
                    continue
                # 2 分钟内还在长大的文件 = 正在下载/复制，先别当成可选模型（避免选到半截 gguf）
                if age < 120:
                    continue
                raw.append({
                    "stem": os.path.splitext(fn)[0],
                    "dir": dirpath,
                    "rel": rel,
                    "size": size,
                    "kind": k,
                    "subkind": subk,
                    "backend": backend,
                    "label": label,
                })

        # 分片权重（xxx-00001-of-00002.gguf）合并成一条：大小相加、路径记第一片
        merged = {}
        order = []
        for r in raw:
            sh = _shard_key(r["rel"])
            key = sh[0] if sh else r["rel"]
            if key not in merged:
                merged[key] = dict(r, parts=0, total=sh[2] if sh else 1, size=0)
                order.append(key)
            m = merged[key]
            m["parts"] += 1
            m["size"] += r["size"]
            if sh and sh[1] == 1:
                m["path_first"] = r["rel"]
        for key in order:
            m = merged[key]
            fn = os.path.basename(m["rel"])
            stem = m["stem"]
            q, pm = _meta_from_name(fn)
            mid = stem
            lab = m["label"] or "其他"
            display = re.sub(r"[-_.]\d{5}-of-\d{5}$", "", stem)
            family = ""
            model_arg = ""
            if (m["backend"] or "") == "strata":
                parent = os.path.basename(m["dir"])
                if parent and parent.lower() not in ("models", ""):
                    # 目录名 = "<family>-<model>"（coder-IQ1_M / qwen36-UD-Q4_K_XL）。
                    # ⚠️ 面板上必须显示**真模型名**（Qwen3.8-Flash-Next / Qwen3.6-35B-A3B），
                    #    否则主人只看到 "coder-IQ1_M"，以为下载的 Qwen3.8 根本不存在（2026-11-28 反馈）。
                    mid = parent
                    real = re.sub(r"[-_.]\d{5}-of-\d{5}$", "", stem)
                    # 去掉量化后缀：「Qwen3.8-Flash-Next-GSQ-RCO-IQ1_M」→「Qwen3.8-Flash-Next-GSQ-RCO」
                    real = re.sub(r"[-_ ](IQ\d+_[A-Za-z0-9_]+|Q\d+_[A-Za-z0-9_]+|F16|BF16|FP16)$", "", real)
                    display = real.strip("-_ ") or parent
                    lab = "Strata"
                    if "-" in parent:
                        family, model_arg = parent.split("-", 1)
            elif m["total"] > 1:
                mid = re.sub(r"[-_.]\d{5}-of-\d{5}$", "", mid)
            push({
                "id": mid,
                "display": display,
                "label": "%s（%s%s）" % (display if (m["backend"] or "") == "strata" else stem,
                                        lab, "·%d 片" % m["parts"] if m["parts"] > 1 else ""),
                "kind": m["kind"] or _guess_kind(m["rel"]),
                "subkind": _subk_by_name(fn, m["kind"], m["subkind"] or "", m["rel"]),
                "role": ROLE_LABEL.get(_subk_by_name(fn, m["kind"], m["subkind"] or "", m["rel"]), ""),
                "backend": m["backend"] or "",
                "family": family,
                "model": model_arg,
                "source": "scan",
                "format": os.path.splitext(fn)[1].lstrip(".").lower(),
                "quant": q,
                "params": pm,
                "size_gb": _gb(m["size"]),
                "path": _models_path(os.path.join(models_root, (m.get("path_first") or m["rel"]).replace("/", os.sep)), models_root),
                "rel": m.get("path_first") or m["rel"],
                "parts": m["parts"],
            })

    models.sort(key=lambda m: (m.get("kind") or "", -(m.get("size_gb") or 0), m.get("id") or ""))
    if kind:
        models = [m for m in models if m.get("kind") == kind]
    return models


def _guess_kind(rel):
    r = rel.lower()
    if "wan" in r or "video" in r:
        return "video"
    if "tts" in r or "asr" in r or "whisper" in r or "rvc" in r or "sovits" in r:
        return "audio"
    if "flux" in r or "sd" in r or "unet" in r or "vae" in r or "clip" in r:
        return "image"
    return "unknown"


def placement():
    """用户手册：模型放哪里才会被选到。"""
    return {
        "llm/ollama": "ollama pull 出来的模型（设 OLLAMA_MODELS 到这里）；也可以直接把 GGUF 丢进 llm/gguf",
        "llm/gguf": "单文件 GGUF 文本模型（llama.cpp 格式）；ollama create 或 LM Studio 读",
        "llm/strata": "Strata 的 --data-dir，里面 models/<family>/*.gguf；换模型改 start-strata.ps1 的 --model",
        "image/unet": "FLUX / SD3 / Qwen-Image 等 diffusion 主模型（ComfyUI 的 unet / diffusion_models）",
        "image/checkpoints": "SD1.5 / SDXL 的整包 safetensors（ComfyUI 的 checkpoints）",
        "image/clip 与 image/text_encoders": "文本编码器（t5xxl / clip_l / qwen 文本塔）",
        "image/vae": "VAE（ae.safetensors、wan vae 等）",
        "image/loras": "LoRA（画风/角色/微调）",
        "video": "生视频主模型 + 配套 vae/text_encoder（Wan、CogVideo 等）",
        "audio/tts": "TTS 权重（GPT-SoVITS / Breeze / IndexTTS / VoxCPM）",
        "audio/asr": "语音识别（faster-whisper / Qwen3-ASR）",
        "audio/rvc": "RVC 音色模型与索引",
    }


def _portable(p):
    """把本机绝对路径写成可移植形式（P1-d · 2026-12-21）。

    为什么：这个文件是**缓存**，会被 .npmignore / package.json 的 files 一起发到别人机器上。
    以前里面写死了打包机的绝对根（"root": "<旧盘符>:/qqbot/.models"），别人装完看到的是
    一个不存在的目录，点「刷新」还得先自己想明白为什么错的根是别的盘。
    现在相对仓库根的部分写成相对路径（".models"），出了仓库才写成绝对路径。
    """
    try:
        ap = os.path.abspath(p)
        rel = os.path.relpath(ap, ROOT)
        if not rel.startswith(".."):
            return rel.replace("\\", "/")
        return ap.replace("\\", "/")
    except Exception:
        return str(p).replace("\\", "/")


def payload(root=None, kind=None):
    ms = collect(root=root, kind=kind)
    disabled = load_disabled()
    for m in ms:
        m["enabled"] = str(m.get("id")) not in disabled
        if not m.get("role"):
            m["role"] = ROLE_LABEL.get(m.get("subkind") or "", "")
    counts = {}
    for m in ms:
        k = m.get("kind") or "unknown"
        counts[k] = counts.get(k, 0) + 1
    return {
        "ok": True,
        "root": _portable(root or MODELS),
        "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "counts": counts,
        "enabled_counts": {
            "on": sum(1 for m in ms if m.get("enabled")),
            "off": sum(1 for m in ms if not m.get("enabled")),
        },
        "total_gb": round(sum((m.get("size_gb") or 0) for m in ms), 2),
        "models": ms,
        "placement": placement(),
        "enabled_file": _portable(ENABLED_FILE),
        "hint": "新模型放进 .models/<image|video|audio|llm>/ 对应子目录即可被 scans 到；"
                "ComfyUI 只认 extra_model_paths.yaml 里列出的子目录名。",
    }


def save_disabled(ids):
    os.makedirs(os.path.dirname(ENABLED_FILE), exist_ok=True)
    with open(ENABLED_FILE, "w", encoding="utf-8") as f:
        json.dump({"disabled": sorted(set(ids)), "updated": time.strftime("%Y-%m-%d %H:%M:%S")},
                  f, ensure_ascii=False, indent=1)


def main(argv=None):
    ap = argparse.ArgumentParser(description="统一模型注册表（扫描 + 输出 JSON）")
    ap.add_argument("--json", action="store_true", help="只输出一行 JSON")
    ap.add_argument("--kind", default="", help="只列某一类: llm/image/video/audio/ocr")
    ap.add_argument("--root", default="", help="换一个 .models 根目录")
    ap.add_argument("--write", action="store_true", help="刷新缓存 config/models.registry.json")
    ap.add_argument("--disable", default="", help="停用某个模型 id（可逗号分隔多个）")
    ap.add_argument("--enable", default="", help="启用某个模型 id（可逗号分隔多个）")
    ap.add_argument("--enable-all", action="store_true", help="全部重新启用")
    a = ap.parse_args(argv)

    if a.enable_all:
        save_disabled([])
    elif a.disable or a.enable:
        cur = load_disabled()
        if a.disable:
            cur |= set(x.strip() for x in a.disable.split(",") if x.strip())
        if a.enable:
            cur -= set(x.strip() for x in a.enable.split(",") if x.strip())
        save_disabled(cur)

    data = payload(root=a.root or None, kind=a.kind or None)
    if a.write:
        # 空结果不落盘：插件副本/新机器上还没放 .models 时，写一份空表会把
        # 上一次的真实缓存覆盖掉（面板就"一个模型都没有"了）。
        models_root = a.root or MODELS
        if not data.get("models") and not os.path.isdir(models_root):
            data["cache_skipped"] = "没有 .models 目录（%s），不覆盖已有缓存" % models_root.replace("\\", "/")
        else:
            try:
                os.makedirs(os.path.dirname(OUT), exist_ok=True)
                cache = data if not a.kind else payload(root=a.root or None)
                with open(OUT, "w", encoding="utf-8") as f:
                    json.dump(cache, f, ensure_ascii=False, indent=1)
                data["cache"] = _portable(OUT)
            except Exception as e:
                data["cache_error"] = "%s: %s" % (type(e).__name__, e)
    print(json.dumps(data, ensure_ascii=False) if a.json else json.dumps(data, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
