@echo off
rem TTS worker (VoxCPM2) standalone launcher on 8189.
rem Why a separate launcher: localai used to spawn this as a child process,
rem but that spawn returns exit code 5 without writing any log (2026-12-06).
rem The worker itself is fine when started directly, so compute manager now
rem owns its lifecycle: ensure -> load, release -> POST /unload, idle -> unload.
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
REM node: PATH first, then the usual install roots
if not defined QQBOT_NODE where node >nul 2>&1 && set "QQBOT_NODE=node"
if not defined QQBOT_NODE if exist "C:\Program Files\nodejs\node.exe" set "QQBOT_NODE=C:\Program Files\nodejs\node.exe"
if not defined QQBOT_NODE set "QQBOT_NODE=node"
REM python: env var, then the bundled venv, then PATH
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"
if not defined QQBOT_PYW if exist "%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe" set "QQBOT_PYW=%QQBOT_ROOT%\.venv-draw\Scripts\pythonw.exe"
if not defined QQBOT_PYW set "QQBOT_PYW=pythonw"
cd /d %QQBOT_ROOT%\services\localai
set PYTHONUNBUFFERED=1
set HF_ENDPOINT=https://hf-mirror.com
if "%LOCALAI_TTS_MODEL%"=="" set "LOCALAI_TTS_MODEL=%QQBOT_ROOT%\.models\VoxCPM2"
if "%LOCALAI_TTS_PORT%"=="" set "LOCALAI_TTS_PORT=8189"
if "%LOCALAI_FFMPEG%"=="" set "LOCALAI_FFMPEG=%QQBOT_ROOT%\bin\ffmpeg\ffmpeg.exe"
echo [%date% %time%] starting tts_worker on port %LOCALAI_TTS_PORT% >> %QQBOT_ROOT%\logs\localai_tts.log
"%QQBOT_PY%" -u tts_worker.py >> %QQBOT_ROOT%\logs\localai_tts.log 2>&1
echo [%date% %time%] tts_worker exited code=%errorlevel% >> %QQBOT_ROOT%\logs\localai_tts.log
endlocal
