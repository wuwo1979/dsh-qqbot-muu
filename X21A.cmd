@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
node scripts\x21a.mjs resume
set "code=%errorlevel%"
if "%code%"=="0" echo X21A checks passed. See QQ status above.
if "%code%"=="2" echo Review required. No automatic resend.
if not "%code%"=="0" if not "%code%"=="2" echo Check phone unlock and Tailscale. No gateway switch was made.
if /I not "%~1"=="--quiet" pause
exit /b %code%
