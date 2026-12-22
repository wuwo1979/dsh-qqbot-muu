# -*- coding: utf-8 -*-
"""run_comfy.py —— 无控制台启动 ComfyUI（给 WMI / 计划任务 / VBS 用）。

为什么不用 `cmd /c python main.py >> log`：
  通过 WMI 拉起的 wscript 处于没有控制台的会话，cmd 的重定向会直接失败，
  ComfyUI 一行日志都不写就退出。这里让 python 自己接管日志文件，不依赖 cmd。
"""
import os
import runpy
import sys

# 2026-12-22（P2）：与 run_comfy_8193/8194 一致，从本文件位置推仓库根（不再写死 F 盘）
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LOG = os.path.join(ROOT, "logs", "comfyui8191.log")
APP = os.path.join(ROOT, "services", "comfyui", "ComfyUI")

os.makedirs(os.path.dirname(LOG), exist_ok=True)
os.chdir(APP)
# runpy 不会把脚本目录塞进 sys.path（这里脚本是 run_comfy.py，不在 ComfyUI 目录里），
# 不补这一行 main.py 第一句 `import comfy` 就 ModuleNotFoundError。老 bat 能跑是因为它 cd 过去用 python main.py。
if APP not in sys.path:
    sys.path.insert(0, APP)
logf = open(LOG, "a", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr = logf
print("\n===== comfyui start %s =====" % __import__("time").strftime("%Y-%m-%d %H:%M:%S"))

argv = ["main.py", "--listen", "127.0.0.1", "--port", "8191",
        "--disable-auto-launch", "--preview-method", "none"]

# 2026-12-08: 出图结束即卸权重。不加 --cache-none 时 ComfyUI 会一直占 12~19G，
# 本地 35B 只剩 3.45G 可用，256 个专家只能放 21 个到显存（实测），速度塌一半。
# 代价是每次出图重新读一遍模型（F: SSD 约 10~20s），比让 LLM 残废划算。
# 用法：run_comfy.py            -> --cache-none（生产默认）
#       run_comfy.py --cache default -> 旧默认缓存（仅用于 A/B 对照测试）
cache_mode = "none"
if "--cache" in sys.argv:
    idx = sys.argv.index("--cache")
    if idx + 1 < len(sys.argv):
        cache_mode = sys.argv[idx + 1].strip().lower()
if cache_mode != "default":
    argv.append("--cache-none")
sys.argv = argv
print("cache_mode=%s argv=%s" % (cache_mode, " ".join(argv)))
runpy.run_path(os.path.join(APP, "main.py"), run_name="__main__")
