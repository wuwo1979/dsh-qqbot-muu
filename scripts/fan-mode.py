# -*- coding: utf-8 -*-
"""fan-mode.py —— FanControl 三档风扇 + 温度看门狗（日常 / 中间 / 训练）

为什么重写（2026-12-04）：
  原来只有 daily / task 两档，且切换全靠别的脚本手动调用 —— 没有任何进程在看温度，
  所以 GPU 跑到 88C 风扇还停在固定值上，"超过 80 度就切散热"从来没真正发生过。
  现在：三档固定占空比（不建曲线、不靠温度源判断，切过去就是死值），
  外加一个 --watch 看门狗：GPU/CPU 过 80C 进训练档，降回 74C 以下退日常档，中间走中间档。

档位数值（主人 2026-12-04 给定，别再自己发挥）：
  日常 daily : GPU 22  CPU 30  进风 23  出风 23
  中间 medium: GPU 61  CPU 50  进风 29  出风 29
  训练 train : GPU 70  CPU 66  进风 35  出风 35

用法:
  python scripts/fan-mode.py --status          # 看当前温度/风扇/档位
  python scripts/fan-mode.py --apply train     # 切训练档
  python scripts/fan-mode.py --apply medium
  python scripts/fan-mode.py --apply daily
  python scripts/fan-mode.py --task            # 兼容旧调用，等价于 --apply train
  python scripts/fan-mode.py --daily           # 兼容旧调用
  python scripts/fan-mode.py --watch           # 常驻看门狗（>80C 自动进训练档）
"""
import argparse
import ctypes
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

# 档位定义：key -> (cpu, in, out, gpu)
PROFILES = {
    "daily":  {"cpu": 30, "in": 23, "out": 23, "gpu": 22},
    "medium": {"cpu": 50, "in": 29, "out": 29, "gpu": 61},
    "train":  {"cpu": 66, "in": 35, "out": 35, "gpu": 70},
}
ALIAS = {"task": "train"}          # 旧名字
# 看门狗阈值（带迟滞，避免在阈值上反复横跳）
T_HOT = 80      # >= 80C 进训练档
T_WARM = 74     # 74~80C 中间档
T_COOL = 64     # <= 64C 才回日常档。61% 风扇的平衡点就在 68~70C，阈值贴着平衡点会
                # 每两分钟切一次（实测 10:30/10:32 连切），留到 64C 才不会来回叫
POLL_SEC = 15


def log(msg):
    line = "%s %s" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line, flush=True)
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
        return [x.strip() for x in rows[0].split(",")] if rows else None
    except Exception:
        return None


def gpu_temp():
    row = smi("temperature.gpu")
    try:
        return int(float(row[0]))
    except Exception:
        return None


def gpu_fan():
    row = smi("fan.speed")
    try:
        return int(float(row[0]))
    except Exception:
        return None


def cpu_temp():
    """CPU 温度：走 ACPI 热区。很多台式板子不暴露，读不到就返回 None（不阻塞判断）。"""
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature "
             "-ErrorAction Stop | Select-Object -First 1).CurrentTemperature"],
            capture_output=True, text=True, timeout=10, creationflags=CREATE_NO_WINDOW,
            encoding="gbk", errors="ignore")
        raw = (out.stdout or "").strip()
        if not raw:
            return None
        return int(round(int(float(raw)) / 10.0 - 273.15))
    except Exception:
        return None


def _card_key(ident, nick):
    hay_id = (ident or "").lower()
    hay_nick = (nick or "").lower()
    # 显卡卡的 Identifier 实际是 'NVApiWrapper/0-TU102-A/control/0'
    # （旧代码写成 nvaapiwrapper，多了一个 a，所以三条配置里的 GPU 值从来没被改到）
    if "nvapiwrapper" in hay_id or hay_id.startswith("nvapi"):
        return "gpu"
    if "cpu fan" in hay_nick:
        return "cpu"
    if "进风" in hay_nick:
        return "in"
    if "出风" in hay_nick:
        return "out"
    return None


