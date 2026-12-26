@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

set "ROOT=%QQBOT_ROOT%\services\gateway"
if not defined PY set "PY=%QQBOT_PY%"
set "OUT=%QQBOT_ROOT%\logs\gateway.out.log"
set "PIDFILE=%ROOT%\gateway.pid"
set "BASE=http://127.0.0.1:8090"

if /I "%~1"=="start" goto :start
if /I "%~1"=="stop" goto :stop
if /I "%~1"=="restart" goto :restart
if /I "%~1"=="status" goto :status
if /I "%~1"=="panel-url" goto :panel
if /I "%~1"=="panel" goto :panel
if /I "%~1"=="log" goto :log
goto :usage

:start
call :probe
if not errorlevel 1 (
  echo [gateway] already up at %BASE%
  call :status
  exit /b 0
)
if not exist "%ROOT%\app.py" (
  echo [gateway] missing %ROOT%\app.py
  exit /b 1
)
if not exist "%QQBOT_ROOT%\logs" mkdir "%QQBOT_ROOT%\logs"
echo [gateway] starting ...
start "" /b "%PY%" "%ROOT%\app.py" >>"%OUT%" 2>&1
set /a tries=0
:waitloop
set /a tries+=1
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
call :probe
if not errorlevel 1 goto :started
if %tries% GEQ 20 (
  echo [gateway] failed to start, tail of the log:
  %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Get-Content -Tail 25 '%OUT%'"
  exit /b 1
)
goto :waitloop
:started
echo [gateway] started
call :status
exit /b 0

:stop
call :probe
if errorlevel 1 (
  echo [gateway] not running
  goto :cleanpid
)
if exist "%PIDFILE%" (
  set "GPID="
  for /f "usebackq delims=" %%g in ("%PIDFILE%") do set "GPID=%%g"
  if defined GPID taskkill /F /PID !GPID! >nul 2>&1
)
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
call :probe
if not errorlevel 1 (
  echo [gateway] pid is gone but port 8090 is still held; killing the listener
  for /f "tokens=5" %%p in ('netstat -ano ^| findstr /c:":8090 " ^| findstr /i "LISTENING"') do (
    taskkill /F /PID %%p >nul 2>&1
  )
)
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
call :probe
if not errorlevel 1 (
  echo [gateway] stop failed, another process still holds port 8090
  exit /b 1
)
echo [gateway] stopped
:cleanpid
if exist "%PIDFILE%" del /q "%PIDFILE%" >nul 2>&1
exit /b 0

:restart
call :stop
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
goto :start

:status
call :probe
if errorlevel 1 (
  echo [gateway] status down ^(no answer at %BASE%^)
  exit /b 3
)
echo [gateway] status up %BASE%
curl.exe -s --max-time 5 "%BASE%/healthz"
echo.
exit /b 0

:panel
call :probe
if errorlevel 1 (
  echo [gateway] not running, try: %~nx0 start
  exit /b 3
)
start "" "%BASE%/"
echo [gateway] opening %BASE%/
exit /b 0

:log
if exist "%QQBOT_ROOT%\logs\gateway.log" (
  %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Get-Content -Tail 30 -Encoding UTF8 '%QQBOT_ROOT%\logs\gateway.log'"
) else (
  echo no log yet
)
exit /b 0

:probe
curl.exe -s -o nul --max-time 2 "%BASE%/healthz"
exit /b %errorlevel%

:usage
echo usage: %~nx0 {start^|stop^|restart^|status^|panel-url^|log}
echo   start       ^(127.0.0.1:8090^)
echo   stop        stop the service
echo   restart     stop, then start
echo   status      current state ^(JSON^)
echo   panel-url   open the control panel in the default browser
echo   log         last 30 lines of the service log
exit /b 1
