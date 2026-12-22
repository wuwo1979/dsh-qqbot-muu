<#
  elev-extra.ps1  ——  附加的一次性提权任务（和装计划任务那次分开，但要一次 UAC）

  做两件事：
    1) 跑 F:\qqbot\scripts\apply-fan-gpu45.py 45 —— 把 FanControl 显卡手动转速固定到 45%
       （压测发现显卡风扇在 22%↔63% 反复抽，19 次，是负载时呼呼响的主因）
    2) 重新导出 powercfg /a、powercfg /waketimers 快照 + 打印三个任务最终状态

  日志：F:\qqbot\logs\elev-extra.log（UTF-8）
  调用：scripts\elev-extra.cmd（会弹一次 UAC）
#>
[CmdletBinding()]
param(
    [string]$LogPath = ""
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
if (-not $LogPath) { $LogPath = "$QQBOT_ROOT\logs\elev-extra.log" }
# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }


$ErrorActionPreference = 'Continue'

function Log {
    param([string]$Message)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
}

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Log ('=' * 60)
Log 'elev-extra.ps1 START'
Log ('user=' + $id.Name + ' elevated=' + $elevated)
if (-not $elevated) {
    Log 'ABORT: not elevated'
    exit 5
}

$fail = 0

# ---------------------------------------------------------------- 1) 风扇 45%
Log '--- [1] apply-fan-gpu45.py 45 ---'
$py = '$QQBOT_PY'
$script = "$QQBOT_ROOT\scripts\apply-fan-gpu45.py"
if (-not (Test-Path -LiteralPath $script)) {
    Log ('WARN: missing ' + $script)
    $fail++
} elseif (-not (Test-Path -LiteralPath $py)) {
    Log ('WARN: missing python ' + $py)
    $fail++
} else {
    Push-Location "$QQBOT_ROOT\scripts"
    try {
        $o = & $py $script 45 2>&1 | Out-String
        foreach ($ln in ($o -split "`r?`n")) {
            if ($ln.Trim() -ne '') { Log ('  fan| ' + $ln.TrimEnd()) }
        }
        $rc = $LASTEXITCODE
        Log ('apply-fan-gpu45.py rc=' + $rc)
        if ($rc -ne 0) { $fail++ }
    } catch {
        Log ('  fan| EXCEPTION ' + $_.Exception.Message)
        $fail++
    } finally {
        Pop-Location
    }
}

# ---------------------------------------------------------------- 2) 快照
Log '--- [2] snapshots ---'
try {
    $pa = (& powercfg.exe /a 2>&1 | Out-String)
    Set-Content -LiteralPath "$QQBOT_ROOT\logs\powercfg-a.log" -Value $pa -Encoding UTF8
    Log ('powercfg /a  => ' + ($pa.Trim() -replace "`r?`n", ' / '))
} catch { Log ('WARN powercfg /a: ' + $_.Exception.Message); $fail++ }

try {
    $wt = (& powercfg.exe /waketimers 2>&1 | Out-String)
    Set-Content -LiteralPath "$QQBOT_ROOT\logs\waketimers.log" -Value $wt -Encoding UTF8
    Log ('powercfg /waketimers => ' + ($wt.Trim() -replace "`r?`n", ' / '))
    if ($wt -match 'QQBootWake') { Log 'waketimers: OK - QQBootWake 的唤醒定时器已注册' }
    else { Log 'WARN: waketimers 里没看到 QQBootWake'; $fail++ }
} catch { Log ('WARN powercfg /waketimers: ' + $_.Exception.Message); $fail++ }

$hib = 'C:\hiberfil.sys'
$h = Get-Item -LiteralPath $hib -Force -ErrorAction SilentlyContinue
if ($h) { Log ('hiberfil.sys = ' + [math]::Round($h.Length / 1GB, 2) + ' GB (mtime ' + $h.LastWriteTime + ')') }
else { Log 'WARN: hiberfil.sys 不存在'; $fail++ }

# ---------------------------------------------------------------- 3) 任务状态
Log '--- [3] task states ---'
foreach ($n in 'QQBootWake', 'QQSleepReminder', 'QQSleep2325', 'DSH_Shutdown_2325', 'DSH_Remind_2320') {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if (-not $t) { Log ('  ' + $n + ': MISSING'); continue }
    $i = Get-ScheduledTaskInfo -TaskName $n -ErrorAction SilentlyContinue
    Log ('  {0}: State={1} WakeToRun={2} NextRun={3}' -f $n, $t.State, $t.Settings.WakeToRun, $i.NextRunTime)
}

if ($fail -eq 0) {
    Log 'ELEV_EXTRA_DONE rc=0'
} else {
    Log ('ELEV_EXTRA_DONE WITH WARNINGS fail_count=' + $fail)
}
Log ('=' * 60)
exit $fail
