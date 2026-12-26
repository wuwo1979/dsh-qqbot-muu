# -*- coding: utf-8 -*-
"""qqbot_paths.py —— 仓库根 / 数据根的**唯一**推导方式（P1-d，2026-12-21）。

为什么要有这个文件：
这批服务脚本过去各自写死旧仓库根的盘符路径。在一台新机器上，
  表现不是"报错说找不到路径"这种好懂的失败，而是各种更别扭的样子：
    · localai 找不到 faster-whisper → ASR 静默退回空结果
    · panel 点"启动 ComfyUI" → cmd 直接返回 1，面板只显示"启动失败"
    · compute/config.json 的 start_cmd 指向不存在的 bat → 算力协调永远拿不到 GPU
  统一在这里推，别处只调用，坏的时候只有一处要看。

推导顺序（和 Node 侧的 draw-core.mjs / sing.mjs 保持一致）：
  1. 环境变量 QQBOT_ROOT（测试和容器里显式固定它，不要靠猜）
  2. 从本文件位置往上找第一个带 package.json 的目录 = 仓库根
"""
from __future__ import annotations

import json
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))


def repo_root() -> str:
    """仓库根。找不到 package.json 时退回"本文件上溯 4 层"（services/x/y.py → 仓库根）。"""
    env = (os.environ.get("QQBOT_ROOT") or "").strip()
    if env:
        return os.path.abspath(env).replace("\\", "/")
    d = _HERE
    for _ in range(6):
        if os.path.exists(os.path.join(d, "package.json")):
            return d.replace("\\", "/")
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return os.path.abspath(os.path.join(_HERE, "..", "..")).replace("\\", "/")


ROOT = repo_root()


def under_root(*parts: str) -> str:
    """拼到仓库根下面，统一成 / 分隔（跨平台、也不会因为 \\ 在 JSON 里变成转义）。"""
    return os.path.join(ROOT, *parts).replace("\\", "/")


def env_or(name: str, *default_parts: str) -> str:
    """环境变量优先；没有就拼仓库根。空字符串的环境变量算"没设"。"""
    v = (os.environ.get(name) or "").strip()
    if v:
        return v.replace("\\", "/")
    return under_root(*default_parts)


def local_appdata(*parts: str) -> str:
    """当前用户的 %LOCALAPPDATA% 下某个程序路径。

取代原来写死的打包机用户目录：
    换个用户名/换个盘装，那个绝对路径必然错，而**错的形态是"进程起不来"**，
    在面板上只显示一行"启动失败"，很难看出是路径问题。
    """
    base = (os.environ.get("LOCALAPPDATA") or "").strip()
    if not base:
        base = os.path.join(os.path.expanduser("~"), "AppData", "Local")
    return os.path.join(base, *parts).replace("\\", "/")


# 「别的用户的用户目录」长什么样：C:/Users/<任一名字>/AppData/Local/...
# 用来把打包机上残留的 C:/Users/<user>/AppData/Local/X 改挂到本机 %LOCALAPPDATA%/X。
# ★ 分组必须**吃掉** AppData/Local 这一段：local_appdata() 自己会补上，
#   否则拼出 .../AppData/Local/AppData/Local/X 这种加倍路径（实测过，别再踩）。
_OTHER_PROFILE_RE = re.compile(
    r"^[A-Za-z]:[\\/]Users[\\/][^\\/]+[\\/]AppData[\\/]Local[\\/](.+)$", re.I)



def rebase_localappdata(p: str) -> str:
    """把「某个用户的 AppData 绝对路径」改挂到**当前用户**。

    ★ 为什么不能只靠 local_appdata()：那些路径不在 .py 里，而在**随包发布的数据文件**里
      （services/compute/strata-*.json 的 cwd/exe/log 字段、models.json 的 stop 命令）。
      这些文件是给外部 Strata CLI 读的，打包机上留下的是「打包机用户名」的 AppData 路径，
      换台机器 Strata 直接起不来，而报错只有"进程退出码 1"。

    规则（保守）：
      · 不是 .../Users/<x>/... 形状 → 原样返回（别乱改普通路径）
      · 能认出来 → 拼到本机 %LOCALAPPDATA%/<后半段>
      · 后半段要保住（components/control/0.1.68 这种版本目录不能丢，
        丢了就变成"随便找个版本"，可能和权重不匹配）
    """
    if not isinstance(p, str) or not p.strip():
        return p
    raw = p.strip()
    m = _OTHER_PROFILE_RE.match(raw)
    if not m:
        return p
    tail = m.group(1).replace("\\", "/")
    return local_appdata(*tail.split("/"))


