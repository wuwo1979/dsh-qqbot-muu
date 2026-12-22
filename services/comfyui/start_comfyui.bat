@echo off
REM ComfyUI local image backend - port 8190 (project default)
REM Started on demand by %QQBOT_ROOT%\services\compute guard; or run manually.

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

REM 2026-12-20: launch moved AFTER root discovery (it used to sit at the top, so it ran
REM   with an empty QQBOT_ROOT). Also dropped the up-one-level root jump: the walk-up
REM   above already lands on a dir that really has config\ + scripts\, so jumping again
REM   only walked QQBOT_ROOT out of the repo. Fixed the typo "cd \d" -> "cd /d".
cd /d "%QQBOT_ROOT%\services\comfyui\ComfyUI"
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs"
"%QQBOT_PY%" main.py --listen 127.0.0.1 --port 8190 --disable-auto-launch --preview-method none >> "%QQBOT_ROOT%\logs\comfyui.log" 2>&1