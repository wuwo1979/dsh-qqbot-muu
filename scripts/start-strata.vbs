' start-strata.vbs - windowless launcher for Strata (Qwen3.6-35B-A3B UD-Q4_K_XL) on 8080.
' Delegates the real work to start-strata.ps1 (VRAM preflight + mode flags + log).
' Usage: wscript start-strata.vbs [32k|fast|hq]
Option Explicit
Dim mode, sh, cmd, ps1
mode = "32k"
If WScript.Arguments.Count > 0 Then mode = WScript.Arguments(0)
ps1 = "F:\qqbot\scripts\start-strata.ps1"
Set sh = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """ -Mode " & mode
sh.Run cmd, 0, False
