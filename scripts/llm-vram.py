# -*- coding: utf-8 -*-
"""llm-vram.py —— 本地大模型的显存开关。

22G 卡上，UD 版大模型一个人就要 21G，和出图/唱歌/视频物理上不能共存。
所以显存不能靠「自动策略」猜，得有一个明确的开关：

    python scripts/llm-vram.py off      # 让路：停预热 + 卸引擎，显存回到 1G
    python scripts/llm-vram.py on       # 恢复：重新允许预热（引擎下次用到再加载）
    python scripts/llm-vram.py status   # 看现在谁占着

off 不是杀进程，而是写一个 logs/vram.hold 租约文件：
  · 预热脚本看到它就不预热；
  · 唤醒代理看到它就不拉起（聊天自动回落云端）；
  · 出图任务也会写同一个文件，语义完全一致。
"""
import argparse
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOLD = os.path.join(ROOT, "logs", "vram.hold")
MGR = os.path.join(ROOT, "services", "compute", "manager.py")
WARM = os.path.join(ROOT, "scripts", "warm-on-focus.py")
PYW = sys.executable.replace("python.exe", "pythonw.exe")
PROXY = "http://127.0.0.1:8080"


def hold_forever(reason="manual-off", hours=4):
    os.makedirs(os.path.dirname(HOLD), exist_ok=True)
    with open(HOLD, "w", encoding="utf-8") as f:
        # 2026-12-07 改：原来写 10 年 —— 出图/唱歌任务结束时留下的 manual-off 会把本地模型
        # 永久锁死（唤醒代理照租约不拉起，dsh 只能看到 503 local_wake_failed）。
        # 现在默认 4 小时自动过期，避免"让路"变成"永久关停"。
        json.dump({"until": int((time.time() + max(1, hours) * 3600) * 1000),
                   "reason": reason}, f, ensure_ascii=False)


def clear_hold():
    try:
        os.remove(HOLD)
    except FileNotFoundError:
        pass


def gpu() -> str:
    try:
        out = subprocess.check_output(
            [r"C:\Windows\System32\nvidia-smi.exe",
             "--query-gpu=memory.used,memory.free", "--format=csv,noheader,nounits"],
            text=True, timeout=10)
        used, free = [x.strip() for x in out.strip().split(",")]
        return "%s MiB used / %s MiB free" % (used, free)
    except Exception as e:
        return "读不到：%s" % e


def engine_up() -> bool:
    import urllib.request
    try:
        with urllib.request.urlopen(PROXY + "/wake/status", timeout=4) as r:
            d = json.loads(r.read().decode("utf-8"))
        return any(m.get("up") for m in d.get("models", []))
    except Exception:
        return False


def cmd_off():
    hold_forever()
    print("已写显存租约（LLM 让路），正在卸载引擎…")
    subprocess.run([sys.executable, MGR, "release", "strata"],
                   capture_output=True, text=True, timeout=180)
    print("显存：%s" % gpu())
    print("提示：这段时间聊天会走云端；出图/唱歌可以放心用满显存。")


def cmd_on():
    clear_hold()
    print("已解除显存租约。")
    # 确保预热门在跑（没有就拉起来）
    if not warm_running():
        subprocess.Popen([PYW, WARM], cwd=ROOT,
                         creationflags=0x08000000)
        print("预热门已启动（你在 WorkBuddy 里打字时会自动预热）。")
    else:
        print("预热门已在运行。")
    print("显存：%s（引擎会在你下次使用时加载）" % gpu())


def warm_running() -> bool:
    try:
        out = subprocess.check_output(
            ["wmic", "process", "where", "name='pythonw.exe'", "get", "CommandLine"],
            text=True, timeout=10, creationflags=0x08000000)
        return "warm-on-focus" in out
    except Exception:
        return False


def cmd_status():
    held = os.path.exists(HOLD)
    print("显存      : %s" % gpu())
    print("引擎      : %s" % ("已加载" if engine_up() else "未加载（0 显存）"))
    print("显存租约  : %s" % ("有（LLM 让路中）" if held else "无"))
    print("预热门    : %s" % ("运行中" if warm_running() else "未运行"))


def main():
    ap = argparse.ArgumentParser(description="本地大模型显存开关")
    ap.add_argument("action", choices=["on", "off", "status"])
    a = ap.parse_args()
    {"on": cmd_on, "off": cmd_off, "status": cmd_status}[a.action]()
    return 0


if __name__ == "__main__":
    sys.exit(main())
