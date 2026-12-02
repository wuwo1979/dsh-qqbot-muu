@echo off
setlocal EnableExtensions
chcp 936 >nul

REM ############################################################################
REM #  elev-extra.cmd  ——  附加提权任务（弹一次 UAC）
REM #
REM #  做完的事：
REM #    1) 风扇：apply-fan-gpu45.py 45（显卡手动转速固定 45%）
REM #    2) 重新导出 powercfg /a 与 /waketimers 快照
REM #    3) 打印五个任务的最终状态
REM #
REM #  日志：F:\qqbot\logs\elev-extra.log
REM #  成功标志：最后一行 ELEV_EXTRA_DONE rc=0
REM ############################################################################

echo.
echo   即将请求 UAC 提权，请在弹框点「是」。
echo   日志：F:\qqbot\logs\elev-extra.log
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -Verb RunAs -FilePath powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','F:\qqbot\scripts\elev-extra.ps1' -WindowStyle Hidden"

endlocal
exit /b 0
