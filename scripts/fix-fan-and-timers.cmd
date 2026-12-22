@echo off
REM ============================================================================
REM  One-click repair: FanControl autostart + QQ boot/sleep tasks + ISLC
REM  2026-12-01 rewritten (the old file was 283 bytes of NUL and did nothing).
REM  Needs Administrator: it will re-launch itself elevated (UAC).
REM  Log: %QQBOT_ROOT%\logs\fan-tasks-repair.log
REM ============================================================================
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

set "LOG=%QQBOT_ROOT%\logs\fan-tasks-repair.log"

net session >nul 2>&1
if not "%errorlevel%"=="0" (
  echo Requesting administrator privileges...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

echo ==== start %DATE% %TIME% ==== >> "%LOG%"

echo [1] register FanControlQuiet / ISLC / QQ tasks >> "%LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%QQBOT_ROOT%\scripts\fix_admin_tasks.ps1" >> "%LOG%" 2>&1

echo [2] restore fan curve (GPU only) >> "%LOG%"
if exist "%QQBOT_PY%" (
  "%QQBOT_PY%" "%QQBOT_ROOT%\scripts\fan_restore_manual.py" >> "%LOG%" 2>&1
) else (
  echo skip: %QQBOT_PY% not found >> "%LOG%"
)

echo [3] make sure FanControl is running >> "%LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "if (-not (Get-Process FanControl -ErrorAction SilentlyContinue)) { Start-Process 'C:\Program Files (x86)\FanControl\FanControl.exe' -WindowStyle Hidden }" >> "%LOG%" 2>&1

echo [4] verify >> "%LOG%"
powershell -NoProfile -Command "foreach($n in @('QQBootWake','FanControlQuiet','ISLCWatcher','ISLCResident')){ $t=Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue; if($t){ $n+' = '+$t.State } else { $n+' = MISSING' } }" >> "%LOG%" 2>&1

echo ==== end %DATE% %TIME% ==== >> "%LOG%"
echo Done. Log: %LOG%
timeout /t 6 >nul
endlocal
