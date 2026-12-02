# -*- coding: utf-8 -*-
"""恢复风扇为可用状态：以 22:57 的冻结配置为底，改成手动曲线（有效 JSON 结构）。"""
import io, json, shutil, os, subprocess, time, datetime

CFGDIR = r"C:\Program Files (x86)\FanControl\Configurations"
CFG = os.path.join(CFGDIR, "userConfig.json")
SRC = os.path.join(CFGDIR, "userConfig.json.bak-gpu45-20261125-225709")

bak = CFG + ".bak-restore-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
shutil.copy2(CFG, bak)
print("backup ->", bak)

if not os.path.exists(SRC):
    raise SystemExit("missing source backup: " + SRC)
d = json.load(io.open(SRC, encoding="utf-8"))
fc = d["FanControl"]

# 有效结构：SelectedFanCurve 必须是对象或 null；曲线无温度源，先全部手动
for c in fc["Controls"]:
    c["SelectedFanCurve"] = None
    c["ManualControl"] = True
    name = (c.get("NickName") or "")
    if name == "Pump Fan":
        c["Enable"] = False; c["ManualControlValue"] = 50
    elif "CPU" in name:
        c["Enable"] = True; c["ManualControlValue"] = 30
    elif "SYS_FAN2" in name or "SYS_FAN4" in name:
        c["Enable"] = True; c["ManualControlValue"] = 30
    elif "System Fan #1" in name or "System Fan #3" in name:
        c["Enable"] = True; c["ManualControlValue"] = 25
    elif "芯片组" in name:
        c["Enable"] = False; c["ManualControlValue"] = 25
    elif "/NVApiWrapper/" in (c.get("Identifier") or "").replace("/0-TU102-A", "/"):
        c["Enable"] = True; c["ManualControlValue"] = 15
    elif "2080" in name or "NVApiWrapper" in (c.get("Identifier") or ""):
        c["Enable"] = True; c["ManualControlValue"] = 15

io.open(CFG, "w", encoding="utf-8", newline="\n").write(json.dumps(d, ensure_ascii=False, indent=2))
print("config written")

subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True)
time.sleep(2)
subprocess.Popen([r"C:\Program Files (x86)\FanControl\FanControl.exe"])
time.sleep(12)
subprocess.run(["nvidia-smi", "--query-gpu=fan.speed,temperature.gpu,power.draw", "--format=csv"])
print("done")
