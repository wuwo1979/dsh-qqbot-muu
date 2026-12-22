@echo off
rem 2026-12-12: this used to run --release --release --idle, which reloaded FanControl
rem three times and left the fan at the medium step instead of daily. Now daily is
rem applied once, only after the port is really down.
rem Keep this file ASCII-only (cmd reads it in the OEM codepage; UTF-8 Chinese
rem comments get split into bogus commands).
rem Stop whatever holds 127.0.0.1:8180, INCLUDING its children.
rem Why not "taskkill /im strata.exe": "strata serve" keeps a wrapper process that owns the
rem listening socket; killing only the engine leaves the port open, the next model's request
rem lands on a dead wrapper and the client sees "connection closed". So kill by port, with /t.

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
REM 2026-12-19: repo root = walk up from this script dir until config\ and scripts\ exist
if defined QQBOT_ROOT goto :qqbot_root_ok
set "_QQR=0"
pushd "%~dp0" >nul 2>&1
:qqbot_find_root
if exist "config\" if exist "scripts\" goto :qqbot_root_ok_cd
set /a _QQR+=1
if %_QQR% GEQ 5 goto :qqbot_root_ok_cd
pushd ".." >nul 2>&1
goto :qqbot_find_root
:qqbot_root_ok_cd
set "QQBOT_ROOT=%CD%"
popd >nul 2>&1
if exist "%QQBOT_ROOT%\config" goto :qqbot_root_ok
set "QQBOT_ROOT=%~dp0."
for %%I in ("%QQBOT_ROOT%") do set "QQBOT_ROOT=%%~fI"
:qqbot_root_ok
REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
REM python: env var, then the bundled venv, then PATH
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
if not defined QQBOT_PYW set "QQBOT_PYW=pythonw"
set "PORT=8180"
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /C:"127.0.0.1:%PORT%" ^| findstr /C:"LISTENING"') do (
  echo [compute] %DATE% %TIME% stop pid=%%a on %PORT% >> %QQBOT_ROOT%\logs\strata-launch.log
  taskkill /f /t /pid %%a >> %QQBOT_ROOT%\logs\strata-launch.log 2>&1
)
start "" /min "%QQBOT_PY%" "%QQBOT_ROOT%\scripts\fan-mode.py" --idle
