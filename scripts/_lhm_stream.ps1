# Streams one JSON object per line every <interval> ms with GPU/CPU sensors via LibreHardwareMonitor.
# No kernel driver: CPU Tctl will read 0 -> emitted as null.
param([int]$IntervalMs = 2000)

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
$ct  = $asm.GetType('LibreHardwareMonitor.Hardware.Computer')
$computer = [Activator]::CreateInstance($ct)
foreach ($prop in 'IsCpuEnabled','IsGpuEnabled','IsMotherboardEnabled') {
    $p = $ct.GetProperty($prop); if ($p) { $p.SetValue($computer, $true) }
}
$ct.GetMethod('Open').Invoke($computer, $null)
# the hardware tree is populated asynchronously; enumerating too early yields none
Start-Sleep -Seconds 3

$gpuHw = $null; $cpuHw = $null
function Resolve-Hardware {
    $list = $ct.GetProperty('Hardware').GetValue($computer)
    foreach ($hw in $list) {
        $ht = $hw.GetType().GetProperty('HardwareType').GetValue($hw)
        if ("$ht" -eq 'GpuNvidia' -and -not $script:gpuHw) { $script:gpuHw = $hw }
        if ("$ht" -eq 'Cpu'       -and -not $script:cpuHw) { $script:cpuHw = $hw }
    }
}
Resolve-Hardware

function Read-Sensors($hw) {
    if (-not $hw) { return @{} }
    $t = $hw.GetType()
    $t.GetMethod('Update').Invoke($hw, $null)
    $d = @{}
    foreach ($s in $t.GetProperty('Sensors').GetValue($hw)) {
        $st = $s.GetType()
        $name = [string]$st.GetProperty('Name').GetValue($s)
        $type = [string]$st.GetProperty('SensorType').GetValue($s)
        $val  = $st.GetProperty('Value').GetValue($s)
        if ($null -eq $val) { continue }
        $key = "$type|$name"
        $d[$key] = [double]$val
    }
    return $d
}

while ($true) {
    $ts = (Get-Date).ToString('o')
    try {
        if (-not $script:gpuHw -or -not $script:cpuHw) { Resolve-Hardware }
        $g = Read-Sensors $script:gpuHw
        $c = Read-Sensors $script:cpuHw

        $obj = [ordered]@{
            t        = $ts
            gpu_core = $g['Temperature|GPU Core']
            gpu_hot  = $g['Temperature|GPU Hot Spot']
            gpu_memj = $g['Temperature|GPU Memory Junction']
            gpu_rpm  = $g['Fan|GPU Fan']
            gpu_fanp = $g['Control|GPU Fan']
            gpu_load = $g['Load|GPU Core']
            gpu_clk  = $g['Clock|GPU Core']
            cpu_load = $c['Load|CPU Total']
            cpu_tctl = $c['Temperature|Core (Tctl/Tdie)']
        }
        # Tctl == 0 means the ring0 driver is absent: report null rather than a bogus 0
        if ($null -ne $obj.cpu_tctl -and [double]$obj.cpu_tctl -le 0) { $obj.cpu_tctl = $null }
        if ($null -ne $obj.gpu_core -and [double]$obj.gpu_core -le 0) { $obj.gpu_core = $null }

        $json = $obj | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    } catch {
        [Console]::Out.WriteLine('{"error":"' + ($_.Exception.Message -replace '"','''') + '"}')
        [Console]::Out.Flush()
    }
    Start-Sleep -Milliseconds $IntervalMs
}
