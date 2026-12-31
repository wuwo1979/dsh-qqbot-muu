[CmdletBinding(SupportsShouldProcess)]
param([switch]$Install)
$ErrorActionPreference='Stop'
$repo=Split-Path -Parent $PSScriptRoot
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$entry=Join-Path $PSScriptRoot 'dsh-ha-service.mjs'
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$name='DSH-MuU-Guardian'
if (!(Test-Path -LiteralPath (Join-Path $repo 'secrets\muu-pc\pair.json'))) {throw 'Pairing required'}
if (!$Install) {Write-Output "Preview only. $name on logon, current user, limited privileges, no immediate start.";return}
if ($PSCmdlet.ShouldProcess($name,'Register current-user guardian at logon')) {
  $action=New-ScheduledTaskAction -Execute $node -Argument ('"'+$entry+'" --logon') -WorkingDirectory $repo
  $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $trigger=New-ScheduledTaskTrigger -AtLogOn -User $user
  $settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings
}
