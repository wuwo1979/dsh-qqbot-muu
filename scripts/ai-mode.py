#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本地算力总开关（ai-mode）

用法：
    ai-mode status          看当前模式 + 三个后端健康
    ai-mode auto            按需加载 + 闲置释放（默认；日常 /llm 走 ollama）
    ai-mode hybrid          常驻 35B，默认仍走 ollama（省显存给视觉/TTS）
    ai-mode local           常驻 35B，/llm 默认走 Strata 大模型（失败自动回退）
    ai-mode lite            关掉 Strata，全部走 ollama（最省电、最省显存）
    ai-mode restart         只重启 localai 服务

它改三处：
    1) F:\\qqbot\\services\\localai\\start_localai.bat 里的 LOCALAI_DEFAULT_BACKEND
    2) DSH 配置 cordis.patch.yml 里 im-qqbot 的换档摘要端点（rotateSummary*）
    3) Strata 进程 / localai 进程的启停
    4) 算力管理器（services\\compute）的模式与按需启停
状态写到 F:\\qqbot\\.ai-mode.json
"""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.request

ROOT = str(Path(__file__).resolve().parent.parent)  # 2026-12-19: 从脚本位置推仓库根，换盘也不会断
BAT = os.path.join(ROOT, "services", "localai", "start_localai.bat")
STRATA_BAT = os.path.join(ROOT, "services", "strata", "start_strata.bat")
STATE = os.path.join(ROOT, ".ai-mode.json")
CFG = os.path.join(
    os.environ.get("APPDATA", ""), "dsh-desktop", "harness", "profiles", "web",
    "cordis.patch.yml",
)

STRATA_URL = "http://127.0.0.1:8080/v1"
STRATA_MODEL = "qwen3.6-35b-a3b-ud-q4_k_xl"
OLLAMA_URL = "http://127.0.0.1:11434"

COMPUTE_DIR = os.path.join(ROOT, "services", "compute")
COMPUTE_PANEL = "http://127.0.0.1:8199"
COMPUTE_VBS = os.path.join(COMPUTE_DIR, "start_hidden.vbs")
# 2026-12-19: interpreter is discovered, not pinned to the author's Anaconda env
def _pick_python(want_window: bool = False) -> str:
    """本进程解释器 → .venv-draw → PATH。want_window 时优先 pythonw。"""
    import sys as _s, os as _o
    name = "pythonw.exe" if want_window else "python.exe"
    here = _o.path.dirname(_o.path.dirname(_o.path.abspath(__file__)))
    for cand in (
        _o.path.join(here, ".venv-draw", "Scripts", name),
        _o.path.join(here, ".venv-draw", "bin", "python"),
    ):
        if _o.path.isfile(cand):
            return cand
    if want_window and _s.executable:
        pw = _o.path.join(_o.path.dirname(_s.executable), "pythonw.exe")
        if _o.path.isfile(pw):
            return pw
    return _s.executable or "python"

PYTHONW = _pick_python(want_window=True)

CREATE_NO_WINDOW = 0x08000000


# ---------- 探测 ----------
def http_ok(url: str, timeout: float = 3.0) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return 200 <= r.status < 300
    except Exception:
        return False


def strata_running() -> bool:
    return http_ok(STRATA_URL + "/models", 4.0)


def ollama_running() -> bool:
    return http_ok(OLLAMA_URL + "/api/tags", 2.0)


def localai_running() -> bool:
    return http_ok("http://127.0.0.1:8188/health", 4.0)


# ---------- 算力管理器（services/compute） ----------
def compute_http(path: str, method: str = "GET", body=None, timeout: float = 5.0):
    """返回 (ok, data)。HTTP 4xx/5xx 也尽量把 JSON 错误读出来。"""
    import urllib.error

    url = COMPUTE_PANEL + path
    data = None
    headers = {"User-Agent": "ai-mode/1.1"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read(2 * 1024 * 1024)
            try:
                return True, json.loads(raw.decode("utf-8", "replace"))
            except Exception:
                return True, {"raw": raw.decode("utf-8", "replace")}
    except urllib.error.HTTPError as exc:
        try:
            payload = json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:
            payload = {"ok": False, "message": f"HTTP {exc.code}"}
        return False, payload
    except Exception as exc:
        return False, {"ok": False, "message": f"{type(exc).__name__}: {exc}"}


def compute_running() -> bool:
    return http_ok(COMPUTE_PANEL + "/api/healthz", 3.0)


def start_compute() -> bool:
    """确保 8199 面板/管理器在跑；已在跑就直接复用。"""
    if compute_running():
        return True
    panel = os.path.join(COMPUTE_DIR, "panel.py")
    if not os.path.exists(panel):
        print(f"  警告：找不到算力管理器 {panel}")
        return False
    print("启动算力管理器(8199) …")
    try:
        if os.path.exists(COMPUTE_VBS):
            wscript = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                                   "System32", "wscript.exe")
            subprocess.Popen([wscript, COMPUTE_VBS], close_fds=True,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            subprocess.Popen([PYTHONW, panel], cwd=COMPUTE_DIR, close_fds=True,
                             creationflags=CREATE_NO_WINDOW,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as exc:
        print(f"  警告：启动算力管理器失败：{exc}")
        return False
    return wait_until(compute_running, 25, "compute panel 8199")


def set_compute_mode(mode: str) -> None:
    if compute_running():
        ok, data = compute_http("/api/config", "POST", {"mode": mode}, timeout=5)
        if not ok:
            print(f"  警告：写算力管理器模式失败：{data.get('message')}")


def compute_ensure(name: str, timeout: int = 240) -> bool:
    if not compute_running():
        return False
    print(f"  算力管理器 ensure {name}（最多 {timeout}s）…")
    ok, data = compute_http(f"/api/ensure/{name}", "POST",
                            {"timeout": timeout}, timeout=timeout + 90)
    if ok and data.get("ok"):
        print(f"  {name}: {data.get('message', 'OK')}")
        return True
    print(f"  警告：ensure {name} 失败：{data.get('message') or data}")
    return False


def compute_release(name: str, force: bool = False) -> bool:
    if not compute_running():
        return False
    suffix = "?force=1" if force else ""
    ok, data = compute_http(f"/api/backend/{name}/release{suffix}", "POST", timeout=90)
    if ok and data.get("ok"):
        print(f"  {name} 释放：{data.get('message', 'OK')}")
        return True
    print(f"  警告：释放 {name} 失败：{data.get('message') or data}")
    return False


# ---------- 进程 ----------
def taskkill(image: str) -> bool:
    r = subprocess.run(["taskkill", "/IM", image, "/F"], capture_output=True, text=True)
    return r.returncode == 0


def start_hidden(bat: str) -> None:
    if not os.path.exists(bat):
        raise SystemExit(f"找不到启动脚本：{bat}")
    subprocess.Popen(
        ["cmd", "/c", bat], cwd=os.path.dirname(bat),
        creationflags=CREATE_NO_WINDOW, close_fds=True,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def wait_until(fn, seconds: int, label: str) -> bool:
    t0 = time.time()
    while time.time() - t0 < seconds:
        if fn():
            print(f"  {label}: OK ({int(time.time() - t0)}s)")
            return True
        time.sleep(3)
    print(f"  {label}: 超时 {seconds}s")
    return False


def kill_by_port(port: int) -> None:
    out = subprocess.run(["netstat", "-ano"], capture_output=True, text=True,
                         encoding="gbk", errors="ignore").stdout
    pids = set()
    for line in out.splitlines():
        if f":{port} " in line and "LISTENING" in line:
            pids.add(line.split()[-1])
    for pid in pids:
        subprocess.run(["taskkill", "/PID", pid, "/F"], capture_output=True)


def restart_localai_clean() -> None:
    print("重启 localai(8188) …")
    kill_by_port(8188)
    time.sleep(1)
    start_hidden(BAT)
    wait_until(localai_running, 120, "localai 8188")


# ---------- 配置 ----------
def write_bat_backend(backend: str) -> None:
    s = io.open(BAT, encoding="utf-8", errors="replace").read()
    line = f"set LOCALAI_DEFAULT_BACKEND={backend}"
    if re.search(r"^set LOCALAI_DEFAULT_BACKEND=.*$", s, re.M):
        s = re.sub(r"^set LOCALAI_DEFAULT_BACKEND=.*$", line, s, flags=re.M)
    else:
        s = s.replace(
            "set LOCALAI_STRATA_MODEL=",  # 插在 strata 配置后面
            "set LOCALAI_DEFAULT_BACKEND=" + backend + "\r\nset LOCALAI_STRATA_MODEL=",
            1,
        )
    io.open(BAT, "w", encoding="utf-8", newline="").write(s)


def set_cfg(key: str, value: str) -> None:
    s = io.open(CFG, encoding="utf-8").read()
    pat = re.compile(rf"^(\s*){re.escape(key)}:.*$", re.M)
    if not pat.search(s):
        raise SystemExit(f"配置里没找到键 {key}")
    rep = lambda m: f"{m.group(1)}{key}: {value}"
    s = pat.sub(rep, s, count=1)
    io.open(CFG, "w", encoding="utf-8", newline="\n").write(s)


def set_summary(where: str) -> None:
    if where == "strata":
        set_cfg("rotateSummaryProtocol", "'openai'")
        set_cfg("rotateSummaryUrl", f"'{STRATA_URL}'")
        set_cfg("rotateSummaryModel", f"'{STRATA_MODEL}'")
        set_cfg("rotateSummaryLocalUrl", f"'{OLLAMA_URL}'")
        set_cfg("rotateSummaryLocalModel", "''")
    else:
        set_cfg("rotateSummaryProtocol", "'auto'")
        set_cfg("rotateSummaryUrl", f"'{OLLAMA_URL}'")
        set_cfg("rotateSummaryModel", "''")
        set_cfg("rotateSummaryLocalUrl", f"'{OLLAMA_URL}'")
        set_cfg("rotateSummaryLocalModel", "''")


def save_state(mode: str, backend: str, summary: str) -> None:
    io.open(STATE, "w", encoding="utf-8").write(
        json.dumps({"mode": mode, "default_llm_backend": backend,
                    "summary_backend": summary, "at": time.strftime("%F %T")},
                   ensure_ascii=False, indent=2)
    )


# ---------- 模式 ----------
def mode_auto() -> None:
    print("→ auto：按需加载 + 闲置释放（默认 /llm 走 ollama）")
    if not start_compute():
        print("  警告：算力管理器没起来；配置会写，但不会自动回收")
    set_compute_mode("auto")
    set_summary("ollama")
    write_bat_backend("ollama")
    # 不立刻停 Strata：可能还有在途请求。交给闲置回收（默认 600s）。
    restart_localai_clean()
    save_state("auto", "ollama", "ollama")


def mode_lite() -> None:
    print("→ lite：关 Strata，全部走 ollama")
    set_cfg("rotateSummaryProtocol", "'auto'")
    set_cfg("rotateSummaryUrl", f"'{OLLAMA_URL}'")
    set_cfg("rotateSummaryModel", "''")
    set_summary("ollama")
    write_bat_backend("ollama")
    if not start_compute():
        print("  警告：算力管理器没起来，只能直接杀 Strata")
    set_compute_mode("lite")
    if strata_running():
        if not (compute_running() and compute_release("strata", force=True)):
            taskkill("strata.exe")
        wait_until(lambda: not strata_running(), 30, "Strata 已停")
    restart_localai_clean()
    save_state("lite", "ollama", "ollama")


def mode_hybrid() -> None:
    print("→ hybrid：常驻 35B（摘要/重活用），日常 /llm 仍走 ollama")
    if not start_compute():
        print("  警告：算力管理器没起来，退化为直接启动 Strata")
    set_compute_mode("hybrid")
    if not strata_running():
        ok = compute_ensure("strata", 240) if compute_running() else False
        if not ok or not strata_running():
            start_hidden(STRATA_BAT)
            ok = wait_until(strata_running, 240, "Strata 8080")
        if not ok or not strata_running():
            print("  警告：Strata 没起来，摘要会自动降级到 ollama")
    set_summary("strata")
    write_bat_backend("ollama")
    restart_localai_clean()
    save_state("hybrid", "ollama", "strata")


def mode_local() -> None:
    print("→ local：常驻 35B，/llm 默认走大模型（失败自动回退 ollama）")
    if not start_compute():
        print("  警告：算力管理器没起来，退化为直接启动 Strata")
    set_compute_mode("local")
    if not strata_running():
        ok = compute_ensure("strata", 240) if compute_running() else False
        if not ok or not strata_running():
            start_hidden(STRATA_BAT)
            ok = wait_until(strata_running, 240, "Strata 8080")
        if not ok or not strata_running():
            print("  警告：Strata 没起来，/llm 会一直是回退状态")
    set_summary("strata")
    write_bat_backend("strata")
    restart_localai_clean()
    save_state("local", "strata", "strata")


def status() -> None:
    st = {}
    if os.path.exists(STATE):
        try:
            st = json.load(io.open(STATE, encoding="utf-8"))
        except Exception:
            st = {}
    print("当前模式：", st.get("mode", "未知（没跑过 ai-mode）"))
    print("  默认 /llm 后端：", st.get("default_llm_backend", "?"),
          "  换档摘要后端：", st.get("summary_backend", "?"))
    print("  上次切换：", st.get("at", "?"))
    print()
    print("健康检查：")
    print(f"  ollama 11434 : {'OK' if ollama_running() else 'DOWN'}")
    print(f"  strata 8080  : {'OK' if strata_running() else 'DOWN'}")
    print(f"  localai 8188 : {'OK' if localai_running() else 'DOWN'}")
    if strata_running():
        try:
            with urllib.request.urlopen("http://127.0.0.1:8080/v1/models", timeout=4) as r:
                j = json.load(r)
            print(f"  Strata 模型  : {j['data'][0]['id']}")
        except Exception:
            pass

    print()
    print("算力管理器：")
    ok, st = compute_http("/api/state", timeout=10)
    if not ok or not st.get("ok"):
        print(f"  8199 面板    : DOWN（{st.get('message', '未启动')}）")
        return
    m = st.get("manager", {})
    g = st.get("gpu", {})
    print(f"  8199 面板    : OK  mode={m.get('mode')}  pid={m.get('pid')}")
    if g.get("ok"):
        print(f"  显存         : {g['used_gb']:.1f}/{g['total_gb']:.1f} GB"
              f"  free {g['free_gb']:.1f} GB")
    for name, b in (st.get("backends") or {}).items():
        idle = f"{b['idle_timeout']}s" if b.get("idle_timeout") else "不回收"
        print(f"  {name:<9} {b.get('status'):<8} 在途 {b.get('inflight', 0)}"
              f"  最后使用 {b.get('last_hit_time', '-')}  闲置 {idle}")


def main() -> None:
    if not os.path.exists(CFG):
        raise SystemExit(f"找不到 DSH 配置：{CFG}")
    cmd = (sys.argv[1] if len(sys.argv) > 1 else "status").lower()
    if cmd == "status":
        status()
    elif cmd == "auto":
        mode_auto(); status()
    elif cmd == "lite":
        mode_lite(); status()
    elif cmd == "hybrid":
        mode_hybrid(); status()
    elif cmd == "local":
        mode_local(); status()
    elif cmd == "restart":
        restart_localai_clean(); status()
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
