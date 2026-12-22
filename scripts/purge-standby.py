# -*- coding: utf-8 -*-
"""purge-standby.py —— 直接调用 NtSetSystemInformation(MemoryPurgeStandbyList) 清空待机列表。

改动（2026-11-27）：
  - 读待机列表改用 PDH 原生接口，不再 subprocess 调 powershell.exe
    （原实现每次会在 pythonw 下弹出一个控制台窗口，两次采样就是两次闪烁）
  - 增加阈值判断：待机列表低于 --min-gb 时直接退出，不做无意义的清缓存
需管理员权限（计划任务以 Highest 运行）。日志: F:\\qqbot\\logs\\standby-purge.log
用法: python purge-standby.py [--quiet] [--min-gb 4]
"""
from pathlib import Path
import ctypes
import os
import sys
import time
from ctypes import wintypes
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

LOG = str(REPO / "logs" / "standby-purge.log")
STATUS_SUCCESS = 0
MB = 1048576.0

system_info = ctypes.WinDLL("ntdll").NtSetSystemInformation
pdh = ctypes.WinDLL("pdh")

PDH_FMT_DOUBLE = 0x00000200
COUNTER_PATH = "\\Memory\\Standby Cache Normal Priority Bytes"


class PDH_FMT_COUNTERVALUE(ctypes.Structure):
    _fields_ = [("CStatus", wintypes.DWORD), ("doubleValue", ctypes.c_double)]


def mem_status():
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

    ms = MEMORYSTATUSEX()
    ms.dwLength = ctypes.sizeof(ms)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms))
    return ms


def standby_mb() -> float:
    """用 PDH 进程内读性能计数器，不产生任何子进程/窗口。"""
    query = wintypes.HANDLE()
    counter = wintypes.HANDLE()
    try:
        if pdh.PdhOpenQueryW(None, 0, ctypes.byref(query)) != 0:
            raise OSError("PdhOpenQuery failed")
        # AddEnglishCounter 避免中文系统上英文计数器名匹配不到
        if pdh.PdhAddEnglishCounterW(query, COUNTER_PATH, 0, ctypes.byref(counter)) != 0:
            raise OSError("PdhAddEnglishCounter failed")
        if pdh.PdhCollectQueryData(query) != 0:
            raise OSError("PdhCollectQueryData failed")
        val = PDH_FMT_COUNTERVALUE()
        if pdh.PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE, None, ctypes.byref(val)) != 0:
            raise OSError("PdhGetFormattedCounterValue failed")
        return val.doubleValue / MB
    except Exception:
        ms = mem_status()
        return (ms.ullTotalPhys - ms.ullAvailPhys) / MB
    finally:
        if query:
            pdh.PdhCloseQuery(query)


def enable_privilege(name: str = "SeProfileSingleProcessPrivilege") -> bool:
    adv32 = ctypes.WinDLL("advapi32", use_last_error=True)
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)

    class LUID(ctypes.Structure):
        _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]

    class LUID_AND_ATTRIBUTES(ctypes.Structure):
        _fields_ = [("Luid", LUID), ("Attributes", wintypes.DWORD)]

    class TOKEN_PRIVILEGES(ctypes.Structure):
        _fields_ = [("PrivilegeCount", wintypes.DWORD), ("Privileges", LUID_AND_ATTRIBUTES * 1)]

    adv32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    adv32.OpenProcessToken.restype = wintypes.BOOL
    adv32.LookupPrivilegeValueW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.POINTER(LUID)]
    adv32.LookupPrivilegeValueW.restype = wintypes.BOOL
    adv32.AdjustTokenPrivileges.argtypes = [wintypes.HANDLE, wintypes.BOOL, ctypes.POINTER(TOKEN_PRIVILEGES),
                                            wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p]
    adv32.AdjustTokenPrivileges.restype = wintypes.BOOL
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]

    token = wintypes.HANDLE()
    if not adv32.OpenProcessToken(k32.GetCurrentProcess(), 0x0020 | 0x0008, ctypes.byref(token)):
        return False
    luid = LUID()
    if not adv32.LookupPrivilegeValueW(None, name, ctypes.byref(luid)):
        k32.CloseHandle(token)
        return False
    tp = TOKEN_PRIVILEGES()
    tp.PrivilegeCount = 1
    tp.Privileges[0].Luid = luid
    tp.Privileges[0].Attributes = 0x00000002  # SE_PRIVILEGE_ENABLED
    ok = bool(adv32.AdjustTokenPrivileges(token, False, ctypes.byref(tp), 0, None, None))
    k32.CloseHandle(token)
    return ok


def purge() -> int:
    enable_privilege()
    cmd = ctypes.c_uint(4)  # MemoryPurgeStandbyList
    system_info.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong]
    system_info.restype = ctypes.c_long
    status = system_info(80, ctypes.byref(cmd), ctypes.sizeof(cmd))  # SystemMemoryListInformation = 80
    return int(status)


def main() -> int:
    quiet = "--quiet" in sys.argv
    min_gb = 8.0
    for i, a in enumerate(sys.argv):
        if a == "--min-gb" and i + 1 < len(sys.argv):
            try:
                min_gb = float(sys.argv[i + 1])
            except ValueError:
                pass

    before = standby_mb()
    if before < min_gb * 1024:
        if not quiet:
            print("standby %.0fMB below %.1fGB, skip" % (before, min_gb))
        return 0

    st = purge()
    time.sleep(1)
    after = standby_mb()
    line = "%s purge status=%d standby %.0fMB -> %.0fMB (freed %.0fMB)\n" % (
        time.strftime("%Y-%m-%d %H:%M:%S"), st, before, after, before - after)
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass
    if not quiet:
        print(line.strip())
    return 0 if st == STATUS_SUCCESS else 1


if __name__ == "__main__":
    sys.exit(main())
