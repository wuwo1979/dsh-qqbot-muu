@echo off
REM ============================================================
REM  ѡűȫػ shutdown /s   ĬϲҪã
REM
REM  ΪʲôĬϲ /s
REM  /s  S5ػS5 ״̬ Windows Դȫ˳
REM  ƻ WakeToRunpowercfg /waketimers ᱻԴִУ
REM  07:30 ĻѶʱڰ衣S5 Զֻܿ BIOS  RTC
REM  alarmҪ BIOS ﰴ F2 ãűĲˡ
REM
REM  ԣƽʱ sleep-2325.cmdS4  + Ѷʱ
REM  ֹֻű
REM    - ڻԱߣϻֶԴ
REM    - Ҫʱϵ硢άӲҪԶ
REM
REM  ԲҪѱűӽʱ񡿣 07:30 вѡ
REM ============================================================
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set "LOG=%QQBOT_ROOT%\logs\sleep.log"
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1
>>"%LOG%" echo [%date% %time%] MANUAL shutdown /s /f /t 0 (S5, will NOT auto-wake)
shutdown /s /f /t 0
