@echo off
REM QQ whitelist: one-time login + update, in your normal desktop session.
REM   step 1 (only when cookies expired): headful Edge opens, scan the QR once
REM   step 2: headless run updates the server IP whitelist
REM Keep ASCII-only, and keep it location-independent (repo root = %~dp0..).
chcp 936 >nul
setlocal
set "ROOT=%~dp0.."
if not defined QQBOT_PYTHON (
  if exist "E:\Anaconda\envs\ai25\python.exe" (set "QQBOT_PYTHON=E:\Anaconda\envs\ai25\python.exe") else (set "QQBOT_PYTHON=python")
)
set "S=%ROOT%\scripts\qq-whitelist.py"
echo ============================================================
echo   QQ bot server-IP whitelist
echo   1) if you see a login page, scan the QR with the bot's QQ
echo   2) then it writes the current IPv4 into the whitelist
echo ============================================================
"%QQBOT_PYTHON%" -u "%S%" --login
set "RC1=%ERRORLEVEL%"
echo.
echo login step rc=%RC1%   (0 ok / 10 still need login / 40 network)
"%QQBOT_PYTHON%" -u "%S%"
set "RC2=%ERRORLEVEL%"
echo.
echo update step rc=%RC2%
echo log: %ROOT%\logs\qq-whitelist.log
pause
