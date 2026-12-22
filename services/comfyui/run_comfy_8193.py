# -*- coding: utf-8 -*-
"""run_comfy_8193.py —— 在 8193 起一份 v0.47 ComfyUI（不动 8191 的老进程）。"""
import os
import runpy
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LOG = os.path.join(ROOT, "logs", "comfyui8193.log")
APP = os.path.join(ROOT, "services", "comfyui", "ComfyUI")

os.makedirs(os.path.dirname(LOG), exist_ok=True)
os.chdir(APP)
if APP not in sys.path:
    sys.path.insert(0, APP)
logf = open(LOG, "a", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr = logf
print("\n===== comfyui8193 start %s =====" % __import__("time").strftime("%Y-%m-%d %H:%M:%S"))

argv = ["main.py", "--listen", "127.0.0.1", "--port", "8193",
        "--disable-auto-launch", "--preview-method", "none", "--cache-none",
        "--user-directory", os.path.join(ROOT, "tmp", "comfy-user-8193")]
sys.argv = argv
print("argv=%s" % " ".join(argv))
runpy.run_path(os.path.join(APP, "main.py"), run_name="__main__")
