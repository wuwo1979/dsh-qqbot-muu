<#
  watch-network.ps1 — 轮询本机 IPv4，变化时调用 qq-whitelist 更新白名单。
  非提权；用 HKCU Run + start-watch-hidden.vbs 常驻。
  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\watch-network.ps1
    ... -IntervalSec 120 -Once
  日志：F:\qqbot\logs\watch-network.log（UTF-8，无 BOM）
#>
param(
    [int]$IntervalSec = 60,
    [switch]$Once,
    [string]$Python = "E:\Anaconda\envs\ai25\python.exe",
    [string]$Script = "F:\qqbot\scripts\qq-whitelist.py",
    [string]$Cmd = "F:\qqbot\scripts\qq-whitelist.cmd",
    [string]$LastIpFile = "F:/qqbot/data/net/whitelist-applied.txt",
    [string]$LogFile = "F:\qqbot\logs\watch-network.log",
    [string]$FailStateFile = "F:/qqbot/data/net/watch-last-fail.txt",
    [int]$FailBackoffSec = 900
)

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
            Write-Log "IP 未变化 ($ip)" "DEBUG"
        }
    }

    if ($Once) { break }
    Start-Sleep -Seconds $IntervalSec
}

try { $mutex.ReleaseMutex() } catch { }
Write-Log "watcher 退出"