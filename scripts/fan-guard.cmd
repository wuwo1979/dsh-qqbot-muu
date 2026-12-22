@echo off
chcp 65001 >nul
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

cd /d %QQBOT_ROOT%
echo FanGuard 看门狗：GPU >60C 才升 active(task) 档，<=52C 回 daily 档，中间保持不动
echo 日志：%QQBOT_ROOT%\logs\fan.log
echo 关闭本窗口即停止看门狗。
pythonw scripts\fan-mode.py --watch
if errorlevel 1 python scripts\fan-mode.py --watch
