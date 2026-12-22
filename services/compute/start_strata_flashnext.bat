@echo off
setlocal
rem Qwen3.8-Flash-Next (the 125B-class coder model) on port 8180 (internal).
rem Serves the EXISTING Strata run config written by the Strata app -- that config is the one
rem that was fast: --expert-cache auto + --spec 4 + --mtp + --kv int8 + --kv-resident 32768
rem + --max-context 131072 + vision. Launching by --model-path builds a *default* config instead,
rem which is why it looked slow. Keep this file ASCII-only (cmd reads it in the OEM codepage).
rem 8080 is the wake proxy (always listening) and forwards here; 8090 is the gateway.
rem "strata serve" runs in the foreground, so this console lives exactly as long as the server.
rem
rem 2026-12-20: the fan-mode `start` used to be line 4, i.e. BEFORE the root walk, so both
rem   %QQBOT_PY% and %QQBOT_ROOT% were still empty when it ran (it launched a python named
rem   "" with an argument "\scripts\fan-mode.py"). Moved below the discovery block.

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
rem 2026-12-20: fan-mode belongs AFTER the root walk (it needs both QQBOT_PY and QQBOT_ROOT)
set "PYEXE=%QQBOT_PY%"
start "" /min "%PYEXE%" "%QQBOT_ROOT%\scripts\fan-mode.py" --task --minutes 30
set "PORT=8180"
rem 2026-12-19: strata upgrades delete old version dirs -> pick newest dynamically
if not defined STRATA for /f "delims=" %%D in ('dir /b /ad /o-n "%LOCALAPPDATA%\Strata\components\control" 2^>nul') do if not defined STRATA if exist "%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd" set "STRATA=%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd"
rem (was: a hardcoded set "STRATA=<this user>\.local Strata control version>\bin\strata.cmd")
rem P1-d: the Strata install dir lives under THIS user's %LOCALAPPDATA%, never a fixed
rem   profile name. A path with a fixed user profile in it silently breaks for anyone else.
if not defined CFG set "CFG=%LOCALAPPDATA%\Strata\install\strata-coder-iq1_m.json"
if not exist "%CFG%" (
  echo [compute] strata run config not found: "%CFG%"
  echo [compute] run the Strata app once, or set CFG to your own strata-*.json
  exit /b 1
)
set "LOG=%QQBOT_ROOT%\logs\strata-flashnext-console.log"

echo [compute] %DATE% %TIME% serve flash-next (cfg=coder-iq1_m) on %PORT% >> "%LOG%"
"%STRATA%" serve --profile "%CFG%" --host 127.0.0.1 --port %PORT% >> "%LOG%" 2>&1
echo [compute] %DATE% %TIME% flash-next exited rc=%ERRORLEVEL% >> "%LOG%"
