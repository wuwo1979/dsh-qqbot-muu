<#
  fix-schedule-admin.ps1  ——  修复 qqbot 的三个计划任务（需要管理员）

  ==== 为什么要跑这个 ============================================================
  2026-11-26 复盘：三个任务的动作 XML 里 <Arguments> 是空的
  （install-schedule-tasks.ps1 的 New-TaskXml 把形参命名成了 $Args，
   而 $Args 是 PowerShell 自动变量，插值结果永远是空字符串），
  所以每天叫起来的只是一个裸 cmd.exe / powershell.exe：
    - boot-tasks.cmd 从来没被执行过（boot.log 停在 2026-11-25 23:01）
    - 23:25 从来没有真的休眠
    - 23:20 从来没有真的弹提醒
    - LastTaskResult = 3221225786 = 0xC000013A (STATUS_CONTROL_C_EXIT)：
      控制台进程被关窗/被结束，不是 DLL 初始化失败（0xC0000142 是 3221225794）

  本脚本做四件事，全部幂等，可反复执行：
    1) powercfg /hibernate on + 打开 RTCWAKE（允许唤醒定时器）
    2) 打开 Microsoft-Windows-TaskScheduler/Operational 事件日志（以后查 100/101/102/111）
    3) 用带正确 <Arguments> 的 XML 重新注册三个任务
       - QQBootWake   : 07:30 唤醒 + 登录 + 会话解锁 -> wait-desktop.ps1 -> boot-tasks.cmd
       - QQSleepReminder: 23:20 -> sleep-reminder.ps1
       - QQSleep2325  : 23:25 -> sleep-2325.cmd
    4) 回读校验每条任务的 <Arguments> 非空（防止这次的 bug 再次发生），并打印
       powercfg /waketimers 的结果供核对

  用法（管理员 PowerShell）：
    powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\fix-schedule-admin.ps1 -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\fix-schedule-admin.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\fix-schedule-admin.ps1 -RemoveLegacy
    powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\fix-schedule-admin.ps1 -NoUnlockTrigger

  -DryRun 只读：不做任何修改，可以在非管理员窗口里跑，用来对账。
  日志：F:\qqbot\logs\fix-schedule.log（UTF-8 无 BOM）

  退出码：0 = 全部就绪；5 = 不是管理员（且没加 -DryRun）；6 = 有步骤失败
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$RemoveLegacy,
    [switch]$NoUnlockTrigger,
    [int]$BootWaitTimeoutSec = 2700
)

$ErrorActionPreference = 'Continue'

# ------------------------------------------------------------------ 常量 / 日志
$QQROOT = 'F:\qqbot'
$SCRIPTS = Join-Path $QQROOT 'scripts'
$LOGDIR = Join-Path $QQROOT 'logs'
$LOGFILE = Join-Path $LOGDIR 'fix-schedule.log'
$TASK_BOOT = 'QQBootWake'
$TASK_REMIND = 'QQSleepReminder'
$TASK_SLEEP = 'QQSleep2325'
$LEGACY = @('DSH_Shutdown_2325', 'DSH_Remind_2320')

$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:Fail = 0
$script:Warn = 0

function Add-Log {
    param([string]$Msg)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Msg
    try {
        if (-not (Test-Path -LiteralPath $LOGDIR)) { New-Item -ItemType Directory -Path $LOGDIR -Force | Out-Null }
        [System.IO.File]::AppendAllText($LOGFILE, $line + "`r`n", $script:Utf8)
    } catch { }
    try { Write-Host $line } catch { }
}

function Step-Fail {
    param([string]$Msg)
    $script:Fail++
    Add-Log ('FAIL  ' + $Msg)
}

function Step-Warn {
    param([string]$Msg)
    $script:Warn++
    Add-Log ('WARN  ' + $Msg)
}

function Step-Ok {
    param([string]$Msg)
    Add-Log ('OK    ' + $Msg)
}

# ------------------------------------------------------------------ 身份检查
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = ([Security.Principal.WindowsPrincipal]$identity).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
$sid = $identity.User.Value
$account = $identity.Name

