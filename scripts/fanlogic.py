# -*- coding: utf-8 -*-
"""fan-mode 的决策内核（纯函数，不碰硬件、不读写文件）—— 便于离线跑回归。

为什么单独拆出来：2026-12-19 之前的判定散在 watch() 里，靠「GPU>60 就切 task」两态，
小任务一过 60 就升档、56% 又基本压不住温度，于是 daily/task 反复横跳、风扇一阵一阵响。
现在把「该不该换档、换成哪一档」抽成一个能单测的状态机：

    · 温度分区间（daily / medium / task），每个区间只给一个目标档
    · 升档要**同时**满足温度 + 持续负载（GPU 利用率或功耗）两条线，且持续时间够长
    · 降档只看温度持续凉下来，且有最小驻留时间，避免来回抖
    · 新出现的「高温」要跨过 2 度才认，噪声不会触发
    · 手动覆盖 / 高温熔断 / auto-off 启停优先级最高

所有门限都写在 CRITERIA 里，主人可以自己在 config/fan/policy.json 里改。
"""
from collections import deque

# ── 默认门限 ───────────────────────────────────────────────────────
DEFAULTS = {
    # 目标档位（数值来自 config/fan/<档>.json，脚本只切不改）
    "low": "daily",
    "mid": "medium",
    "high": "task",

    # 温度分区（GPU 摄氏度）
    "t_mid_up": 62,      # ≥62 才考虑 medium
    "t_mid_down": 56,    # ≤56 离开 medium（往下）
    "t_high_up": 74,     # ≥74 才考虑 task
    "t_high_down": 68,   # ≤68 离开 task

    # 持续负载门限：升档要「温度到了 + 负载够重 + 持续够久」三条同时成立
    "load_util": 70,     # GPU 利用率 %
    "load_watts": 150,   # GPU 功耗 W（2080Ti 上限 250W）
    "sustain_sec": 45,   # 负载要连续满足这么久才允许升档
    "lull_sec": 20,      # 负载掉下来持续这么久就清零（短任务根本不攒）
    "calm_sec": 90,      # 温度降到下一档区间且持续这么久才降档
    "dwell_sec": 90,     # 任何一次换档后至少驻留这么久
    "rearm_c": 2,        # 高温门限的「重新武装」回差，噪声不触发
    "max_cpu_temp": 92,  # 熔断：CPU 读数可信时超过这个直接顶到最高档
    "poll_sec": 15,
}


def criteria(policy=None):
    d = dict(DEFAULTS)
    if policy:
        for k, v in policy.items():
            if k in d and isinstance(v, (int, float)) and not isinstance(v, bool):
                d[k] = type(d[k])(v)
    return d


class LoadWindow(object):
    """滑动窗口里的持续负载计时。

    两条线（利用率 / 功耗）任一条连续满足即算「重负载」；
    只要断开超过 lull_sec 就清零 —— 所以开个 nvidia-smi、截个图这类
    「负载冲一下又掉下去」的小动作攒不满时间，不会把风扇顶上去。
    """

    def __init__(self, c):
        self.c = c
        self.sustain_start = None
        self.last_heavy = None

    def update(self, util, watts, now):
        heavy = ((util is not None and util >= self.c["load_util"]) or
                 (watts is not None and watts >= self.c["load_watts"]))
        if heavy:
            if self.sustain_start is None:
                self.sustain_start = now
            self.last_heavy = now
        elif self.last_heavy is not None and (now - self.last_heavy) > self.c["lull_sec"]:
            self.sustain_start = None
            self.last_heavy = None
        return heavy

    def restart(self, now):
        """刚换完档：把计时器从「现在」重新起算。

        不这么做的话，导致换档的那一段负载会被算进下一次升档的计时里，
        两三档会在同一个负载段里连着跳（实测会 daily→medium→task 一秒内连跳）。
        """
        if self.last_heavy is not None and (now - self.last_heavy) <= self.c["lull_sec"]:
            self.sustain_start = now
        else:
            self.sustain_start = None
            self.last_heavy = None

    def seconds(self, now):
        if self.sustain_start is None:
            return 0
        return max(0, int(now - self.sustain_start))

    def ok(self, now):
        return self.seconds(now) >= self.c["sustain_sec"]


