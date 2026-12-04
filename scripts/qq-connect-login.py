#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""qq-connect-login.py — 打开机器人的新控制台（connect.qq.com/open-platform）并等待登录

背景（2026-12-03）：旧控制台 https://q.qq.com/qqbot/dashboard/ 已经全部 302 回首页，
脚本里"找机器人列表"的逻辑永远失败（rc=20）。机器人管理迁到了 connect.qq.com 的
「AI 开发者管理平台」，而且这个域要单独登录一次。

这个脚本只做两件事：
  1. 用专用 profile 打开新控制台，若未登录就点「立即登录」（扫码由本人完成，无法代劳）；
  2. 登录成功后把控制台结构和截图 dump 到 logs，供下一步自动改 IP 白名单用。

用法：python scripts/qq-connect-login.py [--wait 600]
"""
from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

BASE = Path(os.environ.get("QQBOT_REPO_ROOT") or Path(__file__).resolve().parent.parent)
PROFILE = BASE / "data" / "edge-profile"
LOGS = BASE / "logs"
SHOTS = LOGS / "qq-connect-shots"
HOME = "https://connect.qq.com/open-platform/home"


def log(tag: str, msg: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} [{tag}] {msg}"
    print(line, flush=True)
    try:
        LOGS.mkdir(parents=True, exist_ok=True)
        with open(LOGS / "qq-connect.log", "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def shot(page, tag: str) -> str:
    SHOTS.mkdir(parents=True, exist_ok=True)
    p = SHOTS / f"{time.strftime('%Y%m%d-%H%M%S')}-{tag}.png"
    try:
        page.screenshot(path=str(p))
    except Exception:
        pass
    return str(p)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wait", type=int, default=600)
    a = ap.parse_args()

    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(PROFILE), channel="msedge", headless=False,
            viewport={"width": 1440, "height": 900}, locale="zh-CN", timezone_id="Asia/Shanghai",
            args=["--disable-blink-features=AutomationControlled", "--no-first-run", "--start-maximized"],
        )
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.set_default_timeout(15000)
        try:
            page.goto(HOME, wait_until="domcontentloaded", timeout=45000)
            page.wait_for_timeout(3000)
            body = page.inner_text("body")
            if "请先登录" in body or "登录后即可" in body:
                log("login", "未登录，点击「立即登录」——请用手机 QQ 扫码（只需这一次）")
                try:
                    page.locator("text=立即登录").first.click(timeout=6000)
                except Exception as e:
                    log("login", f"点登录失败: {e}")
                page.wait_for_timeout(4000)
                try:
                    page.evaluate("window.focus()")
                except Exception:
                    pass
                shot(page, "need-scan")
                deadline = time.time() + a.wait
                nxt = time.time() + 20
                while time.time() < deadline:
                    try:
                        if len(ctx.pages) > 1:
                            page = ctx.pages[-1]
                        txt = page.inner_text("body")
                        if "请先登录" not in txt and "登录后即可" not in txt and "扫码" not in txt:
                            log("login", f"LOGIN_OK url={page.url}")
                            break
                    except Exception:
                        pass
                    if time.time() >= nxt:
                        shot(page, "wait")
                        log("login", f"等待扫码… 还剩 {int(deadline - time.time())}s")
                        nxt = time.time() + 25
                    page.wait_for_timeout(1500)
                else:
                    log("login", "等待超时，未登录")
                    return 10
            else:
                log("login", "已经是登录状态")

            # 登录后：把控制台结构摸出来（下一步据此自动改 IP 白名单）
            try:
                pages = [x.url for x in ctx.pages]
                log("page", "当前标签页: " + json.dumps(pages, ensure_ascii=False))
                page.goto("https://connect.qq.com/open-platform/home", wait_until="domcontentloaded", timeout=40000)
                page.wait_for_timeout(5000)
                txt = page.inner_text("body")
                log("page", f"url={page.url}")
                log("page", "TEXT=" + txt[:600].replace("\n", " | "))
                hrefs = page.eval_on_selector_all("a", "els => els.map(e => (e.getAttribute('href')||'') + ' :: ' + (e.innerText||'').trim().slice(0,24))")
                seen, uniq = set(), []
                for h in hrefs:
                    if h and h not in seen:
                        seen.add(h)
                        uniq.append(h)
                log("page", "LINKS=" + json.dumps(uniq[:30], ensure_ascii=False))
                log("shot", shot(page, "console"))
            except Exception as e:
                log("page", f"dump 控制台失败: {e}")
            return 0
        finally:
            try:
                ctx.close()
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
