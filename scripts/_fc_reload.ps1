# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }

$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-reload.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== RELOAD START ====="
$py = '$QQBOT_PY'
L "--- patch ---"
$out = & $py "$QQBOT_ROOT\scripts\_patch_curve.py" add 2>&1
foreach ($l in $out) { L ("  " + $l) }
L "--- stop fancontrol ---"
Get-Process FanControl -ErrorAction SilentlyContinue | ForEach-Object { L ("  killing pid " + $_.Id); $_.Kill() }
Start-Sleep -Seconds 3
L "--- start fancontrol ---"
Start-Process -FilePath 'C:\Program Files (x86)\FanControl\FanControl.exe' -WindowStyle Minimized
Start-Sleep -Seconds 12
$p = Get-Process FanControl -ErrorAction SilentlyContinue
L ("  running: " + ($p | ForEach-Object { $_.Id } ) )
L "--- ask exit (save) ---"
Start-Process -FilePath 'C:\Program Files (x86)\FanControl\FanControl.exe' -ArgumentList '--exit' -WindowStyle Hidden
Start-Sleep -Seconds 8
$p = Get-Process FanControl -ErrorAction SilentlyContinue
if ($p) { L ("  still running after --exit, killing"); $p | ForEach-Object { $_.Kill() }; Start-Sleep -Seconds 3 } else { L "  exited cleanly" }
$ts = Get-Date -Format 'HHmmss'
Copy-Item -LiteralPath 'C:\Program Files (x86)\FanControl\Configurations\userConfig.json' -Destination ("$QQBOT_ROOT\logs\cfg-saved-" + $ts + ".json") -Force
L ("  saved snapshot -> F:\qqbot\logs\cfg-saved-" + $ts + ".json")
L "===== RELOAD END ====="