def rebase_json_paths(d) -> "object":
    """递归地把 JSON 结构里所有 AppData 绝对路径改挂到当前用户（就地修改并返回）。"""
    if isinstance(d, dict):
        for k, v in list(d.items()):
            if isinstance(v, str):
                d[k] = rebase_localappdata(v)
            else:
                rebase_json_paths(v)
    elif isinstance(d, list):
        for i, v in enumerate(d):
            if isinstance(v, str):
                d[i] = rebase_localappdata(v)
            else:
                rebase_json_paths(v)
    return d


def strata_component_dir(kind: str) -> str:
    """优先使用 Strata 激活的组件，缺少激活记录时按数字版本回退。

    为什么要有：strata-*.json 的 cwd 写的是打包当时的版本
    （components/control/0.1.68），Strata 升级后那个目录就没了。
    而 cwd 是交给 subprocess 当工作目录的——目录不存在时引擎**直接起不来**，
    报错是 FileNotFoundError，看不出是 cwd。`--plan` 也不校验它（实测四种 cwd 都 rc=0），
    所以这个坑只能自己兜。
    """
    base = local_appdata("Strata", "components", kind)
    try:
        names = [d for d in os.listdir(base)
                 if re.fullmatch(r"\d+(?:\.\d+)*(?:-[A-Za-z0-9_.-]+)?", d)
                 and os.path.isdir(os.path.join(base, d))]
    except Exception:
        return ""

    try:
        with open(os.path.join(base, "active.json"), encoding="utf-8-sig") as fh:
            active = json.load(fh).get("folder")
        if active in names:
            return os.path.join(base, active).replace("\\", "/")
    except (OSError, ValueError, AttributeError):
        pass

    def _key(s: str):
        return [int(x) if x.isdigit() else -1 for x in re.split(r"[.\-]", s)]

    for name in sorted(names, key=_key, reverse=True):
        return os.path.join(base, name).replace("\\", "/")
    return ""


