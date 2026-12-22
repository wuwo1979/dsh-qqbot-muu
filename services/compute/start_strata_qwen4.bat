@echo off
setlocal
rem Qwen4 (35B-A3B Compact, q4_lite engine) on port 8180 (internal).
rem 8080 is the wake proxy (0 VRAM, always listening) and forwards here; 8090 is the gateway.
rem Arg 1 = context ("32k" / "64k" / "128k"), from models.json -> context.
set "PORT=8180"
rem Callers: scripts\llm-wake-proxy.mjs, lib/local-llm.mjs autoStartCmd, dist/features/local-models.js
rem IMPORTANT: "launch --no-tui" returns as soon as the server answers, but the engine is attached
rem to this console: closing the console kills it. So HOLD the console while the port listens; when
rem the idle unload stops the server, the port disappears and this loop exits by itself.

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
rem 2026-12-20: fan-mode moved below the root walk (it needs QQBOT_ROOT)
set "PYEXE=%QQBOT_PY%"
start "" /min "%PYEXE%" "%QQBOT_ROOT%\scripts\fan-mode.py" --task --minutes 30
set "CTX=%~1"
if "%CTX%"=="" set "CTX=128k"
rem Strata swaps its version dir on upgrade (0.1.68 / 0.1.74.4 ...).
rem Hardcoding the version was the root cause of the stop/start mismatch.
rem Pick the newest bin\strata.cmd by dir name; fall back to a fixed path.
set "STRATA="
for /f "delims=" %%D in ('dir /b /ad /o-n "%LOCALAPPDATA%\Strata\components\control" 2^>nul') do (
  if not defined STRATA if exist "%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd" (
    set "STRATA=%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd"
  )
)
if not defined STRATA set "STRATA=strata"
set "MODEL=%QQBOT_ROOT%\.models\llm\strata\models\qwen4-35b-a3b\Qwen4-35B-A3B-Compact.strata"
set "LOG=%QQBOT_ROOT%\logs\strata-launch.log"
set "SYS=C:\Windows\System32"

echo [compute] %DATE% %TIME% wake qwen4 ctx=%CTX% >> "%LOG%"

rem 1st choice: saved preset (skips the 2-3 minute model file re-check); --context overrides it
call "%STRATA%" launch --preset qwen4-32k --context %CTX% --port %PORT% --no-tui --yes >> "%LOG%" 2>&1
if not errorlevel 1 goto hold

echo [compute] preset failed, full launch from model path >> "%LOG%"
call "%STRATA%" launch --model-path "%MODEL%" --context %CTX% --port %PORT% --vision off --ple q4 --effort off --tune skip --no-tui --yes --save-preset qwen4-32k >> "%LOG%" 2>&1

:hold
"%SYS%\netstat.exe" -ano | "%SYS%\findstr.exe" /C:"127.0.0.1:%PORT%" | "%SYS%\findstr.exe" /C:"LISTENING" >nul
if errorlevel 1 (
  echo [compute] %DATE% %TIME% %PORT% down, releasing console >> "%LOG%"
  exit /b 0
)
"%SYS%\ping.exe" -n 31 127.0.0.1 >nul
goto hold
