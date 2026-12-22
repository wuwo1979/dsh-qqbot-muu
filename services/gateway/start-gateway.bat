@echo off
setlocal
rem Local compute gateway (OpenAI compatible aggregate) on 127.0.0.1:8090.
rem Started hidden by start-gateway.vbs. Route: local-first; model local-auto queues
rem on the local backend (strata via the 8080 wake proxy) up to 75s before cloud fallback.
rem Interpreter must be ai25: .venv-draw lacks python-multipart and dies on import.
rem Keep this file ASCII-only: cmd reads it in the OEM codepage, UTF-8 comments break parsing.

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
set "PY=%QQBOT_PY%"
set "APP=%QQBOT_ROOT%\services\gateway\app.py"
set "LOG=%QQBOT_ROOT%\logs\gateway-console.log"
cd /d "%QQBOT_ROOT%"
echo [gateway] %DATE% %TIME% start >> "%LOG%"
"%PY%" "%APP%" >> "%LOG%" 2>&1
echo [gateway] %DATE% %TIME% exited rc=%ERRORLEVEL% >> "%LOG%"
