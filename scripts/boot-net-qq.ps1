#requires -version 5
# Runs before services. Use physical uplinks only; a virtual switch is not Internet.
[CmdletBinding()]
param([switch]$CheckOnly,[switch]$LibraryOnly,[int]$Attempts=12)
$root=Split-Path -Parent $PSScriptRoot
function Write-BootNetworkLog([string]$Message) {
    if ($CheckOnly) { Write-Output $Message; return }
    Add-Content -LiteralPath (Join-Path $root 'logs\boot.log') -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy/MM/dd HH:mm:ss.ff'),$Message) -Encoding UTF8
}
function Get-BootLinkState($Adapters,$Profiles,$Interfaces) {
    $physical=@($Adapters | Where-Object {$_.Status -eq 'Up'} | ForEach-Object {$_.ifIndex})
    $online=@($Profiles | Where-Object {$_.InterfaceIndex -in $physical -and ($_.IPv4Connectivity -eq 'Internet' -or $_.IPv6Connectivity -eq 'Internet')})
    if ($online.Count) { return 'online' }
    if ($Interfaces -match '(?im)^\s*SSID\s*:\s*stu-xdwlan\s*$') { return 'associated' }
    if ($Interfaces -match '(?im)^\s*SSID\s*:\s*\S') { return 'other-wifi' }
    return 'disconnected'
}
function Read-BootLinkState {
    $nics=Get-NetAdapter -Physical -ErrorAction SilentlyContinue
    $profiles=Get-NetConnectionProfile -ErrorAction SilentlyContinue
    $interfaces=(& netsh.exe wlan show interfaces 2>$null) -join [Environment]::NewLine
    Get-BootLinkState $nics $profiles $interfaces
}
function Wait-BootLink([int]$Count) {
    $state='unknown'
    for ($i=0; $i -lt $Count; $i++) {
        try { $state=Read-BootLinkState } catch { $state='unknown' }
        if ($state -eq 'online' -or $CheckOnly) { break }
        if ($state -eq 'disconnected' -and $i%4 -eq 0) {
            & netsh.exe wlan connect name=stu-xdwlan 2>$null | Out-Null
        }
        if ($i+1 -lt $Count) { Start-Sleep -Seconds 4 }
    }
    return $state
}
function Get-DshDesktopPath {
    $shortcut=Join-Path ([Environment]::GetFolderPath('Desktop')) 'DSH NEXT.lnk'
    if (Test-Path -LiteralPath $shortcut) {
        $exe=(New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).TargetPath
        if ($exe -and (Split-Path -Leaf $exe) -eq 'DSH NEXT.exe' -and (Test-Path -LiteralPath $exe)) {return $exe}
    }
    $exe=Join-Path (Split-Path -Qualifier $root) '\DSH\DSH NEXT\DSH NEXT.exe'
    if (Test-Path -LiteralPath $exe) {return $exe}
}
function Start-BootDesktop {
    $exe=Get-DshDesktopPath
    if (!$exe) {return 'not-found'}
    $session=(Get-Process -Id $PID).SessionId
    if (Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $session}) {return 'already-running'}
    if ($CheckOnly) {return 'ready'}
    # Let the signed-in user's desktop shell open the app, not the elevated task.
    if (!(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $session})) {return 'waiting-for-shell'}
    Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList ('"'+$exe+'"') -WindowStyle Hidden -ErrorAction Stop
    for ($i=0;$i -lt 12;$i++) {
        Start-Sleep -Seconds 1
        if (Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $session}) {return 'started'}
    }
    return 'launch-unconfirmed'
}
if ($LibraryOnly) {return}
$state=Wait-BootLink ([Math]::Max(1,[Math]::Min($Attempts,20)))
Write-BootNetworkLog "wifi: $state"
try {
    for ($i=0; $i -lt 8; $i++) {
        $result=Start-BootDesktop
        if ($result -ne 'waiting-for-shell') {break}
        Start-Sleep -Seconds 2
    }
    Write-BootNetworkLog "dsh: $result"
} catch {Write-BootNetworkLog 'dsh: launch-error'}
if ($CheckOnly) {return}
try {
    if (!(Get-Process -Name QQ -ErrorAction SilentlyContinue)) {
        $exe='D:\Tencent\QQNT\QQ.exe'
        if (Test-Path -LiteralPath $exe) {Start-Process -FilePath $exe -WindowStyle Hidden; Write-BootNetworkLog 'qq: started'}
        else {Write-BootNetworkLog 'qq: exe not found (skip)'}
    } else {Write-BootNetworkLog 'qq: already running'}
} catch { Write-BootNetworkLog 'qq: launch-error' }
