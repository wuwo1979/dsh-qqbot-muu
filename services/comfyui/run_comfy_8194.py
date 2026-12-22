# -*- coding: utf-8 -*-
"""run_comfy_8194.py —— v0.47 实例（端口 8194，独立 user-directory）。"""
import os
import runpy
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LOG = os.path.join(ROOT, "logs", "comfyui8194.log")
APP = os.path.join(ROOT, "services", "comfyui", "ComfyUI")

os.makedirs(os.path.dirname(LOG), exist_ok=True)
os.chdir(APP)
if APP not in sys.path:
    sys.path.insert(0, APP)
logf = open(LOG, "a", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr = logf
print("\n===== comfyui8194 start %s =====" % __import__("time").strftime("%Y-%m-%d %H:%M:%S"))

argv = ["main.py", "--listen", "127.0.0.1", "--port", "8194",
        "--disable-auto-launch", "--preview-method", "none",
        "--user-directory", os.path.join(ROOT, "tmp", "comfy-user-8194")]
sys.argv = argv
print("argv=%s" % " ".join(argv))
runpy.run_path(os.path.join(APP, "main.py"), run_name="__main__")
