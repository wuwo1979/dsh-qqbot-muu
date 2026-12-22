@echo off
setlocal
rem Supervisor: restart the wake proxy whenever it exits.
rem Keep this file ASCII-only: cmd reads it in the OEM codepage and UTF-8 text breaks parsing.
rem node exit code 3 means "another instance already running" -> retry slowly, avoid log spam.
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"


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
if not defined QQBOT_NODE for %%N in ("%ProgramFiles%\nodejs\node.exe" "%ProgramFiles(x86)%\nodejs\node.exe" "%LOCALAPPDATA%\Programs\nodejs\node.exe") do if not defined QQBOT_NODE if exist "%%~N" set "QQBOT_NODE=%%~N"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
REM python: env var, then the bundled venv, then PATH
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
if not defined QQBOT_PYW set "QQBOT_PYW=pythonw"
for %%I in ("%QQBOT_ROOT%\..") do set "QQBOT_ROOT=%%~fI"
if exist "%QQBOT_ROOT%\config" if exist "%QQBOT_ROOT%\scripts" goto :qqbot_root_ok
for %%I in ("%QQBOT_ROOT%\..") do set "QQBOT_ROOT=%%~fI"
if exist "%QQBOT_ROOT%\config" if exist "%QQBOT_ROOT%\scripts" goto :qqbot_root_ok
for %%I in ("%QQBOT_ROOT%\..") do set "QQBOT_ROOT=%%~fI"
:qqbot_root_ok
REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE for %%N in ("%ProgramFiles%\nodejs\node.exe" "%ProgramFiles(x86)%\nodejs\node.exe" "%LOCALAPPDATA%\Programs\nodejs\node.exe") do if not defined QQBOT_NODE if exist "%%~N" set "QQBOT_NODE=%%~N"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
set "NODE=%QQBOT_NODE%"
set "PROXY=%QQBOT_ROOT%\scripts\llm-wake-proxy.mjs"
set "OUT=%QQBOT_ROOT%\logs\wake-proxy-console.log"
:loop
"%NODE%" "%PROXY%" >> "%OUT%" 2>&1
if errorlevel 3 goto slow
timeout /t 5 /nobreak >nul
goto loop
:slow
timeout /t 30 /nobreak >nul
goto loop
