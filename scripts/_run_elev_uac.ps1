param([string]$Cmd, [string]$ArgsLine)
$uac = Start-Process -FilePath "powershell.exe" -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','F:\qqbot\scripts\_uac_yes.ps1') -WindowStyle Hidden -PassThru
Start-Sleep -Seconds 1
try { Start-Process -Verb RunAs -FilePath $Cmd -ArgumentList $ArgsLine -WindowStyle Hidden -Wait } catch { Write-Output ("RUNAS_FAIL " + $_.Exception.Message) }
Start-Sleep -Seconds 2
if (-not $uac.HasExited) { Stop-Process -Id $uac.Id -Force -ErrorAction SilentlyContinue }
