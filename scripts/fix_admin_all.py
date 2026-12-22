# -*- coding: utf-8 -*-
"""管理员侧修复脚本（需提权）：
1) FanControl 配置 —— 只接管 GPU 风扇，其余全部交回 BIOS；结构合法（SelectedFanCurve=null）
2) ISLC 配置 —— 常驻、最小化、待机列表/空闲内存阈值自动清理
不改任何别的文件。
"""
from pathlib import Path
import io, json, os, shutil, subprocess, time, datetime
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

FC_DIR = r"C:\Program Files (x86)\FanControl\Configurations"
FC = os.path.join(FC_DIR, "userConfig.json")
FC_SRC = os.path.join(FC_DIR, "userConfig.json.bak-gpu45-20261125-225709")
ISLC = r"F:\ISLC\ISLC v1.0.4.5\config.json"

ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
rep = []


def backup(path):
    if os.path.exists(path):
        b = path + ".bak-fixall-" + ts
        shutil.copy2(path, b)
        rep.append("backup " + b)


# ---------- 1. FanControl ----------
backup(FC)
src = FC_SRC if os.path.exists(FC_SRC) else FC
d = json.load(io.open(src, encoding="utf-8"))
fc = d["FanControl"]
fc["FanCurves"] = []
kept = []
for c in fc.get("Controls", []):
    ident = c.get("Identifier") or ""
    c["SelectedFanCurve"] = None
    if "NVApiWrapper" in ident:
        c["Enable"] = True
        c["ManualControl"] = True
        c["ManualControlValue"] = 20
        c["MinimumPercent"] = 0
        c["MaximumPercent"] = 100
        kept.append("GPU 20%")
    else:
        c["Enable"] = False
        c["ManualControl"] = True
io.open(FC, "w", encoding="utf-8", newline="\n").write(json.dumps(d, ensure_ascii=False, indent=2))
rep.append("fan config: only GPU enabled, others -> BIOS; " + ",".join(kept))

# ---------- 2. ISLC ----------
backup(ISLC)
islc = {
    "StandbyListValue": "4096",
    "FreeMemoryValue": "2048",
    "StartMinimized": True,
    "AlwaysOnTop": False,
    "CustomTimer": False,
    "WantedResolution": 1.0,
    "PollingRateSTR": "5000",
    "ExclusionList": [],
    "DarkMode": False,
    "HotkeyEnabled": False,
    "HotkeyModifiers": 3,
    "HotkeyVKey": 80,
}
io.open(ISLC, "w", encoding="utf-8", newline="\n").write(json.dumps(islc, ensure_ascii=False, indent=2))
rep.append("islc config: standby>4096MB / free<2048MB, poll 5s, minimized")

# ---------- 3. restart fancontrol ----------
subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True)
time.sleep(2)
exe = r"C:\Program Files (x86)\FanControl\FanControl.exe"
if os.path.exists(exe):
    subprocess.Popen([exe])
    rep.append("FanControl restarted")
time.sleep(8)

# ---------- 4. start islc ----------
islc_exe = r"F:\ISLC\ISLC v1.0.4.5\Intelligent standby list cleaner ISLC.exe"
subprocess.run(["taskkill", "/IM", "Intelligent standby list cleaner ISLC.exe", "/F"], capture_output=True)
time.sleep(1)
if os.path.exists(islc_exe):
    subprocess.Popen([islc_exe])
    rep.append("ISLC started")
time.sleep(3)

try:
    out = subprocess.run(["nvidia-smi", "--query-gpu=fan.speed,temperature.gpu,power.draw",
                          "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
    rep.append("gpu: " + out)
except Exception as e:
    rep.append("nvidia-smi failed " + str(e))

line = " | ".join(rep)
print(line)
io.open(str(REPO / "logs" / "fix-all-py.log"), "w", encoding="utf-8").write(line + "\n")
