$ErrorActionPreference = 'Stop'
$dir = 'C:\Users\Public\_lhm'
$lib = Join-Path $dir 'LibreHardwareMonitorLib.dll'

# bypass the "loaded from network" block (0x80131515)
$handler = [System.ResolveEventHandler]{
    param($s, $e)
    $name = (New-Object System.Reflection.AssemblyName($e.Name)).Name
    $cand = Join-Path $dir ($name + '.dll')
    if (Test-Path $cand) {
        return [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($cand))
    }
    return $null
}
[System.AppDomain]::CurrentDomain.add_AssemblyResolve($handler)

$asm = [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($lib))
Write-Output ("asm: " + $asm.FullName)

$computerType = $asm.GetType('LibreHardwareMonitor.Hardware.Computer')
if (-not $computerType) { Write-Output 'NO_COMPUTER_TYPE'; exit 1 }
$computer = [Activator]::CreateInstance($computerType)

# enable what we can; CPU is the target
foreach ($prop in 'IsCpuEnabled','IsGpuEnabled','IsMotherboardEnabled','IsControllerEnabled','IsMemoryEnabled') {
    $p = $computerType.GetProperty($prop)
    if ($p) { $p.SetValue($computer, $true) }
}
$computerType.GetMethod('Open').Invoke($computer, $null)

Start-Sleep -Seconds 2

$hardwareList = $computerType.GetProperty('Hardware').GetValue($computer)
foreach ($hw in $hardwareList) {
    $hwType = $hw.GetType()
    $hwType.GetMethod('Update').Invoke($hw, $null)
    $hwName = $hwType.GetProperty('Name').GetValue($hw)
    $hwKind = $hwType.GetProperty('HardwareType').GetValue($hw)
    Write-Output ("HW: " + $hwKind + " | " + $hwName)

    $subs = $hwType.GetProperty('SubHardware').GetValue($hw)
    $all = @($hw)
    if ($subs) { foreach ($s in $subs) { $s.GetType().GetMethod('Update').Invoke($s, $null); $all += $s } }
    if ($subs) { foreach ($s in $subs) { $all += @($s.GetType().GetProperty('SubHardware').GetValue($s)) } }

    foreach ($dev in $all) {
        if (-not $dev) { continue }
        $dt = $dev.GetType()
        $dn = $dt.GetProperty('Name').GetValue($dev)
        $sensors = $dt.GetProperty('Sensors').GetValue($dev)
        foreach ($s in $sensors) {
            $st = $s.GetType()
            $sname = $st.GetProperty('Name').GetValue($s)
            $stype = $st.GetProperty('SensorType').GetValue($s)
            $sval  = $st.GetProperty('Value').GetValue($s)
            if ($stype -eq 'Temperature') {
                Write-Output ("  TEMP [" + $dn + "] " + $sname + " = " + $sval)
            }
        }
    }
}
$computerType.GetMethod('Close').Invoke($computer, $null)