def read_source_config():
    with open(FC_USER_CFG, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def build(force=False):
    """按三档目标值生成 daily/medium/train 三份模板；值不对就重建（不自作主张改数值）。"""
    os.makedirs(CFG_DIR, exist_ok=True)
    paths = {k: os.path.join(CFG_DIR, k + ".json") for k in PROFILES}
    if not force and all(os.path.exists(p) for p in paths.values()):
        # 模板被 FanControl 回写坏过（实测 medium 变成 35），所以存在也要核对数值
        if all(_template_ok(p, PROFILES[k]) for k, p in paths.items()):
            return paths
    cfg = read_source_config()
    for name, targets in PROFILES.items():
        data = json.loads(json.dumps(cfg))
        for card in data["FanControl"]["Controls"]:
            key = _card_key(card.get("Identifier"), card.get("NickName"))
            if not key:
                continue
            card["Enable"] = True
            card["ManualControl"] = True          # 固定值，不用曲线
            card["ManualControlValue"] = int(targets[key])
        tmp = paths[name] + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, paths[name])
    log("已生成三档配置: " + ", ".join("%s(GPU %d%%)" % (k, v["gpu"]) for k, v in PROFILES.items()))
    return paths


def _template_ok(path, targets):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        for card in data["FanControl"]["Controls"]:
            key = _card_key(card.get("Identifier"), card.get("NickName"))
            if key and int(card.get("ManualControlValue", -1)) != int(targets[key]):
                return False
        return True
    except Exception:
        return False


def fancontrol_running():
    try:
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq FanControl.exe", "/NH"],
                             capture_output=True, text=True, timeout=15,
                             encoding="gbk", errors="ignore",
                             creationflags=CREATE_NO_WINDOW)
        return "FanControl.exe" in (out.stdout or "")
    except Exception:
        return False


def write_state(profile, ok, note=""):
    os.makedirs(CFG_DIR, exist_ok=True)
    data = {"profile": profile if ok else "unknown", "ok": bool(ok),
            "gpu_temp": gpu_temp(), "gpu_fan": gpu_fan(), "note": note,
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, STATE_FILE)
    return data


def current_profile():
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            return (json.load(f) or {}).get("profile")
    except Exception:
        return None


def is_admin():
    """FanControl.exe -c 只有管理员才真正生效：非管理员调用会「成功返回、风扇不动」。"""
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def relaunch_as_admin():
    """把自己以管理员身份重开一次（UAC 弹窗）。换档/看门狗必须走这条路，否则等于没切。"""
    params = " ".join('"%s"' % a for a in sys.argv[1:])
    try:
        rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", sys.executable, params, None, 1)
        return rc > 32
    except Exception as e:
        log("申请管理员权限失败: %s" % e)
        return False


