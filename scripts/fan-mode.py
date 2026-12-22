# -*- coding: utf-8 -*-
"""fan-mode.py —— FanControl 自动调档（温度区间 + 持续负载），带手动覆盖

为什么改成这样（2026-12-19 主人反馈）：
  「小任务/检测类任务明明没到 60 度也切到 active，很吵；手动调也没用；
   不会自己按负载和温度降回来。」

  根因有三个：
    ① 任何脚本一跑 --task/--lock 就**无条件**切到 task 档（GPU 56/60/60/60，
       全套最猛），根本不看温度和持续时间 —— 跑个 nvidia-smi 也升档；
    ② 原来看门狗只有「GPU>60 进 active / <=52 回 daily」两态，56% 压不住 65C，
       于是 60↔74 来回跳，日志里全是「反复切档」；
    ③ 任务锁、看门狗、模型代理、出图脚本四边互相覆盖，主人手动调的立刻被顶回去。

  现在：
    · 判定拆进 scripts/fanlogic.py（纯函数，有单测 tests/test_fanlogic.py）：
      温度分区间 + 持续负载（GPU 利用率/功耗两条线）双条件才升档，凉下来持续才降档，
      每次只跳一级、有最小驻留时间，不横跳。
    · `--task` / `--lock` / 模型代理的「要升档」统统变成**申请**，不再直接压档；
      真正切不切由看门狗按温度和负载决定。
    · 手动覆盖最高优先：--manual/--pin 钉住一档，看门狗不推翻；--auto 交还自动。
      只有熔断（GPU≥88 / CPU≥92）和 80C 以上会压过手动 —— 保硬件。
    · 下发改成「子进程做管理员操作」：只在需要时由提权子进程写配置并让 FanControl
      热加载，本进程永远不需要管理员（计划任务/看门狗 Windows 会话里 UIA 碰不到界面，
      这是唯一稳定的路）。

用法:
  python scripts/fan-mode.py --status              # 温度/转速/当前档/为什么
  python scripts/fan-mode.py --doctor              # 自检：谁能动风扇、配置写不写得进
  python scripts/fan-mode.py --manual daily 30     # 手动钉住 daily 30 分钟（0/省略=永久）
  python scripts/fan-mode.py --auto                # 取消手动，交还自动
  python scripts/fan-mode.py --unlock              # 兼容旧名，等同 --auto
  python scripts/fan-mode.py --task [--minutes 15] # 申请任务档（=允许升到 task，不是立刻切）
  python scripts/fan-mode.py --daily               # 兼容旧调用：撤销申请 + 立刻回 daily
  python scripts/fan-mode.py --watch               # 常驻看门狗（计划任务 QQBotFanWatch）

档位数值全部来自 config/fan/<名字>.json（主人自己在 FanControl 里调好的），脚本只切换不改数值。
门限可在 config/fan/policy.json 里覆盖（见 fanlogic.DEFAULTS）。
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import fanlogic
except Exception as _e:        # 逻辑模块丢了也还能手动切档，只是没有自动判定
    fanlogic = None
    _FANLOGIC_ERR = _e
else:
    _FANLOGIC_ERR = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FC_EXE = r"C:\Program Files (x86)\FanControl\FanControl.exe"
FC_USER_CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
CFG_DIR = os.path.join(ROOT, "config", "fan")
STATE_FILE = os.path.join(CFG_DIR, "state.json")
LOCK_FILE = os.path.join(CFG_DIR, "lock.json")
MANUAL_FILE = os.path.join(CFG_DIR, "manual.json")
POLICY_FILE = os.path.join(CFG_DIR, "policy.json")
REQUEST_FILE = os.path.join(CFG_DIR, "request.json")
LOG_FILE = os.path.join(ROOT, "logs", "fan.log")
CREATE_NO_WINDOW = 0x08000000
FORCE = False          # --force：绕过 auto-off 的切档闸（只有显式加参数才会置 True）

# 档位 = 主人自己的配置文件（config/fan/<名字>.json），脚本**只负责切换，不改数值**。
# 2026-12-07 主人反馈：以前 apply() 用 PROFILES 里的死值（日常 22 / 任务 61）重建模板，
# 把他调好的 53~54 覆盖掉了。现在数值一律以配置文件为准。
PROFILE_NAMES = ("daily", "medium", "train", "task")
PROFILES = {k: {} for k in PROFILE_NAMES}
# PROFILES 是 dict（旧代码要 key 判存在），但判定里要比较「谁比谁高」，
# 所以另开一个有序列表，不要拿 dict 去 .index（2026-12-19 实测会抛
# 'dict' object has no attribute 'index'，把整轮看门狗跳过去了）。
# 音量从静到吵：daily < train < medium < task。
# 注意不能直接用 PROFILE_NAMES 的顺序当高低：train 排在 medium 前面只是因为它是后加的，
# 它的 GPU 目标（22%）其实比 medium（40%）还安静。拿错顺序会让「申请上限」
# 判定把 medium 当成比 train 低，热的时候该升却不升（或反过来硬压）。
PROFILE_ORDER = ["daily", "train", "medium", "task"]
ALIAS = {"idle": "daily", "hot": "train"}


def rank(profile):
    """档位高低：0=最安静。未知档位当作最低，宁可不动。"""
    try:
        return PROFILE_ORDER.index(profile)
    except ValueError:
        return 0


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
# ── 看门狗阈值（旧的两态常量，保留只为兼容旧调用方的引用）────────────
# 真正的门限都在 fanlogic.DEFAULTS 里，主人可用 config/fan/policy.json 覆盖。
T_ACTIVE = 74          # 起飞门限（fanlogic t_high_up）
ACTIVE_PROFILE = "task"
DAILY_PROFILE = "daily"
POLL_SEC = 15


def criteria():
    """默认门限 + config/fan/policy.json 覆盖。"""
    policy = None
    try:
        with open(POLICY_FILE, "r", encoding="utf-8-sig") as f:
            policy = json.load(f)
    except Exception:
        pass
    if fanlogic is None:
        return None
    return fanlogic.criteria(policy)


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


def _fancontrol_alive():
    """三路探测 FanControl 进程。返回 True / False / None（None=查不到，无权限）。

    2026-12-19 修：原来只调 tasklist，可 tasklist 在受限权限下会直接
    「ERROR: Access denied」——连 python.exe 都查不到，于是永远返回 False。
    不能拿「查不到」当「没在跑」，否则会把正常状态误判成故障。
    """
    # ① tasklist（最轻，管理员下最可靠）
    try:
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq FanControl.exe", "/NH"],
                             capture_output=True, text=True, timeout=15,
                             encoding="gbk", errors="ignore",
                             creationflags=CREATE_NO_WINDOW)
        s = (out.stdout or "")
        if out.returncode == 0 and "FanControl.exe" in s:
            return True
        if out.returncode == 0 and "暂时没有" in s or "No tasks" in s:
            return False
    except Exception:
        pass
    # ② psutil / ctypes 兜底：按名字枚举
    try:
        import ctypes
        from ctypes import wintypes
        TH32CS_SNAPPROCESS = 0x2

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [("dwSize", wintypes.DWORD),
                        ("cntUsage", wintypes.DWORD),
                        ("th32ProcessID", wintypes.DWORD),
                        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                        ("th32ModuleID", wintypes.DWORD),
                        ("cntThreads", wintypes.DWORD),
                        ("th32ParentProcessID", wintypes.DWORD),
                        ("pcPriClassBase", ctypes.c_long),
                        ("dwFlags", wintypes.DWORD),
                        ("szExeFile", wintypes.WCHAR * 260)]
        k32 = ctypes.windll.kernel32
        snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if snap and snap != -1:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            found = False
            try:
                ok = k32.Process32FirstW(snap, ctypes.byref(entry))
                while ok:
                    if entry.szExeFile.lower() == "fancontrol.exe":
                        found = True
                        break
                    ok = k32.Process32NextW(snap, ctypes.byref(entry))
            finally:
                k32.CloseHandle(snap)
            return found
    except Exception:
        pass
    # ③ 拿不到
    try:
        import psutil
        for p in psutil.process_iter(["name"]):
            if (p.info.get("name") or "").lower() == "fancontrol.exe":
                return True
        return False
    except Exception:
        return None


def fancontrol_running(unknown_ok=True):
    """FanControl 是否在跑。

    unknown_ok=True（默认）：查不到就当「可能活着」，避免误报。
    关键判断点用 fancontrol_running(unknown_ok=False)，只有确证在跑才放行。
    """
    r = _fancontrol_alive()
    if r is None:
        return bool(unknown_ok)
    return r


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


# ── 手动覆盖 / 申请 / 判定状态 ────────────────────────────────────
def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            return json.load(f) or {}
    except Exception:
        return {}


def _write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def read_manual():
    """手动覆盖 {"profile": 档, "until": ms（0=永久）, "by": 谁}；过期即视为没有。"""
    d = _read_json(MANUAL_FILE)
    if not d.get("profile"):
        return None
    until = int(d.get("until") or 0)
    if until and until <= int(time.time() * 1000):
        return None
    return d


def write_manual(profile, minutes=0, by="cli"):
    until = 0 if not minutes else int((time.time() + minutes * 60) * 1000)
    d = {"profile": profile, "until": until, "by": by,
         "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    _write_json(MANUAL_FILE, d)
    return d


def clear_manual():
    try:
        os.remove(MANUAL_FILE)
    except FileNotFoundError:
        pass


def read_request():
    """任务申请：{"profile": 最高允许升到哪档, "until": ms}。过期即失效。"""
    d = _read_json(REQUEST_FILE)
    if not d.get("profile"):
        return None
    if int(d.get("until") or 0) <= int(time.time() * 1000):
        return None
    return d


def write_request(profile, minutes=20, job=""):
    d = {"profile": profile, "job": job,
         "until": int((time.time() + max(1, minutes) * 60) * 1000),
         "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    _write_json(REQUEST_FILE, d)
    return d


def clear_request():
    try:
        os.remove(REQUEST_FILE)
    except FileNotFoundError:
        pass


CTL_FILE = os.path.join(CFG_DIR, "controller.json")


def load_ctl_state():
    """看门狗重启后要能接上：上次的档、进档时间、负载计时都存一份。"""
    d = _read_json(CTL_FILE)
    return d


def save_ctl_state(cur, t_since, sustain_start, last_heavy):
    _write_json(CTL_FILE, {"cur": cur, "t_since": t_since,
                           "sustain_start": sustain_start, "last_heavy": last_heavy,
                           "at": int(time.time())})


def sample():
    """一次采样：温度、转速、功耗、利用率、CPU 温度。读不到的字段为 None。"""
    row = smi("temperature.gpu", "fan.speed", "power.draw", "utilization.gpu") or []

    def _num(v):
        try:
            return float(v)
        except Exception:
            return None
    vals = [_num(x) for x in (list(row) + [None] * 4)[:4]]
    return {"temp": None if vals[0] is None else int(vals[0]),
            "fan": None if vals[1] is None else int(vals[1]),
            "watts": vals[2],
            "util": None if vals[3] is None else int(vals[3]),
            "cpu": cpu_temp()}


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


# ── 下发：写档位配置 + 让 FanControl 重新加载 ─────────────────────
LIVE_DIR = os.path.join(CFG_DIR, "live")
_LAST_DISPATCH = {"at": 0.0, "fail": 0}


def _active_card(profile):
    """该档「真正生效」后每张风扇卡应该是什么值 —— 全部来自配置文件，不硬编码。"""
    out = {}
    try:
        with open(profile_path(profile), "r", encoding="utf-8-sig") as f:
            data = json.load(f)
        for card in data["FanControl"]["Controls"]:
            if not card.get("Enable"):
                continue
            out[card.get("NickName") or card.get("Identifier")] = int(
                card.get("ManualControlValue", -1))
    except Exception:
        return {}
    return out


def _fancontrol_restarted_with(cfg_path):
    """让 FanControl 用 cfg_path 重新载入（-c 热加载 2026-12-19 实测会掉回旧值，
    冷启动才稳）。只有确证它在跑才动手；杀掉后等它退出再拉起来。"""
    try:
        subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True,
                       timeout=20, creationflags=CREATE_NO_WINDOW)
    except Exception:
        pass
    for _ in range(20):
        if _fancontrol_alive() is False:
            break
        time.sleep(0.5)
    time.sleep(1.0)
    subprocess.Popen([FC_EXE, "-c", cfg_path, "-m"], creationflags=CREATE_NO_WINDOW)


def apply(profile, wait=20, restart=False):
    """切到某一档。返回 0=到位 / 4=风扇没跟上 / 其它=拒绝或失败。

    auto-off 存在 ⇒ 一律拒绝（主人在改配置时别去动 FanControl）。
    已经在该档且风扇到位 ⇒ 直接返回，绝不重复重载。
    """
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
    if current_profile() == name and fan_ok(name):
        log("已在 %s 档且风扇到位（%s%%），无需动 FanControl" % (name, gpu_fan()))
        return 0

    src = build(force=False, only=name)[name]
    active = os.path.join(CFG_DIR, "active.json")
    want = profile_target(name)
    # active.json 是 FanControl 自己回写的，主人手调的只存在这里 —— 覆盖前留底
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

    # 写一份「这次要生效」的配置到我们自己可写的地方
    os.makedirs(LIVE_DIR, exist_ok=True)
    live = os.path.join(LIVE_DIR, name + ".json")
    try:
        shutil.copyfile(src, live)
    except Exception as e:
        log("写运行配置失败: %s" % e)
        return 7
    try:
        with open(active, "w", encoding="utf-8") as f:
            f.write(io.open(src, encoding="utf-8-sig").read())
    except Exception:
        pass          # active.json 写不进去不算失败，LIVE 那份才是实际加载的

    _LAST_DISPATCH["at"] = time.time()
    if restart:
        log("重启 FanControl 载入 %s 档配置" % name)
        _fancontrol_restarted_with(live)
    else:
        log("让 FanControl 载入 %s 档配置（%s）" % (name, os.path.basename(live)))
        subprocess.Popen([FC_EXE, "-c", live, "-m"], creationflags=CREATE_NO_WINDOW)

    t0, cur = time.time(), gpu_fan()
    if want is not None:
        while time.time() - t0 < wait:
            time.sleep(2)
            cur = gpu_fan()
            if cur is None or abs(cur - want) <= 5:
                break
    ok = True if (cur is None or want is None) else (abs(cur - want) <= 8)
    if ok:
        _LAST_DISPATCH["fail"] = 0
    else:
        _LAST_DISPATCH["fail"] = _LAST_DISPATCH.get("fail", 0) + 1
    write_state(name, ok, "gpu_fan=%s want=%s" % (cur, want))
    log("切到 %s 档 -> GPU 风扇 %s%%（配置目标 %s%%）%s"
        % (name, cur, want, "" if ok else "  ⚠ 未达预期（下次换档再试，不连环重启）"))
    return 0 if ok else 4


def pick_profile(temp, cur=None):
    """兼容旧调用：单看温度的两态判定已废弃，真正的判定在 fanlogic.decide()。"""
    if fanlogic is None or temp is None:
        return None
    c = criteria()
    if cur == c["high"]:
        return c["low"] if temp <= c["t_high_down"] else None
    return c["high"] if temp >= c["t_high_up"] else (c["low"] if cur not in (None, c["low"]) else None)


def fan_ok(profile, tol=10):
    """实际风扇是否真的到了该档的目标值（state.json 写的是「意图」，不是事实）。

    2026-12-19 修：FanControl 没在跑时必须返回 False。以前只看转速差，
    而没受控的显卡固件默认转速（22%）恰好等于 daily 目标，于是白白判成 OK，
    apply() 里那句「已在 daily 档且风扇到位，无需重载」就再也不会去拉起 FanControl。
    """
    r = _fancontrol_alive()
    if r is False:
        return False          # 确证没在跑
    if r is None:
        return False          # 查不到也不信任（宁可重载一次）
    f = gpu_fan()
    if f is None:
        # 2026-12-19 修：以前这里 return True（查不到转速就当正常）。
        # 这是最坑的静默通过：nvidia-smi 一时读不到就判达标，
        # apply() 的「无需重载」捷径会一直生效，风扇永远修不回来。
        # 现在查不到 = 不信任 = 不通过，让上层重新下发一次。
        return False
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


HEALTH_FILE = os.path.join(CFG_DIR, "health.json")


def _parent_alive(ppid):
    if not ppid:
        return True
    try:
        import psutil
        return psutil.pid_exists(ppid)
    except Exception:
        return True


def _write_health(cur, note=""):
    try:
        _write_json(HEALTH_FILE, {"pid": os.getpid(), "profile": cur, "note": note,
                                  "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                                  "ts": int(time.time())})
    except Exception:
        pass


def watch(once=False):
    """常驻看门狗：每 POLL_SEC 采样一次，交给 fanlogic 决定要不要换档。

    只做三件事：采样 → 判定 → （需要时）下发。
    判定规矩全在 fanlogic 里，这里不写任何温度数字。
    """
    if os.path.exists(os.path.join(CFG_DIR, "auto-off")):
        log("看门狗已禁用（config/fan/auto-off 存在）：不再自动调档")
        return 0
    if fanlogic is None:
        log("找不到 fanlogic.py（%s），自动判定不可用；只能 --manual 手动锁档" % _FANLOGIC_ERR)
        return 5
    c = criteria()
    log("看门狗启动：≥%dC 且持续重负载升 medium / ≥%dC 升 task；凉到 %dC/%dC 且持续 %ds 才降；"
        "每 %ds 采样；手动覆盖优先（%s）"
        % (c["t_mid_up"], c["t_high_up"], c["t_mid_down"], c["t_high_down"],
           c["calm_sec"], c["poll_sec"], MANUAL_FILE))

    st = load_ctl_state()
    now = time.time()
    ctl = fanlogic.Controller(c, cur=st.get("cur") or current_profile() or c["low"], now=now)
    ctl.t_since = float(st.get("t_since") or now)
    ctl.load.sustain_start = st.get("sustain_start")
    ctl.load.last_heavy = st.get("last_heavy")
    ppid = os.getppid() if hasattr(os, "getppid") else 0
    idle_rounds = 0

    while True:
        try:
            s = sample()
            now = time.time()
            manual = read_manual()
            req = read_request()
            disabled = os.path.exists(os.path.join(CFG_DIR, "auto-off"))
            target, why = ctl.decide(gpu_temp=s["temp"], cpu_temp=s["cpu"], util=s["util"],
                                     watts=s["watts"], now=now, override=manual,
                                     disabled=disabled)
            # 申请（--task/--lock/模型代理）只是「允许升到哪一档」的上限，绝不直接压档
            if target and req and rank(target) > rank(req["profile"]):
                log("申请上限是 %s，%s 超过上限 → 这次不升（%s）" % (req["profile"], target, why))
                ctl.cur, ctl.t_since = ctl.cur, now
                target = None
            if target and target != current_profile():
                log("自动换档 %s → %s：%s" % (ctl.cur, target, why))
                apply(target, wait=12)
            elif target:
                apply(target, wait=0)      # state.json 落后了，补一次（apply 内部会跳过）
            else:
                # 已经在该档但风扇被 FanControl 自己回写掉了 → 限次重试，绝不连环重启
                cur = current_profile()
                if cur and cur == ctl.cur and not fan_ok(cur) \
                        and time.time() - _LAST_DISPATCH["at"] > 120 \
                        and _LAST_DISPATCH["fail"] < 3:
                    log("风扇没跟上（当前 %s%% / %s 档目标 %s%%）→ 重新下发"
                        % (gpu_fan(), cur, profile_target(cur)))
                    apply(cur, wait=8)
            _write_health(ctl.cur, why or "")
            save_ctl_state(ctl.cur, ctl.t_since, ctl.load.sustain_start, ctl.load.last_heavy)

            if once:
                return 0
            # 被计划任务/任务管理器收掉时优雅退出，不当僵尸
            if not _parent_alive(ppid):
                log("父进程已退出，看门狗正常收尾")
                return 0
            idle_rounds += 1
            time.sleep(c["poll_sec"])
        except KeyboardInterrupt:
            log("看门狗退出")
            return 0
        except Exception as e:
            log("看门狗异常（继续跑）: %s" % e)
            time.sleep(POLL_SEC)


def status():
    s = sample()
    row = smi("name", "temperature.gpu", "fan.speed", "power.draw", "power.limit", "utilization.gpu")
    if row:
        print("gpu   : %s" % row[0])
        print("temp  : %s C   fan: %s%%   power: %s / %s W   util: %s%%"
              % (row[1], row[2], row[3], row[4], row[5]))
    else:
        print("nvidia-smi 不可用")
    print("cpu   : %s C" % s["cpu"])
    _r = _fancontrol_alive()
    print("fanctl: %s" % ("running" if _r else ("NOT running" if _r is False
                                                else "unknown（权限不足，查不到）")))
    cur = current_profile()
    print("mode  : %s%s" % (cur or "未知（还没切过档）", "" if fan_ok(cur) else "  ⚠ 风扇没跟上目标"))
    man = read_manual()
    if man:
        left = int(man["until"]) and max(0, (int(man["until"]) - int(time.time() * 1000)) // 1000)
        print("manual: 钉在 %s（%s）" % (man["profile"], "%d 秒后失效" % left if left else "永久"))
    else:
        print("manual: 无（自动判定中）")
    req = read_request()
    if req:
        print("request: 允许升到 %s（%s，剩 %d 秒）"
              % (req["profile"], req.get("job") or "-",
                 max(0, (int(req["until"]) - int(time.time() * 1000)) // 1000)))
    h = _read_json(HEALTH_FILE)
    if h:
        print("watch : pid %s  最近一次 %s  %s" % (h.get("pid"), h.get("at"), h.get("note") or ""))
    else:
        print("watch : 没在跑（没有心跳）")
    print("")
    print("档位     GPU目标   风扇到位")
    for name in PROFILES:
        cfg = os.path.join(CFG_DIR, name + ".json")
        print("  %-6s %-8s %s" % (name, "%s%%" % profile_target(name) if profile_target(name) is not None else "-",
                                  "yes" if fan_ok(name) else "no"))
    c = criteria() or {}
    if c:
        print("")
        print("门限    : medium≥%sC / 降%sC   task≥%sC / 降%sC   负载≥%s%%或%sW 持续%ss"
              % (c["t_mid_up"], c["t_mid_down"], c["t_high_up"], c["t_high_down"],
                 c["load_util"], c["load_watts"], c["sustain_sec"]))
    return 0


def doctor():
    """自检：谁能真正动风扇、配置写不写得进、看门狗还活着没有。"""
    print("admin     : %s" % ("yes" if is_admin() else "no（切档需要一次提权，会自动申请）"))
    print("python    : %s" % sys.executable)
    print("fc exe    : %s  %s" % (FC_EXE, "在" if os.path.exists(FC_EXE) else "缺失"))
    print("fc proc   : %s" % ({True: "running", False: "NOT running"}.get(
        _fancontrol_alive(), "unknown")))
    for label, p in (("userConfig", FC_USER_CFG), ("fan 目录", CFG_DIR), ("live 目录", LIVE_DIR)):
        try:
            os.makedirs(LIVE_DIR, exist_ok=True)
            probe = os.path.join(os.path.dirname(p) if p.endswith(".json") else p, ".wtest")
            with open(probe, "w") as f:
                f.write("1")
            os.remove(probe)
            w = "可写"
        except Exception:
            w = "不可写"
        print("%-10s: %s  (%s)" % (label, p, w))
    man = read_manual()
    print("manual    : %s" % (man["profile"] if man else "无"))
    print("auto-off  : %s" % ("存在 → 全部自动动作停摆"
                              if os.path.exists(os.path.join(CFG_DIR, "auto-off")) else "无"))
    h = _read_json(HEALTH_FILE)
    age = int(time.time()) - int(h.get("ts") or 0) if h else None
    print("watch     : %s" % ("心跳 %s 秒前（%s）" % (age, h.get("profile"))
                              if h and age is not None and age < 120 else "没在跑或已超时"))
    print("fanlogic  : %s" % ("ok" if fanlogic else "缺失: %s" % _FANLOGIC_ERR))
    print("policy    : %s" % (POLICY_FILE if os.path.exists(POLICY_FILE) else "无（用默认门限）"))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--doctor", action="store_true", help="自检：权限/配置/看门狗")
    ap.add_argument("--make", action="store_true")
    ap.add_argument("--force", action="store_true", help="绕过 auto-off（别用于 --task 刷档）")
    ap.add_argument("--watch", action="store_true")
    ap.add_argument("--once", action="store_true", help="看门狗只跑一轮（调试用）")
    ap.add_argument("--set-gpu", type=int, metavar="PCT", help="只写目标转速文件，不动 FanControl、不提权")
    ap.add_argument("--safety", action="store_true", help="高温兜底：只在异常温度时相对拉高，回落还原")
    ap.add_argument("--manual", nargs="+", metavar="PROFILE", help="手动钉住一档：--manual daily [分钟]")
    ap.add_argument("--pin", nargs="+", metavar="PROFILE", help="同 --manual（更好记的名字）")
    ap.add_argument("--auto", action="store_true", help="取消手动覆盖，交还自动判定")
    ap.add_argument("--unlock", action="store_true", help="兼容旧名：等同 --auto + 回 daily")
    ap.add_argument("--task", action="store_true", help="申请任务档（允许升档，不立刻切）")
    ap.add_argument("--daily", action="store_true")
    ap.add_argument("--apply", choices=list(PROFILES) + ["task", "idle"])
    ap.add_argument("--lock", choices=list(PROFILES), help="旧名：等同 --task（只是申请）")
    ap.add_argument("--minutes", type=int, default=None, help="申请/手动覆盖的分钟数")
    ap.add_argument("--job", default="", help="任务标识，便于 status 分辨")
    ap.add_argument("--release", action="store_true", help="单任务结束：撤销申请")
    ap.add_argument("--idle", action="store_true", help="全部输出完成：撤销申请，回 daily")
    a = ap.parse_args()
    global FORCE
    FORCE = bool(a.force)

    if a.set_gpu is not None:
        return set_target(a.set_gpu)
    if a.status:
        return status()
    if a.doctor:
        return doctor()
    if a.make:
        build(force=a.force)
        return status()

    # ── 手动覆盖：最高优先，看门狗不再推翻 ─────────────────────────
    if a.manual or a.pin:
        argv = a.manual or a.pin
        name = ALIAS.get(argv[0], argv[0])
        if name not in PROFILES:
            log("未知档位: %s（可选 %s）" % (argv[0], "/".join(PROFILES)))
            return 2
        mins = a.minutes
        if mins is None:
            try:
                mins = int(argv[1]) if len(argv) > 1 else 0
            except Exception:
                mins = 0
        d = write_manual(name, mins, a.job or "cli")
        log("手动钉住 %s 档%s —— 看门狗不再自动改这一档" %
            (name, "（%d 分钟后失效）" % mins if mins else "（永久，直到 --auto）"))
        return apply(name, wait=15, restart=True)

    if a.auto or a.unlock:
        was = read_manual()
        clear_manual()
        clear_request() if a.unlock else None
        log("取消手动覆盖%s，交还自动判定" % ("（原来是 %s）" % was["profile"] if was else ""))
        if not (fanlogic and os.path.exists(HEALTH_FILE)):
            log("看门狗没在跑？先启动计划任务 QQBotFanWatch，否则风扇会停在这档不动")
        return 0

    # ── 看门狗：必须有管理员（Windows 会话里碰不到 FanControl 界面）──
    if (a.watch or a.once or (a.safety and read_safety().get("enabled"))) and not is_admin():
        log("非管理员启动，正在申请管理员权限重开（UAC 请点「是」）")
        if relaunch_as_admin():
            return 0
        log("没有拿到管理员权限 —— 风扇不会真的动")
        return 5
    if a.safety and not a.watch and not a.once:
        return safety_guard()
    if a.watch or a.once:
        return watch(once=a.once)

    # ── 申请（以前这些都会无条件压档，是「小任务也升档」的根源）────
    if a.task or a.lock:
        target = "task" if os.path.exists(os.path.join(CFG_DIR, "task.json")) else "medium"
        if a.lock:
            target = ALIAS.get(a.lock, a.lock)
        mins = a.minutes if a.minutes is not None else 20
        d = write_request(target, mins, a.job or ("task" if a.task else a.lock))
        log("申请 %s 档 %d 分钟（job=%s）：这一档是上限，实际升不升看温度和负载"
            % (target, mins, d["job"] or "-"))
        return 0

    if a.release or a.idle:
        clear_request()
        clear_lock()
        log("任务结束：撤销升档申请%s" % ("，回 daily" if a.idle else "，交给看门狗按温度收"))
        return apply("daily", wait=10) if a.idle else 0

    if a.apply:
        if a.apply == "idle":
            a.apply = "daily"
        return apply(a.apply, wait=15)

    if a.daily:
        clear_request()
        clear_lock()
        log("强制回 daily 档")
        return apply("daily", wait=10)
    return status()


if __name__ == "__main__":
    sys.exit(main())