Add-Log '============================================================'
Add-Log ('=== fix-schedule-admin START dryrun=' + $DryRun.IsPresent + ' admin=' + $isAdmin)
Add-Log ('    account=' + $account + ' sid=' + $sid)
Add-Log ('    ps=' + $PSVersionTable.PSVersion + ' os=' + [Environment]::OSVersion.Version)

if (-not $isAdmin -and -not $DryRun) {
    Add-Log 'ERROR 需要管理员权限。请用「以管理员身份运行」的 PowerShell 执行：'
    Add-Log ('  powershell -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"')
    Add-Log '（如果只是想看会改什么，先加 -DryRun，非管理员也能跑）'
    exit 5
}

# ------------------------------------------------------------------ 0. 预检
Add-Log '--- [0] preflight ---'
$mustExist = @(
    (Join-Path $SCRIPTS 'boot-tasks.cmd'),
    (Join-Path $SCRIPTS 'wait-desktop.ps1'),
    (Join-Path $SCRIPTS 'sleep-reminder.ps1'),
    (Join-Path $SCRIPTS 'sleep-2325.cmd'),
    (Join-Path $SCRIPTS 'qq-whitelist.cmd')
)
foreach ($f in $mustExist) {
    if (Test-Path -LiteralPath $f) { Step-Ok ('exists: ' + $f) }
    else { Step-Fail ('missing file: ' + $f) }
}

# ------------------------------------------------------------------ 1. 休眠 / 唤醒定时器
Add-Log '--- [1] hibernate + RTCWAKE (allow wake timers) ---'
if ($DryRun) {
    Add-Log 'DRYRUN powercfg /hibernate on'
    Add-Log 'DRYRUN powercfg /setacvalueindex SCHEME_CURRENT 238C9FA8-0AAD-41ED-83F4-97BE242C8F20 BD3B718A-0680-4D9D-8AB2-E1D2B4AC806D 1'
    Add-Log 'DRYRUN powercfg /setdcvalueindex SCHEME_CURRENT 238C9FA8-0AAD-41ED-83F4-97BE242C8F20 BD3B718A-0680-4D9D-8AB2-E1D2B4AC806D 1'
    Add-Log 'DRYRUN powercfg /setactive SCHEME_CURRENT'
} else {
    $out = (& powercfg /hibernate on 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { Step-Fail ('powercfg /hibernate on rc=' + $LASTEXITCODE + ' ' + $out.Trim()) }
    else { Step-Ok 'powercfg /hibernate on' }

    $subSleep = '238C9FA8-0AAD-41ED-83F4-97BE242C8F20'
    $rtcWake = 'BD3B718A-0680-4D9D-8AB2-E1D2B4AC806D'
    & powercfg /setacvalueindex SCHEME_CURRENT $subSleep $rtcWake 1 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Step-Fail ('setacvalueindex RTCWAKE rc=' + $LASTEXITCODE) } else { Step-Ok 'RTCWAKE AC=1' }
    & powercfg /setdcvalueindex SCHEME_CURRENT $subSleep $rtcWake 1 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Step-Fail ('setdcvalueindex RTCWAKE rc=' + $LASTEXITCODE) } else { Step-Ok 'RTCWAKE DC=1' }
    & powercfg /setactive SCHEME_CURRENT 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Step-Warn ('powercfg /setactive rc=' + $LASTEXITCODE) }

    # 回读：先试注册表（locale 无关），读不到再看 powercfg /q
    $scheme = (powercfg /getactivescheme 2>&1 | Out-String)
    $schemeGuid = ''
    if ($scheme -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {
        $schemeGuid = $Matches[1]
    }
    $verified = $false
    if ($schemeGuid) {
        $kp = 'HKLM:\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes\' + $schemeGuid + '\' + $subSleep + '\' + $rtcWake
        try {
            $v = Get-ItemProperty -LiteralPath $kp -ErrorAction Stop
            Add-Log ('      registry ACSettingIndex=' + $v.ACSettingIndex + ' DCSettingIndex=' + $v.DCSettingIndex)
            if ($v.ACSettingIndex -eq 1 -and $v.DCSettingIndex -eq 1) { $verified = $true }
        } catch {
            Add-Log '      registry key not present (scheme 未做过自定义)，改用 powercfg /q 回读'
        }
    }
    if (-not $verified) {
        $q = (powercfg /q SCHEME_CURRENT $subSleep $rtcWake 2>&1 | Out-String)
        $hit = ([regex]::Matches($q, '0x00000001')).Count
        Add-Log ('      powercfg /q RTCWAKE: 出现 0x00000001 次数=' + $hit)
        Add-Log ('      raw: ' + ($q -replace '\s+', ' ').Trim())
        if ($hit -ge 1) { $verified = $true }
    }
    if ($verified) { Step-Ok 'RTCWAKE verified (allow wake timers on)' }
    else { Step-Warn 'RTCWAKE 回读不确定，请手工核对：powercfg /q SCHEME_CURRENT SUB_SLEEP RTCWAKE' }
}

