$ErrorActionPreference = 'Continue'
$log = 'F:\qqbot\logs\fc-reload.log'
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
L "===== RELOAD START ====="
$py = 'E:\Anaconda\envs\ai25\python.exe'
L "--- patch ---"
$out = & $py 'F:\qqbot\scripts\_patch_curve.py' add 2>&1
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
Copy-Item -LiteralPath 'C:\Program Files (x86)\FanControl\Configurations\userConfig.json' -Destination ("F:\qqbot\logs\cfg-saved-" + $ts + ".json") -Force
L ("  saved snapshot -> F:\qqbot\logs\cfg-saved-" + $ts + ".json")
L "===== RELOAD END ====="
