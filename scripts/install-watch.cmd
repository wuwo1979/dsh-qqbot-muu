@echo off
REM Register/unregister the network watcher (HKCU Run, current user, NO admin).
REM Usage: install-watch.cmd           -> register + start hidden watcher
REM        install-watch.cmd remove    -> remove autostart
chcp 65001 >nul
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set "RUNKEY=HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
set "VAL=QQWhitelistWatch"
set "CMD=wscript.exe \"%QQBOT_ROOT%\scripts\start-watch-hidden.vbs\""

if /I "%~1"=="remove" goto remove
if /I "%~1"=="uninstall" goto remove

reg add "%RUNKEY%" /v %VAL% /t REG_SZ /d "%CMD%" /f
if errorlevel 1 (
  echo [FAILED] reg add failed
  exit /b 1
)
echo [OK] autostart registered: %VAL%
echo     value: %CMD%
echo starting watcher now (hidden window) ...
start "" wscript.exe "%QQBOT_ROOT%\scripts\start-watch-hidden.vbs"
echo [OK] watcher start attempted, log: %QQBOT_ROOT%\logs\watch-network.log
exit /b 0

:remove
reg delete "%RUNKEY%" /v %VAL% /f >nul 2>&1
echo [OK] autostart removed: %VAL%
exit /b 0
