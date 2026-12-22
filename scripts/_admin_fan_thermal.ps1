# 提权任务：FanControl 打开温度传感器 + 降功耗墙 + 清 standby
# 由非提权会话通过 Start-Process -Verb RunAs 触发，日志写 F:\qqbot\logs\admin-fan-thermal.log
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }

$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\admin-fan-thermal.log"
function L($m) { $t = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$t] " + $m) -Encoding UTF8 }

L "===== START elevated=$((([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))) ====="

$py = '$QQBOT_PY'
$cfg = 'C:\Program Files (x86)\FanControl\Configurations\userConfig.json'
$bak = "C:\Program Files (x86)\FanControl\Configurations\userConfig.bak-thermal-$(Get-Date -Format 'yyyyMMdd-HHmmss').json"

# 1) 备份 + 打补丁（python 保证 UTF-8 不被破坏）
Copy-Item -LiteralPath $cfg -Destination $bak -Force
L "backup -> $bak"

$patch = @'
import io, json, sys
p = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
d = json.load(io.open(p, encoding="utf-8"))
s = d["Sensors"]["LibreHardwareMonitorSettings"]
s["Controller"] = True
s["Cpu"] = True
s["Motherboard"] = True
s["Gpu"] = True
s["Memory"] = True
s["Storage"] = False
s["Network"] = False
want = {
    "/lpc/nct6797d/control/1": 30,
    "/lpc/nct6797d/control/2": 24,
    "/lpc/nct6797d/control/3": 30,
    "/lpc/nct6797d/control/4": 24,
    "/lpc/nct6797d/control/5": 30,
    "/NVApiWrapper/0-TU102-A/control/0": 30,
}
for c in d["FanControl"]["Controls"]:
    i = c.get("Identifier")
    if i in want:
        c["Enable"] = True
        c["ManualControl"] = True
        c["ManualControlValue"] = want[i]
    if i == "/lpc/nct6797d/control/0" or i == "/lpc/nct6797d/control/6":
        c["Enable"] = False
json.dump(d, io.open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=4)
print("patched")
'@
$patchFile = "$QQBOT_ROOT\scripts\_patch_fan_thermal.py"
Set-Content -LiteralPath $patchFile -Value $patch -Encoding UTF8
& $py $patchFile
if ($LASTEXITCODE -ne 0) { L "PATCH FAILED rc=$LASTEXITCODE" }

# 2) 重启 FanControl
Get-Process FanControl -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 3
Start-Process -FilePath 'C:\Program Files (x86)\FanControl\FanControl.exe' -WindowStyle Minimized
Start-Sleep -Seconds 12
$fc = Get-Process FanControl -ErrorAction SilentlyContinue
L "FanControl pid=$($fc.Id) started=$($fc.StartTime)"

# 3) 温度传感器是否出现
$temps = & $py -c "import io,json;d=json.load(io.open(r'C:\Program Files (x86)\FanControl\Configurations\userConfig.json',encoding='utf-8'));ts=d['FanControl'].get('TemperatureSensors') or [];print('TEMPCOUNT',len(ts));[print(' TEMP',t.get('Identifier'),'|',t.get('NickName')) for t in ts[:12]]"
L ($temps -join "`n")

# 4) 降功耗墙
$pl = & 'C:\Windows\System32\nvidia-smi.exe' -pl 200 2>&1
L "nvidia-smi -pl 200 -> $pl"
Start-Sleep -Seconds 2
$q = & 'C:\Windows\System32\nvidia-smi.exe' --query-gpu=power.limit,power.draw,temperature.gpu,fan.speed --format=csv,noheader 2>&1
L "after: $q"

# 5) ISLC purge
$islc = 'F:\ISLC\ISLC v1.0.4.5\Intelligent standby list cleaner ISLC.exe'
if (Test-Path -LiteralPath $islc) {
    try {
        $p = Start-Process -FilePath $islc -ArgumentList '-purge' -PassThru -WindowStyle Hidden
        $p.WaitForExit(15000) | Out-Null
        L "ISLC purge rc=$($p.ExitCode)"
    } catch { L "ISLC error: $_" }
} else { L "ISLC missing" }

L "===== END ====="
