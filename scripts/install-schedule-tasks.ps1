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
    [string]$LogPath = "",
    # 2026-12-23：无副作用预览。只生成三个任务的 XML、逐项校验、打印摘要；
    #   不 Register、不 powercfg、不 Disable 任何东西。运维与自检都靠它先看一眼。
    [switch]$Preview
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
if (-not $LogPath) { $LogPath = "$QQBOT_ROOT\logs\install-schedule.log" }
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

$LOG = "$QQBOT_ROOT\logs\install-schedule.log"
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
# 2026-12-23：-Preview 是只读操作（只生成并校验 XML，不注册、不动电源设置），
#   所以不受提权门槛约束 —— 没管理员权限也能先预览核对，这正是预览的用处。
if (-not $isAdmin -and -not $Preview) {
    Log 'FATAL: 不是管理员权限，什么都做不了。请用 install-schedule.cmd 走 UAC。'
    Log 'INSTALL_FAILED rc=5 reason=not-elevated'
    exit 5
}
if (-not $isAdmin -and $Preview) {
    Log 'PREVIEW mode: not elevated, that is fine (nothing will be registered).'
}

$fail = 0

# ---------------------------------------------------------------------------
# 1. 打开休眠（S4）
# ---------------------------------------------------------------------------
# 2026-12-23：整段 1/2 都是写电源设置的，-Preview 下必须整块跳过。
#   之前预览虽然「不注册任务」，却照跑 powercfg /hibernate on 和 RTCWAKE 写入 ——
#   那不是预览，是在后台改用户电源配置。预览只能读，不能写。
if ($Preview) {
    Log '--- [1][2] SKIPPED in preview: powercfg writes are not performed ---'
    # 只读一次当前状态，方便人对着看，绝不写
    $pcfgA = (& powercfg.exe /a 2>&1 | Out-String)
    Log ('powercfg /a (read-only) => ' + ($pcfgA.Trim() -replace "`r?`n", ' / '))
    $hib = Join-Path $env:SystemDrive 'hiberfil.sys'
    Log ('hiberfil.sys exists = ' + [bool](Get-Item -LiteralPath $hib -Force -ErrorAction SilentlyContinue))
} else {
Log '--- [1] enable hibernate (S4) ---'
$hib = Join-Path $env:SystemDrive 'hiberfil.sys'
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
}   # end else (not -Preview)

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
        [string]$ExecLimit = 'PT30M',
        # 2026-12-23：StartWhenAvailable 以前硬编码 true。对 23:25 的休眠任务这是危险的 ——
        #   一旦 23:25 断电/休眠错过了，开机后任务会「补跑」，大白天地把机器再休眠一次。
        #   所以休眠任务必须 false；提醒与开机任务补跑无害，保持 true。
        [bool]$StartWhenAvailable = $true
    )
    $wake = 'false'; if ($WakeToRun) { $wake = 'true' }
    $swa = 'false'; if ($StartWhenAvailable) { $swa = 'true' }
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
    <StartWhenAvailable>$swa</StartWhenAvailable>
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

# 2026-12-23：任务参数一律在这里显式拼好再传进去。
#   以前的写法是 -Args '/c "$QQBOT_ROOT\scripts\sleep-2325.cmd"' —— 单引号让 $QQBOT_ROOT
#   原样留在 XML 里，任务到点执行的是字面量 "$QQBOT_ROOT\...\sleep-2325.cmd"，必然失败。
#   现在用双引号 + 变量拼接，并在生成后逐条断言「没有残留的 $ 符号」。
$argBoot = '/c "' + (Join-Path $QQBOT_ROOT 'scripts\boot-tasks.cmd') + '"'
$argRemind = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $QQBOT_ROOT 'scripts\sleep-reminder.ps1') + '"'
$argSleep = '/c "' + (Join-Path $QQBOT_ROOT 'scripts\sleep-2325.cmd') + '"'
$workDir = Join-Path $QQBOT_ROOT 'scripts'

