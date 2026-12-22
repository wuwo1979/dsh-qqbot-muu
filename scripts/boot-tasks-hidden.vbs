' boot-tasks-hidden.vbs - optional hidden wrapper for the QQBootWake task.
'
' The scheduled task normally runs "cmd /c boot-tasks.cmd" in an interactive
' session. This wrapper runs the same batch file with a hidden window.
' Use it only if you want to replace the task action; boot-tasks.cmd still
' works by itself.
'
' NOTE: ASCII only. WScript parses .vbs as ANSI; non-ASCII comments can
' swallow the next line and break the script (2026-12-22).
Option Explicit
On Error Resume Next
Dim fso, QQBOT_ROOT, sh, cmd
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
Set sh = CreateObject("WScript.Shell")
cmd = "cmd /c """ & QQBOT_ROOT & "\scripts\boot-tasks.cmd"""
sh.Run cmd, 0, False
Set sh = Nothing
