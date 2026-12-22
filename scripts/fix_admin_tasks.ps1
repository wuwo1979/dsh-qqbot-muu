# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
# 2026-12-19: pythonw is discovered too
$QQBOT_PYW = if ($env:QQBOT_PYW) { $env:QQBOT_PYW }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\pythonw.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\pythonw.exe" }
    else { "pythonw" }
$log = "$QQBOT_ROOT\logs\fix-all-ps.log"
"start $(Get-Date -Format o)" | Out-File -Encoding utf8 $log

function Log($m) { $m | Out-File -Append -Encoding utf8 $log }

# --- A. 三个 qq 任务：用已修好的 XML 重注册 ---
foreach ($t in @('QQBootWake', 'QQSleepReminder', 'QQSleep2325')) {
    $p = "$QQBOT_ROOT\tmp\fixtasks\" + $t + '.fixed.xml'
    if (Test-Path $p) {
        try {
            $xml = [IO.File]::ReadAllText($p, [Text.Encoding]::Unicode)
            $x = Register-ScheduledTask -TaskName $t -Xml $xml -Force -ErrorAction Stop
            Log "OK $t $($x.State)"
        } catch { Log "FAIL $t :: $($_.Exception.Message)" }
    } else { Log "MISSING $p" }
}

# --- B. ISLC：登录启动常驻(最小化) + 每 10 分钟定时 -purge（真正常态清理待机列表） ---
try {
    $pyw = "$QQBOT_PYW"
    $act = New-ScheduledTaskAction -Execute $pyw -Argument "$QQBOT_ROOT\scripts\purge-standby.py --quiet" -WorkingDirectory "$QQBOT_ROOT\scripts"
    $trg = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $rep = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Days 3650)
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
    $prn = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName 'ISLCWatcher' -Action $act -Trigger @($trg, $rep) -Settings $set -Principal $prn -Force -ErrorAction Stop | Out-Null
    Log 'OK ISLCWatcher(purge every 10min)'
} catch { Log "FAIL ISLCWatcher :: $($_.Exception.Message)" }

# --- B2. ISLC 常驻（托盘监控，最小化） ---
try {
    $islcExe2 = 'F:\ISLC\ISLC v1.0.4.5\Intelligent standby list cleaner ISLC.exe'
    $act2b = New-ScheduledTaskAction -Execute $islcExe2 -Argument '-minimized -polling 5000 -listsize 4096 -freememory 2048' -WorkingDirectory 'F:\ISLC\ISLC v1.0.4.5'
    $trg2b = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $set2b = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $prn2b = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName 'ISLCResident' -Action $act2b -Trigger $trg2b -Settings $set2b -Principal $prn2b -Force -ErrorAction Stop | Out-Null
    Log 'OK ISLCResident'
} catch { Log "FAIL ISLCResident :: $($_.Exception.Message)" }

# --- C. FanControl 开机自启（确保只有 GPU 控制生效） ---
try {
    $fc = 'C:\Program Files (x86)\FanControl\FanControl.exe'
    $act2 = New-ScheduledTaskAction -Execute $fc -WorkingDirectory 'C:\Program Files (x86)\FanControl'
    $trg2 = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $set2 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
    $prn2 = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName 'FanControlQuiet' -Action $act2 -Trigger $trg2 -Settings $set2 -Principal $prn2 -Force -ErrorAction Stop | Out-Null
    Log 'OK FanControlQuiet'
} catch { Log "FAIL FanControlQuiet :: $($_.Exception.Message)" }

# --- D. 回读任务参数 ---
foreach ($t in @('QQBootWake', 'QQSleepReminder', 'QQSleep2325')) {
    try {
        $x = Export-ScheduledTask -TaskName $t
        $m = [regex]::Match($x, '<Arguments>(.*?)</Arguments>')
        Log ("{0} args=[{1}]" -f $t, $m.Groups[1].Value)
    } catch { Log "READFAIL $t" }
}
Log "end"
