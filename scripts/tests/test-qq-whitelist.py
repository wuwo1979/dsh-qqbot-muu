# -*- coding: utf-8 -*-
"""qq-whitelist 的离线单测：不启动浏览器。
覆盖 1) ipconfig 解析/校园网优先 2) 幂等：同一 IP 连跑两次第二次必须 up-to-date
     3) 旧 IP 清理 4) _usable 过滤
运行：E:\Anaconda\envs\ai25\python.exe F:\qqbot\scripts\tests\test-qq-whitelist.py
"""
import importlib.util
import sys
from pathlib import Path

MOD_PATH = Path(r"F:\qqbot\scripts\qq-whitelist.py")
spec = importlib.util.spec_from_file_location("qq_whitelist", str(MOD_PATH))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

fails = []


def check(name, cond, extra=""):
    print(("PASS  " if cond else "FAIL  ") + name + (("  " + str(extra)) if extra else ""))
    if not cond:
        fails.append(name)


SAMPLE = """
Windows IP 配置

以太网适配器 以太网 4:

   媒体状态  . . . . . . . . . . . . : 媒体已断开连接
   IPv4 地址 . . . . . . . . . . . . : 169.254.61.110

无线局域网适配器 WLAN 2:

   IPv4 地址 . . . . . . . . . . . . : 10.198.183.69
   默认网关. . . . . . . . . . . . . : 10.198.255.254

未知适配器 Tailscale:

   IPv4 地址 . . . . . . . . . . . . : 100.126.113.49
   默认网关. . . . . . . . . . . . . :
"""

adapters = mod.parse_ipconfig(SAMPLE)
names = [a["name"] for a in adapters]
check("parse_ipconfig 识别 3 个适配器", len(adapters) == 3, names)
wlan = [a for a in adapters if "WLAN 2" in a["name"]][0]
check("WLAN 2 解析出 10.198.183.69", wlan["ips"] == ["10.198.183.69"], wlan)
check("WLAN 2 识别默认网关", wlan["default_gw"] is True)
check("Tailscale 不当作可用地址", mod._usable("100.126.113.49") is False)
check("169.254 不当作可用地址", mod._usable("169.254.61.110") is False)
check("10.x 可用", mod._usable("10.198.183.69") is True)

# ---- 幂等：把取 IP 函数 mock 成固定值，连续跑两次
FAKE_IP = "10.198.183.69"
orig_get_ip = mod.get_current_ip
mod.get_current_ip = lambda verbose=False: FAKE_IP
try:
    whitelist = ["1.2.3.4", "5.6.7.8"]          # 机器上残留的旧 IP
    plan1 = mod.plan_update(mod.get_current_ip(), whitelist)
    check("第一次：判定需要更新", plan1["action"] == "update", plan1)
    check("第一次：删除两条旧 IP", sorted(plan1["delete"]) == ["1.2.3.4", "5.6.7.8"], plan1)
    check("第一次：添加当前 IP", plan1["add"] == [FAKE_IP], plan1)

    whitelist = mod.apply_plan(whitelist, plan1)   # 模拟页面保存成功
    plan2 = mod.plan_update(mod.get_current_ip(), whitelist)
    check("第二次：up-to-date（幂等）", plan2["action"] == "up-to-date", plan2)
    check("第二次：无删除无添加", plan2["delete"] == [] and plan2["add"] == [], plan2)
    check("第二次：保存后列表只剩当前 IP", whitelist == [FAKE_IP], whitelist)
finally:
    mod.get_current_ip = orig_get_ip

# ---- 2026-11-27 起 prune 默认开：当前 IP 已在名单但还有历史 IP -> cleanup（只留最新真实 IP）
plan3 = mod.plan_update("10.0.0.9", ["10.0.0.9", "8.8.8.8"])
check("当前 IP 已存在但有历史残留 -> cleanup", plan3["action"] == "cleanup", plan3)
check("cleanup 删掉历史残留、不重复加当前 IP", plan3["delete"] == ["8.8.8.8"] and plan3["add"] == [], plan3)

# ---- 去重
plan4 = mod.plan_update("10.0.0.9", ["1.1.1.1", "1.1.1.1"])
check("重复旧 IP 去重", plan4["delete"] == ["1.1.1.1"], plan4)

# ================================================================ 登录态判定
# 2026-11-26 复盘：旧版日志打印「登录状态判断: login」，字面量 login 被误读成「已登录」，
# 实际含义是「需要登录」。下面这些用例锁住新语义：logged_in / need_login / unknown。
BODY_NEED = ("QQ登录 邮箱登录 密码登录 注册账号 意见反馈 系统公告 "
             "机器人 QQ功能Skill库 游戏社区服务 QQ互联 QQ小程序小游戏 立即使用")
BODY_LOGGED = "我的机器人 管理机器人 开发设置 退出登录 MuUAstra 服务器 IP 白名单"
BODY_BLANK = "正在加载…"

