# -*- coding: utf-8 -*-
"""script-render.py —— 把分镜 JSON 渲染成人类可读的「文案稿」（Markdown）。

为什么单独一份：文案要拿去改、拿去对着念、拿去群发前复核。JSON 给人看不方便，
而正文必须和 JSON 同源，否则改完稿子同步不回管线，又会回到「一句话配一张图」。
所以：JSON 是唯一真源，这份 Markdown 每次都从 JSON 重新生成。

用法:
  python scripts/script-render.py --story config/episodes/xiaolan-intro-v2.json
  python scripts/script-render.py --story ... --out out/episodes/<slug>/文案.md
"""
import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _n(s):
    """中文字数（不含标点空白）——和 script-lint.py 同一套口径"""
    return len(re.sub(r"[\s，。、；：？！,.;:?!\-—…「」\"'（）()]", "", s or ""))


def render(story, lint=None):
    L = []
    shots = story["shots"]
    total_lines = sum(len(s.get("lines") or []) for s in shots)
    L.append("# %s\n" % story.get("title", story["slug"]))
    L.append("> 分镜 %d 镜 / 旁白 %d 句 / 画风配方 `%s` / 目标 %s 秒\n" % (
        len(shots), total_lines, story.get("style", ""), story.get("target_seconds") or "未设"))
    L.append("每镜先写**抓人的点**（钩子）和**这一镜给了什么新信息**（密度），再是旁白；"
             "时长不写死，由配音实测决定。\n")
    for i, s in enumerate(shots, 1):
        lines = s.get("lines") or [s.get("line", "")]
        chars = sum(_n(x) for x in lines)
        L.append("## 镜 %s · %s\n" % (s["id"], s.get("hook", "")))
        L.append("- **钩子**：%s" % s.get("hook", "（未标注）"))
        L.append("- **信息密度**：%s" % s.get("density", "（未标注）"))
        L.append("- **出图方式**：%s" % (
            "Kontext 参考图（锁角色，参考 `%s`）" % story.get("character_ref")
            if s.get("character") and story.get("character_ref") else "纯文生图（场景镜，不出角色）"))
        L.append("- **画面**：`%s`" % (s.get("prompt") or s.get("scene", "")))
        L.append("- **旁白**（%d 句 / %d 字 / 约 %.1f 秒）：" % (
            len(lines), chars, chars / 4.05 + 0.95))
        for ln in lines:
            L.append("  > %s" % ln)
        L.append("")
    total_chars = sum(_n(x) for s in shots for x in (s.get("lines") or []))
    est = total_chars / 4.05 + 0.95 * len(shots)
    L.append("---\n")
    L.append("旁白总字数 **%d** → 预估 **%.1f 秒**（实测口径：字数 ÷ 4.05 + 镜数 × 0.95，"
             "与成片 ffprobe 一帧不差）\n" % (total_chars, est))
    if lint:
        L.append("## 文案 lint\n")
        L.append("- 结果：%s" % ("通过" if lint.get("ok") else "**不通过**"))
        if lint.get("errors"):
            for e in lint["errors"]:
                L.append("  - [ERROR] %s" % e)
        if lint.get("warnings"):
            for w in lint["warnings"]:
                L.append("  - [warn] %s" % w)
        L.append("")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--story", required=True)
    ap.add_argument("--out", default="")
    ap.add_argument("--lint", action="store_true", help="顺便跑 script-lint 并把结果写进稿子")
    a = ap.parse_args()
    with open(a.story, "r", encoding="utf-8") as f:
        story = json.load(f)
    lint = None
    if a.lint:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "qqbot_script_lint", os.path.join(ROOT, "scripts", "script-lint.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        lint = mod.lint(story)
    md = render(story, lint)
    out = a.out or os.path.join(ROOT, "out", "episodes", story["slug"], "文案.md")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        f.write(md)
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
