<#
  install-schedule-tasks.ps1  ——  一次性提权安装脚本
  ===========================================================================
  谁调用：scripts\install-schedule.cmd（它会 Start-Process -Verb RunAs 弹一次 UAC）
  做五件事：
    1) 打开休眠（powercfg /hibernate on）—— 没有 hiberfil.sys 时 shutdown /h 会直接失败
    2) 允许唤醒定时器（SUB_SLEEP RTCWAKE 交流电/电池都设 1 + setactive）
    3) 注册 QQBootWake    每天 07:30 + AtLogOn，WakeToRun=true  -> cmd /c boot-tasks.cmd
    4) 注册 QQSleepReminder 每天 23:20  -> sleep-reminder.ps1
       注册 QQSleep2325     每天 23:25  -> sleep-2325.cmd (shutdown /h /f，S4)
    5) Disable 会打架的旧任务 DSH_Shutdown_2325 / DSH_Remind_2320（只停不禁用不删）
       并导出 powercfg /a、powercfg /waketimers 到 F:\qqbot\logs\

  日志：F:\qqbot\logs\install-schedule.log（UTF-8）
  为什么不用 Start-Transcript：PS 5.1 的 Start-Transcript 没有 -Encoding，输出会混编码。

  全部路径都是绝对路径；没有任何交互（不需要人在窗口里按键）。
  ===========================================================================
#>
[CmdletBinding()]
param(
    [string]$LogPath = 'F:\qqbot\logs\install-schedule.log'
)

$ErrorActionPreference = 'Continue'

$script:LogOk = $true
function Log {
    param([string]$Message)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    Write-Host $line
    try {
        $dir = Split-Path -Parent $LogPath
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 -ErrorAction Stop
    } catch { $script:LogOk = $false }
}

$LOG = 'F:\qqbot\logs\install-schedule.log'
# 每跑一次用一个分隔头，别把历史冲掉
Log '============================================================'
Log 'install-schedule-tasks.ps1  START'
Log ('logfile=' + $LOG)

# ---------------------------------------------------------------------------
# 0. 前置检查：必须提权
# ---------------------------------------------------------------------------
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$pr = New-Object Security.Principal.WindowsPrincipal($id)
$isAdmin = $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$sid = $id.User.Value
$account = $env:USERDOMAIN + '\' + $env:USERNAME

Log ('user=' + $account + '  sid=' + $sid + '  elevated=' + $isAdmin)
if (-not $isAdmin) {
    Log 'FATAL: 不是管理员权限，什么都做不了。请用 install-schedule.cmd 走 UAC。'
    Log 'INSTALL_FAILED rc=5 reason=not-elevated'
    exit 5
}

$fail = 0

# ---------------------------------------------------------------------------
# 1. 打开休眠（S4）
# ---------------------------------------------------------------------------
Log '--- [1] enable hibernate (S4) ---'
$hib = 'C:\hiberfil.sys'
$before = [bool](Get-Item -LiteralPath $hib -Force -ErrorAction SilentlyContinue)
Log ('hiberfil.sys exists before = ' + $before)

if (-not $before) {
    $o = & powercfg.exe /hibernate on 2>&1 | Out-String
    Log ('powercfg /hibernate on -> ' + ($o.Trim() -replace "`r?`n", ' | '))
    # hiberfil.sys 是隐藏系统文件，最多等 30 秒
    for ($i = 1; $i -le 15; $i++) {
        if (Get-Item -LiteralPath $hib -Force -ErrorAction SilentlyContinue) { break }
        Start-Sleep -Seconds 2
    }
}

$after = [bool](Get-Item -LiteralPath $hib -Force -ErrorAction SilentlyContinue)
Log ('hiberfil.sys exists after  = ' + $after)
if ($after) {
    try {
        $f = Get-Item -LiteralPath $hib -Force
        Log ('hiberfil.sys size = ' + [math]::Round($f.Length / 1GB, 2) + ' GB')
    } catch { }
}

$pcfgA = (& powercfg.exe /a 2>&1 | Out-String)
Log ('powercfg /a => ' + ($pcfgA.Trim() -replace "`r?`n", ' / '))
if (($pcfgA -match 'S4') -or (($pcfgA -match '休眠') -and ($pcfgA -notmatch '尚未启用'))) {
    Log 'hibernate: S4 可用（powercfg /a 的可用列表里有「休眠」/ S4）'
} else {
    Log 'WARN: powercfg /a 里没看到 S4 字样，人工核对上面的输出'
    $fail++
}

