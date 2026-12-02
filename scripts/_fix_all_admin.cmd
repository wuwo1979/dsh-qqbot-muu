@echo off
setlocal
set LOG=F:\qqbot\logs\fix-all-admin.log
echo ==== start %DATE% %TIME% ==== > "%LOG%"

echo [1] restore fan config >> "%LOG%"
"E:\Anaconda\envs\ai25\python.exe" F:\qqbot\scripts\fan_restore_manual.py >> "%LOG%" 2>&1

echo [2] register tasks >> "%LOG%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "foreach($t in @('QQBootWake','QQSleepReminder','QQSleep2325')){ $p='F:\qqbot\tmp\fixtasks\'+$t+'.fixed.xml'; if(Test-Path $p){ $xml=[IO.File]::ReadAllText($p,[Text.Encoding]::Unicode); try{ $x=Register-ScheduledTask -TaskName $t -Xml $xml -Force -ErrorAction Stop; 'OK '+$t+' '+$x.State }catch{ 'FAIL '+$t+' :: '+$_.Exception.Message } } else { 'MISSING '+$p } }" >> "%LOG%" 2>&1

echo [3] verify >> "%LOG%"
powershell -NoProfile -Command "foreach($t in @('QQBootWake','QQSleepReminder','QQSleep2325')){ $x=Export-ScheduledTask -TaskName $t; $m=[regex]::Match($x,'<Arguments>(.*?)</Arguments>'); '{0} args=[{1}]' -f $t,$m.Groups[1].Value }" >> "%LOG%" 2>&1

echo ==== end %DATE% %TIME% ==== >> "%LOG%"
exit /b 0
