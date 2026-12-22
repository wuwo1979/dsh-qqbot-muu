@echo off
REM draw-now.cmd - double-click friendly FLUX text-to-image (ComfyUI 8191).
REM Type a prompt, get a PNG in %QQBOT_ROOT%\data\out and it opens the folder.
chcp 936 >nul
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

if not defined PY set "PY=%QQBOT_PY%"
echo ================================================
echo   Local text-to-image  (FLUX.1-schnell / ComfyUI)
echo   write a prompt, Enter. Empty = a demo prompt.
echo ================================================
set "P="
set /p "P=prompt: "
if "%P%"=="" set "P=a red panda barista in a cozy cafe, cinematic light"
"%PY%" %QQBOT_ROOT%\scripts\gen-image.py --start -p "%P%" --w 1024 --h 1024 --steps 4
echo.
echo done. output folder: %QQBOT_ROOT%\data\out
start "" explorer.exe "%QQBOT_ROOT%\data\out"
pause
