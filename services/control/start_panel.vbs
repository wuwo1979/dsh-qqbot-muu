' start_panel.vbs - windowless launcher for the QQBot control panel (8197).
' 2026-12-03: do not build a cmd /c redirection line here (nested quotes broke
' it and python never started). Run python directly; panel.py writes its own
' control-panel.log.
' ASCII only: WScript parses .vbs as ANSI; non-ASCII comments can break it.
Option Explicit
On Error Resume Next
Dim fso, QQBOT_ROOT
On Error GoTo 0
Set fso = CreateObject("Scripting.FileSystemObject")
QQBOT_ROOT = fso.GetParentFolderName(WScript.ScriptFullName)
Do While Len(QQBOT_ROOT) > 3
  If fso.FolderExists(QQBOT_ROOT & "\scripts") And fso.FolderExists(QQBOT_ROOT & "\config") Then Exit Do
  QQBOT_ROOT = fso.GetParentFolderName(QQBOT_ROOT)
Loop

Function GetPy()
  Dim p
  GetPy = "python"
  p = QQBOT_ROOT & "\.venv-draw\Scripts\python.exe"
  If fso.FileExists(p) Then GetPy = p
End Function
Function GetPyw()
  Dim q
  GetPyw = "pythonw"
  q = QQBOT_ROOT & "\.venv-draw\Scripts\pythonw.exe"
  If fso.FileExists(q) Then GetPyw = q
End Function
Dim sh, cmd
Set sh = CreateObject("WScript.Shell")
cmd = """" & GetPy() & """ " & QQBOT_ROOT & "\\services\\control\\panel.py"
sh.Run cmd, 0, False
