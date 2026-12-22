' start_comfyui_8191.vbs - windowless launcher for ComfyUI on port 8191.
' ASCII only: WScript parses .vbs as ANSI, and non-ASCII comments can swallow
' the next line and break the script (seen 2026-12-22: invalid character at
' "On Error Resume Next").
' 2026-11-27: no cmd redirection (it fails silently under WMI/no-console
' sessions); python writes its own log (services\comfyui\run_comfy.py).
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
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "" & QQBOT_ROOT & "\\services\\comfyui\\ComfyUI"
sh.Run "" & GetPy() & " " & QQBOT_ROOT & "\\services\\comfyui\\run_comfy.py", 0, False
