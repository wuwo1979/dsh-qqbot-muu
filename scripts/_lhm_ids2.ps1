# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Stop'
$log = "$QQBOT_ROOT\logs\lhm-ids2.log"
function L($m) { Add-Content -LiteralPath $log -Value $m -Encoding UTF8 }
trap { L ("TRAP: " + $_.Exception.Message); exit 1 }
$dir = 'C:\Users\Public\_lhm'
$lib = Join-Path $dir 'LibreHardwareMonitorLib.dll'
$handler = [System.ResolveEventHandler]{
    param($s, $e)
    $name = (New-Object System.Reflection.AssemblyName($e.Name)).Name
    $cand = Join-Path 'C:\Users\Public\_lhm' ($name + '.dll')
    if (Test-Path $cand) { return [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($cand)) }
    return $null
}
[System.AppDomain]::CurrentDomain.add_AssemblyResolve($handler)
$asm = [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($lib))
$ct = $asm.GetType('LibreHardwareMonitor.Hardware.Computer')
$computer = [Activator]::CreateInstance($ct)
foreach ($prop in 'IsCpuEnabled','IsGpuEnabled','IsMotherboardEnabled','IsControllerEnabled','IsMemoryEnabled') {
    $p = $ct.GetProperty($prop); if ($p) { $p.SetValue($computer, $true) }
}
$ct.GetMethod('Open').Invoke($computer, $null)
Start-Sleep -Seconds 2
L "===== LHM SENSOR IDS ====="
$hwList = $ct.GetProperty('Hardware').GetValue($computer)
foreach ($hw in $hwList) {
    $t = $hw.GetType()
    $t.GetMethod('Update').Invoke($hw, $null)
    L ("HW: " + $t.GetProperty('HardwareType').GetValue($hw) + " | " + $t.GetProperty('Name').GetValue($hw) + " | " + $t.GetProperty('Identifier').GetValue($hw))
    foreach ($s in $t.GetProperty('Sensors').GetValue($hw)) {
        $st = $s.GetType()
        L ("   " + $st.GetProperty('Identifier').GetValue($s) + " | " + $st.GetProperty('SensorType').GetValue($s) + " | " + $st.GetProperty('Name').GetValue($s) + " = " + $st.GetProperty('Value').GetValue($s))
    }
    $subs = $t.GetProperty('SubHardware').GetValue($hw)
    if ($subs) {
        foreach ($sh in $subs) {
            $sht = $sh.GetType()
            $sht.GetMethod('Update').Invoke($sh, $null)
            L ("  SUB: " + $sht.GetProperty('Name').GetValue($sh) + " | " + $sht.GetProperty('Identifier').GetValue($sh))
            foreach ($s in $sht.GetProperty('Sensors').GetValue($sh)) {
                $st = $s.GetType()
                L ("     " + $st.GetProperty('Identifier').GetValue($s) + " | " + $st.GetProperty('SensorType').GetValue($s) + " | " + $st.GetProperty('Name').GetValue($s) + " = " + $st.GetProperty('Value').GetValue($s))
            }
        }
    }
}
L "===== DONE ====="
