# -*- coding: utf-8 -*-
"""fan-curve.py —— 把 FanControl 的「固定占空比」改成「温度曲线」。

背景（2026-12-02 主人反馈）：
  原来 4 个风扇全是 ManualControl=True + 固定值（CPU 38%、进风 26%、出风 26%、GPU 24%），
  FanCurves 是空数组 —— 也就是说根本不是曲线：升温不升速、降温也不降速。
  这里生成 graph 曲线并挂到对应风扇上，同时把 ManualControl 关掉。

安全策略：
  · 动手前一定备份 userConfig.json（FanControl 目录 + config/fan/ 各一份）
  · MinimumPercent 一律 ≥ 25：即使曲线读不到温度，也不会把风扇压到 0
  · --restore 用最近一份备份回滚

⚠️ 实测结论（2026-12-02）：FanControl 的 graph 曲线是 UI 里创建时序列化的内部结构，
   用 --config 从命令行注入 **不生效**（做过对照实验：写成恒定 40% 的曲线，风扇仍是 33%）。
   所以本脚本现在只用来**产出一份参数表**（config/fan/curve.json），真正落地要在
   FanControl 界面里点「新建曲线 → 图形 → 选温度源 → 填下面的点」。--apply 仅作实验保留。

用法:
  python scripts/fan-curve.py --dry-run        # 只生成 config/fan/curve.json，不动运行中的实例
  python scripts/fan-curve.py --apply          # 生成 + FanControl --config 热加载
  python scripts/fan-curve.py --status         # 看当前温度/风扇/期望占空比
  python scripts/fan-curve.py --restore        # 回滚到最近备份
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FC_DIR = r"C:\Program Files (x86)\FanControl"
FC_EXE = os.path.join(FC_DIR, "FanControl.exe")
FC_USER_CFG = os.path.join(FC_DIR, "Configurations", "userConfig.json")
CFG_DIR = os.path.join(ROOT, "config", "fan")
OUT_CFG = os.path.join(CFG_DIR, "curve.json")
CNW = 0x08000000

# 同一设备下的温度传感器一般与 control 同路径，只是段名从 control 换成 temperature
CURVES = [
    # key, 控制卡匹配(字段, 子串), 曲线名, 温度传感器标识, 曲线点(℃,%)
    ("cpu", "name", "CPU Fan", "CPU 温度曲线", "/lpc/nct6797d/temperature/0",
     [[35, 30], [50, 40], [62, 52], [70, 65], [80, 85]]),
    ("in", "name", "进风", "进风 温度曲线", "/lpc/nct6797d/temperature/1",
     [[30, 25], [45, 32], [60, 45], [70, 60], [80, 75]]),
    ("out", "name", "出风", "出风 温度曲线", "/lpc/nct6797d/temperature/2",
     [[30, 25], [45, 35], [60, 50], [70, 65], [80, 80]]),
    ("gpu", "identifier", "NVApiWrapper", "GPU 温度曲线", "NVApiWrapper/0-TU102-A/temperature/0",
     [[40, 25], [55, 35], [65, 50], [72, 65], [80, 80], [86, 90]]),
]


def log(m):
    print("[fan-curve] %s" % m, flush=True)


def smi(*fields):
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=" + ",".join(fields),
                              "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=15, creationflags=CNW)
        row = (out.stdout or "").strip().splitlines()
        return [x.strip() for x in row[0].split(",")] if row else None
    except Exception:
        return None


def load_cfg():
    with open(FC_USER_CFG, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def backup():
    os.makedirs(CFG_DIR, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    a = os.path.join(CFG_DIR, "backup-userConfig-%s.json" % ts)
    shutil.copyfile(FC_USER_CFG, a)
    b = os.path.join(FC_DIR, "Configurations", "userConfig.before-curve-%s.json" % ts)
    try:
        shutil.copyfile(FC_USER_CFG, b)
    except Exception as e:
        log("写入 FanControl 目录备份失败（不影响，仓库里还有一份）: %s" % e)
        b = ""
    return a, b


def build(flat=None):
    cfg = load_cfg()
    fc = cfg["FanControl"]
    curves = fc.setdefault("FanCurves", [])
    by_name = {c.get("Name"): c for c in curves if isinstance(c, dict)}
    matched = []
    for key, how, pat, name, sensor, points in CURVES:
        if flat:
            points = [[30, flat], [60, flat]]
        curve = {
            "Name": name,
            "IsHidden": False,
            "CommandMode": 2,          # 2 = graph（0=fixed,1=linear）
            # Points 的元素是 System.Windows.Point，Newtonsoft 走 TypeConverter → 必须是 "x,y" 字符串
            "Points": ["%s,%s" % (int(t), int(p)) for t, p in points],
            "SelectedTempSensors": [{"Identifier": sensor}],
        }
        if name in by_name:
            by_name[name].update(curve)
        else:
            curves.append(curve)
        for card in fc["Controls"]:
            hay = (card.get("Identifier") if how == "identifier" else card.get("NickName")) or ""
            if pat.lower() not in hay.lower():
                continue
            card["Enable"] = True
            card["ManualControl"] = False
            # FanControl 的 SelectedFanCurve 存的是**曲线对象本体**，不是名字；
            # 写成字符串会让整个配置反序列化失败（log.txt: "Current JsonReader item is not an object: String"）
            card["SelectedFanCurve"] = json.loads(json.dumps(curve))
            card["MinimumPercent"] = max(int(card.get("MinimumPercent") or 0), 25)
            card["MaximumPercent"] = 100
            card["SelectedStart"] = 0
            card["SelectedStop"] = 0
            matched.append((key, card.get("NickName"), points))
    cfg["FanControl"] = fc
    os.makedirs(CFG_DIR, exist_ok=True)
    with open(OUT_CFG, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    return OUT_CFG, matched


def expected(key, temp):
    pts = next((p for k, _h, _pat, _n, _s, p in CURVES if k == key), None)
    if not pts or temp is None:
        return None
    if temp <= pts[0][0]:
        return pts[0][1]
    for (t0, p0), (t1, p1) in zip(pts, pts[1:]):
        if t0 <= temp <= t1:
            return round(p0 + (p1 - p0) * (temp - t0) / max(1e-6, t1 - t0))
    return pts[-1][1]


def apply_cfg(path):
    if not os.path.exists(FC_EXE):
        log("找不到 FanControl.exe")
        return 3
    try:
        p = subprocess.Popen([FC_EXE, "-c", path], creationflags=CNW)
        p.wait(timeout=25)
    except Exception as e:
        log("--config 调用失败: %s" % e)
        return 3
    return 0


def status():
    row = smi("temperature.gpu", "fan.speed", "power.draw")
    if row:
        t, f, p = row[0], row[1], row[2]
        exp = expected("gpu", float(t))
        print("gpu   : %s C  fan %s%%  期望(GPU 曲线) %s%%  power %s W" % (t, f, exp, p))
    else:
        print("nvidia-smi 不可用")
    print("cfg   : %s" % (OUT_CFG if os.path.exists(OUT_CFG) else "未生成"))
    try:
        j = load_cfg()
        for c in j["FanControl"]["Controls"]:
            print("  %-34s manual=%-5s curve=%s min=%s" %
                  (c.get("NickName"), c.get("ManualControl"), c.get("SelectedFanCurve"),
                   c.get("MinimumPercent")))
        print("curves: %s" % ", ".join(x.get("Name", "?") for x in j["FanControl"]["FanCurves"]))
    except Exception as e:
        print("读配置失败: %s" % e)
    return 0


def restore():
    cands = sorted([f for f in os.listdir(CFG_DIR) if f.startswith("backup-userConfig-")])
    if not cands:
        log("没有备份可回滚")
        return 2
    src = os.path.join(CFG_DIR, cands[-1])
    shutil.copyfile(src, FC_USER_CFG)
    log("已回滚: %s -> userConfig.json" % cands[-1])
    return apply_cfg(FC_USER_CFG)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--test-percent", type=int, default=0,
                    help="把所有曲线压成恒定值做对照实验（验证曲线是否真的生效）")
    ap.add_argument("--restore", action="store_true")
    a = ap.parse_args()
    if a.status:
        return status()
    if a.restore:
        return restore()
    ba, bb = backup()
    log("已备份: %s" % ba)
    path, matched = build(flat=a.test_percent or None)
    for k, n, pts in matched:
        log("挂曲线 %-8s -> %-30s %s" % (k, n, pts))
    log("已生成 %s" % path)
    if not a.apply:
        log("未应用（加 --apply 才热加载到运行中的 FanControl）")
        return 0
    rc = apply_cfg(path)
    time.sleep(8)
    status()
    return rc


if __name__ == "__main__":
    sys.exit(main())
