#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Patch FanControl userConfig.json with a temperature curve (must run elevated).

Usage:
  python _patch_curve.py add     # add guessed Linear curve + bind CPU Fan
  python _patch_curve.py show    # just print curve/control state
"""
from pathlib import Path
import io
import json
import os
import shutil
import sys
import time
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
BAKDIR = str(REPO / "backups" / "fancontrol")

CURVE = {
    "Name": "CPU温度曲线",
    "IsHidden": False,
    "CommandMode": 1,
    "SelectedTempSensor": "/lpc/nct6797d/temperature/1",
    "MinimumPercent": 20,
    "MaximumPercent": 100,
    "Points": [[40, 25], [55, 40], [70, 65], [80, 100]],
}


def load():
    with io.open(CFG, encoding="utf-8") as f:
        return json.load(f)


def save(d):
    with io.open(CFG, "w", encoding="utf-8") as f:
        f.write(json.dumps(d, ensure_ascii=False, indent=4))


def show(d):
    fc = d["FanControl"]
    print("FanCurves:", json.dumps(fc["FanCurves"], ensure_ascii=False))
    print("TemperatureSensors:", json.dumps(fc["TemperatureSensors"], ensure_ascii=False))
    for c in fc["Controls"]:
        print(
            "  ctl %-28s nick=%-12s en=%s curve=%r manual=%s val=%s"
            % (
                c.get("Identifier"),
                c.get("NickName"),
                c.get("Enable"),
                c.get("SelectedFanCurve"),
                c.get("ManualControl"),
                c.get("ManualControlValue"),
            )
        )


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "add"
    d = load()
    if mode == "show":
        show(d)
        return
    os.makedirs(BAKDIR, exist_ok=True)
    ts = time.strftime("%Y%m%d-%H%M%S")
    bak = os.path.join(BAKDIR, "userConfig.json.bak-%s" % ts)
    shutil.copy2(CFG, bak)
    print("backup ->", bak)
    fc = d["FanControl"]
    found = False
    for c in fc["FanCurves"]:
        if c.get("Name") == CURVE["Name"]:
            c.update(CURVE)
            found = True
    if not found:
        fc["FanCurves"].append(dict(CURVE))
    for c in fc["Controls"]:
        if c.get("Identifier") == "/lpc/nct6797d/control/1":
            c["SelectedFanCurve"] = CURVE["Name"]
            c["ManualControl"] = False
            c["Enable"] = True
    save(d)
    print("patched")
    show(d)


if __name__ == "__main__":
    main()
