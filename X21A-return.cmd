@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
node scripts\x21a.mjs return
set "code=%errorlevel%"
if "%code%"=="0" echo Phone gateway stopped. Restart desktop DSH for QQ.
if not "%code%"=="0" echo Check X21A.cmd before any further switch.
if /I not "%~1"=="--quiet" pause
exit /b %code%
