@echo off
REM Start the Strata local LLM (port 8080) unless it is already listening.
REM ASCII only. Modes: 32k (default, hybrid) / fast (smaller context) / hq (64k).
REM Real work lives in start-strata.ps1 (VRAM preflight + flags + log).
setlocal
set MODE=%~1
if "%MODE%"=="" set MODE=32k
if not exist "F:\qqbot\logs" mkdir "F:\qqbot\logs" >nul 2>&1
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort 8080 -EA SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    echo [strata] already listening on 8080
    exit /b 0
)
echo [%date% %time%] launch requested: mode=%MODE% >> "F:\qqbot\logs\strata-launch.log"
wscript.exe //nologo "F:\qqbot\scripts\start-strata.vbs" %MODE%
echo [strata] launch requested (mode=%MODE%), http://127.0.0.1:8080/v1
exit /b 0
