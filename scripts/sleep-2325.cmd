@echo off
REM ============================================================
REM  23:25 ʱߣS4 hibernate
REM  ƻQQSleep2325ÿ 23:25=ǰû InteractiveToken
REM  Exception: no hibernate on Fri(5)/Sat(6) -- dorm keeps power on weekend nights.
REM
REM  Ϊʲô shutdown /h  /s
REM    /s  S5 ȫػS5 ֻ 5VSBWindows ĻѶʱ
REM    WakeToRun / powercfg /waketimersᱻִУֻܿ
REM    BIOS  RTC ӿ BIOS  alarm ûϵͳġ
REM     S4 ߣڴ澵д hiberfil.sysԴȻš
REM    ACPI ĻѶʱܰѻ07:30  QQBootWake 
REM    Լѹܿ
REM
REM  ǰ install-schedule-tasks.ps1 һΣ
REM    powercfg /hibernate on      ->  C:\hiberfil.sys/h ſ
REM    powercfg RTCWAKE = 1        -> Ѷʱ磩
REM
REM  ˳룺0 S4 ֮űβһܲ
REM ============================================================
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set "LOG=%QQBOT_ROOT%\logs\sleep.log"
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1

call :log "================ SLEEP 23:25 begin ================"
call :log "host=%COMPUTERNAME% user=%USERNAME%"
REM ---- one-night skip flag (2026-12-16) -----------------------------------
REM  The 23:20 reminder window has a "skip tonight" button; it writes
REM  %QQBOT_ROOT%\data\sleep-skip-tonight.flag whose content is yyyy-MM-dd.
REM  Only a flag whose date equals today skips tonight; the flag is deleted
REM  once consumed, so tomorrow's 23:25 hibernate behaves as usual.
set "SKIPFLAG=%QQBOT_ROOT%\data\sleep-skip-tonight.flag"
if not exist "%SKIPFLAG%" goto :skip_check_done
set "TODAY="
for /f "usebackq delims=" %%d in (`powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd')"`) do set "TODAY=%%d"
set "FLAGDATE="
set /p FLAGDATE=<"%SKIPFLAG%"
if not "%FLAGDATE%"=="%TODAY%" goto :skip_flag_stale
call :log "SKIP: user chose skip tonight at 23:20 reminder (flag=%FLAGDATE%)"
del "%SKIPFLAG%" >nul 2>&1
call :log "================ SLEEP 23:25 skip ================"
endlocal & exit /b 0
:skip_flag_stale
call :log "stale skip flag ignored and removed (flag=%FLAGDATE% today=%TODAY%)"
del "%SKIPFLAG%" >nul 2>&1
:skip_check_done
REM ---- ʱ䴰2026-11-26 ----------------------------------
REM   StartWhenAvailable=true ʱ 23:25 ´οܣ
REM  ûϿͻᱻֱߵĿӣ
REM  ֻ 23 ִУҪֶԾͽ %QQBOT_ROOT%\data\sleep-allow-anytime.flag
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
if exist "%QQBOT_ROOT%\data\sleep-allow-anytime.flag" (
    call :log "override flag present -> ignore time window"
    goto :do_sleep
)
if "%DOW%"=="5" (
    call :log "SKIP weekend: ᲻ϵ磬Զ"
    call :log "================ SLEEP 23:25 skip ================"
    endlocal & exit /b 0
)
if "%DOW%"=="6" (
    call :log "SKIP weekend: ᲻ϵ磬Զ"
    call :log "================ SLEEP 23:25 skip ================"
    endlocal & exit /b 0
)
if "%HH%"=="23" goto :do_sleep
call :log "SKIP out-of-window:  23 㣬ܾߣֹܰѰߵ"
call :log "================ SLEEP 23:25 skip ================"
endlocal & exit /b 0

:do_sleep
call :log "action=shutdown /h /f  (S4 hibernate; wake timer QQBootWake 07:30)"

REM ־ߣ S4 ֮вһд꣬
call :log "requesting hibernate now"
shutdown /h /f
set "RC=%errorlevel%"
call :log "shutdown /h returned rc=%RC%"
call :log "================ SLEEP 23:25 end ================"
endlocal & exit /b 0

:log
>>"%LOG%" echo [%date% %time%] %~1
exit /b 0
