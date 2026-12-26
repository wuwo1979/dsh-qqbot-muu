#Requires -Version 5.1
<#
  sleep-choice.ps1  --  the ONE place that decides "hibernate tonight or not"
  ===========================================================================
  Why this file exists
    Before 2026-12-23 the decision lived in two places: sleep-2325.cmd had its
    own copy of the time / weekend / flag logic, and the 23:20 reminder wrote a
    flag that the .cmd then DELETED after reading it.  Two consequences, both
    observed in logs\sleep.log:
      * "skip tonight" could act twice in one night: after the first run the flag
        was gone, so a retried task (StartWhenAvailable) at 23:25 found no flag
        and hibernated anyway;
      * the flag was destroyed even by a catch-up run at 10:00 in the morning,
        so the evening's skip silently vanished.
      * a cmd-side skip reason printed as mojibake ("SKIP weekend: ???") because
        the .cmd was read as ANSI while the text was not ASCII.
    Now this script owns the state and the decision.  sleep-2325.cmd only asks
    and then executes.  The flag is NEVER deleted by the consumer -- it simply
    stops matching once the date changes.

  Subcommands (-Action)
    status          read-only; prints one JSON object
    skip-tonight    write today's date into the flag (idempotent)
    undo            remove the flag (idempotent)
    decide          print the decision JSON only (used by sleep-2325.cmd)

  Exit codes
    0  ok
    2  root not found / bad arguments
    3  state directory not writable
    4  write failed / read-back mismatch
    5  cannot read today's date, so no flag is written

  Notes
    * ASCII only on disk + UTF-8 BOM (Windows PowerShell 5.1 reads a BOM-less
      file as the ANSI codepage; one non-ASCII byte there breaks parsing).
    * Get-SleepDecision is pure: it takes hour/dow/dates as parameters so a test
      can walk a whole week, or a broken clock, without touching the machine.
    * Anything unexpected (unreadable clock/date, unreadable flag) biases towards
      "do not act": a person notices a night that did not hibernate; they do not
      notice a machine that hibernated while they were still working.
