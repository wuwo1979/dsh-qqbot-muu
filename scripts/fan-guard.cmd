@echo off
chcp 65001 >nul
cd /d F:\qqbot
echo FanGuard 看门狗：>=80C 训练档 / 74-80C 中间档 / <=70C 日常档
echo 日志：F:\qqbot\logs\fan.log
echo 关闭本窗口即停止看门狗。
pythonw scripts\fan-mode.py --watch
if errorlevel 1 python scripts\fan-mode.py --watch
