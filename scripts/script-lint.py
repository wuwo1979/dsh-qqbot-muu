# -*- coding: utf-8 -*-
"""script-lint.py —— 分镜文案硬规则校验（写完文案先过这一关，再谈出图）。

为什么要有这个：v1 的三条文案问题（一句一镜 / 句子没主语 / 前 3 秒没钩子）都是
「靠人自觉」才反复犯的。这里把规矩写成机器能判的断言，episode2.py 出图前自动跑，
不合格直接拒绝出片——省下 25 分钟出图时间。

规则（对应 docs/短片产线v2.md 第 2 节）：
  R1 每镜必须有 hook（抓人的点），且不超过 26 字
  R2 每镜 density 只能给 **1 条**新信息（分号/顿号堆多条 = 观众记不住）
  R3 每镜 lines ≥ 2 句（禁止「一句话配一张图」），单镜总字数 28~72
  R4 首镜首句 ≤ 16 字（3 秒内必须把钩子抛出来）
  R5 末镜末句必须是邀约或反问（不许用总结句收尾）
  R6 旁白里不许出现真实姓名 / 网名 / QQ 号 / 手机号 / 住址（说「有人」「陪我长大的人」）
  R7 每镜必须有画面描述 prompt；character:true 的镜必须能拿到角色参考图
  R8 全片预估时长（每秒 4.05 字，另计句间和镜尾留白）落在 story 的 target_seconds ±25% 内

用法：
  python scripts/script-lint.py --story config/episodes/xiaolan-intro-v3.json
  python scripts/script-lint.py --story ... --json     # 给脚本解析
退出码：0 = 全过；1 = 有 error；2 = 文件/结构问题
"""
import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 真实身份信息黑名单：主人本名/网名/协助者 QQ 等，旁白里一律不许出现。
# 2026-12-22：名单不再写死在源码里（会连同脚本一起进 npm 包 / 仓库）。
# 从本机 secrets/privacy-blocklist.json 读（该文件永不进仓库/包），
# 也可用环境变量 QQBOT_LINT_BANNED（逗号/分号/换行分隔）临时补充。
def _load_banned_literals():
    vals = []
    p = os.path.join(ROOT, "secrets", "privacy-blocklist.json")
    try:
        with open(p, "r", encoding="utf-8") as f:
            j = json.load(f)
        for key in ("names", "accounts", "extra"):
            for x in (j.get(key) or []):
                s = str(x).strip()
                if len(s) >= 2:
                    vals.append(s)
    except FileNotFoundError:
        pass
    except Exception as e:
        print("[script-lint] 读不了 %s: %s（真名检查不完整）" % (p, e), file=sys.stderr)
    for s in re.split(r"[,，;；\n]+", os.environ.get("QQBOT_LINT_BANNED", "")):
        s = s.strip()
        if s:
            vals.append(s)
    return sorted(set(vals))


BANNED_LITERALS = _load_banned_literals()
BANNED_PATTERNS = [
    (re.compile(r"\b\d{5,11}\b"), "疑似 QQ 号/手机号（纯数字 5~11 位）"),
    (re.compile(r"[一-龥]{2,4}(?:省|市|区|县)[一-龥]{2,6}(?:路|街|巷|号)"), "疑似具体住址"),
    (re.compile(r"(?:微信号|wxid|QQ|qq)\s*[:：]?\s*\S+"), "疑似账号信息"),
]
# 邀约/反问收尾的标志词
INVITE_HINTS = ["？", "?", "来", "一起", "以后", "请", "要不要", "记得", "找我", "随时", "等你", "在吗", "好不好"]
HOOK_MAX = 26
FIRST_LINE_MAX = 16
SHOT_CHARS_MIN, SHOT_CHARS_MAX = 28, 72
# 实测口径（2026-12-06，xiaolan-intro-v2 的 20 句 / 280 字 / 成片 78.63 秒反推）：
#   纯语音 69.13 秒 → **4.05 字/秒**；另加每镜 0.25s 句间 + 0.7s 片尾留白。
#   校验：69.13 + 10 镜 × 0.95 = 78.63 秒，与成片 ffprobe 结果一帧不差。
#   每镜的句数可能不同，按 episode2.step_clips 的实际间隔估算。
CPS = 4.05


def _pause(line_count):
    return 0.70 + 0.25 * max(0, line_count - 1)


def _n(s):
    """中文字数（不含标点空白）"""
    return len(re.sub(r"[\s，。、；：？！,.;:?!\-—…「」\"'（）()]", "", s or ""))


