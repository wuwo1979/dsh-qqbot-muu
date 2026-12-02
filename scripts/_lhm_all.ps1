$ErrorActionPreference = 'Stop'
$dir = 'C:\Users\Public\_lhm'
$lib = Join-Path $dir 'LibreHardwareMonitorLib.dll'

$handler = [System.ResolveEventHandler]{
    param($s, $e)
    $name = (New-Object System.Reflection.AssemblyName($e.Name)).Name
    $cand = Join-Path $dir ($name + '.dll')
    if (Test-Path $cand) { return [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($cand)) }
    return $null
}
[System.AppDomain]::CurrentDomain.add_AssemblyResolve($handler)

$asm = [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($lib))
$ct = $asm.GetType('LibreHardwareMonitor.Hardware.Computer')
$computer = [Activator]::CreateInstance($ct)
foreach ($prop in 'IsCpuEnabled','IsGpuEnabled','IsMotherboardEnabled','IsControllerEnabled','IsMemoryEnabled','IsStorageEnabled') {
    $p = $ct.GetProperty($prop); if ($p) { $p.SetValue($computer, $true) }
}
$ct.GetMethod('Open').Invoke($computer, $null)
Start-Sleep -Seconds 2

$hwList = $ct.GetProperty('Hardware').GetValue($computer)
foreach ($hw in $hwList) {
    $t = $hw.GetType()
    $t.GetMethod('Update').Invoke($hw, $null)
    Write-Output ("HW: " + $t.GetProperty('HardwareType').GetValue($hw) + " | " + $t.GetProperty('Name').GetValue($hw))
    foreach ($s in $t.GetProperty('Sensors').GetValue($hw)) {
        $st = $s.GetType()
        Write-Output ("   " + $st.GetProperty('SensorType').GetValue($s) + " | " + $st.GetProperty('Name').GetValue($s) + " = " + $st.GetProperty('Value').GetValue($s))
    }
    $subs = $t.GetProperty('SubHardware').GetValue($hw)
    if ($subs) {
        foreach ($sh in $subs) {
            $sht = $sh.GetType()
            $sht.GetMethod('Update').Invoke($sh, $null)
            Write-Output ("  SUB: " + $sht.GetProperty('Name').GetValue($sh))
            foreach ($s in $sht.GetProperty('Sensors').GetValue($sh)) {
                $st = $s.GetType()
                Write-Output ("     " + $st.GetProperty('SensorType').GetValue($s) + " | " + $st.GetProperty('Name').GetValue($s) + " = " + $st.GetProperty('Value').GetValue($s))
            }
        }
    }
}
$ct.GetMethod('Close').Invoke($computer, $null)
