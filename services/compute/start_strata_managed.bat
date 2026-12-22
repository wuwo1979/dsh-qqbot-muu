@echo off
setlocal
rem Managed Strata launcher for compute manager.
rem Two Strata quirks this wrapper works around:
rem  1) "strata launch --status" exits 0 even when nothing runs, so the stock
rem     start_strata.bat wrongly says "already running" and never starts.
rem  2) The Strata server is tied to this console: when the launcher returns and
rem     the console closes, the server receives CTRL_CLOSE and stops. Keep the
rem     console alive while something is listening on 8080.
rem P1-d: Strata lives under THIS user's %LOCALAPPDATA%; pick the newest installed
rem   version instead of a fixed one (upgrades delete old version dirs).
if not defined STRATA for /f "delims=" %%D in ('dir /b /ad /o-n "%LOCALAPPDATA%\Strata\components\control" 2^>nul') do if not defined STRATA if exist "%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd" set "STRATA=%LOCALAPPDATA%\Strata\components\control\%%D\bin\strata.cmd"
if not defined STRATA set "STRATA=strata"
set "SYS=C:\Windows\System32"

call "%STRATA%" launch --status 2>nul | "%SYS%\findstr.exe" /C:"ready at" >nul
if not errorlevel 1 (
  echo [compute] strata already ready
  exit /b 0
)

echo [compute] starting strata ...
call "%STRATA%" launch --family qwen36 --model UD-Q4_K_XL --context 128k --parallel 1 --vision off --port 8080 --no-tui --yes
set "RC=%ERRORLEVEL%"
echo [compute] strata launcher returned rc=%RC%; holding console while 8080 listens

:hold
"%SYS%\netstat.exe" -ano | "%SYS%\findstr.exe" /C:"127.0.0.1:8080" | "%SYS%\findstr.exe" /C:"LISTENING" >nul
if not errorlevel 1 goto alive
rem one grace period: a just-started server may not be listening yet
"%SYS%\ping.exe" -n 11 127.0.0.1 >nul
"%SYS%\netstat.exe" -ano | "%SYS%\findstr.exe" /C:"127.0.0.1:8080" | "%SYS%\findstr.exe" /C:"LISTENING" >nul
if errorlevel 1 (
  echo [compute] 8080 is no longer listening; releasing console
  exit /b %RC%
)
:alive
"%SYS%\ping.exe" -n 31 127.0.0.1 >nul
goto hold
