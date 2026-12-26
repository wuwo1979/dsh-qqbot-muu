@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  elev-extra.cmd -- elevated extras, a single UAC prompt for all of them
REM #
REM #  What the elevated part does:
REM #    1) fan guard: apply-fan-gpu45.py locks the GPU fan curve at 45%
REM #    2) dump powercfg /a and /waketimers (both need elevation to read)
REM #    3) print the current power state
REM #
REM #  Log: %QQBOT_ROOT%\logs\elev-extra.log
REM #  A successful run ends with the line  ELEV_EXTRA_DONE rc=0
REM #
REM #  ASCII only: cmd.exe reads this file in the console codepage, so a
REM #  non-ASCII byte in a REM line can swallow the line after it.
REM ############################################################################

REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

echo.
echo   A UAC prompt will open. Approve it to continue.
echo   Log: %QQBOT_ROOT%\logs\elev-extra.log
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%QQBOT_ROOT%\scripts\elev-extra.ps1' -WindowStyle Hidden"

endlocal
exit /b 0
