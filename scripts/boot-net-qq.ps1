# boot-net-qq.ps1 - 2026-12-01 (ASCII only on purpose: PowerShell 5.1 reads .ps1 as ANSI)
# Called by scripts/boot-tasks.cmd before the qq-whitelist step.
# Ensures the usual WiFi is connected and the QQ client is running. Never fatal.
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$log = "$QQBOT_ROOT\logs\boot.log"
function Log($m) { "$(Get-Date -Format 'yyyy/MM/dd HH:mm:ss.ff') $m" | Out-File -Append -Encoding utf8 $log }

Log '--- [3.5] network + QQ ---'
try {
    $want = 'stu-xdwlan'
    $out = ((netsh wlan show interfaces) -join "`n")
    if ($out -notmatch [regex]::Escape($want)) {
        Log "wifi: not on $want, connecting"
        $r = netsh wlan connect name="$want" 2>&1
        Log ("wifi: " + ((($r | Out-String).Trim()) -replace '\s+', ' '))
        Start-Sleep -Seconds 8
    } else {
        Log "wifi: connected to $want"
    }
} catch { Log "wifi: ERROR $($_.Exception.Message)" }

try {
    if (-not (Get-Process QQ -ErrorAction SilentlyContinue)) {
        $exe = 'D:\Tencent\QQNT\QQ.exe'
        if (Test-Path $exe) { Start-Process $exe; Log 'qq: started' }
        else { Log 'qq: exe not found (skip)' }
    } else {
        Log 'qq: already running'
    }
} catch { Log "qq: ERROR $($_.Exception.Message)" }
