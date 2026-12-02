$log = 'F:\qqbot\logs\deprovision.log'
"start $(Get-Date -Format o)" | Out-File -Encoding utf8 $log
function Log($m) { $m | Out-File -Append -Encoding utf8 $log }

foreach ($t in @('FanControlQuiet', 'ISLCWatcher', 'ISLCResident')) {
    try { Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction Stop; Log "removed $t" }
    catch { Log "fail $t :: $($_.Exception.Message)" }
}
foreach ($n in @('FanControl', 'Intelligent standby list cleaner ISLC')) {
    try { Stop-Process -Name $n -Force -ErrorAction Stop; Log "killed $n" }
    catch { Log "kill-skip $n :: $($_.Exception.Message)" }
}

try {
    $pyw = 'E:\Anaconda\envs\ai25\pythonw.exe'
    $act = New-ScheduledTaskAction -Execute $pyw -Argument 'F:\qqbot\scripts\purge-standby.py --quiet' -WorkingDirectory 'F:\qqbot\scripts'
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew
    $prn = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName 'LocalPurge' -Action $act -Settings $set -Principal $prn -Force -ErrorAction Stop | Out-Null
    Log 'OK LocalPurge on-demand no trigger'
} catch { Log "FAIL LocalPurge :: $($_.Exception.Message)" }

foreach ($t in @('FanControlQuiet', 'ISLCWatcher', 'ISLCResident', 'LocalPurge')) {
    $x = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
    if ($x) { Log "EXISTS $t state=$($x.State) triggers=$(($x.Triggers | Measure-Object).Count)" } else { Log "GONE $t" }
}
Log 'end'
