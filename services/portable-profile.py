# -*- coding: utf-8 -*-
"""把 strata profile 里的占位符就地落成本机真实路径。

为什么需要单独一个入口：`strata serve --profile <json>` 是**外部 CLI** 在读这个文件，
cwd 会被它直接当 subprocess 的 cwd 用（实测：相对路径 → WinError 267，空串 → WinError 123，
目录不存在 → 也 WinError 267，而报错文本完全看不出是 cwd）。所以包里的文件只能写
`<STRATA:control>` / `<REPO>` 这类占位，**启动前**必须换成这台机器上真实存在的目录。

启动时使用 --prepare 源文件 运行时副本。成功时只输出组件版本，失败时保留旧副本。
旧的单路径接口只供已有的运行时副本使用。

⚠️ 2026-12-23: 这个函数会**就地写回**真实本机路径。不要对包内 services/compute/strata-*.json
   直接调用（会污染工作区/泄露用户名）。请先复制到 tmp 或 %LOCALAPPDATA%\\qqbot\\strata-runtime
   的运行时副本再调；启动 bat 已改成先复制再还原。
"""
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile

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
    from qqbot_paths import restore_strata_profile, strata_component_dir
except Exception as exc:  # noqa: BLE001
    print("[portable-profile] cannot import qqbot_paths: %s" % exc, file=sys.stderr)
    sys.exit(1)


def prepare(src, dst):
    control = Path(strata_component_dir("control"))
    if not (control / "bin/strata.cmd").is_file():
        raise ValueError("missing active Strata control/bin/strata.cmd")
    if src.resolve() == dst.resolve() or dst.resolve().parent == Path(HERE, "compute").resolve():
        raise ValueError("refusing to overwrite a packaged profile")
    data = json.loads(src.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict) or not data.get("cwd"):
        raise ValueError("profile requires cwd")
    dst.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dst.parent) as td:
        tmp = Path(td) / "profile.json"
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        restore_strata_profile(str(tmp))
        cfg = json.loads(tmp.read_text(encoding="utf-8"))
        active = {k: v for k, v in cfg.items() if not k.startswith("_")}
        if re.search(r"<STRATA:|<REPO>|\$\{REPO\}|%REPO%", json.dumps(active), re.I):
            raise ValueError("unresolved profile placeholder")
        if not Path(cfg["cwd"]).is_absolute() or not Path(cfg["cwd"]).is_dir():
            raise ValueError("invalid Strata working directory")
        args = cfg.get("args", [])
        if "--native" in args:
            pos = args.index("--native") + 1
            if pos >= len(args) or not Path(args[pos]).is_file():
                raise ValueError("local --native model file missing")
        if cfg.get("tokenizer") and not Path(cfg["tokenizer"]).exists():
            raise ValueError("local tokenizer missing")
        os.replace(tmp, dst)
    print(control.name)


def main(argv):
    if argv[:1] == ["--prepare"]:
        try:
            prepare(*map(Path, argv[1:]))
        except Exception as exc:
            print("[portable-profile] prepare failed: %s" % exc, file=sys.stderr)
            return 1
        return 0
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
    sys.exit(main(sys.argv[1:]))
