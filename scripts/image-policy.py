# -*- coding: utf-8 -*-
"""image-policy.py —— 根据本地 LLM 的加载状态，决定用哪个生图底模。

为什么这么做：主人希望在 strata/dsh 里用无审查 LLM（Qwen3.6-35B Uncensored）时，
生图也走无审查底模；用普通模型时则保持默认。判定不靠人工记，靠探活：

  strata  : GET http://127.0.0.1:8180/v1/models  （看 data[].id）
  ollama  : GET http://127.0.0.1:11434/api/ps    （看 models[].name）

用法:
  python scripts/image-policy.py status          # 人看的
  python scripts/image-policy.py status --json   # 机器解析
  python scripts/image-policy.py apply           # 写 runtime 文件 + 审计日志
  python scripts/image-policy.py model           # 只打印应使用的生图模型名
  python scripts/image-policy.py model --force uncensored|default
"""
import argparse
import json
import os
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CFG = os.path.join(ROOT, "config", "image-policy.json")
RUNTIME = os.path.join(ROOT, "config", "runtime", "image-mode.json")


def load_cfg():
    with open(CFG, "r", encoding="utf-8") as f:
        return json.load(f)


def probe(url, kind):
    try:
        with urllib.request.urlopen(url, timeout=4) as r:
            d = json.loads(r.read().decode("utf-8"))
    except Exception:
        return []
    if kind == "strata":
        return [str(m.get("id") or "") for m in (d.get("data") or [])]
    return [str(m.get("name") or m.get("model") or "") for m in (d.get("models") or [])]


def decide(force=None):
    cfg = load_cfg()
    loaded = []
    for kind, url in (cfg.get("llm_probe") or {}).items():
        loaded += probe(url, kind)
    if force == "uncensored":
        rule = next(r for r in cfg["rules"] if r["id"] == "uncensored")
    elif force == "default":
        rule = next(r for r in cfg["rules"] if r["id"] == "default")
    else:
        rule = next(r for r in cfg["rules"] if r["id"] == "default")
        for r in cfg["rules"]:
            ids = {x.lower() for x in (r.get("match_model_ids") or [])}
            subs = [k.lower() for k in (r.get("match_model_contains") or [])]
            if any(m.lower() in ids for m in loaded) or any(k in m.lower() for k in subs for m in loaded):
                rule = r
                break
    return {"mode": rule["id"], "image_model": rule["image_model"], "label": rule["label"],
            "loaded_llms": loaded, "matched_rule": rule["id"],
            "ts": time.strftime("%Y-%m-%d %H:%M:%S")}


def apply(d):
    os.makedirs(os.path.dirname(RUNTIME), exist_ok=True)
    with open(RUNTIME, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
    log = os.path.join(ROOT, load_cfg().get("audit_log") or "logs/image-policy.log")
    os.makedirs(os.path.dirname(log), exist_ok=True)
    with open(log, "a", encoding="utf-8") as f:
        f.write("%s mode=%s model=%s llms=%s\n" % (d["ts"], d["mode"], d["image_model"],
                                                   ",".join(d["loaded_llms"]) or "-"))
    print(json.dumps(d, ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["status", "apply", "model"])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--force", choices=["uncensored", "default"], default=None)
    a = ap.parse_args()
    d = decide(a.force)
    if a.action == "model":
        print(d["image_model"])
        return 0
    if a.action == "status":
        if a.json:
            print(json.dumps(d, ensure_ascii=False))
        else:
            print("模式: %s（%s）" % (d["mode"], d["label"]))
            print("生图模型: %s" % d["image_model"])
            print("已加载 LLM: %s" % (", ".join(d["loaded_llms"]) or "无"))
        return 0
    apply(d)
    return 0


if __name__ == "__main__":
    sys.exit(main())
