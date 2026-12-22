@echo off
setlocal
REM 2026-12-19: repo root derived from this file's location (no author-machine drive letter)
if not defined QQBOT_ROOT for %%I in ("%~dp0..") do set "QQBOT_ROOT=%%~fI"

REM 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
if not defined QQBOT_PY if exist "%QQBOT_ROOT%\.venv-draw\Scripts\python.exe" set "QQBOT_PY=%QQBOT_ROOT%\.venv-draw\Scripts\python.exe"
if not defined QQBOT_PY set "QQBOT_PY=python"

set LOG=%QQBOT_ROOT%\logs\fix-all-admin.log
echo ==== start %DATE% %TIME% ==== > "%LOG%"

echo [1] restore fan config >> "%LOG%"
"%QQBOT_PY%" %QQBOT_ROOT%\scripts\fan_restore_manual.py >> "%LOG%" 2>&1

echo [2] register tasks >> "%LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "foreach($t in @('QQBootWake','QQSleepReminder','QQSleep2325')){ $p='%QQBOT_ROOT%\tmp\fixtasks\'+$t+'.fixed.xml'; if(Test-Path $p){ $xml=[IO.File]::ReadAllText($p,[Text.Encoding]::Unicode); try{ $x=Register-ScheduledTask -TaskName $t -Xml $xml -Force -ErrorAction Stop; 'OK '+$t+' '+$x.State }catch{ 'FAIL '+$t+' :: '+$_.Exception.Message } } else { 'MISSING '+$p } }" >> "%LOG%" 2>&1

echo [3] verify >> "%LOG%"
powershell -NoProfile -Command "foreach($t in @('QQBootWake','QQSleepReminder','QQSleep2325')){ $x=Export-ScheduledTask -TaskName $t; $m=[regex]::Match($x,'<Arguments>(.*?)</Arguments>'); '{0} args=[{1}]' -f $t,$m.Groups[1].Value }" >> "%LOG%" 2>&1

echo ==== end %DATE% %TIME% ==== >> "%LOG%"
exit /b 0
