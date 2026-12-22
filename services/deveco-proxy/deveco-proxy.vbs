' deveco-proxy watchdog (no window). Run from the repo or a shortcut to it.
' ASCII only: WScript parses .vbs as ANSI; non-ASCII comments can break it.
'
' Why: the 8010 proxy used to be started ad hoc; closing the terminal or
' restarting DSH made it disappear and every DSH call failed with
' ECONNREFUSED 127.0.0.1:8010.
'
' Behavior: start node -> wait for it to exit -> after 5s check whether
' another instance is already listening on 8010. If yes, exit; if not,
' start it again. Each start/exit writes a line to watchdog.log.
' 2026-12-22: resolve QQBOT_ROOT from this file's location (it was used but
' never defined) and stop hardcoding F:\nodejs\node.exe; use QQBOT_NODE or
' node.exe from PATH.
Option Explicit

Dim sh, fso, cmd, rc, f, ts, nodeExe, envRoot, QQBOT_ROOT

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
envRoot = sh.ExpandEnvironmentStrings("%QQBOT_ROOT%")
If envRoot = "%QQBOT_ROOT%" Then envRoot = ""
QQBOT_ROOT = fso.GetParentFolderName(fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName)))
If Len(envRoot) > 0 Then
  If fso.FileExists(envRoot & "\services\deveco-proxy\server.mjs") Then QQBOT_ROOT = envRoot
End If
If Not fso.FileExists(QQBOT_ROOT & "\services\deveco-proxy\server.mjs") Then WScript.Quit 2
nodeExe = sh.ExpandEnvironmentStrings("%QQBOT_NODE%")
If nodeExe = "%QQBOT_NODE%" Then nodeExe = "node.exe"
cmd = """" & nodeExe & """ """ & QQBOT_ROOT & "\services\deveco-proxy\server.mjs"""

Sub Log(msg)
  Dim ts
  ts = Year(Now) & "-" & Right("0" & Month(Now), 2) & "-" & Right("0" & Day(Now), 2) & " " & _
       Right("0" & Hour(Now), 2) & ":" & Right("0" & Minute(Now), 2) & ":" & Right("0" & Second(Now), 2)
  On Error Resume Next
  Set f = fso.OpenTextFile("" & QQBOT_ROOT & "\\services\\deveco-proxy\\watchdog.log", 8, True)
  f.WriteLine "[" & ts & "] " & msg
  f.Close
  On Error GoTo 0
End Sub

Do
  Log "start node"
  sh.Run cmd, 0, True
  Log "node exited, wait 5s"
  WScript.Sleep 5000
  rc = sh.Run("cmd /c netstat -ano | findstr LISTENING | findstr "":8010""", 0, True)
  If rc = 0 Then
    Log "port 8010 already served by another instance, watchdog exits"
    Exit Do
  End If
  Log "port 8010 free, restarting"
Loop
