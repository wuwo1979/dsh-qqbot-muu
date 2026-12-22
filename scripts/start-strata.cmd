@echo off
REM Start the Strata local LLM (port 8080) unless it is already listening.
REM ASCII only. Modes: 32k (default, hybrid) / fast (smaller context) / hq (64k).
REM Real work lives in start-strata.ps1 (VRAM preflight + flags + log).
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

set MODE=%~1
if "%MODE%"=="" set MODE=32k
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort 8080 -EA SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    echo [strata] already listening on 8080
    exit /b 0
)
echo [%date% %time%] launch requested: mode=%MODE% >> "%QQBOT_ROOT%\logs\strata-launch.log"
wscript.exe //nologo "%QQBOT_ROOT%\scripts\start-strata.vbs" %MODE%
echo [strata] launch requested (mode=%MODE%), http://127.0.0.1:8080/v1
exit /b 0
