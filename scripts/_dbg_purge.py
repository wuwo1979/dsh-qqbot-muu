# -*- coding: utf-8 -*-
import ctypes
from ctypes import wintypes
import sys
sys.path.insert(0, r"F:\qqbot\scripts")
import importlib.util
spec = importlib.util.spec_from_file_location("ps", r"F:\qqbot\scripts\purge-standby.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

print("admin", ctypes.windll.shell32.IsUserAnAdmin())
for priv in ("SeProfileSingleProcessPrivilege", "SeIncreaseQuotaPrivilege", "SeDebugPrivilege"):
    print(priv, m.enable_privilege(priv), ctypes.get_last_error())
print("status", m.purge())
print("status16", hex(m.purge() & 0xFFFFFFFF))
