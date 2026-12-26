@echo off
setlocal
rem Qwen4/3.6-35B-A3B UD-Q4_K_XL (21.3GB GGUF) on port 8180 (internal).
rem Serves our own profile copy with max-context 349525 (1M / 3) + expert-cache auto.
rem 8080 is the wake proxy (always listening) and forwards here; 8090 is the gateway.
rem "strata serve" runs in the foreground, so this console lives exactly as long as the server.
rem Keep this file ASCII-only (cmd reads it in the OEM codepage).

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
call "%~dp0prepare-strata-profile.cmd" "strata-qwen4-ud-341k.json"
if errorlevel 1 exit /b 6
start "" /min "%QQBOT_PY%" "%QQBOT_ROOT%\scripts\fan-mode.py" --task --minutes 30
call "%STRATA_CLI%" serve --profile "%STRATA_PROFILE%" --host 127.0.0.1 --port 8180 >> "%QQBOT_ROOT%\logs\strata-qwen4-ud-341k-console.log" 2>&1
exit /b %errorlevel%
