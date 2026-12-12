# -*- coding: utf-8 -*-
"""style-recipes.py —— 画风配方（prompt suffix registry），零云 token。

搬来源：抖音「浅川。」《笔记本4060跑出日系细线稿 | 6个LoRA配方全公开》——
作者公开「提示词结尾的画风句」，每张图照抄、<>里换成你的番名。
本地等价做法：把画风句成 **recipe**（后缀 + 可选 LoRA），出图脚本里 --style 选它。

用法:
  python scripts/style-recipes.py list                      # 看配方里
  python scripts/style-recipes.py suffix --style lineart-anime --anime "Bocchi the Rock!" --studio CloverWorks
  python scripts/style-recipes.py add --name my-style --suffix "..." [--lora x.safetensors] [--strength 0.8] \
      [--negative "..."] [--guidance 4.5] [--steps 28] [--model krea]
  python scripts/style-recipes.py resolve --style lineart-anime   # 整配方 JSON（给脚本 parse）

被谁调用:
  - gen-image.py / ai-toolkit.py：--style <id> → suffix() 拼到 prompt 里、loras()/params() 注入 workflow
  - 人：桌面「画风配方」快捷方式
配方落盘: F:\qqbot\config\style-recipes.json（手-edit 时直接改这文件）
"""
import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CFG_PATH = os.path.join(ROOT, "config", "style-recipes.json")

# 内置配方（落盘里同名 id 覆盖）。loras 留空 = 只 prompt-suffix 跑；放 .safetensors
# 文件名到 .models/image/loras/ 后这里配 name 成，gen-image 里自动接 LoraLoader。
DEFAULT_RECIPES = {
    "lineart-anime": {
        "name": "日系细线稿（浅川. 公开配方）",
        "desc": "薄干净线 + 硬 cel shading + 背景里同样有细线，脸保持番设计。"
                "<anime>/<studio> 里照换成你的番名/工作室。",
        "suffix": ("Her face is faithful to the original <{anime} {studio}> anime design, "
                   "with delicate thin clean lineart, crisp cel shading and fine linework on both "
                   "the character and the background, cinematic lighting, highly detailed background. "
                   "Modern Japanese anime illustration with delicate thin clean lineart, crisp cel "
                   "shading and fine linework on both the character and the background, "
                   "cinematic lighting, highly detailed background."),
        "defaults": {"anime": "Bocchi the Rock!", "studio": "CloverWorks"},
        "loras": [],
        "negative": "3d render, photorealistic, thick outlines, painterly, blurry, watermark",
        # 参数建议（出图脚本里没给 --steps/--guidance 时，style params 里的值用；显式 CLI 仍优先）
        "params": {"model": "krea", "steps": 28, "guidance": 4.5},
    },
    "lineart-anime-orig": {
        "name": "日系细线稿·原创角色版（浅川. 配方画风句）",
        "desc": "没有参考番名时用：只留画风句，不要求「还原某部番的脸」，自家原创角色不会跑脸。",
        "suffix": ("Modern Japanese anime illustration with delicate thin clean lineart, crisp cel "
                   "shading and fine linework on both the character and the background, cinematic "
                   "lighting, highly detailed background."),
        "defaults": {},
        "loras": [],
        "negative": "3d render, photorealistic, thick outlines, painterly, blurry, watermark",
        "params": {"model": "krea", "steps": 28, "guidance": 4.5},
    },
}


def load():
    recipes = dict(DEFAULT_RECIPES)
    if os.path.exists(CFG_PATH):
        try:
            with open(CFG_PATH, "r", encoding="utf-8") as f:
                user = json.load(f).get("recipes", {})
            for k, v in user.items():
                base = dict(recipes.get(k, {}))
                base.update(v)
                recipes[k] = base
        except Exception as e:
            print("[style-recipes] 落盘配方没读（只用内置）: %s" % e, file=sys.stderr)
    return recipes