# ------------------------------------------------------------------ 2. 打开任务计划日志
Add-Log '--- [2] enable TaskScheduler Operational log ---'
$logName = 'Microsoft-Windows-TaskScheduler/Operational'
$curLog = (& wevtutil gl $logName 2>&1 | Out-String)
$logOn = ($curLog -match '(?m)^\s*enabled:\s*true')
$curMax = '?'
if ($curLog -match 'maxSize:\s*(\d+)') { $curMax = $Matches[1] }
Add-Log ('      current: enabled=' + $logOn + ' maxSize=' + $curMax)
if ($DryRun) {
    Add-Log ('DRYRUN wevtutil sl ' + $logName + ' /e:true /ms:33554432')
} else {
    $r = (& wevtutil sl $logName /e:true /ms:33554432 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { Step-Warn ('wevtutil sl rc=' + $LASTEXITCODE + ' ' + $r.Trim()) }
    else {
        $after = (& wevtutil gl $logName 2>&1 | Out-String)
        if ($after -match '(?m)^\s*enabled:\s*true') { Step-Ok 'TaskScheduler/Operational enabled (32MB)' }
        else { Step-Fail 'TaskScheduler/Operational 仍然未启用' }
    }
}

# ------------------------------------------------------------------ 3. 任务 XML
$script:XmlTemplate = @'
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Date>__DATE__</Date>
    <Author>__ACCOUNT__</Author>
    <Description>__DESC__</Description>
  </RegistrationInfo>
  <Triggers>
__TRIGGERS__
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>__SID__</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>__SWA__</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>__WAKE__</WakeToRun>
    <ExecutionTimeLimit>__LIMIT__</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT10M</Interval>
      <Count>__RESTART__</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>__EXEC__</Command>
      <Arguments>__ARGS__</Arguments>
      <WorkingDirectory>__WD__</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
'@

function ConvertTo-XmlText {
    param([string]$s)
    if ($null -eq $s) { return '' }
    return [System.Security.SecurityElement]::Escape($s)
}

function ConvertFrom-XmlText {
    param([string]$s)
    if ([string]::IsNullOrEmpty($s)) { return '' }
    return [System.Net.WebUtility]::HtmlDecode($s)
}

function New-CalendarTrigger {
    param([string]$StartBoundary)
    $s = @"
    <CalendarTrigger>
      <StartBoundary>$StartBoundary</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
"@
    return $s.Trim()
}

function New-LogonTrigger {
    $s = @"
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>__SID__</UserId>
    </LogonTrigger>
"@
    return ($s.Trim() -replace '__SID__', [System.Security.SecurityElement]::Escape($sid))
}

function New-UnlockTrigger {
    $s = @"
    <SessionStateChangeTrigger>
      <Enabled>true</Enabled>
      <UserId>__SID__</UserId>
      <StateChange>SessionUnlock</StateChange>
    </SessionStateChangeTrigger>
"@
    return ($s.Trim() -replace '__SID__', [System.Security.SecurityElement]::Escape($sid))
}

function New-TaskXml {
    param(
        [string]$Description,
        [string[]]$TriggerBlocks,
        [bool]$WakeToRun = $false,
        [bool]$StartWhenAvailable = $true,
        [string]$ExecLimit = 'PT30M',
        [int]$RestartCount = 0,
        [string]$Exec,
        [string]$ArgLine,
        [string]$WorkDir
    )
    $wake = 'false'; if ($WakeToRun) { $wake = 'true' }
    $swa = 'false'; if ($StartWhenAvailable) { $swa = 'true' }

    $xml = $script:XmlTemplate
    $xml = $xml.Replace('__DATE__', (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'))
    $xml = $xml.Replace('__ACCOUNT__', (ConvertTo-XmlText $account))
    $xml = $xml.Replace('__DESC__', (ConvertTo-XmlText $Description))
    $xml = $xml.Replace('__TRIGGERS__', ($TriggerBlocks -join "`r`n"))
    $xml = $xml.Replace('__SID__', (ConvertTo-XmlText $sid))
    $xml = $xml.Replace('__SWA__', $swa)
    $xml = $xml.Replace('__WAKE__', $wake)
    $xml = $xml.Replace('__LIMIT__', $ExecLimit)
    $xml = $xml.Replace('__RESTART__', [string]$RestartCount)
    $xml = $xml.Replace('__EXEC__', (ConvertTo-XmlText $Exec))
    $xml = $xml.Replace('__ARGS__', (ConvertTo-XmlText $ArgLine))
    $xml = $xml.Replace('__WD__', (ConvertTo-XmlText $WorkDir))

    # 自检：这次的 bug 就是 <Arguments> 被插成空串，这里直接挡住
    if ($xml -match '<Arguments>\s*</Arguments>') {
        throw ('BUG: Arguments 为空（Exec=' + $Exec + '），拒绝注册')
    }
    return $xml
}

function Get-TaskFacts {
    param([string]$Name)
    $x = ''
    try { $x = (Export-ScheduledTask -TaskName $Name -ErrorAction Stop) } catch { return $null }
    if (-not $x) { return $null }
    $cmd = ''; if ($x -match '<Command>(.*?)</Command>') { $cmd = $Matches[1] }
    $arg = ''; if ($x -match '<Arguments>(.*?)</Arguments>') { $arg = $Matches[1] }
    $wake = ($x -match '<WakeToRun>true</WakeToRun>')
    $swa = ($x -match '<StartWhenAvailable>true</StartWhenAvailable>')
    $trig = ([regex]::Matches($x, '<CalendarTrigger>|<LogonTrigger>|<SessionStateChangeTrigger>|<BootTrigger>')).Count
    [pscustomobject]@{
        Command            = (ConvertFrom-XmlText $cmd)
        Arguments          = (ConvertFrom-XmlText $arg)
        WakeToRun          = [bool]$wake
        StartWhenAvailable = [bool]$swa
        TriggerCount       = $trig
        XmlLength          = $x.Length
    }
}

function Install-One {
    param(
        [string]$Name,
        [string]$Description,
        [string[]]$TriggerBlocks,
        [bool]$WakeToRun,
        [bool]$StartWhenAvailable,
        [string]$ExecLimit,
        [int]$RestartCount,
        [string]$Exec,
        [string]$ArgLine,
        [string]$WorkDir,
        [string]$Tag
    )

    Add-Log ('--- [3] ' + $Name + ' (' + $Tag + ') ---')
    $desiredXml = New-TaskXml -Description $Description -TriggerBlocks $TriggerBlocks `
        -WakeToRun $WakeToRun -StartWhenAvailable $StartWhenAvailable `
        -ExecLimit $ExecLimit -RestartCount $RestartCount `
        -Exec $Exec -ArgLine $ArgLine -WorkDir $WorkDir
    Add-Log ('      desired: exec=' + $Exec)
    Add-Log ('               args=' + $ArgLine)
    Add-Log ('               wake=' + $WakeToRun + ' startWhenAvail=' + $StartWhenAvailable + ' limit=' + $ExecLimit + ' restart=' + $RestartCount + ' triggers=' + $TriggerBlocks.Count)

    $cur = Get-TaskFacts -Name $Name
    if ($cur) {
        Add-Log ('      current: exec=' + $cur.Command)
        Add-Log ('               args=[' + $cur.Arguments + '] wake=' + $cur.WakeToRun + ' startWhenAvail=' + $cur.StartWhenAvailable + ' triggers=' + $cur.TriggerCount)
        $same = ($cur.Command -eq $Exec) -and
                ($cur.Arguments -eq $ArgLine) -and
                ([bool]$cur.WakeToRun -eq $WakeToRun) -and
                ([bool]$cur.StartWhenAvailable -eq $StartWhenAvailable) -and
                ($cur.TriggerCount -eq $TriggerBlocks.Count)
        if ($same) {
            Step-Ok ($Name + ' 已经符合目标配置，跳过（幂等）')
            return
        }
        Add-Log ('      differ -> 需要重新注册')
    } else {
        Add-Log '      current: (任务不存在，将新建)'
    }

    if ($DryRun) {
        Add-Log ('DRYRUN Register-ScheduledTask -TaskName ' + $Name + ' -Force  (xml ' + $desiredXml.Length + ' chars)')
        Add-Log ('DRYRUN xml head: ' + ($desiredXml -replace '\s+', ' ').Substring(0, [Math]::Min(220, $desiredXml.Length)))
        return
    }

    $ok = $false
    try {
        Register-ScheduledTask -TaskName $Name -Xml $desiredXml -Force -ErrorAction Stop | Out-Null
        $ok = $true
    } catch {
        $msg = $_.Exception.Message
        Step-Warn ($Name + ' 首次注册失败: ' + $msg)
        if ($desiredXml -match 'SessionStateChangeTrigger') {
            Add-Log '      去掉「会话解锁」触发器再试一次（该触发器在部分版本上不被接受）'
            $fallback = $desiredXml -replace '(?s)\s*<SessionStateChangeTrigger>.*?</SessionStateChangeTrigger>', ''
            $fallback = $fallback -replace '<Arguments>\s*</Arguments>', '<Arguments>X</Arguments>'
            try {
                Register-ScheduledTask -TaskName $Name -Xml $fallback -Force -ErrorAction Stop | Out-Null
                $ok = $true
                Step-Warn ($Name + ' 已注册，但少了「会话解锁」触发器；靠 07:30 + 登录触发器兜底')
            } catch {
                Step-Fail ($Name + ' 回退注册也失败: ' + $_.Exception.Message)
            }
        } else {
            Step-Fail ($Name + ' 注册失败: ' + $msg)
        }
    }

    if (-not $ok) { return }

    # 回读校验
    $after = Get-TaskFacts -Name $Name
    if (-not $after) {
        Step-Fail ($Name + ' 注册后读不回来')
        return
    }
    if ([string]::IsNullOrWhiteSpace($after.Arguments)) {
        Step-Fail ($Name + ' 注册成功但 <Arguments> 仍然为空 —— 本 bug 复发，必须人工检查')
        return
    }
    if ($after.Arguments -ne $ArgLine) {
        Step-Warn ($Name + ' arguments 回读不一致: [' + $after.Arguments + '] != [' + $ArgLine + ']')
    } else {
        Step-Ok ($Name + ' 已注册并回读校验通过: args=[' + $after.Arguments + ']')
    }
    $t = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    if ($t) { Add-Log ('      state=' + $t.State) }
}

# ---- 三个任务的目标状态 ----
$psBase = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File '

$bootArg = $psBase + '"' + (Join-Path $SCRIPTS 'wait-desktop.ps1') + '" -TimeoutSec ' + $BootWaitTimeoutSec
$bootTriggers = @(
    (New-CalendarTrigger -StartBoundary '2026-11-26T07:30:00'),
    (New-LogonTrigger)
)
if (-not $NoUnlockTrigger) { $bootTriggers += (New-UnlockTrigger) }

Install-One -Name $TASK_BOOT `
    -Description 'qqbot 07:30 wake -> wait-desktop.ps1 -> boot-tasks.cmd (fix-schedule-admin.ps1)' `
    -TriggerBlocks $bootTriggers -WakeToRun $true -StartWhenAvailable $true `
    -ExecLimit 'PT1H30M' -RestartCount 2 `
    -Exec 'powershell.exe' -ArgLine $bootArg -WorkDir $SCRIPTS `
    -Tag 'daily 07:30 + logon + session-unlock, WakeToRun=true'

$remindArg = $psBase + '"' + (Join-Path $SCRIPTS 'sleep-reminder.ps1') + '"'
Install-One -Name $TASK_REMIND `
    -Description 'qqbot 23:20 sleep reminder (toast + topmost card) (fix-schedule-admin.ps1)' `
    -TriggerBlocks @((New-CalendarTrigger -StartBoundary '2026-11-25T23:20:00')) `
    -WakeToRun $false -StartWhenAvailable $true `
    -ExecLimit 'PT10M' -RestartCount 0 `
    -Exec 'powershell.exe' -ArgLine $remindArg -WorkDir $SCRIPTS `
    -Tag 'daily 23:20, 脚本内自带 23:15-23:59 时间窗守卫'

$sleepArg = '/c "' + (Join-Path $SCRIPTS 'sleep-2325.cmd') + '"'
Install-One -Name $TASK_SLEEP `
    -Description 'qqbot 23:25 hibernate (shutdown /h /f) (fix-schedule-admin.ps1)' `
    -TriggerBlocks @((New-CalendarTrigger -StartBoundary '2026-11-25T23:25:00')) `
    -WakeToRun $false -StartWhenAvailable $false `
    -ExecLimit 'PT5M' -RestartCount 0 `
    -Exec 'cmd.exe' -ArgLine $sleepArg -WorkDir $SCRIPTS `
    -Tag 'daily 23:25, StartWhenAvailable=false（绝不在白天补跑休眠）'

# ------------------------------------------------------------------ 4. 旧任务
Add-Log '--- [4] legacy tasks ---'
foreach ($old in $LEGACY) {
    $t = Get-ScheduledTask -TaskName $old -ErrorAction SilentlyContinue
    if (-not $t) { Add-Log ('      ' + $old + ': not found, skip'); continue }
    Add-Log ('      ' + $old + ': state=' + $t.State)
    if ($t.State -ne 'Disabled') {
        if ($DryRun) { Add-Log ('DRYRUN Disable-ScheduledTask ' + $old) }
        else {
            try { Disable-ScheduledTask -TaskName $old -ErrorAction Stop | Out-Null; Step-Ok ($old + ' disabled') }
            catch { Step-Warn ($old + ' disable 失败: ' + $_.Exception.Message) }
        }
    }
    if ($RemoveLegacy) {
        if ($DryRun) { Add-Log ('DRYRUN Unregister-ScheduledTask ' + $old) }
        else {
            try { Unregister-ScheduledTask -TaskName $old -Confirm:$false -ErrorAction Stop; Step-Ok ($old + ' removed') }
            catch { Step-Warn ($old + ' 删除失败: ' + $_.Exception.Message) }
        }
    }
}
if (-not $RemoveLegacy) { Add-Log '      保留未删（加 -RemoveLegacy 可删除）' }

# ------------------------------------------------------------------ 5. 汇总
Add-Log '--- [5] summary ---'
foreach ($n in @($TASK_BOOT, $TASK_REMIND, $TASK_SLEEP)) {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if (-not $t) { Add-Log ('      ' + $n + ': MISSING'); continue }
    $i = $t | Get-ScheduledTaskInfo
    $lr = [int64]$i.LastTaskResult
    if ($lr -lt 0) { $lr = $lr + 4294967296 }
    $lrHex = '0x' + ('{0:X8}' -f $lr)
    Add-Log ('      ' + $n + ': state=' + $t.State + ' last=' + $i.LastRunTime + ' result=' + $lrHex + ' next=' + $i.NextRunTime)
}

$wakeOut = ''
try { $wakeOut = (& powercfg /waketimers 2>&1 | Out-String).Trim() } catch { }
if ($wakeOut) { Add-Log ('      waketimers: ' + ($wakeOut -replace '\s+', ' ')) }
else { Add-Log '      waketimers: (空或需要管理员)' }

$hib = ''
try { $hib = (& powercfg /a 2>&1 | Out-String) } catch { }
if ($hib) {
    $hasHib = ($hib -match '休眠')
    Add-Log ('      hibernate available: ' + $hasHib)
    if (-not $hasHib -and -not $DryRun) { Step-Warn 'powercfg /a 里看不到「休眠」，23:25 的 shutdown /h 会失败' }
}

Add-Log ('=== END fail=' + $script:Fail + ' warn=' + $script:Warn + ' dryrun=' + $DryRun.IsPresent)
Add-Log '============================================================'

if ($script:Fail -gt 0) { exit 6 }
exit 0
