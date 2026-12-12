' Hidden launcher for the wake-proxy supervisor (0 VRAM).
' Keep this file ASCII-only: WSH fails on a UTF-8 BOM / non-ANSI bytes and exits silently.
Set sh = CreateObject("WScript.Shell")
sh.Run """F:\qqbot\scripts\keepalive-wake-proxy.cmd""", 0, False
