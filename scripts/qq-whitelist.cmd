@echo off
REM qq-whitelist.cmd - wrapper for F:\qqbot\scripts\qq-whitelist.py
REM Exit codes: 0 ok/up-to-date 10 need manual login 20 element missing 30 verify failed 40 network/page failed
chcp 65001 >nul
setlocal
set "PY=E:\Anaconda\envs\ai25\python.exe"
set "SCRIPT=F:\qqbot\scripts\qq-whitelist.py"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
"%PY%" -u "%SCRIPT%" %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
