# 提权 v2：先停 FanControl 再改配置（避免被运行实例覆盖），然后启动并验证温度传感器
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# 2026-12-19: python is discovered, not hardcoded to the author's Anaconda env
$QQBOT_PY = if ($env:QQBOT_PY) { $env:QQBOT_PY }
    elseif (Test-Path "$QQBOT_ROOT\.venv-draw\Scripts\python.exe") { "$QQBOT_ROOT\.venv-draw\Scripts\python.exe" }
    else { "python" }

$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\admin-fan-thermal.log"
function L($m) { $t = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$t] " + $m) -Encoding UTF8 }
$py = '$QQBOT_PY'
L "===== v2 START ====="

Get-Process FanControl -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 4
L "FanControl stopped: $((Get-Process FanControl -ErrorAction SilentlyContinue) -eq $null)"

$patch = @'
import io, json
p = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
d = json.load(io.open(p, encoding="utf-8"))
s = d["Sensors"]["LibreHardwareMonitorSettings"]
s.update({"Controller": True, "Cpu": True, "Motherboard": True, "Gpu": True, "Memory": True})
want = {
    "/lpc/nct6797d/control/1": 30,
    "/lpc/nct6797d/control/2": 24,
    "/lpc/nct6797d/control/3": 30,
    "/lpc/nct6797d/control/4": 24,
    "/lpc/nct6797d/control/5": 30,
    "/NVApiWrapper/0-TU102-A/control/0": 25,
}
for c in d["FanControl"]["Controls"]:
    i = c.get("Identifier")
    if i in want:
        c["Enable"] = True
        c["ManualControl"] = True
        c["ManualControlValue"] = want[i]
        c["MinimumPercent"] = 0
    elif i in ("/lpc/nct6797d/control/0", "/lpc/nct6797d/control/6"):
        c["Enable"] = False
json.dump(d, io.open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=4)
print("PATCHED")
'@
Set-Content -LiteralPath "$QQBOT_ROOT\scripts\_patch_fan_thermal.py" -Value $patch -Encoding UTF8
$out = & $py "$QQBOT_ROOT\scripts\_patch_fan_thermal.py" 2>&1
L "patch: $out (rc=$LASTEXITCODE)"

Start-Process -FilePath 'C:\Program Files (x86)\FanControl\FanControl.exe' -WindowStyle Minimized
Start-Sleep -Seconds 22
$fc = Get-Process FanControl -ErrorAction SilentlyContinue
L "FanControl pid=$($fc.Id)"

$dump = & $py -c "import io,json;d=json.load(io.open(r'C:\Program Files (x86)\FanControl\Configurations\userConfig.json',encoding='utf-8'));fc=d['FanControl'];ts=fc.get('TemperatureSensors') or [];print('TEMPCOUNT',len(ts));[print('T',t.get('Identifier'),'|',t.get('NickName')) for t in ts[:25]];[print('C',c.get('Identifier'),c.get('Enable'),c.get('ManualControlValue')) for c in fc['Controls']]"
L ($dump -join "`n")
L "===== v2 END ====="
