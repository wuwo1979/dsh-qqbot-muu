# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
# 2026-12-19: pythonw is discovered too
$QQBOT_PYW = if ($env:QQBOT_PYW) { $env:QQBOT_PYW }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\pythonw.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\pythonw.exe" }
    else { "pythonw" }
$log = "$QQBOT_ROOT\logs\deprovision.log"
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
    $pyw = "$QQBOT_PYW"
    $act = New-ScheduledTaskAction -Execute $pyw -Argument "$QQBOT_ROOT\scripts\purge-standby.py --quiet" -WorkingDirectory "$QQBOT_ROOT\scripts"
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
