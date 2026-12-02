#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fc_curves.py — 把 FanControl 的手动固定值换成真正的温度曲线。

必须用管理员权限运行（userConfig.json 在 Program Files 下）。

用法：
  python fc_curves.py show                 # 只看当前曲线/绑定
  python fc_curves.py apply                # 写入两条 Linear 曲线并绑定风扇
  python fc_curves.py apply --points-obj   # 同上，但 Points 用 {"X":..,"Y":..} 形式（schema 试探）
  python fc_curves.py restore              # 恢复到手动手动固定值（GPU 15% / CPU 30% / 机箱 24-30%）
  python fc_curves.py gpu off|manual15|manual35
  python fc_curves.py swap-sensor 1        # 改 CPU 曲线绑定的温度传感器索引（试探用）

每次写入前都会备份到 F:\\qqbot\\backups\\fancontrol\\userConfig.json.bak-<ts>。
"""
import glob
import io
import json
import os
import shutil
import sys
import time

CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
BAKDIR = r"F:\qqbot\backups\fancontrol"

# NCT6797D 的温度通道（LibreHardwareMonitor 标识 /lpc/nct6797d/temperature/<n>）
CPU_SENSOR = "/lpc/nct6797d/temperature/1"      # 通常为 CPU / CPU Socket
CASE_SENSOR = "/lpc/nct6797d/temperature/0"     # 通常为 System / 主板

CPU_CURVE = {
    "Name": "CPU 温度曲线",
    "IsHidden": False,
    "CommandMode": 1,                            # 1 = 线性
    "SelectedTempSensor": CPU_SENSOR,
    "MinimumPercent": 25,
    "MaximumPercent": 100,
    "Points": [[45, 30], [60, 45], [72, 65], [82, 90], [88, 100]],
}

CASE_CURVE = {
    "Name": "机箱 温度曲线",
    "IsHidden": False,
    "CommandMode": 1,
    "SelectedTempSensor": CASE_SENSOR,
    "MinimumPercent": 25,
    "MaximumPercent": 100,
    "Points": [[38, 30], [50, 40], [62, 60], [72, 85], [80, 100]],
}

CPU_FAN = "/lpc/nct6797d/control/1"
INTAKE = "/lpc/nct6797d/control/3"   # SYS_FAN2 进风
EXHAUST = "/lpc/nct6797d/control/5"  # SYS_FAN4 出风
GPU_CTL = "NVApiWrapper/0-TU102-A/control/0"


def load():
    with io.open(CFG, encoding="utf-8") as f:
        return json.load(f)


def normalize_points(obj):
    """FanControl 的 Points 是 System.Windows.Point 列表，Newtonsoft 按字符串 "x,y" 反序列化。"""
    for c in obj.get("FanCurves", []):
        pts = c.get("Points")
        if not isinstance(pts, list):
            continue
        out = []
        for p in pts:
            if isinstance(p, str):
                out.append(p)
            elif isinstance(p, (list, tuple)):
                out.append("%s,%s" % (p[0], p[1]))
            elif isinstance(p, dict):
                out.append("%s,%s" % (p.get("X", p.get("x")), p.get("Y", p.get("y"))))
        c["Points"] = out
    return obj


def save(d, tag):
    os.makedirs(BAKDIR, exist_ok=True)
    ts = time.strftime("%Y%m%d-%H%M%S")
    bak = os.path.join(BAKDIR, "userConfig.json.bak-%s-%s" % (ts, tag))
    shutil.copy2(CFG, bak)
    normalize_points(d.get("FanControl", {}))
    with io.open(CFG, "w", encoding="utf-8") as f:
        f.write(json.dumps(d, ensure_ascii=False, indent=4))
    print("backup ->", bak)


def curves_by_name(fc):
    return {c.get("Name"): c for c in fc["FanCurves"]}


def show(d):
    fc = d["FanControl"]
    print("TemperatureSensors:", json.dumps(fc["TemperatureSensors"], ensure_ascii=False))
    for c in fc["FanCurves"]:
        print("  curve:", json.dumps(c, ensure_ascii=False))
    for c in fc["Controls"]:
        print(
            "  ctl %-32s nick=%-14s en=%-5s curve=%-14r manual=%-5s val=%s"
            % (
                c.get("Identifier"),
                c.get("NickName"),
                c.get("Enable"),
                c.get("SelectedFanCurve"),
                c.get("ManualControl"),
                c.get("ManualControlValue"),
            )
        )


def put_curve(fc, curve, as_obj=False):
    cur = dict(curve)
    if as_obj:
        cur["Points"] = [{"X": p[0], "Y": p[1]} for p in curve["Points"]]
    for c in fc["FanCurves"]:
        if c.get("Name") == cur["Name"]:
            c.clear()
            c.update(cur)
            return
    fc["FanCurves"].append(cur)


def bind(fc, ctl_id, curve_name):
    for c in fc["Controls"]:
        if c.get("Identifier") == ctl_id:
            c["Enable"] = True
            c["ManualControl"] = False
            c["SelectedFanCurve"] = curve_name
            return c
    return None


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "show"
    d = load()
    fc = d["FanControl"]

    if mode == "show":
        show(d)
        return

    if mode == "apply":
        as_obj = "--points-obj" in sys.argv
        # 修掉历史脚本留下的乱码曲线名
        for c in fc["FanCurves"]:
            if c.get("Name") != c.get("Name").encode("utf-8", "ignore").decode("utf-8", "ignore"):
                pass
        put_curve(fc, CPU_CURVE, as_obj)
        put_curve(fc, CASE_CURVE, as_obj)
        fc["FanCurves"] = [c for c in fc["FanCurves"] if c.get("Name") in
                           (CPU_CURVE["Name"], CASE_CURVE["Name"])]
        bind(fc, CPU_FAN, CPU_CURVE["Name"])
        bind(fc, INTAKE, CASE_CURVE["Name"])
        bind(fc, EXHAUST, CASE_CURVE["Name"])
        save(d, "curves")

    elif mode == "restore":
        for c in fc["FanCurves"]:
            c["SelectedTempSensor"] = None
        fc["FanCurves"] = [c for c in fc["FanCurves"] if c.get("Name") == "固定值"]
        if not fc["FanCurves"]:
            fc["FanCurves"] = [{"Name": "固定值", "IsHidden": False,
                                "CommandMode": 0, "Percent": 40}]
        for c in fc["Controls"]:
            c["ManualControl"] = True
            c["SelectedFanCurve"] = None
        for tid, val, en in ((CPU_FAN, 30, True), (INTAKE, 30, True),
                             (EXHAUST, 30, True), (GPU_CTL, 15, True)):
            for c in fc["Controls"]:
                if c.get("Identifier") == tid:
                    c["ManualControlValue"] = val
                    c["Enable"] = en
        save(d, "restore")

    elif mode == "gpu":
        arg = sys.argv[2] if len(sys.argv) > 2 else "manual15"
        for c in fc["Controls"]:
            if c.get("Identifier") == GPU_CTL:
                if arg == "off":
                    c["Enable"] = False          # 交给驱动自己管
                else:
                    c["Enable"] = True
                    c["SelectedFanCurve"] = None
                    c["ManualControl"] = True
                    c["ManualControlValue"] = 15 if arg == "manual15" else 35
        save(d, "gpu-" + arg)


    elif mode == "probe":
        # 为 0..5 每个温度通道建一条同样的曲线，界面上会显示各自读数 -> 用来确定通道含义
        fc["FanCurves"] = []
        for i in range(6):
            fc["FanCurves"].append({
                "Name": "T%d" % i,
                "IsHidden": False,
                "CommandMode": 1,
                "SelectedTempSensor": "/lpc/nct6797d/temperature/%d" % i,
                "MinimumPercent": 25,
                "MaximumPercent": 100,
                "Points": [[40, 30], [60, 45], [75, 70], [85, 100]],
            })
        for c in fc["Controls"]:
            c["ManualControl"] = True
            c["SelectedFanCurve"] = None
        for tid, val in ((CPU_FAN, 30), (INTAKE, 30), (EXHAUST, 30), (GPU_CTL, 15)):
            for c in fc["Controls"]:
                if c.get("Identifier") == tid:
                    c["ManualControlValue"] = val
                    c["Enable"] = True
        save(d, "probe")


    elif mode == "probe2":
        ids = ["/amdcpu/0/temperature/%d" % i for i in range(6)] + ["/lpc/nct6797d/temperature/%d" % i for i in range(7)]
        fc["FanCurves"] = []
        for i, ident in enumerate(ids):
            fc["FanCurves"].append({
                "Name": "C%02d" % i,
                "IsHidden": False,
                "CommandMode": 1,
                "SelectedTempSensor": ident,
                "MinimumPercent": 25,
                "MaximumPercent": 100,
                "Points": ["40,30", "60,45", "75,70", "85,100"],
            })
        for c in fc["Controls"]:
            c["ManualControl"] = True
            c["SelectedFanCurve"] = None
        save(d, "probe2")
        print("  probe2 curves:", len(fc["FanCurves"]))


    elif mode == "probe3":
        fields = ["SelectedTempSensor", "SelectedSensor", "SelectedTempSource", "SensorIdentifier", "SelectedSensorIdentifier"]
        ident = "/amdcpu/0/temperature/2"
        base = {
            "IsHidden": False,
            "CommandMode": 1,
            "MinimumPercent": 25,
            "MaximumPercent": 100,
            "Points": ["40,30", "60,45", "75,70", "85,100"],
        }
        fc["FanCurves"] = []
        for i, f in enumerate(fields):
            cur = {"Name": "F%d" % (i + 1), f: ident}
            cur.update(base)
            fc["FanCurves"].append(cur)
        for c in fc["Controls"]:
            c["ManualControl"] = True
            c["SelectedFanCurve"] = None
        save(d, "probe3")
        print("  probe3 fields:", fields)


    elif mode == "probe4":
        ids = ["/amdcpu/0/temperature/2", "/amdcpu/0/temperature/0", "/lpc/nct6797d/temperature/3"]
        base = {
            "IsHidden": False,
            "CommandMode": 1,
            "MinimumPercent": 25,
            "MaximumPercent": 100,
            "Points": ["40,30", "60,45", "75,70", "85,100"],
        }
        fc["FanCurves"] = []
        for i, ident in enumerate(ids):
            cur = {"Name": "P%d" % (i + 1), "SelectedTempSource": {"Identifier": ident}}
            cur.update(base)
            fc["FanCurves"].append(cur)
        for c in fc["Controls"]:
            c["ManualControl"] = True
            c["SelectedFanCurve"] = None
        save(d, "probe4")
        print("  probe4 ids:", ids)


    elif mode == "probe5":
        base = {
            "IsHidden": False,
            "CommandMode": 1,
            "MinimumPercent": 25,
            "MaximumPercent": 100,
            "Points": ["40,30", "60,45", "75,70", "85,100"],
        }
        fc["FanCurves"] = []
        for i in range(8):
            cur = {"Name": "A%d" % i, "SelectedTempSource": {"Identifier": "/amdcpu/0/temperature/%d" % i}}
            cur.update(base)
            fc["FanCurves"].append(cur)
        for i in range(7):
            cur = {"Name": "B%d" % i, "SelectedTempSource": {"Identifier": "/lpc/nct6797d/temperature/%d" % i}}
            cur.update(base)
            fc["FanCurves"].append(cur)
        for c in fc["Controls"]:
            c["ManualControl"] = True
            c["SelectedFanCurve"] = None
        save(d, "probe5")
        print("  probe5 curves: 8 amd + 7 lpc")


    elif mode == "final":
        CPU_TEMP = "/amdcpu/0/temperature/2"      # Core (Tctl/Tdie)
        CASE_TEMP = "/lpc/nct6797d/temperature/3"  # VRM MOS
        fc["FanCurves"] = [
            {
                "Name": "CPU 温度曲线",
                "IsHidden": False,
                "CommandMode": 1,
                "SelectedTempSource": {"Identifier": CPU_TEMP},
                "MinimumPercent": 25,
                "MaximumPercent": 100,
                "Points": ["50,30", "62,42", "72,58", "80,78", "88,100"],
            },
            {
                "Name": "机箱 温度曲线",
                "IsHidden": False,
                "CommandMode": 1,
                "SelectedTempSource": {"Identifier": CASE_TEMP},
                "MinimumPercent": 25,
                "MaximumPercent": 100,
                "Points": ["44,30", "54,40", "64,60", "72,85", "80,100"],
            },
        ]
        bind = {
            "/lpc/nct6797d/control/1": "CPU 温度曲线",
            "/lpc/nct6797d/control/2": "机箱 温度曲线",
            "/lpc/nct6797d/control/3": "机箱 温度曲线",
            "/lpc/nct6797d/control/4": "机箱 温度曲线",
            "/lpc/nct6797d/control/5": "机箱 温度曲线",
        }
        for c in fc["Controls"]:
            ident = c.get("Identifier")
            if ident in bind:
                c["SelectedFanCurve"] = bind[ident]
                c["ManualControl"] = False
            else:
                c["SelectedFanCurve"] = None
                c["ManualControl"] = True
        save(d, "final")
        print("  final: CPU curve ->", CPU_TEMP, "; case curve ->", CASE_TEMP)

    elif mode == "swap-sensor":
        idx = sys.argv[2]
        for c in fc["FanCurves"]:
            if c.get("Name") == CPU_CURVE["Name"]:
                c["SelectedTempSensor"] = "/lpc/nct6797d/temperature/%s" % idx
        save(d, "sensor-" + idx)

    else:
        print("unknown mode", mode)
        return
    show(d)


if __name__ == "__main__":
    main()