def lint(story):
    errs, warns, stats = [], [], []
    shots = story.get("shots") or []
    if not shots:
        return {"ok": False, "errors": ["story.shots 为空"], "warnings": [], "stats": []}

    for i, s in enumerate(shots, 1):
        sid = s.get("id") or "%02d" % i
        tag = "镜 %s" % sid
        hook = (s.get("hook") or "").strip()
        density = (s.get("density") or "").strip()
        lines = [x for x in (s.get("lines") or []) if (x or "").strip()]
        prompt = (s.get("prompt") or s.get("scene") or "").strip()

        # R1 钩子
        if not hook:
            errs.append("%s：缺 hook（这一镜抓人的点）" % tag)
        elif _n(hook) > HOOK_MAX:
            errs.append("%s：hook %d 字，超过 %d 字上限（钩子要一句话说清）" % (tag, _n(hook), HOOK_MAX))

        # R2 密度：只能 1 条新信息
        if not density:
            errs.append("%s：缺 density（这一镜给了什么新信息）" % tag)
        else:
            parts = [p for p in re.split(r"[；;]|新信息\s*\d+\s*[:：]", density) if _n(p)]
            if len(parts) > 1:
                errs.append("%s：density 给了 %d 条新信息（%s）——一镜只给一条，观众才记得住"
                            % (tag, len(parts), density))

        # R3 一镜多句 + 字数区间
        if len(lines) < 2:
            errs.append("%s：只有 %d 句旁白 —— 禁止「一句话配一张图」，至少 2 句" % (tag, len(lines)))
        total = sum(_n(x) for x in lines)
        if lines and not (SHOT_CHARS_MIN <= total <= SHOT_CHARS_MAX):
            errs.append("%s：旁白 %d 字，不在 %d~%d 区间（太短撑不起一镜，太长一镜讲不完）"
                        % (tag, total, SHOT_CHARS_MIN, SHOT_CHARS_MAX))

        # R4 首镜钩子要快
        if i == 1 and lines and _n(lines[0]) > FIRST_LINE_MAX:
            errs.append("镜 %s：首句 %d 字，超过 %d 字 —— 前 3 秒必须把钩子抛出来"
                        % (sid, _n(lines[0]), FIRST_LINE_MAX))

        # R5 结尾递出去
        if i == len(shots) and lines:
            last = lines[-1]
            if not any(h in last for h in INVITE_HINTS):
                errs.append("镜 %s：末句「%s」不是邀约或反问 —— 结尾要把镜头递回给观众，别用总结句收尾"
                            % (sid, last))

        # R6 身份信息
        for ln in lines:
            for b in BANNED_LITERALS:
                if b in ln:
                    errs.append("%s：旁白出现真实身份信息「%s」——改说「有人」「陪我长大的人」" % (tag, b))
            for pat, why in BANNED_PATTERNS:
                if pat.search(ln):
                    errs.append("%s：旁白%s" % (tag, why))

        # R7 画面描述
        if not prompt:
            errs.append("%s：缺画面描述 prompt" % tag)
        if s.get("character") and not (story.get("character") or "").strip():
            errs.append("%s：character:true 但 story.character 角色设定为空" % tag)
        # R9 画面必须对得上文案：must_show 的每一条都要落进 prompt
        must = [m for m in (s.get("must_show") or []) if m]
        low = prompt.lower()
        missing = [m for m in must if m.lower() not in low]
        if missing:
            errs.append("%s：画面少了文案要求的东西 %s（must_show 里没进 prompt）"
                        % (tag, "、".join(missing)))
        if not must:
            warns.append("%s：没写 must_show，画面与文案是否一致只能靠肉眼看" % tag)

        stats.append({"id": sid, "lines": len(lines), "chars": total,
                      "hook_chars": _n(hook),
                      "est_seconds": round(total / CPS + _pause(len(lines)), 1)})

    # R8 全片时长
    total_chars = sum(x["chars"] for x in stats)
    est = round(total_chars / CPS + sum(_pause(x["lines"]) for x in stats), 1)
    tgt = story.get("target_seconds")
    if tgt:
        lo, hi = tgt * 0.75, tgt * 1.25
        if not (lo <= est <= hi):
            errs.append("全片预估 %.1f 秒（%d 字 / %.0f 字每秒），不在目标 %s 秒 ±25%%（%.0f~%.0f）内"
                        % (est, total_chars, CPS, tgt, lo, hi))
    else:
        warns.append("story 没写 target_seconds，跳过时长校验")

    # 连续两镜同一个 motion 提醒（不是错，但镜头语言会单调）
    motions = [s.get("motion") for s in shots]
    for a, b, ma, mb in zip(shots, shots[1:], motions, motions[1:]):
        if ma and ma == mb:
            warns.append("镜 %s 与 %s 的运镜都是 %s，连续同向会单调" % (a.get("id"), b.get("id"), ma))

    return {"ok": not errs, "errors": errs, "warnings": warns, "stats": stats,
            "total_chars": total_chars, "est_seconds": est, "target_seconds": tgt}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--story", required=True)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    p = a.story if os.path.isabs(a.story) else os.path.join(ROOT, a.story)
    try:
        with open(p, "r", encoding="utf-8") as f:
            story = json.load(f)
    except Exception as e:
        print("[script-lint] 读不了 %s: %s" % (p, e), file=sys.stderr)
        return 2
    r = lint(story)
    if a.json:
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r["ok"] else 1
    print("[script-lint] %s" % os.path.basename(p))
    for s in r["stats"]:
        print("  镜 %s  %d 句 / %d 字 / 约 %.1f 秒  hook %d 字"
              % (s["id"], s["lines"], s["chars"], s["est_seconds"], s["hook_chars"]))
    print("  合计 %d 字 ≈ %.1f 秒（目标 %s 秒）" % (r.get("total_chars", 0), r.get("est_seconds", 0),
                                            r.get("target_seconds") or "未设"))
    for w in r["warnings"]:
        print("  [warn] %s" % w)
    for e in r["errors"]:
        print("  [ERROR] %s" % e)
    print("  => %s" % ("通过" if r["ok"] else "不通过（%d 条）" % len(r["errors"])))
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
