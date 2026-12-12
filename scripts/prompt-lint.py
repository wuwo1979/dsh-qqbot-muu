# -*- coding: utf-8 -*-
"""prompt-lint.py —— 提示词合规检查（Krea2 稠密自然语言约束）。

为什么要有它：「细节只写在有结构可依附的对象上」「禁止质量 token / tag 列表 / 权重语法」
这些是口径，不是建议。靠人记会漂，做成闸门。

判据全部来自 config/prompt-templates.json 的 `lint` 段，改口径只改 JSON。

用法:
  python scripts/prompt-lint.py --text "Render everything in ..." --lang natural_dense
  python scripts/prompt-lint.py --file prompt.txt --lang natural_dense --negative "" --cfg 1 --json
  python scripts/prompt-lint.py --text "masterpiece, best quality, 1girl" --lang booru
"""
import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TPL = os.path.join(ROOT, "config", "prompt-templates.json")


def load_rules():
    with open(TPL, "r", encoding="utf-8") as f:
        return json.load(f).get("lint") or {}


WEIGHT_RE = re.compile(r"\([^()]{0,80}:\s*[\d.]+\)")
TAGISH_RE = re.compile(r"^[\w \-()]+,[^.!?]*,[^.!?]*$")


def check(text, lang, negative=None, cfg=None):
    rules = load_rules()
    errs, warns = [], []
    low = text.lower()

    # 质量 token / 纹理诱导词只对自然语言档生效：booru 档本来就要 masterpiece 这类词
    if lang != "booru":
        for tok in rules.get("forbidden_tokens") or []:
            if tok.lower() in low:
                errs.append("出现禁用词「%s」（诱导平坦区编纹理/旧质量 token）" % tok)

    if rules.get("forbid_weight_syntax", True) and WEIGHT_RE.search(text):
        errs.append("出现权重语法 (xxx:1.2)；风格强弱用 lora_strength，不用 prompt 权重")

    if lang in (rules.get("forbid_tag_style_for") or []):
        commas = text.count(",")
        sentences = max(1, len(re.findall(r"[.!?。！？]", text)))
        if commas >= 4 and commas / sentences >= 4:
            errs.append("疑似 tag 列表（%d 个逗号 / %d 个句子）：%s 要求完整自然语言句子"
                        % (commas, sentences, lang))
        if text.strip().endswith(","):
            errs.append("提示词以逗号结尾，像 tag 截断")

    if lang in (rules.get("require_negative_empty_for") or []):
        if (negative or "").strip():
            errs.append("该档 CFG=1，负向必须为空字符串（当前非空）")
        if cfg is not None and float(cfg) != 1.0:
            warns.append("该档推荐 CFG=1（当前 %s）" % cfg)

    if lang == "natural_dense":
        if not text.strip().endswith((".", "!", "?")):
            warns.append("建议以完整句子结尾（当前没有句末标点）")
        if "```" in text:
            errs.append("提示词里混入了代码块")
    return {"ok": not errs, "lang": lang, "errors": errs, "warnings": warns,
            "chars": len(text), "commas": text.count(",")}


def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--text")
    g.add_argument("--file")
    ap.add_argument("--lang", default="natural_dense",
                    choices=["natural", "natural_dense", "booru"])
    ap.add_argument("--negative", default=None)
    ap.add_argument("--no-negative", action="store_true", help="显式传空负向（等价 --negative ''）")
    ap.add_argument("--cfg", type=float, default=None)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    text = a.text if a.text is not None else open(a.file, "r", encoding="utf-8").read()
    neg = "" if a.no_negative else a.negative
    r = check(text, a.lang, neg, a.cfg)
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if a.json:
        print(json.dumps(r, ensure_ascii=False))
    else:
        print("%s [%s] %d 字" % ("PASS" if r["ok"] else "FAIL", a.lang, r["chars"]))
        for e in r["errors"]:
            print("  [x] %s" % e)
        for w in r["warnings"]:
            print("  [!] %s" % w)
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
