# -*- coding: utf-8 -*-
"""strata-*.json 可移植性【往返】测试。

两个状态来回切，每一步都断言：
  P（包内状态）：无本机用户目录、无本仓库盘符 —— 可以直接进 npm 包
  R（本机运行态）：cwd/vision.exe/模型/tokenizer 全部真实存在 —— 能真跑

用法：
  python .tmp/test-strata-roundtrip.py            # 只测，不改文件
  python .tmp/test-strata-roundtrip.py --to-p     # 切回包内状态（发版前）
"""
import glob
import io
import json
import os
import re
import sys

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(ROOT, "services"))

from qqbot_paths import restore_strata_profile, strata_component_dir  # noqa: E402

D = os.path.join(ROOT, "services", "compute")
FILES = sorted(glob.glob(os.path.join(D, "strata-*.json")))

USER_RE = re.compile(r"[A-Za-z]:[\\/]+Users[\\/]+([A-Za-z0-9_.\-]+)")
passed = failed = 0


def chk(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print("  PASS  %s" % name)
    else:
        failed += 1
        print("  FAIL  %s   %s" % (name, detail))


def strings(node, trail=""):
    out = []
    if isinstance(node, dict):
        for k, v in node.items():
            if isinstance(k, str) and k.startswith("_"):
                continue
            out += strings(v, "%s.%s" % (trail, k) if trail else k)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            out += strings(v, "%s[%d]" % (trail, i))
    elif isinstance(node, str):
        out.append((trail, node))
    return out


def portable_snapshot():
    """把文件切成"包内状态"：把本机 cwd 和本仓库根换回占位符。

    这是"打包机最后一次发版"的逆向操作——包里的就是这一份。
    """
    for p in FILES:
        j = json.load(open(p, encoding="utf-8"))
        # 深度遍历，把 ROOT 前缀的字符串换回 <REPO>
        def conv(node):
            if isinstance(node, dict):
                for k in list(node):
                    if isinstance(k, str) and k.startswith("_"):
                        continue
                    node[k] = conv(node[k])
                return node
            if isinstance(node, list):
                return [conv(v) for v in node]
            if isinstance(node, str):
                s = node.replace("\\", "/")
                r = ROOT.replace("\\", "/")
                if s.startswith(r + "/"):
                    return "<REPO>" + s[len(r):]
                return node
            return node
        j = conv(j)
        if isinstance(j.get("cwd"), str):
            j["cwd"] = "<STRATA:control>"
        # vision.exe 这类 Strata 组件可执行文件同样要换成占位（与 portablize 脚本同规则）
        ver = strata_component_dir("engine")
        if ver:
            vslash = ver.replace("\\", "/")
            vre = re.compile(r"^" + re.escape(vslash) + r"/(.+)$", re.I)
            def conv_vis(node):
                if isinstance(node, dict):
                    for k in list(node):
                        v = node[k]
                        if isinstance(v, str):
                            m = vre.match(v.replace("\\", "/"))
                            if m:
                                node[k] = "<STRATA:engine>/" + m.group(1)
                        else:
                            conv_vis(v)
                elif isinstance(node, list):
                    for i, v in enumerate(node):
                        if isinstance(v, str):
                            m = vre.match(v.replace("\\", "/"))
                            if m:
                                node[i] = "<STRATA:engine>/" + m.group(1)
                        else:
                            conv_vis(v)
            conv_vis(j)
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(j, fh, ensure_ascii=False, indent=2)
            fh.write("\n")


def check_portable():
    print("[P] 包内状态：不能带本机信息")
    for p in FILES:
        n = os.path.basename(p)
        txt = open(p, encoding="utf-8").read()
        chk("%s 无本机用户目录" % n, not USER_RE.search(txt),
            USER_RE.search(txt).group(0) if USER_RE.search(txt) else "")
        rs = ROOT.replace("\\", "/")
        chk("%s 无本仓库绝对路径" % n, rs not in txt and ROOT not in txt)
        j = json.loads(txt)
        chk("%s cwd 是占位符" % n, j.get("cwd") == "<STRATA:control>", str(j.get("cwd"))[:60])


def check_runtime():
    print("[R] 本机运行态：所有路径必须真实存在")
    for p in FILES:
        n = os.path.basename(p)
        j = json.load(open(p, encoding="utf-8"))
        txt = open(p, encoding="utf-8").read()
        chk("%s 无残留占位符" % n, "<REPO>" not in txt and "<STRATA:" not in txt)
        chk("%s cwd 存在" % n, os.path.isdir(j.get("cwd") or ""), str(j.get("cwd"))[:70])
        a = j.get("args") or []
        if len(a) > 1 and isinstance(a[1], str):
            chk("%s args[1] 模型存在" % n, os.path.exists(a[1]), a[1][:70])
        tok = j.get("tokenizer")
        if isinstance(tok, str) and tok:
            chk("%s tokenizer 存在" % n, os.path.exists(tok), tok[:70])
        ve = (j.get("vision") or {}).get("exe")
        if isinstance(ve, str) and ve:
            chk("%s vision.exe 存在" % n, os.path.exists(ve), ve[:70])


print("=" * 70)
if "--to-p" in sys.argv:
    portable_snapshot()
    print("已切成包内状态（发版前用；运行时 restore_strata_profile 会还原）")
    check_portable()
else:
    # 0) 起点可能是 P（刚发过版）也可能是 R（跑过）：先还原，让后续判定有确定的起点。
    #    这一步本身就是被测对象——新用户装上后第一次启动走的就是它。
    print("[归位] 先落成运行态，作为测试起点")
    for p in FILES:
        restore_strata_profile(p)
    print()
    # 1) 确认当前是 R 态
    check_runtime()
    print()
    # 2) 切成 P 态，验证包内干净
    portable_snapshot()
    check_portable()
    print()
    # 3) 再跑 restore，确认能回到 R 态（这就是新用户装上后第一次启动的路径）
    print("[P->R] 调 restore_strata_profile 还原")
    for p in FILES:
        restore_strata_profile(p)
    check_runtime()
    print()
    # 4) restore 是幂等的：再跑一次不应再有改动
    print("[幂等] 再跑一次 restore，应无改动")
    for p in FILES:
        note = restore_strata_profile(p)
        chk("%s 幂等" % os.path.basename(p), note == "", note[:100])
    print()
    # 5) 跑完回到包内状态：仓库平时应保持"干净"，发版才不会漏
    print("[收尾] 切回包内状态（仓库常驻形态）")
    portable_snapshot()
    check_portable()

print()
print("=" * 70)
print("通过 %d / 失败 %d" % (passed, failed))
sys.exit(1 if failed else 0)
