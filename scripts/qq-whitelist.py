# -*- coding: utf-8 -*-
"""
qq-whitelist.py — 自动更新 QQ 机器人（MuUAstra）的「服务器 IP 白名单」。

流程：q.qq.com 控制台 -> 机器人 -> 管理机器人 -> MuUAstra -> 开发设置
      -> 服务器 IP 白名单：读出旧 IP -> 删掉非当前 IP -> 添加当前 IP -> 保存 -> 回读确认。

用法：
  python qq-whitelist.py                 # 自动：先 headless，元素类失败再 headful 重试一次
  python qq-whitelist.py --headless      # 只跑无窗口（watcher 用）
  python qq-whitelist.py --headful       # 只跑有窗口
  python qq-whitelist.py --login         # 打开窗口让人工扫码登录一次（最多等 10 分钟）
  python qq-whitelist.py --print-ip      # 只打印当前 IPv4（不启动浏览器）
  python qq-whitelist.py --dry-run       # 只读白名单并打印计划，不点保存
  python qq-whitelist.py --cookie-info   # 只探测 profile 里的登录 cookie（不启动浏览器）
  python qq-whitelist.py --probe         # 导出页面结构 JSON，用来校准 TEXTS / 选择器

登录态（v2，2026-11-26 改）：
  logged_in   已登录（页面有「我的机器人/开发设置」等痕迹，或 profile 里有 skey/uin 等鉴权 cookie）
  need_login  未登录，需要人工扫码一次（页面出现「QQ登录」登录卡）
  unknown     判不清（页面没加载完 / 结构变了 / 被重定向），先跑 --probe

退出码：0 成功/已最新  10 需要人工登录  20 找不到元素  30 保存后回读失败  40 网络/页面打不开
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request
from datetime import datetime
from pathlib import Path

# ---------------------------------------------------------------- 路径 / 常量
# 2026-12-01：不再写死作者本机路径 —— 默认按脚本位置推（scripts/ 的上一级就是仓库根），
# 需要时可临时用 QQBOT_REPO_ROOT 覆盖。
BASE = Path(os.environ.get("QQBOT_REPO_ROOT") or Path(__file__).resolve().parent.parent)
DATA_NET = BASE / "data" / "net"
LOG_DIR = BASE / "logs"
SHOT_DIR = LOG_DIR / "qq-whitelist-shots"
SHOT_KEEP_RUNS = 20                             # 截图只留最近 20 次运行（见 prune_shots）
LAST_IP_FILE = DATA_NET / "last-ip.txt"          # 最近一次探测到的 IP（boot-tasks 也会写）
APPLIED_IP_FILE = DATA_NET / "whitelist-applied.txt"  # 最近一次「确认已在白名单」的 IP（只有本脚本写）
PROFILE_DIR = BASE / "data" / "edge-profile"      # 专用配置目录，不碰日常 Edge
LOG_FILE = LOG_DIR / "qq-whitelist.log"

SITE = "https://q.qq.com/#/"
# 2026-11 改版：q.qq.com 落地页的「机器人」只是宣传页（只有一个「去创建或管理我的
# QQ 机器人」按钮，列表是空的），真正的后台在 /qqbot/dashboard/，机器人详情在
# /qqbot/dashboard/manage/<appid>，开发设置用 ?sec=dev-settings 直达。
MANAGER_URL = "https://q.qq.com/qqbot/dashboard/"
DEV_SEC = "?sec=dev-settings"
# 2026-12-01：q.qq.com 换了新门户（/#/apps 首页只剩宣传卡片，旧导航会点进宣传页 → no-heading）。
# 但登录后老后台 /qqbot/dashboard/manage/<appid> 仍然可用，直接开详情页最稳。
# AppID 可用环境变量覆盖（多机器人时不用改代码）。
# AppID 不再写死在源码里（那是本机账号信息，且换机器人就失效）：
#   ① 环境变量 QQBOT_APP_ID；② 本机未入库的 data/net/appid.txt；③ 留空并在使用时明确报错。
def _local_app_id() -> str:
    try:
        return (DATA_NET / "appid.txt").read_text(encoding="utf-8").strip()
    except Exception:
        return ""


APP_ID = (os.environ.get("QQBOT_APP_ID") or _local_app_id()).strip()
MANAGE_URL = f"{MANAGER_URL}manage/{APP_ID}" if APP_ID else MANAGER_URL
BOT_NAME = "MuUAstra"
CAMPUS_HINT = "stu-xdwlan"

EXIT_OK = 0
EXIT_NEED_LOGIN = 10
EXIT_NO_ELEMENT = 20
EXIT_VERIFY_FAIL = 30
EXIT_NET_FAIL = 40

# ---------------------------------------------------------------- 文本候选
# 选择器坏了就改这里：每个 key 是一个候选文本数组，按顺序尝试（先精确、再包含）。
# 文档《qq机器人IP白名单自动更新.md》里写了「第 N 行加候选」的指引。
TEXTS = {
    "nav_bot":        ["机器人", "QQ机器人", "Bot"],
    "manage_bot":     ["管理机器人", "机器人管理", "我的机器人"],
    "my_bot":         [BOT_NAME, "MuU", "MuUAstra"],
    "dev_settings":   ["开发设置", "开发配置", "开发"],
    "ip_whitelist":   ["服务器 IP 白名单", "服务器IP白名单", "IP 白名单", "IP白名单"],
    "add":            ["添加", "新增", "添加 IP", "添加IP"],
    "save":           ["保存", "提交", "确定保存"],
    "delete":         ["删除", "移除"],
    "dialog_confirm": ["确定", "确认", "保存", "添加"],
    "login_markers":  ["QQ登录", "邮箱登录", "扫码登录", "账号密码登录",
                       # 2026-12-01 改版：首页只剩一张二维码卡片，文案是「扫码」「二维码」这类，
                       # 以前一个都不命中 → 被判成已登录 → 后面找机器人列表 rc=20。
                       "扫码", "二维码", "请登录", "登录后", "QQ扫码", "手机QQ"],
    "logged_markers": ["我的机器人", "管理机器人", "开发设置", "退出登录", "个人中心",
                       # 2026-11-27 实测：登录后落地页显示的是「账号信息 / 超级管理员 / 你好，<昵称>」
                       # + 左侧「首页 机器人 游戏社区服务」导航，上面那批文案一个都不出现，
                       # 导致已登录被判成 unknown。
                       "账号信息", "超级管理员", "帮助文档"],
}

# ---------------------------------------------------------------- 登录态常量
# 2026-11-26 复盘：原来只有 'logged' / 'login' / 'unknown' 三个字面量，日志里打印
# 「登录状态判断: login」看着像「已登录」，实际意思是「需要登录」——排查时误导人。
# 这里改名成自解释的字面量，并把判定拆成「纯逻辑函数 + 多信号」，方便单测。
LOGIN_LOGGED = "logged_in"     # 已登录
LOGIN_NEED = "need_login"      # 未登录，需要人工扫码一次
LOGIN_UNKNOWN = "unknown"      # 判不清（页面没加载完 / 结构变了 / 被重定向）

# 真正代表「有登录态」的 cookie 名。
# 注意 qlogin_uid 在完全未登录时也会有（2026-11-26 实测），所以不能当登录依据。
# 2026-12-01：pt2gguin 也降级为「弱 cookie」—— 实测过期后它还在，但页面已经是二维码登录卡，
#   拿它当“已登录”会导致后面 rc=20（找不到机器人列表），必须重新扫码。
AUTH_COOKIE_NAMES = ("uin", "p_uin", "skey", "p_skey", "qm_keyst",
                     # 2026-12-01 新门户（q.qq.com/#/apps）改用 quin / qticket / b-token 鉴权，
                     #   不再写 skey/uin。缺了这三个会被误判 need_login（明明已登录）。
                     "quin", "qticket", "b-token")
WEAK_COOKIE_NAMES = ("pt2gguin", "qlogin_uid")
COOKIE_DB = PROFILE_DIR / "Default" / "Network" / "Cookies"

# 只允许这些 IPv4 前缀被当成「白名单条目」，避免把文档示例/内网地址误删
IGNORE_IP_PREFIXES = ("127.", "0.", "255.", "224.", "169.254.")
IPV4_RE = re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b")

_shot_no = 0
_run_ts = ""
_cookie_cache = None


# ---------------------------------------------------------------- 日志 / 截图
def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def log(step: str, msg: str, level: str = "INFO", shot: str | None = None) -> None:
    line = f"{_now()} [{level}] [{step}] {msg}"
    if shot:
        line += f" | shot={shot}"
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8", newline="\n") as f:
            f.write(line + "\n")
    except OSError as e:
        print(f"log write failed: {e}", file=sys.stderr)
    try:
        print(line)
    except UnicodeEncodeError:
        print(line.encode("utf-8", "replace").decode("utf-8", "replace"))


def prune_shots(keep_runs: int = SHOT_KEEP_RUNS) -> None:
    """只留最近 keep_runs 次运行的截图。

    2026-12-18 修：这个目录原来只写不删。到 12-18 已经攒了 1424 张 / 230.9MB，
    而截图只在排障时有用 —— 22 天前的白名单截图没人会看。
    按文件名里的「运行时间戳」分组（一次运行 = 一组），保证不会删掉半次运行
    的截图，也不会删掉正在跑的这次。
    """
    try:
        files = [p for p in SHOT_DIR.iterdir() if p.is_file() and p.suffix.lower() == ".png"]
    except OSError:
        return
    if len(files) <= 1:
        return
    groups: dict[str, list] = {}
    legacy: list = []          # 没有运行戳的老文件（早期 bug 留下的）
    for p in files:
        # 文件名形如 20261218-174017-01-need-login.png，运行戳 = 前两段（日期-时分秒）。
        # 2026-12-18 修：一开始只取第一段（split("-",1)[0]），结果同一天的所有运行
        # 都被并成一组 —— 一天跑 10 次只保留 1 次，粒度错了。必须取两段。
        m = re.match(r"^(\d{8}-\d{6})-", p.name)
        if m:
            groups.setdefault(m.group(1), []).append(p)
        else:
            legacy.append(p)
    # 老文件没有时间戳可排序，用文件 mtime 造一个「更早」的组，让它们排在最后、
    # 优先被清掉 —— 别让它们永久占位（那样每次清理都少留一次真运行）。
    if legacy:
        legacy.sort(key=lambda x: x.stat().st_mtime)
        groups["\x00legacy"] = legacy
    keys = sorted(groups.keys(), reverse=True)  # 时间戳前缀，倒序 = 新的在前
    dropped_files = 0
    dropped_bytes = 0
    for key in keys[keep_runs:]:
        for p in groups[key]:
            try:
                dropped_bytes += p.stat().st_size
                p.unlink()
                dropped_files += 1
            except OSError:
                pass
    if dropped_files:
        log("shot", f"清理旧截图 {dropped_files} 张 / {dropped_bytes / 1048576:.1f}MB（保留最近 {keep_runs} 次运行）", "INFO")


def take_shot(page, tag: str) -> str:
    global _shot_no, _run_ts
    _shot_no += 1
    # 2026-12-18 修：_run_ts 在主流程里赋值，但历史上有一段调用顺序颠倒，
    # 生成了 "-01-02-dashboard.png" 这种没有时间戳的名字 —— 清理时就分不了组。
    # 这里兜底：万一还是空的，现场补一个，保证文件名永远带运行戳。
    if not _run_ts:
        _run_ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    name = f"{_run_ts}-{_shot_no:02d}-{tag}.png"
    path = SHOT_DIR / name
    try:
        page.screenshot(path=str(path))
    except Exception as e:  # 截图失败不能影响主流程
        log("shot", f"截图失败 {tag}: {e}", "WARN")
        return ""
    log("shot", f"截图 {name}", "DEBUG", shot=name)
    if _shot_no == 1:  # 每次运行只扫一次目录，别每张图都扫
        prune_shots()
    return name


# ---------------------------------------------------------------- 取 IP
def _decode(b: bytes) -> str:
    # 控制台可能是 UTF-8(chcp 65001) 也可能是 GBK，先试 UTF-8 严格解码
    for enc in ("utf-8", "gbk", "latin-1"):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            continue
    return b.decode("utf-8", "replace")


def _run(cmd: list[str]) -> tuple[int, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=25)
        return p.returncode, _decode(p.stdout) + _decode(p.stderr)
    except Exception as e:
        return 1, f"{type(e).__name__}: {e}"


def parse_ipconfig(text: str) -> list[dict]:
    """把 ipconfig 文本拆成 [{name, ips:[...], default_gw:bool}]。"""
    adapters: list[dict] = []
    cur: dict | None = None
    for raw in text.splitlines():
        line = raw.rstrip()
        if re.match(r"^\S.*(?:适配器|adapter)\s", line, re.I) and line.endswith(":"):
            if cur:
                adapters.append(cur)
            cur = {"name": line.rstrip(":").strip(), "ips": [], "default_gw": False}
            continue
        if cur is None:
            continue
        m = re.search(r"IPv4\s*(?:地址|Address)[^:：]*[:：]\s*([0-9.]+)", line, re.I)
        if m:
            cur["ips"].append(m.group(1))
        if re.search(r"默认网关|Default Gateway", line, re.I) and re.search(r"[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+", line):
            cur["default_gw"] = True
    if cur:
        adapters.append(cur)
    return adapters


def _wifi_ssids() -> list[str]:
    rc, out = _run(["netsh", "wlan", "show", "interfaces"])
    if rc != 0:
        return []
    return [m.group(1).strip() for m in re.finditer(r"^\s*SSID\s*:\s*(.+)$", out, re.M)]


def _default_route_aliases() -> list[str]:
    rc, out = _run([
        "powershell", "-NoProfile", "-Command",
        "Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | "
        "Select-Object -ExpandProperty InterfaceAlias",
    ])
    if rc != 0:
        return []
    return [x.strip() for x in out.splitlines() if x.strip()]


def _usable(ip: str) -> bool:
    if ip.startswith(IGNORE_IP_PREFIXES):
        return False
    # 100.64.0.0/10 是运营商级 NAT / Tailscale 网段，不是校园网出口地址
    if ip.startswith("100."):
        try:
            if 64 <= int(ip.split(".")[1]) <= 127:
                return False
        except (IndexError, ValueError):
            return False
    return True


# QQ 开放平台校验的是「服务器出口公网 IP」，不是局域网地址。
# 2026-11-27 修复：以前直接写 ipconfig 的 10.198.99.168，加进白名单等于没加（QQ 侧永远不放行）。
PUBLIC_IP_SOURCES = (
    "https://ipinfo.io/ip",          # 首选（用户指定）
    "https://api.ipify.org",
    "https://ifconfig.me/ip",
)


def _http_text(url: str, timeout: float = 8.0) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "curl/8.5.0", "Accept": "text/plain"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace").strip()


def get_public_ip(verbose: bool = False) -> str:
    """问外网自己是哪个 IP（多源回退）。全失败返回空串。"""
    for url in PUBLIC_IP_SOURCES:
        try:
            text = _http_text(url)
        except Exception as e:
            if verbose:
                log("ip", f"公网 IP 源失败 {url}: {type(e).__name__}", "WARN")
            continue
        m = IPV4_RE.search(text)
        if m and _usable(m.group(0)):
            if verbose:
                log("ip", f"公网 IP <- {url}: {m.group(0)}")
            return m.group(0)
        if verbose:
            log("ip", f"公网 IP 源返回异常内容 {url}: {text[:60]!r}", "WARN")
    return ""


def get_lan_ip(verbose: bool = False) -> str:
    """局域网兜底：校园网优先，其次默认路由网卡，最后任一可用 IPv4。"""
    rc, out = _run(["ipconfig"])
    if rc != 0:
        raise RuntimeError(f"ipconfig 失败 rc={rc}")
    adapters = parse_ipconfig(out)
    ssids = _wifi_ssids()
    routes = _default_route_aliases()
    if verbose:
        log("ip", f"适配器: {[(a['name'], a['ips'], a['default_gw']) for a in adapters]}")
        log("ip", f"WiFi SSID: {ssids} | 默认路由网卡: {routes}")

    # 规则 1：适配器名含 stu-xdwlan
    for a in adapters:
        if CAMPUS_HINT in a["name"].lower():
            for ip in a["ips"]:
                if _usable(ip):
                    if verbose:
                        log("ip", f"命中校园网适配器名: {a['name']} -> {ip}")
                    return ip

    # 规则 2：连着校园网 SSID 时，走默认路由那张卡
    if any(CAMPUS_HINT in s.lower() for s in ssids):
        for alias in routes:
            for a in adapters:
                if a["name"].endswith(alias) or alias in a["name"]:
                    for ip in a["ips"]:
                        if _usable(ip):
                            if verbose:
                                log("ip", f"命中校园网 SSID({ssids}) + 默认路由 {alias} -> {ip}")
                            return ip

    # 规则 3：默认路由网卡
    for alias in routes:
        for a in adapters:
            if a["name"].endswith(alias) or alias in a["name"]:
                for ip in a["ips"]:
                    if _usable(ip):
                        if verbose:
                            log("ip", f"退回默认路由网卡 {a['name']} -> {ip}")
                        return ip

    # 规则 4：任一可用地址
    for a in adapters:
        for ip in a["ips"]:
            if _usable(ip):
                if verbose:
                    log("ip", f"退回首个可用地址 {a['name']} -> {ip}", "WARN")
                return ip

    raise RuntimeError("找不到可用的 IPv4 地址")


def get_current_ip(verbose: bool = False) -> str:
    """当前「服务器出口 IP」：优先公网（ipinfo.io），拿不到才退回局域网探测。

    QQ 白名单要的是公网出口 IP。局域网地址只在完全没网时兜底（会打 WARN，
    因为这种 IP 填进 QQ 后台是无效的，脚本仍会写但日志里能看出来）。
    """
    ip = get_public_ip(verbose)
    if ip:
        return ip
    ip = get_lan_ip(verbose)
    log("ip", f"公网 IP 全部来源失败，退回局域网地址 {ip}（很可能对 QQ 白名单无效）", "WARN")
    return ip


def read_last_ip() -> str:
    try:
        return LAST_IP_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def write_last_ip(ip: str) -> None:
    """记录探测到的 IP；同时写 applied 标记（供 watcher 判断「已确认生效」）。"""
    DATA_NET.mkdir(parents=True, exist_ok=True)
    for path in (LAST_IP_FILE, APPLIED_IP_FILE):
        tmp = path.with_suffix(".tmp")
        tmp.write_text(ip + "\n", encoding="utf-8")
        tmp.replace(path)


# ---------------------------------------------------------------- 纯逻辑（可单测）
def plan_update(current_ip: str, existing: list[str], prune: bool = True) -> dict:
    """幂等核心：当前 IP 已存在且没有历史残留 -> up-to-date。

    prune=True（2026-11-27 起默认）：只保留当前真实 IP，删掉其它历史 IP。
    校园网出口 IP 会变，留着旧条目既没用又容易看错，用户要求「只保留最新真实 IP」。
    想保留旧条目用 --keep-old。
    """
    clean: list[str] = []
    for ip in existing:
        if ip not in clean and _usable(ip):
            clean.append(ip)
    others = [ip for ip in clean if ip != current_ip]
    if current_ip in clean:
        if prune and others:
            # 当前 IP 已在名单里，但还留着历史 IP —— 用户要求只保留最新真实 IP
            return {"action": "cleanup", "delete": others, "add": []}
        return {"action": "up-to-date", "delete": [], "add": []}
    return {
        "action": "update",
        "delete": others if prune else [],
        "add": [current_ip],
    }


def apply_plan(existing: list[str], plan: dict) -> list[str]:
    kept = [ip for ip in existing if ip not in plan["delete"]]
    for ip in plan["add"]:
        if ip not in kept:
            kept.append(ip)
    return kept


# ---------------------------------------------------------------- 页面辅助
def _visible(loc) -> bool:
    try:
        return loc.count() > 0 and loc.first.is_visible()
    except Exception:
        return False


def find_text(page, texts: list[str], scope=None, timeout: int = 0):
    """按候选文本找可见元素：先精确匹配，再包含匹配。返回 Locator 或 None。"""
    deadline = time.time() + timeout
    while True:
        root = scope or page
        for t in texts:
            for exact in (True, False):
                try:
                    loc = root.get_by_text(t, exact=exact)
                    n = loc.count()
                except Exception:
                    continue
                for i in range(min(n, 8)):
                    cand = loc.nth(i)
                    try:
                        if cand.is_visible():
                            return cand
                    except Exception:
                        continue
        if time.time() >= deadline:
            return None
        page.wait_for_timeout(500)


def click_text(page, texts: list[str], step: str, scope=None, timeout: int = 15000) -> bool:
    loc = find_text(page, texts, scope=scope, timeout=timeout)
    if not loc:
        return False
    try:
        loc.scroll_into_view_if_needed(timeout=3000)
    except Exception:
        pass
    try:
        loc.click(timeout=8000)
    except Exception:
        try:
            loc.click(timeout=5000, force=True)
        except Exception as e:
            log(step, f"点击失败: {e}", "WARN")
            return False
    page.wait_for_timeout(600)
    return True


JS_WL_SNAPSHOT = r"""
() => {
  const ipRe = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
  const heads = ['服务器 IP 白名单','服务器IP白名单','IP 白名单','IP白名单','服务器 IP'];
  const nodes = Array.from(document.querySelectorAll('body *'));
  let head = null;
  for (const el of nodes) {
    if (el.children.length > 3) continue;
    const t = (el.innerText || '').trim();
    if (!t || t.length > 40) continue;
    if (heads.includes(t)) { head = el; break; }
  }
  if (!head) return { found: false, reason: 'no-heading' };
  let box = head;
  for (let i = 0; i < 9 && box.parentElement; i++) {
    box = box.parentElement;
    const t = box.innerText || '';
    const ips = (t.match(ipRe) || []).filter(x => !x.startsWith('127.'));
    if (ips.length > 0 && t.length < 6000) break;
    if (/添加|新增|保存/.test(t) && t.length < 2500) break;
  }
  const txt = (box.innerText || '');
  // 2026-11 改版后已有 IP 是渲染在 <input value> 里的（innerText 读不到），必须一起收
  const vals = Array.from(box.querySelectorAll('input,textarea')).map(e => e.value || '').join(' ');
  const all = txt + ' ' + vals;
  let ips = Array.from(new Set((all.match(ipRe) || [])
      .filter(x => !x.startsWith('127.') && !x.startsWith('0.') && !x.startsWith('169.254.'))));
  // 卡片头（标题 + 「添加 IP」）和输入行常常是兄弟节点，box 里读不到就退化为全页扫描：
  // 开发设置页除了白名单没有别的地方会放 IPv4，这样比按 DOM 层级猜稳。
  if (!ips.length) {
    const pageVals = Array.from(document.querySelectorAll('input,textarea')).map(e => e.value || '').join(' ');
    ips = Array.from(new Set(((pageVals + ' ' + (document.body.innerText || '')).match(ipRe) || [])
        .filter(x => !x.startsWith('127.') && !x.startsWith('0.') && !x.startsWith('169.254.'))));
  }
  return { found: true, ips, textLen: txt.length, preview: txt.slice(0, 800) };;
}
"""


def wl_snapshot(page) -> dict:
    try:
        return page.evaluate(JS_WL_SNAPSHOT)
    except Exception as e:
        log("whitelist", f"读取失败: {e}", "WARN")
        return {"found": False, "reason": str(e)}


JS_WL_BUTTON = r"""
(label) => {
  const labels = label.split('|');
  const heads = ['服务器 IP 白名单','服务器IP白名单','IP 白名单','IP白名单'];
  let head = null;
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length > 3) continue;
    const t = (el.innerText || '').trim();
    if (heads.includes(t)) { head = el; break; }
  }
  if (!head) return { ok: false, why: 'no-heading' };
  let box = head;
  for (let i = 0; i < 9 && box.parentElement; i++) {
    box = box.parentElement;
    if (/添加|新增|保存/.test(box.innerText || '')) break;
  }
  const cands = Array.from(box.querySelectorAll('button,[role=button],a,span,div'));
  for (const b of cands) {
    const t = (b.innerText || '').trim();
    if (!labels.includes(t)) continue;
    if (b.offsetParent === null) continue;
    const r = b.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
  }
  return { ok: false, why: 'no-button' };
}
"""


def wl_button_click(page, labels: list[str], step: str) -> bool:
    res = page.evaluate(JS_WL_BUTTON, "|".join(labels))
    if not res.get("ok"):
        log(step, f"白名单区域里没找到按钮 {labels} ({res.get('why')})", "WARN")
        return False
    page.mouse.click(res["x"], res["y"])
    page.wait_for_timeout(500)
    log(step, f"点击按钮 {res.get('text')}", "DEBUG")
    return True


JS_DELETE_BUTTON = r"""
(ip) => {
  // 新版页面每行是「只读 input + 行尾一个图标按钮（垃圾桶，无文字）」，
  // 所以既按文字找、也按 input.value 找，再从最近的容器里挑最小的那个按钮。
  const holders = [];
  for (const el of document.querySelectorAll('body *')) {
    if (el.children.length === 0 && (el.textContent || '').trim() === ip) holders.push(el);
  }
  for (const el of document.querySelectorAll('input')) {
    if ((el.value || '').trim() === ip) holders.push(el);
  }
  for (const el of holders) {
    let a = el;
    for (let i = 0; i < 9 && a; i++) {
      const btns = Array.from(a.querySelectorAll('button,[role=button]'))
        .filter(b => b.offsetParent !== null)
        .map(b => ({ b, r: b.getBoundingClientRect() }))
        .filter(o => o.r.width >= 8 && o.r.width <= 64 && o.r.height >= 8 && o.r.height <= 64);
      if (btns.length) {
        btns.sort((x, y) => (y.r.x - x.r.x));  // 垃圾桶在最右
        const { r } = btns[0];
        return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2,
                 text: (btns[0].b.getAttribute('aria-label') || btns[0].b.title || 'icon-btn') };
      }
      a = a.parentElement;
    }
  }
  return { ok: false };
}
"""


def add_ip_dialog(page, ip: str) -> bool:
    """点「添加 IP」之后的弹窗：只有一个 IPv4 输入框 + 取消/添加。

    2026-11 实测结构：placeholder=「请输入 IPv4」，底部按钮精确文字「添加」。
    旧代码用 [class*=dialog] 泛匹配，页面里同时有 7 个这类节点，会点错。
    """
    try:
        inp = page.locator("input[placeholder*='IPv4'], input[placeholder*='IPv4 '], input[placeholder*='IP']").last
        inp.wait_for(state="visible", timeout=8000)
        inp.fill(ip, timeout=5000)
        log("add", "弹窗已填 IPv4")
    except Exception as e:
        log("add", f"找不到 IPv4 输入框: {str(e)[:120]}", "WARN")
        return False
    for label in ("添加", "确定", "确认", "保存"):
        try:
            btn = page.get_by_role("button", name=label, exact=True)
            n = btn.count()
            for i in range(n - 1, -1, -1):
                if btn.nth(i).is_visible():
                    btn.nth(i).click(timeout=5000)
                    log("add", f"弹窗已点「{label}」")
                    return True
        except Exception:
            continue
    log("add", "弹窗里没找到确认按钮", "WARN")
    return False


def delete_ip_row(page, ip: str) -> bool:
    log("delete", f"开始删除 {ip}", "DEBUG")
    try:
        res = page.evaluate(JS_DELETE_BUTTON, ip)
    except Exception as e:
        log("delete", f"{ip} 删除按钮定位异常: {e}", "WARN")
        return False
    if not res.get("ok"):
        log("delete", f"{ip} 没找到行内删除按钮", "WARN")
        return False
    log("delete", f"{ip} 定位到行内按钮 {res.get('text')} @({res.get('x'):.0f},{res.get('y'):.0f})", "DEBUG")
    # 用鼠标坐标点，不用 JS el.click()：后者会在 evaluate 里同步触发原生 confirm()，
    # 把同步 API 的事件循环一起卡死（2026-11-27 实测，两次都是这么挂的）。
    page.mouse.click(res["x"], res["y"])
    log("delete", "已点击行内删除按钮，等待确认弹窗", "DEBUG")
    page.wait_for_timeout(600)
    # 站点用的是自己写的 DOM 弹窗（标题「删除该 IP 白名单」，按钮「取消 / 确认删除」），
    # 不是浏览器原生 confirm，也不是 ant-design 的 .ant-modal，所以按按钮文字点。
    confirmed = False
    for label in ("确认删除", "确定删除", "确认", "确定", "删除"):
        try:
            btn = page.get_by_role("button", name=label, exact=True)
            n = btn.count()
            for i in range(n - 1, -1, -1):
                if btn.nth(i).is_visible():
                    btn.nth(i).click(timeout=4000)
                    log("delete", f"{ip} 确认弹窗已点「{label}」")
                    confirmed = True
                    break
        except Exception as e:
            log("delete", f"点「{label}」失败: {str(e)[:120]}", "DEBUG")
        if confirmed:
            break
    if not confirmed:
        log("delete", f"{ip} 没等到确认弹窗（可能直接删了）", "WARN")
    page.wait_for_timeout(800)
    log("delete", f"已删除旧 IP {ip}")
    return True


def detect_login_state(body: str, url: str = "", auth_cookies=None, cookie_ok=None):
    """纯逻辑：根据页面文本 + URL + 鉴权 cookie 名判定登录态。

    返回 (state, detail)。state ∈ {logged_in, need_login, unknown}。
    这块没有 I/O，单测直接喂字符串就行（见 tests/test-qq-whitelist.py）。

    2026-12-01：QQ 开放平台改版后首页把「登录」做成一张二维码卡片，旧文案一个都不命中，
    只剩 pt2gguin 这种弱 cookie，于是被判成 logged_in，白跑一趟最后 rc=20。
    现在规则改成「**强 cookie 才算登录**；读不到 cookie 库时才回退看页面文字」。
    """
    body = body or ""
    url_l = (url or "").lower()
    auth = [c for c in (auth_cookies or []) if c]
    has_logged = any(m in body for m in TEXTS["logged_markers"])
    has_login = any(m in body for m in TEXTS["login_markers"])
    in_login_url = ("ptlogin" in url_l) or ("/login" in url_l)

    if auth and has_login:
        # cookie 还在但页面只显示登录卡：cookie 已失效（过期/被顶号），要重新扫码。
        # 必须排在 has_logged 前面：登录页页脚也有「系统公告」这类 logged marker。
        state, why = LOGIN_NEED, "有 cookie " + ",".join(auth) + " 但页面是登录卡 -> cookie 已失效"
    elif auth and has_logged:
        state, why = LOGIN_LOGGED, "页面有已登录痕迹 + cookie " + ",".join(auth)
    elif auth:
        state, why = LOGIN_LOGGED, "页面没有登录卡 + cookie " + ",".join(auth)
    elif has_login or in_login_url:
        state, why = LOGIN_NEED, "页面出现登录卡（扫码/二维码），需要人工扫码一次"
    elif cookie_ok is False and has_logged:
        # cookie 库被浏览器占用读不到，只能信页面
        state, why = LOGIN_LOGGED, "页面有已登录痕迹（cookie 库读不到，按页面判定）"
    elif has_logged:
        # 页面像后台，但没有任何强鉴权 cookie（只有 pt2gguin 之类）→ 实际已掉登录
        state, why = LOGIN_NEED, "页面像后台但只有弱 cookie（pt2gguin 不算登录），需要重新扫码"
    else:
        state, why = LOGIN_NEED, "既没有强鉴权 cookie 也没看到后台痕迹，按未登录处理"

    return state, {
        "state": state,
        "why": why,
        "summary": why,
        "has_logged_marker": has_logged,
        "has_login_marker": has_login,
        "auth_cookies": auth,
        "cookie_ok": cookie_ok,
        "url": url,
        "body_len": len(body),
    }


def _frame_text(page) -> str:
    """主文档 + 所有子 iframe 的可见文本（扫码框有时后在 iframe 里）。"""
    parts = []
    try:
        parts.append(page.evaluate("document.body ? document.body.innerText : ''") or "")
    except Exception:
        pass
    try:
        frames = list(page.frames)
    except Exception:
        frames = []
    for fr in frames:
        try:
            if fr is page.main_frame:
                continue
            parts.append(fr.evaluate("document.body ? document.body.innerText : ''") or "")
        except Exception:
            continue
    return "\n".join(x for x in parts if x)


def _cookie_rows(db_path: Path):
    """以只读方式读出 [(host_key, name), ...]；打不开就抛异常。"""
    uri = db_path.as_uri() + "?mode=ro"
    con = sqlite3.connect(uri, uri=True)
    try:
        return con.execute("SELECT host_key, name FROM cookies").fetchall()
    finally:
        con.close()


def probe_profile_cookies(profile_dir: Path | None = None, use_cache: bool = True) -> dict:
    """只读探测专用 profile 的 Cookies 数据库（不启动浏览器）。

    cookie 值是 Chromium 加密过的，这里只取「名字 + 域」，判断有没有登录态。
    返回 {ok, db, exists, size, mtime, total, qq_total, auth, error}
    """
    global _cookie_cache
    if use_cache and _cookie_cache is not None:
        return _cookie_cache

    db = (profile_dir or PROFILE_DIR) / "Default" / "Network" / "Cookies"
    info = {"ok": False, "db": str(db), "exists": db.exists(), "size": 0,
            "mtime": "", "total": 0, "qq_total": 0, "auth": [], "error": ""}
    if not db.exists():
        info["error"] = "Cookies 文件不存在（profile 还没被浏览器初始化过）"
        _cookie_cache = info
        return info
    try:
        st = db.stat()
        info["size"] = st.st_size
        info["mtime"] = datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S")
    except OSError:
        pass

    rows = None
    tmpdir = None
    try:
        tmpdir = tempfile.mkdtemp(prefix="qqwl-ck-")
        copy = Path(tmpdir) / db.name
        # Chromium 跑着的时候会锁库，shutil.copy2 可能抛 sharing violation，重试 3 次
        last = None
        for _ in range(3):
            try:
                shutil.copy2(str(db), str(copy))
                last = None
                break
            except OSError as e:
                last = e
                time.sleep(0.15)
        if last is not None:
            raise last
        # WAL 模式的库必须连 -wal/-shm 一起复制，否则读出来是空的/损坏的
        for extra in ("-wal", "-shm", "-journal"):
            src_x = db.parent / (db.name + extra)
            if src_x.exists():
                try:
                    shutil.copy2(str(src_x), str(Path(tmpdir) / (db.name + extra)))
                except OSError:
                    pass
        rows = _cookie_rows(copy)
    except Exception as e:
        info["error"] = f"{type(e).__name__}: {e}"
    finally:
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)

    if rows is None:
        # 复制这条路被锁挡住时，退回「直接以只读 URI 打开原库」
        try:
            rows = _cookie_rows(db)
            info["error"] = ""
        except Exception as e:
            if not info["error"]:
                info["error"] = f"{type(e).__name__}: {e}"

    if rows is not None:
        info["total"] = len(rows)
        auth = []
        for host, name in rows:
            if "qq.com" in (host or ""):
                info["qq_total"] += 1
            if name in AUTH_COOKIE_NAMES and "qq.com" in (host or ""):
                if name not in auth:
                    auth.append(name)
        info["auth"] = auth
        info["ok"] = True
    _cookie_cache = info
    return info


def inspect_login(page):
    """页面 + profile cookie 一起判，返回 (state, detail)。"""
    body = _frame_text(page)
    try:
        url = page.url
    except Exception:
        url = ""
    ck = probe_profile_cookies()
    state, detail = detect_login_state(body, url, ck.get("auth"), ck.get("ok"))
    detail["cookie"] = {k: ck.get(k) for k in ("ok", "total", "qq_total", "auth", "size", "mtime", "error")}
    return state, detail


def read_login_state(page) -> str:
    """兼容旧调用：只要状态字符串。"""
    state, _ = inspect_login(page)
    return state


# ---------------------------------------------------------------- 浏览器流程
def kill_stale_edge() -> int:
    """杀掉还在占用 edge-profile 的残留 Edge。

    2026-11-27 实测：脚本异常退出后，playwright 启动的 headless Edge 会变成孤儿进程
    继续锁着 profile，下一次 launch 直接 failed（exitCode=21，Target page closed），
    表现为「无论 headless 还是有窗口都起不来」。所以每次开跑前先清一遍。
    只杀 --user-data-dir 指向本脚本 profile 的进程，不碰用户日常 Edge。
    """
    ps = (
        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | "
        "Where-Object { $_.CommandLine -like '*qqbot\\data\\edge-profile*' } | "
        "Select-Object -ExpandProperty ProcessId"
    )
    rc, out = _run(["powershell", "-NoProfile", "-Command", ps])
    pids = [x.strip() for x in out.splitlines() if x.strip().isdigit()]
    killed = 0
    for pid in pids:
        rc2, _ = _run(["taskkill", "/PID", pid, "/T", "/F"])
        if rc2 == 0:
            killed += 1
    if pids:
        log("edge", f"清理残留 Edge 进程 {len(pids)} 个（成功 {killed}）", "WARN")
        time.sleep(2)
    return killed


def _attach_dialogs(page) -> None:
    """给 page 挂原生弹窗处理。

    2026-11-27 实测：点行内「删除该 IP」后页面会弹浏览器原生 confirm()，
    不接这个事件渲染进程会被阻塞，之后所有 page.wait_for_timeout 都不返回（脚本假死）。
    注意：机器人详情会开新标签页，所以每个 page（含新开的）都要挂，不能只挂首页。
    """
    def _on_dialog(d):
        try:
            log("dialog", f"原生弹窗 {d.type}: {(d.message or '')[:120]} -> 接受", "DEBUG")
            d.accept()
        except Exception as e:
            log("dialog", f"处理弹窗失败: {e}", "WARN")

    try:
        page.on("dialog", _on_dialog)
    except Exception:
        pass


def _run_lock_path() -> Path:
    return BASE / "data" / "whitelist-run.lock"


def _acquire_run_lock() -> bool:
    """单实例锁。

    2026-12-03 实测事故：人工扫码窗口开着的时候，又跑了一次 --headless，
    _open_context → kill_stale_edge 把**正在扫码的那个浏览器**当成残留杀掉，
    于是扫码白扫、cookie 被覆盖、页面又回到登录卡。
    所以这里保证同一时间只有一个进程能碰 edge-profile。
    """
    p = _run_lock_path()
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        if p.exists():
            try:
                info = json.loads(p.read_text("utf-8"))
            except Exception:
                info = {}
            pid = int(info.get("pid") or 0)
            if pid and pid != os.getpid():
                alive = False
                try:
                    os.kill(pid, 0)
                    alive = True
                except OSError:
                    alive = False
                if alive:
                    log("lock", f"另一个白名单任务正在运行（PID {pid}），本次退出，不要同时开两个", "ERROR")
                    return False
        p.write_text(json.dumps({"pid": os.getpid(), "at": time.time()}), "utf-8")
        return True
    except Exception:
        return True


def _release_run_lock() -> None:
    try:
        p = _run_lock_path()
        if p.exists():
            info = json.loads(p.read_text("utf-8"))
            if int(info.get("pid") or 0) == os.getpid():
                p.unlink()
    except Exception:
        pass


def _state_path() -> Path:
    return BASE / "data" / "edge-profile-state.json"


def _open_context(p, headless: bool, slow_mo: int = 0):
    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    if not _acquire_run_lock():
        raise RuntimeError("已有一个白名单任务在跑（正在扫码就别再开第二个），本次不启动浏览器")
    kill_stale_edge()
    ctx = p.chromium.launch_persistent_context(
        str(PROFILE_DIR),
        channel="msedge",
        headless=headless,
        slow_mo=slow_mo,
        viewport={"width": 1440, "height": 900},
        locale="zh-CN",
        timezone_id="Asia/Shanghai",
        accept_downloads=False,
        args=["--disable-blink-features=AutomationControlled", "--no-first-run"],
    )
    # profile 偶尔被别的进程覆盖（实测扫完码又被写成未登录），用独立快照兜底
    try:
        st = _state_path()
        if st.exists():
            snap = json.loads(st.read_text("utf-8"))
            cookies = snap.get("cookies") or []
            if cookies:
                ctx.add_cookies(cookies)
                log("login", f"已注入登录快照 cookie {len(cookies)} 条（{st.name}）")
    except Exception as e:
        log("login", f"注入登录快照失败（忽略）: {e}", "WARN")
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.set_default_timeout(12000)
    _attach_dialogs(page)
    ctx.on("page", lambda pg: _attach_dialogs(pg))   # 新标签页也要挂
    return ctx, page


def _goto_site(page) -> bool:
    for attempt in (1, 2):
        try:
            page.goto(SITE, wait_until="domcontentloaded", timeout=45000)
            page.wait_for_timeout(3500)
            return True
        except Exception as e:
            log("goto", f"打开 {SITE} 失败(第{attempt}次): {e}", "ERROR")
            page.wait_for_timeout(2000)
    return False


def _open_bot_manager(ctx, page):
    """走到「机器人详情 → 开发设置」页。

    2026-11 平台改版后，老流程（点导航「机器人」→「管理机器人」→ 机器人名）会停在
    宣传页，标题里就有「我的机器人」四个字，于是每一步都"点到了"却根本没进后台，
    最后在白名单那一步报 no-heading。这里改成直达后台 + 直达机器人详情。
    返回停在开发设置页的 page；失败返回 None。
    """
    # 2026-12-01：新门户下先直达 /qqbot/dashboard/manage/<appid>?sec=dev-settings，
    #   成功出现「开发设置/白名单」就直接用；不行再回退老的“点导航”流程。
    if not APP_ID:
        log("error", "没有 AppID：请设置环境变量 QQBOT_APP_ID，或把 AppID 写进 data/net/appid.txt（该目录不入库）")
        return None
    try:
        page.goto(f"{MANAGE_URL}{DEV_SEC}", wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(4500)
        txt = _frame_text(page)
        if "开发设置" in txt or any(k in txt for k in TEXTS["ip_whitelist"]):
            take_shot(page, "02-manage-direct")
            log("nav", f"直达机器人管理页: {page.url}")
            return page
        log("nav", "直达管理页没出现白名单/开发设置，回退点导航流程", "WARN")
    except Exception as e:
        log("nav", f"直达管理页失败: {e}，回退点导航流程", "WARN")

    try:
        page.goto(MANAGER_URL, wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(4000)
    except Exception as e:
        log("nav", f"打开机器人后台失败: {e}", "ERROR")
        return None
    take_shot(page, "02-dashboard")
    if "我的机器人" not in _frame_text(page) and BOT_NAME not in _frame_text(page):
        take_shot(page, "no-dashboard")
        log("nav", "后台页没加载出机器人列表", "ERROR")
        return None

    if not click_text(page, [BOT_NAME], "bot", timeout=12000):
        # 有一次重载的机会（首屏偶发只渲染骨架）
        page.wait_for_timeout(3000)
        take_shot(page, "bot-retry")
        if not click_text(page, [BOT_NAME], "bot", timeout=8000):
            take_shot(page, "no-bot")
            log("bot", f"后台里找不到机器人 {BOT_NAME}", "ERROR")
            return None
    page.wait_for_timeout(3000)
    if len(ctx.pages) > 1 and ctx.pages[-1] is not page:
        page = ctx.pages[-1]
        page.set_default_timeout(12000)
        _attach_dialogs(page)
        page.wait_for_timeout(2500)
        log("nav", "切换到机器人详情新标签页")
    take_shot(page, "03-bot-detail")
    log("nav", f"机器人详情页: {page.url}")

    if not click_text(page, TEXTS["dev_settings"], "dev", timeout=12000):
        take_shot(page, "no-dev")
        log("dev", "找不到「开发设置」", "ERROR")
        return None
    page.wait_for_timeout(2500)
    take_shot(page, "04-dev")
    log("dev", f"开发设置页: {page.url}")
    return page


def run_once(headless: bool, ip: str, dry_run: bool = False, prune: bool = True) -> int:
    from playwright.sync_api import sync_playwright  # 延迟导入，--print-ip 不需要

    # 先把 cookie 状态探一遍并缓存：Edge 一旦跑起来就会独占锁 Cookies 库
    # （实测 PermissionError: Errno 13），那时读不到。这份快照代表「启动前的登录态」，
    # 作为页面文本判定的辅助信号；页面判定才是主信号。
    pre = probe_profile_cookies()
    log("login", f"启动前 cookie 快照: ok={pre.get('ok')} total={pre.get('total')} "
                 f"qq={pre.get('qq_total')} auth={pre.get('auth')} mtime={pre.get('mtime')} "
                 f"err={pre.get('error')}")

    with sync_playwright() as p:
        try:
            ctx, page = _open_context(p, headless=headless)
        except Exception as e:
            log("browser", f"启动 Edge 失败: {e}", "ERROR")
            return EXIT_NET_FAIL
        try:
            log("browser", f"Edge 已启动 headless={headless} profile={PROFILE_DIR}")
            if not _goto_site(page):
                take_shot(page, "net-fail")
                return EXIT_NET_FAIL

            state, why = inspect_login(page)
            ck = why.get("cookie", {})
            log("login", f"登录状态: {state} —— {why.get('summary')}")
            log("login", f"profile cookie: db={ck.get('ok')} total={ck.get('total')} "
                         f"qq={ck.get('qq_total')} auth={ck.get('auth')} size={ck.get('size')} "
                         f"mtime={ck.get('mtime')} err={ck.get('error')}")
            if state != LOGIN_LOGGED:
                take_shot(page, "need-login")
                if state == LOGIN_NEED:
                    log("login", "NEED_MANUAL_LOGIN 未登录：需要人工扫码一次 "
                                 "（python F:\\qqbot\\scripts\\qq-whitelist.py --login）", "ERROR")
                else:
                    log("login", "LOGIN_UNKNOWN 判不清登录态：页面可能没加载完或结构变了，"
                                 "先跑 --probe 看结构", "ERROR")
                return EXIT_NEED_LOGIN

            take_shot(page, "01-home")

            # 直达后台（新版平台：导航「机器人」只是宣传页）
            page = _open_bot_manager(ctx, page)
            if page is None:
                return EXIT_NO_ELEMENT

            snap = wl_snapshot(page)
            if not snap.get("found"):
                take_shot(page, "no-whitelist")
                log("whitelist", f"没定位到「服务器 IP 白名单」区域: {snap.get('reason')}", "ERROR")
                return EXIT_NO_ELEMENT
            existing = [x for x in snap.get("ips", []) if _usable(x)]
            log("whitelist", f"现有 IP: {existing}")
            take_shot(page, "06-whitelist")

            plan = plan_update(ip, existing, prune)
            log("plan", f"当前 IP={ip} 计划={plan}")
            if plan["action"] == "up-to-date":
                log("result", f"up-to-date 当前 IP {ip} 已在白名单，无需改动")
                write_last_ip(ip)
                return EXIT_OK
            if dry_run:
                log("result", "dry-run 只打印计划，不修改")
                return EXIT_OK

            # 删旧
            deleted_ok = 0
            for old in plan["delete"]:
                log("delete", f"尝试删除旧 IP {old}")
                if delete_ip_row(page, old):
                    deleted_ok += 1
                log("delete", f"{old} 删除结果 ok={bool(deleted_ok)}")
            if deleted_ok:
                page.wait_for_timeout(600)
                take_shot(page, "07-deleted")
                # 这个页面是「改完即自动保存 + 右上角 toast 提示」，没有保存按钮。
                # 删完先回读一次，已经只剩当前 IP 就直接收工，别再走去点保存那条路
                # （实测那条路偶发卡在 renderer 上不返回）。
                try:
                    now_ips = [x for x in wl_snapshot(page).get("ips", []) if _usable(x)]
                except Exception:
                    now_ips = None
                if now_ips == [ip]:
                    log("result", f"OK 白名单已只保留当前 IP {ip}（站点自动保存）")
                    write_last_ip(ip)
                    return EXIT_OK

            # 添加当前 IP：新版是「添加 IP」→ 弹窗「添加 IP 白名单」（请输入 IPv4）→ 点「添加」
            if plan["add"]:
                if not wl_button_click(page, TEXTS["add"], "add"):
                    if not click_text(page, TEXTS["add"], "add", timeout=5000):
                        take_shot(page, "no-add")
                        log("add", "找不到「添加」按钮", "ERROR")
                        return EXIT_NO_ELEMENT
                if not add_ip_dialog(page, ip):
                    take_shot(page, "add-fail")
                    log("add", "填写/提交 IP 失败", "ERROR")
                    return EXIT_NO_ELEMENT
                page.wait_for_timeout(1500)
                take_shot(page, "08-added")
            else:
                log("cleanup", f"只清理历史 IP {plan['delete']}，当前 IP 已存在，不重复添加")

            # 保存：这个页面是「改完即自动保存 + 右上角 toast（已添加 IP 白名单）」，
            # 没有保存按钮。2026-11-27：以前这里还去找「保存」按钮，Playwright 会卡在
            # renderer 上不返回（实测挂住 10 分钟），改成「直接回读，读到就收工」。
            final: list[str] = []
            t0 = time.time()
            while time.time() - t0 < 15:
                try:
                    final = [x for x in wl_snapshot(page).get("ips", []) if _usable(x)]
                except Exception:
                    final = []
                if ip in final:
                    break
                time.sleep(1)
            take_shot(page, "09-saved")

            # 回读确认
            log("verify", f"保存后白名单: {final}")
            leftovers = [x for x in final if x != ip]
            if ip in final:
                if leftovers:
                    log("verify", f"当前 IP 已在白名单，但仍残留未删掉的旧 IP: {leftovers}", "WARN")
                log("result", f"OK 白名单已包含 {ip}")
                write_last_ip(ip)
                return EXIT_OK
            take_shot(page, "verify-fail")
            log("verify", f"回读失败：{ip} 不在 {final}", "ERROR")
            return EXIT_VERIFY_FAIL

        except Exception as e:
            log("exception", f"{type(e).__name__}: {e}", "ERROR")
            log("exception", traceback.format_exc().replace("\n", " | ")[:1500], "ERROR")
            try:
                take_shot(page, "exception")
            except Exception:
                pass
            return EXIT_NO_ELEMENT
        finally:
            try:
                ctx.close()
            except Exception:
                pass


# ---------------------------------------------------------------- 页面结构导出
JS_DOM_DUMP = r"""
() => {
  const vis = el => { try { const r = el.getBoundingClientRect();
      return (el.offsetParent !== null) && r.width > 2 && r.height > 2; } catch (e) { return false; } };
  const cut = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n || 80);
  const btns = [];
  document.querySelectorAll('button,[role=button],a,[class*=btn],[class*=Btn],[class*=button]').forEach(el => {
    if (!vis(el) || btns.length >= 80) return;
    btns.push({tag: el.tagName.toLowerCase(),
               text: cut(el.innerText || el.getAttribute('aria-label') || ''),
               cls: cut((el.className || '').toString(), 60)});
  });
  const inputs = [];
  document.querySelectorAll('input,textarea').forEach(el => {
    if (inputs.length >= 40) return;
    inputs.push({type: el.type || '', name: el.name || '', id: el.id || '',
                 placeholder: el.placeholder || '', vis: vis(el),
                 cls: cut((el.className || '').toString(), 60)});
  });
  const hints = [];
  document.querySelectorAll('h1,h2,h3,h4,h5,label,span,div,td,th,p').forEach(el => {
    if (hints.length >= 60 || el.children.length > 0 || !vis(el)) return;
    const t = cut(el.innerText || '', 40);
    if (t && /白名单|机器人|开发设置|添加|新增|保存|删除|移除|确定|IP/.test(t)) hints.push(t);
  });
  return {url: location.href, title: document.title, buttons: btns, inputs: inputs, hints: hints};
}
"""


def _dump(page) -> dict:
    try:
        return page.evaluate(JS_DOM_DUMP)
    except Exception as e:
        return {"error": f"{type(e).__name__}: {e}"}


def do_probe(headless: bool = False) -> int:
    """把 q.qq.com 的页面结构导成 JSON，用来校准 TEXTS 里的候选文本。

    只做「导航」，绝不点添加/保存/删除。
    """
    from playwright.sync_api import sync_playwright

    out = {"ts": _run_ts, "headless": headless, "steps": []}
    pre = probe_profile_cookies()   # 浏览器一开就锁库，先拍快照
    log("probe", f"启动前 cookie 快照: ok={pre.get('ok')} total={pre.get('total')} "
                 f"qq={pre.get('qq_total')} auth={pre.get('auth')} mtime={pre.get('mtime')} "
                 f"err={pre.get('error')}")
    with sync_playwright() as p:
        try:
            ctx, page = _open_context(p, headless=headless, slow_mo=0 if headless else 120)
        except Exception as e:
            log("probe", f"启动 Edge 失败: {e}", "ERROR")
            return EXIT_NET_FAIL
        try:
            if not _goto_site(page):
                return EXIT_NET_FAIL
            state, detail = inspect_login(page)
            ck = detail.get("cookie", {})
            log("probe", f"登录状态={state} —— {detail.get('summary')}")
            log("probe", f"profile cookie: total={ck.get('total')} qq={ck.get('qq_total')} "
                         f"auth={ck.get('auth')} mtime={ck.get('mtime')}")
            out["login"] = {"state": state, "detail": detail}
            out["steps"].append({"step": "home", "dump": _dump(page)})
            take_shot(page, "probe-home")

            if state == LOGIN_LOGGED:
                for step, key in (("nav", "nav_bot"), ("manage", "manage_bot"),
                                  ("bot", "my_bot"), ("dev", "dev_settings")):
                    ok = click_text(page, TEXTS[key], step, timeout=10000)
                    page.wait_for_timeout(2000)
                    out["steps"].append({"step": step, "ok": ok, "dump": _dump(page)})
                    take_shot(page, f"probe-{step}")
                    if not ok:
                        log("probe", f"第 {step} 步没点中（TEXTS[{key}]={TEXTS[key]}），结构见 JSON", "WARN")
                        break
                snap = wl_snapshot(page)
                out["whitelist"] = snap
                log("probe", f"白名单快照: found={snap.get('found')} ips={snap.get('ips')} "
                             f"preview={str(snap.get('preview'))[:200]}")
            else:
                log("probe", "未登录，只导出了落地页结构；登录后用 --probe --headful 再跑一次校准白名单选择器")

            path = LOG_DIR / f"qq-whitelist-probe-{_run_ts}.json"
            path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
            log("probe", f"结构已导出: {path}")
            return EXIT_OK
        except Exception as e:
            log("probe", f"{type(e).__name__}: {e}", "ERROR")
            return EXIT_NO_ELEMENT
        finally:
            try:
                ctx.close()
            except Exception:
                pass


def _bring_to_front(page) -> bool:
    """把 Edge 窗口置前并还原（扫码得看得见）。失败不影响流程。"""
    try:
        page.bring_to_front()
    except Exception:
        pass
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        hits = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def cb(hwnd, _lparam):
            try:
                if not user32.IsWindowVisible(hwnd):
                    return True
                n = user32.GetWindowTextLengthW(hwnd)
                if n <= 0:
                    return True
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                t = buf.value or ""
                if ("QQ开放平台" in t) or ("q.qq.com" in t):
                    hits.append(hwnd)
            except Exception:
                pass
            return True

        user32.EnumWindows(cb, 0)
        for hwnd in hits:
            user32.ShowWindow(hwnd, 9)          # SW_RESTORE
            user32.SetForegroundWindow(hwnd)
        return bool(hits)
    except Exception as e:
        log("login", f"窗口置前失败（不影响扫码）: {e}", "WARN")
        return False


def do_login(wait_sec: int) -> int:
    """打开有窗口的 Edge，等人用手机 QQ 扫码登录。

    - 窗口置前（SW_RESTORE + SetForegroundWindow）
    - 每 20s 截一张图到 logs\\qq-whitelist-shots\\
    - 约 110s 刷新一次页面，重开二维码（二维码有时效）
    成功后 cookie 就留在专用 profile 里，后面的跑法直接是 logged_in。
    """
    from playwright.sync_api import sync_playwright

    pre = probe_profile_cookies()      # 浏览器一开就锁库，先拍快照
    log("login", f"启动前 cookie 快照: ok={pre.get('ok')} total={pre.get('total')} "
                 f"qq={pre.get('qq_total')} auth={pre.get('auth')} err={pre.get('error')}")

    with sync_playwright() as p:
        try:
            ctx, page = _open_context(p, headless=False)
        except Exception as e:
            log("login", f"启动 Edge 失败: {e}", "ERROR")
            return EXIT_NET_FAIL
        try:
            if not _goto_site(page):
                return EXIT_NET_FAIL
            page.wait_for_timeout(1500)
            front = _bring_to_front(page)
            log("login", "请用手机 QQ 扫码登录（机器人所属的那个 QQ 号），窗口已尽量置前"
                         if front else "请用手机 QQ 扫码登录（机器人所属的那个 QQ 号）")
            log("login", f"最多等 {wait_sec}s；每 20s 截一张图；二维码过期会自动刷新重开")
            deadline = time.time() + wait_sec
            next_shot = time.time() + 20
            next_refresh = time.time() + 110
            shots = 0
            while time.time() < deadline:
                state, detail = inspect_login(page)
                if state == LOGIN_LOGGED:
                    page.wait_for_timeout(2500)
                    take_shot(page, "login-ok")
                    try:
                        ctx.storage_state(path=str(_state_path()))
                        log("login", f"登录快照已保存: {_state_path()}")
                    except Exception as e:
                        log("login", f"保存登录快照失败（不影响本次登录）: {e}", "WARN")
                    log("login", f"LOGIN_OK 已登录（{detail.get('summary')}），cookie 已保存到专用 profile")
                    return EXIT_OK
                now = time.time()
                if now >= next_shot:
                    shots += 1
                    take_shot(page, f"login-wait-{shots:02d}")
                    log("login", f"等待扫码… 判定={state}，还剩 {int(deadline - now)}s（第 {shots} 张截图）")
                    next_shot = now + 20
                if now >= next_refresh:
                    log("login", "二维码可能过期，刷新页面重新生成（请扫最新那张）")
                    try:
                        page.reload(wait_until="domcontentloaded", timeout=30000)
                        page.wait_for_timeout(2500)
                        _bring_to_front(page)
                        take_shot(page, "login-refresh")
                    except Exception as e:
                        log("login", f"刷新失败: {e}", "WARN")
                    next_refresh = time.time() + 110
                page.wait_for_timeout(1500)
            take_shot(page, "login-timeout")
            log("login", "NEED_MANUAL_LOGIN 等待超时，仍未登录；"
                         "随时可双击 F:\\qqbot\\scripts\\qq-whitelist-login.cmd 再来一次", "ERROR")
            return EXIT_NEED_LOGIN
        finally:
            try:
                ctx.close()
            except Exception:
                pass
            _release_run_lock()


# ---------------------------------------------------------------- 入口
def main(argv: list[str] | None = None) -> int:
    global _run_ts
    ap = argparse.ArgumentParser(add_help=True)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--headless", action="store_true", help="只跑无窗口")
    g.add_argument("--headful", action="store_true", help="只跑有窗口")
    ap.add_argument("--login", action="store_true", help="人工登录模式（有窗口）")
    ap.add_argument("--login-wait", type=int, default=600, help="登录等待秒数，默认 600")
    ap.add_argument("--print-ip", action="store_true", help="只打印当前 IPv4")
    ap.add_argument("--dry-run", action="store_true", help="只读白名单不修改")
    ap.add_argument("--keep-old", action="store_true",
                    help="保留白名单里的旧 IP（默认会删掉非当前 IP，只留最新真实 IP）")
    ap.add_argument("--ip", default="", help="手动指定要写进白名单的 IP（默认取本机出口 IP）")
    ap.add_argument("--probe", action="store_true", help="导出页面结构 JSON（校准选择器用）")
    ap.add_argument("--cookie-info", action="store_true", help="只探测 profile 里的登录 cookie")
    args = ap.parse_args(argv)

    _run_ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    SHOT_DIR.mkdir(parents=True, exist_ok=True)

    if args.cookie_info:
        info = probe_profile_cookies(use_cache=False)
        print(json.dumps(info, ensure_ascii=False, indent=2))
        log("cookie", f"probe: ok={info['ok']} total={info['total']} qq={info['qq_total']} "
                      f"auth={info['auth']} size={info['size']} mtime={info['mtime']} err={info['error']}")
        return EXIT_OK

    if args.probe:
        return do_probe(headless=args.headless)

    try:
        ip = args.ip.strip() if args.ip else get_current_ip(verbose=not args.print_ip)
    except Exception as e:
        log("ip", f"取 IP 失败: {e}", "ERROR")
        return EXIT_NET_FAIL

    if args.print_ip:
        print(ip)
        return EXIT_OK

    prev = read_last_ip()
    log("ip", f"当前 IP={ip} 上次记录={prev or '(无)'} 变化={'是' if prev and prev != ip else ('首次' if not prev else '否')}")

    if args.login:
        rc_login = do_login(args.login_wait)
        if rc_login != EXIT_OK:
            return rc_login
        # 扫码成功：直接接着把白名单改完，省得再手工跑一遍
        log("login", "登录完成，继续更新 IP 白名单（有窗口模式）")
        args.headful = True

    modes = [True] if args.headless else ([False] if args.headful else [True, False])
    rc = EXIT_NO_ELEMENT
    for idx, headless in enumerate(modes, 1):
        log("run", f"第 {idx}/{len(modes)} 次尝试 headless={headless}")
        rc = run_once(headless=headless, ip=ip, dry_run=args.dry_run,
                      prune=not args.keep_old)
        log("run", f"第 {idx} 次结束 rc={rc}")
        if rc in (EXIT_OK, EXIT_NEED_LOGIN, EXIT_VERIFY_FAIL, EXIT_NET_FAIL):
            break
        if idx < len(modes):
            log("run", "10s 后重试")
            time.sleep(10)
    log("result", f"最终退出码 {rc}")
    return rc


if __name__ == "__main__":
    sys.exit(main())
