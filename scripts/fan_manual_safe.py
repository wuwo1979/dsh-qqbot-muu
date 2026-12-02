# -*- coding: utf-8 -*-
"""把风扇控制项临时切回手动值（曲线没有温度源，不能上线）。"""
import io, json, shutil, os, datetime, subprocess, time

CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
bak = CFG + ".bak-before-manual-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
shutil.copy2(CFG, bak)
print("backup ->", bak)

d = json.load(io.open(CFG, encoding="utf-8"))
ctl = d["FanControl"]["Controls"]
for c in ctl:
    name = c.get("NickName") or ""
    if c.get("Identifier") == "NVApiWrapper/0-TU102-A/control/0":
        c["Enable"] = True; c["ManualControl"] = True; c["ManualControlValue"] = 15; c["SelectedFanCurve"] = None
    elif "CPU" in name:
        c["Enable"] = True; c["ManualControl"] = True; c["ManualControlValue"] = 30; c["SelectedFanCurve"] = None
    elif "SYS_FAN2" in name or "SYS_FAN4" in name:
        c["Enable"] = True; c["ManualControl"] = True; c["ManualControlValue"] = 30; c["SelectedFanCurve"] = None
    elif "System Fan #1" in name:
        c["Enable"] = True; c["ManualControl"] = True; c["ManualControlValue"] = 25; c["SelectedFanCurve"] = None
    elif "System Fan #3" in name:
        c["Enable"] = True; c["ManualControl"] = True; c["ManualControlValue"] = 25; c["SelectedFanCurve"] = None
    elif "芯片组" in name:
        c["Enable"] = False; c["ManualControl"] = True; c["ManualControlValue"] = 25; c["SelectedFanCurve"] = None
io.open(CFG, "w", encoding="utf-8", newline="\n").write(json.dumps(d, ensure_ascii=False, indent=2))
print("config rewritten (manual, curves detached)")

subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True)
time.sleep(2)
subprocess.Popen([r"C:\Program Files (x86)\FanControl\FanControl.exe"])
time.sleep(10)
print("FanControl restarted")
