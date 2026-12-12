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
  python scripts/fan-mode.py --task            # 计算任务开始：切 task 档（无 task.json 时 medium）
  python scripts/fan-mode.py --daily           # 兼容旧调用
  python scripts/fan-mode.py --watch           # 常驻看门狗（>80C 自动进训练档）
"""
import argparse
import ctypes
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FC_EXE = r"C:\Program Files (x86)\FanControl\FanControl.exe"
FC_USER_CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
CFG_DIR = os.path.join(ROOT, "config", "fan")
STATE_FILE = os.path.join(CFG_DIR, "state.json")
LOCK_FILE = os.path.join(CFG_DIR, "lock.json")
LOG_FILE = os.path.join(ROOT, "logs", "fan.log")
CREATE_NO_WINDOW = 0x08000000
FORCE = False          # --force：绕过 auto-off 的切档闸（只有显式加参数才会置 True）

# 档位 = 主人自己的配置文件（config/fan/<名字>.json），脚本**只负责切换，不改数值**。
# 2026-12-07 主人反馈：以前 apply() 用 PROFILES 里的死值（日常 22 / 任务 61）重建模板，
# 把他调好的 53~54 覆盖掉了。现在数值一律以配置文件为准。
PROFILE_NAMES = ("daily", "medium", "train", "task")
PROFILES = {k: {} for k in PROFILE_NAMES}
ALIAS = {"idle": "daily", "hot": "train"}


def profile_path(name):
    """档位对应的配置文件；task 没单独文件时退回 train。"""
    p = os.path.join(CFG_DIR, str(name) + ".json")
    if os.path.exists(p):
        return p
    if name == "task":
        return os.path.join(CFG_DIR, "train.json")
    return p


def profile_target(name):
    """从配置文件里读出 GPU 目标（只用于校验实际风扇是否跟上，不参与下发）。"""
    try:
        with open(profile_path(name), "r", encoding="utf-8-sig") as f:
            data = json.load(f)
        for card in data["FanControl"]["Controls"]:
            if _card_key(card.get("Identifier"), card.get("NickName")) == "gpu":
                return int(card.get("ManualControlValue", -1))
    except Exception:
        pass
    return None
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


def build(force=False, only=None):
    """只为**缺失**的档位补一份（内容照抄当前生效配置），绝不改写已存在的文件。

    主人的档位文件是他自己在 FanControl 里调好的（GPU 53~54 等），脚本无权重建。
    only：只补这一档（切档时别顺手把 train 之类没配过的档位造出来 —— 造出来的是
    "照抄当前配置"的空壳，真让它生效等于把风扇拉回日常值）。
    """
    os.makedirs(CFG_DIR, exist_ok=True)
    paths = {k: os.path.join(CFG_DIR, k + ".json") for k in PROFILES}
    wanted = [only] if only in PROFILES else list(PROFILES)
    missing = [k for k in wanted if force or not os.path.exists(paths[k])]
    if not missing:
        return paths
    cfg = read_source_config()
    for name in missing:
        tmp = paths[name] + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.replace(tmp, paths[name])
    log("补齐缺失的档位文件（照抄当前配置，未改数值）: " + ", ".join(missing))
    return paths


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



TARGET_FILE = os.path.join(CFG_DIR, "target.txt")


def set_target(value):
    """把目标转速写成一个数字文件（0 显存/0 UAC/不重启 FanControl）。

    FanControl 里把 GPU 风扇设为「跟随曲线」，曲线输入选 File 自定义传感器指向这个文件，
    我们只改这个数字，风扇就跟着变 —— 不杀进程、不提权。
    """
    try:
        v = max(0, min(100, int(value)))
    except Exception:
        log("目标值无效: %r" % (value,))
        return 2
    os.makedirs(CFG_DIR, exist_ok=True)
    with open(TARGET_FILE, "w", encoding="utf-8") as f:
        f.write(str(v))
    log("目标转速已写入 %s = %d%%（FanControl 若接了文件传感器会立刻生效）" % (TARGET_FILE, v))
    return 0


def read_lock():
    """任务锁：任务期间钉住某一档，看门狗不许按温度乱切。过期即失效。"""
    try:
        with open(LOCK_FILE, "r", encoding="utf-8") as f:
            d = json.load(f) or {}
        if int(d.get("until", 0)) > int(time.time() * 1000):
            return d
    except Exception:
        pass
    return None


def write_lock(profile, minutes=15, job=""):
    os.makedirs(CFG_DIR, exist_ok=True)
    d = {"profile": profile, "job": job,
         "until": int((time.time() + max(1, minutes) * 60) * 1000),
         "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    with open(LOCK_FILE, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=2)
    return d


def clear_lock():
    try:
        os.remove(LOCK_FILE)
    except FileNotFoundError:
        pass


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
    # 2026-12-07 主人要求：只有他显式要切的时候才动 FanControl。
    # auto-off 存在 ⇒ 任何调用方（计划任务/看门狗/其它脚本）一律拒绝，避免正在改配置时被关掉重开。
    if os.path.exists(os.path.join(CFG_DIR, "auto-off")) and not FORCE:
        log("auto-off 存在：拒绝切档（不会关/重启 FanControl）。要切档先删掉 config/fan/auto-off")
        return 6
    name = ALIAS.get(profile, profile)
    if name not in PROFILES:
        log("未知档位: %s" % profile)
        return 2
    if not os.path.exists(FC_EXE):
        log("找不到 FanControl.exe: %s" % FC_EXE)
        return 3
    # 2026-12-12：已经在该档、且风扇真的到位 → 什么都不做。
    # 以前每次唤醒/卸载都无条件重载一次 FanControl，停止脚本里连调两次
    # （--release 再 --idle）时风扇会停在旧值上，日志里那句「未达预期 22% / 目标 40%」就是这么来的。
    if current_profile() == name and fan_ok(name):
        log("已在 %s 档且风扇到位（%s%%），无需重载 FanControl" % (name, gpu_fan()))
        return 0
    cfg = build(force=False, only=name)[name]   # 主人自己的档位文件（只读，不改数值）
    active = os.path.join(CFG_DIR, "active.json")
    want = profile_target(name)
    # 覆盖 active.json 前先留一份：这个文件是 FanControl 加载并在退出时回写的，
    # 主人手动在界面里调过的值只存在这里，绝不能一句覆盖就没了。
    try:
        if os.path.exists(active):
            shutil.copyfile(active, active + ".bak-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
            baks = sorted([f for f in os.listdir(CFG_DIR) if f.startswith("active.json.bak-")])
            for old in baks[:-5]:
                try:
                    os.remove(os.path.join(CFG_DIR, old))
                except OSError:
                    pass
    except Exception as e:
        log("备份 active.json 失败（继续）: %s" % e)
    # ★ 只改文件再 -c 重新加载并不可靠：实测同一进程里 reload 之后风扇还是按旧曲线跑
    #   （61% 目标实际只到 35~42%）。所以换档 = 先把 FanControl 停掉、再按新配置冷启动，
    #   这样它一定是「启动即加载」，三档占空比才会真的落到风扇上。
    # 2026-12-07 实测：FanControl 收到 `-c 新配置` 会在**现有进程内**热加载（进程数不变、
    # 不需要管理员、不弹 UAC）—— 所以不用再杀进程重启了。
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
    if want is not None:
        while time.time() - t0 < wait:
            time.sleep(2)
            cur = gpu_fan()
            if cur is None or abs(cur - want) <= 5:
                break
    ok = True if (cur is None or want is None) else (abs(cur - want) <= 8)
    write_state(name, ok, "gpu_fan=%s want=%s" % (cur, want))
    log("切到 %s 档 -> GPU 风扇 %s%%（配置目标 %s%%）%s" % (name, cur, want, "" if ok else "  ⚠ 未达预期"))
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
    return abs(f - (profile_target(profile) or 0)) <= tol if profile_target(profile) else True


SAFETY_FILE = os.path.join(CFG_DIR, "safety.json")
SAFETY_BAK = os.path.join(CFG_DIR, "safety-backup.json")
SAFETY_DEFAULT = {"enabled": False, "gpu_hot": 85, "cpu_hot": 90, "release": 78,
                  "boost": 15, "check_sec": 20}


def read_safety():
    d = dict(SAFETY_DEFAULT)
    try:
        with open(SAFETY_FILE, "r", encoding="utf-8") as f:
            d.update(json.load(f) or {})
    except Exception:
        pass
    return d


def _bump_active(delta):
    """在当前生效配置的基础上把风扇目标整体加减 delta（相对值，不写死任何档位）。"""
    active = os.path.join(CFG_DIR, "active.json")
    src = active if os.path.exists(active) else FC_USER_CFG
    with open(src, "r", encoding="utf-8-sig") as f:
        data = json.load(f)
    n = 0
    for card in data["FanControl"]["Controls"]:
        if not card.get("Enable"):
            continue
        try:
            cur = int(card.get("ManualControlValue", 0))
        except Exception:
            continue
        if cur <= 0:
            continue
        card["ManualControl"] = True
        card["ManualControlValue"] = max(0, min(100, cur + delta))
        n += 1
    return data, n


def safety_guard():
    """只在温度异常时把风扇拉高一点，回落即还原。全程不动 daily/medium/train。"""
    cfg = read_safety()
    if not cfg.get("enabled"):
        log("高温兜底未启用（config/fan/safety.json 里 enabled=false），不碰 FanControl")
        return 0
    if not is_admin():
        log("高温兜底需要管理员权限（FanControl 才认），本次跳过")
        return 5
    active = os.path.join(CFG_DIR, "active.json")
    boosted = os.path.exists(SAFETY_BAK)
    log("高温兜底启动：GPU>=%d 或 CPU>=%d 拉高 %d%%，回落 %d 以下还原"
        % (cfg["gpu_hot"], cfg["cpu_hot"], cfg["boost"], cfg["release"]))
    while True:
        try:
            tg, tc = gpu_temp(), cpu_temp()
            hot = max([x for x in (tg, tc) if x is not None] or [0])
            if not boosted and (hot >= cfg["gpu_hot"] or (tc is not None and tc >= cfg["cpu_hot"])):
                shutil.copyfile(active, SAFETY_BAK)
                data, n = _bump_active(int(cfg["boost"]))
                with open(active, "w", encoding="utf-8") as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True,
                               timeout=20, creationflags=CREATE_NO_WINDOW)
                time.sleep(1.5)
                subprocess.Popen([FC_EXE, "-c", active, "-m"], creationflags=CREATE_NO_WINDOW)
                boosted = True
                log("温度 %sC 异常 → 已拉高 %d%%（%d 个风扇），原配置备份在 safety-backup.json" % (hot, cfg["boost"], n))
            elif boosted and hot and hot <= cfg["release"]:
                shutil.copyfile(SAFETY_BAK, active)
                os.remove(SAFETY_BAK)
                subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True,
                               timeout=20, creationflags=CREATE_NO_WINDOW)
                time.sleep(1.5)
                subprocess.Popen([FC_EXE, "-c", active, "-m"], creationflags=CREATE_NO_WINDOW)
                boosted = False
                log("温度回落 %sC → 已还原你原来的风扇配置" % hot)
        except Exception as e:
            log("兜底循环异常（继续）: %s" % e)
        time.sleep(max(5, int(cfg["check_sec"])))


def watch():
    # 2026-12-07 主人要求：他只让切换配置，没让脚本自己反复动风扇。
    # 只要 config/fan/auto-off 这个文件在，看门狗就不工作（无论谁把它拉起来）。
    if os.path.exists(os.path.join(CFG_DIR, "auto-off")):
        log("看门狗已禁用（config/fan/auto-off 存在）：只在显式 --task/--lock/--release/--idle 时切档")
        return 0
    log("看门狗启动：>=%dC 训练档 / %d~%dC 中间档 / <=%dC 日常档，每 %ds 轮询"
        % (T_HOT, T_WARM, T_HOT, T_COOL, POLL_SEC))
    last_retry = 0.0
    while True:
        try:
            # ── 任务锁：任务期间保持 active，不按温度乱切 ──────────────
            lock = read_lock()
            if lock:
                if current_profile() != lock["profile"]:
                    log("任务锁生效：切到 %s 档并锁定（剩 %d 秒），期间不按温度切换"
                        % (lock["profile"], max(0, (int(lock["until"]) - int(time.time() * 1000)) // 1000)))
                    apply(lock["profile"], wait=10)
                time.sleep(POLL_SEC)
                continue
            tg, tc = gpu_temp(), cpu_temp()
            hot = max([x for x in (tg, tc) if x is not None] or [None])
            cur = current_profile()
            want = pick_profile(hot, cur)
            need = bool(want) and want != cur
            # 配置写进去了但风扇没跟上（FanControl 自己回写配置就是这种坑）→ 60 秒重试一次
            if want and not need and not fan_ok(want) and time.time() - last_retry > 60:
                log("风扇没跟上：当前 %s%% / %s 档目标 %d%% → 重新下发"
                    % (gpu_fan(), want, profile_target(want)))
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
        print("%-6s: %s (GPU 目标 %s%%)" % (name, "ok" if os.path.exists(p) else "缺失", profile_target(name)))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--make", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--watch", action="store_true")
    ap.add_argument("--set-gpu", type=int, metavar="PCT", help="只写目标转速文件，不动 FanControl、不提权")
    ap.add_argument("--safety", action="store_true", help="高温兜底：只在异常温度时相对拉高，回落还原")
    ap.add_argument("--task", action="store_true")
    ap.add_argument("--daily", action="store_true")
    ap.add_argument("--apply", choices=list(PROFILES) + ["task"])
    ap.add_argument("--lock", choices=list(PROFILES), help="任务开始时锁住某档（默认 active 语义走 --task）")
    ap.add_argument("--minutes", type=int, default=15, help="锁的有效分钟数，调用可续期")
    ap.add_argument("--job", default="", help="任务标识，便于 status 分辨")
    ap.add_argument("--release", action="store_true", help="单任务结束：解锁并归还 medium")
    ap.add_argument("--idle", action="store_true", help="全部输出完成：解锁并回到 daily")
    a = ap.parse_args()
    global FORCE
    FORCE = bool(a.force)

    if a.set_gpu is not None:
        return set_target(a.set_gpu)
    if a.status:
        return status()
    if a.make:
        build(force=a.force)
        return status()
    # 换档 / 看门狗：非管理员先自我提权重开，否则切了等于没切
    if (a.watch or (a.safety and read_safety().get("enabled"))) and not is_admin():
        log("非管理员启动，正在申请管理员权限重开（UAC 请点「是」）")
        if relaunch_as_admin():
            return 0
        log("没有拿到管理员权限 —— 风扇不会真的动")
        return 5
    if a.safety:
        return safety_guard()
    if a.watch:
        return watch()
    if a.release:
        clear_lock()
        log("任务结束：解锁，归还 medium 档")
        return apply("medium")
    if a.idle:
        clear_lock()
        log("全部输出完成：解锁，回到 daily 档")
        return apply("daily")
    if a.lock:
        d = write_lock(a.lock, a.minutes, a.job)
        log("任务开始：锁定 %s 档 %d 分钟（job=%s）" % (a.lock, a.minutes, a.job or "-"))
        return apply(a.lock)
    if a.apply:
        return apply(a.apply)
    if a.task:
        # 2026-12-12 修：旧实现锁的是 "active"（只要 active.json 存在），而 apply() 只认
        # daily/medium/train/task —— 于是每次本地算力启动都只打一句「未知档位: active」就返回，
        # 风扇压根没升档（GPU 满负载还挂在日常 22% 上，热到降频，看起来就是"本地算力跑不满"）。
        # 现在：主人自己调好的 task.json 在就切 task，没有就退回 medium；数值仍全部来自配置文件。
        target = "task" if os.path.exists(os.path.join(CFG_DIR, "task.json")) else "medium"
        write_lock(target, a.minutes, "task")
        return apply(target)
    if a.daily:
        clear_lock()
        return apply("daily")
    return status()


if __name__ == "__main__":
    sys.exit(main())
