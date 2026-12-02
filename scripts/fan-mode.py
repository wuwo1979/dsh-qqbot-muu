# -*- coding: utf-8 -*-
"""fan-mode.py —— 用 FanControl 在「日常档 / 任务档」之间切风扇转速。

为什么这么做：
  FanControl 把风扇都设成了固定占空比（ManualControlValue）：GPU 22%、CPU 55%、
  进风 30%、出风 31%。这是"日常生活"档，跑 ComfyUI / 本地推理时 88C 也只吹 22%，
  很容易过热降频。这里不改驱动、不装 Afterburner，而是生成两份 FanControl 配置
  文件（daily / task），再用 FanControl 自己的命令行 `--config` 热切换：
      FanControl.exe --config <cfg.json>     # 已运行的实例会直接吃下新配置
  （命令开关是从 FanControl.dll 里挖出来的：-c/--config -m/--minimized -e/--exit -w/--window）

用法:
  python scripts/fan-mode.py --status          # 看当前风扇/温度/生效档位
  python scripts/fan-mode.py --make            # 重新生成 daily.json / task.json
  python scripts/fan-mode.py --make --force    # 按「当前 FanControl 里的值」重做 daily 基线
  python scripts/fan-mode.py --task            # 切任务档（GPU 80%）
  python scripts/fan-mode.py --daily           # 切回日常档
  python scripts/fan-mode.py --apply task      # 同上，显式指定

被谁调用：gpu-mode.py --task/--restore、gen-image.py、ai-toolkit。
"""
import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FC_EXE = r"C:\Program Files (x86)\FanControl\FanControl.exe"
FC_USER_CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
CFG_DIR = os.path.join(ROOT, "config", "fan")
STATE_FILE = os.path.join(CFG_DIR, "state.json")
LOG_FILE = os.path.join(ROOT, "logs", "fan.log")
CREATE_NO_WINDOW = 0x08000000

# 每个风扇在两档下的目标占空比。daily 会被「当前 FanControl 配置」里的实际值覆盖，
# 所以用户自己在 FanControl 里调过的日常值不会被这里改掉。
TARGETS = [
    # key, 匹配方式, 匹配串, 任务档占空比
    ("cpu", "name", "CPU Fan", 75),
    ("in", "name", "进风", 60),
    ("out", "name", "出风", 65),
    ("gpu", "identifier", "NVApiWrapper", 80),
]


def log(msg):
    line = "%s %s" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line)
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def smi(*fields):
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=" + ",".join(fields), "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15, creationflags=CREATE_NO_WINDOW)
        rows = (out.stdout or "").strip().splitlines()
        return rows[0].split(",") if rows else None
    except Exception:
        return None


def _card_key(card):
    """返回 (key, 任务档占空比)，不匹配返回 (None, None)。"""
    nick = (card.get("NickName") or "")
    ident = (card.get("Identifier") or "")
    for key, how, pat, task_pct in TARGETS:
        hay = ident if how == "identifier" else nick
        if pat.lower() in hay.lower():
            return key, task_pct
    return None, None


def read_source_config():
    """以 FanControl 当前 userConfig.json 为模板（只读，不写 Program Files）。"""
    with open(FC_USER_CFG, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def build(force=False):
    """生成 daily.json（日常快照）与 task.json（任务档）。"""
    os.makedirs(CFG_DIR, exist_ok=True)
    daily_path = os.path.join(CFG_DIR, "daily.json")
    task_path = os.path.join(CFG_DIR, "task.json")
    if os.path.exists(daily_path) and not force:
        log("daily.json 已存在（保留用户日常快照）；需要重建请加 --force")
        return daily_path, task_path

    cfg = read_source_config()
    daily, task = json.loads(json.dumps(cfg)), json.loads(json.dumps(cfg))
    seen = []
    for card in daily["FanControl"]["Controls"]:
        key, task_pct = _card_key(card)
        if not key:
            continue
        daily_pct = card.get("ManualControlValue", 50)
        card["Enable"] = True
        card["ManualControl"] = True
        seen.append((key, card.get("NickName"), daily_pct, max(task_pct, int(daily_pct))))
    # task 用同一套 key 覆盖
    for card in task["FanControl"]["Controls"]:
        key, task_pct = _card_key(card)
        if not key:
            continue
        card["Enable"] = True
        card["ManualControl"] = True
        card["ManualControlValue"] = int(task_pct)

    for path, data in ((daily_path, daily), (task_path, task)):
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    detail = ", ".join("%s %s%%->%s%%" % (k, d, t) for k, _n, d, t in seen)
    log("已生成配置: %s | %s" % (os.path.basename(daily_path), detail))
    return daily_path, task_path


def fancontrol_running():
    try:
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq FanControl.exe", "/NH"],
                             capture_output=True, text=True, timeout=15,
                             creationflags=CREATE_NO_WINDOW)
        return "FanControl.exe" in (out.stdout or "")
    except Exception:
        return False