def restore_strata_profile(p: str) -> str:
    """把 strata-*.json 里机器相关的路径改成本机可用的值。

    处理三类漂移（都是真实发生过的）：
1. **别的用户的 %LOCALAPPDATA%**：包里带的是打包机的用户目录，
         新用户机器上根本没有那个人 —— 交给 rebase_localappdata 换成本机路径。
      2. **已不存在的 Strata 版本目录**：Strata 升级会删掉旧版本目录，profile 里记的
         `control/<旧版本>` 升级后就没了。cwd 是直接喂 subprocess 的，目录不存在会抛
         NotADirectoryError（已实测），所以换成本机现装的最新版本。
      3. **可移植占位**：`<REPO>` / `${REPO}` / `%REPO%` 换成本仓库根；
         cwd 若写成相对路径（如 `services/compute`）按仓库根解析成绝对路径 ——
         subprocess 的 cwd 必须是真实存在的绝对目录，相对路径会 WinError 267。

    只动 cwd / exe / vision.exe 这些"Strata 安装位置"，模型与 args 路径不碰。
    就地写回文件——Strata CLI 是**直接读这个文件**的，只在内存里改没用。
    返回一个可读的说明串（给日志用），没改动就返回 ""。
    """
    if not (isinstance(p, str) and p and os.path.isfile(p)):
        return ""
    try:
        with open(p, encoding="utf-8") as fh:
            cfg = json.load(fh)
    except Exception:
        return ""
    if not isinstance(cfg, dict):
        return ""
    before = json.dumps(cfg, sort_keys=True, ensure_ascii=False)
    changes = []

    def _fix(obj, key, kind, exe_basename=""):
        """kind='control' 修 cwd（目录）；exe_basename 非空时按"可执行文件"修。

        exe 必须保留文件名：`...\\engine\\<ver>\\strata-vision.exe` 修的是版本目录，
        文件名不能丢。原实现把整个值换成目录路径，直接把 vision 弄坏了（已实测）。
        """
        v = obj.get(key)
        if not isinstance(v, str) or not v.strip():
            return
        orig = v
        # (3) 占位 -> 真仓库根；相对路径 -> 仓库根下的绝对路径
        v = re.sub(r"<REPO>|\$\{REPO\}|%REPO%", ROOT, v, flags=re.I)
        v = v.replace("\\", "/")
        if not os.path.isabs(v) and (kind or "/" in orig):
            v = os.path.join(ROOT, v.lstrip("./")).replace("\\", "/")
        # (1) 别的用户的 AppData -> 本机 %LOCALAPPDATA%
        v = rebase_localappdata(v)
        # (2) 仍指向不存在的 Strata 版本目录 -> 本机现装版本
        if not os.path.exists(v):
            comp = "engine" if exe_basename else kind
            if comp:
                newdir = strata_component_dir(comp)
                if newdir:
                    v = (newdir + "/" + exe_basename) if exe_basename else newdir
            if not os.path.exists(v):
                # 换不到现装版本（Strata 没装）——保留原值，别把文件改坏
                return
        if v != orig:
            obj[key] = v
            changes.append("%s: %s -> %s" % (key, orig, v))

    _fix(cfg, "cwd", "control")
    # exe 通常是 "component:strata-engine" 这类符号名，不用改；只有真写成绝对路径时才修
    exe = cfg.get("exe")
    if isinstance(exe, str) and os.path.isabs(exe):
        _fix(cfg, "exe", "", os.path.basename(exe))
    vis = cfg.get("vision")
    if isinstance(vis, dict):
        ve = vis.get("exe")
        if isinstance(ve, str) and os.path.isabs(ve):
            _fix(vis, "exe", "", os.path.basename(ve))
        # 同一个 vision 目录里还有 mmproj/model 等，虽是模型路径但可能挨着 exe 写，
        # 一并交给下面的占位符处理（_placeholders 不碰 <STRATA:*> 之外的绝对路径）

    # (4) 其余所有字符串字段里的 <REPO> / <STRATA:*> 占位也要落地。
    #     模型/分词器路径不属于"Strata 安装位置"，但同样不能把占位符直接喂给引擎
    #     （否则引擎会去开一个名叫 "<REPO>" 的文件，报错完全看不出问题在哪）。
    def _placeholders(node, trail):
        if isinstance(node, dict):
            for k in list(node.keys()):
                if isinstance(k, str) and k.startswith("_"):
                    continue          # `_说明` 是文档，别动
                v = node[k]
                if isinstance(v, str):
                    nv = v
                    if re.search(r"<REPO>|\$\{REPO\}|%REPO%", nv, re.I):
                        nv = re.sub(r"<REPO>|\$\{REPO\}|%REPO%", ROOT, nv, flags=re.I)
                    if "<STRATA:" in nv:
                        def _sub(m):
                            d = strata_component_dir(m.group(1).lower())
                            return d or m.group(0)
                        nv = re.sub(r"<STRATA:(control|engine)>", _sub, nv, flags=re.I)
                    if nv != v:
                        node[k] = nv
                        changes.append("%s%s: %s -> %s" % (trail, k, v, nv))
                else:
                    _placeholders(v, "%s%s." % (trail, k))
        elif isinstance(node, list):
            for i, v in enumerate(node):
                if isinstance(v, str):
                    nv = v
                    if re.search(r"<REPO>|\$\{REPO\}|%REPO%", nv, re.I):
                        nv = re.sub(r"<REPO>|\$\{REPO\}|%REPO%", ROOT, nv, flags=re.I)
                    if "<STRATA:" in nv:
                        def _sub2(m):
                            d = strata_component_dir(m.group(1).lower())
                            return d or m.group(0)
                        nv = re.sub(r"<STRATA:(control|engine)>", _sub2, nv, flags=re.I)
                    if nv != v:
                        node[i] = nv
                        changes.append("%s[%d]: %s -> %s" % (trail, i, v, nv))
                else:
                    _placeholders(v, "%s[%d]." % (trail, i))

    _placeholders(cfg, "")

    if json.dumps(cfg, sort_keys=True, ensure_ascii=False) == before:
        return ""
    try:
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    except Exception as exc:
        return "写入失败 %s: %s" % (os.path.basename(p), exc)
    return "%s: %s" % (os.path.basename(p), "; ".join(changes))
