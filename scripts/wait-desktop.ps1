<#
  wait-desktop.ps1  ——  QQBootWake 的「先等桌面可用，再拉起 boot-tasks」包装器

  ==== 为什么要有这一层（2026-11-26 复盘结论，别删）=================================
  1) QQBootWake 是 LogonType=InteractiveToken + HighestAvailable 的任务。
     WakeToRun 只能把机器从 S3/S4 唤醒，醒来那一刻用户通常还在锁屏界面
     （LogonUI 还在同会话里跑），此时直接起 boot-tasks.cmd：
       - 控制台进程可能在解锁/会话切换过程中被结束，
         实测 LastTaskResult = 3221225786 = 0xC000013A (STATUS_CONTROL_C_EXIT)；
       - boot-tasks 里依赖 interactively 的步骤（Edge headless / 通知）会莫名其妙失败。
  2) 所以这里先等三个条件同时成立：
       - 当前进程的 SessionId != 0（不是服务会话）
       - [Environment]::UserInteractive == true
       - 同会话里有 explorer.exe 且没有 LogonUI.exe（说明已经解锁到桌面）
     再调 boot-tasks.cmd，并把它真实的退出码原样返回给任务计划程序。

  ==== 去重 =====================================================================
  QQBootWake 有「每日 07:30 + 用户登录 + 会话解锁」三种触发，解锁一天会触发很多次。
  这里用 F:\qqbot\data\boot\last-run.txt 记「上次成功（rc=0）的时间」，
  MinIntervalMin 分钟内的成功运行直接跳过（exit 0），避免反复弹 Edge / 反复改白名单。

  ==== 用法 =====================================================================
    powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden `
        -File F:\qqbot\scripts\wait-desktop.ps1

    powershell -File F:\qqbot\scripts\wait-desktop.ps1 -DryRun      # 只看当前桌面状态
    powershell -File F:\qqbot\scripts\wait-desktop.ps1 -Force        # 忽略去重
    powershell -File F:\qqbot\scripts\wait-desktop.ps1 -TimeoutSec 60 -SettleSec 0

  退出码：
    0        boot-tasks.cmd 返回 0（或按去重规则跳过）—— 任务计划显示成功
    2        等待桌面超时（没等到解锁），本次不跑 boot-tasks
    3        保留（处理 shell 启动异常用）
    others   boot-tasks.cmd 的原始退出码

  日志：F:\qqbot\logs\wait-desktop.log（UTF-8 无 BOM，带毫秒级时间戳）
#>
[CmdletBinding()]
param(
    [int]$TimeoutSec = 2700,
    [int]$PollSec = 5,
    [int]$SettleSec = 8,
    [int]$MinIntervalMin = 180,
    [string]$BootCmd = "",
    [string]$WorkDir = "",
    [string]$LogPath = "",
    [string]$StateFile = "",
    [switch]$Force,
    [switch]$DryRun
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
if (-not $BootCmd) { $BootCmd = "$QQBOT_ROOT\scripts\boot-tasks.cmd" }
if (-not $WorkDir) { $WorkDir = "$QQBOT_ROOT\scripts" }
if (-not $LogPath) { $LogPath = "$QQBOT_ROOT\logs\wait-desktop.log" }
if (-not $StateFile) { $StateFile = "$QQBOT_ROOT\data\boot\last-run.txt" }
$ErrorActionPreference = 'Continue'
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)

function Add-Log {
    param([string]$Msg)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Msg
    try {
        $dir = Split-Path -Parent $LogPath
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        [System.IO.File]::AppendAllText($LogPath, $line + "`r`n", $script:Utf8)
    } catch { }
    try { Write-Host $line } catch { }
}

function Get-DesktopState {
    $sess = -1
    try { $sess = (Get-Process -Id $PID -ErrorAction Stop).SessionId } catch { }
    $exp = 0
    try {
        $exp = @(Get-Process -Name explorer -ErrorAction SilentlyContinue |
                 Where-Object { $_.SessionId -eq $sess }).Count
    } catch { }
    $ui = 0
    try {
        $ui = @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue |
                Where-Object { $_.SessionId -eq $sess }).Count
    } catch { }
    $interactive = $false
    try { $interactive = [Environment]::UserInteractive } catch { }
    [pscustomobject]@{
        SessionId   = $sess
        Explorer    = $exp
        LogonUI     = $ui
        Interactive = $interactive
        Ready       = (($sess -ne 0) -and $interactive -and ($exp -gt 0) -and ($ui -eq 0))
    }
}

function Write-State {
    param([int]$Rc)
    try {
        $dir = Split-Path -Parent $StateFile
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $txt = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' rc=' + $Rc
        [System.IO.File]::WriteAllText($StateFile, $txt, $script:Utf8)
    } catch {
        Add-Log ('state-write-fail ' + $_.Exception.Message)
    }
}

function Test-RecentSuccess {
    try {
        if (-not (Test-Path -LiteralPath $StateFile)) { return $false }
        $txt = ([System.IO.File]::ReadAllText($StateFile)).Trim()
        if ($txt -notmatch '^(?<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) rc=(?<rc>-?\d+)$') {
            Add-Log 'state-unparsable, ignore dedupe'
            return $false
        }
        if ([int]$Matches['rc'] -ne 0) {
            Add-Log ('last-run was rc=' + $Matches['rc'] + ', dedupe skipped')
            return $false
        }
        $t = [datetime]::ParseExact($Matches['ts'], 'yyyy-MM-dd HH:mm:ss', $null)
        $age = ((Get-Date) - $t).TotalMinutes
        if ($age -lt 0) { return $false }
        Add-Log ('last-success ' + [int]$age + ' min ago (dedupe window ' + $MinIntervalMin + ' min)')
        return ($age -lt $MinIntervalMin)
    } catch {
        return $false
    }
}

# ---------------------------------------------------------------- 主流程
Add-Log ('=== START pid=' + $PID + ' timeout=' + $TimeoutSec + 's poll=' + $PollSec + 's dedupe=' + $MinIntervalMin + 'min force=' + $Force.IsPresent + ' dryrun=' + $DryRun.IsPresent)

$st = Get-DesktopState
Add-Log ('state session=' + $st.SessionId + ' explorer=' + $st.Explorer + ' logonui=' + $st.LogonUI + ' interactive=' + $st.Interactive + ' ready=' + $st.Ready)

if (-not (Test-Path -LiteralPath $BootCmd)) {
    Add-Log ('FATAL boot-tasks.cmd not found: ' + $BootCmd)
    exit 3
}

if (-not $Force) {
    if (Test-RecentSuccess) {
        Add-Log 'SKIP dedupe: 已有近期成功运行，本次不动手'
        exit 0
    }
}

if ($DryRun) {
    Add-Log 'DRYRUN: 只报告状态，不等待也不调用 boot-tasks.cmd'
    if ($st.Ready) { Add-Log 'DRYRUN: 现在就是可用桌面，真跑会立刻执行 boot-tasks.cmd' }
    else { Add-Log 'DRYRUN: 现在不可用（锁屏/无 explorer/session0），真跑会一直等到超时' }
    exit 0
}

# ---- 等桌面 ----
$waited = 0
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$lastBeat = -1
while ($true) {
    $st = Get-DesktopState
    if ($st.Ready) {
        Add-Log ('desktop-ready after ' + $waited + 's')
        break
    }
    if ($st.SessionId -eq 0) {
        Add-Log 'WARN session=0 (service session): 桌面相关步骤可能失败，仍然继续拉起 boot-tasks'
        break
    }
    if ((Get-Date) -ge $deadline) {
        Add-Log ('TIMEOUT after ' + $waited + 's: session=' + $st.SessionId + ' explorer=' + $st.Explorer + ' logonui=' + $st.LogonUI + ' —— 本次不跑 boot-tasks')
        Write-State 2
        exit 2
    }
    if (($waited - $lastBeat) -ge 60 -or $lastBeat -lt 0) {
        Add-Log ('waiting ' + $waited + 's: session=' + $st.SessionId + ' explorer=' + $st.Explorer + ' logonui=' + $st.LogonUI + ' interactive=' + $st.Interactive)
        $lastBeat = $waited
    }
    Start-Sleep -Seconds $PollSec
    $waited += $PollSec
}

if ($SettleSec -gt 0) {
    Add-Log ('settle ' + $SettleSec + 's (给 explorer 一点时间把 shell 拉完)')
    Start-Sleep -Seconds $SettleSec
}

# ---- 跑 boot-tasks ----
Add-Log ('invoke: cmd /c "' + $BootCmd + '"  workdir=' + $WorkDir)
$t1 = Get-Date
$rc = 255
try {
    $p = Start-Process -FilePath $env:ComSpec `
        -ArgumentList @('/c', ('"' + $BootCmd + '"')) `
        -WorkingDirectory $WorkDir `
        -WindowStyle Hidden -PassThru
    $p.WaitForExit()
    $rc = [int]$p.ExitCode
} catch {
    Add-Log ('invoke-FAIL: ' + $_.Exception.Message)
    $rc = 255
}
$dur = [int]((Get-Date) - $t1).TotalSeconds
Add-Log ('boot-tasks rc=' + $rc + ' dur=' + $dur + 's')
Write-State $rc

if ($rc -eq 0) {
    Add-Log '=== DONE ok'
    exit 0
}
Add-Log ('=== DONE FAIL rc=' + $rc + ' （详情看 F:\qqbot\logs\boot.log）')
exit $rc