def apply(profile, wait=20):
    name = ALIAS.get(profile, profile)
    if name not in PROFILES:
        log("未知档位: %s" % profile)
        return 2
    if not is_admin():
        # 非管理员调 FanControl -c 会「返回成功但风扇不动」，那正是之前 88C 的原因
        log("切 %s 档被拒绝：当前不是管理员，FanControl 接收配置但不执行" % name)
        return 5
    if not os.path.exists(FC_EXE):
        log("找不到 FanControl.exe: %s" % FC_EXE)
        return 3
    cfg = build(force=False)[name]           # 三档模板（只读，不给 FanControl 加载）
    active = os.path.join(CFG_DIR, "active.json")
    want = PROFILES[name]["gpu"]
    # ★ 只改文件再 -c 重新加载并不可靠：实测同一进程里 reload 之后风扇还是按旧曲线跑
    #   （61% 目标实际只到 35~42%）。所以换档 = 先把 FanControl 停掉、再按新配置冷启动，
    #   这样它一定是「启动即加载」，三档占空比才会真的落到风扇上。
    try:
        subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True,
                       timeout=20, creationflags=CREATE_NO_WINDOW)
        time.sleep(1.5)
    except Exception:
        pass
    # 必须在停掉之后写 active.json：FanControl 退出时会把实时值回写它加载的那个文件
    try:
        with open(cfg, "r", encoding="utf-8") as f:
            data = json.load(f)
        with open(active, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
    except Exception as e:
        log("写 active.json 失败: %s" % e)
        return 3
    try:
        subprocess.Popen([FC_EXE, "-c", active, "-m"], creationflags=CREATE_NO_WINDOW)
    except Exception as e:
        log("拉起 FanControl 失败: %s" % e)
        return 3

    t0, cur = time.time(), gpu_fan()
    while time.time() - t0 < wait:
        time.sleep(2)
        cur = gpu_fan()
        if cur is None or abs(cur - want) <= 5:
            break
    ok = True if cur is None else (abs(cur - want) <= 8)
    write_state(name, ok, "gpu_fan=%s want=%s" % (cur, want))
    log("切到 %s 档 -> GPU 风扇 %s%%（目标 %s%%）%s" % (name, cur, want, "" if ok else "  ⚠ 未达预期"))
    return 0 if ok else 4


def pick_profile(temp, cur=None):
    """带迟滞的三档判定：只在「确实该换」时才换，避免在阈值上每 15 秒来回跳。

      >=80C            → train（不管现在哪档）
      74~80C           → 现在已经在 train 就保持（让它再压下去），否则 medium
      70~74C           → 死区，保持不动
      <=70C            → daily
    """
    if temp is None:
        return None
    if temp >= T_HOT:
        return "train"
    if temp <= T_COOL:
        return "daily"
    if temp >= T_WARM:
        return "train" if cur == "train" else "medium"
    return None      # 70~74 死区


def fan_ok(profile, tol=10):
    """实际风扇是否真的到了该档的目标值（state.json 写的是「意图」，不是事实）。"""
    f = gpu_fan()
    if f is None:
        return True
    return abs(f - PROFILES[profile]["gpu"]) <= tol


def watch():
    log("看门狗启动：>=%dC 训练档 / %d~%dC 中间档 / <=%dC 日常档，每 %ds 轮询"
        % (T_HOT, T_WARM, T_HOT, T_COOL, POLL_SEC))
    last_retry = 0.0
    while True:
        try:
            tg, tc = gpu_temp(), cpu_temp()
            hot = max([x for x in (tg, tc) if x is not None] or [None])
            cur = current_profile()
            want = pick_profile(hot, cur)
            need = bool(want) and want != cur
            # 配置写进去了但风扇没跟上（FanControl 自己回写配置就是这种坑）→ 60 秒重试一次
            if want and not need and not fan_ok(want) and time.time() - last_retry > 60:
                log("风扇没跟上：当前 %s%% / %s 档目标 %d%% → 重新下发"
                    % (gpu_fan(), want, PROFILES[want]["gpu"]))
                last_retry = time.time()
                need = True
            if need:
                log("温度 GPU=%s CPU=%s -> 切 %s 档" % (tg, tc, want))
                apply(want)
            time.sleep(POLL_SEC)
        except KeyboardInterrupt:
            log("看门狗退出")
            return 0
        except Exception as e:
            log("看门狗异常（继续跑）: %s" % e)
            time.sleep(POLL_SEC)


def status():
    row = smi("name", "temperature.gpu", "fan.speed", "power.draw", "power.limit", "memory.used")
    if row:
        print("gpu   : %s" % row[0])
        print("temp  : %s C   fan: %s%%   power: %s / %s W" % tuple(row[1:5]))
        print("vram  : %s MiB" % row[5])
    else:
        print("nvidia-smi 不可用")
    print("cpu   : %s C" % cpu_temp())
    print("fanctl: %s" % ("running" if fancontrol_running() else "NOT running"))
    print("mode  : %s" % (current_profile() or "未知（还没切过档）"))
    for name in PROFILES:
        p = os.path.join(CFG_DIR, name + ".json")
        print("%-6s: %s (GPU %d%%)" % (name, "ok" if os.path.exists(p) else "缺失", PROFILES[name]["gpu"]))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--make", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--watch", action="store_true")
    ap.add_argument("--task", action="store_true")
    ap.add_argument("--daily", action="store_true")
    ap.add_argument("--apply", choices=list(PROFILES) + ["task"])
    a = ap.parse_args()

    if a.status:
        return status()
    if a.make:
        build(force=a.force)
        return status()
    # 换档 / 看门狗：非管理员先自我提权重开，否则切了等于没切
    if (a.watch or a.apply or a.task or a.daily) and not is_admin():
        log("非管理员启动，正在申请管理员权限重开（UAC 请点「是」）")
        if relaunch_as_admin():
            return 0
        log("没有拿到管理员权限 —— 风扇不会真的动")
        return 5
    if a.watch:
        return watch()
    if a.apply:
        return apply(a.apply)
    if a.task:
        return apply("train")
    if a.daily:
        return apply("daily")
    return status()


if __name__ == "__main__":
    sys.exit(main())
