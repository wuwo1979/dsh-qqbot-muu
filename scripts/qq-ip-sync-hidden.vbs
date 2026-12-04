' 开机静默自检：出口 IP 变了就自动改机器人白名单（不弹窗、不扫码）
' 由 Startup 文件夹的快捷方式在登录时调用；失败只写 logs\qq-ip-sync.log
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "F:\qqbot"
sh.Run """E:\Anaconda\envs\ai25\python.exe"" -u ""F:\qqbot\scripts\qq-ip-sync.py"" --sync", 0, False
