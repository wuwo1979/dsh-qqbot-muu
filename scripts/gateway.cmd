@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
set "ROOT=F:\qqbot\services\gateway"
set "PY=E:\Anaconda\envs\ai25\python.exe"
set "OUT=F:\qqbot\logs\gateway.out.log"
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
  echo [gateway] 已经在运行：%BASE%
  call :status
  exit /b 0
)
if not exist "%ROOT%\app.py" (
  echo [gateway] 找不到 %ROOT%\app.py
  exit /b 1
)
if not exist "F:\qqbot\logs" mkdir "F:\qqbot\logs"
echo [gateway] 启动中...
start "" /b "%PY%" "%ROOT%\app.py" >>"%OUT%" 2>&1
set /a tries=0
:waitloop
set /a tries+=1
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
call :probe
if not errorlevel 1 goto :started
if %tries% GEQ 20 (
  echo [gateway] 启动失败，最近日志：
  %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Get-Content -Tail 25 '%OUT%'"
  exit /b 1
)
goto :waitloop
:started
echo [gateway] 已启动。
call :status
exit /b 0

:stop
call :probe
if errorlevel 1 (
  echo [gateway] 没有在运行。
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
  echo [gateway] 按 pid 没停掉，改按端口 8090 清理...
  for /f "tokens=5" %%p in ('netstat -ano ^| findstr /c:":8090 " ^| findstr /i "LISTENING"') do (
    taskkill /F /PID %%p >nul 2>&1
  )
)
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
call :probe
if not errorlevel 1 (
  echo [gateway] 停止失败，请手动检查 8090 端口。
  exit /b 1
)
echo [gateway] 已停止。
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
  echo [gateway] 状态：未运行 ^(%BASE% 无响应^)
  exit /b 3
)
echo [gateway] 状态：运行中 %BASE%
curl.exe -s --max-time 5 "%BASE%/healthz"
echo.
exit /b 0

:panel
call :probe
if errorlevel 1 (
  echo [gateway] 还没启动，先执行：%~nx0 start
  exit /b 3
)
start "" "%BASE%/"
echo [gateway] 已打开面板：%BASE%/
exit /b 0

:log
if exist "F:\qqbot\logs\gateway.log" (
  %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Get-Content -Tail 30 -Encoding UTF8 'F:\qqbot\logs\gateway.log'"
) else (
  echo 还没有请求日志。
)
exit /b 0

:probe
curl.exe -s -o nul --max-time 2 "%BASE%/healthz"
exit /b %errorlevel%

:usage
echo 用法：%~nx0 {start^|stop^|restart^|status^|panel-url^|log}
echo   start      启动网关 ^(127.0.0.1:8090^)
echo   stop       停止网关
echo   restart    重启
echo   status     看健康状态 ^(JSON^)
echo   panel-url  用默认浏览器打开面板
echo   log        看最近 30 行请求日志
exit /b 1