# ---------------------------------------------------------------------------
# 2. 允许唤醒定时器
# ---------------------------------------------------------------------------
Log '--- [2] allow wake timers (SUB_SLEEP RTCWAKE = 1, AC + DC) ---'
$rtc = 'bd3b718a-0680-4d9d-8ab2-e1d2b4ac806d'
& powercfg.exe /setacvalueindex SCHEME_CURRENT SUB_SLEEP $rtc 1 2>&1 | Out-Null
& powercfg.exe /setdcvalueindex SCHEME_CURRENT SUB_SLEEP $rtc 1 2>&1 | Out-Null
& powercfg.exe /setactive SCHEME_CURRENT 2>&1 | Out-Null
$q = & powercfg.exe /query SCHEME_CURRENT SUB_SLEEP $rtc 2>&1 | Out-String
Log ('RTCWAKE query => ' + ($q.Trim() -replace "`r?`n", ' / '))

# ---------------------------------------------------------------------------
# 3/4. 注册任务（XML 方式，直接控制 WakeToRun）
# ---------------------------------------------------------------------------
function Set-TaskFromXml {
    param([string]$Name, [string]$Xml)
    try {
        Register-ScheduledTask -TaskName $Name -Xml $Xml -Force -ErrorAction Stop | Out-Null
        Log ('register: ' + $Name + ' OK')
        return $true
    } catch {
        Log ('register: ' + $Name + ' FAILED -> ' + $_.Exception.Message)
        return $false
    }
}

function New-TaskXml {
    param(
        [string]$StartBoundary,
        [bool]$WakeToRun,
        [string]$Exec,
        [string]$ArgLine,   # 不能叫 $Args：那是 PowerShell 自动变量，插值恒为空（2026-11-26 的 bug）
        [string]$WorkDir,
        [bool]$WithLogonTrigger,
        [string]$ExecLimit = 'PT30M'
    )
    $wake = 'false'; if ($WakeToRun) { $wake = 'true' }
    $logon = ''
    if ($WithLogonTrigger) {
        $logon = @"

    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$script:sid</UserId>
    </LogonTrigger>
"@
    }
    $wd = ''
    if ($WorkDir) { $wd = '<WorkingDirectory>' + $WorkDir + '</WorkingDirectory>' }

    # 自检：参数为空说明又踩了 $Args 那个坑，宁可炸也别注册一个空动作的任务
    if ([string]::IsNullOrWhiteSpace($ArgLine)) {
        throw 'New-TaskXml: ArgLine 为空，拒绝生成 <Arguments> 为空的 XML（2026-11-26 的 bug 就是这个）'
    }

    return @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Date>$([DateTime]::Now.ToString('yyyy-MM-ddTHH:mm:ss'))</Date>
    <Author>$script:account</Author>
    <Description>qqbot scheduled task (installed by install-schedule-tasks.ps1)</Description>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>$StartBoundary</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>$logon
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$script:sid</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>$wake</WakeToRun>
    <ExecutionTimeLimit>$ExecLimit</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$Exec</Command>
      <Arguments>$ArgLine</Arguments>$wd
    </Exec>
  </Actions>
</Task>
"@
}

$script:sid = $sid
$script:account = $account

# ---- 3. QQBootWake：07:30 唤醒 + AtLogOn ----
Log '--- [3] QQBootWake (daily 07:30, WakeToRun=true, + AtLogOn) ---'
$xmlBoot = New-TaskXml -StartBoundary '2026-11-26T07:30:00' -WakeToRun $true `
    -Exec 'cmd.exe' -Args '/c "F:\qqbot\scripts\boot-tasks.cmd"' -WorkDir 'F:\qqbot\scripts' `
    -WithLogonTrigger $true -ExecLimit 'PT30M'
if (-not (Set-TaskFromXml -Name 'QQBootWake' -Xml $xmlBoot)) { $fail++ }

# ---- 4a. QQSleepReminder：23:20 ----
Log '--- [4a] QQSleepReminder (daily 23:20 -> sleep-reminder.ps1) ---'
$xmlRemind = New-TaskXml -StartBoundary '2026-11-25T23:20:00' -WakeToRun $false `
    -Exec 'powershell.exe' -Args '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "F:\qqbot\scripts\sleep-reminder.ps1"' -WorkDir 'F:\qqbot\scripts' `
    -WithLogonTrigger $false -ExecLimit 'PT10M'
