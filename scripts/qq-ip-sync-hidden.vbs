' Silent boot-time check: if the egress IP changed, update the bot whitelist
' (no popup, no QR scan). Called by the Startup shortcut; failures only go to
' logs\qq-ip-sync.log.
' 2026-12-19: repo root derived from this script's own location.
' NOTE: ASCII only. WScript parses .vbs as ANSI; non-ASCII comments can break
' the script.
On Error Resume Next
Dim fso, QQBOT_ROOT
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))

Function GetPy()
  Dim p
  GetPy = "python"
  p = QQBOT_ROOT & "\.venv-draw\Scripts\python.exe"
  If fso.FileExists(p) Then GetPy = p
End Function


Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = QQBOT_ROOT
sh.Run """" & GetPy() & """ -u """ & QQBOT_ROOT & "\scripts\qq-ip-sync.py" & """ --sync", 0, False
