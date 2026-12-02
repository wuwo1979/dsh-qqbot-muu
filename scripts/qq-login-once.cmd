@echo off
REM ============================================================================
REM  QQ open-platform login helper (2026-12-01)
REM  Opens the Edge window; scan the QR code with your phone once.
REM  After login it automatically writes the current public IP into the bot
REM  IP whitelist. Waits up to 10 minutes for the scan.
REM
REM  Portable: repo root is derived from this script's location.
REM  Python: QQBOT_PYTHON env > conda env if present > python on PATH.
REM ============================================================================
chcp 65001 >nul
setlocal
set "ROOT=%~dp0.."
if not defined QQBOT_PYTHON (
  if exist "E:\Anaconda\envs\ai25\python.exe" (set "QQBOT_PYTHON=E:\Anaconda\envs\ai25\python.exe") else (set "QQBOT_PYTHON=python")
)
"%QQBOT_PYTHON%" -u "%ROOT%\scripts\qq-whitelist.py" --login
echo.
echo exit code: %ERRORLEVEL%  (0=ok 10=not logged in 20=element missing 30=verify fail 40=network)
pause
