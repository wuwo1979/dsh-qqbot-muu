#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""qq-ip-sync.py — 机器人 IP 白名单自愈（流程化，不再人工扫码/点控制台）

背景（2026-12-03）：
  · 家用宽带重播后出口 IP 变了（113.200.174.4 -> .15），机器人开始报
    「接口访问源IP不在白名单」，DSH 里那套 `qq-whitelist.py --headless`
    还在用旧控制台地址（/qqbot/dashboard/ 已 302 回首页），永远 rc=20。
  · 现在改成「先探针、再开浏览器」：gateway 能调通就什么都不做（秒级）；
    调不通才打开新控制台（q.qq.com/qqbot/dashboard/manage/<appId>?sec=dev-settings），
    把当前 IPv4 加进白名单，最后再用 gateway 复核。

子命令：
  --print-ip   只打印当前 IPv4（给 bootstrap 的漂移检测用）
  --sync       完整自愈（默认行为）
  --check      只探 gateway，通=0 不通=3

退出码：0 正常 / 3 需要人工（控制台要登录）/ 4 浏览器或控制台失败 / 5 无 IPv4
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

BASE = Path(os.environ.get("QQBOT_REPO_ROOT") or Path(__file__).resolve().parent.parent)
LOGS = BASE / "logs"
NET = BASE / "data" / "net"
PROFILE = BASE / "data" / "edge-profile"
LOCK = BASE / "data" / "whitelist-run.lock"
APPLIED = NET / "whitelist-applied.txt"
SETTINGS = BASE / "data" / "harness" / "qqbot-settings" / "desktop" / "im-qqbot.json"
IP_APIS = ["http://ipv4.icanhazip.com", "http://ip.3322.net", "https://ipv4.ip.sb/ip"]


def log(tag: str, msg: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} [{tag}] {msg}"
    print(line, flush=True)
    try:
        LOGS.mkdir(parents=True, exist_ok=True)
        with open(LOGS / "qq-ip-sync.log", "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def creds() -> tuple[str, str]:
    try:
        raw = json.loads(SETTINGS.read_text("utf-8"))
    except Exception:
        return "", ""
    found: dict = {}

    def walk(o):
        if isinstance(o, dict):
            if "appId" in o and "appSecret" in o:
                found.update(o)
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)

    walk(raw)
    return str(found.get("appId") or ""), str(found.get("appSecret") or "")


def current_ipv4() -> str:
    import requests
    for u in IP_APIS:
        try:
            t = requests.get(u, timeout=8).text.strip().splitlines()[0].strip()
            if t.count(".") == 3 and all(x.isdigit() for x in t.split(".")):
                return t
        except Exception:
            continue
    return ""


def token_of(app_id: str, secret: str) -> str:
    import requests
    r = requests.post("https://bots.qq.com/app/getAppAccessToken",
                      json={"appId": app_id, "clientSecret": secret}, timeout=15)
    try:
        return str(r.json().get("access_token") or "")
    except Exception:
        return ""


def gateway_ok(app_id: str, token: str) -> tuple[bool, str]:
    """真正的判据：能调通 /gateway 就说明源 IP 已放行（401 只是 header 写法问题）"""
    import requests
    h = {"Authorization": "QQBot " + token, "X-Union-Appid": app_id}
    try:
        r = requests.get("https://api.sgroup.qq.com/gateway", headers=h, timeout=15)
        if r.status_code == 200:
            return True, "200"
        if "白名单" in r.text or r.status_code == 401 and "源IP" in r.text:
            return False, f"{r.status_code} {r.text[:120]}"
        return False, f"{r.status_code} {r.text[:120]}"
    except Exception as e:
        return False, f"ERR {e}"


def kill_stale_edge() -> None:
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | "
          "Where-Object { $_.CommandLine -like '*edge-profile*' } | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True)


def acquire_lock() -> bool:
    try:
        LOCK.parent.mkdir(parents=True, exist_ok=True)
        if LOCK.exists():
            try:
                info = json.loads(LOCK.read_text("utf-8"))
            except Exception:
                info = {}
            pid = int(info.get("pid") or 0)
            if pid and pid != os.getpid():
                try:
                    os.kill(pid, 0)
                    log("lock", f"已有白名单任务在跑（PID {pid}），本次退出")
                    return False
                except OSError:
                    pass
        LOCK.write_text(json.dumps({"pid": os.getpid(), "at": time.time()}), "utf-8")
        return True
    except Exception:
        return True


def release_lock() -> None:
    try:
        info = json.loads(LOCK.read_text("utf-8"))
        if int(info.get("pid") or 0) == os.getpid():
            LOCK.unlink()
    except Exception:
        pass


