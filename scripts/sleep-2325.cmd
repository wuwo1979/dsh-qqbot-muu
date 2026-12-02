@echo off
REM ============================================================
REM  23:25 定时休眠（S4 hibernate）
REM  计划任务：QQSleep2325（每天 23:25，主体=当前用户 InteractiveToken）
REM  Exception: no hibernate on Fri(5)/Sat(6) -- dorm keeps power on weekend nights.
REM
REM  为什么是 shutdown /h 而不是 /s：
REM    /s 走 S5 完全关机。S5 下主板只保留 5VSB，Windows 的唤醒定时器
REM    （WakeToRun / powercfg /waketimers）根本不会被执行，机器只能靠
REM    BIOS 的 RTC 闹钟开机；而 BIOS 的 alarm 没法从系统里改。
REM    用 S4 休眠：内存镜像写进 hiberfil.sys，电源管理仍然“活着”，
REM    ACPI 的唤醒定时器能把机器拉起来，07:30 的 QQBootWake 才能
REM    自己醒过来接着跑开机任务。
REM
REM  前置条件（由 install-schedule-tasks.ps1 做一次）：
REM    powercfg /hibernate on      -> 生成 C:\hiberfil.sys，/h 才可用
REM    powercfg RTCWAKE = 1        -> 允许唤醒定时器（交流电）
REM
REM  退出码：0 正常（S4 之后脚本尾部一般跑不到，属正常现象）
REM ============================================================
setlocal
set "LOG=F:\qqbot\logs\sleep.log"
if not exist "F:\qqbot\logs" mkdir "F:\qqbot\logs" >nul 2>&1

call :log "================ SLEEP 23:25 begin ================"
call :log "host=%COMPUTERNAME% user=%USERNAME%"
REM ---- 时间窗守卫（2026-11-26 复盘新增）----------------------------------
REM  任务带 StartWhenAvailable=true 时，错过的 23:25 会在下次开机后补跑；
REM  没有这层守卫，早上开机就会被直接休眠掉（今天的坑）。
REM  只允许 23 点执行；要手动测试就建 F:\qqbot\data\sleep-allow-anytime.flag
REM ---- weekend skip (2026-11-27): no hibernate on Fri/Sat nights --------------
REM  Dorm power stays on Fri/Sat; keep the box awake for long model jobs.
REM  Sun..Thu unchanged: 23:25 -> S4, 07:30 QQBootWake.
set "HH="
set "DOW="
set "HD="
for /f "usebackq delims=" %%t in (`powershell -NoProfile -Command "$d=Get-Date; '{0} {1}' -f $d.Hour,[int]$d.DayOfWeek"`) do set "HD=%%t"
for /f "tokens=1,2 delims= " %%h in ("%HD%") do (
    set "HH=%%h"
    set "DOW=%%i"
)
call :log "hour=%HH% dow=%DOW% (0=Sun 5=Fri 6=Sat) allowed=23, skip=5/6"
if exist "F:\qqbot\data\sleep-allow-anytime.flag" (
    call :log "override flag present -> ignore time window"
    goto :do_sleep
)
if "%DOW%"=="5" (
    call :log "SKIP weekend: 周五宿舍不断电，不自动休眠"
    call :log "================ SLEEP 23:25 skip ================"
    endlocal & exit /b 0
)
if "%DOW%"=="6" (
    call :log "SKIP weekend: 周六宿舍不断电，不自动休眠"
    call :log "================ SLEEP 23:25 skip ================"
    endlocal & exit /b 0
)
if "%HH%"=="23" goto :do_sleep
call :log "SKIP out-of-window: 不在 23 点，拒绝休眠（防止补跑把白天休眠掉）"
call :log "================ SLEEP 23:25 skip ================"
endlocal & exit /b 0

:do_sleep
call :log "action=shutdown /h /f  (S4 hibernate; wake timer QQBootWake 07:30)"

REM 先落日志再休眠：进了 S4 之后下面这行不一定写得完，属正常
call :log "requesting hibernate now"
shutdown /h /f
set "RC=%errorlevel%"
call :log "shutdown /h returned rc=%RC%"
call :log "================ SLEEP 23:25 end ================"
endlocal & exit /b 0

:log
>>"%LOG%" echo [%date% %time%] %~1
exit /b 0
