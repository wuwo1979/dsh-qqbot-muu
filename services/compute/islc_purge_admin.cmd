@echo off
REM 以管理员身份清 standby list（ISLC 的 manifest 要求 requireAdministrator）。
REM 用法：右键本文件 →「以管理员身份运行」，或在管理员 cmd 里执行。
REM 非管理员运行时 Windows 会弹 UAC；点「否」就什么也不做。
setlocal
set "ISLC=F:\ISLC\ISLC v1.0.4.5\Intelligent standby list cleaner ISLC.exe"
if not exist "%ISLC%" (
  echo [x] 找不到 ISLC: %ISLC%
  pause
  exit /b 1
)
echo [*] 运行 ISLC -purge（清 standby list 后退出）...
"%ISLC%" -purge
echo [*] 退出码: %ERRORLEVEL%
echo [*] 可再用 typeperf 对比 Standby Cache Normal Priority Bytes
pause
