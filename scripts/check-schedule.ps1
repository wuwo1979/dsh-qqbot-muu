<#
  check-schedule.ps1  ——  定时唤醒/休眠/提醒 自检
  ---------------------------------------------------------------------------
  跑法（普通权限即可，waketimers 那段要管理员，没有就退回读导出的日志）：
      powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\check-schedule.ps1

  打印：
    1. 三个任务的 State / 下次运行 / 上次结果 / WakeToRun / 触发器 / 动作
    2. schtasks /query 原始回显（人工核对用）
    3. WakeToRun 的 XML 解析结果（真·<WakeToRun>true</WakeToRun>）
    4. powercfg：休眠是否可用（S4）、唤醒定时器策略、waketimers 列表
    5. F:\qqbot\logs\boot.log 最近 20 行

  同时把完整输出写成 UTF-8 文件：F:\qqbot\logs\check-schedule.log
  （bash/PowerShell 抓 stdout 会变 GBK 乱码，读这个文件最稳）
#>
[CmdletBinding()]
param(
    [string]$OutFile = "",
    [int]$TailLines = 20
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
if (-not $OutFile) { $OutFile = "$QQBOT_ROOT\logs\check-schedule.log" }
$ErrorActionPreference = 'Continue'

$buf = New-Object System.Collections.Generic.List[string]

function Add-Line {
    param([string]$s = '')
    $buf.Add($s)
}

function Add-Section {
    param([string]$t)
    Add-Line ''
    Add-Line ('=' * 78)
    Add-Line ('  ' + $t)
    Add-Line ('=' * 78)
}

function Test-Admin {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $p = New-Object Security.Principal.WindowsPrincipal($id)
        return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

$isAdmin = Test-Admin

Add-Line ('check-schedule.ps1   ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Add-Line ('host=' + $env:COMPUTERNAME + '  user=' + $env:USERDOMAIN + '\' + $env:USERNAME + '  elevated=' + $isAdmin)

# ---------------------------------------------------------------------------
Add-Section '1. 计划任务概览'
# ---------------------------------------------------------------------------
$taskNames = @('QQBootWake', 'QQSleepReminder', 'QQSleep2325', 'DSH_Shutdown_2325', 'DSH_Remind_2320')

foreach ($n in $taskNames) {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if (-not $t) {
        Add-Line ('  [' + $n + ']  <不存在>')
        continue
    }
    $i = Get-ScheduledTaskInfo -TaskName $n -ErrorAction SilentlyContinue
    Add-Line ('  [' + $n + ']')
    Add-Line ('      State          : ' + $t.State)
    Add-Line ('      RunLevel       : ' + $t.Principal.RunLevel + '   LogonType: ' + $t.Principal.LogonType)
    Add-Line ('      UserId         : ' + $t.Principal.UserId)
    if ($i) {
        Add-Line ('      NextRunTime    : ' + $i.NextRunTime)
        Add-Line ('      LastRunTime    : ' + $i.LastRunTime + '   LastResult: ' + $i.LastTaskResult + '  (0=成功)')
        Add-Line ('      MissedRuns     : ' + $i.NumberOfMissedRuns)
    }
    Add-Line ('      WakeToRun      : ' + $t.Settings.WakeToRun)
    Add-Line ('      DisallowStartIfOnBatteries : ' + $t.Settings.DisallowStartIfOnBatteries + '   StopIfGoingOnBatteries: ' + $t.Settings.StopIfGoingOnBatteries)
    foreach ($tr in $t.Triggers) {
        $cls = ''
        try { $cls = $tr.CimClass.CimClassName } catch { $cls = '?' }
        Add-Line ('      Trigger        : ' + $cls + '  StartBoundary=' + $tr.StartBoundary + '  Enabled=' + $tr.Enabled)
    }
    foreach ($a in $t.Actions) {
        Add-Line ('      Action         : ' + $a.Execute + ' ' + $a.Arguments)
    }
}

# ---------------------------------------------------------------------------
Add-Section '2. schtasks /query 原始回显'
# ---------------------------------------------------------------------------
foreach ($n in @('QQBootWake', 'QQSleepReminder', 'QQSleep2325')) {
    Add-Line ('  --- schtasks /query /tn ' + $n + ' /v /fo LIST ---')
    $raw = & schtasks.exe /query /tn $n /v /fo LIST 2>&1 | Out-String
    foreach ($ln in ($raw -split "`r?`n")) {
        if ($ln.Trim() -ne '') { Add-Line ('  ' + $ln.TrimEnd()) }
    }
}

# ---------------------------------------------------------------------------
Add-Section '3. WakeToRun 的 XML 解析结果（判断真的写进去了没）'
# ---------------------------------------------------------------------------
foreach ($n in @('QQBootWake', 'QQSleep2325', 'QQSleepReminder')) {
    $xml = ''
    try { $xml = Export-ScheduledTask -TaskName $n -ErrorAction Stop } catch { }
    if (-not $xml) { Add-Line ('  [' + $n + '] 导出 XML 失败或任务不存在'); continue }
    $w = 'false'
    if ($xml -match '<WakeToRun>\s*true\s*</WakeToRun>') { $w = 'true' }
    $ac = 'false'; if ($xml -match '<DisallowStartIfOnBatteries>\s*true\s*</DisallowStartIfOnBatteries>') { $ac = 'true' }
    $sg = 'false'; if ($xml -match '<StopIfGoingOnBatteries>\s*true\s*</StopIfGoingOnBatteries>') { $sg = 'true' }
    $startWhenAvail = 'false'; if ($xml -match '<StartWhenAvailable>\s*true\s*</StartWhenAvailable>') { $startWhenAvail = 'true' }
    Add-Line ('  [' + $n + '] <WakeToRun>' + $w + '</WakeToRun>   DisallowStartIfOnBatteries=' + $ac + '  StopIfGoingOnBatteries=' + $sg + '  StartWhenAvailable=' + $startWhenAvail)
}

# ---------------------------------------------------------------------------
Add-Section '4. powercfg：休眠可用性 / 唤醒定时器策略'
# ---------------------------------------------------------------------------
Add-Line '  --- powercfg /a ---'
$pa = & powercfg.exe /a 2>&1 | Out-String
foreach ($ln in ($pa -split "`r?`n")) {
    if ($ln.Trim() -ne '') { Add-Line ('  ' + $ln.TrimEnd()) }
}

Add-Line ''
Add-Line '  --- 唤醒定时器策略 (SUB_SLEEP RTCWAKE, 1=允许唤醒) ---'
$q = & powercfg.exe /query SCHEME_CURRENT SUB_SLEEP bd3b718a-0680-4d9d-8ab2-e1d2b4ac806d 2>&1 | Out-String
foreach ($ln in ($q -split "`r?`n")) {
    if ($ln.Trim() -ne '') { Add-Line ('  ' + $ln.TrimEnd()) }
}

Add-Line ''
Add-Line '  --- powercfg /waketimers ---'
if ($isAdmin) {
    $wt = & powercfg.exe /waketimers 2>&1 | Out-String
    foreach ($ln in ($wt -split "`r?`n")) {
        if ($ln.Trim() -ne '') { Add-Line ('  ' + $ln.TrimEnd()) }
    }
} else {
    Add-Line '  [非管理员] 本进程跑不了 powercfg /waketimers，改读 install 时导出的快照：'
    $wf = "$QQBOT_ROOT\logs\waketimers.log"
    if (Test-Path -LiteralPath $wf) {
        $stamp = (Get-Item -LiteralPath $wf).LastWriteTime
        Add-Line ('  文件: ' + $wf + '  导出时间: ' + $stamp)
        foreach ($ln in (Get-Content -LiteralPath $wf -Encoding UTF8)) {
            if ($ln.Trim() -ne '') { Add-Line ('  ' + $ln.TrimEnd()) }
        }
        Add-Line '  （想看实时列表：管理员 PowerShell 里跑 powercfg /waketimers）'
    } else {
        Add-Line ('  也没有快照文件：' + $wf)
    }
}

# ---------------------------------------------------------------------------
Add-Section ('5. boot.log 最近 ' + $TailLines + ' 行')
# ---------------------------------------------------------------------------
$blog = "$QQBOT_ROOT\logs\boot.log"
if (Test-Path -LiteralPath $blog) {
    $tail = Get-Content -LiteralPath $blog -Tail $TailLines -ErrorAction SilentlyContinue
    foreach ($ln in $tail) { Add-Line ('  ' + $ln) }
} else {
    Add-Line ('  <不存在> ' + $blog)
}

# ---------------------------------------------------------------------------
# 输出
# ---------------------------------------------------------------------------
$text = $buf -join [Environment]::NewLine

try {
    $dir = Split-Path -Parent $OutFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $text | Out-File -FilePath $OutFile -Encoding utf8 -ErrorAction Stop
} catch {
    Write-Host ('[warn] 写 ' + $OutFile + ' 失败: ' + $_.Exception.Message)
}

Write-Host $text
Write-Host ''
Write-Host ('[ok] 完整输出已写入 ' + $OutFile)
exit 0
