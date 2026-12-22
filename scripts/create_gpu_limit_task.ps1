# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$log = "$QQBOT_ROOT\logs\localgpu.log"
"start $(Get-Date -Format o)" | Out-File -Encoding utf8 $log
function Log($m) { $m | Out-File -Append -Encoding utf8 $log }

try {
    $act = New-ScheduledTaskAction -Execute 'nvidia-smi.exe' -Argument '-pl 180' -WorkingDirectory 'C:\Windows\System32'
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
    $prn = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName 'LocalGpuLimit' -Action $act -Settings $set -Principal $prn -Force -ErrorAction Stop | Out-Null
    Log 'OK LocalGpuLimit on-demand no trigger'
} catch { Log "FAIL LocalGpuLimit :: $($_.Exception.Message)" }

$x = Get-ScheduledTask -TaskName 'LocalGpuLimit' -ErrorAction SilentlyContinue
if ($x) { Log "EXISTS state=$($x.State) triggers=$(($x.Triggers | Measure-Object).Count)" } else { Log 'GONE' }
Log 'end'
