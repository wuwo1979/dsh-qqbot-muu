' Hidden launcher for the wake-proxy supervisor (0 VRAM).
' Keep this file ASCII-only: WSH fails on a UTF-8 BOM / non-ANSI bytes and exits silently.
' 2026-12-19: repo root derived from this script's own location
On Error Resume Next
Dim fso, QQBOT_ROOT
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

Set sh = CreateObject("WScript.Shell")
sh.Run """" & QQBOT_ROOT & "\scripts\keepalive-wake-proxy.cmd" & """", 0, False
