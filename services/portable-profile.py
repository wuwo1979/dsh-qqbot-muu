# -*- coding: utf-8 -*-
"""把 strata profile 里的占位符就地落成本机真实路径。

为什么需要单独一个入口：`strata serve --profile <json>` 是**外部 CLI** 在读这个文件，
cwd 会被它直接当 subprocess 的 cwd 用（实测：相对路径 → WinError 267，空串 → WinError 123，
目录不存在 → 也 WinError 267，而报错文本完全看不出是 cwd）。所以包里的文件只能写
`<STRATA:control>` / `<REPO>` 这类占位，**启动前**必须换成这台机器上真实存在的目录。

用法（bat 里调，失败不阻断启动——真出错由 strata 自己的报错暴露）：
  python services/portable-profile.py services/compute/strata-xxx.json [more.json ...]

⚠️ 2026-12-23: 这个函数会**就地写回**真实本机路径。不要对包内 services/compute/strata-*.json
   直接调用（会污染工作区/泄露用户名）。请先复制到 tmp 或 %LOCALAPPDATA%\\qqbot\\strata-runtime
   的运行时副本再调；启动 bat 已改成先复制再还原。
"""
import io
import os
import sys

# bat 是 cmd 起的，控制台可能是 GBK：把自己接到 utf-8，避免中文报错炸成乱码
try:
    if sys.stdout is not None:
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    if sys.stderr is not None:
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")
except (AttributeError, ValueError):
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

try:
    from qqbot_paths import restore_strata_profile
except Exception as exc:  # noqa: BLE001
    print("[portable-profile] cannot import qqbot_paths: %s" % exc, file=sys.stderr)
    sys.exit(0)          # 不阻断：让 strata 自己去报它读不到什么


def main(argv):
    files = [a for a in argv[1:] if not a.startswith("-")]
    if not files:
        print("[portable-profile] no profile given", file=sys.stderr)
        return 0
    for f in files:
        if not os.path.exists(f):
            print("[portable-profile] missing: %s" % f, file=sys.stderr)
            continue
        try:
            note = restore_strata_profile(f)
        except Exception as exc:  # noqa: BLE001
            print("[portable-profile] failed %s: %s" % (f, exc), file=sys.stderr)
            continue
        if note:
            print("[portable-profile] %s" % note)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
