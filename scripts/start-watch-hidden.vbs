' Hidden launcher for watch-network.ps1 (registered in HKCU Run).
' ASCII only: WScript parses .vbs as ANSI; non-ASCII comments can break it.
' 2026-12-19: repo root derived from this script's own location
On Error Resume Next
Dim fso, QQBOT_ROOT
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & QQBOT_ROOT & "\scripts\watch-network.ps1" & """", 0, False
