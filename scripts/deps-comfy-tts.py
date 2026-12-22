# -*- coding: utf-8 -*-
"""
补齐 ComfyUI 与 VoxCPM2 的运行时依赖（换机器/升级 ComfyUI 后跑一次）。

背景（2026-12-22）：
  ComfyUI 升到 0.47.0 后新增了几个强依赖，.venv-draw 没跟着更新，
  main.py 在 import 阶段就 ModuleNotFoundError 退出，日志里只有一行
  "starting comfyui on 8191" 后面什么都没有 —— 表现为「画图没反应」。
  同理 VoxCPM2 worker 缺 voxcpm 包，加载失败后适配层降级到旧音色
  （听感变「媚」），表现为「声线变了」。

用法：
  .venv-draw\\Scripts\\python.exe scripts\\deps-comfy-tts.py          # 只检查
  .venv-draw\\Scripts\\python.exe scripts\\deps-comfy-tts.py --apply  # 实际安装

注意：voxcpm 要装到「跑 tts_worker.py 的那个 python」，不是 .venv-draw。
      脚本会分别对应各自的解释器：ComfyUI 默认用仓库根下 .venv-draw/Scripts/python.exe，
      TTS 默认用环境变量 QQBOT_PY，没有就用 PATH 上的 python；
      也可以用 --comfy-python / --tts-python 显式指定（2026-12-22 去掉本机盘符默认值）。
"""
import argparse
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def default_comfy_python():
    venv = ROOT / ".venv-draw"
    if os.name == "nt":
        return str(venv / "Scripts" / "python.exe")
    return str(venv / "bin" / "python")

INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"

# (import 名, pip 包名, 说明)
COMFY_DEPS = [
    ("comfy_aimdo", "comfy-aimdo==0.6.0", "ComfyUI 0.47 新增，main.py L79 强依赖"),
    ("comfy_kitchen", "comfy-kitchen==0.2.42", "量化算子后端"),
    ("comfy_angle", "comfy-angle", "0.47 新增"),
    ("einops", "einops", "comfy/utils.py 用到"),
    ("torchsde", "torchsde", "comfy/k_diffusion/sampling.py 用到"),
    ("trampoline", "trampoline", "0.47 新增"),
    ("av", "av", "视频读写"),
]
COMFY_FRONTEND = ("comfyui_frontend_package", "comfyui-frontend-package==1.59.15",
                  "缺了 main.py 直接报 ********** ERROR **********")

# voxcpm 装在跑 tts_worker 的解释器里
TTS_DEPS = [
    ("voxcpm", "voxcpm==2.0.3", "VoxCPM2 推理库；缺了 worker 报 No module named 'voxcpm'"),
    ("torch", None, "voxcpm 依赖 torch（一般已有，只检查）"),
]


def check(py, import_name):
    r = subprocess.run([py, "-c", "import %s" % import_name],
                       capture_output=True, text=True, errors="replace", timeout=180)
    return r.returncode == 0


def install(py, pkg):
    r = subprocess.run(
        [py, "-m", "pip", "install", pkg, "--disable-pip-version-check", "--no-input",
         "--timeout", "120", "-i", INDEX],
        capture_output=True, text=True, errors="replace", timeout=1800,
    )
    tail = [ln for ln in (r.stdout or "").splitlines() if "Successfully" in ln or "ERROR" in ln]
    return r.returncode == 0, (tail[-1] if tail else (r.stdout or "").strip().splitlines()[-1:] or [""])[0]


def run_block(title, py, deps, apply):
    print("\n=== %s ===" % title)
    print("    python: %s" % py)
    if not check(py, "sys"):
        print("    [SKIP] 解释器不可用")
        return True
    ok_all = True
    for imp, pkg, note in deps:
        if pkg is None:
            has = check(py, imp)
            print("    [%s] %s  (%s)" % ("OK" if has else "MISS", imp, note))
            continue
        if check(py, imp):
            print("    [OK]   %s" % imp)
            continue
        print("    [MISS] %s -> %s  (%s)" % (imp, pkg, note))
        if not apply:
            ok_all = False
            continue
        good, msg = install(py, pkg)
        print("           %s %s" % ("+" if good else "!", msg[:120]))
        if not good or not check(py, imp):
            ok_all = False
    return ok_all


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="实际安装缺失的包")
    ap.add_argument("--comfy-python", default=default_comfy_python())
    ap.add_argument("--tts-python", default=os.environ.get("QQBOT_PY") or "python")
    a = ap.parse_args()

    print("模式：%s" % ("安装缺失项" if a.apply else "只检查（加 --apply 才装）"))
    ok1 = run_block("ComfyUI 运行时", a.comfy_python, COMFY_DEPS + [COMFY_FRONTEND], a.apply)
    ok2 = run_block("VoxCPM2 TTS worker", a.tts_python, TTS_DEPS, a.apply)

    print("\n=== 结论 ===")
    print("  ComfyUI 依赖: %s" % ("齐全" if ok1 else "有缺失"))
    print("  TTS 依赖:     %s" % ("齐全" if ok2 else "有缺失"))
    if not a.apply and not (ok1 and ok2):
        print("\n  下一步：加 --apply 再跑一次")
    if a.apply and ok1 and ok2:
        print("\n  依赖已齐。ComfyUI 直接重启即可；TTS worker 需要重启 localai(8188) 才换新包。")
    return 0 if (ok1 and ok2) else 1


if __name__ == "__main__":
    sys.exit(main())
