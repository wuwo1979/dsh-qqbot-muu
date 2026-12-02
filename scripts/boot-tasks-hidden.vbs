' boot-tasks-hidden.vbs  ——  可选：让 QQBootWake 完全不闪黑框
'
' 默认 QQBootWake 的动作是 cmd /c boot-tasks.cmd，用 InteractiveToken 跑，
' 会短暂看到一个控制台窗口（跑完自己关）。介意的话：
'   1) 计划任务里把动作改成 wscript.exe //nologo "F:\qqbot\scripts\boot-tasks-hidden.vbs"
'   2) 参数留空，起始于 F:\qqbot\scripts
' 效果一样：boot-tasks.cmd 照跑，日志照写，只是没有窗口。
'
' 注意：这个文件只是"备选"，不装也能用；别删 boot-tasks.cmd。

Option Explicit

Dim sh, cmd
Set sh = CreateObject("WScript.Shell")
cmd = "cmd /c """ & "F:\qqbot\scripts\boot-tasks.cmd" & """"

' 0 = 隐藏窗口, False = 不等它结束
sh.Run cmd, 0, False

Set sh = Nothing
