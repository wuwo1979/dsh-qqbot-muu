@echo off
REM 本地算力总开关：ai-mode status ^| hybrid ^| local ^| lite ^| restart
setlocal
set PYTHONIOENCODING=utf-8
"E:\Anaconda\envs\ai25\python.exe" F:\qqbot\scripts\ai-mode.py %*
endlocal
