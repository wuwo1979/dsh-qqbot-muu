# 阻止 Windows 在 vivo X21A 接入或重新枚举时自动弹出资源管理器窗口。
# 只改 HKCU，不需要管理员权限：
#   1. 对每台已知的 vivo X21A（含以后新出现的容器）把「自动播放」处理设为「不执行操作」；
#      EventHandlersDefaultSelection 与 UserChosenExecuteHandlers 两处都写。只写后者时，
#      默认项仍是 MSWPDShellNamespaceHandler（打开资源管理器查看设备），手机重新枚举时会再次弹窗。
#   2. 尝试启用「禁止非卷设备自动播放」策略（NoAutoplayfornonVolume），手机（MTP/WPD）属于非卷设备，
#      U 盘、光盘等卷设备不受影响；受策略或权限限制写不进时只记录 denied，不影响第 1 步。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/x21a-autoplay-guard.ps1 [-Check]
param([switch]$Check)
$ErrorActionPreference = 'Stop'
$root = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\AutoplayHandlers'
$policy = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer'
$noAction = 'MSTakeNoAction'
$changed = 0

$devices = @()
$known = Join-Path $root 'KnownDevices'
if (Test-Path -LiteralPath $known) {
    foreach ($d in Get-ChildItem -LiteralPath $known) {
        if ($d.PSChildName -notmatch '^WpdDeviceHandler_\{') { continue }
        $props = Get-ItemProperty -LiteralPath $d.PSPath -ErrorAction SilentlyContinue
        $isX21 = ([string]$props.Label) -match '^vivo\s+X21A$'
        if (-not $isX21) {
            $ifacePath = Join-Path $d.PSPath 'KnownInterfaces'
            if (Test-Path -LiteralPath $ifacePath) {
                $iface = Get-ItemProperty -LiteralPath $ifacePath -ErrorAction SilentlyContinue
                if ($iface -and (($iface.PSObject.Properties.Name -join '|') -match 'VID_2D95')) { $isX21 = $true }
            }
        }
        if ($isX21) { $devices += $d.PSChildName }
    }
}

foreach ($name in $devices) {
    foreach ($bag in 'EventHandlersDefaultSelection', 'UserChosenExecuteHandlers') {
        $key = Join-Path (Join-Path $root $bag) $name
        if (-not (Test-Path -LiteralPath $key)) {
            if ($Check) { continue }
            New-Item -Path $key -Force | Out-Null
        }
        $cur = ''
        if (Test-Path -LiteralPath $key) {
            $cur = [string](Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).'(default)'
        }
        if ($cur -ne $noAction -and -not $Check) {
            Set-ItemProperty -LiteralPath $key -Name '(default)' -Value $noAction
            $changed++
        }
    }
}

$policyState = 'unset'
if (Test-Path -LiteralPath $policy) {
    $v = (Get-ItemProperty -LiteralPath $policy -ErrorAction SilentlyContinue).NoAutoplayfornonVolume
    if ($v -eq 1) { $policyState = 'on' }
}
if (-not $Check -and $policyState -ne 'on') {
    try {
        if (-not (Test-Path -LiteralPath $policy)) { New-Item -Path $policy -Force | Out-Null }
        Set-ItemProperty -LiteralPath $policy -Name NoAutoplayfornonVolume -Value 1 -Type DWord
        $policyState = 'on'
        $changed++
    } catch { $policyState = 'denied' }
}

$x21 = if ($devices.Count) { $devices -join ',' } else { '(none)' }
if ($Check) {
    Write-Output "x21a-autoplay-guard check devices=$x21 noAutoplayforNonVolume=$policyState"
} else {
    Write-Output "x21a-autoplay-guard devices=$x21 changed=$changed noAutoplayforNonVolume=$policyState"
}
