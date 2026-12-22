param([string]$Cmd, [string]$ArgsLine)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$uac = Start-Process -FilePath "powershell.exe" -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',"$QQBOT_ROOT\scripts\_uac_yes.ps1") -WindowStyle Hidden -PassThru
Start-Sleep -Seconds 1
try { Start-Process -Verb RunAs -FilePath $Cmd -ArgumentList $ArgsLine -WindowStyle Hidden -Wait } catch { Write-Output ("RUNAS_FAIL " + $_.Exception.Message) }
Start-Sleep -Seconds 2
if (-not $uac.HasExited) { Stop-Process -Id $uac.Id -Force -ErrorAction SilentlyContinue }
