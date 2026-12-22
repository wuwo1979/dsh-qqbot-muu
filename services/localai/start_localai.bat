@echo off
REM LocalAI local inference server (127.0.0.1:8188)
REM Launched by the scheduled task "LocalAI" at logon; double click also works.
setlocal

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

REM 2026-12-20: the original cd and env vars sat at the TOP, i.e. BEFORE the root walk,
REM   so `cd /d %QQBOT_ROOT%\services\localai` expanded to `cd /d "\services\localai"`
REM   (QQBOT_ROOT still empty) and dragged the cwd to the drive root. Moved below the walk.
cd /d "%QQBOT_ROOT%\services\localai"
set PYTHONUNBUFFERED=1
set HF_ENDPOINT=https://hf-mirror.com
set HF_HUB_DISABLE_SYMLINKS_WARNING=1
set FLAGS_allocator_strategy=auto_growth
REM Strata local LLM backend (OpenAI-compatible; 8080 is the wake proxy, forwards to 8180).
REM Model name must match strata_model in services/gateway/config.json, or /llm returns 404.

REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
REM python: env var, then the bundled venv, then PATH
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
if not defined QQBOT_PYW set "QQBOT_PYW=pythonw"
set LOCALAI_STRATA=http://127.0.0.1:8080
set LOCALAI_DEFAULT_BACKEND=ollama
set LOCALAI_STRATA_MODEL=qwen4-35b-a3b-compact
if not exist %QQBOT_ROOT%\logs mkdir %QQBOT_ROOT%\logs
echo [%date% %time%] starting LocalAI >> %QQBOT_ROOT%\logs\localai.log
"%QQBOT_PY%" -m uvicorn app:app --host 127.0.0.1 --port 8188 --log-level info >> %QQBOT_ROOT%\logs\localai.log 2>&1
echo [%date% %time%] exited with %errorlevel% >> %QQBOT_ROOT%\logs\localai.log
endlocal
