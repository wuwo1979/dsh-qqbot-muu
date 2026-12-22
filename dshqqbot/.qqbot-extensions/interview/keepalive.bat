@echo off
rem interview standalone keepalive (ASCII only: cmd parses bat as ANSI, UTF-8 Chinese breaks it)
rem 2026-11-09: keep 4321 alive so shared interview links never die.
rem   same idea as wechat-bridge/start-bridge.bat: skip when already listening.
rem 0.1.14: node path is no longer hardcoded (it used to point at one machine's
rem   %QQBOT_NODE% and broke everywhere else).
cd /d "%~dp0"

netstat -ano | findstr /C:":4321" | findstr /C:"LISTENING" >nul 2>&1
if %errorlevel%==0 exit /b 0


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
REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE for %%N in ("%ProgramFiles%\nodejs\node.exe" "%ProgramFiles(x86)%\nodejs\node.exe" "%LOCALAPPDATA%\Programs\nodejs\node.exe") do if not defined QQBOT_NODE if exist "%%~N" set "QQBOT_NODE=%%~N"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
set LOGDIR=%TEMP%\interview-logs
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
if not exist %TEMP%\interview-key.txt echo xiaolan> %TEMP%\interview-key.txt
set /p IKEY=<%TEMP%\interview-key.txt

set "NODE_BIN="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_BIN set "NODE_BIN=%%i"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_BIN (
  echo [keepalive] node not found, skip > "%LOGDIR%\standalone.log"
  exit /b 1
)

"%NODE_BIN%" standalone.mjs --port 4321 --key %IKEY% >> "%LOGDIR%\standalone.log" 2>&1
