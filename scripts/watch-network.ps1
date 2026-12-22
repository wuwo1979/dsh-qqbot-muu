<#
  watch-network.ps1 — 轮询本机 IPv4，变化时调用 qq-whitelist 更新白名单。
  非提权；用 HKCU Run + start-watch-hidden.vbs 常驻。
  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File <仓库>\scripts\watch-network.ps1
    ... -IntervalSec 120 -Once
  日志：<仓库>\logs\watch-network.log（UTF-8，无 BOM）
#>
param(
    [int]$IntervalSec = 60,
    [switch]$Once,
    # 下面这几个默认值留空，param() 里不能引用 $QQBOT_ROOT（它要到 param 之后才有值）
    [string]$Python = "",
    [string]$Script = "",
    [string]$Cmd = "",
    [string]$LastIpFile = "",
    [string]$LogFile = "",
    [string]$FailStateFile = "",
    [int]$FailBackoffSec = 900
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }

# 参数默认值在这里补（param 块里拿不到 $QQBOT_ROOT / $QQBOT_PY）
if (-not $Python)       { $Python       = $QQBOT_PY }
if (-not $Script)       { $Script       = "$QQBOT_ROOT\scripts\qq-whitelist.py" }
if (-not $Cmd)          { $Cmd          = "$QQBOT_ROOT\scripts\qq-whitelist.cmd" }
if (-not $LastIpFile)   { $LastIpFile   = "$QQBOT_ROOT\data\net\whitelist-applied.txt" }
if (-not $LogFile)      { $LogFile      = "$QQBOT_ROOT\logs\watch-network.log" }
if (-not $FailStateFile){ $FailStateFile= "$QQBOT_ROOT\data\net\watch-last-fail.txt" }

$ErrorActionPreference = "Continue"
# UTF-8: make PowerShell decode python child stdout as UTF-8 (否则中文日志乱码)
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$env:PYTHONIOENCODING = "utf-8"
$env:PYTHONUTF8 = "1"
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-Log([string]$msg, [string]$level = "INFO") {
    $line = "{0} [{1}] {2}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $level, $msg
    try {
        $dir = Split-Path -Parent $LogFile
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        [System.IO.File]::AppendAllText($LogFile, $line + "`r`n", $script:Utf8)
    } catch {
        Write-Host "log write failed: $_"
    }
    Write-Host $line
}

function Get-CurrentIp {
    try {
        $out = & $Python $Script --print-ip 2>$null
        if ($LASTEXITCODE -ne 0) { return $null }
        $ip = ($out | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' } | Select-Object -First 1)
        if ($ip) { return $ip.Trim() }
    } catch {
        Write-Log "取 IP 异常: $_" "ERROR"
    }
    return $null
}

function Read-LastIp {
    try {
        if (Test-Path $LastIpFile) { return (Get-Content -Path $LastIpFile -Encoding UTF8 -TotalCount 1).Trim() }
    } catch { }
    return ""
}


function Read-FailState {
    try {
        if (Test-Path $FailStateFile) {
            $raw = (Get-Content -Path $FailStateFile -Encoding UTF8 -TotalCount 1).Trim()
            if ($raw) {
                $parts = $raw.Split('|')
                if ($parts.Count -ge 2) {
                    $script:lastFailIp = $parts[0]
                    $script:lastFailAt = [DateTime]::ParseExact($parts[1], 'yyyy-MM-dd HH:mm:ss', $null)
                }
            }
        }
    } catch { }
}

function Write-FailState([string]$ipValue, [DateTime]$at) {
    try {
        $dir = Split-Path -Parent $FailStateFile
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        if (-not $ipValue) {
            if (Test-Path $FailStateFile) { Remove-Item -Path $FailStateFile -Force }
            return
        }
        [System.IO.File]::WriteAllText($FailStateFile, $ipValue + '|' + $at.ToString('yyyy-MM-dd HH:mm:ss') + "`r`n", $script:Utf8)
    } catch { }
}

# 单实例：已有一个 watcher 就不再开第二个（非提权用 Local\ 命名空间）
$mutex = New-Object System.Threading.Mutex($false, "Local\qq-whitelist-watch")
try {
    if (-not $mutex.WaitOne(0)) {
        Write-Log "已有 watcher 在跑，本次退出" "WARN"
        exit 0
    }
} catch {
    Write-Log "mutex 初始化失败（继续跑）: $_" "WARN"
}

Write-Log "watcher 启动 interval=${IntervalSec}s once=$Once python=$Python"

$lastFailAt = [DateTime]::MinValue
$lastFailIp = ""
Read-FailState
if ($lastFailIp) { Write-Log "上次失败状态: ip=$lastFailIp at=$($lastFailAt.ToString('yyyy-MM-dd HH:mm:ss'))" "WARN" }

while ($true) {
    $ip = Get-CurrentIp
    if (-not $ip) {
        Write-Log "拿不到 IPv4（网络可能还没就绪），等下一轮" "WARN"
    } else {
        $recorded = Read-LastIp
        if ($ip -ne $recorded) {
            $need = $true
            # 失败退避：同一个失败 IP 15 分钟内不反复开浏览器
            if ($ip -eq $lastFailIp -and ((Get-Date) - $lastFailAt).TotalSeconds -lt $FailBackoffSec) {
                $need = $false
                $left = [int]($FailBackoffSec - ((Get-Date) - $lastFailAt).TotalSeconds)
                Write-Log "同一 IP $ip 上次失败（$($lastFailAt.ToString('HH:mm:ss'))），退避中，还剩 ${left}s 再试" "WARN"
            }
            if ($need) {
                Write-Log "IP 变化: '$recorded' -> '$ip'，开始更新白名单"
                $t0 = Get-Date
                & $Cmd --headless | ForEach-Object { if ($_ -ne $null -and "$_".Trim()) { Write-Log "  py| $_" "PY" } }
                $rc = $LASTEXITCODE
                $dur = [int]((Get-Date) - $t0).TotalSeconds
                Write-Log "qq-whitelist 退出码 $rc（耗时 ${dur}s）" $(if ($rc -eq 0) { "INFO" } else { "ERROR" })
                if ($rc -ne 0) {
                    $lastFailAt = Get-Date
                    $lastFailIp = $ip
                    Write-FailState $ip $lastFailAt
                    if ($rc -eq 10) {
                        Write-Log "NEED_MANUAL_LOGIN：需要人工登录一次，命令 F:\qqbot\scripts\qq-whitelist.cmd --login" "ERROR"
                    }
                } else {
                    $lastFailIp = ""
                    Write-FailState "" (Get-Date)
                }
            }
        } else {
            # 2026-12-18 修：原来这里每轮都写一行 "IP 未变化"，间隔 62 秒 ⇒
            # 一天 1440 行、22 天 28804 行 / 2.6MB，99.9% 是「什么都没发生」，
            # 真出事（IP 变了）那一行被埋在里面找不着。
            # 改成：平时不写；每天最多留一条心跳，证明 watcher 还活着。
            $today = (Get-Date).ToString('yyyy-MM-dd')
            if ($script:LastHeartbeatDay -ne $today) {
                $script:LastHeartbeatDay = $today
                Write-Log "IP 未变化 ($ip)，watcher 正常（每日心跳）" "INFO"
            }
        }
    }

    if ($Once) { break }
    Start-Sleep -Seconds $IntervalSec
}

try { $mutex.ReleaseMutex() } catch { }
Write-Log "watcher 退出"
