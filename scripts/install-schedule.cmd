@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  install-schedule.cmd  ——  一次 UAC 装完所有定时任务
REM #
REM #  双击 / 命令行跑这个，然后在弹框上点「是（允许）」。
REM #  提权后由 install-schedule-tasks.ps1 做：
REM #    1) powercfg /hibernate on            打开休眠（S4），没有它 shutdown /h 会失败
REM #    2) 允许唤醒定时器 RTCWAKE(AC/DC)=1   否则 07:30 的 WakeToRun 不会真唤醒
REM #    3) 建 QQBootWake    每天 07:30 + 登录时，WakeToRun=true -> boot-tasks.cmd
REM #    4) 建 QQSleepReminder 每天 23:20 -> sleep-reminder.ps1
REM #    5) 建 QQSleep2325     每天 23:25 -> sleep-2325.cmd（shutdown /h /f）
REM #    6) 停用旧任务 DSH_Shutdown_2325 / DSH_Remind_2320（只 Disable，没删）
REM #    7) 导出 powercfg /a 和 /waketimers 到 F:\qqbot\logs\
REM #
REM #  日志：F:\qqbot\logs\install-schedule.log（UTF-8，运行约 30~90 秒，
REM #        hiberfil.sys 要按内存比例占盘，第一次会慢）
REM ############################################################################

echo.
echo  即将弹出 UAC 提权窗口 —— 请点「是」或「允许」。
echo.
echo  提权脚本会：开休眠(S4) + 允许唤醒定时器 + 建 3 个计划任务 + 停用 2 个旧任务
echo  日志：F:\qqbot\logs\install-schedule.log
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','F:\qqbot\scripts\install-schedule-tasks.ps1' -WindowStyle Hidden"

echo  [已发起] 提权窗口是隐藏运行的，不会自己冒出来。
echo           没看到 UAC 弹框就找任务栏闪的盾牌图标（可能被别的窗口挡住）。
echo           跑完看 F:\qqbot\logs\install-schedule.log 最后一行是不是 INSTALL_DONE。
echo.

endlocal
exit /b 0
