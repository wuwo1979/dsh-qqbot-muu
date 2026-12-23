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
rem 2026-12-20: fan-mode moved below the root walk (it needs QQBOT_ROOT)
set "PYEXE=%QQBOT_PY%"
start "" /min "%PYEXE%" "%QQBOT_ROOT%\scripts\fan-mode.py" --task --minutes 30
set "PORT=8180"
rem 2026-12-19: strata upgrades delete old version dirs -> pick newest dynamically
if not defined STRATA for /f "delims=" %%D in ('dir /b /ad /o-n "%LOCALAPPDATA%\Strata\components\control" 2^>nul') do if not defined STRATA if exist "%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd" set "STRATA=%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd"
rem (was: a hardcoded set "STRATA=<this user>\.local Strata control version>\bin\strata.cmd")
set "CFG_SRC=%QQBOT_ROOT%\services\compute\strata-qwen4-ud-341k.json"
set "RUNTIME_DIR=%LOCALAPPDATA%\qqbot\strata-runtime"
set "CFG=%RUNTIME_DIR%\strata-qwen4-ud-341k.json"
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%" >nul 2>&1
copy /Y "%CFG_SRC%" "%CFG%" >nul 2>&1
if not exist "%CFG%" set "CFG=%CFG_SRC%"
rem P1-d: the packaged profile carries <STRATA:control>/<REPO> placeholders (it must stay
rem portable for other machines). strata reads cwd straight out of it and passes cwd to
rem subprocess -- a placeholder or a missing dir there is WinError 267 with no useful text.
rem Resolve placeholders on a runtime copy; never write the packaged profile. Failure is non-fatal on purpose.
if exist "%QQBOT_ROOT%\services\portable-profile.py" "%QQBOT_PY%" "%QQBOT_ROOT%\services\portable-profile.py" "%CFG%"
set "LOG=%QQBOT_ROOT%\logs\strata-qwen4-ud-console.log"

echo [compute] %DATE% %TIME% serve qwen4-ud-q4_k_xl (341k ctx) on %PORT% >> "%LOG%"
"%STRATA%" serve --profile "%CFG%" --host 127.0.0.1 --port %PORT% >> "%LOG%" 2>&1
echo [compute] %DATE% %TIME% qwen4-ud exited rc=%ERRORLEVEL% >> "%LOG%"
