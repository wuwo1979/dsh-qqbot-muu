@echo off
REM ============================================================
REM  可选脚本：完全关机 shutdown /s  —— 默认不要用！
REM
REM  【为什么默认不用 /s】
REM  /s 进入的是 S5（软关机）。S5 状态下 Windows 电源管理完全退出，
REM  计划任务里的 WakeToRun、powercfg /waketimers 都不会被电源管理执行，
REM  07:30 的唤醒定时器等于摆设。S5 下想自动开机只能靠 BIOS 的 RTC
REM  alarm，而那玩意要在 BIOS 里按 F2 设置，脚本改不了。
REM
REM  所以：平时用 sleep-2325.cmd（S4 休眠 + 唤醒定时器）。
REM  只有下面这种情况才手工跑这个脚本：
REM    - 你人在机器旁边，早上会手动按电源键；
REM    - 或者要长时间断电、维护硬件，不需要自动开机。
REM
REM  【绝对不要把本脚本接进定时任务】，否则 07:30 叫不醒。
REM ============================================================
set "LOG=F:\qqbot\logs\sleep.log"
if not exist "F:\qqbot\logs" mkdir "F:\qqbot\logs" >nul 2>&1
>>"%LOG%" echo [%date% %time%] MANUAL shutdown /s /f /t 0 (S5, will NOT auto-wake)
shutdown /s /f /t 0