if (-not (Set-TaskFromXml -Name 'QQSleepReminder' -Xml $xmlRemind)) { $fail++ }

# ---- 4b. QQSleep2325：23:25 休眠 ----
Log '--- [4b] QQSleep2325 (daily 23:25 -> sleep-2325.cmd = shutdown /h /f) ---'
$xmlSleep = New-TaskXml -StartBoundary '2026-11-25T23:25:00' -WakeToRun $false `
    -Exec 'cmd.exe' -Args '/c "F:\qqbot\scripts\sleep-2325.cmd"' -WorkDir 'F:\qqbot\scripts' `
    -WithLogonTrigger $false -ExecLimit 'PT5M'
if (-not (Set-TaskFromXml -Name 'QQSleep2325' -Xml $xmlSleep)) { $fail++ }

# ---------------------------------------------------------------------------
# 5. Disable 旧任务（只 Disable，不删：/s 会让 07:30 唤醒失效）
# ---------------------------------------------------------------------------
Log '--- [5] disable conflicting legacy tasks (disable, NOT delete) ---'
foreach ($old in @('DSH_Shutdown_2325', 'DSH_Remind_2320')) {
    $t = Get-ScheduledTask -TaskName $old -ErrorAction SilentlyContinue
    if (-not $t) { Log ('legacy ' + $old + ': not found, skip'); continue }
    try {
        Disable-ScheduledTask -TaskName $old -ErrorAction Stop | Out-Null
        $now = (Get-ScheduledTask -TaskName $old).State
        Log ('legacy ' + $old + ': Disabled, state now = ' + $now)
    } catch {
        Log ('legacy ' + $old + ': disable FAILED -> ' + $_.Exception.Message)
        $fail++
    }
}

# ---------------------------------------------------------------------------
# 6. 导出 powercfg 证据 + 校验
# ---------------------------------------------------------------------------
Log '--- [6] export powercfg evidence ---'
$wtFile = 'F:\qqbot\logs\waketimers.log'
$paFile = 'F:\qqbot\logs\powercfg-a.log'

$wt = (& powercfg.exe /waketimers 2>&1 | Out-String)
Log ('powercfg /waketimers => ' + ($wt.Trim() -replace "`r?`n", ' / '))
try { $wt | Out-File -FilePath $wtFile -Encoding utf8 -ErrorAction Stop; Log ('wrote ' + $wtFile) } catch { Log ('write ' + $wtFile + ' failed: ' + $_.Exception.Message) }

try { $pcfgA | Out-File -FilePath $paFile -Encoding utf8 -ErrorAction Stop; Log ('wrote ' + $paFile) } catch { Log ('write ' + $paFile + ' failed: ' + $_.Exception.Message) }

# 唤醒定时器里有没有 QQBootWake 的 07:30
$hasWake = $false
if ($wt -match 'QQBootWake') { $hasWake = $true }
if ($wt -match '07:30' -or $wt -match '7:30') { $hasWake = $true }
if ($hasWake) {
    Log 'waketimers: 已看到 07:30 / QQBootWake 的唤醒定时器'
} else {
    Log 'WARN: waketimers 里没匹配到 QQBootWake / 07:30，人工看 logs\waketimers.log'
    $fail++
}

# 三个任务最终状态
Log '--- [7] final task states ---'
foreach ($n in @('QQBootWake', 'QQSleepReminder', 'QQSleep2325')) {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if (-not $t) { Log ($n + ': MISSING'); $fail++; continue }
    $i = Get-ScheduledTaskInfo -TaskName $n -ErrorAction SilentlyContinue
    $nr = ''
    if ($i) { $nr = [string]$i.NextRunTime }
    Log ($n + ': State=' + $t.State + ' WakeToRun=' + $t.Settings.WakeToRun + ' NextRunTime=' + $nr)
    $xml = ''
    try { $xml = Export-ScheduledTask -TaskName $n -ErrorAction Stop } catch { }
    if ($xml -match '<WakeToRun>\s*true\s*</WakeToRun>') { Log ('  ' + $n + ': XML <WakeToRun>true</WakeToRun> 确认') }
}

if ($fail -gt 0) {
    Log ('INSTALL_DONE WITH WARNINGS fail_count=' + $fail)
    Log '============================================================'
    exit 1
} else {
    Log 'INSTALL_DONE rc=0 all-good'
    Log '============================================================'
    exit 0
}