cases = [
    ("有鉴权 cookie + 已登录痕迹", BODY_LOGGED, "https://q.qq.com/#/", ["uin", "skey"], mod.LOGIN_LOGGED),
    ("有鉴权 cookie + 页面无标记", BODY_BLANK, "https://q.qq.com/#/", ["skey"], mod.LOGIN_LOGGED),
    ("有 cookie 但显示登录卡（cookie 失效）", BODY_NEED, "https://q.qq.com/#/", ["skey"], mod.LOGIN_NEED),
    ("无 cookie + 登录卡（真实复现场景）", BODY_NEED, "https://q.qq.com/#/", [], mod.LOGIN_NEED),
    # 2026-12-01：只剩 pt2gguin 这种弱 cookie 时，页面可能像后台，但实际已掉登录 → 要求扫码
    ("无强 cookie + 已登录痕迹 -> need_login", BODY_LOGGED, "https://q.qq.com/#/", [], mod.LOGIN_NEED),
    ("两样都没有 -> need_login（保守）", BODY_BLANK, "https://q.qq.com/#/", [], mod.LOGIN_NEED),
    ("URL 停在 ptlogin -> need_login", BODY_BLANK, "https://xui.ptlogin2.qq.com/cgi-bin/xlogin", [], mod.LOGIN_NEED),
    ("空 body 不崩 -> need_login", "", "", None, mod.LOGIN_NEED),
]
for name, body, url, ck, want in cases:
    got, detail = mod.detect_login_state(body, url, ck)
    check("detect_login_state: " + name, got == want, "got=%s want=%s why=%s" % (got, want, detail.get("why")))

# qlogin_uid 在完全未登录时也存在，绝不能当登录依据
state_no_auth, d_no_auth = mod.detect_login_state(BODY_NEED, "", [])
check("detect_login_state: 无鉴权 cookie 不能判已登录", state_no_auth == mod.LOGIN_NEED, d_no_auth["why"])
check("AUTH_COOKIE_NAMES 不含 qlogin_uid", "qlogin_uid" not in mod.AUTH_COOKIE_NAMES, mod.AUTH_COOKIE_NAMES)
# 2026-12-01：pt2gguin 过期后仍存在，降级为弱 cookie，不能再单独当登录依据
check("AUTH_COOKIE_NAMES 不含 pt2gguin", "pt2gguin" not in mod.AUTH_COOKIE_NAMES, mod.AUTH_COOKIE_NAMES)
check("AUTH_COOKIE_NAMES 含 skey/uin", ("skey" in mod.AUTH_COOKIE_NAMES) and ("uin" in mod.AUTH_COOKIE_NAMES))


# ---- _frame_text / inspect_login 用假 page（不启动浏览器）
class FakeFrame:
    def __init__(self, text):
        self._t = text

    def evaluate(self, js):
        return self._t


class FakePage:
    def __init__(self, body, url="https://q.qq.com/#/", frames=()):
        self.body = body
        self.url = url
        self.main_frame = FakeFrame(body)
        self.frames = [self.main_frame] + [FakeFrame(t) for t in frames]

    def evaluate(self, js):
        return self.body


fp = FakePage(BODY_BLANK, frames=[BODY_NEED])
check("_frame_text 合并 iframe 文本", "QQ登录" in mod._frame_text(fp))

_orig_probe = mod.probe_profile_cookies
mod.probe_profile_cookies = lambda profile_dir=None, use_cache=True: {
    "ok": True, "db": "fake", "exists": True, "size": 32768,
    "mtime": "2026-11-26 08:31:00", "total": 20, "qq_total": 10, "auth": [], "error": "",
}
try:
    st, det = mod.inspect_login(FakePage(BODY_NEED))
    check("inspect_login: 登录卡 + 空 auth -> need_login", st == mod.LOGIN_NEED, det.get("summary"))
    check("inspect_login: detail 带 cookie 摘要", det["cookie"]["total"] == 20, det.get("cookie"))
    st2, _ = mod.inspect_login(FakePage(BODY_LOGGED))
    check("inspect_login: 只有弱 cookie 的已登录痕迹 -> need_login", st2 == mod.LOGIN_NEED, st2)
    check("read_login_state 兼容包装仍可用", mod.read_login_state(FakePage(BODY_LOGGED)) == mod.LOGIN_NEED)
finally:
    mod.probe_profile_cookies = _orig_probe

# ================================================================ cookie 库探测
import shutil
import sqlite3
import tempfile

tmp = Path(tempfile.mkdtemp(prefix="qqwl-test-cookies-"))
try:
    net = tmp / "Default" / "Network"
    net.mkdir(parents=True)
    db = net / "Cookies"
    con = sqlite3.connect(str(db))
    con.execute("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT)")
    con.executemany("INSERT INTO cookies VALUES (?,?,?)", [
        (".ptlogin2.qq.com", "qrsig", "x"),
        (".ptlogin2.qq.com", "pt_local_token", "x"),
        (".qq.com", "qlogin_uid", "x"),          # 未登录也有，不能算鉴权
        (".qq.com", "skey", "x"),
        (".qq.com", "p_skey", "x"),
        (".example.com", "uin", "x"),            # 非 qq.com 域不算
    ])
    con.commit()
    con.close()

    info = mod.probe_profile_cookies(profile_dir=tmp, use_cache=False)
    check("probe_profile_cookies: ok", info["ok"] is True, info.get("error"))
    check("probe_profile_cookies: total=6", info["total"] == 6, info["total"])
    check("probe_profile_cookies: qq_total=5", info["qq_total"] == 5, info["qq_total"])
    check("probe_profile_cookies: auth 只有 skey/p_skey",
          sorted(info["auth"]) == ["p_skey", "skey"], info["auth"])
    check("probe_profile_cookies: 读出 mtime", bool(info["mtime"]))
finally:
    shutil.rmtree(str(tmp), ignore_errors=True)

missing = mod.probe_profile_cookies(profile_dir=Path(tempfile.gettempdir()) / "not-exist-qqwl", use_cache=False)
check("probe_profile_cookies: 库不存在 -> ok=False 且不抛", missing["ok"] is False and bool(missing["error"]), missing)

print()
if fails:
    print("FAILED:", len(fails), fails)
    sys.exit(1)
print("ALL TESTS PASSED")
