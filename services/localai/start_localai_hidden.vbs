' Start the LocalAI service hidden (no console window) at logon.
' Registered under HKCU\Software\Microsoft\Windows\CurrentVersion\Run as
' value "LocalAI".
' 2026-12-22: QQBOT_ROOT was used but never defined. Resolve the repo root
' from this script's own location, and only trust the env var when it has
' the batch file.
' ASCII only: WScript parses .vbs as ANSI; non-ASCII comments can break it.
Option Explicit
On Error Resume Next
Dim fso, QQBOT_ROOT, envRoot, sh
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
envRoot = sh.ExpandEnvironmentStrings("%QQBOT_ROOT%")
If envRoot = "%QQBOT_ROOT%" Then envRoot = ""
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName)))
If Len(envRoot) > 0 Then
  If fso.FileExists(envRoot & "\services\localai\start_localai.bat") Then QQBOT_ROOT = envRoot
End If
If Not fso.FileExists(QQBOT_ROOT & "\services\localai\start_localai.bat") Then WScript.Quit 2
sh.Run """" & QQBOT_ROOT & "\services\localai\start_localai.bat""", 0, False
