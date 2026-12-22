@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  elev-extra.cmd    Ȩ񣨵һ UAC
REM #
REM #  £
REM #    1) ȣapply-fan-gpu45.py 45Կֶתٹ̶ 45%
REM #    2) µ powercfg /a  /waketimers 
REM #    3) ӡ״̬
REM #
REM #  ־%QQBOT_ROOT%\logs\elev-extra.log
REM #  ɹ־һ ELEV_EXTRA_DONE rc=0
REM ############################################################################

REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

echo.
echo    UAC Ȩڵ㡸ǡ
echo   ־%QQBOT_ROOT%\logs\elev-extra.log
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%QQBOT_ROOT%\scripts\elev-extra.ps1' -WindowStyle Hidden"

endlocal
exit /b 0
