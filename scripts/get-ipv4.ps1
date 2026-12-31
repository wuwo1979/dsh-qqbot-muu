#requires -version 5
<#
  get-ipv4.ps1 —— 给 boot-tasks.cmd 用的取 IP 助手
  输出一行：  <IPv4>|<来源描述>
  取不到时：  none|none

  优先顺序：
    1) 连着的无线网卡 SSID 命中 -Preferred（默认 stu-xdwlan，校园网 SSID）
    2) 网卡名字/描述里带 -Preferred
    3) 默认路由（0.0.0.0/0）所在网卡
    4) 物理 Up 且有可用 IPv4 的网卡
  排除 127.* / 169.254.*（APIPA）

  坑（2026-11-25 踩过两次，别再踩）：
    a) netsh 一个接口的输出是「一段」，段内 名称 / 说明 / GUID / SSID ... 配对；
       段与段之间是空行。
    b) netsh 吐的是 UTF-8 字节，而本进程控制台是 GBK(936)，PowerShell 会把「名称」
       解成 3 个乱码字符（UTF-8 6 字节 ÷ GBK 2 字节），拿中文标签 -eq 永远是 False。
       ——所以这里只认 ASCII 标签：SSID / GUID，一个中文标签都不碰。
    c) Get-NetAdapter 没有 -InterfaceGuid 参数，要 Get-NetAdapter | Where 比较
       [string]$_.InterfaceGuid。
    d) PowerShell 单引号正则里 \s 就是 \s，别写成 \\s（那会变成"字面反斜杠+S"，
       结果一条都匹配不上，静默落到默认路由分支——最难查的那种 bug）。
#>
[CmdletBinding()]
param(
    [string]$Preferred = 'stu-xdwlan'
)

$ErrorActionPreference = 'SilentlyContinue'

# netsh 输出按 UTF-8 解（否则中文 SSID 会乱码）
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Get-UsableIPv4 {
    param([int]$IfIndex)
    Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $IfIndex |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
        Sort-Object -Property SkipAsSource |
        Select-Object -First 1 -ExpandProperty IPAddress
}

function Get-WlanBlocks {
    # 返回 @( @{guid=;ssid=} , ... )，一个无线接口一段（只收 ASCII 标签）
    $blocks = @()
    $cur = @{}
    $lines = @()
    try { $lines = & netsh wlan show interfaces 2>$null } catch { return , @() }
    if (-not $lines) { return , @() }

    foreach ($line in $lines) {
        $t = "$line".Trim()
        if ($t -eq '') {
            if ($cur.Count -gt 0) { $blocks += , $cur; $cur = @{} }
            continue
        }
        if ($t -notmatch '^([^:]+?)\s*:\s*(.*)$') { continue }
        $label = $matches[1].Trim()
        $value = $matches[2].Trim()

        if ($label -eq 'GUID') { $cur['guid'] = $value; continue }
        # 'AP BSSID' 不会命中（标签必须正好是 SSID）
        if ($label -eq 'SSID') {
            if (-not $cur.ContainsKey('ssid')) { $cur['ssid'] = $value }
            continue
        }
    }
    if ($cur.Count -gt 0) { $blocks += , $cur }
    return , $blocks
}

function Find-AdapterByGuid {
    param([string]$Guid)
    if (-not $Guid) { return $null }
    $g = $Guid.Trim('{', '}').ToLowerInvariant()
    $a = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
        ([string]$_.InterfaceGuid).Trim('{', '}').ToLowerInvariant() -eq $g
    }
    return ($a | Select-Object -First 1)
}

function Find-AnyWifiAdapter {
    $a = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
        $_.Status -eq 'Up' -and ([string]$_.PhysicalMediaType -match '802\.11|Wireless|无线')
    }
    return ($a | Select-Object -First 1)
}

$ip = $null
$src = $null

# ---- 1) SSID 命中 -Preferred ----
$blocks = Get-WlanBlocks
foreach ($b in $blocks) {
    $ssid = $b['ssid']
    if (-not $ssid) { continue }
    if ($ssid -notlike "*$Preferred*") { continue }

    $adapter = Find-AdapterByGuid -Guid $b['guid']
    if (-not $adapter) { $adapter = Find-AnyWifiAdapter }
    if (-not $adapter) { continue }

    $cand = Get-UsableIPv4 -IfIndex $adapter.ifIndex
    if ($cand) {
        $ip = $cand
        $src = "SSID=$ssid(if=$($adapter.Name))"
        break
    }
}

# ---- 2) 网卡名/描述命中 -Preferred ----
if (-not $ip) {
    $adapters = Get-NetAdapter -ErrorAction SilentlyContinue |
        Where-Object { $_.Status -eq 'Up' -and ($_.Name -like "*$Preferred*" -or $_.InterfaceDescription -like "*$Preferred*") }
    foreach ($adapter in $adapters) {
        $cand = Get-UsableIPv4 -IfIndex $adapter.ifIndex
        if ($cand) { $ip = $cand; $src = "name=$($adapter.Name)"; break }
    }
}

# ---- 3) 默认路由网卡 ----
if (-not $ip) {
    $physical = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | ForEach-Object { $_.ifIndex })
    $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Where-Object { $_.InterfaceIndex -in $physical } |
        Sort-Object -Property RouteMetric, ifMetric |
        Select-Object -First 1
    if ($route -and $route.InterfaceIndex) {
        $cand = Get-UsableIPv4 -IfIndex $route.InterfaceIndex
        if ($cand) {
            $adapter = Get-NetAdapter -InterfaceIndex $route.InterfaceIndex -ErrorAction SilentlyContinue
            $ip = $cand
            $src = if ($adapter) { "$($adapter.Name)(default-route)" } else { 'default-route' }
        }
    }
}

# ---- 4) 物理 Up 网卡兜底 ----
if (-not $ip) {
    foreach ($adapter in (Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })) {
        $cand = Get-UsableIPv4 -IfIndex $adapter.ifIndex
        if ($cand) { $ip = $cand; $src = "$($adapter.Name)(fallback)"; break }
    }
}

if (-not $ip) {
    'none|none'
} else {
    # 来源里可能出现 '|'，替换掉以免拆坏字段
    "$ip|$($src -replace '\|', '/')"
}
