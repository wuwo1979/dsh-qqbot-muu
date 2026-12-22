@echo off
REM qq-whitelist-login.cmd - one-click manual login for q.qq.com (then update IP whitelist)
REM Needs a real desktop session: an Edge window pops up, scan the QR with phone QQ.
REM Exit codes: 0 ok  10 need manual login  20 element missing  30 readback fail  40 network
chcp 936 >nul
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"


REM 2026-12-19: python is discovered, not hardcoded
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined PY set "PY=%QQBOT_PY%"
set "SCRIPT=%QQBOT_ROOT%\scripts\qq-whitelist.py"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
echo ============================================================
echo  QQ whitelist - manual login helper
echo  1) an Edge window opens on https://q.qq.com/#/
echo  2) scan the QR with phone QQ (account MuU / ľ)
echo  3) window is kept in front, screenshot every 20s, QR auto-refresh
echo  4) after login it continues to update the IP whitelist
echo ============================================================
"%PY%" -u "%SCRIPT%" --login --login-wait 300
set "RC=%ERRORLEVEL%"
echo.
echo exit code = %RC%   (0 ok / 10 need login / 20 element missing / 30 readback / 40 network)
if "%RC%"=="10" echo still not logged in: run this file again, or check phone QQ can scan (account MuU)
if "%RC%"=="0"  echo login + whitelist update finished, see %QQBOT_ROOT%\logs\qq-whitelist.log
echo.
pause
endlocal & exit /b %RC%
