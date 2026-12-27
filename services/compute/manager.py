#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""算力管理器（compute manager）

按需拉起本地推理后端、闲置释放显存/内存、显存守卫、在途请求保护。
被 panel.py 作为库导入；也可以命令行单独用。

设计原则
--------
* 只做“生命周期”，不改各后端自己的配置（ai-mode.py 仍是总开关）。
* 每个后端在 config.json 里声明：端口、显存需求、启动命令、就绪探测、闲置超时。
* 闲置回收只回收 inflight==0 的后端；长任务请用 lease（租约）。
* 显存不够时先腾退（strata -> ollama 大模型），腾不出就明确报错，不硬上。
* 所有动作写 <仓库根>/logs/compute.log。

常用命令
--------
  python manager.py status [--json]
  python manager.py ensure strata [--need-gb 18]
  python manager.py start strata | stop strata | release strata
  python manager.py gc                 # 跑一轮闲置检查
  python manager.py free-vram          # 腾显存给图像/视频
  python manager.py islc               # 尝试清 standby list（通常需要管理员）
  python manager.py lease strata 600   # 占住 600 秒，防止被闲置回收
"""
from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wintypes
import json
import logging
import os
import re
import socket
import subprocess
import sys
import threading
import time
import uuid

# P1-d（2026-12-21）：外部程序位置不再写死某个本机用户的目录
#   （换用户名/换盘装 = 进程起不来，面板上只显示一行"启动失败"，看不出是路径）
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from qqbot_paths import ROOT, local_appdata, rebase_localappdata as _rebase_localappdata, under_root  # noqa: E402
from datetime import datetime
from logging.handlers import RotatingFileHandler
from typing import Any, Dict, List, Optional

BASE = os.path.join(ROOT, "services", "compute")
CONFIG_PATH = os.path.join(BASE, "config.json")
STATE_PATH = os.path.join(BASE, "state.json")
LOG_PATH = os.path.join(ROOT, "logs", "compute.log")
PANEL_PORT = 8199
STRATA_CMD = local_appdata("Strata", "components", "control", "0.1.68", "bin", "strata.cmd")
OLLAMA_EXE = local_appdata("Programs", "Ollama", "ollama.exe")
# ISLC 是可选的外部小工具（装在仓库外）：本机有就用，没有就退回"找不到"，不猜路径
ISLC_EXE = os.environ.get("QQBOT_ISLC_EXE") or ""

CREATE_NO_WINDOW = 0x08000000
PAGE_SIZE = 4096

# 三态调度（2026-12-08 第四阶段 P1）
MODE_LLM = "llm_priority"           # STATE A：Strata 优先，图像/视频没许可不许吃显存
MODE_JOB = "image_video_priority"   # STATE B：图像/视频持证运行
MODE_SWITCH = "model_switching"     # STATE C：切换中，新 GPU 任务排队
GPU_MODES = (MODE_LLM, MODE_JOB, MODE_SWITCH)
HOLD_PATH = os.path.join(ROOT, "logs", "vram.hold")

# 后端生命周期（2026-12-09 阶段1）
# 「端口没起」≠「没在跑」：Strata 冷启有 60~190s 的空窗期，这段时间它正在往显存
# 搬 19.4G，只按 8180 探活会把 STARTING 误判成 STOPPED（arch-v2 的 D1）。
LC_STOPPED = "stopped"
LC_STARTING = "starting"
LC_READY = "ready"


# ---------------------------------------------------------------------------
# 日志
# ---------------------------------------------------------------------------
def _make_logger() -> logging.Logger:
    logger = logging.getLogger("compute")
    if logger.handlers:
        return logger
    logger.setLevel(logging.INFO)
    os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
    fmt = logging.Formatter("%(asctime)s %(levelname)-7s %(message)s", "%Y-%m-%d %H:%M:%S")
    fh = RotatingFileHandler(LOG_PATH, maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8")
    fh.setFormatter(fmt)
    logger.addHandler(fh)
    # pythonw 下 sys.stdout 是 None，不能加 StreamHandler，否则日志 emit 会报错
    if sys.stdout is not None:
        sh = logging.StreamHandler(sys.stdout)
        sh.setFormatter(fmt)
        logger.addHandler(sh)
    return logger


log = _make_logger()


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def now() -> float:
    return time.time()


def iso(ts: Optional[float]) -> str:
    if not ts:
        return "-"
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")


def hhmmss(ts: Optional[float]) -> str:
    if not ts:
        return "-"
    return datetime.fromtimestamp(ts).strftime("%H:%M:%S")


def atomic_write_json(path: str, obj: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, path)


def deep_merge(base: Dict[str, Any], patch: Dict[str, Any]) -> Dict[str, Any]:
    for key, val in (patch or {}).items():
        if isinstance(val, dict) and isinstance(base.get(key), dict):
            deep_merge(base[key], val)
        else:
            base[key] = val
    return base


def _run(cmd: List[str], timeout: float = 30, cwd: Optional[str] = None,
         encoding: str = "utf-8") -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd, cwd=cwd, capture_output=True, text=True,
        encoding=encoding, errors="replace", timeout=timeout,
        creationflags=CREATE_NO_WINDOW,
    )


def _run_hidden(cmd: List[str], cwd: Optional[str] = None, timeout: float = 20) -> subprocess.CompletedProcess:
    return _run(cmd, timeout=timeout, cwd=cwd)


def spawn_hidden(cmd: List[str], cwd: Optional[str] = None) -> subprocess.Popen:
    return subprocess.Popen(
        cmd, cwd=cwd, creationflags=CREATE_NO_WINDOW, close_fds=True,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def http_json(url: str, timeout: float = 3.0, method: str = "GET",
              body: Optional[dict] = None) -> tuple[bool, Any, str]:
    import urllib.error
    import urllib.request

    data = None
    headers = {"User-Agent": "compute-manager/1.0"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(4 * 1024 * 1024)
            try:
                return True, json.loads(raw.decode("utf-8", "replace")), ""
            except Exception:
                return True, raw.decode("utf-8", "replace"), ""
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read().decode("utf-8", "replace")[:500]
        except Exception:
            detail = ""
        return False, None, f"HTTP {exc.code}: {detail or exc.reason}"
    except Exception as exc:
        return False, None, f"{type(exc).__name__}: {exc}"


def http_ok(url: str, timeout: float = 2.0) -> bool:
    import urllib.request

    try:
        req = urllib.request.Request(url, headers={"User-Agent": "compute-manager/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Windows 资源探测
# ---------------------------------------------------------------------------
class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", wintypes.DWORD),
        ("dwMemoryLoad", wintypes.DWORD),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


class _SMLI(ctypes.Structure):
    """SYSTEM_MEMORY_LIST_INFORMATION（NtQuerySystemInformation class 0x50）。"""

    _fields_ = [
        ("ZeroPageCount", ctypes.c_size_t),
        ("FreePageCount", ctypes.c_size_t),
        ("ModifiedPageCount", ctypes.c_size_t),
        ("ModifiedNoWritePageCount", ctypes.c_size_t),
        ("BadPageCount", ctypes.c_size_t),
        ("PageCountByPriority", ctypes.c_size_t * 8),
        ("RepurposedPagesByPriority", ctypes.c_size_t * 8),
        ("ModifiedPageCountPageFile", ctypes.c_size_t),
    ]


def ram_info() -> Dict[str, Any]:
    m = _MEMORYSTATUSEX()
    m.dwLength = ctypes.sizeof(m)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)):
        return {"ok": False, "total_mb": 0, "avail_mb": 0, "used_pct": 0}
    total_mb = m.ullTotalPhys // (1024 * 1024)
    avail_mb = m.ullAvailPhys // (1024 * 1024)
    return {
        "ok": True,
        "total_mb": int(total_mb),
        "avail_mb": int(avail_mb),
        "used_mb": int(total_mb - avail_mb),
        "used_pct": float(m.dwMemoryLoad),
    }


def standby_bytes() -> int:
    """读 standby list 总字节数（只读，不需要管理员）。"""
    try:
        ntdll = ctypes.WinDLL("ntdll", use_last_error=True)
        buf = _SMLI()
        ret = wintypes.ULONG()
        status = ntdll.NtQuerySystemInformation(
            0x50, ctypes.byref(buf), ctypes.sizeof(buf), ctypes.byref(ret)
        )
        if status & 0xFFFFFFFF:
            return -1
        return int(sum(buf.PageCountByPriority) * PAGE_SIZE)
    except Exception:
        return -1


def _nvsmi() -> str:
    """nvidia-smi 的绝对路径。

    面板是以 pythonw 起的隐藏进程，继承的 PATH 里不一定有 System32，
    直接写 "nvidia-smi" 会 FileNotFoundError（面板 GPU 一栏就是这么瞎的）。
    优先用绝对路径，找不到再退回裸命令名。
    """
    for p in (r"C:\Windows\System32\nvidia-smi.exe",
              r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"):
        if os.path.exists(p):
            return p
    return "nvidia-smi"


def _norm_cmd_path(token: str) -> str:
    """把 start_cmd 里的路径参数规范化成 Windows 单反斜杠形式。

    只处理「看起来像 Windows 路径」的 token（盘符或 UNC 开头），
    开关类参数（/c、--port）原样返回，避免把 cmd 的 /c 改坏。
    """
    if not isinstance(token, str) or not token:
        return token
    if not (re.match(r"^[A-Za-z]:[\\/]", token) or token.startswith("\\\\")):
        return token
    return re.sub(r"[\\/]+", r"\\", token)


def _rebase_machine_path(value: str) -> str:
    """把部署时残留的「打包机绝对路径」改挂到当前仓库根（P1-d，2026-12-21）。

    为什么需要：services/compute/config.json 是**随包发布的数据文件**，里面
    start_cmd/start_cwd/islc.exe 都是写死的绝对路径。拿到包的人不改这个 json，
    每个后端都会"启动失败"——而报错只是"启动脚本不存在：<旧盘符>:\\qqbot\\...\\x.bat"，
    他得先知道仓库装在哪、再自己算该填什么。

    规则（保守，宁可不动手也别改错）：
      · 只有当这条路径**确实存在**时，原样返回（用户自己改对了，不动）
      · 只有当它**不存在**、且能看出是"仓库内路径"时，才按仓库根重挂
      · 看不出是仓库内路径（比如指向别的软件目录）→ 原样返回，交给后面的报错
    这样"本机行为一字不变"，换机器也能直接跑。
    """
    if not isinstance(value, str) or not value.strip():
        return value
    raw = value.strip()
    if not (re.match(r"^[A-Za-z]:[\\/]", raw) or raw.startswith("\\\\")):
        return value
    if os.path.exists(raw):
        return value
    norm = raw.replace("\\", "/")
    # 找 "qqbot/" 之后的相对部分（config.json 里的路径都在仓库内）
    m = re.search(r"/(?:qqbot|dsh-qqbot-muu|qqbot-muu)/(.+)$", norm, re.I)
    if not m:
        return value
    cand = os.path.join(ROOT, m.group(1).replace("/", os.sep))
    return cand if os.path.exists(cand) else value


def rebase_backend_paths(cfg: Dict[str, Any]) -> Dict[str, Any]:
    r"""就地重挂 config.json 里所有机器相关路径，返回同一个 dict（便于串起来写）。

    P1-d 补（2026-12-21）：除了「旧盘符 + /qqbot/」，还有一种更隐蔽的残留——
    **别的用户的 %LOCALAPPDATA%**（形如 `C:\Users\<打包机用户>\AppData\Local\Programs\Ollama\ollama.exe`）。
    它不走 _rebase_machine_path（那段只认 qqbot 仓库内路径），于是换台机器 ollama
    永远起不来，面板上只有一行"启动失败"。这类统一交给 qqbot_paths.rebase_localappdata。
    """
    if not isinstance(cfg, dict):
        return cfg
    islc = cfg.get("islc")
    if isinstance(islc, dict) and islc.get("exe"):
        islc["exe"] = _rebase_any(islc["exe"])
    backends = cfg.get("backends")
    if isinstance(backends, dict):
        for _name, b in backends.items():
            if not isinstance(b, dict):
                continue
            if isinstance(b.get("start_cwd"), str):
                b["start_cwd"] = _rebase_any(b["start_cwd"])
            if isinstance(b.get("start_cmd"), list):
                b["start_cmd"] = [_rebase_any(c) if isinstance(c, str) else c
                                  for c in b["start_cmd"]]
            # 其余字段（unload_url 之类）不碰：它们不是路径
    return cfg


def _rebase_placeholders(value: str) -> str:
    """把 config.json 里的可移植占位换成真路径（P1-d 补，2026-12-21）。

    config.json 现在随包发布的是占位写法（和 models.example.json 同一套约定）：
      <REPO>/services/compute/start_strata_qwen4.bat  -> <本仓库>/services/compute/...
      <LOCALAPPDATA>/Programs/Ollama/ollama.exe       -> <本机用户>/AppData/Local/...
    这一步必须**无条件**执行（不管路径存不存在）：占位符本身永远不是真路径，
    os.path.exists("<REPO>/...") 恒为 False，会被后面的启动流程当成"脚本不存在"。
    """
    if not isinstance(value, str) or not value.strip():
        return value
    out = value
    if re.search(r"<REPO>|\$\{REPO\}|%REPO%", out, re.I):
        out = re.sub(r"<REPO>|\$\{REPO\}|%REPO%", ROOT, out, flags=re.I)
    if "<LOCALAPPDATA>" in out.upper():
        out = re.sub(r"<LOCALAPPDATA>", local_appdata(), out, flags=re.I)
    return out


def _rebase_any(value: str) -> str:
    """占位 -> 仓库内路径重挂 -> %LOCALAPPDATA% 重挂（三步互不干扰）。"""
    return _rebase_localappdata(_rebase_machine_path(_rebase_placeholders(value)))



def gpu_info() -> Dict[str, Any]:
    try:
        out = subprocess.check_output(
            [_nvsmi(), "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu",
             "--format=csv,noheader,nounits"],
            text=True, encoding="utf-8", errors="replace", timeout=8,
            creationflags=CREATE_NO_WINDOW,
        ).strip().splitlines()
    except Exception as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    if not out:
        return {"ok": False, "error": "nvidia-smi 无输出"}
    parts = [p.strip() for p in out[0].split(",")]
    if len(parts) < 5:
        return {"ok": False, "error": f"无法解析 nvidia-smi: {out[0]}"}

    def _num(s: str) -> float:
        try:
            return float(s)
        except Exception:
            return 0.0

    total = _num(parts[1])
    used = _num(parts[2])
    free = _num(parts[3])
    return {
        "ok": True,
        "name": parts[0],
        "total_mb": int(total),
        "used_mb": int(used),
        "free_mb": int(free),
        "free_gb": round(free / 1024.0, 2),
        "used_gb": round(used / 1024.0, 2),
        "total_gb": round(total / 1024.0, 2),
        "util": int(_num(parts[4])),
    }


def listening_pids(port: int) -> List[int]:
    try:
        out = _run(["netstat", "-ano", "-p", "tcp"], timeout=8, encoding="gbk").stdout
    except Exception:
        return []
    pids = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 5 or parts[0].upper() != "TCP" or parts[3].upper() != "LISTENING":
            continue
        local = parts[1]
        if local.endswith(f":{port}"):
            try:
                pid = int(parts[4])
            except ValueError:
                continue
            if pid > 4:
                pids.add(pid)
    return sorted(pids)


def port_listening(port: int) -> bool:
    return bool(listening_pids(port))


def kill_tree(pid: int) -> bool:
    try:
        r = _run(["taskkill", "/PID", str(pid), "/T", "/F"], timeout=15)
        return r.returncode == 0
    except Exception:
        return False


def kill_image(image: str) -> bool:
    try:
        r = _run(["taskkill", "/IM", image, "/F"], timeout=15)
        return r.returncode == 0
    except Exception:
        return False


def wait_port_down(port: int, timeout: float) -> bool:
    deadline = now() + timeout
    while now() < deadline:
        if not port_listening(port):
            return True
        time.sleep(0.8)
    return not port_listening(port)


def image_running(image: str) -> bool:
    """进程在不在（不看端口）。

    为什么需要它：Strata 冷启要 68.6s，这段时间 8180 还没 LISTEN，
    只看端口的 _probe 会判「没在运行」，于是腾退被跳过——然后它自己把
    19.4G 加载进显存，和 ComfyUI 抢卡（2026-12-08 实测：视频任务把
    ComfyUI 直接跑死）。所以腾退前必须按进程名再确认一次。
    """
    if not image:
        return False
    try:
        out = _run(["tasklist", "/FI", "IMAGENAME eq %s" % image, "/NH"], timeout=10).stdout or ""
        return image.lower() in out.lower()
    except Exception:
        return False


def pid_alive(pid: int) -> bool:
    """进程还活着吗（只查询，不动它）。

    注意不能用 os.kill(pid, 0) 探活：Windows 的 CPython 对非 Ctrl 信号走的是
    TerminateProcess，探活会直接把进程杀掉。
    """
    try:
        k32 = ctypes.windll.kernel32
        handle = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        code = ctypes.c_ulong()
        ok = k32.GetExitCodeProcess(handle, ctypes.byref(code))
        k32.CloseHandle(handle)
        return bool(ok) and code.value == 259  # STILL_ACTIVE
    except Exception:
        return False


# ---------------------------------------------------------------------------
# 默认配置
# ---------------------------------------------------------------------------
DEFAULT_CONFIG: Dict[str, Any] = {
    "version": 1,
    "mode": "auto",
    "local_first": True,
    "cloud_fallback": True,
    "guard": {
        "enabled": True,
        "reserve_gb": 0.8,
        "evict_order": ["strata", "ollama", "tts", "comfyui", "localai"],
    },
    # 全部是实测值（2026-12-08 第四阶段 P0，scripts/comfy_vram_probe.py）。
    # 调度器只认这里的数据，没有对应 key 就直接拒绝调度，不许拍固定显存值。
    "budget": {
        "gpu_total_gb": 22.0,
        "ram_total_gb": 63.9,
        "strata_resident_gb": 19.4,      # Strata 141 专家时 nvidia-smi 实测
        "strata_boot_s": 68.6,           # 经唤醒代理冷启到 141 专家
        "comfyui_idle_gb": 0.07,         # cache-none 空闲时残留
        "comfyui_image_peak_gb": 13.9,   # 生产工作流出图峰值
        "image_ram_peak_gb": 32.5,       # 出图时系统 RAM 峰值
        "coex_peak_gb": 21.5,            # Strata+ComfyUI 共存显存峰值
        "coex_ram_peak_gb": 64.0,        # 共存 RAM 峰值（已触顶换页，所以默认不共存）
        "image_exclusive_s": 114.0,      # 独占出图耗时
        "image_coexist_s": 149.8,        # 共存出图耗时
    },
    "policy": {
        # mode: exclusive（腾空 LLM 后独占）/ coexist（保留 LLM，按余量跑）/ auto
        # 默认 exclusive：实测共存要 64G RAM 触顶换页，省下的 69s 冷启不值。
        # resume_llm（2026-12-09 阶段1 收紧）：任务收尾后**不再**自动把 Strata 叫回来。
        # 实测冷启 70~190s，而且「云端答完 + 本地冷启」正是阶段0 要消灭的双重调用。
        # 需要预热时必须显式 POST /api/ensure/strata（云端决策者在同一个 Turn 里等它）。
        "image": {"mode": "exclusive", "ttl_s": 2400, "resume_llm": "manual"},
        "video": {"mode": "exclusive", "ttl_s": 5400, "resume_llm": "manual"},
    },
    # 自动唤醒总闸（阶段1）。任何后台唤醒都必须同时满足：
    #   auto_wake.enabled=true 且 policy.<kind>.resume_llm == "background"。
    # 默认关闭：没有人明确要求本地算力时，绝不为一条云端请求去付冷启成本。
    "auto_wake": {
        "enabled": False,
        "allow_resume_after_job": False,
    },
    # 租约过期前的核实（阶段1）：TTL 到点不等于任务结束，必须先看后端真的在干什么。
    "job_ttl": {
        "verify_alive": True,
        "grace_s": 300,
        "max_grace": 3,
    },
    "islc": {
        "enabled": True,
        "exe": ISLC_EXE,
        "args": ["-purge"],
        "timeout_s": 20,
        # 默认不弹 UAC：ISLC 的 manifest 是 requireAdministrator，非提权调用必弹窗。
        # 如果主人手动把面板/管理器以管理员运行，或愿意每次点“是”，才改成 true。
        "allow_elevation_prompt": False,
    },
    "backends": {
        "strata": {
            "label": "Strata Qwen4 引擎",
            "description": "Qwen4-35B-A3B 引擎，真实端口 8180。8080 是唤醒代理（0 显存，不纳管）。生命周期归 llm-wake-proxy（预热/冷启/闲置 1800s 卸载），manager 不自动回收。",
            "port": 8180,
            "need_gb": 16.0,
            # 0 = 不参与闲置回收。必须交给唤醒代理，否则面板 180s 就把引擎杀了，
            # 代理又拉起来，两边反复拉锯（2026-12-06 实际踩到）。
            "idle_timeout": 0,
            "start_timeout": 240,
            "ready_url": "http://127.0.0.1:8180/v1/models",
            # 不要再用 STRATA_CMD + serve（那是 0.1.68 时代、起在 8080 的旧路径）。
            # 统一走 start_strata_qwen4.bat：它会自己解析最新版本目录、起在 8180、并 hold 控制台。
            "start_cmd": ["cmd", "/c", under_root("services", "compute", "start_strata_qwen4.bat")],
            "start_cwd": under_root("services", "compute"),
            "stop_mode": "kill_port",
            "release_mode": "stop",
            "warmup": False,
            "enabled": True,
            "priority": 10,
            "kind": "llm",
        },
        "ollama": {
            "label": "Ollama",
            "description": "本地小模型池（装了哪些模型看 `ollama list`，这里不列举以免与现实脱节）。闲置时卸模型，不杀守护进程。",
            "port": 11434,
            "need_gb": 6.0,
            "idle_timeout": 300,
            "start_timeout": 45,
            "ready_url": "http://127.0.0.1:11434/api/tags",
            "start_cmd": [OLLAMA_EXE, "serve"],
            "start_cwd": os.path.dirname(OLLAMA_EXE),
            "stop_mode": "kill_image",
            "stop_image": "ollama.exe",
            "release_mode": "unload",
            "enabled": True,
            "priority": 20,
            "kind": "llm",
        },
        "localai": {
            "label": "LocalAI",
            "description": "ASR / OCR / embedding / 兜底 LLM 的统一入口；常驻，不参与闲置回收。",
            "port": 8188,
            "need_gb": 1.0,
            "idle_timeout": 0,
            "start_timeout": 120,
            "ready_url": "http://127.0.0.1:8188/health",
            "start_cmd": ["cmd", "/c", under_root("services", "localai", "start_localai.bat")],
            "start_cwd": under_root("services", "localai"),
            "stop_mode": "kill_port",
            "release_mode": "stop",
            "enabled": True,
            "priority": 30,
            "kind": "api",
        },
        "comfyui": {
            "label": "ComfyUI（出图/生视频）",
            "description": "本地图像/视频后端，实际跑在 8191（不是 8190）。闲时 POST /free 卸模型但保留进程，"
                           "下次出图只重新 load 权重，不用重付冷启成本。",
            "port": 8191,
            "need_gb": 12.0,
            "idle_timeout": 300,
            "start_timeout": 180,
            "ready_url": "http://127.0.0.1:8191/system_stats",
            "start_cmd": ["cmd", "/c", under_root("services", "comfyui", "start_comfyui_8191.bat")],
            "start_cwd": under_root("services", "comfyui"),
            "stop_mode": "kill_port",
            "release_mode": "http_unload",
            "unload_url": "http://127.0.0.1:8191/free",
            "unload_body": {"unload_models": True, "free_memory": True},
            "unload_timeout": 60,
            # 0.4.0 的 /free 只给队列打 flag，要等 prompt_worker 从 q.get() 醒来才生效；
            # 空闲时它会睡最多 1000s。true = 补一个不含模型的小 prompt 把 flag 冲掉。
            "unload_flush_prompt": True,
            "enabled": True,
            "priority": 40,
            "kind": "image",
        },
        "tts": {
            "label": "TTS（VoxCPM2）",
            "description": "本地语音合成 worker（8189，由 LocalAI 8188 懒启动）。实测常驻占 5.9G 显存，"
                           "和出图不能共存；闲时 POST /unload 卸模型，进程留着，"
                           "下次合成重新 load（91s）+ 预热（19s）。",
            "port": 8189,
            "need_gb": 6.0,
            "idle_timeout": 300,
            "start_timeout": 180,
            "ready_url": "http://127.0.0.1:8189/health",
            "start_cmd": ["cmd", "/c", under_root("services", "localai", "start_localai.bat")],
            "start_cwd": under_root("services", "localai"),
            "stop_mode": "kill_port",
            "release_mode": "http_unload",
            "unload_url": "http://127.0.0.1:8189/unload",
            "unload_body": {},
            "unload_timeout": 120,
            "enabled": True,
            "priority": 35,
            "kind": "audio",
        },
    },
}


# ---------------------------------------------------------------------------
# 异常
# ---------------------------------------------------------------------------
class ComputeError(RuntimeError):
    code = "error"
    http_status = 500


class BackendDisabled(ComputeError):
    code = "disabled"
    http_status = 409


class BackendBusy(ComputeError):
    code = "busy"
    http_status = 409


class InsufficientVRAM(ComputeError):
    code = "insufficient_vram"
    http_status = 409


class BackendStartFailed(ComputeError):
    code = "start_failed"
    http_status = 500


class MaintenanceMode(ComputeError):
    """临时 GPU 维护模式：只允许查询与释放，不允许启动/调度新任务。"""

    code = "maintenance"
    http_status = 409


# ---------------------------------------------------------------------------
# Manager
# ---------------------------------------------------------------------------
class ComputeManager:
    def __init__(self, config_path: str = CONFIG_PATH, state_path: str = STATE_PATH):
        self.config_path = config_path
        self.state_path = state_path
        self.lock = threading.RLock()
        self.cv = threading.Condition(self.lock)
        self.busy: set[str] = set()
        self.inflight: Dict[str, int] = {}
        self.leases: Dict[str, tuple[str, float]] = {}
        self.runtime: Dict[str, Dict[str, Any]] = {}
        self._stop_event = threading.Event()
        self._idle_thread: Optional[threading.Thread] = None
        self._maint_thread: Optional[threading.Thread] = None
        self._probe_cache: Dict[str, tuple[float, bool, str]] = {}
        self._gpu_cache: tuple[float, Dict[str, Any]] = (0.0, {})
        self._standby_cache: tuple[float, int] = (0.0, -1)
        self._islc_notice_at = 0.0
        self._cfg_mtime = 0.0
        self.started_at = now()

        self.cfg = self._load_config()
        self._load_state()
        for name in self.cfg["backends"]:
            self.inflight.setdefault(name, 0)
            self.runtime.setdefault(name, {})
            # 面板重启后给一个宽限期，避免一启动就把正在跑的后端回收
            self.runtime[name].setdefault("last_hit", now())
            self.runtime[name].setdefault("last_start", 0)
            self.runtime[name].setdefault("last_stop", 0)
            self.runtime[name].setdefault("last_release", 0)
            self.runtime[name].setdefault("last_error", "")
            self.runtime[name].setdefault("last_action", "")

        # GPU 调度状态（三态 + 当前持证任务）。凭证落在 vram.hold 上，
        # 面板重启或任务脚本被强杀时靠它恢复/回收。
        self.sched: Dict[str, Any] = {"mode": MODE_LLM, "since": now(),
                                      "job": None, "last_reason": "init",
                                      "maintenance": {"on": False, "since": 0,
                                                      "reason": ""}}
        # 唤醒代际（阶段1）：start() 每次 +1。新 GPU 任务到达时也 +1，
        # 还在 _wait_ready 里循环的旧启动流程下一轮就会自查到代际变了并中止，
        # 不用再靠后台线程盯满整个冷启窗口去 taskkill（arch-v2 的 D2）。
        self.wake_epoch: Dict[str, int] = {n: 0 for n in self.cfg["backends"]}
        # 维护模式跨重启恢复（_load_state 在 sched 之前跑，所以在这里接上）
        _mt = getattr(self, "_saved_maintenance", None)
        if isinstance(_mt, dict) and _mt.get("on"):
            self.sched["maintenance"] = {**_mt, "restored": True}
            log.warning("恢复维护模式：%s（%s 起）", _mt.get("reason"), iso(float(_mt.get("since") or 0)))
        self._watchdog_thread: Optional[threading.Thread] = None
        self._recover_hold()

    # ---------- 配置/状态 ----------
    def _load_config(self) -> Dict[str, Any]:
        cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        if os.path.exists(self.config_path):
            try:
                with open(self.config_path, encoding="utf-8") as fh:
                    disk = json.load(fh)
                deep_merge(cfg, disk)
            except Exception as exc:
                log.warning("读取 config.json 失败，用默认配置：%s", exc)
        else:
            atomic_write_json(self.config_path, cfg)
            log.info("已生成默认配置 %s", self.config_path)
        self._cfg_mtime = os.path.getmtime(self.config_path) if os.path.exists(self.config_path) else 0
        # P1-d：config.json 是随包分发的数据文件，里面的绝对路径在别人机器上必然不存在。
        # 这里统一重挂到当前仓库根（exists 的原样保留，见 _rebase_machine_path）。
        rebase_backend_paths(cfg)
        return cfg

    def reload_if_changed(self) -> bool:
        try:
            mtime = os.path.getmtime(self.config_path)
        except OSError:
            return False
        if mtime <= self._cfg_mtime + 0.001:
            return False
        cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        try:
            with open(self.config_path, encoding="utf-8") as fh:
                deep_merge(cfg, json.load(fh))
        except Exception as exc:
            log.warning("热加载 config.json 失败：%s", exc)
            return False
        rebase_backend_paths(cfg)  # 同 _load_config：热加载也要重挂，否则改完配置就退回旧路径
        with self.lock:
            self.cfg = cfg
            for name in self.cfg["backends"]:
                self.inflight.setdefault(name, 0)
                self.runtime.setdefault(name, {})
            self._cfg_mtime = mtime
        log.info("config.json 已热加载")
        return True

    def save_config(self) -> None:
        atomic_write_json(self.config_path, self.cfg)
        self._cfg_mtime = os.path.getmtime(self.config_path)

    def _load_state(self) -> None:
        if not os.path.exists(self.state_path):
            return
        try:
            with open(self.state_path, encoding="utf-8") as fh:
                data = json.load(fh)
            for name, rt in (data.get("backends") or {}).items():
                if name in self.cfg["backends"] and isinstance(rt, dict):
                    self.runtime.setdefault(name, {}).update(
                        {k: rt[k] for k in ("last_hit", "last_start", "last_stop",
                                            "last_release", "last_error", "last_action")
                         if k in rt}
                    )
            # 维护模式必须跨重启保留：面板重启不该偷偷把维护模式解除。
            mt = (data.get("scheduler") or {}).get("maintenance")
            if isinstance(mt, dict) and mt.get("on"):
                self._saved_maintenance = mt
        except Exception as exc:
            log.warning("读取 state.json 失败：%s", exc)

    def save_state(self) -> None:
        data = {
            "saved_at": iso(now()),
            "backends": {
                name: {k: rt.get(k) for k in (
                    "last_hit", "last_start", "last_stop", "last_release",
                    "last_error", "last_action")}
                for name, rt in self.runtime.items()
            },
            "scheduler": {
                "mode": self.sched.get("mode"),
                "since": self.sched.get("since"),
                "last_reason": self.sched.get("last_reason"),
                "maintenance": self.sched.get("maintenance"),
            },
        }
        try:
            atomic_write_json(self.state_path, data)
        except Exception as exc:
            log.warning("写 state.json 失败：%s", exc)

    def update_config(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        """只允许改白名单字段，避免面板被当成任意配置写入器。"""
        with self.lock:
            if not isinstance(patch, dict):
                raise ComputeError("config patch 必须是 JSON 对象")
            if "mode" in patch:
                if patch["mode"] not in ("auto", "lite", "local", "hybrid"):
                    raise ComputeError("mode 只能是 auto/lite/local/hybrid")
                self.cfg["mode"] = patch["mode"]
            for key in ("local_first", "cloud_fallback"):
                if key in patch:
                    self.cfg[key] = bool(patch[key])
            if isinstance(patch.get("guard"), dict):
                g = patch["guard"]
                if "enabled" in g:
                    self.cfg["guard"]["enabled"] = bool(g["enabled"])
                if "reserve_gb" in g:
                    val = float(g["reserve_gb"])
                    if not 0 <= val <= 16:
                        raise ComputeError("reserve_gb 需在 0~16 之间")
                    self.cfg["guard"]["reserve_gb"] = val
            if isinstance(patch.get("islc"), dict):
                i = patch["islc"]
                if "enabled" in i:
                    self.cfg["islc"]["enabled"] = bool(i["enabled"])
                if "allow_elevation_prompt" in i:
                    self.cfg["islc"]["allow_elevation_prompt"] = bool(i["allow_elevation_prompt"])
            if isinstance(patch.get("backends"), dict):
                for name, bp in patch["backends"].items():
                    if name not in self.cfg["backends"] or not isinstance(bp, dict):
                        continue
                    b = self.cfg["backends"][name]
                    if "enabled" in bp:
                        b["enabled"] = bool(bp["enabled"])
                    if "idle_timeout" in bp:
                        val = int(float(bp["idle_timeout"]))
                        if not 0 <= val <= 86400:
                            raise ComputeError(f"{name}.idle_timeout 需在 0~86400 秒")
                        b["idle_timeout"] = val
                    if "need_gb" in bp:
                        val = float(bp["need_gb"])
                        if not 0 <= val <= 64:
                            raise ComputeError(f"{name}.need_gb 需在 0~64 GB")
                        b["need_gb"] = val
                    if "start_timeout" in bp:
                        val = int(float(bp["start_timeout"]))
                        if not 10 <= val <= 900:
                            raise ComputeError(f"{name}.start_timeout 需在 10~900 秒")
                        b["start_timeout"] = val
            self.save_config()
            self.cv.notify_all()
        log.info("配置已更新：%s", json.dumps(patch, ensure_ascii=False))
        return self.cfg

    # ---------- 探测 ----------
    def gpu(self, fresh: bool = False) -> Dict[str, Any]:
        ts, data = self._gpu_cache
        if not fresh and data and now() - ts < 1.5:
            return data
        data = gpu_info()
        self._gpu_cache = (now(), data)
        return data

    def standby(self, fresh: bool = False) -> int:
        ts, data = self._standby_cache
        if not fresh and data >= 0 and now() - ts < 3.0:
            return data
        data = standby_bytes()
        self._standby_cache = (now(), data)
        return data

    def _strata_control_pids(self) -> List[int]:
        """strata.py serve 的控制进程 PID（冷启期间 8180 还没监听，只能按命令行认）。

        只给 strata 用：这一步要起一次 powershell（约 1s），是冷启/腾退的罕见路径，
        不能放进每个后端的探活里。
        """
        try:
            out = _run(
                ["powershell", "-NoProfile", "-Command",
                 "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" "
                 "| Where-Object { $_.CommandLine -match 'strata' -and $_.CommandLine -match 'serve' } "
                 "| Select-Object -ExpandProperty ProcessId"],
                timeout=20).stdout or ""
            return [int(x) for x in out.split() if x.strip().isdigit()]
        except Exception:
            return []

    def _live_proc(self, name: str) -> bool:
        """后端有没有活着的进程（端口没起也算）。

        「端口没起」≠「没在跑」：Strata 冷启有 68.6s 的空窗期，这段时间它
        正在往显存搬 19.4G，只按端口判断会漏掉这次腾退。
        """
        if self._probe(name, fresh=True)[0]:
            return True
        b = self.cfg["backends"][name]
        if name == "strata":
            return image_running("strata.exe") or bool(self._strata_control_pids())
        img = str(b.get("stop_image") or "")
        return image_running(img) if img else False

    def _wait_free_gb(self, need_gb: float, reserve_gb: float,
                      timeout: float = 25.0) -> float:
        """等显存真的还回来。

        taskkill 返回 0 不等于显存已释放（WDDM 回收有几秒延迟），
        腾退后立刻读一次 nvidia-smi 常常还看到旧数字，会把好任务误判成"不够"。
        """
        target = need_gb + reserve_gb
        deadline = now() + timeout
        free_gb = 0.0
        while now() < deadline:
            info = self.gpu(fresh=True)
            if not info.get("ok"):
                return 0.0
            free_gb = info["free_mb"] / 1024.0
            if free_gb >= target:
                return free_gb
            time.sleep(1.0)
        return free_gb

    def _probe(self, name: str, fresh: bool = False) -> tuple[bool, str]:
        ts, ok, detail = self._probe_cache.get(name, (0.0, False, ""))
        if not fresh and now() - ts < 1.2:
            return ok, detail
        b = self.cfg["backends"][name]
        url = b.get("ready_url", "")
        ok, detail = False, ""
        if url:
            if name == "strata":
                good, data, err = http_json(url, timeout=2.5)
                if good and isinstance(data, dict):
                    rows = data.get("data") or []
                    if rows:
                        status = (rows[0].get("status") or {}).get("value")
                        if status in (None, "loaded", "ready"):
                            ok, detail = True, f"model={rows[0].get('id', '?')}"
                        else:
                            ok, detail = False, f"model status={status}"
                    else:
                        ok, detail = False, "no model"
                else:
                    ok, detail = False, err or "bad response"
            else:
                ok = http_ok(url, timeout=2.0)
                detail = "ok" if ok else "no response"
        self._probe_cache[name] = (now(), ok, detail)
        return ok, detail

    def port_pids(self, name: str) -> List[int]:
        return listening_pids(int(self.cfg["backends"][name]["port"]))

    def external_active(self, name: str) -> int:
        """Strata 自己能报 active 请求数，用来防止把正在生成的请求回收。"""
        if name != "strata":
            return 0
        good, data, _ = http_json("http://127.0.0.1:8080/v1/models", timeout=1.5)
        if good and isinstance(data, dict):
            # 非标准字段：部分版本把 work 放在 meta 里；拿不到就返回 0。
            work = data.get("work") or {}
            try:
                return int(work.get("active") or 0)
            except Exception:
                return 0
        return 0

    # ---------- 租约 ----------
    def acquire(self, name: str) -> str:
        self._check_name(name)
        with self.cv:
            token = uuid.uuid4().hex
            self.inflight[name] = self.inflight.get(name, 0) + 1
            self.leases[token] = (name, now())
            self.runtime[name]["last_hit"] = now()
            self.runtime[name]["last_action"] = "lease"
            self.save_state()
            return token

    def release_lease(self, token: str) -> Dict[str, Any]:
        with self.cv:
            item = self.leases.pop(token, None)
            if not item:
                raise ComputeError("租约不存在或已释放")
            name, _ = item
            self.inflight[name] = max(0, self.inflight.get(name, 1) - 1)
            self.runtime[name]["last_hit"] = now()
            self.cv.notify_all()
            self.save_state()
        return {"ok": True, "backend": name, "inflight": self.inflight[name]}

    def _check_name(self, name: str) -> None:
        if name not in self.cfg["backends"]:
            raise ComputeError(f"未知后端：{name}（可用：{', '.join(self.cfg['backends'])}）")

    # ---------- 生命周期 / 唤醒代际 / 维护模式（阶段1） ----------
    def lifecycle(self, name: str) -> str:
        with self.lock:
            return str(self.runtime.get(name, {}).get("lifecycle") or LC_STOPPED)

    def _set_lifecycle(self, name: str, state: str, **extra: Any) -> None:
        with self.lock:
            rt = self.runtime.setdefault(name, {})
            rt["lifecycle"] = state
            rt.update(extra)
            if state != LC_STARTING:
                rt["start_deadline"] = 0
            self.save_state()

    def _bump_wake(self, name: str, why: str = "") -> int:
        with self.lock:
            self.wake_epoch[name] = int(self.wake_epoch.get(name, 0)) + 1
            ep = self.wake_epoch[name]
            self.runtime.setdefault(name, {})["wake_epoch"] = ep
        log.info("%s 唤醒代际 -> %d（%s）", name, ep, why or "-")
        return ep

    def cancel_start(self, name: str, reason: str = "cancel") -> Dict[str, Any]:
        """中止一个正在冷启的后端（阶段1：新 GPU 任务到达时必须先收掉冷启）。

        两步一起做才算真的解决竞态：
          1. 代际 +1 —— 还在 _wait_ready 里睡的启动流程下一轮自查就退出；
          2. 杀掉已经起来的进程 —— 否则 STARTING 期间它已经在往显存搬权重。
        """
        ep = self._bump_wake(name, f"cancel:{reason}")
        killed = "（没有活进程）"
        try:
            if self._live_proc(name):
                killed = self._stop_process(name)
        except Exception as exc:  # noqa: BLE001
            killed = f"停止失败：{exc}"
        self._set_lifecycle(name, LC_STOPPED, last_action=f"cancel-start:{reason}")
        log.warning("%s 冷启已中止（%s，代际 %d）：%s", name, reason, ep, killed)
        return {"ok": True, "backend": name, "epoch": ep, "stop": killed}

    def maintenance(self) -> Dict[str, Any]:
        with self.lock:
            return dict(self.sched.get("maintenance") or {"on": False})

    def set_maintenance(self, on: bool, reason: str = "manual") -> Dict[str, Any]:
        """临时 GPU 维护模式：开着时拒绝一切启动/调度，只保留查询与释放。"""
        with self.lock:
            cur = self.sched.get("maintenance") or {}
            if bool(cur.get("on")) == bool(on):
                return {"ok": True, "changed": False, **cur}
            if on:
                job = self.sched.get("job")
                if job and float(job.get("expires_at") or 0) > now():
                    log.warning("进入维护模式时仍有持证任务：%s/%s（不强制结束）",
                                job.get("kind"), job.get("backend"))
                self.sched["maintenance"] = {"on": True, "since": now(), "reason": reason}
            else:
                self.sched["maintenance"] = {"on": False, "since": now(),
                                             "reason": reason, "off_log": cur}
            self.save_state()
        log.warning("维护模式 %s（%s）", "开启" if on else "关闭", reason)
        return {"ok": True, "changed": True, **self.maintenance()}

    def _check_maintenance(self, action: str) -> None:
        mt = self.maintenance()
        if mt.get("on"):
            raise MaintenanceMode(
                f"GPU 维护模式开启中（{mt.get('reason') or 'manual'}），拒绝：{action}。"
                "先 POST /api/maintenance {on:false} 再操作。"
            )

    # ---------- 启动 ----------
    def start(self, name: str, timeout: Optional[int] = None) -> Dict[str, Any]:
        self._check_name(name)
        self._check_maintenance(f"start:{name}")
        if name == "strata" and os.path.exists(os.path.expanduser("~/.qqbot-strata-paused")):
            raise BackendDisabled("Strata 已手动暂停，请在 QQBot 浮窗恢复按需唤醒")
        b = self.cfg["backends"][name]
        if not b.get("enabled", True):
            raise BackendDisabled(f"{name} 已停用，先在面板启用")
        if self._probe(name, fresh=True)[0]:
            with self.lock:
                self.runtime[name]["last_hit"] = now()
            self._set_lifecycle(name, LC_READY)
            return {"ok": True, "backend": name, "message": "已在运行", "already": True}

        self._guard(name, float(b.get("need_gb", 0) or 0))

        with self.cv:
            if name in self.busy:
                raise BackendBusy(f"{name} 正在执行其他操作，请稍后")
            self.busy.add(name)
            self.cv.notify_all()
        epoch = 0
        try:
            t0 = now()
            cmd = b.get("start_cmd") or []
            if not cmd:
                raise BackendStartFailed(f"{name} 没有配置 start_cmd")
            # 路径规范化：JSON 里手写/脚本生成时很容易出现 F://qqbot//xx 这种双斜杠，
            # cmd 对 // 开头的参数会当开关解析，表现是脚本"启动了但什么都没发生"。
            cmd = [_norm_cmd_path(c) for c in cmd]
            if cmd[0].lower() == "cmd" and len(cmd) >= 3:
                bat = cmd[2]
                if not os.path.exists(bat):
                    raise BackendStartFailed(f"启动脚本不存在：{bat}")
            wait_s = int(timeout or b.get("start_timeout", 60))
            epoch = self._bump_wake(name, f"start:{name}")
            self._set_lifecycle(name, LC_STARTING, start_deadline=now() + wait_s,
                                start_epoch=epoch, last_action="starting")
            log.info("启动 %s：%s（代际 %d，最长等 %ds）", name, " ".join(cmd), epoch, wait_s)
            spawn_hidden(cmd, cwd=b.get("start_cwd") or None)
            ok = self._wait_ready(name, wait_s, epoch=epoch)
            if not ok:
                if int(self.wake_epoch.get(name, 0)) != epoch:
                    raise BackendStartFailed(
                        f"{name} 冷启被中止（代际 {epoch} -> {self.wake_epoch.get(name)}，"
                        "期间有更高优先级任务到达）"
                    )
                tail = self._tail_backend_hint(name)
                self._set_lifecycle(name, LC_STOPPED, start_deadline=0)
                raise BackendStartFailed(
                    f"{name} 在 {wait_s}s 内未就绪（端口 {b.get('port')}）。{tail}"
                )
            if b.get("warmup") and name == "strata":
                self._warmup_strata(wait_s)
            elapsed = round(now() - t0, 1)
            with self.lock:
                self.runtime[name]["last_start"] = now()
                self.runtime[name]["last_hit"] = now()
                self.runtime[name]["last_error"] = ""
                self.runtime[name]["last_action"] = "start"
            self._set_lifecycle(name, LC_READY, start_deadline=0)
            log.info("%s 已就绪，用时 %.1fs（显存 %s）", name, elapsed,
                     self._gpu_brief())
            return {"ok": True, "backend": name, "message": f"已启动，用时 {elapsed}s",
                    "elapsed_s": elapsed, "gpu": self.gpu(fresh=True)}
        except Exception as exc:
            with self.lock:
                self.runtime[name]["last_error"] = str(exc)
                self.runtime[name]["last_action"] = "start-failed"
                self.save_state()
            self._set_lifecycle(name, LC_STOPPED, start_deadline=0)
            log.error("%s 启动失败：%s", name, exc)
            raise
        finally:
            with self.cv:
                self.busy.discard(name)
                self.cv.notify_all()

    def _wait_ready(self, name: str, timeout: int, epoch: Optional[int] = None) -> bool:
        """等后端就绪。

        epoch 不为 None 时每一轮都核对唤醒代际：只要有人 cancel_start / 提交了更高优先级的
        GPU 任务，这次等待立即返回 False，不会出现「旧启动流程继续把 20GB 搬进显存」。
        """
        deadline = now() + timeout
        while now() < deadline:
            if epoch is not None and int(self.wake_epoch.get(name, 0)) != int(epoch):
                log.warning("%s 就绪等待中止：代际已变（%s -> %s）",
                            name, epoch, self.wake_epoch.get(name))
                return False
            if self._probe(name, fresh=True)[0]:
                if epoch is not None and int(self.wake_epoch.get(name, 0)) != int(epoch):
                    return False
                return True
            time.sleep(1.0)
        return self._probe(name, fresh=True)[0]

    def _warmup_strata(self, timeout: int) -> None:
        """Strata 的权重是首个请求才真正进显存的；发一个 1-token 请求把它拉起来。"""
        log.info("strata warmup：发 1-token 请求触发权重加载")
        ok, data, err = http_json(
            "http://127.0.0.1:8080/v1/chat/completions",
            timeout=max(20, min(120, timeout)),
            method="POST",
            body={
                "model": "qwen4-35b-a3b-compact",
                "messages": [{"role": "user", "content": "Reply with: ok"}],
                "max_tokens": 1,
                "stream": False,
            },
        )
        if ok:
            log.info("strata warmup 完成，显存 %s", self._gpu_brief())
        else:
            log.warning("strata warmup 失败（服务器已就绪，首个真实请求会再加载）：%s", err)

    def _tail_backend_hint(self, name: str) -> str:
        hints = {
            "strata": "看 %s 或 %s" % (under_root("services", "compute", "start_strata_qwen4.bat"),
                                       under_root("logs", "strata-launch.log")),
            "localai": "看 %s" % under_root("logs", "localai.log"),
            "ollama": "看 ollama 托盘/日志",
            "comfyui": "检查 services/comfyui/start_comfyui.bat 是否存在",
        }
        return hints.get(name, "")

    def _gpu_brief(self) -> str:
        g = self.gpu(fresh=True)
        if not g.get("ok"):
            return "nvidia-smi 不可用"
        return f"{g['used_gb']:.1f}/{g['total_gb']:.1f}GB used, free {g['free_gb']:.1f}GB"

    # ---------- 显存守卫 ----------
    def _guard(self, target: str, need_gb: float) -> None:
        g = self.cfg["guard"]
        if not g.get("enabled", True) or need_gb <= 0:
            return
        reserve = float(g.get("reserve_gb", 1.0) or 0)
        info = self.gpu(fresh=True)
        if not info.get("ok"):
            log.warning("显存守卫：nvidia-smi 不可用，跳过检查")
            return
        free_gb = info["free_mb"] / 1024.0
        if free_gb >= need_gb + reserve:
            return
        log.warning("显存不足：%s 需要 %.1fGB + 预留 %.1fGB，当前 free %.1fGB，开始腾退",
                    target, need_gb, reserve, free_gb)
        tried: List[str] = []
        for cand in g.get("evict_order", []):
            if cand == target or cand not in self.cfg["backends"]:
                continue
            # 端口没起但进程在（例如 Strata 冷启空窗期）也要腾退，否则它会继续吃显存
            if not self._live_proc(cand):
                continue
            if self.inflight.get(cand, 0) > 0:
                log.info("显存守卫：%s 有在途请求，不能腾退", cand)
                continue
            tried.append(cand)
            try:
                self.release(cand, reason=f"vram-guard:{target}", purge=False)
            except Exception as exc:
                log.warning("显存守卫：腾退 %s 失败：%s", cand, exc)
            # kill 返回后显存回收还有几秒延迟，必须轮询到真降下来再判
            free_gb = self._wait_free_gb(need_gb, reserve, timeout=25.0)
            if free_gb >= need_gb + reserve:
                log.info("显存守卫：腾退 %s 后 free %.1fGB，满足 %s 的 %.1fGB",
                         cand, free_gb, target, need_gb)
                return
        info = self.gpu(fresh=True)
        free_gb = info["free_mb"] / 1024.0 if info.get("ok") else 0.0
        raise InsufficientVRAM(
            f"显存不足：{target} 需要 {need_gb:.1f}GB，守卫预留 {reserve:.1f}GB，"
            f"当前可用 {free_gb:.1f}GB；已尝试腾退 {', '.join(tried) or '无'} 仍不够。"
            "拒绝启动，避免硬上。"
        )

    # ---------- 释放/停止 ----------
    def release(self, name: str, reason: str = "manual", force: bool = False,
                purge: bool = True) -> Dict[str, Any]:
        self._check_name(name)
        b = self.cfg["backends"][name]
        with self.cv:
            if name in self.busy:
                raise BackendBusy(f"{name} 正在执行其他操作，请稍后")
            inflight = self.inflight.get(name, 0)
            if inflight > 0 and not force:
                raise BackendBusy(
                    f"{name} 有 {inflight} 个在途请求，已拒绝回收（插队保护）。"
                    "确需强停请用 force=true。"
                )
            if not self._live_proc(name) and name != "ollama":
                return {"ok": True, "backend": name, "message": "本来就没在运行",
                        "already": True}
            self.busy.add(name)
            self.cv.notify_all()
        before = self.gpu(fresh=True)
        sb_before = self.standby(fresh=True)
        try:
            mode = b.get("release_mode", "stop")
            if mode == "unload" and name == "ollama":
                detail = self._unload_ollama()
            elif mode == "http_unload":
                detail = self._http_unload(name)
            else:
                detail = self._stop_process(name)
            after = self.gpu(fresh=True)
            freed_vram = max(0, before.get("used_mb", 0) - after.get("used_mb", 0)) if before.get("ok") and after.get("ok") else 0
            with self.lock:
                self.runtime[name]["last_release"] = now()
                self.runtime[name]["last_stop"] = now()
                # 释放后重置闲置计时，避免空闲线程每 5s 重复回收同一个后端
                self.runtime[name]["last_hit"] = now()
                self.runtime[name]["last_action"] = f"release:{reason}"
                self.runtime[name]["last_error"] = ""
                self.save_state()
            log.info("释放 %s（%s）：%s；显存 %s -> %s（释放 %.0fMB）",
                     name, reason, detail, self._fmt_gpu(before), self._fmt_gpu(after),
                     freed_vram)
            islc = self.islc_purge(reason=f"release:{name}") if purge else {"ok": False, "skipped": True}
            # 生命周期跟着真实端口走：http_unload 只卸模型，进程还在 → 仍是 READY
            self._set_lifecycle(
                name, LC_READY if self._probe(name, fresh=True)[0] else LC_STOPPED,
                last_action=f"release:{reason}")
            return {
                "ok": True, "backend": name, "message": detail,
                "vram_before": before, "vram_after": after,
                "freed_mb": freed_vram, "islc": islc,
            }
        finally:
            with self.cv:
                self.busy.discard(name)
                self.cv.notify_all()

    def stop(self, name: str, force: bool = False) -> Dict[str, Any]:
        self._check_name(name)
        with self.cv:
            if name in self.busy:
                raise BackendBusy(f"{name} 正在执行其他操作，请稍后")
            if self.inflight.get(name, 0) > 0 and not force:
                raise BackendBusy(f"{name} 有 {self.inflight[name]} 个在途请求，拒绝强停")
            self.busy.add(name)
            self.cv.notify_all()
        before = self.gpu(fresh=True)
        try:
            detail = self._stop_process(name)
            after = self.gpu(fresh=True)
            with self.lock:
                self.runtime[name]["last_stop"] = now()
                self.runtime[name]["last_action"] = "stop"
                self.runtime[name]["last_error"] = ""
                self.save_state()
            log.info("停止 %s：%s；显存 %s -> %s", name, detail,
                     self._fmt_gpu(before), self._fmt_gpu(after))
            self._set_lifecycle(name, LC_STOPPED, last_action="stop")
            return {"ok": True, "backend": name, "message": detail,
                    "vram_before": before, "vram_after": after,
                    "freed_mb": max(0, before.get("used_mb", 0) - after.get("used_mb", 0))}
        finally:
            with self.cv:
                self.busy.discard(name)
                self.cv.notify_all()

    def _stop_process(self, name: str) -> str:
        b = self.cfg["backends"][name]
        port = int(b["port"])
        mode = b.get("stop_mode", "kill_port")
        if name == "strata" and mode == "strata_cli" and os.path.exists(STRATA_CMD):
            try:
                # .cmd 不能直接交给 CreateProcess，必须经 cmd /c
                r = _run(["cmd", "/c", STRATA_CMD, "launch", "--stop"], timeout=45)
                out = (r.stdout or "").strip().splitlines()
                tail = out[-1] if out else ""
                if r.returncode == 0:
                    if wait_port_down(port, 20):
                        return f"strata launch --stop 成功 {tail}".strip()
                    log.warning("strata launch --stop 返回 0 但 8080 仍在，改用 taskkill")
                else:
                    log.warning("strata launch --stop rc=%s：%s", r.returncode,
                                (r.stderr or r.stdout or "")[:300])
            except Exception as exc:
                log.warning("strata launch --stop 异常：%s", exc)
            # fallback
            for pid in listening_pids(port):
                kill_tree(pid)
            kill_image("strata.exe")
            wait_port_down(port, 15)
            return "已停止 Strata（CLI 失败后 taskkill）"
        if mode == "kill_image":
            img = b.get("stop_image") or "ollama.exe"
            kill_image(img)
            wait_port_down(port, 15)
            return f"已结束 {img}"
        # kill_port
        pids = listening_pids(port)
        if name == "strata":
            # 冷启空窗期 8180 还没监听，但引擎/控制进程已经在搬权重进显存了。
            # 只杀监听端口的进程等于没杀，必须按进程名 + 命令行一起收。
            pids = sorted(set(pids) | set(self._strata_control_pids()))
        for pid in pids:
            kill_tree(pid)
        if name == "strata":
            kill_image("strata.exe")
        wait_port_down(port, 15)
        return f"已结束端口 {port} 上的进程 {pids or '（无）'}"

    def _http_unload(self, name: str) -> str:
        """通用「让服务自己卸模型、还显存，但保留进程」——闲时卸载的主力方式。

        2026-12-06 新增。背景：本机 22.5G 显存里约 10G 被桌面程序（WDDM 共享）占着，
        AI 只剩 12G 左右；生图（Kontext 9.2G + T5 3.2G）和 TTS（5.9G）根本不能共存。
        所以 TTS / ComfyUI 都必须有「只卸模型不杀进程」的释放方式：
          · ComfyUI  POST /free   {"unload_models":true,"free_memory":true}
          · TTS      POST /unload （VoxCPM2 worker 自带）
        比 kill 进程好在哪：进程和已加载的框架都在，下次调用只是重新 load 权重，
        不用重付 Python/依赖的启动成本（ComfyUI 冷启要十几秒，TTS 冷启 91s+19s 预热）。
        """
        b = self.cfg["backends"][name]
        url = b.get("unload_url")
        if not url:
            return f"{name} 没配 unload_url，跳过"
        body = b.get("unload_body") or {}
        good, data, err = http_json(url, timeout=float(b.get("unload_timeout", 120)),
                                    method="POST", body=body)
        if not good:
            # 卸不掉就退回杀进程，别让显存一直占着
            log.warning("%s 的 %s 卸载失败（%s），退回停进程", name, url, err)
            return self._stop_process(name)
        detail = f"已通过 {url} 卸载模型（进程保留）"
        if b.get("unload_flush_prompt"):
            detail += "；" + self._comfy_flush()
        return detail

    def _comfy_flush(self) -> str:
        """把 /free 打上的 flag 冲掉（ComfyUI 0.4.0 的实际行为，读源码确认过）。

        server.py::post_free() 只给队列打 flag，真正的卸载发生在
        main.py::prompt_worker() 从 q.get() 返回之后；空闲时 q.get(timeout=1000)
        会睡最多 1000s，所以只发 /free 等于没卸。补一个不含模型的小 prompt
        （EmptyImage -> SaveImage）逼它跑一轮，卸载才是立刻的。
        """
        port = int(self.cfg["backends"]["comfyui"]["port"])
        wf = {
            "1": {"class_type": "EmptyImage",
                  "inputs": {"width": 64, "height": 64, "batch_size": 1, "color": 0}},
            "2": {"class_type": "SaveImage",
                  "inputs": {"images": ["1", 0], "filename_prefix": "qqbot/flush"}},
        }
        good, _data, err = http_json(f"http://127.0.0.1:{port}/prompt", timeout=25,
                                     method="POST",
                                     body={"prompt": wf, "client_id": "compute-flush"})
        return "已冲 flag" if good else f"冲 flag 失败（{err}）"

    def _unload_ollama(self) -> str:
        good, data, err = http_json("http://127.0.0.1:11434/api/ps", timeout=3)
        if not good:
            return f"Ollama 未运行（{err}）"
        models = [m.get("name") or m.get("model") for m in (data.get("models") or [])]
        models = [m for m in models if m]
        if not models:
            return "Ollama 没有已加载模型"
        done, failed = [], []
        for model in models:
            ok, resp, err = http_json(
                "http://127.0.0.1:11434/api/generate", timeout=30, method="POST",
                body={"model": model, "keep_alive": 0, "prompt": ""},
            )
            if ok:
                done.append(model)
            else:
                failed.append(f"{model}({err})")
        # 二次确认
        time.sleep(0.6)
        good2, data2, _ = http_json("http://127.0.0.1:11434/api/ps", timeout=3)
        still = []
        if good2:
            still = [m.get("name") for m in (data2.get("models") or [])]
        msg = f"已卸载 {len(done)} 个模型：{', '.join(done) or '无'}"
        if failed:
            msg += f"；失败 {', '.join(failed)}"
        if still:
            msg += f"；仍加载 {', '.join(still)}"
        return msg

    def _fmt_gpu(self, info: Dict[str, Any]) -> str:
        if not info or not info.get("ok"):
            return "?"
        return f"{info['used_gb']:.1f}GB used / {info['free_gb']:.1f}GB free"

    # ---------- ISLC / standby ----------
    def islc_purge(self, reason: str = "manual") -> Dict[str, Any]:
        cfg = self.cfg["islc"]
        if not cfg.get("enabled", True):
            return {"ok": False, "skipped": True, "reason": "disabled"}
        before = self.standby(fresh=True)
        # 先走原生 API：如果管理器恰好以管理员运行，这里会成功，且不弹 UAC。
        native = self._native_purge()
        after = self.standby(fresh=True)
        if native.get("ok"):
            log.info("standby purge 成功（native，%s）：%.2fGB -> %.2fGB",
                     reason, before / 1024**3 if before >= 0 else -1,
                     after / 1024**3 if after >= 0 else -1)
            return {"ok": True, "method": "native", "reason": reason,
                    "standby_before_gb": round(before / 1024**3, 2) if before >= 0 else None,
                    "standby_after_gb": round(after / 1024**3, 2) if after >= 0 else None}
        # 原生失败：ISLC 的 manifest 是 requireAdministrator，非提权调用必弹 UAC。
        if cfg.get("allow_elevation_prompt"):
            return self._islc_exe(before, reason)
        if now() - self._islc_notice_at > 120:
            self._islc_notice_at = now()
            log.info("ISLC 跳过：当前进程未提权（%s）。要真正清 standby，见 %s",
                     native.get("message"),
                     under_root("services", "compute", "islc_purge_admin.cmd"))
        return {
            "ok": False, "skipped": True, "reason": "needs_admin",
            "message": "ISLC 需要管理员权限；当前未提权，已跳过（可手动运行 islc_purge_admin.cmd）",
            "standby_before_gb": round(before / 1024**3, 2) if before >= 0 else None,
            "standby_after_gb": round(after / 1024**3, 2) if after >= 0 else None,
            "native_status": native.get("status"),
        }

    def _native_purge(self) -> Dict[str, Any]:
        try:
            ntdll = ctypes.WinDLL("ntdll", use_last_error=True)
            advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)

            class LUID(ctypes.Structure):
                _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]

            class LUID_AND_ATTRIBUTES(ctypes.Structure):
                _fields_ = [("Luid", LUID), ("Attributes", wintypes.DWORD)]

            class TOKEN_PRIVILEGES(ctypes.Structure):
                _fields_ = [("PrivilegeCount", wintypes.DWORD),
                            ("Privileges", LUID_AND_ATTRIBUTES * 1)]

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            advapi32.OpenProcessToken.argtypes = [
                wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
            advapi32.OpenProcessToken.restype = wintypes.BOOL
            token = wintypes.HANDLE()
            # 注意：GetCurrentProcess() 是伪句柄，ctypes 必须按 HANDLE 返回，
            # 否则 64 位下会被截成 32 位，OpenProcessToken 报 error 6。
            if not advapi32.OpenProcessToken(
                kernel32.GetCurrentProcess(),
                0x0020 | 0x0008, ctypes.byref(token)
            ):
                return {"ok": False, "status": f"OpenProcessToken failed ({ctypes.get_last_error()})"}
            luid = LUID()
            if not advapi32.LookupPrivilegeValueW(
                None, "SeProfileSingleProcessPrivilege", ctypes.byref(luid)
            ):
                return {"ok": False, "status": "LookupPrivilegeValue failed"}
            tp = TOKEN_PRIVILEGES()
            tp.PrivilegeCount = 1
            tp.Privileges[0].Luid = luid
            tp.Privileges[0].Attributes = 0x2  # SE_PRIVILEGE_ENABLED
            ctypes.set_last_error(0)
            if not advapi32.AdjustTokenPrivileges(
                token, False, ctypes.byref(tp), 0, None, None
            ):
                return {"ok": False, "status": f"AdjustTokenPrivileges failed ({ctypes.get_last_error()})"}
            err = ctypes.get_last_error()
            if err == 1300:  # ERROR_NOT_ALL_ASSIGNED
                return {"ok": False, "status": "privilege_not_held",
                        "message": "当前 token 没有 SeProfileSingleProcessPrivilege（未提权）"}
            cmd = ctypes.c_uint(4)  # MemoryPurgeStandbyList
            status = ntdll.NtSetSystemInformation(
                0x50, ctypes.byref(cmd), ctypes.sizeof(cmd)
            ) & 0xFFFFFFFF
            if status == 0:
                return {"ok": True, "method": "native"}
            return {"ok": False, "status": f"0x{status:08X}",
                    "message": "SeProfileSingleProcessPrivilege 未授予（未提权）"}
        except Exception as exc:
            return {"ok": False, "status": f"{type(exc).__name__}: {exc}"}

    def _islc_exe(self, before: int, reason: str) -> Dict[str, Any]:
        exe = self.cfg["islc"].get("exe") or ISLC_EXE
        if not os.path.exists(exe):
            return {"ok": False, "reason": "islc_missing", "message": f"找不到 {exe}"}
        try:
            r = _run([exe] + list(self.cfg["islc"].get("args") or ["-purge"]),
                     timeout=float(self.cfg["islc"].get("timeout_s", 20)))
            after = self.standby(fresh=True)
            ok = r.returncode == 0
            log.info("ISLC 退出码 %s（%s）：standby %.2fGB -> %.2fGB",
                     r.returncode, reason,
                     before / 1024**3 if before >= 0 else -1,
                     after / 1024**3 if after >= 0 else -1)
            return {"ok": ok, "method": "islc", "reason": reason,
                    "exit_code": r.returncode,
                    "standby_before_gb": round(before / 1024**3, 2) if before >= 0 else None,
                    "standby_after_gb": round(after / 1024**3, 2) if after >= 0 else None}
        except Exception as exc:
            log.warning("ISLC 执行失败：%s", exc)
            return {"ok": False, "method": "islc", "reason": "uac_or_timeout",
                    "message": f"{type(exc).__name__}: {exc}"}

    # ---------- 三态调度（GPU Resource Manager，2026-12-08 P1） ----------
    # 实测背景：2080Ti 22G 是 WDDM 分页模式。ComfyUI 出图峰值 13.9G，收尾不干净会留 9.16G；
    # Strata 只剩 3.45G 时 256 个专家只能进 21 个 → 推理直接残废。所以显存不能"谁先抢算谁的"：
    #   STATE A LLM_PRIORITY          Strata 优先；图像/视频没有凭证不许加载大模型
    #   STATE B IMAGE_VIDEO_PRIORITY  持证运行；按实时余量决定独占还是共存
    #   STATE C MODEL_SWITCHING       切换中：新任务排队，腾退完的显存先验一遍
    # 注意：会话历史 / 模型上下文 / KV Cache / 显存常驻是四个不同对象，这里只管最后一个。

    def _budget(self) -> Dict[str, Any]:
        return self.cfg.get("budget") or {}

    def _policy(self, kind: str) -> Dict[str, Any]:
        return (self.cfg.get("policy") or {}).get(kind) or {}

    def _resident_gb(self, name: str) -> float:
        """某后端大约占多少显存：优先 budget 里的实测值，其次 config 的 need_gb 估值。"""
        val = self._budget().get(f"{name}_resident_gb")
        if val:
            return float(val)
        return float(self.cfg["backends"][name].get("need_gb") or 0)

    def job_peak_gb(self, kind: str) -> tuple[float, str]:
        """该类型任务的实测显存峰值。没测过就返回 0，调用方必须拒绝调度。"""
        b = self._budget()
        for key in (f"comfyui_{kind}_peak_gb", "comfyui_image_peak_gb"):
            val = b.get(key)
            if val:
                return float(val), key
        return 0.0, f"comfyui_{kind}_peak_gb"

    def plan_job(self, kind: str = "image", backend: str = "comfyui",
                 mode: Optional[str] = None) -> Dict[str, Any]:
        """算"能不能跑、怎么跑"的账。只读实测值与实时显存，不动任何进程。"""
        kind = str(kind or "image").lower()
        if kind not in ("image", "video"):
            raise ComputeError(f"kind 只能是 image/video（收到 {kind}）")
        self._check_name(backend)
        want = str(mode or self._policy(kind).get("mode") or "auto").lower()
        if want not in ("auto", "exclusive", "coexist"):
            raise ComputeError("mode 只能是 auto/exclusive/coexist")

        need, src = self.job_peak_gb(kind)
        reserve = float(self.cfg["guard"].get("reserve_gb") or 0)
        ram_need = float(self._budget().get("image_ram_peak_gb") or 0)
        g = self.gpu(fresh=True)
        r = ram_info()
        reasons: List[str] = []
        gpu_free = round(g["free_mb"] / 1024.0, 2) if g.get("ok") else None
        ram_avail = round(r["avail_mb"] / 1024.0, 2)
        if not g.get("ok"):
            reasons.append(f"nvidia-smi 不可用（{g.get('error')}），无法规划显存")
        if need <= 0:
            reasons.append("budget 里没有实测峰值：先跑 scripts/comfy_vram_probe.py 再调度")

        evict = [n for n, b in self.cfg["backends"].items()
                 if b.get("kind") == "llm" and b.get("enabled", True) and self._live_proc(n)]
        reclaim = round(sum(self._resident_gb(n) for n in evict), 2)
        exclusive_free = round((gpu_free or 0) + reclaim, 2)
        needle = need + reserve

        coexist_ok = bool(gpu_free is not None and gpu_free >= needle and ram_avail >= ram_need)
        if gpu_free is not None and gpu_free < needle:
            reasons.append(f"共存：显存余量 {gpu_free:.1f}G < 峰值 {need:.1f}G + 预留 {reserve:.1f}G")
        if ram_avail < ram_need:
            reasons.append(f"共存：内存余量 {ram_avail:.1f}G < 峰值 {ram_need:.1f}G")
        exclusive_ok = bool(gpu_free is not None and exclusive_free >= needle)
        if gpu_free is not None and not exclusive_ok:
            reasons.append(f"独占：腾退 {', '.join(evict) or '无'} 后预计 {exclusive_free:.1f}G "
                           f"仍不够 {need:.1f}G + 预留 {reserve:.1f}G")

        chosen = ("coexist" if coexist_ok else "exclusive") if want == "auto" else want
        ok = bool(need > 0 and g.get("ok")
                  and (coexist_ok if chosen == "coexist" else exclusive_ok))
        return {
            "ok": ok, "kind": kind, "backend": backend, "mode": chosen, "requested": want,
            "need_gb": need, "budget_key": src,
            "gpu_free_gb": gpu_free, "ram_avail_gb": ram_avail, "ram_need_gb": ram_need,
            "reserve_gb": reserve, "evict": evict if chosen == "exclusive" else [],
            "reclaim_gb": reclaim,
            "projected_free_gb": exclusive_free if chosen == "exclusive" else gpu_free,
            "coexist_ok": coexist_ok, "exclusive_ok": exclusive_ok,
            "reasons": reasons,
        }

    def job_state(self) -> Dict[str, Any]:
        with self.lock:
            job = self.sched.get("job")
            out: Dict[str, Any] = {
                "mode": self.sched.get("mode", MODE_LLM),
                "since": iso(self.sched.get("since")),
                "since_epoch": self.sched.get("since"),
                "last_reason": self.sched.get("last_reason", ""),
                "maintenance": dict(self.sched.get("maintenance") or {"on": False}),
                "auto_wake": dict(self.cfg.get("auto_wake") or {}),
                "job": None,
            }
            if job:
                out["job"] = {
                    **job,
                    "elapsed_s": int(now() - float(job.get("t_started") or now())),
                    "expires_in_s": max(0, int(float(job.get("expires_at") or 0) - now())),
                }
            return out

    def set_mode(self, mode: str, reason: str = "manual") -> Dict[str, Any]:
        """手动切状态。只接受 A / B；STATE C 是切换过程中的瞬态，由任务自动进入。"""
        mode = str(mode or "").lower()
        if mode not in (MODE_LLM, MODE_JOB):
            raise ComputeError(f"mode 只能是 {MODE_LLM}/{MODE_JOB}"
                               f"（{MODE_SWITCH} 由任务自动进入）")
        with self.lock:
            if mode == MODE_JOB and not self.sched.get("job"):
                raise ComputeError("没有持证任务，不能直接进 IMAGE_VIDEO_PRIORITY；"
                                   "请先 POST /api/job/acquire")
            old = self.sched.get("mode")
            self.sched.update({"mode": mode, "since": now(), "last_reason": reason})
        log.info("调度状态 %s -> %s（%s）", old, mode, reason)
        return self.job_state()

    # ---------- 凭证（vram.hold） ----------
    # 这个文件在 llm-vram.py / warm-on-focus.py / llm-wake-proxy.mjs 里早就在用，
    # 格式是 {"until": epoch_ms, "reason": ...}：有未过期的 until，唤醒代理就不拉起大模型。
    # 所以这里的凭证写成"兼容超集"——既带 until（让唤醒代理认），也带 token/kind（让面板认）：
    #   · 任务在跑期间，聊天请求会被唤醒代理挡住 → 回落云端，不会把 Strata 抢回显存；
    #   · 面板重启能凭 token 接管还没结束的任务；
    #   · 别人写的纯 until 文件（llm-vram.py off）绝对不能被这里删掉。
    def _write_hold(self, job: Dict[str, Any]) -> None:
        try:
            payload = {"until": int(float(job["expires_at"]) * 1000),
                       "reason": f"job:{job.get('kind')}", "saved_at": iso(now()),
                       "panel_pid": os.getpid(), **job}
            atomic_write_json(HOLD_PATH, payload)
        except Exception as exc:
            log.warning("写 %s 失败：%s", HOLD_PATH, exc)

    def _read_hold(self) -> Optional[Dict[str, Any]]:
        if not os.path.exists(HOLD_PATH):
            return None
        try:
            with open(HOLD_PATH, encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else None
        except Exception as exc:
            log.warning("读 %s 失败：%s", HOLD_PATH, exc)
            return None

    def _clear_hold(self, token: Optional[str] = None) -> None:
        """只删"本任务"写的文件。外部让路租约（llm-vram.py off / 旧版 episode2）一律不动。"""
        try:
            if not os.path.exists(HOLD_PATH):
                return
            cur = self._read_hold()
            if cur:
                if token:
                    if str(cur.get("token") or "") != str(token):
                        return
                elif cur.get("token"):
                    return  # 没有 token 入参时，不碰带 token 的文件（可能是别人的任务）
                elif float(cur.get("until") or 0) > now() * 1000:
                    return  # 纯 until 的让路租约，留着
            os.remove(HOLD_PATH)
        except Exception as exc:
            log.warning("删 %s 失败：%s", HOLD_PATH, exc)

    def _recover_hold(self) -> None:
        """面板重启/崩溃后接管还没结束的 GPU 任务。过期的直接作废，不继承错误状态。

        阶段1 补三件事（原来只判有效期）：
          · 凭证若是**另一个还活着的面板进程**写的，不接管（两个管理器会互相删租约）；
          · 后端进程已经不存在、队列也空 → 这是崩溃遗留，直接作废；
          · 接管时保留 gen，旧 token 无法再 release 掉新任务。
        """
        job = self._read_hold()
        if not job:
            return
        if not job.get("token"):
            # 外部让路租约（llm-vram.py off / 旧版 episode2）：尊重它，不当成我们的任务
            log.info("检测到外部显存让路租约：reason=%s until=%s（不接管，也不删除）",
                     job.get("reason"), iso(float(job.get("until") or 0) / 1000))
            return
        owner = int(job.get("panel_pid") or 0)
        if owner and owner != os.getpid() and pid_alive(owner):
            log.warning("凭证属于另一个仍在运行的面板进程（pid %s），本进程不接管、不删除", owner)
            return
        left = float(job.get("expires_at") or 0) - now()
        if left <= 0:
            log.info("发现过期的 GPU 任务凭证（%s，token %s），作废并回收",
                     job.get("kind"), str(job.get("token"))[:8])
            self._clear_hold(job.get("token"))
            return
        # 接管前核实：后端进程在不在、队列里有没有活。都不在 → 是崩溃遗留，
        # 直接作废，避免"凭一个残留文件把 GPU 锁 40 分钟"（D15）。
        live = self._job_liveness(job)
        if not live.get("alive") and live.get("certain"):
            log.warning("凭证对应的任务已不存在（%s），作废：%s",
                        "；".join(live.get("evidence") or []), str(job.get("token"))[:8])
            self._clear_hold(job.get("token"))
            return
        self.sched.update({"mode": MODE_JOB, "job": job,
                           "since": float(job.get("t_started") or now()),
                           "last_reason": "recovered-hold"})
        log.warning("接管未结束的 GPU 任务：kind=%s backend=%s mode=%s 剩 %ds（token %s，gen %s）",
                    job.get("kind"), job.get("backend"), job.get("mode"),
                    int(left), str(job.get("token"))[:8], job.get("gen"))

    # ---------- 抢/还 GPU ----------
    # ★ BackendBusy 是瞬态的，不该当终态。并发场景很常见：
    #   闲置回收线程正在 release 某个后端，而用户正好要出图；
    #   或者上一张图的收尾还没跑完。要的是“等一下再试”，
    #   而不是把用户的请求直接打回去。
    BUSY_RETRY_TOTAL_S = 25.0
    BUSY_RETRY_STEP_S = 0.5

    def _retry_busy(self, fn, what: str = "acquire"):
        """碰到 BackendBusy 就退避重试；其他异常原样丢出去。

        总等待上限 25s：够等完一次 idle release 和一次 http_unload，
        但不致于让前端等到超时。超了就认输，把 BackendBusy 原样丢出去。
        """
        t_end = now() + float(self.BUSY_RETRY_TOTAL_S)
        n = 0
        while True:
            try:
                if n:
                    log.info("%s：等到旧任务收尾，重试成功（第 %d 次）", what, n)
                return fn()
            except BackendBusy as exc:
                n += 1
                if now() >= t_end:
                    log.warning("%s：等了 %.0fs 仍在忙（%s），放弃",
                                what, self.BUSY_RETRY_TOTAL_S, exc)
                    raise
                log.info("%s：底层还在收尾（%s），%.1fs 后重试",
                         what, exc, self.BUSY_RETRY_STEP_S)
                time.sleep(self.BUSY_RETRY_STEP_S)

    def acquire_job(self, kind: str = "image", backend: str = "comfyui",
                    ttl_s: Optional[int] = None,
                    mode: Optional[str] = None) -> Dict[str, Any]:
        """图像/视频开跑前调用：进 STATE C → 规划 → 腾退 → 进 STATE B → 发凭证。"""
        self._check_name(backend)
        self._check_maintenance(f"acquire:{kind}")
        with self.cv:
            cur = self.sched.get("job")
            if cur and float(cur.get("expires_at") or 0) > now():
                raise BackendBusy(
                    f"已有 GPU 任务在跑：{cur.get('kind')}/{cur.get('backend')}"
                    f"（token {str(cur.get('token'))[:8]}，剩 "
                    f"{int(float(cur['expires_at']) - now())}s）")
            self.sched.update({"mode": MODE_SWITCH, "since": now(),
                               "last_reason": f"acquire:{kind}"})
            self.cv.notify_all()
        # 阶段1 · 唤醒竞态（D2）：凡是「正在冷启」的 LLM，先按代际中止，再规划。
        # 不这么做的话，plan_job 看到的可用显存是"还没被它吃掉"的假余量，
        # 冷启 60~190s 后它把 19.4G 搬进来，正好和 ComfyUI 撞死（2026-12-08 实测）。
        for name, b in self.cfg["backends"].items():
            if name == backend or b.get("kind") != "llm":
                continue
            if self.lifecycle(name) == LC_STARTING:
                self.cancel_start(name, reason=f"gpu-job:{kind}")
        plan = self.plan_job(kind, backend=backend, mode=mode)
        evicted: List[str] = []
        try:
            if not plan["ok"]:
                raise InsufficientVRAM(
                    f"调度拒绝：{plan['kind']} 需要 {plan['need_gb']:.1f}G（实测 "
                    f"{plan['budget_key']}）+ 预留 {plan['reserve_gb']:.1f}G；"
                    + "；".join(plan["reasons"]))
            if plan["mode"] == "exclusive":
                for name in plan["evict"]:
                    try:
                        self._retry_busy(
                            lambda n=name: self.release(n, reason=f"job:{kind}", purge=False),
                            f"腾退 {name}")
                        evicted.append(name)
                    except Exception as exc:
                        log.warning("腾退 %s 失败（%s），交给显存守着重试", name, exc)
            self._guard(backend, plan["need_gb"])  # 腾完再验一次，不够就拒绝
            # ★ 2026-12-22：这里原来是裸调 self.start(backend)。闲置回收线程可能
            #   刚好在 release(comfyui, "release:idle...")，那瞬间 self.busy 里有 comfyui，
            #   start() 就抛 BackendBusy(409/busy)，出图就这么凭空死了。
            #   实际上只要等几秒就过去了——这是瞬态冲突。
            started = self._retry_busy(
                lambda: self.start(backend) if not self._probe(backend)[0] else {"already": True},
                f"启动 {backend}")
            g = self.gpu(fresh=True)
            if not g.get("ok"):
                log.warning("跑任务前 nvidia-smi 不可用，跳过显存复核")
            job = {
                "token": uuid.uuid4().hex, "kind": plan["kind"], "backend": backend,
                "mode": plan["mode"], "need_gb": plan["need_gb"],
                "evicted": evicted, "t_started": now(),
                "expires_at": now() + float(ttl_s or self._policy(kind).get("ttl_s") or 1800),
                "pid": os.getpid(),
                # gen 用来识别"上一代面板遗留的凭证"，租约被接管后旧 token 一律作废
                "gen": uuid.uuid4().hex[:8], "ttl_renewed": 0,
            }
            with self.lock:
                self.sched.update({"mode": MODE_JOB, "since": now(), "job": job,
                                   "last_reason": f"job:{kind}"})
                self.runtime[backend]["last_hit"] = now()
                self.runtime[backend]["last_action"] = "job-acquire"
            self._write_hold(job)
            log.info("GPU 任务开始：%s/%s mode=%s 峰值 %.1fG（%s）腾退 %s；显存 %s",
                     kind, backend, plan["mode"], plan["need_gb"], plan["budget_key"],
                     ", ".join(evicted) or "无", self._gpu_brief())
            return {"ok": True, "token": job["token"], "job": job, "plan": plan,
                    "started": started, "gpu": g, "state": self.job_state()}
        except Exception:
            # 半路失败：把已经腾退的 LLM 叫回来，别让系统停在"Strata 被卸了但任务没跑"的状态
            with self.lock:
                self.sched.update({"mode": MODE_LLM, "since": now(), "job": None,
                                   "last_reason": f"acquire-failed:{kind}"})
            if evicted:
                self._resume_llm_bg(evicted, why="acquire 失败回滚")
            raise

    def release_job(self, token: str, reason: str = "done",
                    unload: bool = True) -> Dict[str, Any]:
        """任务结束：卸模型 → 回到 STATE A → 后台把 Strata 叫回显存。"""
        with self.lock:
            job = self.sched.get("job")
            if not job or str(job.get("token")) != str(token):
                raise ComputeError(f"凭证不匹配（当前任务：{(job or {}).get('kind')}）")
            self.sched.update({"mode": MODE_SWITCH, "since": now(),
                               "last_reason": f"release:{job.get('kind')}"})
        steps: List[Dict[str, Any]] = []
        try:
            if unload:
                try:
                    steps.append(self.release(job["backend"], reason=f"job-release:{reason}",
                                              purge=False))
                except Exception as exc:
                    log.warning("任务收尾卸载 %s 失败：%s", job["backend"], exc)
                    steps.append({"ok": False, "backend": job["backend"], "message": str(exc)})
            g = self.gpu(fresh=True)
            if g.get("ok"):
                left = round(g["used_mb"] / 1024.0, 2)
                idle = float(self._budget().get("comfyui_idle_gb") or 0)
                if left > max(idle * 3, 2.0):
                    log.warning("收尾后显存仍占 %.1fG（空闲基线 %.2fG），可能还有残留：%s",
                                left, idle, self._gpu_brief())
        finally:
            with self.lock:
                self.sched.update({"mode": MODE_LLM, "since": now(), "job": None,
                                   "last_reason": f"released:{job.get('kind')}:{reason}"})
                self.runtime[job["backend"]]["last_action"] = "job-release"
            self._clear_hold(job.get("token"))
            # 是否真的把 Strata 叫回来，由 auto_wake 授权决定（默认不允许）
            if job.get("evicted"):
                self._resume_llm_bg(job["evicted"], why=f"任务收尾({reason})",
                                    kind=str(job.get("kind") or "image"))
        res = {"ok": True, "token": str(token)[:8], "kind": job.get("kind"),
               "steps": steps, "gpu": self.gpu(fresh=True), "state": self.job_state()}
        log.info("GPU 任务结束：%s（%s）；%s", job.get("kind"), reason, self._gpu_brief())
        return res

    def auto_wake_allowed(self, kind: str = "image") -> tuple[bool, str]:
        """后台唤醒的唯一授权判断（阶段1）。

        两道闸必须同时打开才允许：
          1. config.auto_wake.enabled 且 allow_resume_after_job；
          2. policy.<kind>.resume_llm == "background"（显式写的，不是默认值）。
        """
        aw = self.cfg.get("auto_wake") or {}
        if not aw.get("enabled", False):
            return False, "auto_wake.enabled=false（默认禁止后台唤醒）"
        if not aw.get("allow_resume_after_job", False):
            return False, "auto_wake.allow_resume_after_job=false"
        if str(self._policy(kind).get("resume_llm") or "manual") != "background":
            return False, f"policy.{kind}.resume_llm != background"
        return True, "authorized"

    def _resume_llm_bg(self, names: List[str], why: str = "", kind: str = "image") -> None:
        """把 LLM 叫回显存 —— **默认不允许**（阶段1）。

        实测冷启 70~190s，而且「云端答完 → 本地冷启 → 本地又跑一遍」正是阶段 0 消灭的
        双重调用。所以这条路径默认关闭，必须由 config 显式授权；即使授权，也会先核对
        代际，撞上新任务立刻中止。
        """
        if "strata" not in names:
            return
        allowed, why_not = self.auto_wake_allowed(kind)
        if not allowed:
            log.info("跳过自动唤醒 Strata（%s）：%s", why, why_not)
            return

        def run() -> None:
            with self.lock:
                if self.sched.get("job"):
                    log.info("跳过叫醒 Strata（%s）：已有 GPU 任务持证", why)
                    return
                if (self.sched.get("maintenance") or {}).get("on"):
                    log.info("跳过叫醒 Strata（%s）：维护模式开启中", why)
                    return
            ep = self._bump_wake("strata", f"resume:{why}")
            good, _data, err = http_json("http://127.0.0.1:8080/wake/preload", timeout=8,
                                         method="POST", body={})
            if good:
                log.info("后台叫醒 Strata（%s），预计 %.0fs 回到 141 专家", why,
                         float(self._budget().get("strata_boot_s") or 0))
                # 叫醒是异步的（POST 完引擎才开始搬权重）：这期间如果来了 GPU 任务，
                # 必须立刻把冷启中的 Strata 收掉，否则两边抢卡（2026-12-08 实测
                # 把 ComfyUI 直接跑死）。冷启要 68.6s，所以盯满整个启动窗口，
                # 不能只看 POST 之后那 1.5s（实测任务晚 4s 到，就会漏掉）。
                watch_s = float(self._budget().get("strata_boot_s") or 70) + 20
                deadline = now() + watch_s
                while now() < deadline:
                    time.sleep(2.0)
                    with self.lock:
                        raced = bool(self.sched.get("job"))
                        cancelled = int(self.wake_epoch.get("strata", 0)) != ep
                    if raced or cancelled:
                        log.warning("叫醒 Strata 与 GPU 任务撞车，立即中止冷启（%s）", why)
                        self.cancel_start("strata", reason="resume-raced")
                        break
            else:
                log.warning("叫醒 Strata 失败（%s）：%s；下一条消息会自己冷启", why, err)

        threading.Thread(target=run, name="compute-resume-llm", daemon=True).start()

    # ---------- 任务存活性核实（阶段1：TTL 到点 ≠ 任务结束） ----------
    def _job_liveness(self, job: Dict[str, Any]) -> Dict[str, Any]:
        """看后端"真的在干什么"，而不是只看凭证上的 expires_at。

        ComfyUI 的 /queue 是最权威的：queue_running / queue_pending 都空且没有正在执行的
        prompt，才说明任务真的结束了。拿不到证据时按「不确定」处理，交给调用方的策略。
        """
        backend = str(job.get("backend") or "")
        out: Dict[str, Any] = {"backend": backend, "alive": False, "evidence": [],
                               "certain": False}
        if backend == "comfyui":
            port = int(self.cfg["backends"]["comfyui"]["port"])
            good, data, err = http_json(f"http://127.0.0.1:{port}/queue", timeout=4)
            if good and isinstance(data, dict):
                running = data.get("queue_running") or []
                pending = data.get("queue_pending") or []
                out["certain"] = True
                out["running"], out["pending"] = len(running), len(pending)
                out["evidence"].append(f"queue running={len(running)} pending={len(pending)}")
                # 只要队列里有东西（含正在跑的），就不许回收租约
                out["alive"] = bool(running) or bool(pending)
                if out["alive"] and running:
                    try:
                        out["prompt_id"] = str(running[0][1])
                    except Exception:  # noqa: BLE001
                        pass
            else:
                out["evidence"].append(f"/queue 不可达：{err or 'no response'}")
                # 端口不通但进程还在 → 不能断言"结束了"
                out["alive"] = self._live_proc("comfyui")
                out["evidence"].append(f"process_alive={out['alive']}")
        else:
            out["alive"] = self._live_proc(backend)
            out["evidence"].append(f"process_alive={out['alive']}")
        return out

    def start_watchdog(self, interval: float = 5.0) -> None:
        """凭证看门狗：租约过期前先核实后端真实状态，再决定回收还是续期。"""
        if self._watchdog_thread and self._watchdog_thread.is_alive():
            return

        def loop() -> None:
            log.info("GPU 任务看门狗启动（每 %.0fs 查凭证是否过期）", interval)
            while not self._stop_event.wait(interval):
                try:
                    job = self.sched.get("job")
                    if not job or float(job.get("expires_at") or 0) > now():
                        continue
                    self._expire_job(job)
                except Exception as exc:
                    log.exception("看门狗异常：%s", exc)

        self._watchdog_thread = threading.Thread(target=loop, name="compute-watchdog",
                                                 daemon=True)
        self._watchdog_thread.start()

    def _expire_job(self, job: Dict[str, Any]) -> Dict[str, Any]:
        """TTL 到点的处置：先核实，再动作（arch-v2 的 D8）。"""
        ttl_cfg = self.cfg.get("job_ttl") or {}
        verify = bool(ttl_cfg.get("verify_alive", True))
        grace = float(ttl_cfg.get("grace_s", 300) or 0)
        max_grace = int(ttl_cfg.get("max_grace", 3) or 0)
        live = self._job_liveness(job) if verify else {"alive": False, "certain": True,
                                                      "evidence": ["verify_alive=false"]}
        renewed = int(job.get("ttl_renewed") or 0)
        log.warning("凭证过期（%s/%s token %s）：核实结果 alive=%s certain=%s（%s）",
                    job.get("kind"), job.get("backend"), str(job.get("token"))[:8],
                    live.get("alive"), live.get("certain"), "；".join(live.get("evidence") or []))
        if live.get("alive") and renewed < max_grace:
            with self.lock:
                cur = self.sched.get("job")
                if not cur or str(cur.get("token")) != str(job.get("token")):
                    return {"ok": False, "reason": "job-changed"}
                cur["expires_at"] = now() + grace
                cur["ttl_renewed"] = renewed + 1
                cur["last_verify"] = live
                self.sched.update({"last_reason": f"ttl-renewed:{cur['ttl_renewed']}"})
                payload = cur
            self._write_hold(payload)
            log.warning("任务确实还在跑（%s），租约续期 %ds（第 %d/%d 次）",
                        "；".join(live.get("evidence") or []), int(grace), renewed + 1, max_grace)
            return {"ok": True, "renewed": True, "grace_s": int(grace), **live}
        if live.get("alive") and renewed >= max_grace:
            log.warning("租约续期已达上限（%d 次），强制回收；后端仍有任务，请人工确认", renewed)
        else:
            log.info("核实为已结束，回收租约")
        self.release_job(job["token"], reason="ttl-expired-verified")
        return {"ok": True, "renewed": False, **live}

    # ---------- 闲置回收 ----------
    def gc_once(self) -> List[Dict[str, Any]]:
        actions: List[Dict[str, Any]] = []
        t = now()
        for name, b in list(self.cfg["backends"].items()):
            timeout = int(b.get("idle_timeout", 0) or 0)
            if timeout <= 0 or not b.get("enabled", True):
                continue
            if name in self.busy or self.inflight.get(name, 0) > 0:
                continue
            if not self._probe(name)[0]:
                continue
            if self.external_active(name) > 0:
                with self.lock:
                    self.runtime[name]["last_hit"] = t
                continue
            last = float(self.runtime[name].get("last_hit") or 0)
            idle = t - last if last else 0
            if idle <= timeout:
                continue
            log.info("闲置回收 %s：已闲置 %.0fs > %ss，开始释放", name, idle, timeout)
            try:
                res = self.release(name, reason=f"idle>{timeout}s", purge=True)
                res["idle_s"] = round(idle)
                actions.append(res)
            except Exception as exc:
                log.warning("闲置回收 %s 失败：%s", name, exc)
                actions.append({"ok": False, "backend": name, "message": str(exc)})
        return actions

    def start_idle_loop(self, interval: float = 5.0) -> None:
        if self._idle_thread and self._idle_thread.is_alive():
            return

        def loop() -> None:
            log.info("闲置回收线程启动（每 %.0fs 检查一次）", interval)
            while not self._stop_event.wait(interval):
                try:
                    self.reload_if_changed()
                    self.gc_once()
                except Exception as exc:
                    log.exception("闲置回收线程异常：%s", exc)

        self._idle_thread = threading.Thread(target=loop, name="compute-idle", daemon=True)
        self._idle_thread.start()

    def stop_idle_loop(self) -> None:
        self._stop_event.set()

    # ---------- 本地维护（standby 内存 + GPU 温度，纯本地，不耗云 token） ----------
    def gpu_telemetry(self) -> Dict[str, Any]:
        try:
            out = _run([_nvsmi(),
                        "--query-gpu=fan.speed,temperature.gpu,power.draw,power.limit,utilization.gpu",
                        "--format=csv,noheader,nounits"], timeout=10).stdout.strip().splitlines()
        except Exception as exc:
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        if not out:
            return {"ok": False, "error": "nvidia-smi 无输出"}
        parts = [p.strip() for p in out[0].split(",")]

        def _num(s: str) -> Optional[float]:
            try:
                return float(s)
            except Exception:
                return None

        return {"ok": True, "fan_pct": _num(parts[0]), "temp_c": _num(parts[1]),
                "power_w": _num(parts[2]), "power_limit_w": _num(parts[3]),
                "util_pct": _num(parts[4])}

    def maintenance_once(self, reason: str = "tick") -> Dict[str, Any]:
        m = self.cfg.get("maintenance") or {}
        if not m.get("enabled", True):
            return {"ok": False, "skipped": True, "reason": "disabled"}
        sb_gb = self.standby(fresh=True) / 1024 ** 3
        thr = float(m.get("standby_threshold_gb", 8))
        res: Dict[str, Any] = {"ok": True, "standby_gb": round(sb_gb, 2), "actions": []}
        if sb_gb >= thr:
            native = self._native_purge()
            if native.get("ok"):
                res["actions"].append({"purge": "native"})
            else:
                task = m.get("purge_task", "LocalPurge")
                rc = _run(["schtasks", "/run", "/tn", task], timeout=15)
                res["actions"].append({"purge": "task", "task": task, "rc": rc.returncode})
            res["standby_after_gb"] = round(self.standby(fresh=True) / 1024 ** 3, 2)
            log.info("维护(%s)：standby %.1fGB -> %.1fGB（阈值 %.0fGB）",
                     reason, sb_gb, res["standby_after_gb"], thr)
        tele = self.gpu_telemetry()
        if tele.get("ok"):
            res["gpu"] = tele
            t = tele.get("temp_c")
            warn = float(m.get("gpu_temp_warn", 82))
            crit = float(m.get("gpu_temp_critical", 86))
            if t is not None and t >= crit:
                task = m.get("gpu_limit_task", "LocalGpuLimit")
                rc = _run(["schtasks", "/run", "/tn", task], timeout=15)
                res["actions"].append({"gpu_limit_task": task, "rc": rc.returncode})
                log.warning("GPU 温度 %.0f℃ 超危险线 %.0f℃，已触发 %s", t, crit, task)
            elif t is not None and t >= warn:
                log.info("GPU 温度 %.0f℃ 偏高（告警线 %.0f℃），功耗 %.0fW，风扇 %.0f%%",
                         t, warn, tele.get("power_w") or 0, tele.get("fan_pct") or 0)
        return res

    def start_maintenance_loop(self) -> None:
        if self._maint_thread and self._maint_thread.is_alive():
            return
        interval = float((self.cfg.get("maintenance") or {}).get("interval_s", 300))

        def loop() -> None:
            log.info("本地维护线程启动（每 %.0fs 检查 standby 与 GPU 温度，全部本地）", interval)
            while not self._stop_event.wait(interval):
                try:
                    self.reload_if_changed()
                    self.maintenance_once("tick")
                except Exception as exc:
                    log.exception("本地维护异常：%s", exc)

        self._maint_thread = threading.Thread(target=loop, name="compute-maint", daemon=True)
        self._maint_thread.start()


    # ---------- 对外快照 ----------
    def backend_state(self, name: str) -> Dict[str, Any]:
        b = self.cfg["backends"][name]
        ready, detail = self._probe(name)
        rt = self.runtime.get(name, {})
        idle_timeout = int(b.get("idle_timeout", 0) or 0)
        last_hit = float(rt.get("last_hit") or 0)
        inflight = int(self.inflight.get(name, 0))
        if not b.get("enabled", True):
            status = "disabled"
        elif name in self.busy:
            status = "busy"
        elif ready:
            status = "running"
        elif self.lifecycle(name) == LC_STARTING:
            # 端口还没监听，但确实在冷启（可能正在搬 19.4G 权重）：
            # 这时报 "starting" 而不是 "stopped"，面板和外部控制器才不会误判。
            status = "starting"
        else:
            status = "stopped"
        idle_for = now() - last_hit if last_hit else 0
        remaining = None
        if ready and idle_timeout > 0:
            remaining = max(0, int(idle_timeout - idle_for))
        pids = listening_pids(int(b["port"])) if ready else []
        return {
            "name": name,
            "label": b.get("label", name),
            "description": b.get("description", ""),
            "port": b.get("port"),
            "pids": pids,
            "enabled": bool(b.get("enabled", True)),
            "ready": ready,
            "status": status,
            "detail": detail,
            "need_gb": float(b.get("need_gb", 0) or 0),
            "idle_timeout": idle_timeout,
            "last_hit": last_hit,
            "last_hit_iso": iso(last_hit),
            "last_hit_time": hhmmss(last_hit),
            "idle_for_s": int(idle_for),
            "idle_remaining_s": remaining,
            "inflight": inflight,
            "last_start": iso(rt.get("last_start")),
            "last_stop": iso(rt.get("last_stop")),
            "last_release": iso(rt.get("last_release")),
            "last_action": rt.get("last_action", ""),
            "last_error": rt.get("last_error", ""),
            "release_mode": b.get("release_mode", "stop"),
            "kind": b.get("kind", ""),
            "lifecycle": self.lifecycle(name),
            "wake_epoch": int(self.runtime.get(name, {}).get("wake_epoch") or 0),
        }

    def state(self, include_standby: bool = True) -> Dict[str, Any]:
        self.reload_if_changed()
        g = self.gpu()
        r = ram_info()
        sb = self.standby() if include_standby else -1
        return {
            "ok": True,
            "ts": iso(now()),
            "epoch": now(),
            "manager": {
                "pid": os.getpid(),
                "uptime_s": int(now() - self.started_at),
                "started_at": iso(self.started_at),
                "mode": self.cfg.get("mode", "auto"),
                "config_path": self.config_path,
                "log_path": LOG_PATH,
                "panel_url": f"http://127.0.0.1:{PANEL_PORT}/",
            },
            "gpu": g,
            "ram": {
                **r,
                "standby_mb": int(sb / 1024 / 1024) if sb >= 0 else None,
                "standby_gb": round(sb / 1024**3, 2) if sb >= 0 else None,
            },
            "backends": {name: self.backend_state(name) for name in self.cfg["backends"]},
            "scheduler": self.job_state(),
            "config": self.cfg,
        }

    # ---------- 一键腾显存 ----------
    def free_vram(self, force: bool = False) -> Dict[str, Any]:
        before = {"gpu": self.gpu(fresh=True), "ram": ram_info(), "standby_gb": self._gb(self.standby(fresh=True))}
        steps: List[Dict[str, Any]] = []
        for name in ("strata", "ollama"):
            try:
                steps.append(self.release(name, reason="free-vram", purge=False, force=force))
            except Exception as exc:
                steps.append({"ok": False, "backend": name, "message": str(exc)})
        islc = self.islc_purge(reason="free-vram")
        after = {"gpu": self.gpu(fresh=True), "ram": ram_info(), "standby_gb": self._gb(self.standby(fresh=True))}
        freed = 0
        if before["gpu"].get("ok") and after["gpu"].get("ok"):
            freed = max(0, before["gpu"]["used_mb"] - after["gpu"]["used_mb"])
        return {"ok": True, "before": before, "after": after,
                "freed_mb": freed, "freed_gb": round(freed / 1024, 2),
                "steps": steps, "islc": islc,
                "message": f"已释放 {freed/1024:.1f}GB 显存；standby "
                           f"{before['standby_gb']}GB -> {after['standby_gb']}GB"}

    @staticmethod
    def _gb(n: int) -> Optional[float]:
        return round(n / 1024**3, 2) if n >= 0 else None

    # ---------- ensure ----------
    def ensure(self, name: str, need_gb: Optional[float] = None,
               timeout: Optional[int] = None) -> Dict[str, Any]:
        """请求到达前调用：没起就拉起并等就绪。短租约只覆盖启动过程。"""
        self._check_name(name)
        self._check_maintenance(f"ensure:{name}")
        if name == "strata" and os.path.exists(os.path.expanduser("~/.qqbot-strata-paused")):
            raise BackendDisabled("Strata 已手动暂停，请在 QQBot 浮窗恢复按需唤醒")
        b = self.cfg["backends"][name]
        with self.cv:
            # 等别的操作（启动/释放）结束
            while name in self.busy:
                self.cv.wait(0.5)
            self.inflight[name] = self.inflight.get(name, 0) + 1
            self.runtime[name]["last_hit"] = now()
            self.runtime[name]["last_action"] = "ensure"
        try:
            if not b.get("enabled", True):
                raise BackendDisabled(f"{name} 已停用")
            if self._probe(name, fresh=True)[0]:
                return {"ok": True, "backend": name, "message": "已在运行",
                        "already": True, "gpu": self.gpu()}
            self._guard(name, float(need_gb if need_gb is not None else b.get("need_gb", 0) or 0))
            res = self.start(name, timeout=timeout)
            return res
        finally:
            with self.cv:
                self.inflight[name] = max(0, self.inflight.get(name, 1) - 1)
                self.runtime[name]["last_hit"] = now()
                self.cv.notify_all()
                self.save_state()


# ---------------------------------------------------------------------------
# 命令行
# ---------------------------------------------------------------------------
def _print_human(state: Dict[str, Any]) -> None:
    g = state["gpu"]
    if g.get("ok"):
        print(f"GPU   {g['name']}  {g['used_gb']:.1f}/{g['total_gb']:.1f} GB used"
              f"  free {g['free_gb']:.1f} GB  util {g['util']}%")
    else:
        print(f"GPU   不可用：{g.get('error')}")
    r = state["ram"]
    print(f"RAM   {r['used_mb']/1024:.1f}/{r['total_mb']/1024:.1f} GB used"
          f"  avail {r['avail_mb']/1024:.1f} GB  standby {r.get('standby_gb')} GB")
    print(f"模式  {state['manager']['mode']}   panel {state['manager']['panel_url']}")
    print()
    print(f"{'后端':<10} {'状态':<9} {'端口':<6} {'在途':<5} {'最后使用':<10} {'闲置回收':<8} 错误")
    for name, b in state["backends"].items():
        idle = f"{b['idle_timeout']}s" if b["idle_timeout"] else "不回收"
        # state 文件里 last_error 可能是 None（旧版本写空值），这里统一兜底，
        # 否则一个空字段就能让整张 status 表崩掉（2026-12-06 实际踩到）。
        err = (b.get("last_error") or "")[:40]
        print(f"{name:<10} {b['status']:<9} {str(b['port']):<6} {b['inflight']:<5} "
              f"{b['last_hit_time']:<10} {idle:<8} {err}")


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="算力管理器")
    sub = ap.add_subparsers(dest="cmd")

    p = sub.add_parser("status", help="看状态")
    p.add_argument("--json", action="store_true")

    p = sub.add_parser("ensure", help="确保后端就绪（按需拉起）")
    p.add_argument("name")
    p.add_argument("--need-gb", type=float, default=None)
    p.add_argument("--timeout", type=int, default=None)

    for cmd in ("start", "stop", "release"):
        p = sub.add_parser(cmd, help=f"{cmd} 后端")
        p.add_argument("name")
        p.add_argument("--force", action="store_true")

    p = sub.add_parser("gc", help="跑一轮闲置检查")
    p = sub.add_parser("free-vram", help="腾显存给图像/视频")
    p.add_argument("--force", action="store_true", help="有在途请求也强停（面板一键腾显存用）")
    p = sub.add_parser("islc", help="尝试清 standby list")
    p = sub.add_parser("lease", help="占住后端 N 秒，防止被回收")
    p.add_argument("name")
    p.add_argument("seconds", type=int, nargs="?", default=300)

    p = sub.add_parser("plan", help="算一次图像/视频能不能跑的账（不动进程）")
    p.add_argument("kind", choices=["image", "video"])
    p.add_argument("--mode", default=None, help="auto/exclusive/coexist")
    p.add_argument("--backend", default="comfyui")

    p = sub.add_parser("mode", help="手动切调度状态（llm_priority / image_video_priority）")
    p.add_argument("mode")
    p.add_argument("--reason", default="cli")

    p = sub.add_parser("job-acquire", help="图像/视频开跑前抢 GPU")
    p.add_argument("kind", choices=["image", "video"])
    p.add_argument("--mode", default=None, help="auto/exclusive/coexist")
    p.add_argument("--backend", default="comfyui")
    p.add_argument("--ttl", type=int, default=None)

    p = sub.add_parser("job-release", help="任务结束还 GPU（凭证 token）")
    p.add_argument("token")
    p.add_argument("--keep-model", action="store_true", help="不卸模型，只还状态")

    args = ap.parse_args(argv)
    if not args.cmd:
        ap.print_help()
        return 0

    m = ComputeManager()
    try:
        if args.cmd == "status":
            st = m.state()
            if args.json:
                print(json.dumps(st, ensure_ascii=False, indent=2))
            else:
                _print_human(st)
            return 0
        if args.cmd == "ensure":
            print(json.dumps(m.ensure(args.name, need_gb=args.need_gb, timeout=args.timeout),
                             ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "start":
            print(json.dumps(m.start(args.name, timeout=None), ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "stop":
            print(json.dumps(m.stop(args.name, force=args.force), ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "release":
            print(json.dumps(m.release(args.name, reason="cli", force=args.force),
                             ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "gc":
            print(json.dumps(m.gc_once(), ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "free-vram":
            print(json.dumps(m.free_vram(force=args.force), ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "islc":
            print(json.dumps(m.islc_purge(reason="cli"), ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "lease":
            token = m.acquire(args.name)
            print(f"lease {token} on {args.name} for {args.seconds}s；Ctrl+C 或时间到自动释放")
            try:
                time.sleep(max(1, args.seconds))
            except KeyboardInterrupt:
                pass
            finally:
                print(json.dumps(m.release_lease(token), ensure_ascii=False))
            return 0
        if args.cmd == "plan":
            print(json.dumps(m.plan_job(args.kind, backend=args.backend, mode=args.mode),
                             ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "mode":
            print(json.dumps(m.set_mode(args.mode, reason=args.reason),
                             ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "job-acquire":
            print(json.dumps(m.acquire_job(args.kind, backend=args.backend,
                                           ttl_s=args.ttl, mode=args.mode),
                             ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "job-release":
            print(json.dumps(m.release_job(args.token, reason="cli",
                                           unload=not args.keep_model),
                             ensure_ascii=False, indent=2))
            return 0
    except ComputeError as exc:
        print(json.dumps({"ok": False, "error": exc.code, "message": str(exc)},
                         ensure_ascii=False, indent=2))
        return 2
    except Exception as exc:
        print(json.dumps({"ok": False, "error": type(exc).__name__, "message": str(exc)},
                         ensure_ascii=False, indent=2))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
