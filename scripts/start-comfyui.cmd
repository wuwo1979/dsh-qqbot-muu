@echo off
REM Entry point used by scheduled task QQBot_ComfyUI and by humans.
REM ASCII only. Delegates to the real (idempotent) launcher.
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

call "%QQBOT_ROOT%\services\comfyui\start_comfyui_8191.bat"
exit /b 0