function Assert-TaskXml {
    # 生成后先验，再决定要不要注册。任何一条不过就抛，宁可不装也不装错。
    param([string]$Name, [string]$Xml, [string]$ExpectExec, [string]$ExpectScript, [bool]$ExpectStartWhenAvailable)
    $doc = New-Object System.Xml.XmlDocument
    $doc.LoadXml($Xml)   # XML 不合法会在这里抛
    $ns = New-Object System.Xml.XmlNamespaceManager($doc.NameTable)
    $ns.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
    $cmd = $doc.SelectSingleNode('//t:Actions/t:Exec/t:Command', $ns).InnerText
    $argsNode = $doc.SelectSingleNode('//t:Actions/t:Exec/t:Arguments', $ns)
    $argText = if ($argsNode) { $argsNode.InnerText } else { '' }
    $swa = $doc.SelectSingleNode('//t:Settings/t:StartWhenAvailable', $ns).InnerText
    $problems = @()
    if ($cmd -ne $ExpectExec) { $problems += "Command=$cmd 期望 $ExpectExec" }
    if ($argText -notlike ('*' + $ExpectScript + '*')) { $problems += "Arguments 里找不到脚本 $ExpectScript" }
    # 核心断言：不许有未展开的 PowerShell 变量残留
    if ($argText -match '\$[A-Za-z_]') { $problems += "Arguments 里残留未展开变量: $argText" }
    if (-not (Test-Path -LiteralPath $ExpectScript)) { $problems += "目标脚本不存在: $ExpectScript" }
    if ($swa -ne $(if ($ExpectStartWhenAvailable) { 'true' } else { 'false' })) { $problems += "StartWhenAvailable=$swa 期望 $ExpectStartWhenAvailable" }
    if ($problems.Count -gt 0) { throw ("任务 $Name 的 XML 校验失败: " + ($problems -join '; ')) }
    return $true
}

# ---- 3. QQBootWake：07:30 唤醒 + AtLogOn ----
Log '--- [3] QQBootWake (daily 07:30, WakeToRun=true, + AtLogOn) ---'
$xmlBoot = New-TaskXml -StartBoundary '2026-11-26T07:30:00' -WakeToRun $true `
    -Exec 'cmd.exe' -ArgLine $argBoot -WorkDir $workDir `
    -WithLogonTrigger $true -ExecLimit 'PT30M' -StartWhenAvailable $true
[void](Assert-TaskXml -Name 'QQBootWake' -Xml $xmlBoot -ExpectExec 'cmd.exe' -ExpectScript (Join-Path $QQBOT_ROOT 'scripts\boot-tasks.cmd') -ExpectStartWhenAvailable $true)
if (-not $Preview) { if (-not (Set-TaskFromXml -Name 'QQBootWake' -Xml $xmlBoot)) { $fail++ } }

# ---- 4a. QQSleepReminder：23:20 ----
Log '--- [4a] QQSleepReminder (daily 23:20 -> sleep-reminder.ps1) ---'
$xmlRemind = New-TaskXml -StartBoundary '2026-11-25T23:20:00' -WakeToRun $false `
    -Exec 'powershell.exe' -ArgLine $argRemind -WorkDir $workDir `
    -WithLogonTrigger $false -ExecLimit 'PT10M' -StartWhenAvailable $true
[void](Assert-TaskXml -Name 'QQSleepReminder' -Xml $xmlRemind -ExpectExec 'powershell.exe' -ExpectScript (Join-Path $QQBOT_ROOT 'scripts\sleep-reminder.ps1') -ExpectStartWhenAvailable $true)
if (-not $Preview) { if (-not (Set-TaskFromXml -Name 'QQSleepReminder' -Xml $xmlRemind)) { $fail++ } }

# ---- 4b. QQSleep2325：23:25 休眠 ----
#   StartWhenAvailable=false：错过就错过，绝不在白天补跑一次休眠。
Log '--- [4b] QQSleep2325 (daily 23:25 -> sleep-2325.cmd = shutdown /h /f) ---'
$xmlSleep = New-TaskXml -StartBoundary '2026-11-25T23:25:00' -WakeToRun $false `
    -Exec 'cmd.exe' -ArgLine $argSleep -WorkDir $workDir `
    -WithLogonTrigger $false -ExecLimit 'PT5M' -StartWhenAvailable $false
[void](Assert-TaskXml -Name 'QQSleep2325' -Xml $xmlSleep -ExpectExec 'cmd.exe' -ExpectScript (Join-Path $QQBOT_ROOT 'scripts\sleep-2325.cmd') -ExpectStartWhenAvailable $false)
if (-not $Preview) { if (-not (Set-TaskFromXml -Name 'QQSleep2325' -Xml $xmlSleep)) { $fail++ } }

if ($Preview) {
    Write-Host ''
    Write-Host '===== PREVIEW (no side effects: nothing registered, no powercfg) ====='
    Write-Host ("QQBOT_ROOT = " + $QQBOT_ROOT)
    Write-Host ("QQBootWake     StartWhenAvailable=true  Arg=" + $argBoot)
    Write-Host ("QQSleepReminder StartWhenAvailable=true Arg=" + $argRemind)
    Write-Host ("QQSleep2325    StartWhenAvailable=false Arg=" + $argSleep)
    Write-Host 'all three task XMLs parsed and validated'
    exit 0
}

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
$wtFile = "$QQBOT_ROOT\logs\waketimers.log"
$paFile = "$QQBOT_ROOT\logs\powercfg-a.log"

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
