@echo off
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

cd /d %QQBOT_ROOT%
echo FanGuard watchdog: GPU above 60C switches to the active(task) profile,
echo   at or below 52C back to daily, anything between stays where it is.
echo Log: %QQBOT_ROOT%\logs\fan.log
echo Closing this window stops the watchdog.
pythonw scripts\fan-mode.py --watch
if errorlevel 1 python scripts\fan-mode.py --watch