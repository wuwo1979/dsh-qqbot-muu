' 隐藏启动网络监听（无控制台窗口），由 HKCU Run 调用
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""F:\qqbot\scripts\watch-network.ps1""", 0, False
