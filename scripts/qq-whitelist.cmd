@echo off
REM qq-whitelist.cmd - wrapper for %QQBOT_ROOT%\scripts\qq-whitelist.py
REM Exit codes: 0 ok/up-to-date 10 need manual login 20 element missing 30 verify failed 40 network/page failed
chcp 65001 >nul
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

if not defined PY set "PY=%QQBOT_PY%"
set "SCRIPT=%QQBOT_ROOT%\scripts\qq-whitelist.py"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
"%PY%" -u "%SCRIPT%" %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