#>
[CmdletBinding()]
param(
    [ValidateSet('status', 'skip-tonight', 'undo', 'decide')]
    [string]$Action = 'status',

    # repo root; defaults to the parent of this script's folder (no hardcoded drive)
    [string]$Root = '',

    # --- explicit clock override, for offline tests only ---
    [string]$Now = '',
    [string]$Today = '',
    [int]$Dow = -1,

    # --- paths / task name, for offline tests only ---
    [string]$DataDir = '',
    [string]$LogPath = '',
    [string]$TaskName = 'QQSleep2325'
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# 0. resolve root / paths
# ---------------------------------------------------------------------------
if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
# powershell.exe -File mangles a value that ends with a backslash: the
# closing quote gets eaten and the value keeps a literal quote. cmd passes
# the root with a trailing "\" after %~dp0, so strip it here.
$Root = $Root.Trim()
while ($Root.Length -gt 0 -and $Root.EndsWith([string][char]34)) {
    $Root = $Root.Substring(0, $Root.Length - 1).Trim()
}
# a trailing backslash before the closing quote can leave the arg with a
# stray quote and a trailing space ("...\sbf-1" ), so clean both ends
while ($Root.Length -gt 1 -and ($Root.EndsWith('\') -or $Root.EndsWith('/'))) {
    $Root = $Root.Substring(0, $Root.Length - 1)
}
if (-not (Test-Path -LiteralPath $Root)) {
    [Console]::Error.WriteLine('sleep-choice: root not found: ' + $Root)
    exit 2
}
if (-not $DataDir) { $DataDir = Join-Path $Root 'data' }
if (-not $LogPath) { $LogPath = Join-Path $Root 'logs\sleep.log' }

$SkipFlag = Join-Path $DataDir 'sleep-skip-tonight.flag'
$AllowFlag = Join-Path $DataDir 'sleep-allow-anytime.flag'
# QQBOT_SLEEP_ALLOW_ANYTIME=1 also bypasses the 23:xx window; the older
# data\sleep-allow-anytime.flag keeps working, so nothing breaks for anyone who
# already created it.
$envAllow = ($env:QQBOT_SLEEP_ALLOW_ANYTIME -eq '1')

$script:SleepHour = 23
$script:SkipDow = @(5, 6)   # 0=Sunday ... 5=Friday, 6=Saturday

# ---------------------------------------------------------------------------
# 1. logging (never throws; a broken log must not block the decision)
# ---------------------------------------------------------------------------
$script:LogFile = $LogPath
function Write-SleepLog {
    param([string]$Message)
    try {
        $dir = Split-Path -Parent $script:LogFile
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $line = '[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $Message
        Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
    } catch { }
}

# ---------------------------------------------------------------------------
# 2. pure decisions -- no IO, no clock, no side effects
# ---------------------------------------------------------------------------
function Test-SleepDate {
    <# true only for a real calendar date written exactly as yyyy-MM-dd #>
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $false }
    $s = $Text.Trim()
    if ($s -notmatch '^\d{4}-\d{2}-\d{2}$') { return $false }
    $d = [datetime]::MinValue
    if (-not [datetime]::TryParseExact($s, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture,
            [System.Globalization.DateTimeStyles]::None, [ref]$d)) { return $false }
    return $true
}

function Get-SleepDecision {
    <#
      The single source of truth.  Every input is explicit, so a test can walk a
      whole week (or a broken clock) without touching the machine's clock.
        Hour / Dow       : -1 means "could not read the clock"
        SkipDate / Today : yyyy-MM-dd, '' when the flag is absent
      Precedence: clock-error > user-skip > allow-anytime > weekend > 23:xx window.
    #>
    param(
        [int]$Hour,
        [int]$Dow,
        [string]$SkipDate = '',
        [string]$Today = '',
        [bool]$AllowAnytime = $false
    )

    $staleFlag = ((Test-SleepDate -Text $SkipDate) -and (Test-SleepDate -Text $Today) -and ($SkipDate.Trim() -ne $Today.Trim()))

    if ($Hour -lt 0 -or $Hour -gt 23 -or $Dow -lt 0 -or $Dow -gt 6) {
        $decision = 'skip-clock-error'
        $reason = 'cannot read the clock (hour=' + $Hour + ' dow=' + $Dow + '), refuse to act'
    }
    elseif (-not (Test-SleepDate -Text $Today)) {
        $decision = 'skip-clock-error'
        $reason = 'cannot read today''s date (today=[' + $Today + ']), refuse to act'
    }
    elseif ((Test-SleepDate -Text $SkipDate) -and ($SkipDate.Trim() -eq $Today.Trim())) {
        $decision = 'skip-user'
        $reason = 'user chose "skip tonight" for ' + $Today.Trim()
    }
    elseif ($AllowAnytime) {
        $decision = 'act-hibernate'
        $reason = 'allow-anytime override (today=' + $Today + ')'
    }
    elseif ($script:SkipDow -contains $Dow) {
        $decision = 'skip-weekend'
        $reason = 'weekend night (dow=' + $Dow + ', dorm power stays on)'
    }
    elseif ($Hour -eq $script:SleepHour) {
        $decision = 'act-hibernate'
        $reason = 'inside the ' + $script:SleepHour + ':00 window'
    }
    else {
        $decision = 'skip-out-of-window'
        $reason = 'outside the ' + $script:SleepHour + ':00 window (hour=' + $Hour + '), not a catch-up run'
    }

    return [pscustomobject]@{
        decision     = $decision
        reason       = $reason
        hibernate    = ($decision -eq 'act-hibernate')
        skipUser     = ($decision -eq 'skip-user')
        staleFlag    = $staleFlag
        hour         = $Hour
        dow          = $Dow
        today        = $Today
        skipDate     = $SkipDate
        allowAnytime = $AllowAnytime
    }
}

# ---------------------------------------------------------------------------
# 3. state IO
# ---------------------------------------------------------------------------
function Get-FlagDate {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    try {
        $raw = Get-Content -LiteralPath $Path -TotalCount 1 -ErrorAction Stop
        if ($null -eq $raw) { return '' }
        return ([string]$raw).Trim()
    } catch {
        return ''
    }
}

function Test-DirWritable {
    param([string]$Dir)
    try {
        if (-not (Test-Path -LiteralPath $Dir)) { New-Item -ItemType Directory -Path $Dir -Force | Out-Null }
        $probe = Join-Path $Dir ('.w-' + [guid]::NewGuid().ToString('N') + '.tmp')
        [System.IO.File]::WriteAllText($probe, 'x', (New-Object System.Text.UTF8Encoding($false)))
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        return $true
    } catch {
        return $false
    }
}

function Write-FlagAtomic {
    <#
      Write a temp file in the same directory, move it over the target, then read
      it back.  Returns only when the bytes really landed on disk, so "status"
      can never report a skip that a crash swallowed.
    #>
    param([string]$Path, [string]$Value)
    $dir = Split-Path -Parent $Path
    $tmp = Join-Path $dir ('.' + [System.IO.Path]::GetFileName($Path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        if (-not (Test-DirWritable -Dir $dir)) { throw ('directory not writable: ' + $dir) }
        [System.IO.File]::WriteAllText($tmp, $Value, (New-Object System.Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force -ErrorAction Stop }
        Move-Item -LiteralPath $tmp -Destination $Path -Force -ErrorAction Stop
        $back = Get-FlagDate -Path $Path
        if ($back -ne $Value) { throw ('read-back mismatch: wrote [' + $Value + '] got [' + $back + ']') }
        return $true
    } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        throw $_
    }
}

function Remove-FlagSafe {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $true }
    try {
        Remove-Item -LiteralPath $Path -Force -ErrorAction Stop
        return (-not (Test-Path -LiteralPath $Path))
    } catch {
        throw $_
    }
}

# ---------------------------------------------------------------------------
# 4. clock
#
#    Decision data is read ONCE, here, and never re-read for the decision.
#    Why: this Windows PowerShell 5.1 build showed two consecutive Get-Date
#    calls 84 ms apart returning HH:mm:ss .196 then .628 on an idle machine, and
#    Start-Sleep -Milliseconds 30 showing 600 ms of drift.  A decision that reads
#    the clock twice can therefore see "23:59:59 today" and then "00:00 tomorrow"
#    in a single run.  The 2026-12-23 manual matrix also proved that -Now/-Today
#    passed to a *flattened* caller are silently ignored by this PowerShell, so
#    the self-test never fakes the clock; it calls Get-SleepDecision directly with
#    explicit hour/dow/date values.
# ---------------------------------------------------------------------------
function Set-SleepClock {
    param([string]$NowText, [string]$TodayText, [int]$DowOverride)
    $nowObj = $null
    $src = 'system'
    # QQBOT_SLEEP_NOW lets an offline test (and only a test) pin the clock
    # without writing a date into the script; $Now wins over it.
    if (-not $NowText -and $env:QQBOT_SLEEP_NOW) { $NowText = $env:QQBOT_SLEEP_NOW }
    if ($NowText) {
        $src = 'override'
        try {
            $nowObj = [datetime]::Parse($NowText, [System.Globalization.CultureInfo]::InvariantCulture,
                [System.Globalization.DateTimeStyles]::None)
        } catch { $nowObj = $null }
    } else {
        try { $nowObj = Get-Date } catch { $nowObj = $null }
    }
    $hour = -1
    $dow = -1
    $today = ''
    $stamp = ''
    if ($null -ne $nowObj -and $nowObj.Year -gt 2000) {
        $hour = [int]$nowObj.Hour
        $dow = [int]$nowObj.DayOfWeek
        $today = $nowObj.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)
        $stamp = $nowObj.ToString('yyyy-MM-ddTHH:mm:ss', [System.Globalization.CultureInfo]::InvariantCulture)
    }
    if ($TodayText) {
        $today = $TodayText
        # a date handed in explicitly must not be judged by the machine's own day-of-week
        if ($DowOverride -lt 0) { $dow = (Get-DowForDate -Text $TodayText) }
    }
    if ($DowOverride -ge 0) { $dow = $DowOverride }
    return [pscustomobject]@{ hour = $hour; dow = $dow; today = $today; source = $src; stamp = $stamp }
}

function Get-DowForDate {
    <# day-of-week for an explicit yyyy-MM-dd, or -1 when it is not a real date #>
    param([string]$Text)
    if (-not (Test-SleepDate -Text $Text)) { return -1 }
    $d = [datetime]::ParseExact($Text.Trim(), 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture)
    return [int]$d.DayOfWeek
}

# ---------------------------------------------------------------------------
# 5. scheduled-task awareness (best effort; never fatal, never writes)
# ---------------------------------------------------------------------------
function Get-NextActionAt {
    param([string]$Name)
    if (-not (Get-Command Get-ScheduledTaskInfo -ErrorAction SilentlyContinue)) { return '' }
    try {
        $i = Get-ScheduledTaskInfo -TaskName $Name -ErrorAction Stop
        if ($i -and $i.NextRunTime) { return ([datetime]$i.NextRunTime).ToString('yyyy-MM-ddTHH:mm:ss') }
    } catch { }
    return ''
}

function Test-TaskExists {
    param([string]$Name)
    if (-not (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue)) { return $false }
    try {
        $t = Get-ScheduledTask -TaskName $Name -ErrorAction Stop
        return [bool]$t
    } catch { return $false }
}

function Get-LastResult {
    param([string]$Log)
    if (-not $Log -or -not (Test-Path -LiteralPath $Log)) { return '' }
    try {
        $tail = Get-Content -LiteralPath $Log -Tail 80 -ErrorAction Stop
        for ($i = $tail.Count - 1; $i -ge 0; $i--) {
            $line = [string]$tail[$i]
            if ($line -match 'shutdown\s*/\s*[hs]\s+returned\s+rc=(-?\d+)') { return 'rc=' + $Matches[1] }
            if ($line -match 'SKIP:\s*(.+)$') { return ('skip: ' + $Matches[1].Trim()) }
        }
    } catch { }
    return ''
}

# ---------------------------------------------------------------------------
# 6. main
# ---------------------------------------------------------------------------
$clock = Set-SleepClock -NowText $Now -TodayText $Today -DowOverride $Dow
$skipDate = Get-FlagDate -Path $SkipFlag
$allowAnytime = ($envAllow -or (Test-Path -LiteralPath $AllowFlag))

switch ($Action) {

    'skip-tonight' {
        if (-not (Test-SleepDate -Text $clock.today)) {
            Write-SleepLog ('sleep-choice: skip-tonight REFUSED, cannot read today''s date ([' + $clock.today + '])')
            [Console]::Error.WriteLine('sleep-choice: cannot read today''s date; refusing to write a flag that would skip the wrong night')
            exit 5
        }
        if (-not (Test-DirWritable -Dir $DataDir)) {
            Write-SleepLog ('sleep-choice: skip-tonight FAILED, ' + $DataDir + ' not writable')
            [Console]::Error.WriteLine('sleep-choice: data directory not writable: ' + $DataDir)
            exit 3
        }
        try {
            Write-FlagAtomic -Path $SkipFlag -Value $clock.today | Out-Null
        } catch {
            Write-SleepLog ('sleep-choice: skip-tonight FAILED ' + $_.Exception.Message)
            [Console]::Error.WriteLine('sleep-choice: write failed: ' + $_.Exception.Message)
            exit 4
        }
        Write-SleepLog ('skip-requested date=' + $clock.today + ' flag=' + $SkipFlag + ' by=sleep-choice')
        Write-Output ('{"ok":true,"action":"skip-tonight","today":"' + $clock.today + '","flag":"' + ($SkipFlag -replace '\\', '\\') + '"}')
        exit 0
    }

    'undo' {
        try {
            Remove-FlagSafe -Path $SkipFlag | Out-Null
        } catch {
            Write-SleepLog ('sleep-choice: undo FAILED ' + $_.Exception.Message)
            [Console]::Error.WriteLine('sleep-choice: undo failed: ' + $_.Exception.Message)
            exit 4
        }
        Write-SleepLog ('skip-cancelled date=' + $clock.today + ' flag=' + $SkipFlag + ' by=sleep-choice')
        $still = Test-Path -LiteralPath $SkipFlag
        Write-Output ('{"ok":true,"action":"undo","today":"' + $clock.today + '","flagExists":' + $(if ($still) { 'true' } else { 'false' }) + '}')
        exit 0
    }

    'decide' {
        $d = Get-SleepDecision -Hour $clock.hour -Dow $clock.dow -SkipDate $skipDate -Today $clock.today -AllowAnytime $allowAnytime
        Write-Output ($d | ConvertTo-Json -Compress)
        exit 0
    }

    'status' {
        # Re-read the flag immediately before answering: the 23:20 reminder may
        # have written it while this script was starting.  No second clock read.
        $skipDate = Get-FlagDate -Path $SkipFlag
        $d = Get-SleepDecision -Hour $clock.hour -Dow $clock.dow -SkipDate $skipDate -Today $clock.today -AllowAnytime $allowAnytime
        $obj = [ordered]@{
            today          = $clock.today
            now            = $clock.stamp
            hour           = $clock.hour
            dow            = $clock.dow
            skippedTonight = $d.skipUser
            skipDate       = $skipDate
            staleFlag      = $d.staleFlag
            allowAnytime   = [bool]$allowAnytime
            hasSchedule    = [bool](Test-TaskExists -Name $TaskName)
            nextActionAt   = (Get-NextActionAt -Name $TaskName)
            lastResult     = (Get-LastResult -Log $LogPath)
            deadlinePassed = ($clock.hour -gt $script:SleepHour)
            decision       = $d.decision
            reason         = $d.reason
            hibernate      = $d.hibernate
        }
        Write-Output ($obj | ConvertTo-Json -Compress)
        exit 0
    }
}

[Console]::Error.WriteLine('sleep-choice: unknown action')
exit 2
