# -*- coding: utf-8 -*-
"""gpu-mode.py —— 显卡「任务内 / 任务后」两种状态切换（风扇档位 + 显存回收）。

风扇由 FanControl 管理（GPU 日常 22%、CPU 55%、进风 30%、出风 31%）。跑本地任务时
88C 只吹 22% 会过热降频，所以这里在任务开始切「任务档」（GPU 80%），任务结束切回
「日常档」，并卸掉模型等温度回落。档位实现在 scripts/fan-mode.py。
可选：--pl 改功耗墙（需要管理员，没有权限就只提示，不改）。

用法:
  python scripts/gpu-mode.py --status            # 看温度/风扇/功耗/显存 + 谁占着卡
  python scripts/gpu-mode.py --cool              # 卸模型 + 等降温（任务结束后调用）
  python scripts/gpu-mode.py --cool --idle-temp 50 --timeout 180
  python scripts/gpu-mode.py --watch 60          # 采样 60 秒，打印峰值（任务内用）
  python scripts/gpu-mode.py --pl 200            # 改功耗墙（需管理员，可回 250）
"""
import argparse
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CREATE_NO_WINDOW = 0x08000000
WARN_TEMP = 83
SAFE_TEMP = 88


def smi(*fields):
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=" + ",".join(fields), "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15, creationflags=CREATE_NO_WINDOW)
        line = (out.stdout or "").strip().splitlines()
        if not line:
            return None
        return [x.strip() for x in line[0].split(",")]
    except Exception:
        return None


def status():
    row = smi("name", "temperature.gpu", "fan.speed", "power.draw", "power.limit",
              "memory.used", "memory.total", "utilization.gpu")
    if not row:
        print("nvidia-smi 不可用")
        return 1
    name, temp, fan, power, plimit, used, total, util = row
    print("gpu   : %s" % name)
    print("temp  : %s C   fan: %s%%   power: %s / %s W   util: %s%%" %
          (temp, fan, power, plimit, util))
    print("vram  : %s / %s MiB" % (used, total))
    try:
        temp_i = int(float(temp))
        if temp_i >= SAFE_TEMP:
            print("WARN  : 温度 %dC 已超过安全线 %dC，建议停掉任务" % (temp_i, SAFE_TEMP))
        elif temp_i >= WARN_TEMP:
            print("WARN  : 温度 %dC 偏高（>=%dC）" % (temp_i, WARN_TEMP))
    except ValueError:
        pass
    return 0


def cool(idle_temp=55, timeout=180):
    """任务后回归：先卸显存，再等温度降下来。"""
    vf = os.path.join(ROOT, "scripts", "vram-free.py")
    if os.path.exists(vf):
        try:
            subprocess.run([sys.executable, vf, "--all"], timeout=90,
                           creationflags=CREATE_NO_WINDOW,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        row = smi("temperature.gpu", "fan.speed", "memory.used")
        if not row:
            return 1
        try:
            temp = int(float(row[0]))
        except ValueError:
            time.sleep(5)
            continue
        if temp != last:
            print("[gpu-mode] %ds: %dC  fan=%s%%  vram=%s MiB" %
                  (int(time.time() - t0), temp, row[1], row[2]))
            last = temp
        if temp <= idle_temp:
            print("[gpu-mode] 已降温到 %dC（目标 <= %dC），显存 %s MiB" % (temp, idle_temp, row[2]))
            return 0
        time.sleep(5)
    print("[gpu-mode] 超时 %ds 仍未降到 %dC（当前 %sC），风扇会继续自转" % (timeout, idle_temp, last))
    return 2


def watch(seconds):
    peak_t = peak_f = 0
    peak_p = 0.0
    t0 = time.time()
    while time.time() - t0 < seconds:
        row = smi("temperature.gpu", "fan.speed", "power.draw")
        if row:
            try:
                t, f, p = int(float(row[0])), int(float(row[1])), float(row[2])
                peak_t, peak_f = max(peak_t, t), max(peak_f, f)
                peak_p = max(peak_p, p)
                if t >= WARN_TEMP:
                    print("WARN: %dC fan=%d%% power=%.0fW" % (t, f, p), flush=True)
            except ValueError:
                pass
        time.sleep(5)
    print("[gpu-mode] %ds 峰值: %dC  fan=%d%%  power=%.0fW" % (seconds, peak_t, peak_f, peak_p))
    return 0


def set_pl(watts):
    p = subprocess.run(["nvidia-smi", "-pl", str(watts)], capture_output=True, text=True,
                       creationflags=CREATE_NO_WINDOW)
    ok = p.returncode == 0
    print((p.stdout or "").strip() or (p.stderr or "").strip())
    if not ok:
        print("[gpu-mode] 改功耗墙需要管理员权限；不装 Afterburner 时直接用 BIOS 风扇曲线即可")
        return 1
    print("[gpu-mode] 功耗墙已设为 %dW" % watts)
    return 0


FANMODE = os.path.join(ROOT, "scripts", "fan-mode.py")


def set_fan(restore=False):
    """风扇档位：交给 fan-mode.py（FanControl --config 热切换 日常档/任务档）。

    背景：Windows 下 NVIDIA 不开放 fan control，nvidia-smi 只能读不能写；用户的风扇
    由 FanControl 统一管理（GPU 日常 22%、CPU 55%）。fan-mode.py 生成两份 FanControl
    配置，任务开始切「任务档」（GPU 80%），结束切回「日常档」。

    2026-12-19 改：任务开始不再「切」任务档，只**申请**（--task），
    实际升不升由看门狗按 GPU 温度 + 持续负载决定 —— 原来这里一压，
    连跑个检测脚本都把风扇顶到 56%，主人嫌吵。结束（restore）才真回 daily。
    """
    if not os.path.exists(FANMODE):
        print("[gpu-mode] 缺少 scripts/fan-mode.py，无法切风扇档")
        return 3
    args = ([sys.executable, FANMODE, "--daily"] if restore
            else [sys.executable, FANMODE, "--task", "--minutes", "20", "--job", "gpu-mode"])
    try:
        p = subprocess.run(args, timeout=90, creationflags=CREATE_NO_WINDOW)
        return 0 if p.returncode == 0 else 4
    except Exception as e:
        print("[gpu-mode] fan-mode 调用失败: %s" % e)
        return 1


def task_mode():
    """任务开始：风扇拉高（有 Afterburner 时）+ 记录基线。"""
    set_fan()
    return status()


def restore_mode(idle_temp=55):
    """任务结束：风扇回自动 + 卸显存 + 等降温。"""
    set_fan(restore=True)
    return cool(idle_temp)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--cool", action="store_true")
    ap.add_argument("--fan", action="store_true", help="切换到 Afterburner 的「任务」风扇档")
    ap.add_argument("--task", action="store_true", help="任务开始：提风扇 + 打印状态")
    ap.add_argument("--restore", action="store_true", help="任务结束：风扇回自动 + 降温")
    ap.add_argument("--watch", type=int, default=0)
    ap.add_argument("--pl", type=int, default=0)
    ap.add_argument("--idle-temp", type=int, default=55)
    ap.add_argument("--timeout", type=int, default=180)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    if a.status:
        return status()
    if a.task:
        return task_mode()
    if a.restore:
        return restore_mode(a.idle_temp)
    if a.fan:
        return set_fan()
    if a.cool:
        return cool(a.idle_temp, a.timeout)
    if a.watch:
        return watch(a.watch)
    if a.pl:
        return set_pl(a.pl)
    return status()


if __name__ == "__main__":
    sys.exit(main())