class Controller(object):
    """换档状态机。`decide()` 只回答「要不要换、换哪档、为什么」，从不执行。"""

    def __init__(self, c=None, cur=None, now=0):
        self.c = c or criteria()
        self.cur = cur
        self.t_since = now          # 进入当前档的时间（用于最小驻留）
        self.armed_high = True      # 高温门限已武装（新高温才会触发，噪声不触发）
        self.armed_mid = True
        self.load = LoadWindow(self.c)
        self.cool_since = None
        self.trace = deque(maxlen=120)

    # ── 优先级 1：硬性熔断 ───────────────────────────────────────────
    def _fuse(self, gpu_temp, cpu_temp):
        c = self.c
        if gpu_temp is not None and gpu_temp >= 88:
            return self.c["high"], "熔断 GPU %dC≥88" % gpu_temp
        if cpu_temp is not None and cpu_temp >= c["max_cpu_temp"]:
            return self.c["high"], "熔断 CPU %dC≥%d" % (cpu_temp, c["max_cpu_temp"])
        if gpu_temp is not None and 80 <= gpu_temp < 88 and self.cur != c["high"]:
            return self.c["high"], "熔断 GPU %dC≥80" % gpu_temp
        return None, None

    # ── 优先级 3：温度分区 + 负载 ───────────────────────────────────
    def _thermal(self, gpu_temp, now):
        c = self.c
        t = gpu_temp
        if t is None:
            return None, None
        # 还没切过档（cur=None）按最低档处理；否则从没切过档的机器永远不会升档
        if self.cur is None:
            self.cur = c["low"]
        # 每次升档只跳一级、且靠「驻留时间 dwell_sec」限制爬升速度：
        # 峰值 75C 的重负载 → 45 秒到 medium、90 秒到 task（source 级别才不会一直烤着）。
        # 原来这里还有个 armed/回差逻辑，实测在 74±1 抖动时会让门限永远「重新武装」，
        # 于是隔一轮就往上跳一档 —— 已删除，抖动交给 dwell 拦。
        heavy = self.load.ok(now)
        dwelled = (now - self.t_since) >= c["dwell_sec"]

        if self.cur == c["high"]:
            need = c["t_high_down"]
        elif self.cur == c["mid"]:
            need = c["t_mid_down"]
        else:
            need = None

        # 降档判定：凉且持续
        if need is not None and t <= need:
            if self.cool_since is None:
                self.cool_since = now
            cool_for = now - self.cool_since
            if cool_for >= c["calm_sec"] and dwelled:
                target = c["low"] if self.cur == c["mid"] else c["mid"]
                return target, "温度 %dC≤%d 已持续 %ds" % (t, need, int(cool_for))
        else:
            self.cool_since = None

        # 升档判定：温度 + 负载 + 驻留。高门限优先，但只跳一级。
        if t >= c["t_high_up"] and self.cur == c["low"]:
            if heavy and dwelled:
                return c["mid"], "GPU %dC≥%d 且重负载 %ds（先缓升）" % (
                    t, c["t_high_up"], self.load.seconds(now))
        if t >= c["t_high_up"] and self.cur == c["mid"]:
            if heavy and dwelled:
                return c["high"], "GPU %dC≥%d 且重负载 %ds" % (
                    t, c["t_high_up"], self.load.seconds(now))
            if not heavy:
                return None, "GPU %dC 热但只有短活（负载不足），继续观望" % t
        if t >= c["t_mid_up"] and self.cur == c["low"]:
            if heavy and dwelled:
                return c["mid"], "GPU %dC≥%d 且重负载 %ds" % (t, c["t_mid_up"], self.load.seconds(now))
        return None, None

    # ── 对外总入口 ──────────────────────────────────────────────────
    def decide(self, gpu_temp=None, cpu_temp=None, util=None, watts=None,
               now=0, override=None, disabled=False):
        """返回 (目标档 | None, 原因)。None = 维持现状。

        override：手动覆盖 {"profile": "...", "until": ms 时间戳 或 0=永久}
        disabled：auto-off 存在（自动化整体停摆，只保留熔断）
        """
        c = self.c
        self.load.update(util, watts, now)

        fuse, why = self._fuse(gpu_temp, cpu_temp)
        if fuse:
            if self.cur == fuse:
                return None, why
            return self._commit(fuse, now, why)

        if override:
            until = int(override.get("until") or 0)
            if until == 0 or until > int(now * 1000):
                p = override.get("profile")
                if p and p != self.cur:
                    return self._commit(p, now, "手动覆盖 %s%s"
                                        % (p, "（永久）" if until == 0 else "（限时）"))
                return None, "手动覆盖中：%s" % p

        if disabled:
            return None, "auto-off：自动化停摆"

        target, why = self._thermal(gpu_temp, now)
        if target and target != self.cur:
            return self._commit(target, now, why)
        return None, why

    def _commit(self, target, now, why):
        self.trace.append((int(now), self.cur, target, why))
        self.cur = target
        self.t_since = now
        self.cool_since = None
        self.load.restart(now)
        return target, why
