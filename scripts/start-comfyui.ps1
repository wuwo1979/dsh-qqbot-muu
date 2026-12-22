# start-comfyui.ps1 - start ComfyUI (port 8191) fully detached from the caller's process tree.
# ASCII only. Used by: ai-toolkit.py, gen-image.py, desktop shortcut, boot tasks.
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$vbs = "$QQBOT_ROOT\services\comfyui\start_comfyui_8191.vbs"
if (-not (Test-Path $vbs)) { Write-Output "[start-comfyui] missing $vbs"; exit 2 }

$cmd = 'wscript.exe //nologo //B "' + $vbs + '"'
$r = ([wmiclass]'Win32_Process').Create($cmd)
Write-Output ("[start-comfyui] wmi rc=" + $r.ReturnValue + " pid=" + $r.ProcessId)
if ($r.ReturnValue -ne 0) { exit 3 }

for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 3
  try {
    $null = Invoke-WebRequest -Uri "http://127.0.0.1:8191/system_stats" -TimeoutSec 3 -UseBasicParsing
    Write-Output ("[start-comfyui] up after " + ($i * 3) + "s")
    exit 0
  } catch { }
}
Write-Output "[start-comfyui] not up after 180s, see $(Join-Path $QQBOT_ROOT 'logs\comfyui8191.log')"
exit 4