def add_ip_via_console(app_id: str, ip: str, timeout_manual: int = 180) -> tuple[bool, str]:
    """打开控制台把 IP 加进白名单。返回 (成功, 说明)"""
    # 2026-12-04：playwright 不是插件的必装依赖。别的用户机器上没装时，旧代码
    # 会抛 ModuleNotFoundError → rc 非 0 → 插件每隔一段时间重试一次自愈，
    # 日志里只有一堆 traceback。这里直接给可执行的手工方案（IP 已经算好了）。
    try:
        from playwright.sync_api import sync_playwright
    except Exception:
        return (False,
                "未安装 playwright（pip install playwright && playwright install msedge），"
                "白名单自愈不可用；请手动把 %s 加入后台白名单："
                "https://q.qq.com/qqbot/dashboard/manage/%s?sec=dev-settings" % (ip, app_id))

    url = f"https://q.qq.com/qqbot/dashboard/manage/{app_id}?sec=dev-settings"
    for attempt, headless in enumerate((True, False)):
        kill_stale_edge()
        time.sleep(4)
        ctx = None
        try:
            with sync_playwright() as p:
                ctx = p.chromium.launch_persistent_context(
                    str(PROFILE), channel="msedge", headless=headless,
                    viewport={"width": 1440, "height": 900}, locale="zh-CN", timezone_id="Asia/Shanghai",
                    args=["--disable-blink-features=AutomationControlled", "--no-first-run"],
                )
                pg = ctx.pages[0] if ctx.pages else ctx.new_page()
                pg.goto(url, wait_until="domcontentloaded", timeout=45000)
                time.sleep(6 if headless else 9)
                body = pg.inner_text("body")
                if "我的机器人" not in body and "开发设置" not in body:
                    if headless:
                        log("console", "未登录（headless），改用有窗口模式再试一次")
                        ctx.close()
                        continue
                    log("console", f"仍未登录，需要人工在窗口里点一次头像授权（最多等 {timeout_manual}s）")
                    try:
                        pg.locator("text=QQ登录").first.click(timeout=5000)
                    except Exception:
                        pass
                    deadline = time.time() + timeout_manual
                    while time.time() < deadline:
                        time.sleep(4)
                        try:
                            if "我的机器人" in pg.inner_text("body") or "开发设置" in pg.inner_text("body"):
                                break
                        except Exception:
                            pass
                    else:
                        ctx.close()
                        return False, "需要人工登录控制台"
                    pg.goto(url, wait_until="domcontentloaded", timeout=45000)
                    time.sleep(7)
                # 已经在白名单里就不用重复添加
                if ip in pg.inner_text("body"):
                    log("console", f"{ip} 已在白名单中")
                    ctx.close()
                    return True, "already"
                pg.locator("text=添加 IP").first.click(timeout=8000)
                time.sleep(2)
                pg.locator("input[placeholder='请输入 IPv4']").first.fill(ip)
                time.sleep(1)
                btns = pg.locator("button", has_text="添加")
                clicked = False
                for i in range(btns.count() - 1, -1, -1):
                    try:
                        b = btns.nth(i)
                        if b.is_visible():
                            b.click(timeout=4000)
                            clicked = True
                            break
                    except Exception:
                        continue
                if not clicked:
                    ctx.close()
                    return False, "找不到「添加」按钮"
                time.sleep(5)
                body = pg.inner_text("body")
                ok = ip in body
                try:
                    pg.screenshot(path=str(LOGS / f"ip-sync-{time.strftime('%H%M%S')}.png"))
                except Exception:
                    pass
                ctx.close()
                return ok, "added" if ok else "提交后未在页面看到该 IP"
        except Exception as e:
            try:
                ctx and ctx.close()
            except Exception:
                pass
            log("console", f"第 {attempt + 1} 次失败: {str(e)[:140]}")
    return False, "浏览器两次都失败"


def write_applied(ip: str) -> None:
    try:
        NET.mkdir(parents=True, exist_ok=True)
        APPLIED.write_text(ip + "\n", "utf-8")
    except Exception:
        pass


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--print-ip", action="store_true")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--sync", action="store_true")
    ap.add_argument("--manual-wait", type=int, default=180)
    a = ap.parse_args()

    ip = current_ipv4()
    if a.print_ip:
        print(ip)
        return 0 if ip else 5
    if not ip:
        log("ip", "取不到 IPv4（网络异常）")
        return 5

    app_id, secret = creds()
    if not app_id or not secret:
        log("cred", "读不到 appId/appSecret，跳过")
        return 4

    if not acquire_lock():
        return 0
    try:
        token = token_of(app_id, secret)
        if not token:
            log("token", "getAppAccessToken 失败（凭据或网络问题）")
            return 4
        ok, detail = gateway_ok(app_id, token)
        log("probe", f"ip={ip} gateway={'OK' if ok else 'FAIL'} {detail}")
        if ok:
            write_applied(ip)
            return 0
        if a.check:
            return 3
        log("sync", f"{ip} 不在白名单 -> 打开控制台添加")
        done, why = add_ip_via_console(app_id, ip, a.manual_wait)
        log("console", f"{'成功' if done else '失败'}：{why}")
        if not done:
            return 3 if "人工" in why else 4
        token = token_of(app_id, secret)
        ok2, detail2 = gateway_ok(app_id, token)
        log("verify", f"gateway={'OK' if ok2 else 'FAIL'} {detail2}")
        if ok2:
            write_applied(ip)
            return 0
        return 4
    finally:
        release_lock()


if __name__ == "__main__":
    sys.exit(main())
