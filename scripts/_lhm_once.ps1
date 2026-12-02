$ErrorActionPreference = 'Stop'
$dir = 'C:\Users\Public\_lhm'

$handler = [System.ResolveEventHandler]{
    param($s, $e)
    $name = (New-Object System.Reflection.AssemblyName($e.Name)).Name
    $cand = Join-Path $dir ($name + '.dll')
    if (Test-Path $cand) { return [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($cand)) }
    return $null
}
[System.AppDomain]::CurrentDomain.add_AssemblyResolve($handler)

$asm = [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes((Join-Path $dir 'LibreHardwareMonitorLib.dll')))
$ct = $asm.GetType('LibreHardwareMonitor.Hardware.Computer')
$computer = [Activator]::CreateInstance($ct)
foreach ($prop in 'IsCpuEnabled','IsGpuEnabled','IsMotherboardEnabled') {
    $p = $ct.GetProperty($prop)
    if ($p) { $p.SetValue($computer, $true) }
}
$ct.GetMethod('Open').Invoke($computer, $null)
Start-Sleep -Seconds 2

$obj = [ordered]@{ t = (Get-Date).ToString('o'); gpu_core = $null; gpu_hot = $null; gpu_memj = $null; gpu_rpm = $null; gpu_fanp = $null; gpu_load = $null; gpu_clk = $null; cpu_load = $null; cpu_tctl = $null }

$hwList = $ct.GetProperty('Hardware').GetValue($computer)
foreach ($hw in $hwList) {
    $t = $hw.GetType()
    $t.GetMethod('Update').Invoke($hw, $null)
    $kind = [string]$t.GetProperty('HardwareType').GetValue($hw)
    foreach ($s in $t.GetProperty('Sensors').GetValue($hw)) {
        $st = $s.GetType()
        $n = [string]$st.GetProperty('Name').GetValue($s)
        $ty = [string]$st.GetProperty('SensorType').GetValue($s)
        $v = $st.GetProperty('Value').GetValue($s)
        if ($null -eq $v) { continue }
        $v = [double]$v
        if ($kind -eq 'GpuNvidia') {
            if ($ty -eq 'Temperature' -and $n -eq 'GPU Core')            { $obj.gpu_core = $v }
            if ($ty -eq 'Temperature' -and $n -eq 'GPU Hot Spot')        { $obj.gpu_hot  = $v }
            if ($ty -eq 'Temperature' -and $n -eq 'GPU Memory Junction') { $obj.gpu_memj = $v }
            if ($ty -eq 'Fan'         -and $n -eq 'GPU Fan')             { $obj.gpu_rpm  = $v }
            if ($ty -eq 'Control'     -and $n -eq 'GPU Fan')             { $obj.gpu_fanp = $v }
            if ($ty -eq 'Load'        -and $n -eq 'GPU Core')            { $obj.gpu_load = $v }
            if ($ty -eq 'Clock'       -and $n -eq 'GPU Core')            { $obj.gpu_clk  = $v }
        }
        if ($kind -eq 'Cpu') {
            if ($ty -eq 'Load' -and $n -eq 'CPU Total')                  { $obj.cpu_load = $v }
            if ($ty -eq 'Temperature' -and $n -eq 'Core (Tctl/Tdie)')    { $obj.cpu_tctl = $v }
        }
    }
}
if ($null -ne $obj.cpu_tctl -and $obj.cpu_tctl -le 0) { $obj.cpu_tctl = $null }
$ct.GetMethod('Close').Invoke($computer, $null)
$obj | ConvertTo-Json -Compress
