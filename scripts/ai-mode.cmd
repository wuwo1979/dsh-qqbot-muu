@echo off
REM Toggle the assistant mode: ai-mode status ^| hybrid ^| local ^| lite ^| restart
REM ASCII only: cmd.exe reads this file in the console codepage, and a non-ASCII
REM byte in a REM line can swallow the line after it.
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

set PYTHONIOENCODING=utf-8
"%QQBOT_PY%" %QQBOT_ROOT%\scripts\ai-mode.py %*
endlocal