def suffix(style, anime=None, studio=None):
    r = load().get(style)
    if not r:
        return None
    s = r.get("suffix") or ""
    d = r.get("defaults") or {}
    a = anime if anime is not None else d.get("anime", "")
    st = studio if studio is not None else d.get("studio", "")
    # 照抄语义：<>里里番名；没给时 defaults 里的值用（video 里 Bocchi the Rock! CloverWorks）
    return s.replace("{anime}", str(a)).replace("{studio}", str(st))


def loras(style):
    """[{name, strength}] —— gen-image 里 workflow 注入。"""
    r = load().get(style) or {}
    out = []
    for item in (r.get("loras") or []):
        if isinstance(item, str):
            out.append({"name": item, "strength": 1.0})
        elif isinstance(item, dict) and item.get("name"):
            out.append({"name": str(item["name"]),
                        "strength": float(item.get("strength", 1.0))})
    return out


def params(style):
    r = load().get(style) or {}
    p = dict(r.get("params") or {})
    if r.get("negative"):
        p.setdefault("negative", r["negative"])
    return p


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd")
    pl = sub.add_parser("list")
    ps = sub.add_parser("suffix")
    ps.add_argument("--style", required=True)
    ps.add_argument("--anime", default=None)
    ps.add_argument("--studio", default=None)
    pa = sub.add_parser("resolve")
    pa.add_argument("--style", required=True)
    ad = sub.add_parser("add")
    ad.add_argument("--name", required=True)
    ad.add_argument("--suffix", required=True)
    ad.add_argument("--lora", default="", help="文件名（放 .models/image/loras/ 里）；逗号分隔多，[:strength] 后名字配强度")
    ad.add_argument("--strength", type=float, default=1.0)
    ad.add_argument("--negative", default="")
    ad.add_argument("--guidance", type=float, default=0.0)
    ad.add_argument("--steps", type=int, default=0)
    ad.add_argument("--model", default="")
    ad.add_argument("--desc", default="")
    a = ap.parse_args()

    if a.cmd == "list":
        rs = load()
        for k in sorted(rs):
            r = rs[k]
            print("%-18s %s  loras=%d" % (k, r.get("name", ""), len(r.get("loras") or [])))
        return 0

    if a.cmd == "suffix":
        s = suffix(a.style, a.anime, a.studio)
        if s is None:
            print("[style-recipes] 配方没找到: %s" % a.style, file=sys.stderr)
            return 2
        print(s)
        return 0

    if a.cmd == "resolve":
        rs = load()
        r = rs.get(a.style)
        if not r:
            print("[style-recipes] 配方没找到: %s" % a.style, file=sys.stderr)
            return 2
        print(json.dumps({"ok": True, "style": a.style, "suffix": suffix(a.style),
                         "loras": loras(a.style), "params": params(a.style)}, ensure_ascii=False))
        return 0

    if a.cmd == "add":
        lo = []
        for tok in [t.strip() for t in (a.lora or "").split(",") if t.strip()]:
            name, strength = tok, a.strength
            if ":" in tok:
                name, _, s = tok.rpartition(":")
                try:
                    strength = float(s)
                except ValueError:
                    pass
            lo.append({"name": name, "strength": strength})
        params_d = {}
        if a.guidance > 0:
            params_d["guidance"] = a.guidance
        if a.steps > 0:
            params_d["steps"] = a.steps
        if a.model:
            params_d["model"] = a.model
        entry = {"name": a.desc or a.name, "suffix": a.suffix, "loras": lo,
                 "negative": a.negative, "params": params_d}
        os.makedirs(os.path.dirname(CFG_PATH), exist_ok=True)
        doc = {}
        if os.path.exists(CFG_PATH):
            try:
                with open(CFG_PATH, "r", encoding="utf-8") as f:
                    doc = json.load(f)
            except Exception:
                doc = {}
        doc.setdefault("recipes", {})[a.name] = entry
        with open(CFG_PATH, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
        print("[style-recipes] 已配 %s -> %s" % (a.name, CFG_PATH))
        return 0

    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
