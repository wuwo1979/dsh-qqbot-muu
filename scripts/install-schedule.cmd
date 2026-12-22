@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  install-schedule.cmd    һ UAC װжʱ
REM #
REM #  ˫ / Ȼڵϵ㡸ǣ
REM #  Ȩ install-schedule-tasks.ps1 
REM #    1) powercfg /hibernate on            ߣS4û shutdown /h ʧ
REM #    2) Ѷʱ RTCWAKE(AC/DC)=1    07:30  WakeToRun 滽
REM #    3)  QQBootWake    ÿ 07:30 + ¼ʱWakeToRun=true -> boot-tasks.cmd
REM #    4)  QQSleepReminder ÿ 23:20 -> sleep-reminder.ps1
REM #    5)  QQSleep2325     ÿ 23:25 -> sleep-2325.cmdshutdown /h /f
REM #    6) ͣþ DSH_Shutdown_2325 / DSH_Remind_2320ֻ Disableûɾ
REM #    7)  powercfg /a  /waketimers  %QQBOT_ROOT%\logs\
REM #
REM #  ־%QQBOT_ROOT%\logs\install-schedule.logUTF-8Լ 30~90 룬
REM #        hiberfil.sys Ҫڴռ̣һλ
REM ############################################################################

REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

echo.
echo   UAC Ȩ  㡸ǡ
echo.
echo  Ȩű᣺(S4) + Ѷʱ +  3 ƻ + ͣ 2 
echo  ־%QQBOT_ROOT%\logs\install-schedule.log
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%QQBOT_ROOT%\scripts\install-schedule-tasks.ps1' -WindowStyle Hidden"

echo  [ѷ] ȨеģԼð
echo           û UAC Ķͼܱ꣨Ĵڵס
echo           꿴 %QQBOT_ROOT%\logs\install-schedule.log һǲ INSTALL_DONE
echo.

endlocal
exit /b 0