def gpu_fan():
    row = smi("fan.speed")
    if not row:
        return None
    try:
        return int(float(row[0].strip()))
    except ValueError:
        return None


def write_state(profile, ok, note=""):
    os.makedirs(CFG_DIR, exist_ok=True)
    data = {"profile": profile if ok else "unknown", "ok": bool(ok),
            "gpu_fan": gpu_fan(), "note": note,
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STATE_FILE)
    return data


def expected_pct(cfg_path):
    """从生成好的配置里读 GPU 风扇目标占空比（用户/历史调过的值优先，不硬编码）。"""
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        for card in data["FanControl"]["Controls"]:
            key, _task_pct = _card_key(card)
            if key == "gpu":
                return int(card.get("ManualControlValue", 0))
    except Exception:
        pass
    return None


def apply(profile, expect_pct=None, wait=20):
    """切换档位：FanControl --config <cfg>，然后回读 GPU 风扇确认真生效。"""
    if not os.path.exists(FC_EXE):
        log("找不到 FanControl.exe: %s" % FC_EXE)
        return 3
    daily_path, task_path = build(force=False)
    cfg = task_path if profile == "task" else daily_path
    if not os.path.exists(cfg):
        log("配置缺失: %s" % cfg)
        return 2
    if expect_pct is None:
        expect_pct = expected_pct(cfg)
    if not fancontrol_running():
        # 没在跑就直接带配置拉起来（风扇控制需要管理员，通常由用户/开机自启启动）
        try:
            subprocess.Popen([FC_EXE, "-c", cfg, "-m"], creationflags=CREATE_NO_WINDOW)
            log("FanControl 未运行，已按 %s 档拉起（若风扇不生效，请以管理员身份启动 FanControl）" % profile)
        except Exception as e:
            log("拉起 FanControl 失败: %s" % e)
            return 3
    else:
        try:
            subprocess.run([FC_EXE, "-c", cfg], timeout=30, creationflags=CREATE_NO_WINDOW)
        except Exception as e:
            log("FanControl --config 失败: %s" % e)
            return 3

    want = expect_pct
    t0 = time.time()
    cur = gpu_fan()
    while time.time() - t0 < wait:
        time.sleep(2)
        cur = gpu_fan()
        if cur is None or want is None:
            break
        if abs(cur - want) <= 5:
            break
    ok = True if cur is None else (want is None or abs(cur - want) <= 8)
    write_state(profile, ok, "gpu_fan=%s want=%s" % (cur, want))
    log("切到 %s 档 -> GPU 风扇 %s%%（目标 %s%%）%s" %
        (profile, cur, want, "" if ok else "  ⚠ 未达预期"))
    return 0 if ok else 4


def status():
    row = smi("name", "temperature.gpu", "fan.speed", "power.draw", "power.limit", "memory.used")
    if row:
        print("gpu   : %s" % row[0].strip())
        print("temp  : %s C   fan: %s%%   power: %s / %s W" % tuple(x.strip() for x in row[1:5]))
        print("vram  : %s MiB" % row[5].strip())
    else:
        print("nvidia-smi 不可用")
    print("fanctl: %s" % ("running" if fancontrol_running() else "NOT running"))
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            st = json.load(f)
        print("mode  : %s (at %s, gpu_fan=%s%%)" % (st.get("profile"), st.get("at"), st.get("gpu_fan")))
    except Exception:
        print("mode  : 未知（还没切过档）")
    for name in ("daily", "task"):
        p = os.path.join(CFG_DIR, name + ".json")
        print("%-6s: %s" % (name, "ok" if os.path.exists(p) else "缺失(运行 --make)"))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--make", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--task", action="store_true")
    ap.add_argument("--daily", action="store_true")
    ap.add_argument("--apply", choices=["task", "daily"])
    a = ap.parse_args()

    if a.status:
        return status()
    if a.make:
        build(force=a.force)
        return status()
    if a.apply:
        return apply(a.apply)
    if a.task:
        return apply("task")
    if a.daily:
        return apply("daily")
    return status()


if __name__ == "__main__":
    sys.exit(main())
