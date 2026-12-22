' start-strata.vbs - windowless launcher for Strata (Qwen3.6-35B-A3B UD-Q4_K_XL) on 8080.
' Delegates the real work to start-strata.ps1 (VRAM preflight + mode flags + log).
' Usage: wscript start-strata.vbs [32k|fast|hq]
' 2026-12-19: repo root derived from this script's own location
' 2026-12-22: Option Explicit must come before executable statements; the
' ps1 path had been mangled into a literal " & QQBOT_ROOT & " string.
' ASCII only: WScript parses .vbs as ANSI; non-ASCII comments can break it.
Option Explicit
On Error Resume Next
Dim fso, QQBOT_ROOT
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
Dim mode, sh, cmd, ps1
mode = "32k"
If WScript.Arguments.Count > 0 Then mode = WScript.Arguments(0)
ps1 = QQBOT_ROOT & "\scripts\start-strata.ps1"
Set sh = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """ -Mode " & mode
sh.Run cmd, 0, False
