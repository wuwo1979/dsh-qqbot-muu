# -*- coding: utf-8 -*-
"""warm-on-focus.py —— 把 LLM 冷启藏进「用户打字」的时间里。

问题（2026-12-06 实测）：
  UD 版 21.3G 权重冷启要 76s。用户按下发送后才开始加载，
  客户端等不到就结束回合（20:06:13 发指令 → 20:07:29 才就绪 → 20:08:11 会话已结束）。

做法：
  每 10s 看一次前台窗口。如果前台是 WorkBuddy **且最近 60s 有键鼠输入**，
  就调 /wake/preload 让引擎在后台开始加载。用户写长指令通常要 1~3 分钟，
  点发送时引擎大概率已就绪，冷启时间被完全藏掉。

为什么不是「常驻」：
  引擎照旧 idle 1800s 卸载。只有「人在 WorkBuddy 里 + 正在操作」才预热；
  切到别的任务、人离开，都不会触发，显存自然释放给出图/唱歌。

用法：
  pythonw scripts/warm-on-focus.py            # 常驻守护（无窗口）
  python  scripts/warm-on-focus.py --once     # 只探一次，打印判断结果
"""
import argparse
import ctypes
import ctypes.wintypes as wintypes
import json
import os
import sys
import time
import urllib.request

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROXY = os.environ.get("WAKE_PROXY", "http://127.0.0.1:8080")
TARGET = "workbuddy"          # 前台进程名匹配（不区分大小写）
INPUT_WINDOW_S = 60           # 最近 60s 内有输入才算「在用」
TICK_S = 10
# 必须预热「用户实际会用的那个模型」：端口只能驻一个模型，
# 预热成 compact 反而会让后续 UD 请求多一次「先换下来再拉起」。
WARM_MODEL = os.environ.get("WARM_MODEL", "qwen4-35b-a3b-ud-q4_k_xl")


class LASTINPUTINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD)]


def foreground_exe() -> str:
    """当前前台窗口的可执行文件全路径；拿不到就返回空串。"""
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return ""
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return ""
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wintypes.DWORD(1024)
        if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return buf.value
    finally:
        kernel32.CloseHandle(h)
    return ""


def idle_seconds() -> float:
    """距离上一次键盘/鼠标输入过了多少秒。"""
    lii = LASTINPUTINFO()
    lii.cbSize = ctypes.sizeof(LASTINPUTINFO)
    if not user32.GetLastInputInfo(ctypes.byref(lii)):
        return 0.0
    return max(0.0, (kernel32.GetTickCount() - lii.dwTime) / 1000.0)


def preload() -> dict:
    """调预热接口（只触发、不等就绪，1ms 返回）。"""
    body = json.dumps({"model": WARM_MODEL}).encode("utf-8")
    req = urllib.request.Request(PROXY + "/wake/preload", method="POST", data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read().decode("utf-8"))


def vram_held() -> str:
    """显存被别人租走了（出图任务、或用户手动 off）→ 不要预热。

    与 episode2.py 共用同一个 logs/vram.hold，语义统一：
    有这个文件且未过期，就代表「现在显存要留给别的活」。
    """
    p = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     "logs", "vram.hold")
    try:
        if not os.path.exists(p):
            return ""
        with open(p, "r", encoding="utf-8") as f:
            j = json.load(f)
        if j.get("until") and time.time() * 1000 < float(j["until"]):
            return str(j.get("reason") or "unknown")
    except Exception:
        pass
    return ""


def should_warm() -> tuple:
    """返回 (是否预热, 说明)。"""
    held = vram_held()
    if held:
        return False, "显存被租用（%s），不预热" % held
    exe = foreground_exe()
    if TARGET not in exe.lower():
        return False, "前台不是 WorkBuddy（%s）" % (os.path.basename(exe) or "未知")
    idle = idle_seconds()
    if idle > INPUT_WINDOW_S:
        return False, "WorkBuddy 在前台但已空闲 %.0fs" % idle
    return True, "WorkBuddy 前台 + %.0fs 前有输入" % idle


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="只探一次")
    a = ap.parse_args()

    # 2026-12-09 阶段 0：无条件预热默认关闭。
    # 依据 docs/arch-v3/00-stage0-audit.md §3.5：前台有键鼠输入就冷启 20G 引擎，
    # 与"云端唯一决策者"冲突（云端已经答完，本地却因为人在打字而加载）。
    # 需要时：set WARM_ON_FOCUS=1 再启动本脚本。
    if os.environ.get("WARM_ON_FOCUS", "0") != "1":
        print(json.dumps({
            "enabled": False,
            "why": "无条件预热已停用（阶段 0）。确实要预热请设 WARM_ON_FOCUS=1",
        }, ensure_ascii=False))
        return 0

    if a.once:
        ok, why = should_warm()
        print(json.dumps({"warm": ok, "why": why}, ensure_ascii=False))
        return 0

    log_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                            "logs", "warm-on-focus.log")
    os.makedirs(os.path.dirname(log_path), exist_ok=True)

    def log(msg: str) -> None:
        line = "[%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(line)

    log("预热门启动：前台=%s，输入窗口=%ss，轮询=%ss" % (TARGET, INPUT_WINDOW_S, TICK_S))
    last_state = None
    while True:
        try:
            ok, why = should_warm()
            if ok:
                r = preload()
                state = "up" if r.get("already_up") else "warming"
                # 只在状态变化时写日志，避免每 10s 刷一行
                if state != last_state:
                    log("%s -> %s（%s）" % (why, state, r.get("model")))
                    last_state = state
            else:
                if last_state not in (None, "idle"):
                    log("停止预热：%s" % why)
                last_state = "idle"
        except Exception as e:
            log("异常：%s: %s" % (type(e).__name__, e))
        time.sleep(TICK_S)


if __name__ == "__main__":
    sys.exit(main())
