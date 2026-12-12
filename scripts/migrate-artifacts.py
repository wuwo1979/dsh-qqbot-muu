# -*- coding: utf-8 -*-
"""migrate-artifacts.py —— 把散落的产物归到唯一目录 out/episodes/<slug>/。

背景（2026-12-06 主人指出）：产物路径混乱，同一条片子/一首歌的东西散在两套目录里——
  data/bili-ops/jobs/<job>/      旧 B 站短片 job（3 条出过片，其余是空壳/半成品）
  out/audio/sing/<名字>/          唱歌产物
  out/episodes/<slug>/            短片 v2 产物（唯一正确的那个）
现在统一成「一条作品一个目录」：out/episodes/<slug>/，历史产物只**移动**不删除，
统一进 out/episodes/_archive/<来源>/<原名>/，并写一份 MIGRATION.md 记录 old → new，
保证任何时候都能按映射还原。

安全边界：
  · 只做 move，不做 delete；目标已存在就跳过并记进报告（不覆盖）。
  · 幂等：再跑一次不会重复搬，也不会报错。
  · 不动 out/episodes/_shared（共享参考音）、不动 out/image|video|audio 的散样。

用法：
  python scripts/migrate-artifacts.py --dry-run     # 只看计划
  python scripts/migrate-artifacts.py               # 真搬
"""
import argparse
import json
import os
import shutil
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EPISODES = os.path.join(ROOT, "out", "episodes")
ARCHIVE = os.path.join(EPISODES, "_archive")

# (来源根, 归档子目录, 说明)
SOURCES = [
    (os.path.join(ROOT, "data", "bili-ops", "jobs"), "bili-ops", "旧 B 站短片 job（episode.py 时代）"),
    (os.path.join(ROOT, "out", "audio", "sing"), "sing", "旧唱歌产物（voice-sing skill）"),
]

# out/episodes 下属于 v1 产线的老片，归档但不删
V1_EPISODES = ["host-upgrade-30s", "xiaolan-intro-40s"]


def plan():
    """返回 [(src, dst, kind)]"""
    moves = []
    for src_root, sub, _ in SOURCES:
        if not os.path.isdir(src_root):
            continue
        for name in sorted(os.listdir(src_root)):
            src = os.path.join(src_root, name)
            if not os.path.isdir(src):
                continue  # index.json / 顶层 mp3 这类散文件不搬，原地留档
            moves.append((src, os.path.join(ARCHIVE, sub, name), sub))
    for name in V1_EPISODES:
        src = os.path.join(EPISODES, name)
        if os.path.isdir(src):
            moves.append((src, os.path.join(ARCHIVE, "v1", name), "v1"))
    return moves


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    moves = plan()
    report = {"ok": True, "dry_run": a.dry_run, "when": time.strftime("%Y-%m-%d %H:%M:%S"),
              "moved": [], "skipped": [], "failed": []}
    for src, dst, kind in moves:
        rel_src = os.path.relpath(src, ROOT)
        rel_dst = os.path.relpath(dst, ROOT)
        if os.path.exists(dst):
            report["skipped"].append({"from": rel_src, "to": rel_dst, "why": "目标已存在"})
            print("[skip] %s -> %s（目标已存在）" % (rel_src, rel_dst))
            continue
        if a.dry_run:
            report["moved"].append({"from": rel_src, "to": rel_dst, "kind": kind})
            print("[plan] %s -> %s" % (rel_src, rel_dst))
            continue
        try:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.move(src, dst)
            report["moved"].append({"from": rel_src, "to": rel_dst, "kind": kind})
            print("[move] %s -> %s" % (rel_src, rel_dst))
        except Exception as e:
            report["ok"] = False
            report["failed"].append({"from": rel_src, "to": rel_dst, "error": str(e)})
            print("[FAIL] %s: %s" % (rel_src, e), file=sys.stderr)

    if not a.dry_run:
        os.makedirs(ARCHIVE, exist_ok=True)
        # 映射表：append 语义，历史记录不覆盖
        mpath = os.path.join(ARCHIVE, "migration.jsonl")
        with open(mpath, "a", encoding="utf-8") as f:
            f.write(json.dumps(report, ensure_ascii=False) + "\n")
        _write_md(report)
    print(json.dumps({"ok": report["ok"], "moved": len(report["moved"]),
                      "skipped": len(report["skipped"]), "failed": len(report["failed"])},
                     ensure_ascii=False))
    return 0 if report["ok"] else 1


def _write_md(report):
    lines = ["# 产物归档映射（old → new）", "",
             "> 由 `scripts/migrate-artifacts.py` 生成，只移动不删除；按 `migration.jsonl` 可逐条还原。",
             "> 生成时间：%s" % report["when"], "",
             "统一口径：**一条作品一个目录** → `out/episodes/<slug>/`；历史产物全在 `out/episodes/_archive/<来源>/`。",
             "", "| 来源 | 原路径 | 现路径 |", "| --- | --- | --- |"]
    for m in report["moved"]:
        lines.append("| %s | `%s` | `%s` |" % (m["kind"], m["from"], m["to"]))
    for m in report["skipped"]:
        lines.append("| %s | `%s` | `%s`（已存在，未动） |" % ("skip", m["from"], m["to"]))
    if report["failed"]:
        lines += ["", "## 失败（未移动，原地保留）", ""]
        for m in report["failed"]:
            lines.append("- `%s` → %s" % (m["from"], m["error"]))
    with open(os.path.join(ARCHIVE, "MIGRATION.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    sys.exit(main())
