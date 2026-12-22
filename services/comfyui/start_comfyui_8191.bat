@echo off
REM Start ComfyUI on 8191 (windowless). Idempotent: exits if 8191 is already listening.
REM Real launcher = start_comfyui_8191.vbs (wscript, style 0 = no console).
REM NOTE: keep ASCII-only so any cmd codepage parses this file.
setlocal

REM 2026-12-22: root = the repo this bat lives in. An inherited QQBOT_ROOT is
REM only honored when it really contains our launcher (tests may set it to a
REM temp data root without services/, and that used to pop up a WSH
REM "cannot find script file" dialog on every auto-start attempt).
for %%I in ("%~dp0..\..") do set "_SELF_ROOT=%%~fI"
if not defined QQBOT_ROOT set "QQBOT_ROOT=%_SELF_ROOT%"
if not exist "%QQBOT_ROOT%\services\comfyui\start_comfyui_8191.vbs" set "QQBOT_ROOT=%_SELF_ROOT%"
if not exist "%QQBOT_ROOT%\services\comfyui\start_comfyui_8191.vbs" (
    echo [comfyui] launcher missing: %QQBOT_ROOT%\services\comfyui\start_comfyui_8191.vbs
    exit /b 2
)

powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort 8191 -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    echo [comfyui] already listening on 8191
    exit /b 0
)
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs" >nul 2>&1
echo [%date% %time%] starting comfyui on 8191 >> "%QQBOT_ROOT%\logs\comfyui8191.log"
REM //B: suppress WSH popup dialogs (missing script / compile / runtime errors).
wscript.exe //nologo //B "%QQBOT_ROOT%\services\comfyui\start_comfyui_8191.vbs"
if errorlevel 1 (
    echo [%date% %time%] wscript launcher failed >> "%QQBOT_ROOT%\logs\comfyui8191.log"
    exit /b 3
)
echo [comfyui] launched, http://127.0.0.1:8191
exit /b 0
