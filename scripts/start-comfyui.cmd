@echo off
REM Entry point used by scheduled task QQBot_ComfyUI and by humans.
REM ASCII only. Delegates to the real (idempotent) launcher.
call "F:\qqbot\services\comfyui\start_comfyui_8191.bat"
exit /b 0
