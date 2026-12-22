# -*- coding: utf-8 -*-
"""qq-login-qr.py — 无人值守扫码登录：headless 打开 q.qq.com，截二维码图，等扫码，成功后跑白名单。
用法: python qq-login-qr.py [--wait 300] [--shot-dir <仓库根>/logs/qq-whitelist-shots]
输出: 二维码截图路径(最后一行 "QR <path>")，扫码成功 "LOGIN ok"，超时 "LOGIN timeout"
"""
from __future__ import annotations
import argparse, sys, time
from pathlib import Path
from datetime import datetime
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

PROFILE = Path(str(REPO / "data" / "edge-profile"))
URL = "https://q.qq.com/#/"

def shot_dir_default() -> Path:
    return Path(str(REPO / "logs" / "qq-whitelist-shots"))

def now_tag() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")

def logged_in(page) -> bool:
    try:
        html = page.content()
    except Exception:
        return False
    marks = ["我的机器人", "开发设置", "服务器 IP 白名单", "机器人管理"]
    hits = sum(1 for m in marks if m in html)
    # 登录卡特征
    not_login = ("QQ登录" in html) or ("扫码登录" in html) or ("密码登录" in html)
    return hits >= 2 and not (not_login and hits < 3)

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wait", type=int, default=300)
    ap.add_argument("--shot-dir", default=str(shot_dir_default()))
    a = ap.parse_args()
    sd = Path(a.shot_dir); sd.mkdir(parents=True, exist_ok=True)

    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE), headless=True, channel="msedge",
            viewport={"width": 1440, "height": 900}, args=["--disable-blink-features=AutomationControlled"],
        )
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(URL, wait_until="domcontentloaded", timeout=60000)
        try:
            page.wait_for_selector("text=QQ登录", timeout=20000)
        except Exception:
            pass
        time.sleep(1.5)
        qr = sd / f"{now_tag()}-qr.png"
        page.screenshot(path=str(qr), full_page=False)
        print(f"QR {qr}", flush=True)

        deadline = time.time() + a.wait
        ok = False
        while time.time() < deadline:
            if logged_in(page):
                ok = True; break
            time.sleep(5)
        if not ok:
            print("LOGIN timeout", flush=True)
            ctx.close(); return 10
        print("LOGIN ok", flush=True)
        final = sd / f"{now_tag()}-logged-in.png"
        try: page.screenshot(path=str(final), full_page=False)
        except Exception: pass
        ctx.close()
        return 0

if __name__ == "__main__":
    sys.exit(main())
