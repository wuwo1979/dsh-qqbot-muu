' start-gateway.vbs - hidden launcher for the local compute gateway (port 8090).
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
  If fso.FileExists(envRoot & "\services\gateway\start-gateway.bat") Then QQBOT_ROOT = envRoot
End If
If Not fso.FileExists(QQBOT_ROOT & "\services\gateway\start-gateway.bat") Then WScript.Quit 2
sh.Run """" & QQBOT_ROOT & "\services\gateway\start-gateway.bat""", 0, False
