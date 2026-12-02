@echo off
REM ============================================================================
REM  One-click repair: FanControl autostart + QQ boot/sleep tasks + ISLC
REM  2026-12-01 rewritten (the old file was 283 bytes of NUL and did nothing).
REM  Needs Administrator: it will re-launch itself elevated (UAC).
REM  Log: F:\qqbot\logs\fan-tasks-repair.log
REM ============================================================================
setlocal
set "LOG=F:\qqbot\logs\fan-tasks-repair.log"

net session >nul 2>&1
if not "%errorlevel%"=="0" (
  echo Requesting administrator privileges...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

echo ==== start %DATE% %TIME% ==== >> "%LOG%"

echo [1] register FanControlQuiet / ISLC / QQ tasks >> "%LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -File "F:\qqbot\scripts\fix_admin_tasks.ps1" >> "%LOG%" 2>&1

echo [2] restore fan curve (GPU only) >> "%LOG%"
if exist "E:\Anaconda\envs\ai25\python.exe" (
  "E:\Anaconda\envs\ai25\python.exe" "F:\qqbot\scripts\fan_restore_manual.py" >> "%LOG%" 2>&1
) else (
  echo skip: E:\Anaconda\envs\ai25\python.exe not found >> "%LOG%"
)

echo [3] make sure FanControl is running >> "%LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "if (-not (Get-Process FanControl -ErrorAction SilentlyContinue)) { Start-Process 'C:\Program Files (x86)\FanControl\FanControl.exe' -WindowStyle Hidden }" >> "%LOG%" 2>&1

echo [4] verify >> "%LOG%"
powershell -NoProfile -Command "foreach($n in @('QQBootWake','FanControlQuiet','ISLCWatcher','ISLCResident')){ $t=Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue; if($t){ $n+' = '+$t.State } else { $n+' = MISSING' } }" >> "%LOG%" 2>&1

echo ==== end %DATE% %TIME% ==== >> "%LOG%"
echo Done. Log: %LOG%
timeout /t 6 >nul
endlocal
