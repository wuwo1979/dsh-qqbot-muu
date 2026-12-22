# -*- coding: utf-8 -*-
from pathlib import Path
import ctypes
from ctypes import wintypes
import sys
sys.path.insert(0, str(REPO / "scripts"))
import importlib.util
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推
spec = importlib.util.spec_from_file_location("ps", str(REPO / "scripts" / "purge-standby.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

print("admin", ctypes.windll.shell32.IsUserAnAdmin())
for priv in ("SeProfileSingleProcessPrivilege", "SeIncreaseQuotaPrivilege", "SeDebugPrivilege"):
    print(priv, m.enable_privilege(priv), ctypes.get_last_error())
print("status", m.purge())
print("status16", hex(m.purge() & 0xFFFFFFFF))
