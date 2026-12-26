@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  install-schedule.cmd    convenience wrapper: elevate + install schedule
REM #
REM #  Double-click it, then approve the UAC prompt. It only starts
REM #  install-schedule-tasks.ps1 with admin rights; all real work is there:
REM #    1) powercfg /hibernate on            without S4, shutdown /h fails
REM #    2) RTCWAKE(AC/DC)=1 for the timer    so the 07:30 WakeToRun fires
REM #    3) QQBootWake        07:30 daily + AtLogOn, WakeToRun=true -> boot-tasks.cmd
REM #    4) QQSleepReminder   23:20 daily -> sleep-reminder.ps1
REM #    5) QQSleep2325       23:25 daily -> sleep-2325.cmd (shutdown /h /f)
REM #    6) old DSH_Shutdown_2325 / DSH_Remind_2320: disabled only, never deleted
REM #    7) powercfg /a and /waketimers are dumped into %QQBOT_ROOT%\logs\
REM #
REM #  Log: %QQBOT_ROOT%\logs\install-schedule.log (UTF-8, usually 30-90 lines).
REM #       hibernate also costs disk space for hiberfil.sys.
REM #
REM #  ASCII only on purpose: this file must survive any console code page.
REM ############################################################################

REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

echo.
echo   A UAC prompt will appear. Approve it to continue.
echo.
echo   Will enable: hibernate (S4) + wake timers + 3 scheduled tasks + disable 2 old ones
echo   Log: %QQBOT_ROOT%\logs\install-schedule.log
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%QQBOT_ROOT%\scripts\install-schedule-tasks.ps1' -WindowStyle Hidden"

echo  [note] the install runs elevated, in its own hidden window.
echo           Nothing is printed here if you dismiss the UAC prompt.
echo           Check %QQBOT_ROOT%\logs\install-schedule.log for INSTALL_DONE.
echo.

endlocal
exit /b 0
