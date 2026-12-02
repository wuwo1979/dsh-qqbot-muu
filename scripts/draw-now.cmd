@echo off
REM draw-now.cmd - double-click friendly FLUX text-to-image (ComfyUI 8191).
REM Type a prompt, get a PNG in F:\qqbot\data\out and it opens the folder.
chcp 936 >nul
setlocal
set "PY=E:\Anaconda\envs\ai25\python.exe"
echo ================================================
echo   Local text-to-image  (FLUX.1-schnell / ComfyUI)
echo   write a prompt, Enter. Empty = a demo prompt.
echo ================================================
set "P="
set /p "P=prompt: "
if "%P%"=="" set "P=a red panda barista in a cozy cafe, cinematic light"
"%PY%" F:\qqbot\scripts\gen-image.py --start -p "%P%" --w 1024 --h 1024 --steps 4
echo.
echo done. output folder: F:\qqbot\data\out
start "" explorer.exe "F:\qqbot\data\out"
pause
