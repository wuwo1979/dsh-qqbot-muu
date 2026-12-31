$ErrorActionPreference='Stop'
. "$PSScriptRoot\boot-net-qq.ps1" -LibraryOnly
$adapter=@{Status='Up';ifIndex=3}
$profile=@{InterfaceIndex=8;IPv4Connectivity='Internet'}
if ((Get-BootLinkState $adapter $profile '') -ne 'disconnected') {throw 'virtual adapter'}
if ((Get-BootLinkState $adapter $profile ' SSID : stu-xdwlan') -ne 'associated') {throw 'portal'}
if ((Get-BootLinkState $adapter $profile ' SSID : other') -ne 'other-wifi') {throw 'other wifi'}
$profile.InterfaceIndex=3
if ((Get-BootLinkState $adapter $profile '') -ne 'online') {throw 'physical internet'}
$script:connects=0
function netsh.exe { $script:connects++ }
function Start-Sleep {param($Seconds)}
function Read-BootLinkState {if ($script:connects -ge 2) {return 'online'};return 'disconnected'}
if ((Wait-BootLink 8) -ne 'online' -or $script:connects -ne 2) {throw 'retry'}
function Read-BootLinkState {return 'other-wifi'}
if ((Wait-BootLink 3) -ne 'other-wifi' -or $script:connects -ne 2) {throw 'wifi switch'}
function Get-DshDesktopPath {return 'fixture.exe'}
function Get-Process {return @{SessionId=42}}
function Start-Process {throw 'duplicate desktop'}
if ((Start-BootDesktop) -ne 'already-running') {throw 'duplicate desktop'}
$cmd=Get-Content "$PSScriptRoot\boot-tasks.cmd" -Raw
if ($cmd.IndexOf('boot-net-qq.ps1') -lt 0 -or $cmd.IndexOf('boot-net-qq.ps1') -gt $cmd.IndexOf('get-ipv4.ps1')) {throw 'order'}
'PASS boot network, retries, existing desktop and order'
